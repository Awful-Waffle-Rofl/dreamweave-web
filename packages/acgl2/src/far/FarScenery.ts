/**
 * Far scenery (Enhanced, NOT retail): the trees, large bushes and rocks of every loaded terrain block past the object ring (retail builds scenery on the 3x3 blocks round the player only), so a
 * wooded hillside stays wooded to the edge of the drawn landscape.
 *
 * How it stays cheap:
 *  - a tree is ONE upright card (4 vertices) showing a picture of its real model, baked on the card at run time from the player's own game files (`FAR_VIEWS` directions, colour and normal, so it is lit by the
 *    frame's sun and ambient like the real one). Nothing is shipped or stored;
 *  - blocks are grouped in sectors of 4x4. A sector is one instance buffer and one instanced draw, culled by its bounding sphere, its instances sorted tallest first so the draw stops where they get smaller
 *    than `minPx` pixels (each one fades out over the last part, no popping);
 *  - placements come from the same `generateScenery` the near blocks use (same trees, same places), built nearest first inside a time budget per frame.
 *
 * In a block whose real objects are shown (`setNear`) a card draws only past the distance where retail stops drawing the real model, so a tree is a model or a card, never both.
 */
import type { SceneryPlacement } from '@ac/world-geom';
import type { GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import type { ModelLib, ObjectRec } from '../world/ModelLib.js';
import { TEX_UNIT_ARRAY, TEX_UNIT_HAZE, TEX_UNIT_SURFACES, TEX_UNIT_TERRAIN } from '../gl/Units.js';
import { PIPE_MESH_OPAQUE } from '../draw/Pipelines.js';
import { structuralMisses } from '../world/MissGate.js';
import { Frustum } from '../world/Frustum.js';
import { uniformOf } from '../gl/Locations.js';
import { FAR_DEFAULTS, type FarInput } from './contract.js';
import { FAR_MAX_MODELS, FAR_SS, FAR_VIEWS, FAR_VIEW_H, FAR_VIEW_W } from '../shaders/far.js';

const BLOCK = 192;
/** Blocks per sector side (a power of two). */
const SECTOR_SHIFT = 2;
const SECTOR = 1 << SECTOR_SHIFT;
/** Bytes per instance: x, y, z, scale (f32) and model, yaw, tint, spare (u8). */
const STRIDE = 20;

export interface FarStats { blocks: number; waiting: number; models: number; instances: number; drawnInstances: number; draws: number; sectors: number; samples: number; buildMs: number; bakes: number; textureBytes: number }

export interface FarDeps {
  gl: WebGL2RenderingContext;
  cache: GlStateCache;
  executor: Executor;
  lib(): ModelLib | null;
  program(name: 'far' | 'farBake' | 'farResolve'): LinkedProgram | null;
  bindFrame(): void;
  /** Upload what the bake samples (arena, texture arrays, surface records) and return the arena's vertex array. */
  prepareBake(): WebGLVertexArrayObject | null;
  bucketTexture(bucket: number): WebGLTexture | null;
  surfaceTexture(): WebGLTexture | null;
  /** The haze cube of this frame, or null. */
  hazeCube(): WebGLTexture | null;
  /** The far scenery of a loaded block, seated on its drawn ground; null while a file it needs is on its way or the block is not loaded. */
  placements(id: number): SceneryPlacement[] | null;
  now(): number;
}

interface Model { index: number; objId: number; halfW: number; y0: number; y1: number; depth: number; rec: ObjectRec | null; baked: boolean; height: number; deg: Array<readonly GfxObjLOD[]> }
interface Block { id: number; n: number; data: ArrayBuffer | null; near: boolean; sector: number }
interface Sector { key: number; ox: number; oz: number; blocks: Set<Block>; vao: WebGLVertexArrayObject | null; vbo: WebGLBuffer | null; n: number; heights: Float32Array; dirty: boolean; cx: number; cy: number; cz: number; r: number; dist: number }

const sectorKeyOf = (id: number): number => ((((id >>> 24) & 0xff) >> SECTOR_SHIFT) << 8) | (((id >>> 16) & 0xff) >> SECTOR_SHIFT);

export class FarScenery {
  private readonly blocks = new Map<number, Block>();
  private readonly sectors = new Map<number, Sector>();
  private queue: number[] = [];
  private queueSorted = -1;
  private readonly models = new Map<number, Model | null>();
  private readonly table = new Float32Array(FAR_MAX_MODELS * 4);
  private modelN = 0;
  private bakeQueue: Model[] = [];
  private colorTex: WebGLTexture | null = null;
  private normalTex: WebGLTexture | null = null;
  private bakeC: WebGLTexture | null = null;
  private bakeN: WebGLTexture | null = null;
  private bakeZ: WebGLRenderbuffer | null = null;
  private bakeFb: WebGLFramebuffer | null = null;
  private layerFb: WebGLFramebuffer | null = null;
  private emptyVao: WebGLVertexArrayObject | null = null;
  private readonly frustum = new Frustum();
  private readonly visible: Sector[] = [];
  private pipe: ExecPipeline | null = null;
  private pipeA2c: ExecPipeline | null = null;
  private pipeProg: WebGLProgram | null = null;
  private loc: { sec: WebGLUniformLocation | null; chr: WebGLUniformLocation | null; far: WebGLUniformLocation | null; model: WebGLUniformLocation | null } | null = null;
  private readonly uFar = new Float32Array(4);
  private readonly uSec = new Float32Array(3);
  private readonly cam = new Float64Array(3);
  private readonly uChar = new Float32Array(4);
  private degMul = 0;
  private degDist = 50;
  private pxPerM = 1;
  private input: FarInput = { ...FAR_DEFAULTS };
  readonly stats: FarStats = { blocks: 0, waiting: 0, models: 0, instances: 0, drawnInstances: 0, draws: 0, sectors: 0, samples: 0, buildMs: 0, bakes: 0, textureBytes: 0 };
  /** Heights under this (metres, scaled) never get a card. */
  static readonly MIN_HEIGHT_M = 1.8;

  constructor(private readonly d: FarDeps) {}

  // ------------------------------------------------------------------------------------------------------------------ blocks
  /** A terrain block loaded (`near`: its real objects are shown). */
  add(id: number, near: boolean): void {
    const have = this.blocks.get(id);
    if (have) { this.setNear(id, near); return; }
    this.blocks.set(id, { id, n: 0, data: null, near, sector: sectorKeyOf(id) });
    this.queue.push(id); this.queueSorted = -1;
  }
  remove(id: number): void {
    const b = this.blocks.get(id);
    if (!b) return;
    this.blocks.delete(id);
    const s = this.sectors.get(b.sector);
    if (s && s.blocks.delete(b)) { s.dirty = true; if (s.blocks.size === 0) { this.freeSector(s); this.sectors.delete(s.key); } }
  }
  setNear(id: number, near: boolean): void {
    const b = this.blocks.get(id);
    if (!b || b.near === near) return;
    b.near = near;
    const s = this.sectors.get(b.sector);
    if (s) s.dirty = true;
  }

  private build(b: Block): boolean {
    const pl = this.d.placements(b.id);
    if (pl === null) return false;
    const bx = (b.id >>> 24) & 0xff, by = (b.id >>> 16) & 0xff;
    const ox = (bx & (SECTOR - 1)) * BLOCK, oz = (by & (SECTOR - 1)) * BLOCK;
    const buf = new ArrayBuffer(pl.length * STRIDE);
    const f = new Float32Array(buf), u = new Uint8Array(buf);
    let n = 0;
    for (const p of pl) {
      const m = this.modelOf(p.objId);
      if (m === undefined) return false; // a model file is on its way
      if (m === null || m.height * p.scale < FarScenery.MIN_HEIGHT_M) continue;
      const o = n * 5;
      f[o] = ox + p.x; f[o + 1] = p.z; f[o + 2] = oz + p.y; f[o + 3] = p.scale;
      const q = p.quat;
      const yaw = q ? 2 * Math.atan2(-q.z, q.w) : 0; // the render-axes turn about y of sceneryPlacementMatrix
      const h = n * STRIDE + 16;
      u[h] = m.index; u[h + 1] = Math.round(yaw / (2 * Math.PI) * 256) & 255;
      u[h + 2] = (Math.imul((p.x * 97 + p.y * 57) | 0, 2654435761) >>> 24) & 255; u[h + 3] = 0;
      n++;
    }
    b.n = n; b.data = buf.slice(0, n * STRIDE);
    let s = this.sectors.get(b.sector);
    if (!s) {
      s = { key: b.sector, ox: ((b.sector >> 8) << SECTOR_SHIFT) * BLOCK, oz: ((b.sector & 0xff) << SECTOR_SHIFT) * BLOCK, blocks: new Set(), vao: null, vbo: null, n: 0, heights: new Float32Array(0), dirty: true, cx: 0, cy: 0, cz: 0, r: 0, dist: 0 };
      this.sectors.set(b.sector, s);
    }
    s.blocks.add(b); s.dirty = true;
    return true;
  }

  /** The card model of a scenery object: null = it has none (no geometry, or the table is full), undefined = its files are on their way. */
  private modelOf(objId: number): Model | null | undefined {
    const have = this.models.get(objId);
    if (have !== undefined) return have;
    const lib = this.d.lib();
    if (!lib) return undefined;
    const missed = structuralMisses();
    const rec = lib.objectFor(objId, false);
    if (!rec) { if (structuralMisses() !== missed) return undefined; this.models.set(objId, null); return null; }
    let r = 0, y0 = Infinity, y1 = -Infinity;
    const deg: Array<readonly GfxObjLOD[]> = [];
    for (const part of rec.parts) {
      const c = lib.chains[part.chain];
      deg.push(c.degrades ?? []);
      const mi = c.levelMesh[0] >= 0 ? c.levelMesh[0] : c.boundsMesh;
      if (mi < 0) continue;
      const g = lib.meshes[mi].geom, l = part.local, P = g.positions;
      for (let i = 0; i < P.length; i += 3) {
        const x = P[i], y = P[i + 1], z = P[i + 2];
        const wx = l[0] * x + l[4] * y + l[8] * z + l[12], wy = l[1] * x + l[5] * y + l[9] * z + l[13], wz = l[2] * x + l[6] * y + l[10] * z + l[14];
        r = Math.max(r, Math.hypot(wx, wz)); if (wy < y0) y0 = wy; if (wy > y1) y1 = wy;
      }
    }
    if (!(y1 > y0) || !(r > 0) || this.modelN >= FAR_MAX_MODELS) { this.models.set(objId, null); return null; }
    lib.retainObject(rec); // held until its picture is baked
    const m: Model = { index: this.modelN++, objId, halfW: r, y0, y1, depth: r * 1.01 + 0.01, rec, baked: false, height: y1 - y0, deg };
    this.models.set(objId, m);
    this.bakeQueue.push(m);
    return m;
  }

  // ------------------------------------------------------------------------------------------------------------------ bake
  private makeTargets(): void {
    const gl = this.d.gl, cache = this.d.cache;
    const w = FAR_VIEW_W * FAR_VIEWS, h = FAR_VIEW_H;
    const levels = Math.floor(Math.log2(FAR_VIEW_H)); // down to 4 x 2 texels: under it neighbouring views would merge into nothing useful
    const arr = (): WebGLTexture => {
      const t = gl.createTexture()!;
      cache.bindTextureArray(TEX_UNIT_ARRAY, t); cache.activeTexture(TEX_UNIT_ARRAY);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, w, h, FAR_MAX_MODELS);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.colorTex = arr(); this.normalTex = arr();
    this.stats.textureBytes = Math.round(2 * w * h * 4 * FAR_MAX_MODELS * 4 / 3);
    const flat = (): WebGLTexture => {
      const t = gl.createTexture()!;
      cache.bindTexture2D(TEX_UNIT_SURFACES, t); cache.activeTexture(TEX_UNIT_SURFACES);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w * FAR_SS, h * FAR_SS);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      return t;
    };
    this.bakeC = flat(); this.bakeN = flat();
    this.bakeZ = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.bakeZ); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w * FAR_SS, h * FAR_SS); gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    this.bakeFb = gl.createFramebuffer(); this.layerFb = gl.createFramebuffer(); this.emptyVao = gl.createVertexArray();
  }

  /** Bake one queued model's pictures. False when nothing is queued or it has to wait. */
  private bakeOne(): boolean {
    const lib = this.d.lib(), pBake = this.d.program('farBake'), pRes = this.d.program('farResolve');
    if (!lib || !pBake || !pRes || this.bakeQueue.length === 0) return false;
    const at = this.bakeQueue.findIndex((q) => !q.rec!.parts.some((p) => lib.slotsWaiting(lib.chainSlots(p.chain))));
    if (at < 0) return false; // every one waits for a texture
    const m = this.bakeQueue.splice(at, 1)[0], rec = m.rec!;
    const gl = this.d.gl, cache = this.d.cache;
    if (!this.colorTex) this.makeTargets();
    const vao = this.d.prepareBake();
    const W = FAR_VIEW_W * FAR_VIEWS, H = FAR_VIEW_H;
    cache.beginOffscreen(this.bakeFb!, W * FAR_SS, H * FAR_SS);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bakeC, 0);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, this.bakeN, 0);
    gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.bakeZ);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    cache.depthMask(true);
    gl.clearBufferfv(gl.COLOR, 0, ZERO4); gl.clearBufferfv(gl.COLOR, 1, ZERO4); gl.clearBufferfv(gl.DEPTH, 0, ONE1);
    // The bake's basis (R, up, d) is a plain rotation where the world view carries the AC mirror, so the winding that faces the viewer reads clockwise here.
    this.d.executor.applyPipeline({ program: pBake, blend: null, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, frontCw: true, colorWrite: true, pass: 0 });
    cache.bindVertexArray(vao);
    cache.bindTexture2D(TEX_UNIT_SURFACES, this.d.surfaceTexture());
    const h = pBake.handle, u = (n: string): WebGLUniformLocation | null => uniformOf(gl, h, n);
    const uPart = u('u_partM'), uDir = u('u_dir'), uBox = u('u_box'), uSlot = u('u_slot'), uCut = u('u_cut');
    gl.uniform4f(uBox, m.halfW, m.y0, m.y1, m.depth);
    const mat = new Float32Array(16);
    const T = lib.batches;
    for (let v = 0; v < FAR_VIEWS; v++) {
      const a = v / FAR_VIEWS * 2 * Math.PI, dx = Math.sin(a), dz = Math.cos(a);
      cache.viewport(v * FAR_VIEW_W * FAR_SS, 0, FAR_VIEW_W * FAR_SS, H * FAR_SS);
      gl.uniform4f(uDir, dz, -dx, dx, dz);
      for (const part of rec.parts) {
        const c = lib.chains[part.chain];
        const mi = c.levelMesh[0] >= 0 ? c.levelMesh[0] : c.boundsMesh;
        if (mi < 0) continue;
        mat.set(part.local); gl.uniformMatrix4fv(uPart, false, mat);
        const me = lib.meshes[mi];
        for (let r = me.batchStart; r < me.batchEnd; r++) {
          if (T.count[r] === 0) continue;
          cache.bindTextureArray(TEX_UNIT_ARRAY, this.d.bucketTexture(T.bucket[r]));
          gl.uniform1i(uSlot, T.slot[r]); gl.uniform1i(uCut, T.pipeline[r] === PIPE_MESH_OPAQUE ? 0 : 1);
          cache.drawElements(gl.TRIANGLES, T.count[r], gl.UNSIGNED_INT, T.first[r] * 4);
        }
      }
    }
    // Average down into the model's layer.
    cache.bindDrawFramebuffer(this.layerFb);
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.colorTex, 0, m.index);
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT1, this.normalTex, 0, m.index);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    cache.viewport(0, 0, W, H);
    this.d.executor.applyPipeline({ program: pRes, blend: null, depthTest: false, depthWrite: false, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0 });
    cache.bindTexture2D(TEX_UNIT_SURFACES, this.bakeC); cache.bindTexture2D(0, this.bakeN);
    gl.uniform1i(uniformOf(gl, pRes.handle, 'u_bakeC'), TEX_UNIT_SURFACES); gl.uniform1i(uniformOf(gl, pRes.handle, 'u_bakeN'), 0);
    cache.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    cache.endOffscreen();
    cache.bindTextureArray(TEX_UNIT_ARRAY, this.colorTex); cache.activeTexture(TEX_UNIT_ARRAY); gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    cache.bindTextureArray(TEX_UNIT_ARRAY, this.normalTex); cache.activeTexture(TEX_UNIT_ARRAY); gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    lib.releaseObject(rec);
    m.rec = null; m.baked = true;
    this.table[m.index * 4] = m.halfW; this.table[m.index * 4 + 1] = m.y0; this.table[m.index * 4 + 2] = m.y1;
    this.stats.bakes++;
    return true;
  }

  // ------------------------------------------------------------------------------------------------------------------ frame
  /** Per frame, before the world is drawn: build queued blocks inside the budget, bake at most one model, choose the visible sectors. */
  beginFrame(input: FarInput, view: ArrayLike<number>, proj: ArrayLike<number>, cam: ArrayLike<number>, height: number, char: ArrayLike<number> | undefined, degMul: number, degradeDistance: number): void {
    this.input = input;
    this.uChar[0] = char ? char[0] - cam[0] : 0; this.uChar[1] = char ? char[2] - cam[2] : 0;
    this.degMul = degMul; this.degDist = degradeDistance;
    this.cam[0] = cam[0]; this.cam[1] = cam[1]; this.cam[2] = cam[2];
    this.pxPerM = height * 0.5 * proj[5];
    const t0 = this.d.now();
    if (this.queue.length > 0) {
      const bx = Math.floor(cam[0] / BLOCK), by = Math.floor(cam[2] / BLOCK), at = bx * 256 + by;
      const far = (id: number): number => { const dx = ((id >>> 24) & 0xff) - bx, dy = ((id >>> 16) & 0xff) - by; return dx * dx + dy * dy; };
      if (at !== this.queueSorted) { this.queue.sort((a, b) => far(b) - far(a)); this.queueSorted = at; } // nearest last: popped first
      const wait: number[] = [];
      while (this.queue.length > 0 && this.d.now() - t0 < input.budgetMs) {
        const id = this.queue.pop()!, b = this.blocks.get(id);
        if (b && b.data === null && !this.build(b)) wait.push(id);
      }
      if (wait.length > 0) { this.queue.unshift(...wait); }
    }
    this.bakeOne();
    this.frustum.setFromViewProj(view, proj);
    this.visible.length = 0;
    let inst = 0, rebuilt = 0;
    for (const s of this.sectors.values()) {
      if (s.dirty && (rebuilt < 2 || this.d.now() - t0 < input.budgetMs * 2)) { this.rebuildSector(s); rebuilt++; }
      inst += s.n;
      if (s.n === 0 || !this.frustum.sphereVisible(s.cx, s.cy, s.cz, s.r)) continue;
      s.dist = Math.max(1, Math.hypot(s.cx - cam[0], s.cy - cam[1], s.cz - cam[2]) - s.r);
      if (s.dist > input.maxDist) continue;
      this.visible.push(s);
    }
    this.visible.sort(nearFirst);
    const st = this.stats;
    st.blocks = this.blocks.size; st.waiting = this.queue.length; st.models = this.modelN; st.instances = inst; st.sectors = this.sectors.size; st.buildMs = this.d.now() - t0;
  }

  private rebuildSector(s: Sector): void {
    const gl = this.d.gl, cache = this.d.cache;
    s.dirty = false;
    let n = 0;
    for (const b of s.blocks) n += b.n;
    s.n = n;
    if (n === 0) return;
    const all = new Uint8Array(n * STRIDE);
    let o = 0;
    for (const b of s.blocks) if (b.n > 0) { all.set(new Uint8Array(b.data!), o); if (b.near) for (let i = 0; i < b.n; i++) all[o + i * STRIDE + 19] = 1; o += b.n * STRIDE; }
    const f = new Float32Array(all.buffer);
    const heights = new Float32Array(n), order = new Uint32Array(n);
    const hOf = this.heightTable();
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const h = hOf[all[i * STRIDE + 16]] * f[i * 5 + 3]; heights[i] = h; order[i] = i;
      const x = f[i * 5], y = f[i * 5 + 1], z = f[i * 5 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y + h > y1) y1 = y + h; if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    order.sort((a, b) => heights[b] - heights[a]);
    const out = new Uint8Array(n * STRIDE), hs = new Float32Array(n);
    for (let i = 0; i < n; i++) { const k = order[i] * STRIDE; out.set(all.subarray(k, k + STRIDE), i * STRIDE); hs[i] = heights[order[i]]; }
    s.heights = hs;
    s.cx = s.ox + (x0 + x1) / 2; s.cy = (y0 + y1) / 2; s.cz = s.oz + (z0 + z1) / 2; s.r = Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 12;
    if (!s.vao) {
      s.vao = gl.createVertexArray(); s.vbo = gl.createBuffer();
      cache.bindVertexArray(s.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, s.vbo);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE, 0); gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, false, STRIDE, 16); gl.vertexAttribDivisor(1, 1);
      cache.bindVertexArray(null);
    } else gl.bindBuffer(gl.ARRAY_BUFFER, s.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, out, gl.DYNAMIC_DRAW);
  }

  private readonly hTab = new Float32Array(FAR_MAX_MODELS);
  private heightTable(): Float32Array { for (const m of this.models.values()) if (m) this.hTab[m.index] = m.height; return this.hTab; }

  /** Draw the visible sectors into the bound target, after the opaque world. `samples`: the target's sample count (alpha to coverage from 2 up, else an ordered dither). */
  draw(samples: number): number {
    const st = this.stats;
    st.draws = 0; st.drawnInstances = 0; st.samples = samples;
    const prog = this.d.program('far');
    if (!prog || !this.colorTex || this.visible.length === 0) return 0;
    const gl = this.d.gl, cache = this.d.cache;
    if (this.pipeProg !== prog.handle) {
      this.pipeProg = prog.handle;
      const base = { program: prog, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0 } as const;
      this.pipe = { ...base, blend: null };
      this.pipeA2c = { ...base, blend: { src: gl.ONE, dst: gl.ZERO, srcA: gl.ZERO, dstA: gl.ONE }, alphaToCoverage: true };
      const u = (n: string): WebGLUniformLocation | null => uniformOf(gl, prog.handle, n);
      this.loc = { sec: u('u_secRel'), chr: u('u_char'), far: u('u_far'), model: u('u_model') };
      cache.useProgram(prog.handle);
      gl.uniform1i(u('u_farC'), TEX_UNIT_ARRAY); gl.uniform1i(u('u_farN'), TEX_UNIT_TERRAIN);
    }
    const a2c = samples >= 2;
    this.d.executor.applyPipeline(a2c ? this.pipeA2c! : this.pipe!);
    this.d.bindFrame();
    cache.bindTextureArray(TEX_UNIT_ARRAY, this.colorTex); cache.bindTextureArray(TEX_UNIT_TERRAIN, this.normalTex);
    const hz = this.d.hazeCube(); if (hz) cache.bindTextureCube(TEX_UNIT_HAZE, hz);
    const l = this.loc!, i = this.input;
    this.uFar[0] = this.pxPerM; this.uFar[1] = i.minPx; this.uFar[2] = i.blendViews ? 1 : 0; this.uFar[3] = a2c ? 1 : 0;
    this.hideDistances();
    cache.uniform4fv(l.chr, this.uChar); cache.uniform4fv(l.far, this.uFar); cache.uniform4fv(l.model, this.table);
    for (const s of this.visible) {
      const need = i.minPx * s.dist / this.pxPerM; // the shortest instance that can still show at the sector's nearest point
      let lo = 0, hi = s.n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (s.heights[mid] >= need) lo = mid + 1; else hi = mid; }
      if (lo === 0) continue;
      this.uSec[0] = s.ox - this.cam[0]; this.uSec[1] = -this.cam[1]; this.uSec[2] = s.oz - this.cam[2];
      cache.uniform3fv(l.sec, this.uSec);
      cache.bindVertexArray(s.vao);
      cache.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lo);
      st.draws++; st.drawnInstances += lo;
    }
    if (a2c) cache.setAlphaToCoverage(false);
    return st.draws;
  }

  /** Per model, where retail stops drawing the real one (selectDegradeLevel's threshold of the last level that draws): the farthest of its parts; 1e9 for a model that never stops. */
  private hideDistances(): void {
    const b = this.degMul;
    for (const m of this.models.values()) {
      if (!m) continue;
      let far = 0;
      for (const d of m.deg) {
        let t = 1e9;
        for (let i = d.length - 1; i >= 0; i--) {
          if (d[i].gfxObjId !== 0 && d[i].gfxObjId !== 0xffffffff) break;
          if (i > 0) { const q = d[i - 1]; t = this.degDist + q.idealDist + (b >= 0 ? q.maxDist - q.idealDist : q.idealDist - q.minDist) * b; }
        }
        if (t > far) far = t;
      }
      this.table[m.index * 4 + 3] = far;
    }
  }

  private freeSector(s: Sector): void {
    const gl = this.d.gl;
    if (s.vao) { this.d.cache.bindVertexArray(null); gl.deleteVertexArray(s.vao); gl.deleteBuffer(s.vbo); }
    s.vao = null; s.vbo = null;
  }

  dispose(): void {
    const gl = this.d.gl, lib = this.d.lib();
    for (const s of this.sectors.values()) this.freeSector(s);
    for (const m of this.bakeQueue) if (m.rec && lib) lib.releaseObject(m.rec);
    this.sectors.clear(); this.blocks.clear(); this.models.clear(); this.queue.length = 0; this.bakeQueue.length = 0; this.modelN = 0; this.visible.length = 0;
    this.d.cache.bindTextureArray(TEX_UNIT_ARRAY, null); this.d.cache.bindTextureArray(TEX_UNIT_TERRAIN, null);
    for (const t of [this.colorTex, this.normalTex, this.bakeC, this.bakeN]) if (t) gl.deleteTexture(t);
    if (this.bakeZ) gl.deleteRenderbuffer(this.bakeZ);
    if (this.bakeFb) gl.deleteFramebuffer(this.bakeFb);
    if (this.layerFb) gl.deleteFramebuffer(this.layerFb);
    if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
    this.colorTex = this.normalTex = this.bakeC = this.bakeN = null; this.bakeZ = null; this.bakeFb = this.layerFb = null; this.emptyVao = null;
  }
}

const ZERO4 = new Float32Array(4), ONE1 = new Float32Array([1]);
const nearFirst = (a: Sector, b: Sector): number => a.dist - b.dist;
