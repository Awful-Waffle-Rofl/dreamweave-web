import { COLLISION_CELL, collisionGroupKey, type CollisionPartRecord } from '@ac/world-geom/records/collisionParts.js';
import { DungeonViewRecord } from '@ac/world-geom/records/cellVisibility.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { LandblockInfo } from '@ac/dat-parser/file-types/LandblockInfo.js';
import { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import type { EnvCellRenderer } from './EnvCellRenderer.js';
import { landblockX, landblockY } from '@ac/shared';
import type { AnchorGroup, StaticAnchorRecords } from './StaticAnchorRecords.js';
import { datMissEpoch, noDatMissSince, onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

/** Cell origin in AC coords (before Y/Z swap), cached for proximity checks. */
interface CellInfo {
  cellId: number;
  x: number;  // AC x
  y: number;  // AC y (north)
  z: number;  // AC z (up)
}

/**
 * DungeonRenderer — streams a dungeon's EnvCells around the player and keeps the
 * dungeon view record (`record`) acgl2's cell feed reads. It builds no mesh (C3-cl):
 * acgl2 draws the cells from the dats, so what a streamed cell holds here is its slot
 * in the record and the group of script anchors of its statics (EnvCellRenderer.createCellAnchors).
 *
 * Proximity-based streaming: only cells near the player are loaded.
 * As the player moves, nearby cells are loaded and distant ones unloaded.
 */
export class DungeonRenderer {
  private cellDb: DatDatabase;
  private envCellRenderer: EnvCellRenderer;
  /** All cell origins for the active dungeon (for proximity lookup). */
  private cellInfos: CellInfo[] = [];
  /**
   * PERF.dungeon-stream-lookup — the same entries by cell id (the first one
   * scanned per id, as cellInfos.find returned). The unload pass looked each
   * loaded cell up with a linear find every frame: ~200 loaded × ~570 indexed
   * cells in the Holtburg academy, 1-2 % of a 6x-throttled frame.
   */
  private cellInfoById = new Map<number, CellInfo>();
  /** Which cells are currently streamed, with each one's group of static script anchors (empty for a cell with none). */
  private loadedCellMeshes = new Map<number, AnchorGroup>();
  /**
   * The streamed cells as records (C2-dg): one slot per streamed cell, its `visible` the player's-PVS answer (applyPortalVisibility). The cell feed and the objects' cell test
   * read it. WRITER: this class only (slots follow `loadedCellMeshes` exactly).
   */
  readonly record = new DungeonViewRecord();
  /** A dungeon stream is active (`initStream` found cells; `clear` ends it). */
  private streaming = false;
  /** Landblock world offset for proximity checks (AC coords). */
  private streamOffsetX = 0;
  private streamOffsetY = 0;
  /** The landblock prefix (0xXXYY0000) of the active stream: `includeCell` takes a cell of this landblock only. */
  private streamPrefix = 0;
  /** The env cell the player stands in (set by `updateStream`, 0 = none): loaded whatever its distance and never unloaded for distance while the player is in it. */
  private pinnedCellId = 0;
  /**
   * RELEASE.dat-streaming — cells of the active dungeon whose EnvCell missed
   * at the pre-scan (re-scanned by updateStream until they arrive), and
   * streamed cell meshes built across a miss (rebuilt once files land).
   * Retail's DBObj::Get blocks until the file is local; without these a
   * missed cell stayed undrawn, or untextured, for the whole stay.
   */
  private unscannedCellIds: number[] = [];
  private incompleteCells = new Set<number>();
  private stopMissListener: (() => void) | null = null;

  /** Radius (AC units) within which cells are loaded. */
  static readonly LOAD_RADIUS = 80;
  /** Radius beyond which cells are unloaded. */
  static readonly UNLOAD_RADIUS = 120;

  /**
   * VISUAL.dat-static-default-scripts — streamed cells' statics start their
   * Setup DefaultScript when the cell joins the stream and stop when it is
   * disposed (main.ts StaticScriptDriver).
   */
  staticScripts: { attach(root: AnchorGroup): void; detach(root: AnchorGroup): void } | null = null;
  /** C3-sc / C3-cl: the records the streamed statics' emitters ride (world/StaticAnchorRecords). Each anchor is made as its cell streams in and released when it leaves. Absent (tests): no anchors are made. */
  anchorRecords: Pick<StaticAnchorRecords, 'make' | 'release'> | null = null;

  constructor(cellDb: DatDatabase, envCellRenderer: EnvCellRenderer) {
    this.cellDb = cellDb;
    this.envCellRenderer = envCellRenderer;
  }

  /**
   * Load a LandblockInfo from cell.dat (0xXXYYFFFE).
   */
  loadLandblockInfo(landblockId: number): LandblockInfo | null {
    // LandblockInfo ID = landblock high bytes + 0xFFFE
    const infoId = (landblockId & 0xFFFF0000) | 0xFFFE;
    const data = this.cellDb.getFileData(infoId);
    if (!data) return null;
    return new LandblockInfo(new DatReader(data));
  }

  /**
   * Find all interior cell IDs for a landblock.
   * Interior cells range from 0xXXYY0100 to 0xXXYYFEFF.
   */
  findInteriorCells(landblockId: number): number[] {
    const prefix = landblockId & 0xFFFF0000;
    const cells: number[] = [];

    // Use LandblockInfo.numCells to know how many to expect. Without it
    // (a streamed miss), scan the whole interior range rather than guess:
    // hasFile is a directory / manifest lookup, and a guessed 200 cut big
    // dungeons short.
    const info = this.loadLandblockInfo(landblockId);
    const maxCells = info ? info.numCells : 0xFFFE - 0x0100;

    // Interior cell IDs start at 0x0100, matching ACViewer's R_Landblock.BuildEnvCells()
    for (let i = 0; i < maxCells; i++) {
      const cellId = (prefix | (0x0100 + i)) >>> 0;
      if (this.cellDb.hasFile(cellId)) {
        cells.push(cellId);
      }
    }

    return cells;
  }

  /** The camera ray's collision parts (a dungeon's cells' own geometry), or null. */
  private collisionRec: CollisionPartRecord | null = null;

  /**
   * Hand the dungeon's collision world its render geometry: the parts of every cell loaded now, then of each cell as it streams in, dropped as it streams out
   * (a dungeon holds only its cells' own geometry, never their statics). Replaces what the record held; null stops feeding.
   */
  attachCollisionParts(rec: CollisionPartRecord | null): void {
    this.collisionRec = rec;
    if (!rec) return;
    rec.clear();
    for (const cellId of this.loadedCellMeshes.keys()) this.fileCollision(cellId);
  }

  private fileCollision(cellId: number): void {
    const rec = this.collisionRec;
    if (!rec) return;
    const block = (cellId >>> 16) & 0xffff;
    const parts = this.envCellRenderer.createCellCollisionParts(cellId, false);
    rec.setGroup(block, collisionGroupKey(COLLISION_CELL, block, cellId & 0xffff), parts?.geometry ? [parts.geometry] : []);
  }

  /**
   * Initialize streaming for a dungeon. Pre-scans all cell origins
   * and returns whether a stream is now active (the dungeon has cells); updateStream() then fills it.
   */
  initStream(landblockId: number): boolean {
    const cellIds = this.findInteriorCells(landblockId);
    if (cellIds.length === 0) return false;

    this.streamOffsetX = landblockX(landblockId) * 192;
    this.streamOffsetY = landblockY(landblockId) * 192;
    this.streamPrefix = (landblockId & 0xFFFF0000) >>> 0;
    this.pinnedCellId = 0;

    // Pre-scan all cell origins (fast — just parses position, doesn't build geometry)
    this.cellInfos = [];
    this.cellInfoById.clear();
    this.unscannedCellIds = [];
    this.incompleteCells.clear();
    this.scanCells(cellIds);

    this.streaming = true;
    // ASSESS: release the cells left over from a previous dungeon (their anchors' scripts stop and their records go back).
    for (const mesh of this.loadedCellMeshes.values()) {
      this.disposeCellMesh(mesh);
    }
    this.loadedCellMeshes.clear();
    this.record.cells.clear();

    console.log(`[AC] Dungeon stream init: ${this.cellInfos.length} cells indexed for landblock 0x${(landblockId >>> 16).toString(16)}`);
    return true;
  }

  /**
   * Update streamed dungeon cells based on player position.
   * Loads nearby cells, unloads distant ones. Call each frame or on movement.
   * @param playerLocalX Player X in AC landblock-local coords
   * @param playerLocalY Player Y in AC landblock-local coords (north)
   * @param playerCellId The env cell the player stands in (full id), 0 = unknown. The stream always holds it: `includeCell` indexes it and it is PINNED, loaded whatever the distance
   *   from its origin to the player (a large hall's origin can be far from where the player stands) and kept by the unload rule while the player is in it. It unloads by the usual distance
   *   rule once the player's cell is another.
   */
  updateStream(playerLocalX: number, playerLocalY: number, playerCellId = 0): void {
    if (!this.streaming) return;
    this.pinnedCellId = playerCellId >>> 0;
    if (playerCellId !== 0) this.includeCell(playerCellId);
    if (this.unscannedCellIds.length > 0) {
      const pending = this.unscannedCellIds;
      this.unscannedCellIds = [];
      this.scanCells(pending);
    }

    const loadR2 = DungeonRenderer.LOAD_RADIUS * DungeonRenderer.LOAD_RADIUS;
    const unloadR2 = DungeonRenderer.UNLOAD_RADIUS * DungeonRenderer.UNLOAD_RADIUS;

    // Load nearby cells
    for (const info of this.cellInfos) {
      if (this.loadedCellMeshes.has(info.cellId)) continue;
      const dx = info.x - playerLocalX;
      const dy = info.y - playerLocalY;
      const dist2 = dx * dx + dy * dy;
      if (dist2 <= loadR2 || info.cellId === this.pinnedCellId) {
        const epoch = datMissEpoch();
        const mesh = this.envCellRenderer.createCellAnchors(info.cellId, this.anchorRecords ? (spec) => this.anchorRecords!.make(spec) : null);
        if (mesh) {
          this.loadedCellMeshes.set(info.cellId, mesh);
          this.record.cells.set(info.cellId, { visible: true });
          this.fileCollision(info.cellId);
          this.staticScripts?.attach(mesh);
          if (!noDatMissSince(epoch)) this.markIncomplete(info.cellId);
        }
      }
    }

    // Unload distant cells
    for (const [cellId, mesh] of this.loadedCellMeshes) {
      const info = this.cellInfoById.get(cellId);
      if (!info) continue;
      const dx = info.x - playerLocalX;
      const dy = info.y - playerLocalY;
      const dist2 = dx * dx + dy * dy;
      if (dist2 > unloadR2 && cellId !== this.pinnedCellId) {
        this.disposeCellMesh(mesh);
        this.loadedCellMeshes.delete(cellId);
        this.record.cells.delete(cellId);
        this.collisionRec?.deleteGroup((cellId >>> 16) & 0xffff, collisionGroupKey(COLLISION_CELL, (cellId >>> 16) & 0xffff, cellId & 0xffff));
      }
    }

  }

  /**
   * A streamed cell leaves: its anchors' scripts stop and their records go back. (The cell holds no geometry or material: acgl2 owns what is drawn.)
   */
  private disposeCellMesh(root: AnchorGroup): void {
    this.staticScripts?.detach(root);
    if (this.anchorRecords) for (const anchor of root.anchors) this.anchorRecords.release(anchor);
  }

  /**
   * The dungeon is left (the player went outdoors or teleported): every streamed cell's anchors stop their scripts. Their records go back at the next `initStream` or `clear`, as
   * the cells themselves stay indexed until then.
   */
  detachScripts(): void {
    for (const group of this.loadedCellMeshes.values()) this.staticScripts?.detach(group);
  }

  /**
   * The player's own cell is always part of the stream. `findInteriorCells` takes the ids 0x0100 .. 0x0100 + LandblockInfo.numCells, a run the dat does not always keep: a
   * landblock whose cells reach past its stated count (the Drift rooms of landblock 0x0007 have ids up to 0x02c5 against a count of 205) left the cell the SERVER put the
   * player in out of the stream, so acgl2 never held it and every object filed there, the player included, was absent (objectFeed FeedWhy.CellNotHeld). Retail reads a cell
   * by id when the viewer is in it (CObjCell::GetVisible), whatever the landblock's count says. A cell of another landblock, one that is no interior cell, one the dat does
   * not hold, and one already known are left alone; one whose EnvCell is not resident yet waits in `unscannedCellIds` like any other.
   */
  includeCell(cellId: number): void {
    if (!this.streaming) return;
    const id = cellId >>> 0;
    if (((id & 0xFFFF0000) >>> 0) !== this.streamPrefix || (id & 0xffff) < 0x100 || (id & 0xffff) >= 0xfffe) return;
    if (this.cellInfoById.has(id) || this.unscannedCellIds.includes(id)) return;
    if (!this.cellDb.hasFile(id)) return;
    this.scanCells([id]);
  }

  /** Parse each cell's origin; a cell whose EnvCell is not resident yet waits for the next update. */
  private scanCells(cellIds: number[]): void {
    for (const cellId of cellIds) {
      const envCell = this.envCellRenderer.loadEnvCell(cellId);
      if (envCell) {
        const info: CellInfo = {
          cellId,
          x: envCell.position.origin.x,
          y: envCell.position.origin.y,
          z: envCell.position.origin.z,
        };
        this.cellInfos.push(info);
        if (!this.cellInfoById.has(cellId)) this.cellInfoById.set(cellId, info);
      } else if (this.cellDb.hasFile(cellId)) {
        this.unscannedCellIds.push(cellId);
      }
    }
  }

  /** A streamed cell mesh missed files: drop it once they land so updateStream builds it whole. */
  private markIncomplete(cellId: number): void {
    this.incompleteCells.add(cellId);
    this.stopMissListener ??= onDatMissResolved(() => {
      for (const id of this.incompleteCells) {
        const mesh = this.loadedCellMeshes.get(id);
        if (!mesh) continue;
        this.disposeCellMesh(mesh);
        this.loadedCellMeshes.delete(id);
        this.record.cells.delete(id);
      }
      this.incompleteCells.clear();
      this.stopMissListener?.();
      this.stopMissListener = null;
    });
  }

  /** Number of currently loaded cells in the stream. */
  get streamCellCount(): number {
    return this.loadedCellMeshes.size;
  }

  /**
   * GAP.2 (culling half) — retail portal-graph visibility: each EnvCell
   * carries a precomputed VisibleCells list (the PVS the original engine
   * both rendered and searched — ACE EnvCell.cs VisibleCells /
   * find_visible_child_cell). With the player's live cell known (BUG.10),
   * only that cell + its VisibleCells render; everything else in the
   * stream radius is hidden.
   *
   * Conservative fallbacks keep the world visible rather than wrongly
   * hidden: an unknown current cell (0 — mid-portal or out-of-bounds) or
   * an unloadable EnvCell shows every streamed cell.
   */
  applyPortalVisibility(currentCellId: number): void {
    if (!this.streaming) return;
    let pvs: Set<number> | null = null;
    if (currentCellId) {
      const env = this.envCellRenderer.loadEnvCell(currentCellId);
      if (env) pvs = new Set(env.visibleCells);
    }
    const curIdx = currentCellId & 0xffff;
    for (const [cellId, slot] of this.record.cells) {
      const idx = cellId & 0xffff;
      slot.visible = pvs === null || idx === curIdx || pvs.has(idx);
      // C3-an: the cell's script-anchor group follows its slot, so the static script driver's emitter visibility (`effectivelyVisible`) hides the torch flames of a cell the PVS
      // left out, as `LandblockObjectStreamer.syncCellAnchorVisibility` does for a surface cell (a group made visible once and never synced kept them drawn).
      const group = this.loadedCellMeshes.get(cellId);
      if (group !== undefined && group.visible !== slot.visible) group.visible = slot.visible;
    }
  }

  /**
   * DECOMP.interior-objects-culled — whether a streamed cell draws this
   * frame (applyPortalVisibility's result); undefined when the cell is not
   * streamed. Objects in the cell draw with it (`PView::DrawCells` @
   * 005a4840).
   */
  isCellDrawn(cellId: number): boolean | undefined {
    return this.record.cells.get(cellId >>> 0)?.visible;
  }

  /**
   * BUG.dungeon-login-black — streamed cells drawing this frame (applyPortalVisibility's result): the
   * first_minute event's visibleCells in a dungeon.
   */
  get drawnCellCount(): number {
    let n = 0;
    for (const slot of this.record.cells.values()) if (slot.visible) n++;
    return n;
  }

  /** Get the landblock-local coords for proximity checks from world coords. */
  worldToLocal(worldX: number, worldZ: number): { localX: number; localY: number } {
    return {
      localX: worldX - this.streamOffsetX,
      localY: worldZ - this.streamOffsetY,
    };
  }

  /**
   * Get portal connections for a specific interior cell.
   * Returns an array of connected cell IDs.
   */
  getCellPortalConnections(cellId: number): number[] {
    const envCell = this.envCellRenderer.loadEnvCell(cellId);
    if (!envCell) return [];

    const prefix = cellId & 0xFFFF0000;
    return envCell.cellPortals.map(portal => (prefix | portal.otherCellId) >>> 0);
  }

  /**
   * Check if a landblock has interior cells (is a dungeon).
   */
  hasDungeon(landblockId: number): boolean {
    const info = this.loadLandblockInfo(landblockId);
    return info !== null && info.numCells > 0;
  }

  /**
   * Clear all cached dungeon data.
   */
  clear(): void {
    this.cellInfos = [];
    this.cellInfoById.clear();
    // Streamed cells leave on teardown: their scripts stop and their records go back.
    for (const mesh of this.loadedCellMeshes.values()) {
      this.disposeCellMesh(mesh);
    }
    this.loadedCellMeshes.clear();
    this.record.cells.clear();
    this.streaming = false;
    this.pinnedCellId = 0;
  }
}
