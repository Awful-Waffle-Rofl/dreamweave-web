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
 * In a block whose real objects are shown (`setNear`) a card draws only past the distance where retail stops drawing the real model, with a small overlap (the model's own
 * detail band keeps it a little longer), so there is never a gap.
 */
import type { SceneryPlacement } from '@ac/world-geom';
import type { GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import type { ModelLib, ObjectRec } from '../world/ModelLib.js';
import { TEX_UNIT_ARRAY, TEX_UNIT_HAZE, TEX_UNIT_SURFACES, TEX_UNIT_TERRAIN } from '../gl/Units.js';
import { PIPE_MESH_OPAQUE } from '../draw/Pipelines.js';
import { farLodSideCells, type FarLodScheme } from '@ac/world-geom/farLod.js';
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
/** Mip levels of a picture: down to 8 x 2 texels for the strip, where a view is one texel wide. */
const FAR_LEVELS = Math.floor(Math.log2(FAR_VIEW_H));
const SIDE_INDEX: Readonly<Record<8 | 4 | 2 | 1, number>> = { 8: 0, 4: 1, 2: 2, 1: 3 };
/** Frames between two asks for a block that waits for a file. */
const RETRY_FRAMES = 15;
const BAKE_IDLE_FRAMES = 600;
/** While more blocks are on their way, a sector's new blocks wait this many frames so one upload brings several (then one waiting sector goes up a frame, the oldest first). */
const GROW_FRAMES = 12;
/** A block shows without a model whose picture is still not here this long after its upload (a texture file that never comes must not hide its neighbours). */
const PICTURE_WAIT_MS = 3000;

export interface FarStats { blocks: number; waiting: number; models: number; instances: number; drawnInstances: number; draws: number; sectors: number; refused: number; samples: number; buildMs: number; bakes: number; textureBytes: number }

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
  /** The far scenery of a loaded block; null while a file it needs is on its way or the block is not loaded. */
  placements(id: number): FarPlacements | null;
  /** Whether the block's ground is loaded now. */
  isLoaded(id: number): boolean;
  now(): number;
}

/** `index` is the picture slot, -1 without one; `uses` the loaded blocks with an instance of it; `rec` is held only while it waits for its bake. */
interface Model { index: number; readonly objId: number; readonly halfW: number; readonly y0: number; readonly y1: number; readonly depth: number; rec: ObjectRec | null; uses: number; readonly deg: Array<readonly GfxObjLOD[]> }
/** `ground`: per instance its height on ground drawn with 8, 4, 2 and 1 cells a side; `side` is the index of the one in use. `at`: its place in the sector (0..15); `born`: when it began to dissolve in, -1 before, -2 before it is uploaded (`upAt`: when it was). */
interface Block { readonly id: number; n: number; data: ArrayBuffer | null; ground: Float32Array | null; side: number; near: boolean; readonly sector: number; readonly models: Set<Model>; readonly at: number; born: number; upAt: number }
/** Scenery of one block: `ground` holds four heights per placement (see `Block`). */
export interface FarPlacements { placements: SceneryPlacement[]; ground: Float32Array }
interface Sector { key: number; ox: number; oz: number; blocks: Set<Block>; vao: WebGLVertexArrayObject | null; vbo: WebGLBuffer | null; n: number; heights: Float32Array; dirty: boolean; grownAt: number; fading: boolean; readonly fade: Float32Array; cx: number; cy: number; cz: number; r: number; dist: number }

/** A sector whose 16 blocks are all fully in. */
const ALL_IN = new Float32Array(SECTOR * SECTOR).fill(1);

const sectorKeyOf = (id: number): number => ((((id >>> 24) & 0xff) >> SECTOR_SHIFT) << 8) | (((id >>> 16) & 0xff) >> SECTOR_SHIFT);

export class FarScenery {
  private readonly blocks = new Map<number, Block>();
  private readonly sectors = new Map<number, Sector>();
  private queue: number[] = [];
  private queueSorted = -1;
  private readonly models = new Map<number, Model | null>();
  private readonly table = new Float32Array(FAR_MAX_MODELS * 4);
  /** The model in each picture slot. */
  private readonly slots: Model[] = [];
  /** Blocks that wait for a file, asked again every RETRY_FRAMES. */
  private readonly late = new Set<number>();
  private retryIn = 0;
  private frameNo = 0;
  private bakeIdle = 0;
  /** A slot changed hands: a sector that waits for its rebuild may still hold trees of the old model, so none may wait this frame. */
  private slotReused = false;
  private viewX = -1;
  private viewY = -1;
  private scheme: FarLodScheme = 'retail';
  private bakeQueue: Model[] = [];
  private colorTex: WebGLTexture | null = null;
  private normalTex: WebGLTexture | null = null;
  private bakeC: WebGLTexture | null = null;
  private bakeN: WebGLTexture | null = null;
  private bakeZ: WebGLRenderbuffer | null = null;
  private bakeFb: WebGLFramebuffer | null = null;
  private layerFb: WebGLFramebuffer | null = null;
  private mipFb: WebGLFramebuffer | null = null;
  private emptyVao: WebGLVertexArrayObject | null = null;
  private readonly frustum = new Frustum();
  private readonly visible: Sector[] = [];
  private pipe: ExecPipeline | null = null;
  private pipeA2c: ExecPipeline | null = null;
  private pipeProg: WebGLProgram | null = null;
  private loc: { sec: WebGLUniformLocation | null; chr: WebGLUniformLocation | null; far: WebGLUniformLocation | null; model: WebGLUniformLocation | null; born: WebGLUniformLocation | null } | null = null;
  private readonly uFar = new Float32Array(4);
  private readonly uSec = new Float32Array(3);
  private readonly cam = new Float64Array(3);
  private readonly uChar = new Float32Array(4);
  private degMul = 0;
  private degDist = 50;
  private pxPerM = 1;
  private input: FarInput = { ...FAR_DEFAULTS };
  readonly stats: FarStats = { blocks: 0, waiting: 0, models: 0, instances: 0, drawnInstances: 0, draws: 0, sectors: 0, refused: 0, samples: 0, buildMs: 0, bakes: 0, textureBytes: 0 };
  /** Heights under this (metres, scaled) never get a card. */
  static readonly MIN_HEIGHT_M = 1.8;

  constructor(private readonly d: FarDeps) {}

  // ------------------------------------------------------------------------------------------------------------------ blocks
  /** A terrain block loaded (`near`: its real objects are shown). */
  add(id: number, near: boolean): void {
    const have = this.blocks.get(id);
    if (have) { this.setNear(id, near); return; }
    this.blocks.set(id, { id, n: 0, data: null, ground: null, side: 0, near, sector: sectorKeyOf(id), models: new Set(), at: ((id >>> 24) & (SECTOR - 1)) * SECTOR + ((id >>> 16) & (SECTOR - 1)), born: -2, upAt: 0 });
    this.queue.push(id); this.queueSorted = -1;
  }
  remove(id: number): void {
    const b = this.blocks.get(id);
    if (!b) return;
    this.blocks.delete(id);
    this.drop(b);
  }
  setNear(id: number, near: boolean): void {
    const b = this.blocks.get(id);
    if (!b || b.near === near) return;
    b.near = near;
    const s = this.sectors.get(b.sector);
    if (s) s.dirty = true;
  }

  private build(b: Block): boolean {
    const got = this.d.placements(b.id);
    if (got === null) return false;
    const pl = got.placements;
    // Every model is measured before any is given a slot, so one round of a streamed block asks for every file it needs.
    let late = false;
    for (const p of pl) if (this.sizeOf(p.objId) === undefined) late = true;
    if (late) return false;
    const bx = (b.id >>> 24) & 0xff, by = (b.id >>> 16) & 0xff;
    const ox = (bx & (SECTOR - 1)) * BLOCK, oz = (by & (SECTOR - 1)) * BLOCK;
    const buf = new ArrayBuffer(pl.length * STRIDE), ground = new Float32Array(pl.length * 4);
    const f = new Float32Array(buf), u = new Uint8Array(buf);
    let n = 0;
    for (let i = 0; i < pl.length; i++) {
      const p = pl[i], m = this.models.get(p.objId);
      if (!m || (m.y1 - m.y0) * p.scale < FarScenery.MIN_HEIGHT_M) continue; // too low to matter from here: it must not cost a picture either
      if (!b.models.has(m)) {
        if (m.index < 0) {
          const rec = this.d.lib()?.objectFor(m.objId, false) ?? null;
          if (!rec) { for (const o of b.models) o.uses--; b.models.clear(); return false; } // measured before, but its record was let go and its file is not here now
          if (!this.giveSlot(m, rec)) continue;
        }
        b.models.add(m); m.uses++;
      }
      const o = n * 5;
      f[o] = ox + p.x; f[o + 1] = p.z; f[o + 2] = oz + p.y; f[o + 3] = p.scale;
      const q = p.quat;
      const yaw = q ? 2 * Math.atan2(-q.z, q.w) : 0; // the render-axes turn about y of sceneryPlacementMatrix
      const h = n * STRIDE + 16;
      u[h] = m.index; u[h + 1] = Math.round(yaw / (2 * Math.PI) * 256) & 255;
      u[h + 2] = (Math.imul((p.x * 97 + p.y * 57) | 0, 2654435761) >>> 24) & 255; u[h + 3] = 0;
      ground.set(got.ground.subarray(i * 4, i * 4 + 4), n * 4);
      n++;
    }
    b.n = n; b.data = buf.slice(0, n * STRIDE); b.ground = ground.slice(0, n * 4); b.side = this.sideOf(b.id);
    let s = this.sectors.get(b.sector);
    if (!s) {
      s = { key: b.sector, ox: ((b.sector >> 8) << SECTOR_SHIFT) * BLOCK, oz: ((b.sector & 0xff) << SECTOR_SHIFT) * BLOCK, blocks: new Set(), vao: null, vbo: null, n: 0, heights: new Float32Array(0), dirty: false, grownAt: -1, fading: true, fade: new Float32Array(SECTOR * SECTOR), cx: 0, cy: 0, cz: 0, r: 0, dist: 0 };
      this.sectors.set(b.sector, s);
    }
    s.blocks.add(b); if (s.grownAt < 0) s.grownAt = this.frameNo;
    return true;
  }

  /** Take a block's instances away (it unloads, or its ground is gone); its models stay baked until their slot is wanted. */
  private drop(b: Block): void {
    for (const m of b.models) m.uses--;
    b.models.clear(); b.data = null; b.ground = null; b.n = 0; b.born = -2;
    const s = this.sectors.get(b.sector);
    if (s && s.blocks.delete(b)) { s.dirty = true; if (s.blocks.size === 0) { this.freeSector(s); this.sectors.delete(s.key); } }
  }

  /** The size of a scenery object's model: null = it has no geometry, undefined = its files are on their way. */
  private sizeOf(objId: number): Model | null | undefined {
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
    const m: Model | null = y1 > y0 && r > 0 ? { index: -1, objId, halfW: r, y0, y1, depth: r * 1.01 + 0.01, rec: null, uses: 0, deg } : null;
    this.models.set(objId, m);
    return m;
  }

  /** Give a model a picture slot and queue its bake. A full table takes the slot of a model no loaded block uses; with every slot in use the model goes without (counted, said once). */
  private giveSlot(m: Model, rec: ObjectRec): boolean {
    let index = -1;
    if (this.slots.length < FAR_MAX_MODELS) { index = this.slots.length; this.slots.push(m); }
    else {
      index = this.slots.findIndex((o) => o.uses === 0);
      if (index < 0) { if (this.stats.refused++ === 0) console.warn(`[acgl2] far scenery: more than ${FAR_MAX_MODELS} tree models in view, some are not drawn`); return false; }
      const old = this.slots[index];
      old.index = -1; this.unqueue(old); this.slots[index] = m;
      this.slotReused = true;
    }
    this.d.lib()!.retainObject(rec); // held until its picture is baked
    m.rec = rec; m.index = index;
    this.table.fill(0, index * 4, index * 4 + 4); // half width 0: nothing is drawn with this slot before its own picture is in it
    this.bakeQueue.push(m);
    return true;
  }

  /** Let go of a model that waits for its bake. */
  private unqueue(m: Model): void {
    const at = this.bakeQueue.indexOf(m);
    if (at >= 0) this.bakeQueue.splice(at, 1);
    if (m.rec) { this.d.lib()?.releaseObject(m.rec); m.rec = null; }
  }

  // ------------------------------------------------------------------------------------------------------------------ bake
  /** The set-up steps still to run before a model can be baked. */
  get setUpOwed(): number { return (this.colorTex ? 0 : 1) + (this.normalTex ? 0 : 1) + (this.bakeC ? 0 : 1); }

  /**
   * One step of the GPU memory a bake needs: a picture array (32 MiB each), then the canvas. Each stalls the driver when it is first written to (measured: 40 to 68 ms for all of
   * them in one frame), so a frame takes one, and writes to it at once; under the portal tunnel the host pays them all (`Acgl2.settleUploads`).
   */
  setUpStep(): void {
    this.bakeIdle = 0; // made for the bakes to come: the idle count of the old canvas is not its own
    if (!this.colorTex) this.colorTex = this.makePictures();
    else if (!this.normalTex) this.normalTex = this.makePictures();
    else if (!this.bakeC) this.makeTargets();
  }

  /** A picture array, one layer a model. */
  private makePictures(): WebGLTexture {
    const gl = this.d.gl, cache = this.d.cache;
    const w = FAR_VIEW_W * FAR_VIEWS, h = FAR_VIEW_H;
    const t = gl.createTexture()!;
    cache.bindTextureArray(TEX_UNIT_ARRAY, t); cache.activeTexture(TEX_UNIT_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, FAR_LEVELS, gl.RGBA8, w, h, FAR_MAX_MODELS);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.stats.textureBytes += Math.round(w * h * 4 * FAR_MAX_MODELS * 4 / 3);
    this.layerFb ??= gl.createFramebuffer(); this.mipFb ??= gl.createFramebuffer(); this.emptyVao ??= gl.createVertexArray();
    this.touch(this.mipFb!, w, h, () => gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, 0));
    return t;
  }

  /** Clear a new texture once, so the driver finds its memory now and not in the middle of a bake. */
  private touch(fb: WebGLFramebuffer, w: number, h: number, attach: () => void): void {
    const gl = this.d.gl, cache = this.d.cache;
    cache.beginOffscreen(fb, w, h);
    attach();
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.clearBufferfv(gl.COLOR, 0, ZERO4);
    cache.endOffscreen();
  }

  /** The oversized canvas a model is drawn on before it is averaged into its layer (about 9 MB, freed again once nothing has been baked for BAKE_IDLE_FRAMES). */
  private makeTargets(): void {
    const gl = this.d.gl, cache = this.d.cache;
    const w = FAR_VIEW_W * FAR_VIEWS, h = FAR_VIEW_H;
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
    this.bakeFb = gl.createFramebuffer();
    for (const t of [this.bakeN, this.bakeC]) this.touch(this.bakeFb!, w * FAR_SS, h * FAR_SS, () => gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0));
  }

  private freeTargets(): void {
    const gl = this.d.gl;
    if (this.bakeC) { this.d.cache.bindTexture2D(TEX_UNIT_SURFACES, null); this.d.cache.bindTexture2D(0, null); gl.deleteTexture(this.bakeC); gl.deleteTexture(this.bakeN); }
    if (this.bakeZ) gl.deleteRenderbuffer(this.bakeZ);
    if (this.bakeFb) gl.deleteFramebuffer(this.bakeFb);
    this.bakeC = this.bakeN = null; this.bakeZ = null; this.bakeFb = null;
  }

  /** The smaller sizes of one layer: each is the average of the one above it. Only this layer, where generateMipmap would redo every model's. */
  private mips(tex: WebGLTexture, layer: number): void {
    const gl = this.d.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.mipFb);
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT1, null, 0, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    for (let l = 1, w = FAR_VIEW_W * FAR_VIEWS, h = FAR_VIEW_H; l < FAR_LEVELS; l++, w >>= 1, h >>= 1) {
      gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, l - 1, layer);
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, l, layer);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w >> 1, h >> 1, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  /** Bake one queued model's pictures. False when nothing is queued or it has to wait. */
  private bakeOne(): boolean {
    const lib = this.d.lib(), pBake = this.d.program('farBake'), pRes = this.d.program('farResolve');
    if (!lib || !pBake || !pRes || this.bakeQueue.length === 0) return false;
    const at = this.bakeQueue.findIndex((q) => !q.rec!.parts.some((p) => lib.slotsWaiting(lib.chainSlots(p.chain))));
    if (at < 0) return false; // every one waits for a texture
    if (this.setUpOwed > 0) { this.setUpStep(); return true; }
    const m = this.bakeQueue[at], rec = m.rec!;
    this.bakeQueue.splice(at, 1);
    try { this.bake(m, rec, lib, pBake, pRes); } finally { m.rec = null; lib.releaseObject(rec); }
    return true;
  }

  private bake(m: Model, rec: ObjectRec, lib: ModelLib, pBake: LinkedProgram, pRes: LinkedProgram): void {
    const gl = this.d.gl, cache = this.d.cache;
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
    this.mips(this.colorTex!, m.index); this.mips(this.normalTex!, m.index);
    cache.endOffscreen();
    this.table[m.index * 4] = m.halfW; this.table[m.index * 4 + 1] = m.y0; this.table[m.index * 4 + 2] = m.y1;
    this.stats.bakes++;
  }

  // ------------------------------------------------------------------------------------------------------------------ frame
  /**
   * Per frame, before the world is drawn: build queued blocks, nearest first, and upload the sectors that grew, together inside the budget; bake at most one model; choose the
   * visible sectors. A sector that changed under the viewer (`dirty`: a block's real objects came or went, its ground moved) does not wait for the budget: at least two a frame.
   */
  beginFrame(input: FarInput, view: ArrayLike<number>, proj: ArrayLike<number>, cam: ArrayLike<number>, height: number, char: ArrayLike<number> | undefined, degMul: number, degradeDistance: number, blockX: number, blockY: number, scheme: FarLodScheme): void {
    this.input = input;
    if (blockX !== this.viewX || blockY !== this.viewY || scheme !== this.scheme) { this.viewX = blockX; this.viewY = blockY; this.scheme = scheme; this.reseat(); }
    this.uChar[0] = char ? char[0] - cam[0] : 0; this.uChar[1] = char ? char[2] - cam[2] : 0;
    this.degMul = degMul; this.degDist = degradeDistance;
    this.cam[0] = cam[0]; this.cam[1] = cam[1]; this.cam[2] = cam[2];
    this.pxPerM = height * 0.5 * proj[5];
    const t0 = this.d.now();
    this.frameNo++;
    let grown: Sector | null = null; // the sector that has waited longest
    for (const s of this.sectors.values()) if (s.grownAt >= 0 && !s.dirty && (grown === null || s.grownAt < grown.grownAt)) grown = s;
    if (grown !== null && this.frameNo - grown.grownAt >= GROW_FRAMES) this.rebuildSector(grown, t0); // it has waited long enough: its upload comes out of the blocks' time
    if (this.late.size > 0 && --this.retryIn <= 0) { this.queue.push(...this.late); this.late.clear(); this.queueSorted = -1; }
    if (this.queue.length > 0) {
      const bx = Math.floor(cam[0] / BLOCK), by = Math.floor(cam[2] / BLOCK), at = bx * 256 + by;
      const far = (id: number): number => { const dx = ((id >>> 24) & 0xff) - bx, dy = ((id >>> 16) & 0xff) - by; return dx * dx + dy * dy; };
      if (at !== this.queueSorted) { this.queue.sort((a, b) => far(b) - far(a)); this.queueSorted = at; } // nearest last: popped first
      while (this.queue.length > 0 && this.d.now() - t0 < input.budgetMs) {
        const id = this.queue.pop()!, b = this.blocks.get(id);
        if (b && b.data === null && !this.build(b)) { if (this.late.size === 0) this.retryIn = RETRY_FRAMES; this.late.add(id); }
      }
    }
    if (this.bakeOne()) this.bakeIdle = 0;
    else if (this.bakeC && ++this.bakeIdle > BAKE_IDLE_FRAMES) this.freeTargets();
    this.frustum.setFromViewProj(view, proj);
    this.visible.length = 0;
    let inst = 0, rebuilt = 0;
    for (const s of this.sectors.values()) {
      if (s.dirty && (this.slotReused || rebuilt < 2 || this.d.now() - t0 < input.budgetMs)) { this.rebuildSector(s, t0); rebuilt++; }
      else if (s.grownAt >= 0 && (this.slotReused || (this.queue.length === 0 && this.d.now() - t0 < input.budgetMs))) this.rebuildSector(s, t0);
      if (s.fading) this.fadeSector(s, t0, input.fadeMs);
      inst += s.n;
      if (s.n === 0 || !this.frustum.sphereVisible(s.cx, s.cy, s.cz, s.r)) continue;
      s.dist = Math.max(1, Math.hypot(s.cx - cam[0], s.cy - cam[1], s.cz - cam[2]) - s.r);
      if (s.dist > input.maxDist) continue;
      this.visible.push(s);
    }
    this.slotReused = false;
    this.visible.sort(nearFirst);
    const st = this.stats;
    st.blocks = this.blocks.size; st.waiting = this.queue.length + this.late.size; st.models = this.slots.length; st.instances = inst; st.sectors = this.sectors.size; st.buildMs = this.d.now() - t0;
  }

  /** Which of a block's four ground heights its instances stand on: the detail the landscape draws the block with, by its distance from the viewer's block (farLod.ts). */
  private sideOf(id: number): number {
    return SIDE_INDEX[farLodSideCells(this.scheme, Math.max(Math.abs(((id >>> 24) & 0xff) - this.viewX), Math.abs(((id >>> 16) & 0xff) - this.viewY)))];
  }

  /** The viewer's block or the ground detail changed: blocks drawn at another detail now move onto it, and a block whose ground went away by itself (the loader made room) loses its cards. */
  private reseat(): void {
    for (const b of this.blocks.values()) {
      if (b.data === null) continue;
      if (!this.d.isLoaded(b.id)) { this.drop(b); this.late.add(b.id); this.retryIn = RETRY_FRAMES; continue; }
      const side = this.sideOf(b.id);
      if (side === b.side) continue;
      b.side = side;
      const s = this.sectors.get(b.sector);
      if (s) s.dirty = true;
    }
  }

  /** How far each block of a sector has dissolved in. A block starts once every picture it needs is baked, so its trees come in together, or PICTURE_WAIT_MS after its upload without the late ones. */
  private fadeSector(s: Sector, now: number, ms: number): void {
    s.fading = false;
    for (const b of s.blocks) {
      if (b.born === -1) { let ready = true; if (now - b.upAt < PICTURE_WAIT_MS) for (const m of b.models) if (m.rec !== null) { ready = false; break; } if (ready) b.born = now; }
      const v = b.born < 0 ? 0 : ms > 0 ? Math.min(1, (now - b.born) / ms) : 1;
      s.fade[b.at] = v;
      if (v < 1) s.fading = true;
    }
  }

  private rebuildSector(s: Sector, now: number): void {
    const gl = this.d.gl, cache = this.d.cache;
    s.dirty = false; s.grownAt = -1; s.fading = true;
    let n = 0;
    for (const b of s.blocks) { n += b.n; if (b.born === -2) { b.born = -1; b.upAt = now; } }
    s.n = n;
    if (n === 0) return;
    const all = new Uint8Array(n * STRIDE);
    let o = 0;
    const f = new Float32Array(all.buffer);
    for (const b of s.blocks) {
      if (b.n === 0) continue;
      const flags = b.at * 2 + (b.near ? 1 : 0);
      all.set(new Uint8Array(b.data!), o);
      for (let i = 0; i < b.n; i++) { f[(o + i * STRIDE) / 4 + 1] = b.ground![i * 4 + b.side]; all[o + i * STRIDE + 19] = flags; }
      o += b.n * STRIDE;
    }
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
  private heightTable(): Float32Array { for (const m of this.slots) this.hTab[m.index] = m.y1 - m.y0; return this.hTab; }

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
      this.pipeA2c = { ...base, blend: { src: gl.ONE, dst: gl.ZERO, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA }, alphaToCoverage: true }; // alpha: a card over the sky is covered there (the canvas stays opaque; the god rays read it, PostStage.needsCoverage)
      const u = (n: string): WebGLUniformLocation | null => uniformOf(gl, prog.handle, n);
      this.loc = { sec: u('u_secRel'), chr: u('u_char'), far: u('u_far'), model: u('u_model'), born: u('u_born') };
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
    let allIn = false; // what the program's u_born holds is not known at the start of a frame's draws
    for (const s of this.visible) {
      const need = i.minPx * s.dist / this.pxPerM; // the shortest instance that can still show at the sector's nearest point
      let lo = 0, hi = s.n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (s.heights[mid] >= need) lo = mid + 1; else hi = mid; }
      if (lo === 0) continue;
      this.uSec[0] = s.ox - this.cam[0]; this.uSec[1] = -this.cam[1]; this.uSec[2] = s.oz - this.cam[2];
      cache.uniform3fv(l.sec, this.uSec);
      if (s.fading) { cache.uniform4fv(l.born, s.fade); allIn = false; } else if (!allIn) { cache.uniform4fv(l.born, ALL_IN); allIn = true; }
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
    for (const m of this.slots) {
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

  /** The context is gone and every GL object with it: only the model records waiting for a bake are given back. */
  contextLost(): void {
    const lib = this.d.lib();
    for (const m of this.bakeQueue) if (m.rec && lib) { lib.releaseObject(m.rec); m.rec = null; }
    this.bakeQueue.length = 0;
  }

  dispose(): void {
    const gl = this.d.gl;
    this.contextLost();
    for (const s of this.sectors.values()) this.freeSector(s);
    this.sectors.clear(); this.blocks.clear(); this.models.clear(); this.slots.length = 0; this.queue.length = 0; this.late.clear(); this.visible.length = 0;
    this.freeTargets();
    this.d.cache.bindTextureArray(TEX_UNIT_ARRAY, null); this.d.cache.bindTextureArray(TEX_UNIT_TERRAIN, null);
    if (this.colorTex) { gl.deleteTexture(this.colorTex); gl.deleteTexture(this.normalTex); gl.deleteFramebuffer(this.layerFb); gl.deleteFramebuffer(this.mipFb); }
    if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
    this.colorTex = this.normalTex = null; this.layerFb = this.mipFb = null; this.emptyVao = null;
  }
}

const ZERO4 = new Float32Array(4), ONE1 = new Float32Array([1]);
const nearFirst = (a: Sector, b: Sector): number => a.dist - b.dist;
