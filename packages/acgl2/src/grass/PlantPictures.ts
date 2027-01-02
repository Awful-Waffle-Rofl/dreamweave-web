/**
 * Draws the plant pictures (`shaders/plantPictures.ts`) into a texture array, a few a frame, each at every mip size. Done once, and again after a lost context.
 *
 * `step` belongs in the frame's preparation, before a frame target is bound: it draws into its own framebuffer and puts back the framebuffer, viewport and the rest of
 * what the state cache knew (`GlStateCache.beginOffscreen`, as `particles/GpuStore.ts` `flush` does). The pictures stay unbound until the pass that reads them binds
 * `texture` through the cache, on `PLANT_PICTURE_UNIT`.
 */
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import type { GlStateCache } from '../gl/GlStateCache.js';
import { uniformOf } from '../gl/Locations.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import { PLANT_PICTURE_UNIT } from '../gl/Units.js';
import { grassHash } from '../shaders/grass.js';
import { PLANT_LAYERS, PLANT_PICTURES, PLANT_SIZE } from '../shaders/plantPictures.js';

/** Pictures drawn by one `step`. */
export const PLANT_BAKE_PER_FRAME = 4;

const LEVELS = Math.log2(PLANT_SIZE) + 1;
/** The flat gravel is seen at a low angle. */
const ANISOTROPY = 4;

/**
 * Layers whose own number drew badly, with the number they take instead: layer 4 (a short tuft with every blade on one half of the card) and layer 30 (gravel that
 * was nearly all specks and read as a ring from far away). Looked at, not computed: after a change to the shapes or the table, look at the pictures again.
 */
const RESEEDED: Readonly<Record<number, number>> = { 4: 105, 30: 631 };

/**
 * A layer's seed is its number (from 1: the hash of 0 is 0) put through the hash. The shape code draws element i of a picture from seed + i * 0x9e3779b1, so seeds
 * that are multiples of that constant apart would draw variants sharing almost every blade or stone.
 */
const seedOf = (layer: number): number => grassHash(RESEEDED[layer] ?? layer + 1);

/** What the bake shader is told for each layer of the array. */
const LAYERS = (() => {
  const out: Array<{ kind: number; aspect: number; head: number; blades: readonly [number, number, number, number]; seed: number }> = [];
  for (const p of Object.values(PLANT_PICTURES)) {
    for (let i = 0; i < p.count; i++) out[p.first + i] = { kind: p.kind, aspect: p.aspect, head: p.head, blades: p.blades, seed: seedOf(p.first + i) };
  }
  return out;
})();

interface Bound {
  handle: WebGLProgram;
  pipeline: ExecPipeline;
  shape: WebGLUniformLocation | null;
  blades: WebGLUniformLocation | null;
  seed: WebGLUniformLocation | null;
}

export class PlantPictures {
  private pictures: WebGLTexture | null = null;
  private framebuffer: WebGLFramebuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  /** Layers drawn so far. */
  private next = 0;
  private bound: Bound | null = null;

  constructor(private readonly d: { gl: WebGL2RenderingContext; cache: GlStateCache; executor: Executor }) {}

  /** The finished array, or null until every picture is drawn. */
  get texture(): WebGLTexture | null { return this.next === PLANT_LAYERS ? this.pictures : null; }

  /** Draw up to PLANT_BAKE_PER_FRAME pictures with `prog` (the linked `grassBake` program). True once all are drawn; from then on it does nothing. */
  step(prog: LinkedProgram): boolean {
    if (this.next === PLANT_LAYERS) return true;
    const { gl, cache, executor } = this.d;
    if (this.pictures === null) this.make();
    const b = this.bound !== null && this.bound.handle === prog.handle ? this.bound : this.adopt(prog);

    cache.beginOffscreen(this.framebuffer!, PLANT_SIZE, PLANT_SIZE);
    executor.applyPipeline(b.pipeline);
    cache.colorMask(true, true, true, true); // alpha is the coverage: written whatever the executor is holding
    cache.bindVertexArray(this.vao);
    gl.disable(gl.RASTERIZER_DISCARD); // not shadowed: a leftover would leave every picture empty
    cache.note();
    const end = Math.min(this.next + PLANT_BAKE_PER_FRAME, PLANT_LAYERS);
    for (; this.next < end; this.next++) {
      const l = LAYERS[this.next]!;
      gl.uniform4f(b.shape, l.kind, l.aspect, l.head, 0);
      gl.uniform4f(b.blades, l.blades[0], l.blades[1], l.blades[2], l.blades[3]);
      gl.uniform1ui(b.seed, l.seed);
      cache.note(3);
      // every mip size is drawn by the shape code, never generateMipmap, so a thin blade keeps its width far away
      for (let m = 0; m < LEVELS; m++) {
        gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.pictures, m, this.next);
        cache.viewport(0, 0, PLANT_SIZE >> m, PLANT_SIZE >> m);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        cache.note(2);
      }
    }
    cache.endOffscreen();
    if (this.next < PLANT_LAYERS) return false;
    this.deleteTools();
    return true;
  }

  /** The context is gone and every object with it: forget them, and draw every picture again from the next `step`. */
  contextLost(): void {
    this.pictures = null; this.framebuffer = null; this.vao = null;
    this.bound = null;
    this.next = 0;
  }

  /** Delete what there is. A later `step` starts from the beginning. */
  dispose(): void {
    this.deleteTools();
    if (this.pictures !== null) this.d.gl.deleteTexture(this.pictures);
    this.contextLost();
  }

  /** The framebuffer and vertex array are only for drawing the pictures. */
  private deleteTools(): void {
    const gl = this.d.gl;
    if (this.framebuffer !== null) { gl.deleteFramebuffer(this.framebuffer); this.framebuffer = null; }
    if (this.vao !== null) { gl.deleteVertexArray(this.vao); this.vao = null; }
  }

  private make(): void {
    const { gl, cache } = this.d;
    this.pictures = gl.createTexture();
    cache.bindTextureArray(PLANT_PICTURE_UNIT, this.pictures);
    cache.activeTexture(PLANT_PICTURE_UNIT);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, LEVELS, gl.RGBA8, PLANT_SIZE, PLANT_SIZE, PLANT_LAYERS);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic') as { TEXTURE_MAX_ANISOTROPY_EXT: number } | null;
    if (aniso) gl.texParameterf(gl.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, ANISOTROPY);
    cache.note(6);
    cache.bindTextureArray(PLANT_PICTURE_UNIT, null);
    this.framebuffer = gl.createFramebuffer();
    this.vao = gl.createVertexArray();
  }

  private adopt(prog: LinkedProgram): Bound {
    const gl = this.d.gl;
    return this.bound = {
      handle: prog.handle,
      pipeline: { program: prog, blend: null, depthTest: false, depthWrite: false, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0 },
      shape: uniformOf(gl, prog.handle, 'u_bkK'),
      blades: uniformOf(gl, prog.handle, 'u_bkB'),
      seed: uniformOf(gl, prog.handle, 'u_bkS'),
    };
  }
}
