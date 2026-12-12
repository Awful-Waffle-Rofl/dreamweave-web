import type * as THREE from 'three';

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
 * One frame of cell visibility. Reused: the same object, sets and rects every frame (valid until the next `update`).
 *
 * - `drawnCells`: the cells whose three groups are visible this frame (surface cells with `mesh.visible`; dungeon groups the cell flood
 *   draws). The census contract: acgl2 draws exactly these.
 * - `viewRects`: the cells clipped to a portal-flood rectangle (indoor view only: the cells the flood from the camera's cell reaches). A
 *   drawn cell with no rect draws unclipped, depth-tested with the landscape, as three does.
 * - `openGateCells`: drawn surface cells that belong to their block's building-portal stab set (visible through an open doorway gate).
 * - `landscape`: whether the landscape draws this frame (false in a dungeon and in a sealed or portal-less indoor view).
 * - `pool`: the cells whose DAT lights count this frame (retail's visible_cell_table: the viewer's cell and its PVS).
 */
export interface CellFrame {
  mode: CellMode;
  frameNo: number;
  landscape: boolean;
  readonly drawnCells: Set<number>;
  readonly viewRects: Map<number, CellViewRect>;
  readonly openGateCells: Set<number>;
  readonly pool: Set<number>;
}

/** The slice of `landblockObjects.surfaceCellRegistry` the feed reads (SurfaceCellBlock). */
export interface SurfaceBlockLike {
  readonly meshes: ReadonlyMap<number, { visible: boolean }>;
  readonly stabSet: ReadonlySet<number>;
}

/** The slice of `sceneManager.indoorView` the feed reads (IndoorViewContext). `cellClip` is the flood's rectangles, keyed by the low 16 bits. */
export interface IndoorViewLike {
  readonly blockKey: number;
  readonly cells: ReadonlySet<number>;
  readonly cellClip?: ReadonlyMap<number, CellViewRect>;
}

/** The slice of DungeonRenderer + DungeonCellFlood the feed reads. */
export interface DungeonFeedSource {
  /** True while the player is in a dungeon with its cells streamed. */
  active(): boolean;
  /** DungeonRenderer.cellGroups: the streamed cell groups by FULL cell id. */
  cells(): ReadonlyMap<number, { visible: boolean }>;
  /** DungeonCellFlood.drawnCells(camera): the env cells (low 16 bits) the rule draws, null when the rule has no answer (every streamed group then draws). */
  drawnCells(camera: THREE.Camera): ReadonlySet<number> | null;
  /** The cells (low 16 bits) whose DAT lights count (the player cell's PVS); absent: the drawn cells. */
  pool?(): ReadonlySet<number> | null;
}

export interface CellFrameSources {
  /** blockKey ((bx << 8) | by) -> that block's surface cells. */
  surface(): ReadonlyMap<number, SurfaceBlockLike>;
  indoorView(): IndoorViewLike | null;
  dungeon: DungeonFeedSource;
  /** Whether the landscape draws this frame while the camera is outdoors or in an indoor view (a dungeon never has it). */
  landscape(camera: THREE.Camera): boolean;
}

/** Frames between retries of a cell acgl2 refused (a refused cell is otherwise left alone; its data may simply not be loaded yet). */
export const CELL_REFUSED_RETRY_FRAMES = 30;

export interface CellFeedCounts { loaded: number; refused: number; loads: number; unloads: number }

/**
 * Keeps acgl2's cell model equal to the host's loaded cells and hands it the per-frame snapshot.
 *
 * LOADED cells = every surface cell mesh in the registry (built on demand and retired by the streamer) plus every streamed dungeon cell
 * group. They are diffed once per `update` against what acgl2 was told: a new cell is `loadCell`d, a vanished one `unloadCell`d, so a walk in and
 * out of buildings and through a dungeon portal pairs every load with one unload (nothing leaks). Like the world hub, acgl2 is built lazily:
 * `attach` replays every cell loaded so far, `detach` just stops (acgl2 is gone or disposing). A target that throws is reported through
 * `onError` and never reaches the caller.
 *
 * Allocation: after warm-up an `update` allocates nothing of its own (the frame, its sets and map, the rect objects and the bookkeeping are
 * reused; the traversals use `forEach` with member callbacks). Call it once per frame, after the camera is final and after the three-side rules
 * ran (`applySurfaceCellVisibility`, `updateIndoorView`'s flood, `DungeonCellFlood.apply`), and BEFORE the dungeon rule's `restore()`: it reads
 * the visibility they wrote and `drawnCells`.
 */
export class Acgl2CellFeedHub {
  private target: Acgl2CellFeed | null = null;
  /** Every host cell -> the sync generation that last saw it. */
  private readonly seen = new Map<number, number>();
  /** Cells the target took (loadCell true), and the ones it refused. */
  private readonly told = new Set<number>();
  private readonly refusedIds = new Set<number>();
  private gen = 0;
  private loads = 0;
  private unloads = 0;
  private sinceRetry = 0;

  private readonly frame: CellFrame = {
    mode: CELL_MODE_OUTDOORS, frameNo: 0, landscape: true,
    drawnCells: new Set<number>(), viewRects: new Map<number, CellViewRect>(), openGateCells: new Set<number>(), pool: new Set<number>(),
  };
  /** Rect objects handed out in `frame.viewRects`, reused across frames. */
  private readonly rectPool: CellViewRect[] = [];
  private rectsUsed = 0;
  // Per-update scratch read by the visitors (members, so the visitors exist once).
  private curPrefix = 0;
  private curBlockStab: ReadonlySet<number> | null = null;
  private curPool: ReadonlySet<number> | null = null;
  private curDrawn: ReadonlySet<number> | null = null;
  private curAnyInDrawn = false;
  private curIndoorBlock = 0;

  constructor(private readonly onError: (where: string, err: unknown) => void = () => {}) {}

  attach(target: Acgl2CellFeed): void {
    this.target = target;
    this.told.clear();
    this.refusedIds.clear();
    this.seen.forEach(this.replayVisit);
  }

  detach(): void { this.target = null; }

  get attached(): boolean { return this.target !== null; }

  get counts(): CellFeedCounts { return { loaded: this.told.size, refused: this.refusedIds.size, loads: this.loads, unloads: this.unloads }; }

  /** The last frame built (reused object): for the debug report and tests. */
  get lastFrame(): Readonly<CellFrame> { return this.frame; }

  /** One frame: diff the loaded cells, rebuild the snapshot from the sources, and hand it to the target. Nothing to do (and nothing read) while detached. */
  update(sources: CellFrameSources, camera: THREE.Camera, frameNo: number): void {
    const target = this.target;
    if (!target) return;
    try { this.sync(sources, target); } catch (err) { this.onError('sync', err); }
    try { this.build(sources, camera, frameNo); } catch (err) { this.onError('build', err); }
    try { target.setCellFrame(this.frame); } catch (err) { this.onError('setCellFrame', err); }
  }

  // ---- load / unload -------------------------------------------------------------------------------------------------------------

  private sync(sources: CellFrameSources, target: Acgl2CellFeed): void {
    const gen = ++this.gen;
    this.curGen = gen;
    sources.surface().forEach(this.visitBlock);
    if (sources.dungeon.active()) sources.dungeon.cells().forEach(this.visitDungeonCell);
    // Unload what vanished (deleting during forEach is defined for Map).
    this.unloadTarget = target;
    this.seen.forEach(this.dropStale);
    if (++this.sinceRetry >= CELL_REFUSED_RETRY_FRAMES) {
      this.sinceRetry = 0;
      this.refusedIds.forEach(this.retryRefused);
    }
  }

  private curGen = 0;
  private unloadTarget: Acgl2CellFeed | null = null;

  private readonly visitBlock = (block: SurfaceBlockLike, blockKey: number): void => {
    this.curPrefix = ((blockKey & 0xffff) << 16) >>> 0;
    block.meshes.forEach(this.visitSurfaceCell);
  };
  private readonly visitSurfaceCell = (_m: { visible: boolean }, idx: number): void => { this.note(((this.curPrefix | idx) >>> 0)); };
  private readonly visitDungeonCell = (_g: { visible: boolean }, id: number): void => { this.note(id >>> 0); };

  /** A host cell exists this generation: new to the target -> load it. */
  private note(id: number): void {
    this.seen.set(id, this.curGen);
    if (this.told.has(id) || this.refusedIds.has(id)) return;
    this.request(id);
  }

  private request(id: number): void {
    const t = this.target;
    if (!t) return;
    this.loads++;
    if (t.loadCell(id)) { this.told.add(id); this.refusedIds.delete(id); } else this.refusedIds.add(id);
  }

  private readonly retryRefused = (id: number): void => { this.request(id); };

  private readonly replayVisit = (_gen: number, id: number): void => { try { this.request(id); } catch (err) { this.onError('replay', err); } };

  private readonly dropStale = (gen: number, id: number): void => {
    if (gen === this.curGen) return;
    this.seen.delete(id);
    this.refusedIds.delete(id);
    if (this.told.delete(id)) {
      this.unloads++;
      this.unloadTarget?.unloadCell(id);
    }
  };

  // ---- the frame -----------------------------------------------------------------------------------------------------------------

  private build(sources: CellFrameSources, camera: THREE.Camera, frameNo: number): void {
    const f = this.frame;
    f.frameNo = frameNo;
    f.drawnCells.clear();
    f.viewRects.clear();
    f.openGateCells.clear();
    f.pool.clear();
    this.rectsUsed = 0;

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
      const pool = sources.dungeon.pool?.() ?? null;
      this.curPool = pool;
      sources.dungeon.cells().forEach(this.collectDungeonPool);
      this.curDrawn = null;
      this.curPool = null;
      return;
    }

    const iv = sources.indoorView();
    f.mode = iv ? CELL_MODE_INDOOR_VIEW : CELL_MODE_OUTDOORS;
    f.landscape = sources.landscape(camera);
    sources.surface().forEach(this.collectSurfaceBlock);
    if (iv) {
      this.curIndoorBlock = iv.blockKey & 0xffff;
      this.curPrefix = (this.curIndoorBlock << 16) >>> 0;
      iv.cells.forEach(this.addIndoorPool);
      iv.cellClip?.forEach(this.addViewRect);
    }
  }

  private readonly probeDungeonDrawn = (_g: { visible: boolean }, id: number): void => {
    if (this.curDrawn!.has(id & 0xffff)) this.curAnyInDrawn = true;
  };
  private readonly collectDungeon = (g: { visible: boolean }, id: number): void => {
    const drawn = this.curDrawn;
    const byRule = drawn !== null && drawn.size > 0 && this.curAnyInDrawn;
    if (byRule ? drawn!.has(id & 0xffff) : g.visible) this.frame.drawnCells.add(id >>> 0);
  };
  /** The pool: the source's cells (low 16 bits) when it has them, else the drawn cells. */
  private readonly collectDungeonPool = (_g: { visible: boolean }, id: number): void => {
    const pool = this.curPool;
    if (pool ? pool.has(id & 0xffff) : this.frame.drawnCells.has(id >>> 0)) this.frame.pool.add(id >>> 0);
  };

  private readonly collectSurfaceBlock = (block: SurfaceBlockLike, blockKey: number): void => {
    this.curPrefix = ((blockKey & 0xffff) << 16) >>> 0;
    this.curBlockStab = block.stabSet;
    block.meshes.forEach(this.collectSurfaceCell);
    this.curBlockStab = null;
  };
  private readonly collectSurfaceCell = (m: { visible: boolean }, idx: number): void => {
    if (!m.visible) return;
    const id = (this.curPrefix | idx) >>> 0;
    this.frame.drawnCells.add(id);
    if (this.curBlockStab!.has(idx)) this.frame.openGateCells.add(id);
  };
  private readonly addIndoorPool = (idx: number): void => { this.frame.pool.add((this.curPrefix | idx) >>> 0); };
  private readonly addViewRect = (r: CellViewRect, idx: number): void => {
    const id = ((this.curIndoorBlock << 16) | idx) >>> 0;
    let o = this.rectPool[this.rectsUsed];
    if (!o) { o = { x0: 0, y0: 0, x1: 0, y1: 0 }; this.rectPool.push(o); }
    this.rectsUsed++;
    o.x0 = r.x0; o.y0 = r.y0; o.x1 = r.x1; o.y1 = r.y1;
    this.frame.viewRects.set(id, o);
  };
}
