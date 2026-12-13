/**
 * The retail list fill (A4.1): the visible parts of a frame go through `@ac/world-geom`'s `RetailDrawPlanner` and come out as the two draw lists the
 * host runs (`World.opaqueList`, `World.alphaList`).
 *
 * ---- Inputs, per frame -----------------------------------------------------------------------------------------------------
 * `World.cull` finds the visible parts (frustum, retail degrade level) and hands each to `setPart` (its surface kinds, its CYpt) and then to
 * `addToLandCell` (a landscape part, once per 24 m cell that holds it), `setBuilding` (a building part, in its OWNER cell only) or `addToIndoorCell`
 * (an env cell's stab) / `setIndoorStructure` (the cell's own mesh). `finish` plans the frame (`planOutdoor`, or `planIndoor` when env cells draw) and
 * turns the plan into records.
 *
 * ---- Output: which pass draws what -----------------------------------------------------------------------------------------
 * The host draws in two passes with its own three.js objects (creatures, particles) between them, and an alpha surface must blend over those, so the
 * retail sequence is split across the two passes rather than run in one:
 *   `opaqueList` (drawOpaque): per retail segment (the entries between two flushes), the segment's IMMEDIATE draws batched by (pipeline rank, texture
 *     bucket), then that flush's CLIP entries in retail (insertion) order; terrain and portal punches come first.
 *   `alphaList` (drawAlpha): every flush's ALPHA entries, flush by flush, each in retail insertion order.
 * Why the immediates of ONE segment may be batched: they are opaque, depth-tested LESS with depth writes and no blending, so any order of them gives
 * the same pixels (equal-depth ties aside). Why segments are NOT merged: a clip surface blends (ONE, 1 - alpha) and writes depth, so an immediate
 * drawn after a clip surface at the same pixel is rejected where it is farther and wins where it is nearer, which only matches retail when the
 * segment boundary is kept. See the README ("Retail list fill") for what the pass split does not reproduce.
 *
 * Nothing here allocates in steady state: every array, the DrawPart records, the cell and block records and the planner are pooled and grow only
 * when a larger frame first appears.
 */
import {
  DrawPlan, RetailDrawPlanner,
  SURFACE_IMMEDIATE, SURFACE_ALPHA, SURFACE_CLIP,
  ENTRY_IMMEDIATE, ENTRY_CLIP,
  FLUSH_BUILDING, FLUSH_CELL_THRESHOLD, FLUSH_LANDSCAPE_END, FLUSH_FRAME_END,
  type DrawPart, type DrawCell, type DrawBlock, type Landscape, type IndoorCell,
} from '@ac/world-geom';
import { REC_INTS } from '../draw/Executor.js';
import { INST_MAX_RUN } from '../shaders/common.js';
import {
  CELL_PIPELINE_OF, PIPE_CELL, PIPE_CELL_CLIP, PIPE_LAND, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE_LEQUAL, PIPE_PUNCH,
} from '../draw/Pipelines.js';
import { MAX_BLOCKS } from '../gl/Capabilities.js';
import type { BatchTable } from './ModelLib.js';
import type { SurfaceRemap } from './DynamicParts.js';
import { fadedPipeline } from './PartFade.js';

/** Plan ids below this are indoor cells (their ordinal in the drawn list); a part's plan id is `PART_ID_BASE + part index`. */
export const PART_ID_BASE = 1 << 16;
/** At most this many env cells are planned a frame (the rest draw nothing and are counted in `stats.cellsRefused`). */
export const MAX_PLANNED_CELLS = PART_ID_BASE;

const CELLS_PER_BLOCK = 64;
const KEY_BUCKETS = 1024;
/** Sort ranks of the immediate records: pre-pass land and punch, opaque, (3 unused), the ordered tail, then the env-cell program's. */
const RANKS = 7;
const CELL_RANK_BASE = 5;
const TAIL_RANK = 4;

function rankOf(pipeline: number): number {
  switch (pipeline) {
    case PIPE_LAND: return 0;
    case PIPE_PUNCH: return 1;
    case PIPE_MESH_OPAQUE: return 2;
    case PIPE_MESH_OPAQUE_LEQUAL: return 3;
    case PIPE_CELL: return CELL_RANK_BASE;
    case PIPE_CELL_CLIP: return CELL_RANK_BASE + 1;
    default: return TAIL_RANK;
  }
}

/** What the fill counted this frame. A separate object from `FrameStats`, whose keys are pinned by the host contract (`ACGL2_STAT_KEYS`). */
export interface ListStats {
  /** Immediate draws, clip entries and alpha entries in the plan (what the planner returned, before the pass split). */
  immediate: number;
  clip: number;
  alpha: number;
  /** Flush segments the plan recorded, by reason. */
  flushes: number;
  buildingFlushes: number;
  thresholdFlushes: number;
  landscapeFlushes: number;
  frameEndFlushes: number;
  /** Surfaces a full list (3000) refused: not drawn this frame. */
  dropped: number;
  /** Segments of the opaque list (flush boundaries + 1). */
  segments: number;
  /** Cells and blocks the planner walked, and indoor cells it was given. */
  landscapeCells: number;
  landscapeBlocks: number;
  indoorCells: number;
  cellsRefused: number;
  /** Instanced-part runs (H9) the fill built this frame, and the records they replaced (members). */
  instRuns: number;
  instMembers: number;
}

class PartRec implements DrawPart {
  id = 0;
  sortKey = 0;
  surfaces: Uint8Array = new Uint8Array(0);
  /** The surface-kind arrays this part has used, by length: a degrade flip between two level meshes reuses them (made once per length, never per flip). */
  readonly byLen: Array<Uint8Array | undefined> = [];
  playerPart?: boolean;
}

/** The output lists the fill writes into (`World` itself). */
export interface ListOut {
  opaqueList: Int32Array;
  opaqueCount: number;
  opaqueSplit: number;
  /** Split of `alphaList` at the same point: records [0, alphaSplit) are the alpha entries retail flushes with the landscape (`FlushAlphaList(0.0)` before the indoor view's depth clear). */
  alphaSplit: number;
  alphaList: Int32Array;
  alphaCount: number;
  /** Per alpha record, its part's CYpt (`PartRec.sortKey`): the key the particle draws are merged into the alpha list by (`Acgl2.drawAlpha`). Same length in records as `alphaList`. */
  alphaKey: Float32Array;
  /** The instance table the run records of `opaqueList` index: n, then n (part row, slot) pairs per run. */
  instList: Int32Array;
  growEvents: number;
}

export class ListFill {
  /** Doubles handed over by array, never by argument (a non-inlined call boxes a double argument, a heap allocation per call): `key[0]` = the next `setPart`'s CYpt, `cam` = the viewer's x and z for `finish`. */
  readonly key = new Float64Array(1);
  readonly cam = new Float64Array(2);
  readonly planner = new RetailDrawPlanner();
  readonly plan = new DrawPlan();
  readonly stats: ListStats = {
    immediate: 0, clip: 0, alpha: 0, flushes: 0, buildingFlushes: 0, thresholdFlushes: 0, landscapeFlushes: 0, frameEndFlushes: 0,
    dropped: 0, segments: 0, landscapeCells: 0, landscapeBlocks: 0, indoorCells: 0, cellsRefused: 0, instRuns: 0, instMembers: 0,
  };

  // ------------------------------------------------------------------------------------------------ per part
  private partObj: Array<PartRec | undefined> = [];
  /** Visible this frame (valid when the World's stamp for the part is current). */
  private visFlag = new Uint8Array(0);
  /** First batch row of the level mesh the part draws. */
  private batch0 = new Int32Array(0);
  private orderedFlag = new Uint8Array(0);
  /** 1 when the part is `PART_FADED` this frame (A4.0; set by `setPart`): its rows draw with the alpha state and an opaque row goes to the alpha list. */
  private fadedFlag = new Uint8Array(0);
  /** 1 when this frame's visit of the part came from the env-cell walk (the cell programs apply), 0 from the landscape walk. Not the part's `PART_CELL` flag: a dynamic part filed in an env cell carries only `PART_DYNAMIC`. */
  private cellFlag = new Uint8Array(0);
  /** The part's ordinal inside its dynamic object (the index into the object's parts), -1 when it has no surface remap: the key of a per-part remap pair (`SurfaceRemap.findAt`). */
  private ordOf = new Int32Array(0);
  /** The dynamic part's surface remap this frame (null for a static part or an object without one): applied to the record's slot and bucket. */
  private readonly remapOf: Array<SurfaceRemap | null> = [];

  // --------------------------------------------------------------------------------------- landscape structure
  private readonly blockObjs: Array<{ rec: DrawBlock; cells: Array<DrawCell | null> } | undefined> = new Array(MAX_BLOCKS).fill(undefined);
  private readonly cellObjs: Array<DrawCell | undefined> = new Array(MAX_BLOCKS * CELLS_PER_BLOCK).fill(undefined);
  private readonly blockStamp = new Int32Array(MAX_BLOCKS);
  private readonly cellStamp = new Int32Array(MAX_BLOCKS * CELLS_PER_BLOCK);
  /** Parts filed in each cell this frame. A cell's `parts` array is overwritten in place and trimmed to this count before the plan, never emptied first:
   *  V8 frees the backing store of `length = 0`, so refilling an emptied array allocates every frame. */
  private readonly cellN = new Int32Array(MAX_BLOCKS * CELLS_PER_BLOCK);
  private usedBlocks = new Int32Array(256);
  private usedBlockN = 0;
  private usedCells = new Int32Array(1024);
  private usedCellN = 0;
  private fr = 0;
  private grid: Array<DrawBlock | null> = [];
  private gridIdx = new Int32Array(256);
  private readonly ls: Landscape = { width: 1, viewerBlockX: 0, viewerBlockY: 0, viewerCellX: 0, viewerCellY: 0, cellsPerSide: 8, blocks: this.grid };

  // ------------------------------------------------------------------------------------------ indoor structure
  /** The cells handed to the planner (a prefix view of `indoorPool`: the records outlive a frame with fewer cells). */
  private indoor: IndoorCell[] = [];
  private indoorPool: IndoorCell[] = [];
  private cellMeshPart = new Int32Array(64);
  private cellBatch0 = new Int32Array(64);
  private indoorN = 0;
  private indoorPartN = new Int32Array(64);

  // ----------------------------------------------------------------------------------------------- the records
  private opRec = new Int32Array(REC_INTS * 4096);
  private opKey = new Int32Array(4096);
  private opSeg = new Int32Array(4096);
  private tmpRec = new Int32Array(REC_INTS * 4096);
  private tmpSeg = new Int32Array(4096);
  private srtRec = new Int32Array(REC_INTS * 4096);
  private opN = 0;
  private readonly keyCounts = new Int32Array(RANKS * KEY_BUCKETS + 1);
  private segCounts = new Int32Array(64);

  // ------------------------------------------------------------------------------------ instanced-part runs (H9)
  /**
   * `?acgl2instparts=1`: opaque records of DYNAMIC parts (rows below `dynCap`) that share (segment, bucket, firstIndex, count) become ONE run record, drawn as one
   * instanced call (Executor.ts "Instanced-part runs"). Members may differ in part row and surface slot (a palette-remapped look keeps its own slot). Opaque immediates
   * of one segment draw in any order with the same pixels (see the header), so a member moves to its run's place in the list. Default off: the list is as before.
   * Mode 1 groups per flush segment. Mode 2 also groups across segments with no CLIP entry between them (outdoors only): an opaque immediate and a clip surface are the one pair
   * whose order matters (a clip surface blends and writes depth), so with none between two segments their immediates are order-free across the segment boundary too.
   */
  instParts = 0;
  /** Debug (census tools only): fill `recordSeg` with the flush segment of every opaque-list record. */
  census = false;
  recordSeg = new Int32Array(0);
  /** Per segment: the number of earlier flushes that carry a clip entry. Two segments with the same value have NO clip entry between them (mode 2 merges across them). */
  private segGroup = new Int32Array(64);
  /** Rows [0, dynCap) are the dynamic band (set by the World). */
  dynCap = 0;
  private static readonly HASH_SIZE = 16384;
  private readonly instHash = new Int32Array(ListFill.HASH_SIZE);
  private instHeads = 0;
  /** Per op: its run id (-1 = the op is a plain record). Valid only for ops a hash lookup returns. */
  private instRunOf = new Int32Array(4096);
  private runN = 0;
  private runLen = new Int32Array(4096);
  private runHeadMem = new Int32Array(4096);
  private runTailMem = new Int32Array(4096);
  private memN = 0;
  private memPart = new Int32Array(4096);
  private memSlot = new Int32Array(4096);
  private memNext = new Int32Array(4096);

  constructor(private readonly out: ListOut) {}

  /** Size the per-part arrays for `cap` part rows (the World's capacity). */
  ensure(cap: number): void {
    if (this.visFlag.length >= cap) return;
    const u8 = (a: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => { const n = new Uint8Array(cap); n.set(a); return n; };
    this.visFlag = u8(this.visFlag); this.orderedFlag = u8(this.orderedFlag); this.cellFlag = u8(this.cellFlag); this.fadedFlag = u8(this.fadedFlag);
    const b = new Int32Array(cap); b.set(this.batch0); this.batch0 = b;
    const o = new Int32Array(cap).fill(-1); o.set(this.ordOf); this.ordOf = o;
    while (this.remapOf.length < cap) this.remapOf.push(null);
  }

  // =================================================================================================== per frame
  begin(): void {
    this.fr++;
    if (this.fr > 0x3fffffff) { this.blockStamp.fill(0); this.cellStamp.fill(0); this.fr = 1; }
    this.usedBlockN = 0; this.usedCellN = 0; this.indoorN = 0; this.opN = 0; this.preN = 0;
    if (this.runN > 0 || this.instHeads > 0) { this.instHash.fill(0); this.instHeads = 0; this.runN = 0; this.memN = 0; }
    const s = this.stats;
    s.immediate = s.clip = s.alpha = s.flushes = s.buildingFlushes = s.thresholdFlushes = s.landscapeFlushes = s.frameEndFlushes = 0;
    s.dropped = s.segments = s.landscapeCells = s.landscapeBlocks = s.indoorCells = s.cellsRefused = 0;
    s.instRuns = s.instMembers = 0;
  }

  visible(i: number): boolean { return this.visFlag[i] !== 0; }
  /** True when part `i`'s visit this frame came from the env-cell walk (valid when it is visible and its stamp is current). */
  cellWalked(i: number): boolean { return this.cellFlag[i] !== 0; }
  markHidden(i: number): void { this.visFlag[i] = 0; }

  /**
   * Record part `i`'s drawable state for this frame: its surface kinds (one per batch row of the level mesh it draws), the first batch row, whether
   * the mesh keeps its surface order, and `sortKey` = CYpt (retail's viewer distance to the part's sort centre, before the Y-scale of the degrade rule).
   */
  setPart(i: number, batches: BatchTable, batchStart: number, batchEnd: number, ordered: boolean, remap: SurfaceRemap | null, ordinal: number, cellWalk: boolean, faded: boolean): void {
    const sortKey = this.key[0];
    let rec = this.partObj[i];
    if (rec === undefined) { rec = new PartRec(); this.partObj[i] = rec; }
    rec.id = PART_ID_BASE + i;
    rec.sortKey = sortKey;
    const n = batchEnd - batchStart;
    let surf = rec.byLen[n];
    if (surf === undefined) { surf = new Uint8Array(n); rec.byLen[n] = surf; }
    rec.surfaces = surf;
    const pipe = batches.pipeline;
    for (let k = 0; k < n; k++) {
      const p = pipe[batchStart + k];
      // A FADED part (A4.0, PartFade.ts) has a material with alpha: retail's DrawMesh (0059d4a0) sends an opaque subset to the ALPHA list, leaves a clip subset in the
      // CLIP list and an alpha subset in the alpha list. `classifySurface(mask, { materialHasAlpha })` in @ac/world-geom is the same rule.
      surf[k] = p === PIPE_MESH_OPAQUE ? (faded ? SURFACE_ALPHA : SURFACE_IMMEDIATE) : p === PIPE_MESH_CLIP ? SURFACE_CLIP : SURFACE_ALPHA;
    }
    this.visFlag[i] = 1; this.batch0[i] = batchStart; this.orderedFlag[i] = ordered ? 1 : 0; this.cellFlag[i] = cellWalk ? 1 : 0; this.fadedFlag[i] = faded ? 1 : 0; this.remapOf[i] = remap; this.ordOf[i] = ordinal;
  }

  /** A land / punch record (terrain, a portal punch): drawn first, in the first segment, ranked LAND then PUNCH. */
  pushPre(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number): void {
    this.preN++;
    this.pushOp(pipeline, bucket, part, slot, first, count, 0, rankOf(pipeline));
  }

  private pushOp(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number, seg: number, rank: number): void {
    if (this.opN === this.opKey.length) this.growOp();
    const o = this.opN * REC_INTS, r = this.opRec;
    r[o] = pipeline; r[o + 1] = bucket; r[o + 2] = part; r[o + 3] = slot; r[o + 4] = first; r[o + 5] = count;
    this.opSeg[this.opN] = seg;
    // The ordered tail keeps plan order, so its records sort on one constant bucket (the recorded bucket, field 1 above, stays the real one for the executor).
    const kb = rank === TAIL_RANK ? 0 : bucket >= KEY_BUCKETS - 1 ? KEY_BUCKETS - 1 : bucket + 1;
    this.opKey[this.opN++] = rank * KEY_BUCKETS + kb;
  }

  private growOp(): void {
    this.out.growEvents++;
    const cap = this.opKey.length * 2;
    const g = (a: Int32Array<ArrayBuffer>, n: number): Int32Array<ArrayBuffer> => { const b = new Int32Array(n); b.set(a); return b; };
    this.opRec = g(this.opRec, cap * REC_INTS); this.opKey = g(this.opKey, cap); this.opSeg = g(this.opSeg, cap);
    this.tmpRec = new Int32Array(cap * REC_INTS); this.tmpSeg = new Int32Array(cap); this.srtRec = new Int32Array(cap * REC_INTS);
    this.instRunOf = g(this.instRunOf, cap);
    this.runLen = g(this.runLen, cap); this.runHeadMem = g(this.runHeadMem, cap); this.runTailMem = g(this.runTailMem, cap);
  }

  /**
   * An opaque record of a dynamic part (H9). The first record of a key (segment, bucket, firstIndex, count) is pushed as a plain record and remembered in the hash; the
   * second turns it into a run (its `part` field becomes `-(1 + run id)` for now, the table offset after the sort) and joins both; a full run (INST_MAX_RUN) closes and the
   * next record of the key starts a new one.
   */
  private keySeg(seg: number): number { return this.instParts === 2 && this.indoorN === 0 ? this.segGroup[seg] : seg; }

  private pushInst(pipeline: number, bucket: number, part: number, slot: number, first: number, count: number, seg: number, rank: number): void {
    const mask = ListFill.HASH_SIZE - 1;
    const ks = this.keySeg(seg);
    let h = (Math.imul(bucket + 1, 0x9e3779b1) ^ Math.imul(first, 0x85ebca6b) ^ Math.imul(count, 0xc2b2ae35) ^ Math.imul(ks + 1, 0x27d4eb2f)) >>> 0 & mask;
    const r = this.opRec;
    for (;;) {
      const e = this.instHash[h];
      if (e === 0) break;
      const op = e - 1, o = op * REC_INTS;
      if (this.keySeg(this.opSeg[op]) === ks && r[o + 1] === bucket && r[o + 4] === first && r[o + 5] === count) {
        let run = this.instRunOf[op];
        if (run < 0) {
          run = this.runN++;
          this.instRunOf[op] = run;
          if (this.memN === this.memPart.length) this.growMem();
          const m0 = this.memN++;
          this.memPart[m0] = r[o + 2]; this.memSlot[m0] = r[o + 3]; this.memNext[m0] = -1;
          this.runLen[run] = 1; this.runHeadMem[run] = m0; this.runTailMem[run] = m0;
          r[o + 2] = -(run + 1);
        }
        if (this.runLen[run] < INST_MAX_RUN) {
          if (this.memN === this.memPart.length) this.growMem();
          const m = this.memN++;
          this.memPart[m] = part; this.memSlot[m] = slot; this.memNext[m] = -1;
          this.memNext[this.runTailMem[run]] = m; this.runTailMem[run] = m;
          this.runLen[run]++;
          return;
        }
        // the run is full: this record starts the key's next run
        this.pushOp(pipeline, bucket, part, slot, first, count, seg, rank);
        this.instRunOf[this.opN - 1] = -1;
        this.instHash[h] = this.opN;
        return;
      }
      h = (h + 1) & mask;
    }
    this.pushOp(pipeline, bucket, part, slot, first, count, seg, rank);
    if (this.instHeads < ListFill.HASH_SIZE / 2) { this.instRunOf[this.opN - 1] = -1; this.instHash[h] = this.opN; this.instHeads++; }
  }

  private growMem(): void {
    this.out.growEvents++;
    const cap = this.memPart.length * 2;
    const g = (a: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> => { const b = new Int32Array(cap); b.set(a); return b; };
    this.memPart = g(this.memPart); this.memSlot = g(this.memSlot); this.memNext = g(this.memNext);
  }

  /** Write the instance table of this frame's runs and point each run record at its place in it (after the sort: the records carry their run id until now). */
  private flattenRuns(dst: Int32Array, count: number, out: ListOut): void {
    let need = 0;
    for (let r = 0; r < this.runN; r++) need += 1 + 2 * this.runLen[r];
    if (out.instList.length < need) { out.growEvents++; out.instList = new Int32Array(Math.max(need, out.instList.length * 2)); }
    const inst = out.instList;
    let cur = 0, members = 0;
    for (let k = 0; k < count; k++) {
      const o = k * REC_INTS + 2;
      const v = dst[o];
      if (v >= 0) continue;
      const run = -v - 1, n = this.runLen[run];
      dst[o] = -(cur + 1);
      inst[cur++] = n;
      for (let m = this.runHeadMem[run]; m >= 0; m = this.memNext[m]) { inst[cur++] = this.memPart[m]; inst[cur++] = this.memSlot[m]; }
      members += n;
    }
    this.stats.instRuns = this.runN; this.stats.instMembers = members;
  }

  // ----------------------------------------------------------------------------------------- landscape structure
  private getBlock(slot: number): { rec: DrawBlock; cells: Array<DrawCell | null> } {
    let b = this.blockObjs[slot];
    if (b === undefined) {
      const cells: Array<DrawCell | null> = new Array(CELLS_PER_BLOCK).fill(null);
      b = { rec: { inView: true, cells }, cells };
      this.blockObjs[slot] = b;
    }
    if (this.blockStamp[slot] !== this.fr) {
      this.blockStamp[slot] = this.fr;
      b.cells.fill(null);
      if (this.usedBlockN === this.usedBlocks.length) { const n = new Int32Array(this.usedBlockN * 2); n.set(this.usedBlocks); this.usedBlocks = n; }
      this.usedBlocks[this.usedBlockN++] = slot;
    }
    return b;
  }

  private getCell(slot: number, c: number): DrawCell {
    const idx = slot * CELLS_PER_BLOCK + c;
    let cell = this.cellObjs[idx];
    if (cell === undefined) { cell = { inView: true, landId: -1, hasShadowObjects: true, building: null, parts: [] }; this.cellObjs[idx] = cell; }
    if (this.cellStamp[idx] !== this.fr) {
      this.cellStamp[idx] = this.fr;
      this.cellN[idx] = 0; cell.building = null;
      if (this.usedCellN === this.usedCells.length) { const n = new Int32Array(this.usedCellN * 2); n.set(this.usedCells); this.usedCells = n; }
      this.usedCells[this.usedCellN++] = idx;
      this.getBlock(slot).cells[c] = cell;
    }
    return cell;
  }

  /** A visible landscape part, filed in 24 m cell `c` of block `slot`: it is a candidate there (the planner draws it at the first cell in ring order). */
  addToLandCell(slot: number, c: number, part: number): void {
    this.fileLand(this.getCell(slot, c), slot * CELLS_PER_BLOCK + c, this.partObj[part]!);
  }

  private fileLand(cell: DrawCell, idx: number, rec: PartRec): void {
    const n = this.cellN[idx]++, a = cell.parts as DrawPart[];
    if (n < a.length) a[n] = rec; else a.push(rec);
  }

  /** A visible building part: the cell's building (the hard flush comes before it); a second building part of the same cell is an ordinary part. */
  setBuilding(slot: number, c: number, part: number): void {
    const cell = this.getCell(slot, c);
    if (cell.building === null) cell.building = this.partObj[part]!;
    else this.fileLand(cell, slot * CELLS_PER_BLOCK + c, this.partObj[part]!);
  }

  // ------------------------------------------------------------------------------------------- indoor structure
  /** Open the indoor cell list: `n` drawn cells, ordinal k is the k-th drawn id. */
  beginIndoor(n: number): void {
    const planned = n > MAX_PLANNED_CELLS ? MAX_PLANNED_CELLS : n;
    this.stats.cellsRefused = n - planned;
    if (this.cellMeshPart.length < planned) {
      let cap = this.cellMeshPart.length;
      while (cap < planned) cap *= 2;
      this.cellMeshPart = new Int32Array(cap); this.cellBatch0 = new Int32Array(cap); this.indoorPartN = new Int32Array(cap);
    }
    while (this.indoorPool.length < planned) this.indoorPool.push({ id: this.indoorPool.length, hasStructure: false, envSurfaces: EMPTY_SURFACES, parts: [] });
    for (let k = this.indoor.length; k < planned; k++) this.indoor.push(this.indoorPool[k]);
    if (this.indoor.length > planned) this.indoor.length = planned;
    for (let k = 0; k < planned; k++) {
      const c = this.indoor[k];
      c.id = k; c.hasStructure = false; this.indoorPartN[k] = 0; c.envSurfaces = EMPTY_SURFACES;
      this.cellMeshPart[k] = -1; this.cellBatch0[k] = 0;
    }
    this.indoorN = planned;
  }

  get plannedCells(): number { return this.indoorN; }

  addToIndoorCell(k: number, part: number): void {
    if (k >= this.indoorN) return;
    const a = this.indoor[k].parts as DrawPart[], n = this.indoorPartN[k]++;
    if (n < a.length) a[n] = this.partObj[part]!; else a.push(this.partObj[part]!);
  }

  /** Cell `k`'s own mesh part is visible: the cell has a structure whose surfaces are the part's. */
  setIndoorStructure(k: number, part: number): void {
    if (k >= this.indoorN) return;
    const c = this.indoor[k];
    c.hasStructure = true; c.envSurfaces = this.partObj[part]!.surfaces;
    this.cellMeshPart[k] = part; this.cellBatch0[k] = this.batch0[part];
  }

  // ================================================================================================== the plan
  /**
   * Plan the frame and write the two lists. `landscape`: the landscape draws (with `camX`, `camZ` the viewer); `indoor`: env cells are in the plan
   * (`beginIndoor` was called); `cellSplit`: the host splits the opaque list at the depth clear, so `opaqueSplit` marks where the cell records start.
   */
  finish(batches: BatchTable, landscape: boolean, cellSplit: boolean): void {
    const plan = this.plan;
    const useLand = landscape && this.usedBlockN > 0;
    // trim each filed cell's array to this frame's count (a no-op when it did not shrink by more than V8's slack)
    for (let a = 0; a < this.usedCellN; a++) { const idx = this.usedCells[a], arr = this.cellObjs[idx]!.parts; if (arr.length > this.cellN[idx]) arr.length = this.cellN[idx]; }
    for (let k = 0; k < this.indoorN; k++) { const arr = this.indoor[k].parts; if (arr.length > this.indoorPartN[k]) arr.length = this.indoorPartN[k]; }
    if (useLand) this.armLandscape();
    if (this.indoorN > 0) this.planner.planIndoor(useLand ? this.ls : null, this.indoor, plan);
    else if (useLand) this.planner.planOutdoor(this.ls, plan);
    else plan.reset();
    if (useLand) this.disarmLandscape();
    this.convert(batches, cellSplit && this.indoorN > 0);
  }

  private armLandscape(): void {
    const camX = this.cam[0], camZ = this.cam[1];
    const vbx = Math.floor(camX / 192), vby = Math.floor(camZ / 192);
    let r = 0;
    for (let a = 0; a < this.usedBlockN; a++) {
      const key = this.keyOf(this.usedBlocks[a]);
      const dx = Math.abs((key >> 8) - vbx), dy = Math.abs((key & 0xff) - vby);
      if (dx > r) r = dx;
      if (dy > r) r = dy;
    }
    const w = 2 * r + 1;
    if (this.grid.length < w * w) { const g: Array<DrawBlock | null> = new Array(w * w).fill(null); this.grid = g; this.ls.blocks = g; }
    if (this.gridIdx.length < this.usedBlockN) this.gridIdx = new Int32Array(this.usedBlocks.length);
    for (let a = 0; a < this.usedBlockN; a++) {
      const slot = this.usedBlocks[a], key = this.keyOf(slot);
      const idx = w * ((key >> 8) - vbx + r) + ((key & 0xff) - vby + r);
      this.gridIdx[a] = idx;
      this.grid[idx] = this.blockObjs[slot]!.rec;
    }
    const ls = this.ls;
    ls.width = w; ls.viewerBlockX = r; ls.viewerBlockY = r;
    ls.viewerCellX = Math.floor(camX / 24) & 7; ls.viewerCellY = Math.floor(camZ / 24) & 7;
    this.stats.landscapeBlocks = this.usedBlockN; this.stats.landscapeCells = this.usedCellN;
  }

  private disarmLandscape(): void { for (let a = 0; a < this.usedBlockN; a++) this.grid[this.gridIdx[a]] = null; }

  /** Block key (bx << 8 | by) of a slot; set by the World through `blockKeys`. */
  blockKeys: Int32Array = new Int32Array(0);
  private keyOf(slot: number): number { return this.blockKeys[slot]; }

  // ------------------------------------------------------------------------------------------- plan -> records
  private convert(batches: BatchTable, cellSplit: boolean): void {
    const plan = this.plan, out = this.out, s = this.stats;
    const fc = plan.flushCount;
    s.flushes = fc; s.segments = fc + 1; s.dropped = plan.droppedCount; s.indoorCells = this.indoorN;
    for (let f = 0; f < fc; f++) {
      const r = plan.flushReason[f];
      if (r === FLUSH_BUILDING) s.buildingFlushes++; else if (r === FLUSH_CELL_THRESHOLD) s.thresholdFlushes++;
      else if (r === FLUSH_LANDSCAPE_END) s.landscapeFlushes++; else if (r === FLUSH_FRAME_END) s.frameEndFlushes++;
    }
    if (this.instParts === 2) {
      if (this.segGroup.length < fc + 2) this.segGroup = new Int32Array((fc + 2) * 2);
      this.segGroup[0] = 0;
      for (let f = 0; f < fc; f++) {
        let hasClip = 0;
        for (let k = plan.flushStart[f]; k < plan.flushEnd[f]; k++) if (plan.kinds[k] === ENTRY_CLIP) { hasClip = 1; break; }
        this.segGroup[f + 1] = this.segGroup[f] + hasClip;
      }
    }
    // 1. the immediate entries become records of their segment
    let e = 0;
    for (let seg = 0; seg <= fc; seg++) {
      const end = seg < fc ? plan.flushStart[seg] : plan.count;
      for (; e < end; e++) this.pushEntry(plan, e, seg, batches);
      if (seg < fc) e = plan.flushEnd[seg];
    }
    // 2. stable counting sorts: by (rank, bucket), then by segment => sorted by (segment, rank, bucket)
    const n = this.opN;
    if (this.segCounts.length < fc + 2) this.segCounts = new Int32Array((fc + 2) * 2);
    const kc = this.keyCounts, sc = this.segCounts;
    kc.fill(0);
    for (let i = 0; i < n; i++) kc[this.opKey[i] + 1]++;
    for (let k = 1; k < kc.length; k++) kc[k] += kc[k - 1];
    for (let i = 0; i < n; i++) {
      const to = kc[this.opKey[i]]++, from = i * REC_INTS, t = to * REC_INTS;
      const a = this.opRec, b = this.tmpRec;
      b[t] = a[from]; b[t + 1] = a[from + 1]; b[t + 2] = a[from + 2]; b[t + 3] = a[from + 3]; b[t + 4] = a[from + 4]; b[t + 5] = a[from + 5];
      this.tmpSeg[to] = this.opSeg[i];
    }
    sc.fill(0, 0, fc + 2);
    for (let i = 0; i < n; i++) sc[this.tmpSeg[i] + 1]++;
    for (let k = 1; k < fc + 2; k++) sc[k] += sc[k - 1];
    const segStart = this.segStartScratch(fc + 2);
    for (let k = 0; k < fc + 2; k++) segStart[k] = sc[k];
    for (let i = 0; i < n; i++) {
      const to = sc[this.tmpSeg[i]]++, from = i * REC_INTS, t = to * REC_INTS;
      const a = this.tmpRec, b = this.srtRec;
      b[t] = a[from]; b[t + 1] = a[from + 1]; b[t + 2] = a[from + 2]; b[t + 3] = a[from + 3]; b[t + 4] = a[from + 4]; b[t + 5] = a[from + 5];
    }
    // 3. emit: each segment's immediates, then its flush's clip entries (opaque list); alpha entries to the alpha list
    let nClip = 0, nAlpha = 0;
    for (let f = 0; f < fc; f++) for (let k = plan.flushStart[f]; k < plan.flushEnd[f]; k++) { if (plan.kinds[k] === ENTRY_CLIP) nClip++; else nAlpha++; }
    s.immediate = n - this.preCount(); s.clip = nClip; s.alpha = nAlpha;
    if (out.opaqueList.length < (n + nClip) * REC_INTS) { out.growEvents++; out.opaqueList = new Int32Array(Math.max((n + nClip) * REC_INTS, out.opaqueList.length * 2)); }
    if (out.alphaList.length < nAlpha * REC_INTS) { out.growEvents++; out.alphaList = new Int32Array(Math.max(nAlpha * REC_INTS, out.alphaList.length * 2)); }
    if (out.alphaKey.length < nAlpha) { out.alphaKey = new Float32Array(Math.max(nAlpha, out.alphaKey.length * 2)); }
    const dst = out.opaqueList, src = this.srtRec;
    let p = 0, split = -1, an = 0, asplit = -1;
    for (let seg = 0; seg <= fc; seg++) {
      const from = segStart[seg], to = segStart[seg + 1];
      if (cellSplit && split < 0) {
        let k = from;
        for (; k < to; k++) if (rankOf(src[k * REC_INTS]) >= CELL_RANK_BASE) break;
        if (k < to) { split = p + (k - from); asplit = an; }
      }
      if (this.census) { if (this.recordSeg.length < n + nClip + 8) this.recordSeg = new Int32Array((n + nClip + 8) * 2); for (let k = 0; k < to - from; k++) this.recordSeg[p + k] = seg; }
      for (let k = from * REC_INTS, o = p * REC_INTS, e2 = to * REC_INTS; k < e2; k++) dst[o++] = src[k]; // a loop, not set(subarray): the view would allocate per segment
      p += to - from;
      if (seg === fc) break;
      if (cellSplit && split < 0 && plan.flushReason[seg] === FLUSH_FRAME_END) { split = p; asplit = an; }
      for (let k = plan.flushStart[seg]; k < plan.flushEnd[seg]; k++) {
        if (plan.kinds[k] === ENTRY_CLIP) { if (this.census) this.recordSeg[p] = seg; p = this.emit(plan, k, batches, dst, p); }
        else {
          const part = this.partOf(plan, k), rec = this.partObj[part];
          out.alphaKey[an] = rec === undefined ? 0 : rec.sortKey;
          an = this.emit(plan, k, batches, out.alphaList, an);
        }
      }
      if (cellSplit && split < 0 && plan.flushReason[seg] === FLUSH_LANDSCAPE_END) { split = p; asplit = an; }
    }
    if (this.runN > 0) this.flattenRuns(dst, p, out);
    out.opaqueCount = p; out.alphaCount = an;
    out.opaqueSplit = split < 0 ? p : split;
    out.alphaSplit = asplit < 0 ? an : asplit;
  }

  private segStarts = new Int32Array(64);
  private segStartScratch(n: number): Int32Array { if (this.segStarts.length < n) this.segStarts = new Int32Array(n * 2); return this.segStarts; }
  private preN = 0;
  private preCount(): number { return this.preN; }

  private rmSlot = 0;
  private rmBucket = 0;
  /** A dynamic object's surface remap (A3.0): a batch whose surface slot is `from` is recorded with the remap's slot and bucket. Result in `rmSlot` / `rmBucket`. */
  private remapRow(part: number, slot: number, bucket: number): void {
    const rm = this.remapOf[part];
    if (rm !== null) {
      const j = rm.findAt(slot, this.ordOf[part]);
      if (j >= 0) { slot = rm.toSlot[j]; bucket = rm.toBucket[j]; }
    }
    this.rmSlot = slot; this.rmBucket = bucket;
  }

  /** Resolve plan entry `e` to its batch row: part index, batch row. */
  private rowOf(plan: DrawPlan, e: number): number {
    const id = plan.ids[e];
    return (id >= PART_ID_BASE ? this.batch0[id - PART_ID_BASE] : this.cellBatch0[id]) + plan.surfaces[e];
  }
  private partOf(plan: DrawPlan, e: number): number {
    const id = plan.ids[e];
    return id >= PART_ID_BASE ? id - PART_ID_BASE : this.cellMeshPart[id];
  }

  /** Write the record of entry `e` at record `at` of `dst`; returns the next record index. */
  private emit(plan: DrawPlan, e: number, batches: BatchTable, dst: Int32Array, at: number): number {
    const part = this.partOf(plan, e), b = this.rowOf(plan, e);
    let pl = batches.pipeline[b];
    if (this.cellFlag[part] !== 0) pl = CELL_PIPELINE_OF[pl];
    if (this.fadedFlag[part] !== 0) pl = fadedPipeline(pl); // a faded part's rows draw with the alpha state (a clip row keeps its place in the clip segment)
    const o = at * REC_INTS;
    this.remapRow(part, batches.slot[b], batches.bucket[b]);
    dst[o] = pl; dst[o + 1] = this.rmBucket; dst[o + 2] = part; dst[o + 3] = this.rmSlot; dst[o + 4] = batches.first[b]; dst[o + 5] = batches.count[b];
    return at + 1;
  }

  private pushEntry(plan: DrawPlan, e: number, seg: number, batches: BatchTable): void {
    if (plan.kinds[e] !== ENTRY_IMMEDIATE) return;
    const part = this.partOf(plan, e), b = this.rowOf(plan, e);
    let pl = batches.pipeline[b];
    const cell = this.cellFlag[part] !== 0;
    if (cell) pl = CELL_PIPELINE_OF[pl];
    // An ordered mesh (landscape) keeps its surfaces in plan order in the tail rank; a cell record (whatever the mesh says) ranks by its program.
    const rank = !cell && this.orderedFlag[part] !== 0 ? TAIL_RANK : rankOf(pl);
    this.remapRow(part, batches.slot[b], batches.bucket[b]);
    if (this.instParts !== 0 && part < this.dynCap && pl === PIPE_MESH_OPAQUE && !cell && rank !== TAIL_RANK) this.pushInst(pl, this.rmBucket, part, this.rmSlot, batches.first[b], batches.count[b], seg, rank);
    else this.pushOp(pl, this.rmBucket, part, this.rmSlot, batches.first[b], batches.count[b], seg, rank);
  }
}

const EMPTY_SURFACES = new Uint8Array(0);
