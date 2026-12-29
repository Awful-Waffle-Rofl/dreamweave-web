import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import { CellIdSet, CellRects, cellFloodViewInto, type CellCamera, type CellViewRect } from '@ac/world-geom/records/cellVisibility.js';
import { DoorwayCull, type DoorwayGate, type DoorwayJudge } from '@ac/world-geom/doorwayCull.js';
import type { CellPortalData } from '@ac/world-geom/portalFlood.js';
import type { PortalGraph, Vec3Like } from '@ac/world-geom';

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

/**
 * One frame of cell visibility. Reused: the same object and sets every frame (valid until the next `update`; copy what is kept).
 *
 * - `drawn`: the cells that draw this frame (surface cell record slots with `visible`; dungeon cells the flood rule draws, else the PVS slots). The census
 *   contract: acgl2 draws exactly these.
 * - `drawn` in an indoor view: acgl2 draws only the cells in `indoor.cells` (the viewer's cell and its PVS, in the viewer's block) after the depth clear; every other drawn cell is
 *   another building's and acgl2 draws it with the landscape, depth-tested (`BackdropClip.isViewerCell`), so its exterior shell hides it as it does in an outdoor frame.
 * - `rects`: the cells clipped to a portal-flood rectangle. Indoor view: the cells the flood from the camera's cell reaches (an uncovered drawn cell draws
 *   unclipped, depth-tested with the landscape, as three does). Outdoors: the building cells held to their doorways, each with the bounding rectangle of the
 *   rooms the outdoor doorway flood (doorwayFlood.ts) reaches for it; the exact per-room rectangles and the planes are in `doorway`.
 * - `doorway`: outdoors only (null in an indoor view and a dungeon, with the landscape off, or with the cull switched off or failed): the frame's doorway cull. acgl2 asks it,
 *   per part of a drawn cell it holds (`cellClipped`), whether the part can reach a pixel through the shown doorways, and skips the draw of one that cannot.
 *   Valid until the next `update`.
 * - `openGate`: drawn surface cells that belong to their block's building-portal stab set (visible through an open doorway gate).
 * - `landscape`: whether the landscape draws this frame (false in a dungeon and in a sealed or portal-less indoor view).
 * - `pool`: the cells whose DAT lights count this frame. Outdoors and in an indoor view (since #705): every streamed building cell, drawn or not, so the pool and the
 *   burnt colours do not change with where the camera looks or stands; the lights are ranked from the PLAYER's position, not the camera's (see `collectSurfaceCell`).
 *   Dungeon: every streamed cell unless the source says otherwise (retail's light table is not narrowed by the view flood: CEnvCell::add_dynamic_lights @ 0052d410
 *   walks the whole `visible_cell_table`), so a lamp in a cell the flood hides still lights what is drawn.
 */
export interface CellFrame {
  mode: CellMode;
  frameNo: number;
  landscape: boolean;
  readonly drawn: CellIdSet;
  readonly rects: CellRects;
  readonly openGate: CellIdSet;
  readonly pool: CellIdSet;
  /** The indoor view's record while `mode` is 1, else null: acgl2's landscape backdrop clip bounds its openings from it (`BackdropClip.ts`). Reused, never copied. */
  indoor?: IndoorViewLike | null;
  /** Optional so a hand-built frame (a test's) needs none: absent = no doorway cull. */
  doorway?: DoorwayJudge | null;
}

/** The slice of `landblockObjects.surfaceCellRecord.blocks` the feed reads (SurfaceBlockRecord). */
export interface SurfaceBlockLike {
  readonly meshes: ReadonlyMap<number, { visible: boolean }>;
  readonly stabSet: ReadonlySet<number>;
  /** The block's doorway gates (punch shown while open, its triangles, whether it is complete, its stab cells): the outdoor doorway cull reads them. */
  readonly gates?: readonly DoorwayGate[];
}

/** What the outdoor doorway cull needs from the host (CellFrameSources.doorway). */
export interface DoorwayCullSource {
  /** The master switch (`?doorwaycull=`): false stands the cull down for the frame. */
  enabled(): boolean;
  /** The planes stage (`?doorwayplanes=`). */
  planes(): boolean;
  /** A cell's portal data (EnvCellRenderer.getCellCollisionData); null while it is not loaded (its block then falls back to the union of the doorways). */
  readonly cellData: (cellId: number) => CellPortalData | null;
  /** The surface-cell generation (the flood's graph cache records it). */
  generation(): number;
}

/** The slice of the indoor-view record the feed reads. The flood's rectangles are NOT on it: they come from `CellFrameSources.indoorClip`. */
export interface IndoorViewLike {
  readonly blockKey: number;
  readonly cells: ReadonlySet<number>;
  /** The backdrop clip's inputs (an `IndoorViewRecord` has them all): the camera's cell index, the portals of the viewer's cells, their outside portals and the cell-at lookup. A source without them leaves the landscape whole. */
  readonly viewerCell?: number;
  /** The player's own cell (full id, 0 none): drawn with the viewer's cells even when the camera cell's PVS (`cells`) does not hold it. */
  readonly playerCell?: number;
  readonly portalGraph?: PortalGraph | null;
  readonly outsidePortals?: readonly (readonly Vec3Like[])[] | null;
  readonly cellAt?: (acX: number, acY: number, acZ: number) => number;
}

/** The slice of the dungeon view record + DungeonCellFlood the feed reads. */
export interface DungeonFeedSource {
  /** True while the player is in a dungeon with its cells streamed. */
  active(): boolean;
  /** DungeonViewRecord.cells: the streamed cell slots by FULL cell id (`visible` = the player's-PVS answer, the fallback). */
  cells(): ReadonlyMap<number, { visible: boolean }>;
  /** DungeonCellFlood.drawnCells(camera): the env cells (low 16 bits) the rule draws, null when the rule has no answer (every streamed group then draws). */
  drawnCells(camera: CellCamera): ReadonlySet<number> | null;
  /** The cells (low 16 bits) whose DAT lights count; absent: every streamed cell (retail does not narrow its light table by the view flood). */
  pool?(): ReadonlySet<number> | null;
}

export interface CellFrameSources {
  /** blockKey ((bx << 8) | by) -> that block's surface cells. */
  surface(): ReadonlyMap<number, SurfaceBlockLike>;
  indoorView(): IndoorViewLike | null;
  /**
   * The CURRENT frame's portal-flood rectangles of the indoor view, keyed by cell index (low 16 bits), or null (no view, no portal data). three computes
   * them inside three's old indoor-view draw (deleted), after the feed would run, so the host's source runs the flood now, on the camera arrays and the indoor-view record:
   * `floodIndoorClips(record, camera, ownMap)` (records/cellVisibility.ts, retail's PView::ConstructView as rectangles).
   */
  indoorClip(camera: CellCamera): ReadonlyMap<number, CellViewRect> | null;
  dungeon: DungeonFeedSource;
  /** Whether the landscape draws this frame while the camera is outdoors or in an indoor view (a dungeon never has it). */
  landscape(camera: CellCamera): boolean;
  /** The outdoor doorway cull (optional: absent, outdoor cells draw as the gate rule leaves them). */
  doorway?: DoorwayCullSource;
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
 * `DungeonCellFlood.settle`): it reads the visibility they wrote and `drawnCells`. When building the frame throws,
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
  /** The refused cells whose last refusal was a file on its way: a covered host still owes those (`syncPaced`). */
  private readonly refusedMiss = new Set<number>();
  private resetBackoff = false;
  /** On while the world is covered (coverLoad.ts): `update` asks for no new cell, `syncPaced` does, a few per frame. */
  deferLoads = false;
  private offArrival: (() => void) | null = null;
  private gen = 0;
  private tick = 0;
  private loads = 0;
  private loadCalls = 0;
  private unloads = 0;

  private readonly frame: CellFrame = {
    mode: CELL_MODE_OUTDOORS, frameNo: 0, landscape: true,
    drawn: new CellIdSet(), rects: new CellRects(), openGate: new CellIdSet(), pool: new CellIdSet(), indoor: null, doorway: null,
  };
  private readonly doorwayCull = new DoorwayCull();
  private readonly doorView = { e: new Float64Array(16), eye: { x: 0, y: 0, z: 0 } };
  private readonly roomRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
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
    this.refusedMiss.clear();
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
  update(sources: CellFrameSources, camera: CellCamera, frameNo: number): void {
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

  /**
   * A paced frame's cell work: unload the cells that went away, then load new ones, those in a block `near` answers true for first, while
   * `more()` says there is time (it answers for every paced load, the first included). `flushNear`: the world shows this frame, so the near
   * cells are loaded whatever that costs. `drawn`: `update` also runs this frame and owns the retry clock, so refused cells are not ticked here.
   * `left`: cells not yet asked for; `near`: near cells acgl2 does not hold that are still to load or waiting for a file; `flushed`: loads
   * `flushNear` made.
   */
  syncPaced(sources: CellFrameSources, near: (cellId: number) => boolean, more: () => boolean, flushNear = false, drawn = false): { left: number; near: number; flushed: number } {
    const out = { left: 0, near: 0, flushed: 0 };
    if (!this.target) return out;
    const was = this.deferLoads;
    this.deferLoads = true;
    if (!drawn) this.tick++;
    try { this.sync(sources, !drawn); } catch (err) { this.onError('sync', err); } finally { this.deferLoads = was; }
    for (let pass = 0; pass < 2; pass++) {
      for (const id of this.seen.keys()) {
        if (this.told.has(id)) continue;
        if (this.refused.has(id)) { if (pass === 0 && this.refusedMiss.has(id) && near(id)) out.near++; continue; }
        const isNear = near(id);
        if (isNear !== (pass === 0)) continue;
        const flush = flushNear && isNear;
        if (!flush && !more()) { out.left++; if (isNear) out.near++; continue; }
        if (flush) out.flushed++;
        this.request(id);
        if (isNear && this.refusedMiss.has(id)) out.near++;
      }
    }
    return out;
  }

  private sync(sources: CellFrameSources, retries = true): void {
    this.curGen = ++this.gen;
    sources.surface().forEach(this.visitBlock);
    if (sources.dungeon.active()) sources.dungeon.cells().forEach(this.visitDungeonCell);
    this.seen.forEach(this.dropStale);              // deleting during Map.forEach is defined
    if (this.resetBackoff) { this.resetBackoff = false; this.refusedTries.forEach(this.restartBackoff); }
    // Oldest attempt first (a retry that fails re-enters `refused` at the end), at most CELL_RETRIES_PER_FRAME per frame. `forEach` with a bound callback: a `for...of` over the
    // Map would allocate its iterator and entry arrays every frame a cell is refused.
    this.retryBudget = retries ? CELL_RETRIES_PER_FRAME : 0;
    this.refused.forEach(this.retryRefused);
  }

  private retryBudget = 0;
  private readonly retryRefused = (at: number, id: number): void => {
    if (this.retryBudget <= 0 || this.tick - at < cellRetryDelay(this.refusedTries.get(id) ?? 1)) return;
    this.retryBudget--;
    this.request(id);
  };

  private readonly restartBackoff = (_n: number, id: number): void => {
    this.refusedTries.set(id, 1);
    // A paced host holds the tunnel on this cell (at most 0.3 s, less than the retry delay): the file it missed may be here, so ask now.
    if (this.deferLoads && this.refusedMiss.has(id)) this.refused.set(id, this.tick - CELL_REFUSED_RETRY_FRAMES);
  };

  private readonly visitBlock = (block: SurfaceBlockLike, blockKey: number): void => {
    this.curPrefix = ((blockKey & 0xffff) << 16) >>> 0;
    block.meshes.forEach(this.visitSurfaceCell);
  };
  private readonly visitSurfaceCell = (_m: { visible: boolean }, idx: number): void => { this.note((this.curPrefix | idx) >>> 0); };
  private readonly visitDungeonCell = (_g: { visible: boolean }, id: number): void => { this.note(id >>> 0); };

  /** A host cell exists this generation: new to the target -> load it. */
  private note(id: number): void {
    this.seen.set(id, this.curGen);
    if (this.deferLoads || this.told.has(id) || this.refused.has(id)) return;
    this.request(id);
  }

  /** Ask the target to load `id`; a refusal or a throw both leave it in `refused` (retried on its own clock). */
  private request(id: number): void {
    const t = this.target;
    if (!t) return;
    this.loadCalls++;
    let ok = false, threw = false;
    try { ok = t.loadCell(id); } catch (err) { threw = true; this.onError('loadCell', err); }
    if (ok) { this.loads++; this.told.add(id); this.version++; this.refused.delete(id); this.refusedTries.delete(id); this.refusedMiss.delete(id); } else {
      // Only a refusal for a file on its way backs off; one for capacity or data keeps the 30-frame retry (nothing signals when room appears, unlike an arrival).
      let miss = false; // a throw left the flag from an earlier call: not a streaming miss
      if (!threw) { try { miss = t.lastRefusalWasMiss?.() ?? true; } catch { miss = false; } }
      this.refused.delete(id); // re-inserted at the end: iteration order is last-attempt order
      this.refused.set(id, this.tick); this.refusedTries.set(id, miss ? (this.refusedTries.get(id) ?? 0) + 1 : 1);
      if (miss) this.refusedMiss.add(id); else this.refusedMiss.delete(id);
    }
  }

  private readonly dropStale = (gen: number, id: number): void => {
    if (gen === this.curGen) return;
    this.seen.delete(id);
    this.refused.delete(id);
    this.refusedTries.delete(id);
    this.refusedMiss.delete(id);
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

  private build(sources: CellFrameSources, camera: CellCamera, frameNo: number): void {
    const f = this.frame;
    f.frameNo = frameNo;
    f.drawn.reset();
    f.rects.reset();
    f.openGate.reset();
    f.pool.reset();
    f.doorway = null;

    if (sources.dungeon.active()) {
      f.mode = CELL_MODE_DUNGEON;
      f.landscape = false;
      f.indoor = null;
      const drawn = sources.dungeon.drawnCells(camera);
      this.curDrawn = drawn;
      // The rule draws the streamed cells whose index is in the set; when none of them is (the black-frame guard) it stands down
      // and every cell draws as the player's PVS slots left it.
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
    f.indoor = iv; // the backdrop clip's record (null outdoors)
    sources.surface().forEach(this.collectSurfaceBlock);
    if (iv) {
      this.curPrefix = ((iv.blockKey & 0xffff) << 16) >>> 0;
      iv.cells.forEach(this.addIndoorPool);
      sources.indoorClip(camera)?.forEach(this.addViewRect);
    } else if (sources.doorway && f.landscape) this.buildDoorway(sources, sources.doorway, camera);
  }

  /**
   * The outdoor doorway cull for this frame (world-geom doorwayCull.ts): run it on the gate records and the camera arrays, hand it to acgl2 as `doorway`, and publish
   * the rooms' rectangles of the cells it holds as `rects`. A throw is reported and costs only the cull: the frame draws every cell the gate rule left, as without it.
   */
  private buildDoorway(sources: CellFrameSources, src: DoorwayCullSource, camera: CellCamera): void {
    const f = this.frame;
    try {
      if (!src.enabled()) return;
      const cull = this.doorwayCull;
      cull.planes = src.planes();
      cellFloodViewInto(camera, this.doorView);
      if (!cull.update(sources.surface(), this.doorView, src.cellData, src.generation())) return;
      f.doorway = cull;
      const ids = f.drawn.ids, rr = this.roomRect;
      for (let k = 0, n = f.drawn.count; k < n; k++) {
        const id = ids[k], block = id >>> 16, cell = id & 0xffff;
        if (cull.cellClipped(block, cell) && cull.roomBounds(block, cell, rr)) f.rects.set(id, rr.x0, rr.y0, rr.x1, rr.y1);
      }
    } catch (err) {
      f.doorway = null;
      this.onError('doorway', err);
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
    const id = (this.curPrefix | idx) >>> 0;
    // Every streamed building cell is in the light pool, drawn or not, whoever looks: retail walks `visible_cell_table` (the stab cells of every streamed landblock,
    // CEnvCell::flush_cells @ 0052def0 -> CObjCell::add_static_to_global_lights @ 0052b350) and ranks the lights by the PLAYER's position (Render::insert_light @ 0054d1b0),
    // so the pool and the burnt colours do not change with where the camera looks or stands. An env cell seen from outdoors is drawn through the building's portal
    // (PView::DrawPortal @ 005a5ab0 -> DrawCells @ 005a4840) and burns the same static list (RenderDeviceD3D::DrawEnvCell @ 0059f170 has no sun-only gate). Pooling only the indoor
    // viewer's cells baked the interior with NO static light from outside and with them from inside, so the room and the doorway relit as the camera crossed the threshold;
    // pooling only the cells that draw instead made the pooled COUNT, which keys every rebake, step as buildings entered and left view.
    this.frame.pool.add(id);
    if (!m.visible) return;
    this.frame.drawn.add(id);
    if (this.curBlockStab!.has(idx)) this.frame.openGate.add(id);
  };
  private readonly addIndoorPool = (idx: number): void => { this.frame.pool.add((this.curPrefix | idx) >>> 0); };
  private readonly addViewRect = (r: CellViewRect, idx: number): void => {
    this.frame.rects.set((this.curPrefix | idx) >>> 0, r.x0, r.y0, r.x1, r.y1);
  };
}
