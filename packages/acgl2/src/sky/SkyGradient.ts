/**
 * The sky gradient sphere (M6): DreamWeave's own layer under the retail sky objects, drawn by acgl2 instead of three.js while acgl2 draws the sky.
 *
 * It is NOT retail (retail clears to the fog colour and draws the sky objects over it). three.js builds it (`SkyboxRenderer.skyMesh`: a 500-unit sphere
 * on the camera, back faces, no depth write, a ShaderMaterial written raw) and keeps its colours current; the host (dreamweave/acgl2/skyGradientAdopter.ts)
 * hands over its geometry once (`setGeometry`, mirrored, no second copy of the rules) and its state every frame (`setState`), and `active` says whether
 * `draw` draws this frame. The program (`shaders/skyGradient.ts`) is the material's own two lines.
 *
 * Every GL call happens inside `draw` (which `Acgl2.drawSky(t, 0)` runs first, before the sky objects): `setGeometry` and `setState` only touch CPU memory.
 *
 * Winding: the host's indices are wound for three's unmirrored view, where the sphere is drawn BACK faces only (BackSide). acgl2's view carries the AC mirror and
 * keeps CCW front, so a face three sees from behind is a front face here; the indices are kept as they are and the pipeline culls back faces, which draws
 * exactly the faces three drew (the horizon ring, which three draws front faces of, swaps two indices per triangle; this sphere must not).
 *
 * Allocation: a frame allocates nothing once the sphere is uploaded; `setGeometry` copies (rare: once per geometry object).
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';

export interface SkyGradientDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The linked `skygrad` program (replaced when the context is restored), or null while the programs are not linked. */
  program(): LinkedProgram | null;
  /** Bind the Frame block (the world's uniform buffers). */
  bindFrame(): void;
}

/** Frames the gradient may sit inactive (handed back to three) before its GPU objects are freed. */
export const GRADIENT_IDLE_FREE_FRAMES = 600;

export class SkyGradient {
  /** The host's word for this frame: true = `draw` draws the sphere; false = three.js still draws it. Set every frame the host adopts. */
  active = false;
  private pos: Float32Array | null = null;
  private idx: Uint32Array | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private ibo: WebGLBuffer | null = null;
  private dirty = false;
  private idle = 0;
  private uploads = 0;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private readonly rel = new Float32Array(3);
  private readonly centre = new Float32Array(3);
  private readonly top = new Float32Array(4);
  private readonly bottom = new Float32Array(4);
  private locProgram: WebGLProgram | null = null;
  private uRel: WebGLUniformLocation | null = null;
  private uCentre: WebGLUniformLocation | null = null;
  private uTop: WebGLUniformLocation | null = null;
  private uBottom: WebGLUniformLocation | null = null;
  private pipeline: ExecPipeline | null = null;
  private drawnTris = 0;

  constructor(private readonly d: SkyGradientDeps) {}

  /** Whether a sphere is held (geometry set and valid). */
  get hasGeometry(): boolean { return this.idx !== null; }
  get triangles(): number { return this.idx ? this.idx.length / 3 : 0; }
  get drawnTriangles(): number { return this.drawnTris; }
  get uploadCount(): number { return this.uploads; }

  /** Replace the sphere: positions (float triples) and triangle indices wound for the unmirrored view. Copies both. False (and no sphere held) for a shape it cannot take. */
  setGeometry(positions: ArrayLike<number>, indices: ArrayLike<number>): boolean {
    const n = (positions.length / 3) | 0;
    if (n === 0 || indices.length === 0 || indices.length % 3 !== 0) { this.pos = null; this.idx = null; this.dirty = false; return false; }
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n * 3; i++) pos[i] = positions[i];
    const idx = new Uint32Array(indices.length);
    for (let i = 0; i < indices.length; i++) { const v = indices[i]; if (!(v >= 0 && v < n)) { this.pos = null; this.idx = null; this.dirty = false; return false; } idx[i] = v; }
    this.pos = pos; this.idx = idx; this.dirty = true;
    return true;
  }

  /**
   * This frame's state: the mesh's world position (`cx, cy, cz`; the sphere is centred on the camera), the top and bottom colours with the material's `offset`
   * and `exponent`. Plain numbers (no vector objects), so a frame allocates nothing. The camera-relative offset is taken at `draw`, from the position `beginFrame` was given.
   */
  setState(cx: number, cy: number, cz: number, topR: number, topG: number, topB: number, offset: number, botR: number, botG: number, botB: number, exponent: number): void {
    this.cx = cx; this.cy = cy; this.cz = cz;
    this.centre[0] = cx; this.centre[1] = cy; this.centre[2] = cz;
    this.top[0] = topR; this.top[1] = topG; this.top[2] = topB; this.top[3] = offset;
    this.bottom[0] = botR; this.bottom[1] = botG; this.bottom[2] = botB; this.bottom[3] = exponent;
  }

  private free(): void {
    const gl = this.d.gl;
    if (this.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(this.vao); } // a deleted VAO that is still bound would leave the cache's shadow wrong
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.ibo) gl.deleteBuffer(this.ibo);
    this.vao = this.vbo = this.ibo = null;
  }

  private upload(): void {
    const gl = this.d.gl, cache = this.d.cache;
    if (!this.vao) { this.vao = gl.createVertexArray(); this.vbo = gl.createBuffer(); this.ibo = gl.createBuffer(); }
    cache.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.pos!, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.idx!, gl.STATIC_DRAW);
    cache.note(6);
    this.dirty = false;
    this.uploads++;
  }

  /** Draw the sphere (inside the host's reset bracket, before the sky objects). `cam` is the frame's camera position (f64). Returns the triangles drawn (0 while inactive or with no sphere). */
  draw(cam: Float64Array): number {
    this.drawnTris = 0;
    if (!this.active || !this.idx) {
      // Handed back for a long while: give the GPU memory back (the CPU copy re-uploads when drawing resumes).
      if (!this.active && this.idle < GRADIENT_IDLE_FREE_FRAMES && ++this.idle === GRADIENT_IDLE_FREE_FRAMES && this.vao) { this.free(); this.dirty = this.idx !== null; }
      return 0;
    }
    this.idle = 0;
    const prog = this.d.program();
    if (!prog) return 0;
    const gl = this.d.gl, cache = this.d.cache;
    if (this.locProgram !== prog.handle) {
      this.locProgram = prog.handle;
      this.uRel = gl.getUniformLocation(prog.handle, 'u_gradRel');
      this.uCentre = gl.getUniformLocation(prog.handle, 'u_gradCentre');
      this.uTop = gl.getUniformLocation(prog.handle, 'u_gradTop');
      this.uBottom = gl.getUniformLocation(prog.handle, 'u_gradBottom');
      // The sky never reads or writes depth (three's material writes none and nothing is in the depth buffer yet), culls the faces three left out, and blends nothing.
      this.pipeline = { program: prog, blend: null, depthTest: false, depthWrite: false, depthFunc: gl.ALWAYS, cullBack: true, colorWrite: true, pass: 0 };
    }
    if (this.dirty || !this.vao) this.upload();
    this.d.executor.applyPipeline(this.pipeline!);
    this.d.bindFrame();
    this.rel[0] = this.cx - cam[0]; this.rel[1] = this.cy - cam[1]; this.rel[2] = this.cz - cam[2]; // f64 difference, rounded once
    cache.uniform3fv(this.uRel, this.rel);
    cache.uniform3fv(this.uCentre, this.centre);
    cache.uniform4fv(this.uTop, this.top);
    cache.uniform4fv(this.uBottom, this.bottom);
    cache.bindVertexArray(this.vao);
    cache.drawElements(gl.TRIANGLES, this.idx.length, gl.UNSIGNED_INT, 0);
    this.drawnTris = this.idx.length / 3;
    return this.drawnTris;
  }

  /** The context was lost and restored: every GPU object is gone; the CPU copy re-uploads on the next `draw`. */
  contextLost(): void {
    this.vao = this.vbo = this.ibo = null;
    this.dirty = this.idx !== null;
    this.locProgram = null; this.pipeline = null;
  }

  dispose(): void {
    this.free();
    this.pos = null; this.idx = null; this.dirty = false;
  }
}
