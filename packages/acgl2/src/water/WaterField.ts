/**
 * Enhanced water field builder: pure data, no GL, no three. A port of the pre-acgl2 build's `gfx/water/field.ts` (commit 95ea11c5; `git show 95ea11c5:packages/renderer/src/dreamweave/gfx/water/field.ts`),
 * the section 8 flow ruling and all, with ONE change of input: the old class took a three terrain block (`GfxTerrainBlock`: geometry plus per-cell type tables), acgl2 takes
 * the block's 81 terrain bytes (`BlockSource.terrain`: type in bits 2-6, road in bits 0-1, vertex (col, row) at `col * 9 + row`), which the World already holds. A vertex's type is
 * its own byte's type, which is what the old `vertexTerrainType` read back out of the corner table; a cell's BASE type is world-geom's `cellBaseTerrainType` of its four corners,
 * the rule `LandblockMesh.extractCellTerrainTypes` applies. Dropped with the mirror (E13, not built): the per-block height summaries and the height / line-of-sight lookups
 * (`summarize`, `heightAt`, `terrainAbove`, `waterHeightAt`, `summaries`), which only the mirror's visibility gate read.
 *
 * WaterField owns two toroidal byte grids of edge N (contract.fieldSize): the per-vertex RGBA8 field and the per-cell R8 grid, both addressed by contract.fieldTexelIndex. Blocks are
 * ingested and removed by id; everything that is not a cheap per-block write (shore distance of the neighbours, the region-wide flow) is queued and drained by step(), one bounded
 * unit at a time, so the caller (WaterSystem) can enforce a per-frame time budget.
 *
 * - R: water flag. G: shore distance, a two-pass octile chamfer over a window with a FIELD_MARGIN_VERTS margin of loaded neighbours (exact up to the 96 m cap). B/A: flow toward the
 *   nearest still water by path through water vertices.
 * - Flow is a region-wide Dijkstra (8-neighbour, weights 1 and sqrt 2) seeded at every still-water vertex, followed by an emit pass that writes the descent direction on
 *   running-water vertices. It is bounded by running as resumable slices (FLOW_POPS_PER_STEP pops, FLOW_EMIT_PER_STEP texels per step) and restarts from scratch when water changes mid-job.
 * - Rows of `vertex` written since the last `takeDirtyRows` are flagged, so the GL texture uploads only those (the old build re-uploaded the whole 424 x 424 field after any drain that did work).
 */
import { cellBaseTerrainType } from '@ac/world-geom';
import {
  FIELD_BLOCK_VERTS, FIELD_MARGIN_VERTS, FIELD_SHORE_CAP_M, FIELD_SPACING_M, FIELD_STILL, RUNNING_WATER_TYPE, encodeFlow, encodeShore,
  fieldTexelIndex, isWaterType,
} from './contract.js';

/** Vertex classes in the working grid. */
const CLS_NONE = 0, CLS_LAND = 1, CLS_RUNNING = 2, CLS_STILL = 3;

/** Dijkstra pops per step() and texels per emit step: one step is well under a millisecond. */
export const FLOW_POPS_PER_STEP = 512;
export const FLOW_EMIT_PER_STEP = 8192;

const BV = FIELD_BLOCK_VERTS;
const M = FIELD_MARGIN_VERTS;
const WIN = BV + 1 + 2 * M;
const DIAG = Math.SQRT2;
const INF = 1e9;
export function blockXOf(id: number): number { return (id >>> 24) & 0xff; }
export function blockYOf(id: number): number { return (id >>> 16) & 0xff; }

const NEIGHBOURS: ReadonlyArray<readonly [number, number, number]> = [
  [-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1],
  [-1, -1, DIAG], [1, -1, DIAG], [-1, 1, DIAG], [1, 1, DIAG],
];

/** The terrain type at vertex (col, row) of a block: bits 2-6 of its terrain byte (vertices are 9x9, index `col * 9 + row`). A block with no terrain words is land (type 0). */
function vertexTerrainType(terrain: ArrayLike<number>, col: number, row: number): number {
  return terrain.length < (BV + 1) * (BV + 1) ? 0 : (terrain[col * (BV + 1) + row] >> 2) & 0x1f;
}

/** The BASE terrain type of cell (col, row): the rule world-geom's `LandblockMesh` and the layer planner use (TexMerge::GetTerrain). */
function cellType(terrain: ArrayLike<number>, col: number, row: number): number {
  return cellBaseTerrainType(vertexTerrainType(terrain, col, row), vertexTerrainType(terrain, col + 1, row), vertexTerrainType(terrain, col + 1, row + 1), vertexTerrainType(terrain, col, row + 1));
}

export class WaterField {
  readonly n: number;
  /** Per-vertex RGBA8 (R water, G shore, B/A flow). */
  readonly vertex: Uint8Array;
  /** Per-cell R8 (255 where the cell's base type is water). */
  readonly cells: Uint8Array;

  private readonly cls: Uint8Array;
  /**
   * Per-texel owner: the id of the block that last wrote each vertex and cell texel, 0 for none (a block id always has
   * 0xffff in its low bits, so it is never 0). Blocks (2R+3) apart alias on the torus, and the live set can briefly span
   * more than the torus (a teleport, a radius shrink before the terrain unloads), so a block clears only the texels it
   * owns, and a removal hands the freed texels to any loaded block that covers them (a neighbour sharing an edge, or an
   * alias).
   */
  private readonly vOwner: Uint32Array;
  private readonly cOwner: Uint32Array;
  private readonly blocks = new Map<number, ArrayLike<number>>();
  /** One flag per texel ROW of `vertex` written since the last `takeDirtyRows` (the GL texture uploads those rows only). */
  private readonly dirtyRows: Uint8Array;
  /** How many rows of `dirtyRows` are flagged. */
  private dirtyCount: number;
  private readonly shoreQueue: number[] = [];
  private readonly shoreQueued = new Set<number>();
  private readonly win = new Float32Array(WIN * WIN);

  // Flow job. 0 idle, 1 relaxing, 2 emitting, 3 seeding (the distance fill and the still-water seeds, in slices).
  private flowDirty = false;
  private flowState: 0 | 1 | 2 | 3 = 0;
  private seedCursor = 0;
  private dist: Float32Array | null = null;
  private heapK: number[] = [];
  private heapV: number[] = [];
  private emitCursor = 0;

  constructor(n: number) {
    this.n = n;
    this.vertex = new Uint8Array(n * n * 4);
    for (let i = 0; i < n * n; i++) { this.vertex[i * 4 + 2] = FIELD_STILL; this.vertex[i * 4 + 3] = FIELD_STILL; }
    this.cells = new Uint8Array(n * n);
    this.cls = new Uint8Array(n * n);
    this.vOwner = new Uint32Array(n * n);
    this.cOwner = new Uint32Array(n * n);
    this.dirtyRows = new Uint8Array(n).fill(1);
    this.dirtyCount = n;
  }

  /** Flag the texel row of vertex index `i`. */
  private touch(i: number): void { this.markRow((i / this.n) | 0); }
  /** Flag texel row `r` and keep the count of flagged rows (so `dirty` is a compare, not a scan of the whole flag array every frame). */
  private markRow(r: number): void { if (this.dirtyRows[r] === 0) { this.dirtyRows[r] = 1; this.dirtyCount++; } }

  /**
   * The texel rows of `vertex` written since the last call, as runs of [first row, row count] pairs appended to `out` (cleared first); the flags are cleared. A fresh field reports every row
   * once. Returns the number of runs.
   */
  takeDirtyRows(out: number[]): number {
    out.length = 0;
    const d = this.dirtyRows, n = this.n;
    let r = 0, runs = 0;
    while (r < n) {
      if (!d[r]) { r++; continue; }
      let e = r;
      while (e < n && d[e]) e++;
      out.push(r, e - r); runs++;
      d.fill(0, r, e);
      this.dirtyCount -= e - r;
      r = e;
    }
    return runs;
  }

  /** True when a `takeDirtyRows` would report something. */
  get dirty(): boolean { return this.dirtyCount > 0; }

  hasBlock(id: number): boolean { return this.blocks.has(id); }
  blockCount(): number { return this.blocks.size; }
  /** True when step() has nothing to do. */
  get idle(): boolean { return this.shoreQueue.length === 0 && this.flowState === 0 && !this.flowDirty; }

  private idx(vx: number, vz: number): number { return fieldTexelIndex(vx, vz, this.n); }

  // ---------------------------------------------------------------------------------------------------- blocks

  /** Ingest (or replace) a block: its vertices, cells and its own shore. The neighbours' shore is queued. */
  addBlock(id: number, terrain: ArrayLike<number>): void {
    const bx = blockXOf(id), by = blockYOf(id);
    let waterChanged = false;
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const t = vertexTerrainType(terrain, col, row);
        const cls = !isWaterType(t) ? CLS_LAND : t === RUNNING_WATER_TYPE ? CLS_RUNNING : CLS_STILL;
        const i = this.idx(bx * BV + col, by * BV + row);
        const old = this.cls[i];
        if (old !== cls && (old >= CLS_RUNNING || cls >= CLS_RUNNING)) waterChanged = true;
        this.cls[i] = cls;
        this.vOwner[i] = id;
        this.touch(i);
        const o = i * 4;
        this.vertex[o] = cls >= CLS_RUNNING ? 255 : 0;
        this.vertex[o + 1] = 0;
        this.vertex[o + 2] = FIELD_STILL;
        this.vertex[o + 3] = FIELD_STILL;
      }
    }
    for (let col = 0; col < BV; col++) {
      for (let row = 0; row < BV; row++) {
        const c = this.idx(bx * BV + col, by * BV + row);
        this.cells[c] = isWaterType(cellType(terrain, col, row)) ? 255 : 0;
        this.cOwner[c] = id;
      }
    }
    this.blocks.set(id, terrain);
    if (waterChanged) this.flowDirty = true;
    this.recomputeShore(bx, by);
    this.queueNeighbourShore(bx, by);
  }

  /**
   * Drop a block: clears the vertex and cell texels it still owns, hands them to every loaded block that covers them (a
   * neighbour sharing an edge or corner, or a block aliasing it on the torus), and queues the affected shores.
   */
  removeBlock(id: number): void {
    if (!this.blocks.delete(id)) return;
    const bx = blockXOf(id), by = blockYOf(id);
    let waterChanged = false;
    let freed = false;
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const i = this.idx(bx * BV + col, by * BV + row);
        if (this.vOwner[i] !== id) continue;
        freed = true;
        if (this.cls[i] >= CLS_RUNNING) waterChanged = true;
        this.cls[i] = CLS_NONE;
        this.vOwner[i] = 0;
        this.touch(i);
        const o = i * 4;
        this.vertex[o] = 0; this.vertex[o + 1] = 0; this.vertex[o + 2] = FIELD_STILL; this.vertex[o + 3] = FIELD_STILL;
      }
    }
    for (let col = 0; col < BV; col++) {
      for (let row = 0; row < BV; row++) {
        const c = this.idx(bx * BV + col, by * BV + row);
        if (this.cOwner[c] !== id) continue;
        freed = true;
        this.cells[c] = 0;
        this.cOwner[c] = 0;
      }
    }
    if (freed) {
      // Every loaded block whose footprint touches this one's texels: on the torus, a block offset by -1, 0 or +1 blocks
      // (mod the torus width) on both axes. That is the 8 neighbours plus any alias.
      for (const [oid, o] of this.blocks) {
        if (!this.torusNear(blockXOf(oid), blockYOf(oid), bx, by)) continue;
        if (this.reclaim(oid, o)) waterChanged = true;
      }
    }
    if (waterChanged) this.flowDirty = true;
    this.queueNeighbourShore(bx, by);
  }

  /**
   * Write a loaded block's vertices and cells into the texels nobody owns (freed by a removal), and queue its shore when
   * it took any. Returns true when it wrote a water vertex (the flow must be recomputed).
   */
  private reclaim(id: number, terrain: ArrayLike<number>): boolean {
    const bx = blockXOf(id), by = blockYOf(id);
    let took = false, water = false;
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const i = this.idx(bx * BV + col, by * BV + row);
        if (this.vOwner[i] !== 0) continue;
        const t = vertexTerrainType(terrain, col, row);
        const cls = !isWaterType(t) ? CLS_LAND : t === RUNNING_WATER_TYPE ? CLS_RUNNING : CLS_STILL;
        this.cls[i] = cls;
        this.vOwner[i] = id;
        this.touch(i);
        const o = i * 4;
        this.vertex[o] = cls >= CLS_RUNNING ? 255 : 0;
        this.vertex[o + 1] = 0;
        this.vertex[o + 2] = FIELD_STILL;
        this.vertex[o + 3] = FIELD_STILL;
        took = true;
        if (cls >= CLS_RUNNING) water = true;
      }
    }
    for (let col = 0; col < BV; col++) {
      for (let row = 0; row < BV; row++) {
        const c = this.idx(bx * BV + col, by * BV + row);
        if (this.cOwner[c] !== 0) continue;
        this.cells[c] = isWaterType(cellType(terrain, col, row)) ? 255 : 0;
        this.cOwner[c] = id;
        took = true;
      }
    }
    if (took && !this.shoreQueued.has(id)) { this.shoreQueued.add(id); this.shoreQueue.push(id); }
    return water;
  }

  // ---------------------------------------------------------------------------------------------------- shore

  /**
   * True when blocks (ax, ay) and (bx, by) touch on the torus: within one block on both axes once wrapped mod the torus
   * width (the 8 world neighbours, the block itself, and any alias of those). A shore window reads texels, not blocks,
   * so a change to an ALIAS of a neighbour reaches a block's shore exactly as a change to the neighbour does.
   */
  private torusNear(ax: number, ay: number, bx: number, by: number): boolean {
    const nb = this.n / BV;
    const near = (d: number): boolean => { const m = ((d % nb) + nb) % nb; return m <= 1 || m === nb - 1; };
    return near(ax - bx) && near(ay - by);
  }

  /** Queue the shore of every other loaded block that touches (bx, by) on the torus (world neighbours and aliases). */
  private queueNeighbourShore(bx: number, by: number): void {
    const self = idOf(bx, by);
    for (const id of this.blocks.keys()) {
      if (id === self || this.shoreQueued.has(id)) continue;
      if (!this.torusNear(blockXOf(id), blockYOf(id), bx, by)) continue;
      this.shoreQueued.add(id);
      this.shoreQueue.push(id);
    }
  }

  /** G of the block's 81 vertices: octile chamfer to the nearest loaded land vertex inside a window with a 4-vertex margin. */
  private recomputeShore(bx: number, by: number): void {
    const w = this.win;
    const x0 = bx * BV - M, z0 = by * BV - M;
    for (let z = 0; z < WIN; z++) {
      for (let x = 0; x < WIN; x++) w[z * WIN + x] = this.cls[this.idx(x0 + x, z0 + z)] === CLS_LAND ? 0 : INF;
    }
    for (let z = 0; z < WIN; z++) {
      for (let x = 0; x < WIN; x++) {
        let d = w[z * WIN + x];
        if (x > 0) d = Math.min(d, w[z * WIN + x - 1] + 1);
        if (z > 0) {
          d = Math.min(d, w[(z - 1) * WIN + x] + 1);
          if (x > 0) d = Math.min(d, w[(z - 1) * WIN + x - 1] + DIAG);
          if (x < WIN - 1) d = Math.min(d, w[(z - 1) * WIN + x + 1] + DIAG);
        }
        w[z * WIN + x] = d;
      }
    }
    for (let z = WIN - 1; z >= 0; z--) {
      for (let x = WIN - 1; x >= 0; x--) {
        let d = w[z * WIN + x];
        if (x < WIN - 1) d = Math.min(d, w[z * WIN + x + 1] + 1);
        if (z < WIN - 1) {
          d = Math.min(d, w[(z + 1) * WIN + x] + 1);
          if (x < WIN - 1) d = Math.min(d, w[(z + 1) * WIN + x + 1] + DIAG);
          if (x > 0) d = Math.min(d, w[(z + 1) * WIN + x - 1] + DIAG);
        }
        w[z * WIN + x] = d;
      }
    }
    for (let col = 0; col <= BV; col++) {
      for (let row = 0; row <= BV; row++) {
        const i = this.idx(bx * BV + col, by * BV + row);
        this.touch(i);
        this.vertex[i * 4 + 1] = this.cls[i] >= CLS_RUNNING ? encodeShore(w[(row + M) * WIN + col + M] * FIELD_SPACING_M) : 0;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------- drain

  /** One bounded unit of queued work (a neighbour's shore, or a slice of the flow job). False when there was nothing to do. */
  step(): boolean {
    while (this.shoreQueue.length > 0) {
      const id = this.shoreQueue.shift() as number;
      this.shoreQueued.delete(id);
      if (!this.blocks.has(id)) continue;
      this.recomputeShore(blockXOf(id), blockYOf(id));
      return true;
    }
    if (this.flowDirty) { this.flowDirty = false; this.startFlow(); return true; }
    if (this.flowState === 1) { this.relaxSlice(); return true; }
    if (this.flowState === 2) { this.emitSlice(); return true; }
    if (this.flowState === 3) { this.seedSlice(); return true; }
    return false;
  }

  /** Run step() until idle (tests, and a cold fill). Returns the number of steps taken. */
  settle(maxSteps = 1e7): number {
    let k = 0;
    while (k < maxSteps && this.step()) k++;
    return k;
  }

  // ---------------------------------------------------------------------------------------------------- flow

  /** Start (or restart) the flow job: the fill and seeding run as FLOW_EMIT_PER_STEP-texel slices (seedSlice). */
  private startFlow(): void {
    if (!this.dist) this.dist = new Float32Array(this.n * this.n);
    this.heapK.length = 0; this.heapV.length = 0;
    this.seedCursor = 0;
    this.emitCursor = 0;
    this.flowState = 3;
  }

  private seedSlice(): void {
    const total = this.n * this.n, dist = this.dist as Float32Array, cls = this.cls;
    const end = Math.min(total, this.seedCursor + FLOW_EMIT_PER_STEP);
    for (let i = this.seedCursor; i < end; i++) {
      if (cls[i] === CLS_STILL) { dist[i] = 0; this.heapPush(0, i); } else dist[i] = Infinity;
    }
    this.seedCursor = end;
    if (end >= total) this.flowState = 1;
  }

  private relaxSlice(): void {
    const n = this.n, dist = this.dist as Float32Array, cls = this.cls;
    for (let pops = 0; pops < FLOW_POPS_PER_STEP; pops++) {
      if (this.heapK.length === 0) { this.flowState = 2; return; }
      const d = this.heapK[0], i = this.heapV[0];
      this.heapPop();
      if (d > dist[i]) continue;
      const x = i % n, z = (i - x) / n;
      for (const [dx, dz, w] of NEIGHBOURS) {
        const j = ((z + dz + n) % n) * n + ((x + dx + n) % n);
        if (cls[j] < CLS_RUNNING) continue;
        const nd = Math.fround(d + w); // dist is Float32: compare like with like or a pop is wrongly skipped
        if (nd < dist[j]) { dist[j] = nd; this.heapPush(nd, j); }
      }
    }
  }

  private emitSlice(): void {
    const n = this.n, dist = this.dist as Float32Array, cls = this.cls, total = n * n;
    const end = Math.min(total, this.emitCursor + FLOW_EMIT_PER_STEP);
    for (let i = this.emitCursor; i < end; i++) {
      if (cls[i] !== CLS_RUNNING) continue;
      const o = i * 4;
      const di = dist[i];
      let sx = 0, sz = 0;
      if (di !== Infinity) {
        const x = i % n, z = (i - x) / n;
        for (const [dx, dz, w] of NEIGHBOURS) {
          const dj = dist[((z + dz + n) % n) * n + ((x + dx + n) % n)];
          if (dj < di - 1e-4) { const drop = di - dj; sx += (drop * dx) / w; sz += (drop * dz) / w; }
        }
      }
      const len = Math.hypot(sx, sz);
      let bx = FIELD_STILL, bz = FIELD_STILL;
      if (len >= 1e-6) [bx, bz] = encodeFlow(sx / len, sz / len, 1);
      // Only a texel whose bytes change flags its row: a pass over a region whose flow did not move uploads nothing.
      if (this.vertex[o + 2] !== bx || this.vertex[o + 3] !== bz) { this.vertex[o + 2] = bx; this.vertex[o + 3] = bz; this.markRow((i / n) | 0); }
    }
    this.emitCursor = end;
    if (end >= total) this.flowState = 0;
  }

  private heapPush(k: number, v: number): void {
    const K = this.heapK, V = this.heapV;
    let i = K.length;
    K.push(k); V.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (K[p] <= k) break;
      K[i] = K[p]; V[i] = V[p]; i = p;
    }
    K[i] = k; V[i] = v;
  }

  private heapPop(): void {
    const K = this.heapK, V = this.heapV;
    const k = K.pop() as number, v = V.pop() as number;
    const len = K.length;
    if (len === 0) return;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= len) break;
      if (c + 1 < len && K[c + 1] < K[c]) c++;
      if (K[c] >= k) break;
      K[i] = K[c]; V[i] = V[c]; i = c;
    }
    K[i] = k; V[i] = v;
  }

  // ---------------------------------------------------------------------------------------------------- reads (tests, debug)

  /** G in metres at world vertex (vx, vz) (quantised by the byte encoding). */
  shoreByte(vx: number, vz: number): number { return this.vertex[this.idx(vx, vz) * 4 + 1]; }
  waterByte(vx: number, vz: number): number { return this.vertex[this.idx(vx, vz) * 4]; }
  /** The flow bytes (B, A) at world vertex (vx, vz). */
  flowBytes(vx: number, vz: number): [number, number] { const o = this.idx(vx, vz) * 4; return [this.vertex[o + 2], this.vertex[o + 3]]; }
  /** The decoded flow at a vertex: unit direction (x, z) and speed 0..1; speed 0 is still. */
  flowAt(vx: number, vz: number): { x: number; z: number; speed: number } {
    const [b, a] = this.flowBytes(vx, vz);
    const ax = (b / 255 - 0.5) * 2, az = (a / 255 - 0.5) * 2;
    if (Math.abs(ax) < 1 / 255 && Math.abs(az) < 1 / 255) return { x: 0, z: 0, speed: 0 };
    const speed = Math.hypot(ax, az);
    return { x: ax / speed, z: az / speed, speed };
  }
  cellByte(cx: number, cz: number): number { return this.cells[this.idx(cx, cz)]; }
}

export function idOf(bx: number, by: number): number {
  return ((((bx & 0xff) << 24) | ((by & 0xff) << 16) | 0xffff) >>> 0);
}

/** Shore cap in vertices, for tests that want the saturation point. */
export const SHORE_CAP_VERTS = FIELD_SHORE_CAP_M / FIELD_SPACING_M;
