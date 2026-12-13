/**
 * The horizon ring (M6): DreamWeave Enhanced's distant low-poly terrain ring, drawn by acgl2 instead of three.js.
 *
 * It is NOT retail. The host (dreamweave/acgl2/horizonAdopter.ts) owns the geometry and its lifecycle (the three-side `dreamweave/gfx/horizon`
 * installer decides which sectors exist, builds them and keeps them current; there is no second simulation) and hands each sector to this class:
 * `set(key, positions, normals, colors, indices)` replaces sector `key`'s geometry, `remove(key)` drops it, `setHaze` carries the fog colour's haze
 * inputs (the host's sky probe cube), and `active` says whether `draw` draws this frame at all. The program (`shaders/horizon.ts`) takes three's
 * Lambert + vertex colour + haze-fog result; see that file for exactly what is and is not reproduced.
 *
 * Every GL call happens inside `draw` (which `Acgl2.drawOpaque` runs after the world list, inside the host's reset bracket): `set` and `remove`
 * only touch CPU memory and queue the GPU work, so the host may call them at any point of its frame without disturbing three.js's GL state shadow.
 *
 * Winding: the host's sector indices are wound for three's unmirrored right-handed view (front faces +y); acgl2's view carries the AC mirror and
 * keeps CCW front, so `set` swaps two indices per triangle (the same swap `ModelLib.addMesh` does).
 *
 * Allocation: a frame allocates nothing once the sectors are uploaded; `set` allocates its interleaved copy (a sector rebuild is rare).
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import { TEX_UNIT_HAZE } from '../gl/Units.js';

/** Floats per vertex of the interleaved buffer: position, normal, colour. */
const FLOATS = 9;
const STRIDE = FLOATS * 4;
/** Polygon offset of the three material (`createRingMaterial`): where the ring meets real terrain, the terrain wins the depth test. */
export const RING_POLY_OFFSET_FACTOR = 1;
export const RING_POLY_OFFSET_UNITS = 4;

interface Sector {
  key: number;
  /** Interleaved vertices (position, normal, colour) and the index buffer, kept on the CPU for upload and for a lost context. */
  verts: Float32Array;
  idx: Uint32Array;
  vao: WebGLVertexArrayObject | null;
  vbo: WebGLBuffer | null;
  ibo: WebGLBuffer | null;
  dirty: boolean;
}

export interface HorizonRingDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  /** The linked `horizon` program (replaced when the context is restored), or null while the programs are not linked. */
  program(): LinkedProgram | null;
  /** Bind the Frame block (the world's uniform buffers). */
  bindFrame(): void;
}

export interface HorizonRingStats {
  sectors: number;
  triangles: number;
  /** Sectors uploaded to the GPU, cumulative (a rebuild or a context restore). */
  uploads: number;
  /** Triangles `draw` issued in the last call (0 while inactive). */
  drawnTriangles: number;
}

export class HorizonRing {
  /** The host's word for this frame: true = `draw` draws the sectors; false = three.js still draws the ring. Set every frame the host adopts. */
  active = false;
  private readonly byKey = new Map<number, Sector>();
  private readonly list: Sector[] = [];
  private readonly garbage: Sector[] = [];
  private cube: WebGLTexture | null = null;
  private readonly haze = new Float32Array(4);
  private readonly rel = new Float32Array(3);
  private locProgram: WebGLProgram | null = null;
  private uRel: WebGLUniformLocation | null = null;
  private uHaze: WebGLUniformLocation | null = null;
  private pipeline: ExecPipeline | null = null;
  private drawnTris = 0;
  private uploads = 0;
  private tris = 0;

  constructor(private readonly d: HorizonRingDeps) {}

  /** Replace sector `key`'s geometry (positions, normals, colours: float triples; indices: triangles wound for the unmirrored view). Copies everything. */
  set(key: number, positions: ArrayLike<number>, normals: ArrayLike<number>, colors: ArrayLike<number>, indices: ArrayLike<number>): boolean {
    const n = (positions.length / 3) | 0;
    if (n === 0 || indices.length === 0 || indices.length % 3 !== 0 || normals.length < n * 3 || colors.length < n * 3) { this.remove(key); return false; }
    const verts = new Float32Array(n * FLOATS);
    for (let i = 0, o = 0; i < n; i++, o += FLOATS) {
      const p = i * 3;
      verts[o] = positions[p]; verts[o + 1] = positions[p + 1]; verts[o + 2] = positions[p + 2];
      verts[o + 3] = normals[p]; verts[o + 4] = normals[p + 1]; verts[o + 5] = normals[p + 2];
      verts[o + 6] = colors[p]; verts[o + 7] = colors[p + 1]; verts[o + 8] = colors[p + 2];
    }
    const idx = new Uint32Array(indices.length);
    for (let i = 0; i < indices.length; i += 3) { idx[i] = indices[i]; idx[i + 1] = indices[i + 2]; idx[i + 2] = indices[i + 1]; }
    let s = this.byKey.get(key);
    if (!s) {
      s = { key, verts, idx, vao: null, vbo: null, ibo: null, dirty: true };
      this.byKey.set(key, s);
      this.list.push(s);
      this.tris += idx.length / 3;
      return true;
    }
    this.tris += (idx.length - s.idx.length) / 3;
    s.verts = verts; s.idx = idx; s.dirty = true;
    return true;
  }

  /** Drop sector `key` (its GPU objects are freed by the next `draw`). */
  remove(key: number): boolean {
    const s = this.byKey.get(key);
    if (!s) return false;
    this.byKey.delete(key);
    const i = this.list.indexOf(s);
    if (i >= 0) { this.list[i] = this.list[this.list.length - 1]; this.list.pop(); }
    this.tris -= s.idx.length / 3;
    if (s.vao || s.vbo || s.ibo) this.garbage.push(s);
    return true;
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(this.list[i].key);
  }

  /** The haze inputs of the fog colour: the host's probe cube (null = none), k * on (0 = the plain fog colour), and the flat-magenta probe switch. */
  setHaze(cube: WebGLTexture | null, kOn: number, probe: boolean): void {
    this.cube = cube;
    this.haze[0] = kOn; this.haze[1] = probe ? 1 : 0; this.haze[2] = cube ? 1 : 0;
  }

  get stats(): HorizonRingStats {
    return { sectors: this.list.length, triangles: this.tris, uploads: this.uploads, drawnTriangles: this.drawnTris };
  }

  has(key: number): boolean { return this.byKey.has(key); }
  get count(): number { return this.list.length; }

  private free(s: Sector): void {
    const gl = this.d.gl;
    if (s.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(s.vao); } // a deleted VAO that is still bound would leave the cache's shadow wrong
    if (s.vbo) gl.deleteBuffer(s.vbo);
    if (s.ibo) gl.deleteBuffer(s.ibo);
    s.vao = s.vbo = s.ibo = null;
  }

  private upload(s: Sector): void {
    const gl = this.d.gl, cache = this.d.cache;
    if (!s.vao) { s.vao = gl.createVertexArray(); s.vbo = gl.createBuffer(); s.ibo = gl.createBuffer(); }
    cache.bindVertexArray(s.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, s.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, s.verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, STRIDE, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, STRIDE, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, STRIDE, 24);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, s.idx, gl.STATIC_DRAW);
    cache.note(9);
    s.dirty = false;
    this.uploads++;
  }

  /**
   * Draw every sector (after the world's opaque list, inside the host's reset bracket). `cam` is the frame's camera position (f64). Returns the triangles drawn.
   * Frees queued GPU objects and uploads dirty sectors first, whether or not the ring is active, so no GL object outlives its sector.
   */
  draw(cam: Float64Array): number {
    for (let i = this.garbage.length - 1; i >= 0; i--) this.free(this.garbage.pop()!);
    this.drawnTris = 0;
    if (!this.active || this.list.length === 0) return 0;
    const prog = this.d.program();
    if (!prog) return 0;
    const gl = this.d.gl, cache = this.d.cache;
    if (this.locProgram !== prog.handle) {
      this.locProgram = prog.handle;
      this.uRel = gl.getUniformLocation(prog.handle, 'u_ringRel');
      this.uHaze = gl.getUniformLocation(prog.handle, 'u_haze');
      this.pipeline = {
        program: prog, blend: null, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, colorWrite: true, pass: 0,
        polygonOffset: { factor: RING_POLY_OFFSET_FACTOR, units: RING_POLY_OFFSET_UNITS },
      };
    }
    for (let i = 0; i < this.list.length; i++) if (this.list[i].dirty) this.upload(this.list[i]);
    this.d.executor.applyPipeline(this.pipeline!);
    this.d.bindFrame();
    if (this.cube) cache.bindTextureCube(TEX_UNIT_HAZE, this.cube);
    this.rel[0] = -cam[0]; this.rel[1] = -cam[1]; this.rel[2] = -cam[2];
    cache.uniform3fv(this.uRel, this.rel);
    cache.uniform4fv(this.uHaze, this.haze);
    let tris = 0;
    for (let i = 0; i < this.list.length; i++) {
      const s = this.list[i];
      cache.bindVertexArray(s.vao);
      cache.drawElements(gl.TRIANGLES, s.idx.length, gl.UNSIGNED_INT, 0);
      tris += s.idx.length / 3;
    }
    this.drawnTris = tris;
    return tris;
  }

  /** The context was lost and restored: every GPU object is gone; the CPU copies re-upload on the next `draw`. */
  contextLost(): void {
    this.garbage.length = 0;
    for (const s of this.list) { s.vao = s.vbo = s.ibo = null; s.dirty = true; }
    this.locProgram = null; this.pipeline = null;
  }

  dispose(): void {
    for (const s of this.list) this.free(s);
    for (const s of this.garbage) this.free(s);
    this.list.length = 0; this.garbage.length = 0; this.byKey.clear();
    this.tris = 0;
  }
}
