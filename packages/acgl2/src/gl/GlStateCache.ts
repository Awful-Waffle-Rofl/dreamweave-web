/**
 * Redundant-state cache for the acgl2 GL core.
 *
 * Every setter compares against a shadow of what the context currently holds and issues the GL call only on a change.
 * `invalidate()` sets every shadow field to UNKNOWN (undefined), so the next set of each one always issues; the host calls it
 * whenever anything else (three.js) may have touched the context. Every GL call this class issues - state, bind, uniform
 * and draw - is counted in `stats.glCalls`; program switches and texture binds are counted separately.
 *
 * Draw-path helpers (`uniform2i`, `drawElements`, `drawElementsInstanced`, `multiDrawElements`) live here so they are counted
 * in the same place the state calls are. Upload paths in other modules that go around the cache call `note()` per GL call.
 *
 * Scope: only state the executor, the arenas and the uploads depend on is shadowed (see the fields below; includes frontFace,
 * alpha-to-coverage and the UNPACK_* pixel-store parameters, which three.js changes and never restores). ELEMENT_ARRAY_BUFFER is VAO
 * state and is never touched while another VAO is bound: bulk uploads use COPY_WRITE_BUFFER / COPY_READ_BUFFER targets.
 */

export interface GlStats {
  /** GL calls issued through the cache (and noted by upload paths) since the last resetFrame(). */
  glCalls: number;
  programSwitches: number;
  textureBinds: number;
  draws: number;
  triangles: number;
  /** Instances submitted by `drawArraysInstanced` (the grass lattice: every point is submitted, most are rejected in the vertex shader, so the count says nothing about what reaches the screen). NOT in `triangles`. */
  instances: number;
}

export function newStats(): GlStats {
  return { glCalls: 0, programSwitches: 0, textureBinds: 0, draws: 0, triangles: 0, instances: 0 };
}

/** The multi-draw extension surface the executor needs (WEBGL_multi_draw). */
export interface MultiDrawExt {
  multiDrawElementsWEBGL(
    mode: number, counts: Int32Array | number[], countsOffset: number, type: number,
    offsets: Int32Array | number[], offsetsOffset: number, drawcount: number,
  ): void;
}

export class GlStateCache {
  readonly stats: GlStats = newStats();

  private program: WebGLProgram | null | undefined;
  private vao: WebGLVertexArrayObject | null | undefined;
  private activeUnit: number | undefined;
  private readonly tex2d: Array<WebGLTexture | null | undefined> = [];
  private readonly texArray: Array<WebGLTexture | null | undefined> = [];
  private readonly texCube: Array<WebGLTexture | null | undefined> = [];
  private readonly uboBuf: Array<WebGLBuffer | null | undefined> = [];
  private readonly uboOffset: number[] = [];
  private readonly uboSize: number[] = [];

  private blend: boolean | undefined;
  private blendSrcRgb: number | undefined;
  private blendDstRgb: number | undefined;
  private blendSrcA: number | undefined;
  private blendDstA: number | undefined;
  private blendEqRgb: number | undefined;
  private blendEqA: number | undefined;
  private depthTest: boolean | undefined;
  private depthMaskOn: boolean | undefined;
  private depthFuncV: number | undefined;
  private cull: boolean | undefined;
  private cullFaceV: number | undefined;
  private frontFaceV: number | undefined;
  private a2c: boolean | undefined;
  private readonly pixelStore = new Map<number, number | boolean>();
  private cmR: boolean | undefined;
  private cmG: boolean | undefined;
  private cmB: boolean | undefined;
  private cmA: boolean | undefined;
  private stencil: boolean | undefined;
  private polyOffset: boolean | undefined;
  private polyFactor: number | undefined;
  private polyUnits: number | undefined;
  private scissor: boolean | undefined;
  private scX: number | undefined;
  private scY: number | undefined;
  private scW: number | undefined;
  private scH: number | undefined;
  private vpX: number | undefined;
  private vpY: number | undefined;
  private vpW: number | undefined;
  private vpH: number | undefined;
  private drawFb: WebGLFramebuffer | null | undefined;
  /** What `beginOffscreen` found (undefined: the shadow did not know it). */
  private offProgram: WebGLProgram | null | undefined;
  private offVao: WebGLVertexArrayObject | null | undefined;
  private offFb: WebGLFramebuffer | null = null;
  private offBlend: boolean | undefined;
  private offDepthTest: boolean | undefined;
  private offDepthMask: boolean | undefined;
  private offCull: boolean | undefined;
  private offStencil: boolean | undefined;
  private offScissor: boolean | undefined;
  private offR: boolean | undefined;
  private offG: boolean | undefined;
  private offB: boolean | undefined;
  private offA: boolean | undefined;
  private offX: number | undefined;
  private offY: number | undefined;
  private offW: number | undefined;
  private offH: number | undefined;

  constructor(readonly gl: WebGL2RenderingContext) {}

  /** Zero the per-frame counters (the shadow state is kept). */
  resetFrame(): void {
    const s = this.stats;
    s.glCalls = 0; s.programSwitches = 0; s.textureBinds = 0; s.draws = 0; s.triangles = 0; s.instances = 0;
  }

  /** Count `n` GL calls made outside the cache (an upload path). */
  note(n = 1): void { this.stats.glCalls += n; }

  /** Forget everything: the next set of every field issues its call. Counters are kept. */
  invalidate(): void {
    this.program = undefined;
    this.vao = undefined;
    this.activeUnit = undefined;
    this.tex2d.fill(undefined); // not `length = 0`: units 16 and 17 (particle records) would grow the backing store again every frame
    this.texArray.length = 0;
    this.texCube.length = 0;
    this.uboBuf.length = 0;
    this.uboOffset.length = 0;
    this.uboSize.length = 0;
    this.blend = undefined;
    this.blendSrcRgb = this.blendDstRgb = this.blendSrcA = this.blendDstA = undefined;
    this.blendEqRgb = this.blendEqA = undefined;
    this.depthTest = undefined; this.depthMaskOn = undefined; this.depthFuncV = undefined;
    this.cull = undefined; this.cullFaceV = undefined; this.frontFaceV = undefined; this.a2c = undefined;
    this.pixelStore.clear();
    this.cmR = this.cmG = this.cmB = this.cmA = undefined;
    this.stencil = undefined;
    this.polyOffset = undefined; this.polyFactor = undefined; this.polyUnits = undefined;
    this.scissor = undefined;
    this.scX = this.scY = this.scW = this.scH = undefined;
    this.vpX = this.vpY = this.vpW = this.vpH = undefined;
    this.drawFb = undefined;
  }

  // ---------------------------------------------------------------------------------------------------- program / vao

  useProgram(p: WebGLProgram | null): boolean {
    if (this.program === p) return false;
    this.gl.useProgram(p);
    this.program = p;
    this.stats.glCalls++;
    this.stats.programSwitches++;
    return true;
  }

  bindVertexArray(v: WebGLVertexArrayObject | null): void {
    if (this.vao === v) return;
    this.gl.bindVertexArray(v);
    this.vao = v;
    this.stats.glCalls++;
  }

  // ---------------------------------------------------------------------------------------------------- textures

  activeTexture(unit: number): void {
    if (this.activeUnit === unit) return;
    this.gl.activeTexture(this.gl.TEXTURE0 + unit);
    this.activeUnit = unit;
    this.stats.glCalls++;
  }

  bindTexture2D(unit: number, tex: WebGLTexture | null): void {
    if (this.tex2d[unit] === tex) return;
    this.activeTexture(unit);
    this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
    this.tex2d[unit] = tex;
    this.stats.glCalls++;
    this.stats.textureBinds++;
  }

  /** A cube map on `unit` (the horizon ring's haze probe: a texture the host owns). */
  bindTextureCube(unit: number, tex: WebGLTexture | null): void {
    if (this.texCube[unit] === tex) return;
    this.activeTexture(unit);
    this.gl.bindTexture(this.gl.TEXTURE_CUBE_MAP, tex);
    this.texCube[unit] = tex;
    this.stats.glCalls++;
    this.stats.textureBinds++;
  }

  bindTextureArray(unit: number, tex: WebGLTexture | null): void {
    if (this.texArray[unit] === tex) return;
    this.activeTexture(unit);
    this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, tex);
    this.texArray[unit] = tex;
    this.stats.glCalls++;
    this.stats.textureBinds++;
  }

  // ---------------------------------------------------------------------------------------------------- uniform buffers

  bindBufferBase(index: number, buf: WebGLBuffer | null): void {
    if (this.uboBuf[index] === buf && this.uboOffset[index] === 0 && this.uboSize[index] === -1) return;
    this.gl.bindBufferBase(this.gl.UNIFORM_BUFFER, index, buf);
    this.uboBuf[index] = buf; this.uboOffset[index] = 0; this.uboSize[index] = -1;
    this.stats.glCalls++;
  }

  bindBufferRange(index: number, buf: WebGLBuffer | null, offset: number, size: number): void {
    if (this.uboBuf[index] === buf && this.uboOffset[index] === offset && this.uboSize[index] === size) return;
    this.gl.bindBufferRange(this.gl.UNIFORM_BUFFER, index, buf, offset, size);
    this.uboBuf[index] = buf; this.uboOffset[index] = offset; this.uboSize[index] = size;
    this.stats.glCalls++;
  }

  // ---------------------------------------------------------------------------------------------------- fixed-function state

  private cap(flag: number, on: boolean): void {
    if (on) this.gl.enable(flag); else this.gl.disable(flag);
    this.stats.glCalls++;
  }

  setBlend(on: boolean): void {
    if (this.blend === on) return;
    this.cap(this.gl.BLEND, on);
    this.blend = on;
  }

  blendFuncSeparate(srcRgb: number, dstRgb: number, srcA: number, dstA: number): void {
    if (this.blendSrcRgb === srcRgb && this.blendDstRgb === dstRgb && this.blendSrcA === srcA && this.blendDstA === dstA) return;
    this.gl.blendFuncSeparate(srcRgb, dstRgb, srcA, dstA);
    this.blendSrcRgb = srcRgb; this.blendDstRgb = dstRgb; this.blendSrcA = srcA; this.blendDstA = dstA;
    this.stats.glCalls++;
  }

  blendEquationSeparate(rgb: number, a: number): void {
    if (this.blendEqRgb === rgb && this.blendEqA === a) return;
    this.gl.blendEquationSeparate(rgb, a);
    this.blendEqRgb = rgb; this.blendEqA = a;
    this.stats.glCalls++;
  }

  setDepthTest(on: boolean): void {
    if (this.depthTest === on) return;
    this.cap(this.gl.DEPTH_TEST, on);
    this.depthTest = on;
  }

  depthMask(on: boolean): void {
    if (this.depthMaskOn === on) return;
    this.gl.depthMask(on);
    this.depthMaskOn = on;
    this.stats.glCalls++;
  }

  depthFunc(f: number): void {
    if (this.depthFuncV === f) return;
    this.gl.depthFunc(f);
    this.depthFuncV = f;
    this.stats.glCalls++;
  }

  setCull(on: boolean): void {
    if (this.cull === on) return;
    this.cap(this.gl.CULL_FACE, on);
    this.cull = on;
  }

  cullFace(face: number): void {
    if (this.cullFaceV === face) return;
    this.gl.cullFace(face);
    this.cullFaceV = face;
    this.stats.glCalls++;
  }

  /** gl.frontFace: three leaves CW set after a mirrored object, so every pipeline sets it explicitly. */
  frontFace(mode: number): void {
    if (this.frontFaceV === mode) return;
    this.gl.frontFace(mode);
    this.frontFaceV = mode;
    this.stats.glCalls++;
  }

  /** SAMPLE_ALPHA_TO_COVERAGE: three enables it per foliage material and leaves it on. */
  setAlphaToCoverage(on: boolean): void {
    if (this.a2c === on) return;
    this.cap(this.gl.SAMPLE_ALPHA_TO_COVERAGE, on);
    this.a2c = on;
  }

  colorMask(r: boolean, g: boolean, b: boolean, a: boolean): void {
    if (this.cmR === r && this.cmG === g && this.cmB === b && this.cmA === a) return;
    this.gl.colorMask(r, g, b, a);
    this.cmR = r; this.cmG = g; this.cmB = b; this.cmA = a;
    this.stats.glCalls++;
  }

  setStencilTest(on: boolean): void {
    if (this.stencil === on) return;
    this.cap(this.gl.STENCIL_TEST, on);
    this.stencil = on;
  }

  /** Enable/disable POLYGON_OFFSET_FILL and set its factor/units (units are only sent while enabled). */
  setPolygonOffset(on: boolean, factor = 0, units = 0): void {
    if (this.polyOffset !== on) {
      this.cap(this.gl.POLYGON_OFFSET_FILL, on);
      this.polyOffset = on;
    }
    if (on && (this.polyFactor !== factor || this.polyUnits !== units)) {
      this.gl.polygonOffset(factor, units);
      this.polyFactor = factor; this.polyUnits = units;
      this.stats.glCalls++;
    }
  }

  /** The draw framebuffer the shadow believes is bound; undefined = unknown (after `invalidate`). */
  get drawFramebuffer(): WebGLFramebuffer | null | undefined { return this.drawFb; }

  setScissorTest(on: boolean): void {
    if (this.scissor === on) return;
    this.cap(this.gl.SCISSOR_TEST, on);
    this.scissor = on;
  }

  scissorBox(x: number, y: number, w: number, h: number): void {
    if (this.scX === x && this.scY === y && this.scW === w && this.scH === h) return;
    this.gl.scissor(x, y, w, h);
    this.scX = x; this.scY = y; this.scW = w; this.scH = h;
    this.stats.glCalls++;
  }

  viewport(x: number, y: number, w: number, h: number): void {
    if (this.vpX === x && this.vpY === y && this.vpW === w && this.vpH === h) return;
    this.gl.viewport(x, y, w, h);
    this.vpX = x; this.vpY = y; this.vpW = w; this.vpH = h;
    this.stats.glCalls++;
  }

  bindDrawFramebuffer(fb: WebGLFramebuffer | null): void {
    if (this.drawFb === fb) return;
    this.gl.bindFramebuffer(this.gl.DRAW_FRAMEBUFFER, fb);
    this.drawFb = fb;
    this.stats.glCalls++;
  }

  // ---------------------------------------------------------------------------------------------------- a pass of its own

  /**
   * Start a pass into a target of its own (`fb`, `w` x `h`): blend, depth test and write, cull, stencil and scissor off, every colour channel written.
   * `endOffscreen` puts back what the shadow knew. Not re-entrant.
   */
  beginOffscreen(fb: WebGLFramebuffer, w: number, h: number): void {
    this.offProgram = this.program; this.offVao = this.vao;
    // the framebuffer is restored even when the shadow does not know it: a caller may have bound its target with raw GL (the query returns the object, it allocates nothing)
    this.offFb = this.drawFb !== undefined ? this.drawFb : (this.gl.getParameter(this.gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null);
    this.offBlend = this.blend; this.offDepthTest = this.depthTest; this.offDepthMask = this.depthMaskOn; this.offCull = this.cull; this.offStencil = this.stencil; this.offScissor = this.scissor;
    this.offR = this.cmR; this.offG = this.cmG; this.offB = this.cmB; this.offA = this.cmA;
    this.offX = this.vpX; this.offY = this.vpY; this.offW = this.vpW; this.offH = this.vpH;
    this.bindDrawFramebuffer(fb);
    this.viewport(0, 0, w, h);
    this.setBlend(false); this.setDepthTest(false); this.depthMask(false); this.setCull(false); this.setStencilTest(false); this.setScissorTest(false);
    this.colorMask(true, true, true, true);
  }

  /**
   * Put back the framebuffer and every other value the shadow knew at `beginOffscreen`. What it did not know stays as the pass set it, which is GL's default
   * for each but the depth write (put back to its default, on), and the shadow says so; an unknown viewport is forgotten, so the next `viewport` call is issued whatever it asks for (every draw that has a target sets it).
   */
  endOffscreen(): void {
    this.bindDrawFramebuffer(this.offFb);
    if (this.offX !== undefined) this.viewport(this.offX, this.offY!, this.offW!, this.offH!); else this.vpX = this.vpY = this.vpW = this.vpH = undefined;
    if (this.offProgram !== undefined) this.useProgram(this.offProgram);
    this.bindVertexArray(this.offVao ?? null); // never leave the pass's own vertex array bound: element-buffer binds would land in it
    if (this.offBlend !== undefined) this.setBlend(this.offBlend);
    if (this.offDepthTest !== undefined) this.setDepthTest(this.offDepthTest);
    this.depthMask(this.offDepthMask ?? true);
    if (this.offCull !== undefined) this.setCull(this.offCull);
    if (this.offStencil !== undefined) this.setStencilTest(this.offStencil);
    if (this.offScissor !== undefined) this.setScissorTest(this.offScissor);
    if (this.offR !== undefined) this.colorMask(this.offR, this.offG!, this.offB!, this.offA!);
    this.offProgram = undefined; this.offVao = undefined; this.offFb = null;
  }

  // ---------------------------------------------------------------------------------------------------- pixel store

  /** gl.pixelStorei, shadowed (a pixel-store value is context state three.js changes before its own uploads). */
  pixelStorei(pname: number, value: number | boolean): void {
    if (this.pixelStore.get(pname) === value) return;
    this.gl.pixelStorei(pname, value as number);
    this.pixelStore.set(pname, value);
    this.stats.glCalls++;
  }

  /** gl.pixelStorei always issued (the shadow is refreshed but never consulted). */
  private pixelStoreDirect(pname: number, value: number | boolean): void {
    this.gl.pixelStorei(pname, value as number);
    this.pixelStore.set(pname, value);
    this.stats.glCalls++;
  }

  /**
   * Put every UNPACK_* parameter an upload depends on into the state our uploads assume: no flip, no premultiply, no colour
   * space conversion, tightly packed (alignment 4 is the default and right for the RGBA / RGBA32F rows uploaded), no row length,
   * image height or skip. Call before every texSubImage*: three.js sets FLIP_Y / PREMULTIPLY per texture and never restores them.
   *
   * The three values three.js itself changes between our passes (FLIP_Y, PREMULTIPLY, COLORSPACE_CONVERSION) are issued directly
   * every call and bypass the shadow: if the host forgot `invalidateGlState()` after three uploaded a texture, a shadow hit would
   * skip the call and the upload would silently flip or premultiply (INVALID_OPERATION for texSubImage3D). Uploads only happen
   * when something is dirty, so three calls per upload cost nothing measurable. The other six keep the shadow.
   */
  unpackDefaults(): void {
    const gl = this.gl;
    this.pixelStoreDirect(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.pixelStoreDirect(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    this.pixelStoreDirect(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    this.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    this.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    this.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
    this.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    this.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    this.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
  }

  // ---------------------------------------------------------------------------------------------------- uniforms and draws

  uniform1i(loc: WebGLUniformLocation | null, v: number): void {
    this.gl.uniform1i(loc, v);
    this.stats.glCalls++;
  }

  uniform2i(loc: WebGLUniformLocation | null, a: number, b: number): void {
    this.gl.uniform2i(loc, a, b);
    this.stats.glCalls++;
  }

  uniform3fv(loc: WebGLUniformLocation | null, v: Float32Array): void {
    this.gl.uniform3fv(loc, v);
    this.stats.glCalls++;
  }

  uniform4fv(loc: WebGLUniformLocation | null, v: Float32Array): void {
    this.gl.uniform4fv(loc, v);
    this.stats.glCalls++;
  }

  uniform1iv(loc: WebGLUniformLocation | null, v: Int32Array, srcOffset = 0, srcLength = 0): void {
    this.gl.uniform1iv(loc, v, srcOffset, srcLength);
    this.stats.glCalls++;
  }

  drawElements(mode: number, count: number, type: number, byteOffset: number): void {
    this.gl.drawElements(mode, count, type, byteOffset);
    this.stats.glCalls++;
    this.stats.draws++;
    this.stats.triangles += (count / 3) | 0;
  }

  /**
   * An attribute-less instanced draw (the grass pass). It counts one GL call and one draw, and adds `instances` to `stats.instances`; it adds NOTHING to `triangles`: the lattice is a submission
   * count (most points are rejected in the vertex shader and emit no triangle), so a triangle figure computed from it would report millions of triangles that never rasterise.
   */
  drawArraysInstanced(mode: number, first: number, count: number, instances: number): void {
    this.gl.drawArraysInstanced(mode, first, count, instances);
    this.stats.glCalls++;
    this.stats.draws++;
    this.stats.instances += instances;
  }

  drawElementsInstanced(mode: number, count: number, type: number, byteOffset: number, instances: number): void {
    this.gl.drawElementsInstanced(mode, count, type, byteOffset, instances);
    this.stats.glCalls++;
    this.stats.draws++;
    this.stats.triangles += ((count / 3) | 0) * instances;
  }

  /** One multi-draw call: `drawcount` sub-draws, `counts`/`offsets` (byte offsets) read from the given arrays. */
  multiDrawElements(
    ext: MultiDrawExt, mode: number, counts: Int32Array, offsets: Int32Array, drawcount: number, type: number,
  ): void {
    ext.multiDrawElementsWEBGL(mode, counts, 0, type, offsets, 0, drawcount);
    this.stats.glCalls++;
    this.stats.draws += drawcount;
    let tris = 0;
    for (let i = 0; i < drawcount; i++) tris += (counts[i] / 3) | 0;
    this.stats.triangles += tris;
  }
}
