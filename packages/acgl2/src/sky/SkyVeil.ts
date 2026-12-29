/**
 * The Veil (M6): DreamWeave's `sky` Enhanced layer (the night sky: a baked 6-face cloud-glow cube under a base gradient, and the star catalog as splatted points), drawn by acgl2
 * instead of three.js while acgl2 draws the sky objects.
 *
 * three.js builds and bakes it (`gfx/sky`: the star catalog and the cube come from a worker bake, kept for the page's lifetime) and decides each frame whether it stands in for the retail
 * star dome. The host (dreamweave/acgl2/skyVeilAdopter.ts) hands over the CPU data once per object (`setCube`, `setSphere`, `setStars`: copied, no second bake) and the per-frame state
 * (`setState`), and `active` says this frame's draw replaces the dome object. `SkyPass.draw` calls `draw()` at the dome object's place in the object order, so the Veil sorts exactly where
 * three's draw order put it (the dome pivot's renderOrder; the stars half an order later). Every GL call is inside `ready`/`draw`; the setters only touch CPU memory.
 *
 * Both programs (`shaders/skyVeil.ts`) are three's ShaderMaterials in GLSL ES 3.00. Sphere: SrcAlpha / OneMinusSrcAlpha, alpha = the dome's opacity; stars: One / One. Depth is never read
 * or written. The sphere is three's own tessellation (mirrored from its geometry, indices untouched: its BackSide faces are the front faces under acgl2's mirrored view, as the gradient's).
 *
 * Allocation: a frame allocates nothing once the data is uploaded.
 */
import { TEX_UNIT_SKY_VEIL } from '../gl/Units.js';
import { uniformOf } from '../gl/Locations.js';

export interface SkyVeilHost {
  readonly gl: WebGL2RenderingContext;
  readonly cache: import('../gl/GlStateCache.js').GlStateCache;
  readonly executor: import('../draw/Executor.js').Executor;
  readonly programs: import('../gl/ProgramSet.js').ProgramSet | null;
  readonly ubos: { bind(): void } | null;
}

interface Prog { handle: WebGLProgram; rot: WebGLUniformLocation | null; opacity: WebGLUniformLocation | null; pix: WebGLUniformLocation | null; pipe: import('../draw/Executor.js').ExecPipeline; /** `pipe` with CW as the front face: what a sky probe's cube face draws with (the cube convention reverses the winding). */ pipeCw: import('../draw/Executor.js').ExecPipeline }

/** What a sky probe's cube-face draw changes about the Veil's: the cube-convention winding, and the stars (`pixelRatio` the splat scale of the face's texels; 0 = no stars). */
export interface SkyVeilProbeDraw { readonly starPixelRatio: number }

export class SkyVeil {
  /** The host's word for this frame: true = `SkyPass` draws the Veil in place of the star dome object. */
  active = false;
  /**
   * Clear nights (C4-vl): the factor `SkyPass.draw` multiplies each cloud layer's opacity by (1 = retail). The host writes it every frame, whether or not the Veil is `active`: it rides on this
   * object because the Veil and the thinning are the one `sky` effect. Skipped while the server fog override fogs the layers.
   */
  cloudScale = 1;
  /** The GfxObj ids of the retail star dome the Veil replaces (the host's REPLACED_GFX_IDS). */
  readonly domeGfx: number[] = [];
  private faces: Uint8Array[] | null = null;
  private size = 0;
  private spherePos: Float32Array | null = null;
  private sphereIdx: Uint32Array | null = null;
  private starBuf: Float32Array | null = null; // interleaved: pos 3, colour 3, sigma 1, halo 1 (8 floats)
  private starCount = 0;
  private cubeDirty = false;
  private geoDirty = false;
  private cube: WebGLTexture | null = null;
  private sphereVao: WebGLVertexArrayObject | null = null;
  private sphereVbo: WebGLBuffer | null = null;
  private sphereIbo: WebGLBuffer | null = null;
  private starVao: WebGLVertexArrayObject | null = null;
  private starVboGl: WebGLBuffer | null = null;
  private readonly rot = new Float32Array(9);
  private readonly pix = new Float32Array(2);
  private readonly probePix = new Float32Array(2);
  private opacity = 1;
  private sphereProg: Prog | null = null;
  private starProg: Prog | null = null;
  uploads = 0;
  drawnStars = 0;

  /** The pixel ratio the host last gave `setState` (the star splat scale of the frame's own target). */
  get pixelRatio(): number { return this.pix[0]; }

  /** Whether everything the draw needs is held. */
  get hasData(): boolean { return this.faces !== null && this.spherePos !== null && this.starBuf !== null; }
  get hasCube(): boolean { return this.faces !== null; }
  get hasSphere(): boolean { return this.spherePos !== null; }
  get hasStars(): boolean { return this.starBuf !== null; }

  /** The six baked faces (RGBA8, `size` x `size`, CubeFace order = +x, -x, +y, -y, +z, -z). Copied. False for a shape it cannot take. */
  setCube(faces: ArrayLike<ArrayLike<number>>, size: number): boolean {
    if (faces.length !== 6 || !(size >= 1)) return false;
    const copy: Uint8Array[] = [];
    for (let i = 0; i < 6; i++) { if (faces[i].length !== size * size * 4) return false; copy.push(Uint8Array.from(faces[i])); }
    this.faces = copy; this.size = size; this.cubeDirty = true;
    return true;
  }

  /** The sphere (positions, triangle indices wound as three's). Copied. */
  setSphere(positions: ArrayLike<number>, indices: ArrayLike<number>): boolean {
    const n = (positions.length / 3) | 0;
    if (n === 0 || indices.length === 0 || indices.length % 3 !== 0) { this.spherePos = null; this.sphereIdx = null; return false; }
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n * 3; i++) pos[i] = positions[i];
    const idx = new Uint32Array(indices.length);
    for (let i = 0; i < indices.length; i++) { const v = indices[i]; if (!(v >= 0 && v < n)) { this.spherePos = null; this.sphereIdx = null; return false; } idx[i] = v; }
    this.spherePos = pos; this.sphereIdx = idx; this.geoDirty = true;
    return true;
  }

  /** The star catalog: unit REF directions, linear colours, sigmas and halo flags (one entry per star). Copied and interleaved. */
  setStars(dir: ArrayLike<number>, color: ArrayLike<number>, sigma: ArrayLike<number>, halo: ArrayLike<number>, count: number): boolean {
    if (!(count >= 0) || dir.length < count * 3 || color.length < count * 3 || sigma.length < count || halo.length < count) { this.starBuf = null; this.starCount = 0; return false; }
    const b = new Float32Array(count * 8);
    for (let i = 0; i < count; i++) {
      const o = i * 8;
      b[o] = dir[i * 3]; b[o + 1] = dir[i * 3 + 1]; b[o + 2] = dir[i * 3 + 2];
      b[o + 3] = color[i * 3]; b[o + 4] = color[i * 3 + 1]; b[o + 5] = color[i * 3 + 2];
      b[o + 6] = sigma[i]; b[o + 7] = halo[i];
    }
    this.starBuf = b; this.starCount = count; this.geoDirty = true;
    return true;
  }

  /** This frame's state: `rot` the column-major 3x3 (REF to world; three's Matrix3.elements), the dome's opacity, the pixel ratio and the GPU's largest point size. */
  setState(rot: ArrayLike<number>, opacity: number, pixelRatio: number, maxPointSize: number): void {
    for (let i = 0; i < 9; i++) this.rot[i] = rot[i];
    this.opacity = opacity; this.pix[0] = pixelRatio; this.pix[1] = maxPointSize;
  }

  private program(host: SkyVeilHost, name: string, prev: Prog | null): Prog | null {
    const p = host.programs?.programs.get(name);
    if (!p) return null;
    if (prev && prev.handle === p.handle) return prev;
    const gl = host.gl;
    const base = { program: p, depthTest: false, depthWrite: false, depthFunc: gl.ALWAYS, colorWrite: true, pass: 0 } as const;
    const pipe = name === 'veil'
      ? { ...base, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA }, cullBack: true }
      : { ...base, blend: { src: gl.ONE, dst: gl.ONE }, cullBack: false };
    return { handle: p.handle, rot: uniformOf(gl, p.handle, 'u_veilRot'), opacity: uniformOf(gl, p.handle, 'u_veilOpacity'), pix: uniformOf(gl, p.handle, 'u_veilPix'), pipe, pipeCw: { ...pipe, frontCw: true } };
  }

  private upload(host: SkyVeilHost): void {
    const gl = host.gl, cache = host.cache;
    if (this.cubeDirty && this.faces) {
      if (!this.cube) this.cube = gl.createTexture();
      cache.unpackDefaults();
      cache.bindTextureCube(TEX_UNIT_SKY_VEIL, this.cube);
      for (let i = 0; i < 6; i++) gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, 0, gl.RGBA8, this.size, this.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.faces[i]);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.cubeDirty = false; this.uploads++;
    }
    if (this.geoDirty) {
      if (this.spherePos && this.sphereIdx) {
        if (!this.sphereVao) { this.sphereVao = gl.createVertexArray(); this.sphereVbo = gl.createBuffer(); this.sphereIbo = gl.createBuffer(); }
        cache.bindVertexArray(this.sphereVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.sphereVbo); gl.bufferData(gl.ARRAY_BUFFER, this.spherePos, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sphereIbo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.sphereIdx, gl.STATIC_DRAW);
      }
      if (this.starBuf) {
        if (!this.starVao) { this.starVao = gl.createVertexArray(); this.starVboGl = gl.createBuffer(); }
        cache.bindVertexArray(this.starVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.starVboGl); gl.bufferData(gl.ARRAY_BUFFER, this.starBuf, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 32, 24);
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 32, 28);
      }
      cache.note(12);
      this.geoDirty = false; this.uploads++;
    }
  }

  /**
   * Draw the sphere, then the stars (inside the sky pass, at the dome's place). Returns the draw calls issued (0 when something is missing). The caller re-applies its own program
   * and vertex array afterwards (this leaves the pipeline of the last program it drew).
   * `probe` (a sky probe's cube face, `SkyProbe.ts`): the sphere draws with CW as the front face, the stars with `probe.starPixelRatio` (none at 0), and `drawnStars` is left alone (it reports the frame's).
   */
  draw(host: SkyVeilHost, probe?: SkyVeilProbeDraw): number {
    if (!probe) this.drawnStars = 0;
    if (!this.active || !this.hasData) return 0;
    const gl = host.gl, cache = host.cache;
    this.sphereProg = this.program(host, 'veil', this.sphereProg);
    this.starProg = this.program(host, 'veilstars', this.starProg);
    if (!this.sphereProg || !this.starProg) return 0;
    this.upload(host);
    if (!this.cube || !this.sphereVao || !this.starVao || !this.sphereIdx) return 0;
    host.ubos?.bind();
    cache.bindTextureCube(TEX_UNIT_SKY_VEIL, this.cube);
    let draws = 0;
    const sp = this.sphereProg;
    host.executor.applyPipeline(probe ? sp.pipeCw : sp.pipe);
    gl.uniformMatrix3fv(sp.rot, false, this.rot);
    gl.uniform1f(sp.opacity, this.opacity);
    cache.bindVertexArray(this.sphereVao);
    cache.drawElements(gl.TRIANGLES, this.sphereIdx.length, gl.UNSIGNED_INT, 0);
    draws++;
    if (probe && !(probe.starPixelRatio > 0)) return draws; // the face draws no stars (a star splat is sized in the frame's device pixels: in a small face it saturates the horizon)
    const st = this.starProg;
    host.executor.applyPipeline(st.pipe);
    gl.uniformMatrix3fv(st.rot, false, this.rot);
    gl.uniform1f(st.opacity, this.opacity);
    if (probe) { const pp = this.probePix; pp[0] = probe.starPixelRatio; pp[1] = this.pix[1]; gl.uniform2fv(st.pix, pp); } else gl.uniform2fv(st.pix, this.pix);
    cache.bindVertexArray(this.starVao);
    gl.drawArrays(gl.POINTS, 0, this.starCount);
    cache.note(6);
    if (!probe) this.drawnStars = this.starCount;
    draws++;
    return draws;
  }

  /** The context was lost and restored: every GPU object is gone; the CPU copies re-upload on the next `draw`. */
  contextLost(): void {
    this.cube = null; this.sphereVao = this.sphereVbo = this.sphereIbo = this.starVao = this.starVboGl = null;
    this.cubeDirty = this.faces !== null; this.geoDirty = this.spherePos !== null || this.starBuf !== null;
    this.sphereProg = this.starProg = null;
  }

  dispose(host: SkyVeilHost): void {
    const gl = host.gl;
    host.cache.bindVertexArray(null);
    if (this.cube) gl.deleteTexture(this.cube);
    if (this.sphereVao) gl.deleteVertexArray(this.sphereVao);
    if (this.starVao) gl.deleteVertexArray(this.starVao);
    if (this.sphereVbo) gl.deleteBuffer(this.sphereVbo);
    if (this.sphereIbo) gl.deleteBuffer(this.sphereIbo);
    if (this.starVboGl) gl.deleteBuffer(this.starVboGl);
    this.cube = null; this.sphereVao = this.sphereVbo = this.sphereIbo = this.starVao = this.starVboGl = null;
    this.faces = null; this.spherePos = null; this.sphereIdx = null; this.starBuf = null; this.active = false;
  }
}
