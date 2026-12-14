import type * as THREE from 'three';
import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

/**
 * The host's env-cell feed for acgl2 (M2, Option C): the HOST decides what is visible and how a cell looks from the same objects three
 * draws from, and acgl2 consumes the answer as one snapshot per frame. acgl2 reads the cell geometry from the client dats ITSELF, so the
 * feed carries only WHICH cells exist (`loadCell` / `unloadCell`) and, per frame, WHICH of them draw and how (`setCellFrame`).
 * Nothing here changes what three draws: the feed only READS the visibility the three-side rules already wrote.
 *
 * Cell ids are always FULL ids (landblock id in the high 16 bits, cell index 0x0100+ in the low 16).
 */

/** The calls the host makes into acgl2's cell model (acgl2's `Acgl2` class implements them; tests pass a recording fake). */
export interface Acgl2CellFeed {
  /** Build the cell's meshes from the dats. False when acgl2 did not take the cell (no data yet, or its model is full): the host asks again later. */
  loadCell(cellId: number): boolean;
  /** After a `loadCell` that returned false: whether a streamed file that is on its way was the cause (retries back off), as opposed to a capacity or data refusal (retries stay at 30 frames). Absent = assume a miss. */
  lastRefusalWasMiss?(): boolean;
  /** Drop a cell loaded earlier (and everything acgl2 holds for it). Called once per cell the host no longer has. */
  unloadCell(cellId: number): void;
  /** This frame's snapshot. The object and everything in it are REUSED by the host: read it during the call, copy what is kept. */
  setCellFrame(frame: CellFrame): void;
}

/** 0 = no cell view (the camera is outdoors; building cells seen through open doorways may still draw), 1 = the camera is in a building cell that sees outside, 2 = in a dungeon. */
export const CELL_MODE_OUTDOORS = 0;
export const CELL_MODE_INDOOR_VIEW = 1;
export const CELL_MODE_DUNGEON = 2;
export type CellMode = typeof CELL_MODE_OUTDOORS | typeof CELL_MODE_INDOOR_VIEW | typeof CELL_MODE_DUNGEON;

/** A clip rectangle in NDC (x right, y up), the cell's portal-flood view (scene/IndoorView.ts ClipRect). */
export interface CellViewRect { x0: number; y0: number; x1: number; y1: number }

/**
 * A set of cell ids that is rebuilt every frame WITHOUT allocating: the members are a typed array plus a count (iterate `ids[0 .. count)`), and
 * membership is a generation-stamped Map that is never cleared. `reset()` only bumps the generation, so a refill touches existing Map keys (no
 * table rebuild: V8's Set/Map `clear()` swaps in a fresh table and a refill past a few entries reallocates it, a few KB per busy frame).
 * Stamps of ids that left the host are dropped with `forget` (the hub does it on unload) and by an amortised sweep.
 */
export class CellIdSet {
  ids = new Uint32Array(64);
  count = 0;
  private readonly stamp = new Map<number, number>();
  private gen = 1;
  private sweepAt = 4096;

  reset(): void {
    this.gen++;
    this.count = 0;
    if (this.stamp.size > this.sweepAt) this.sweep();
  }
  add(id: number): void {
    if (this.stamp.get(id) === this.gen) return;
    this.stamp.set(id, this.gen);
    if (this.count === this.ids.length) { const g = new Uint32Array(this.ids.length * 2); g.set(this.ids); this.ids = g; }
    this.ids[this.count++] = id;
  }
  has(id: number): boolean { return this.stamp.get(id) === this.gen; }
  forget(id: number): void { this.stamp.delete(id); }
  private readonly dropOld = (g: number, id: number): void => { if (g !== this.gen) this.stamp.delete(id); };
  private sweep(): void {
    this.stamp.forEach(this.dropOld);
    this.sweepAt = Math.max(4096, this.stamp.size * 4);
  }
}

/** The flood's clip rectangles of this frame: parallel arrays (`ids[i]` has the rect `vals[4i .. 4i+4)` = x0, y0, x1, y1), `count` in use. Same no-allocation scheme as CellIdSet. */
export class CellRects {
  readonly members = new CellIdSet();
  ids = new Uint32Array(16);
  vals = new Float64Array(64);
  count = 0;
  private readonly slot = new Map<number, number>();
  reset(): void { this.members.reset(); this.count = 0; }
  set(id: number, x0: number, y0: number, x1: number, y1: number): void {
    let i: number;
    if (this.members.has(id)) i = this.slot.get(id)!;
    else {
      this.members.add(id);
      if (this.count === this.ids.length) {
        const gi = new Uint32Array(this.ids.length * 2); gi.set(this.ids); this.ids = gi;
        const gv = new Float64Array(this.vals.length * 2); gv.set(this.vals); this.vals = gv;
      }
      i = this.count++;
      this.ids[i] = id;
      this.slot.set(id, i);
    }
    const o = i * 4;
    this.vals[o] = x0; this.vals[o + 1] = y0; this.vals[o + 2] = x1; this.vals[o + 3] = y1;
  }
  /** The index of the cell's rect in `ids` / `vals`, or -1 when the cell has none this frame (it draws unclipped). */
  indexOf(id: number): number { return this.members.has(id) ? this.slot.get(id)! : -1; }
  forget(id: number): void { this.members.forget(id); this.slot.delete(id); }
}

/**
 * One frame of cell visibility. Reused: the same object and sets every frame (valid until the next `update`; copy what is kept).
 *
 * - `drawn`: the cells whose three groups are visible this frame (surface cells with `mesh.visible`; dungeon groups the cell flood draws). The census
 *   contract: acgl2 draws exactly these.
 * - `rects`: the cells clipped to a portal-flood rectangle (indoor view only: the cells the flood from the camera's cell reaches). A drawn cell with
 *   no rect draws unclipped, depth-tested with the landscape, as three does.
 * - `openGate`: drawn surface cells that belong to their block's building-portal stab set (visible through an open doorway gate).
 * - `landscape`: whether the landscape draws this frame (false in a dungeon and in a sealed or portal-less indoor view).
 * - `pool`: the cells whose DAT lights count this frame. Indoor view: the viewer's cell and its PVS. Dungeon: every streamed cell unless the source says
 *   otherwise (retail's light table is not narrowed by the view flood: CEnvCell::add_dynamic_lights @ 0052d410 walks the whole `visible_cell_table`),
 *   so a lamp in a cell the flood hides still lights what is drawn.
 */
export interface CellFrame {
  mode: CellMode;
  frameNo: number;
  landscape: boolean;
  readonly drawn: CellIdSet;
  readonly rects: CellRects;
  readonly openGate: CellIdSet;
  readonly pool: CellIdSet;
}

/** The slice of `landblockObjects.surfaceCellRegistry` the feed reads (SurfaceCellBlock). */
export interface SurfaceBlockLike {
  readonly meshes: ReadonlyMap<number, { visible: boolean }>;
  readonly stabSet: ReadonlySet<number>;
}

/** The slice of `sceneManager.indoorView` the feed reads (IndoorViewContext). The flood's rectangles are NOT on it: they come from `CellFrameSources.indoorClip`. */
export interface IndoorViewLike {
  readonly blockKey: number;
  readonly cells: ReadonlySet<number>;
}

/** The slice of DungeonRenderer + DungeonCellFlood the feed reads. */
export interface DungeonFeedSource {
  /** True while the player is in a dungeon with its cells streamed. */
  active(): boolean;
  /** DungeonRenderer.cellGroups: the streamed cell groups by FULL cell id. */
  cells(): ReadonlyMap<number, { visible: boolean }>;
  /** DungeonCellFlood.drawnCells(camera): the env cells (low 16 bits) the rule draws, null when the rule has no answer (every streamed group then draws). */
  drawnCells(camera: THREE.Camera): ReadonlySet<number> | null;
  /** The cells (low 16 bits) whose DAT lights count; absent: every streamed cell (retail does not narrow its light table by the view flood). */
  pool?(): ReadonlySet<number> | null;
}

export interface CellFrameSources {
  /** blockKey ((bx << 8) | by) -> that block's surface cells. */
  surface(): ReadonlyMap<number, SurfaceBlockLike>;
  indoorView(): IndoorViewLike | null;
  /**
   * The CURRENT frame's portal-flood rectangles of the indoor view, keyed by cell index (low 16 bits), or null (no view, no portal data). three computes
   * them inside `renderIndoorView`, after the feed would run, so the host's source runs the same flood now: `floodIndoorClips(sceneManager.indoorView,
   * camera, ownMap)` (scene/IndoorView.ts), which is the very call `renderIndoorView` makes. Needs the camera's matrices final (`updateMatrixWorld`).
   */
  indoorClip(camera: THREE.Camera): ReadonlyMap<number, CellViewRect> | null;
  dungeon: DungeonFeedSource;
  /** Whether the landscape draws this frame while the camera is outdoors or in an indoor view (a dungeon never has it). */
  landscape(camera: THREE.Camera): boolean;
}

/** Frames before a cell acgl2 refused (or whose load threw) is asked again for the first time; counted per cell from its own last attempt. */
export const CELL_REFUSED_RETRY_FRAMES = 30;
/** The second and later retries of a cell that keeps being refused wait this long (a file that never arrives, a store that failed: no cell is re-read and re-parsed twice a second forever). */
export const CELL_REFUSED_BACKOFF_FRAMES = [CELL_REFUSED_RETRY_FRAMES, 300, 1800] as const;
/** At most this many due refused cells are asked again per frame, oldest attempt first: every arrival is honoured at once (a cell whose file just came is back within 30 frames), and the work a burst of arrivals causes is spread over frames. */
export const CELL_RETRIES_PER_FRAME = 2;
/** Frames before refusal number `tries` (1 = the first) is asked again. */
export function cellRetryDelay(tries: number): number { return CELL_REFUSED_BACKOFF_FRAMES[Math.min(tries, CELL_REFUSED_BACKOFF_FRAMES.length) - 1]; }

/** `loads` counts loadCell calls acgl2 ACCEPTED; `loadCalls` every call (retries included); `unloads` the unloadCell calls made. */
export interface CellFeedCounts { loaded: number; refused: number; loads: number; loadCalls: number; unloads: number }

/**
 * Keeps acgl2's cell model equal to the host's loaded cells and hands it the per-frame snapshot.
 *
 * LOADED cells = every surface cell mesh in the registry (built on demand and retired by the streamer) plus every streamed dungeon cell
 * group. They are diffed once per `update` against what acgl2 was told: a new cell is `loadCell`d, a vanished one `unloadCell`d, so a walk in and
 * out of buildings and through a dungeon portal pairs every load with one unload (nothing leaks). A `loadCell` that returns false OR throws is a
 * refusal (retried after CELL_REFUSED_RETRY_FRAMES); one bad cell never stops the others, and an `unloadCell` that throws is reported and forgotten.
 * `attach` starts fresh books (acgl2 is built lazily, or rebuilt): the next `update` loads every cell the host has THEN, so a cell that went away
 * while detached is never loaded. `detach` drops the target and the books.
 *
 * Allocation: after warm-up an `update` allocates nothing: the frame's collections are typed arrays plus generation-stamped membership maps that are
 * never cleared (CellIdSet), the bookkeeping maps only update existing keys, and the traversals use `forEach` with member callbacks.
 *
 * Call it once per frame, after the camera is final and after the three-side rules ran (`applySurfaceCellVisibility`, `updateIndoorView`,
 * `DungeonCellFlood.apply`), and BEFORE the dungeon rule's `restore()`: it reads the visibility they wrote and `drawnCells`. When building the frame throws,
 * `setCellFrame` is skipped (acgl2 keeps the last good frame).
 */
export class Acgl2CellFeedHub {
  private target: Acgl2CellFeed | null = null;
  /** Every host cell -> the sync generation that last saw it. */
  private readonly seen = new Map<number, number>();
  /** Cells the target took, and the ones it refused (id -> tick of the last attempt). */
  private readonly told = new Set<number>();
  /** Bumped whenever the set of cells acgl2 holds changes (`holds` answers can only change when this does): lets a per-frame reader cache its answer. */
  version = 0;
  private readonly refused = new Map<number, number>();
  /** Refusals so far of each refused cell (its backoff step). Reset to 1 when a streamed file arrives or a cell unloads (room may have been freed): the retry is then due again in 30 frames. */
  private readonly refusedTries = new Map<number, number>();
  private resetBackoff = false;
  private offArrival: (() => void) | null = null;
  private gen = 0;
  private tick = 0;
  private loads = 0;
  private loadCalls = 0;
  private unloads = 0;

  private readonly frame: CellFrame = {
    mode: CELL_MODE_OUTDOORS, frameNo: 0, landscape: true,
    drawn: new CellIdSet(), rects: new CellRects(), openGate: new CellIdSet(), pool: new CellIdSet(),
  };
  // Per-update scratch read by the visitors (members, so the visitors exist once).
  private curPrefix = 0;
  private curGen = 0;
  private curBlockStab: ReadonlySet<number> | null = null;
  private curPool: ReadonlySet<number> | null = null;
  private curDrawn: ReadonlySet<number> | null = null;
  private curAnyInDrawn = false;

  constructor(private readonly onError: (where: string, err: unknown) => void = () => {}) {}

  /** Start feeding `target` (a second attach replaces the first). The next `update` loads every cell the host has at that moment. */
  attach(target: Acgl2CellFeed): void {
    this.target = target;
    this.forgetAll();
    // A streamed file that arrived may be what a refused cell waited for: its backoff starts over (the cell is then asked again within CELL_REFUSED_RETRY_FRAMES).
    this.offArrival?.();
    this.offArrival = onDatMissResolved(this.noteArrival);
  }

  detach(): void {
    this.target = null;
    this.offArrival?.();
    this.offArrival = null;
    this.forgetAll();
  }

  /** A streamed dat file arrived (public so a test can drive it): every refused cell's backoff starts over at the next `update`; the retries themselves are paced by CELL_RETRIES_PER_FRAME. */
  readonly noteArrival = (): void => { this.resetBackoff = true; };

  private forgetAll(): void {
    this.seen.forEach(this.forgetStamp);
    this.seen.clear();
    this.told.clear();
    this.version++;
    this.refused.clear();
    this.refusedTries.clear();
  }

  get attached(): boolean { return this.target !== null; }

  get counts(): CellFeedCounts {
    return { loaded: this.told.size, refused: this.refused.size, loads: this.loads, loadCalls: this.loadCalls, unloads: this.unloads };
  }

  /** The last frame built (reused object): for the debug report and tests. */
  get lastFrame(): Readonly<CellFrame> { return this.frame; }

  /** Whether the target holds this cell (it took the `loadCell`): a cell it refused, or has not been asked about yet, is drawn by nobody on its side, so three must keep it. */
  holds(cellId: number): boolean { return this.told.has(cellId >>> 0); }

  /** True when the last `update` built the frame AND the target took it. A frame that threw somewhere is half-built or old: nothing is hidden from three on it. */
  get lastFrameTaken(): boolean { return this.frameTaken; }
  private frameTaken = false;

  /** One frame: diff the loaded cells, rebuild the snapshot from the sources, and hand it to the target. Nothing to do (and nothing read) while detached. */
  update(sources: CellFrameSources, camera: THREE.Camera, frameNo: number): void {
    const target = this.target;
    this.frameTaken = false;
    if (!target) return;
    this.tick++;
    try { this.sync(sources); } catch (err) { this.onError('sync', err); }
    let built = false;
    try { this.build(sources, camera, frameNo); built = true; } catch (err) { this.onError('build', err); } finally {
      this.curBlockStab = null; this.curPool = null; this.curDrawn = null;
    }
    if (!built) return;
    try { target.setCellFrame(this.frame); this.frameTaken = true; } catch (err) { this.onError('setCellFrame', err); }
  }

  // ---- load / unload -------------------------------------------------------------------------------------------------------------

  private sync(sources: CellFrameSources): void {
    this.curGen = ++this.gen;
    sources.surface().forEach(this.visitBlock);
    if (sources.dungeon.active()) sources.dungeon.cells().forEach(this.visitDungeonCell);
    this.seen.forEach(this.dropStale);              // deleting during Map.forEach is defined
    if (this.resetBackoff) { this.resetBackoff = false; this.refusedTries.forEach(this.restartBackoff); }
    // Oldest attempt first (a retry that fails re-enters `refused` at the end), at most CELL_RETRIES_PER_FRAME per frame. `forEach` with a bound callback: a `for...of` over the
    // Map would allocate its iterator and entry arrays every frame a cell is refused.
    this.retryBudget = CELL_RETRIES_PER_FRAME;
    this.refused.forEach(this.retryRefused);
  }

  private retryBudget = 0;
  private readonly retryRefused = (at: number, id: number): void => {
    if (this.retryBudget <= 0 || this.tick - at < cellRetryDelay(this.refusedTries.get(id) ?? 1)) return;
    this.retryBudget--;
    this.request(id);
  };

  private readonly restartBackoff = (_n: number, id: number): void => { this.refusedTries.set(id, 1); };

  private readonly visitBlock = (block: SurfaceBlockLike, blockKey: number): void => {
    this.curPrefix = ((blockKey & 0xffff) << 16) >>> 0;
    block.meshes.forEach(this.visitSurfaceCell);
  };
  private readonly visitSurfaceCell = (_m: { visible: boolean }, idx: number): void => { this.note((this.curPrefix | idx) >>> 0); };
  private readonly visitDungeonCell = (_g: { visible: boolean }, id: number): void => { this.note(id >>> 0); };

  /** A host cell exists this generation: new to the target -> load it. */
  private note(id: number): void {
    this.seen.set(id, this.curGen);
    if (this.told.has(id) || this.refused.has(id)) return;
    this.request(id);
  }

  /** Ask the target to load `id`; a refusal or a throw both leave it in `refused` (retried on its own clock). */
  private request(id: number): void {
    const t = this.target;
    if (!t) return;
    this.loadCalls++;
    let ok = false, threw = false;
    try { ok = t.loadCell(id); } catch (err) { threw = true; this.onError('loadCell', err); }
    if (ok) { this.loads++; this.told.add(id); this.version++; this.refused.delete(id); this.refusedTries.delete(id); } else {
      // Only a refusal for a file on its way backs off; one for capacity or data keeps the 30-frame retry (nothing signals when room appears, unlike an arrival).
      let miss = false; // a throw left the flag from an earlier call: not a streaming miss
      if (!threw) { try { miss = t.lastRefusalWasMiss?.() ?? true; } catch { miss = false; } }
      this.refused.delete(id); // re-inserted at the end: iteration order is last-attempt order
      this.refused.set(id, this.tick); this.refusedTries.set(id, miss ? (this.refusedTries.get(id) ?? 0) + 1 : 1);
    }
  }

  private readonly dropStale = (gen: number, id: number): void => {
    if (gen === this.curGen) return;
    this.seen.delete(id);
    this.refused.delete(id);
    this.refusedTries.delete(id);
    this.frame.drawn.forget(id); this.frame.openGate.forget(id); this.frame.pool.forget(id); this.frame.rects.forget(id);
    if (this.told.delete(id)) {
      this.version++;
      this.unloads++;
      try { this.target?.unloadCell(id); } catch (err) { this.onError('unloadCell', err); }
    }
  };

  private readonly forgetStamp = (_gen: number, id: number): void => {
    this.frame.drawn.forget(id); this.frame.openGate.forget(id); this.frame.pool.forget(id); this.frame.rects.forget(id);
  };

  // ---- the frame -----------------------------------------------------------------------------------------------------------------

  private build(sources: CellFrameSources, camera: THREE.Camera, frameNo: number): void {
    const f = this.frame;
    f.frameNo = frameNo;
    f.drawn.reset();
    f.rects.reset();
    f.openGate.reset();
    f.pool.reset();

    if (sources.dungeon.active()) {
      f.mode = CELL_MODE_DUNGEON;
      f.landscape = false;
      const drawn = sources.dungeon.drawnCells(camera);
      this.curDrawn = drawn;
      // DungeonCellFlood.apply shows the streamed groups whose cell is in the set; when none of them is (the black-frame guard) it stands down
      // and every group draws as the page's PVS left it.
      this.curAnyInDrawn = false;
      if (drawn && drawn.size > 0) sources.dungeon.cells().forEach(this.probeDungeonDrawn);
      sources.dungeon.cells().forEach(this.collectDungeon);
      this.curPool = sources.dungeon.pool?.() ?? null;
      sources.dungeon.cells().forEach(this.collectDungeonPool);
      return;
    }

    const iv = sources.indoorView();
    f.mode = iv ? CELL_MODE_INDOOR_VIEW : CELL_MODE_OUTDOORS;
    f.landscape = sources.landscape(camera);
    sources.surface().forEach(this.collectSurfaceBlock);
    if (iv) {
      this.curPrefix = ((iv.blockKey & 0xffff) << 16) >>> 0;
      iv.cells.forEach(this.addIndoorPool);
      sources.indoorClip(camera)?.forEach(this.addViewRect);
    }
  }

  private readonly probeDungeonDrawn = (_g: { visible: boolean }, id: number): void => {
    if (this.curDrawn!.has(id & 0xffff)) this.curAnyInDrawn = true;
  };
  private readonly collectDungeon = (g: { visible: boolean }, id: number): void => {
    const drawn = this.curDrawn;
    const byRule = drawn !== null && drawn.size > 0 && this.curAnyInDrawn;
    if (byRule ? drawn!.has(id & 0xffff) : g.visible) this.frame.drawn.add(id >>> 0);
  };
  private readonly collectDungeonPool = (_g: { visible: boolean }, id: number): void => {
    const pool = this.curPool;
    if (!pool || pool.has(id & 0xffff)) this.frame.pool.add(id >>> 0);
  };

  private readonly collectSurfaceBlock = (block: SurfaceBlockLike, blockKey: number): void => {
    this.curPrefix = ((blockKey & 0xffff) << 16) >>> 0;
    this.curBlockStab = block.stabSet;
    block.meshes.forEach(this.collectSurfaceCell);
  };
  private readonly collectSurfaceCell = (m: { visible: boolean }, idx: number): void => {
    if (!m.visible) return;
    const id = (this.curPrefix | idx) >>> 0;
    this.frame.drawn.add(id);
    if (this.curBlockStab!.has(idx)) this.frame.openGate.add(id);
  };
  private readonly addIndoorPool = (idx: number): void => { this.frame.pool.add((this.curPrefix | idx) >>> 0); };
  private readonly addViewRect = (r: CellViewRect, idx: number): void => {
    this.frame.rects.set((this.curPrefix | idx) >>> 0, r.x0, r.y0, r.x1, r.y1);
  };
}
