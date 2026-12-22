/**
 * DEBT.main-ts-extractions — landblock OBJECT streaming, lifted out of
 * main.ts's main() closure: each landblock's LandblockInfo (0xXXYYFFFE)
 * statics, building exteriors, interior EnvCells and landscape scenery are
 * built (render + collision), tracked per block, and retired when the
 * player moves away — plus the collision-key bookkeeping that retires every
 * key a block registered with the outdoor collision, and the
 * LandblockLoadScheduler wiring that spreads a row crossing over frames
 * (REND.landblock-streaming-one-frame).
 *
 * PERF.5 — retail's per-ring content. The landscape grid follows the
 * Landscape Draw Distance, but a CLandBlock only instantiates its buildings,
 * statics, scenery and building-visible cells while it is full detail
 * (side_cell_count 8): the 3×3 blocks around the viewer
 * (LandscapeDrawDistance.landblockDetailReduction — LScape::get_block_orient
 * @ 00504f90, CLandBlock::notify_change_size @ 005302c0). So objects are
 * SHOWN only within objectRingRadius of the player's block. One ring further
 * is prefetched by the budgeted loader and kept built-but-hidden (and blocks
 * stay built, hidden, out to the unload hysteresis), so crossing a block
 * edge toggles visibility instead of building blocks in that frame.
 *
 * PERF.3 — interior cells are built lazily. A block builds render meshes
 * only for its building-portal stab cells (the only cells that can draw
 * while the viewer is outdoors — CLandBlock::init_buildings →
 * CBldPortal::add_to_stablist, CORE.14.b) and collision only for the cells
 * a walking player can reach from those doorways (buildingCells.
 * collectWalkableCells). Any other cell's render mesh is built the frame it
 * enters the player's current-cell PVS (ensureSurfaceCells — the only other
 * way applySurfaceCellVisibility can show a cell) and retired when the
 * player's cell leaves that block (retireSurfaceCells). Under-terrain
 * dungeon complexes no building leads into cost nothing on the surface.
 * The invisible `physcoll_` raycast proxies are no longer built: nothing
 * reads them (DungeonCollision.setPhysicsMeshes is a no-op — the cell BSPs
 * carry collision).
 *
 * C13c: this module imports no three, and places nothing in a scene. acgl2 draws every static, building and scenery piece and the doorway punch from the dats; what the streamer still keeps
 * are the SCRIPT ANCHORS (a torch, a chimney, a snow pine: the key the script player's emitters ride), records made by `deps.anchorRecords` (world/StaticAnchorRecords) and shown or hidden
 * here as `AnchorHolder`s. A static's animation hooks run on records (`deps.animations`, world/StaticAnimationDriver), not on a mesh.
 */
import { COLLISION_BUILDING, COLLISION_CELL, COLLISION_STATIC, collisionGroupKey, type CollisionPart } from '@ac/world-geom/records/collisionParts.js';
import type { CellCollisionParts } from './CollisionPartBuilder.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { LandblockInfo } from '@ac/dat-parser/file-types/LandblockInfo.js';
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import type { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import type { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import type { CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { DungeonCollision, collisionKey, type CollisionKey } from './DungeonCollision.js';
import { addObjectCollision, type ObjectPhysicsModel } from './ObjectCollision.js';
import { ANCHOR_BLOCK_M as BLOCK_M, ANCHOR_HYSTERESIS_M as SHOW_HYSTERESIS_M, band } from '@ac/world-geom/distanceAnchor.js';
import { LandblockLoadScheduler, DEFAULT_LANDBLOCK_BUDGET_MS, type LoadPolicy, type LoadViewer } from './LandblockLoadScheduler.js';
import { objectUnloadRadius, objectRingRadius, OBJECT_PREFETCH_RINGS } from './LandscapeDrawDistance.js';
import {
  collectBuildingStabCells, collectWalkableCells, buildBuildingGates, collectDrawingPortalPolys,
  type BuildingGate, type Vec3 as ACVec3,
} from './buildingCells.js';
import { SurfaceCellRecord, type SurfaceBlockRecord, type SurfaceCellSlot } from '@ac/world-geom/records/cellVisibility.js';
import { placementFrameOf } from '@ac/world-geom/SetupModelGroup.js';
import type { DegradeLod } from '../models/DegradeLod.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { retailPortalPunchDrawn } from '@ac/world-geom/portalPunch.js';
import { makeGatePunch } from '@ac/world-geom/doorwayCull.js';
import { gateKeyOfLandblockId } from '@ac/world-geom/gateQuery.js';
import { resolveBuildingInteriorLod } from '../dreamweave/world/farBuildingInterior.js';
import { datMissEpoch, noDatMissSince, onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import type { AnchorGroup, StaticAnchor, StaticAnchorRecords, StaticAnchorSpec } from './StaticAnchorRecords.js';
import type { StaticAnimationDriver } from './StaticAnimationDriver.js';
import type { SceneryEntry } from './LandblockScenery.js';

/** What the streamer shows, hides and releases: one static script anchor, or an env cell's group of them. */
export type AnchorHolder = StaticAnchor | AnchorGroup;

/** An axis-aligned box (three's `Box3` shape: `min` / `max`). */
export interface ShellBox { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }

/** Building exterior shells with bounding boxes. `wasInside` feeds the
 *  isIndoors HUD state (radar range) and gates when the surface
 *  cell-containment scan needs to run at all. */
export interface BuildingShell {
  /** Owning landblock key — shells are retired per block on unload. */
  blockKey: number;
  /** PERF.1 — no live exterior reference: pooled exteriors render through
   *  mesh at all (C3-sc): the footprint is measured from the shell's camera-ray
   *  parts (CollisionPartBuilder), the textured faces the building pass draws. */
  bbox: ShellBox;
  /** Expanded bbox for enter detection (hysteresis prevents flicker). */
  enterBbox: ShellBox;
  /** Whether the player was inside this building last frame. */
  wasInside: boolean;
}

/** One scenery placement: the object and its scene pose (the Setup's DefaultScript and DefaultAnimation are read per entry). */
export type SceneryPlacementEntry = SceneryEntry;

/** One block's landscape scenery (world/LandblockScenery). */
export interface BlockScenery {
  entries: SceneryPlacementEntry[];
  /** Collision keys already registered with the outdoor collision; retired with the block. */
  collisionKeys: CollisionKey[];
}

/** The world services the streamer drives (all owned by main.ts). */
export interface LandblockObjectStreamerDeps {
  cellDb: { getFileData(fileId: number): ArrayBuffer | null };
  /**
   * C13c: the records the static and scenery script anchors are (world/StaticAnchorRecords). Every anchor this streamer places is made on placement and
   * released in `dropObject`, so an unload, a rebuild and a teleport free them. Absent (test fakes): no anchors.
   */
  anchorRecords?: Pick<StaticAnchorRecords, 'make' | 'release'>;
  /**
   * C3-z: a static with a DefaultAnimation runs its animation's hooks on a record (world/StaticAnimationDriver); `add` returns the handle `remove` takes. Absent (test fakes):
   * nothing runs.
   */
  animations?: Pick<StaticAnimationDriver, 'add' | 'remove'>;
  /** A block's objects were shown or hidden (the object ring): told to acgl2's world feed (dreamweave/acgl2/feed.ts), which loads the objects from the dats itself. */
  objectsShown?(blockKey: number, shown: boolean): void;
  envCells: {
    /** The group of a cell's static script anchors (EnvCellRenderer.createCellAnchors), each made by `make`; null while the cell's data does not load. */
    createCellAnchors(cellId: number, make: ((spec: StaticAnchorSpec) => StaticAnchor) | null): AnchorGroup | null;
    getCellCollisionData(cellId: number): { cellStruct: CellStruct; position: Frame; outsidePortalPolygonIds?: readonly number[]; neighborCellIds?: readonly number[] } | null;
    loadEnvCell(cellId: number): Pick<EnvCell, 'staticObjects' | 'cellPortals'> | null;
  };
  setupModels: {
    loadSetupModel(setupId: number): SetupModel | null;
  };
  models: {
    loadGfxObj(gfxObjId: number): GfxObj | null;
  };
  /** `chainFor` feeds the far-interior record (dreamweave/world/farBuildingInterior.ts); a deps object without it leaves the rule off. */
  degradeLod: Partial<Pick<DegradeLod, 'chainFor'>>;
  /** The outdoor collision world (main.ts outdoorCollision). */
  collision: DungeonCollision;
  /** Scenery/static physics models, per object id (null = unresolvable; main.ts caches). */
  objectPhysics(objId: number): ObjectPhysicsModel | null;
  /**
   * PERF.5 — one block's landscape scenery (CLandBlock::get_land_scenes,
   * world/LandblockScenery), built with the block's other objects. Absent /
   * null → the block has no scenery (no RegionDesc scene info).
   */
  buildScenery?(blockX: number, blockY: number): BlockScenery | null;
  /**
   * VISUAL.dat-static-default-scripts — every anchor (or cell group) this streamer makes
   * goes through attach() (its statics start their Setup DefaultScript) and through
   * detach() before it is released.
   */
  staticScripts?: { attach(root: AnchorHolder): void; detach(root: AnchorHolder): void };
  /** Streaming failures — counted, rate-limited, never chat. */
  warn: { warn(detail: string, err?: unknown): void };
  /**
   * The camera ray's render geometry (acgl2 C8a): builds the parts of a building shell and of an interior cell (EnvCellRenderer.createBuildingCollisionParts /
   * createCellCollisionParts), which the streamer files in `collision.collisionParts` as blocks and cells load and unload. Absent (test fakes): no parts.
   */
  collisionBuild?: {
    buildingParts(modelId: number, worldOffsetX: number, worldOffsetZ: number, origin: Frame['origin'], orientation: Frame['orientation']): CollisionPart[];
    cellParts(cellId: number): CellCollisionParts | null;
  };
  /** Initial Render.LandscapeDrawDistance, landblocks. */
  loadRadius: number;
  /**
   * RELEASE.dat-streaming — streamed DATs: whether a block's files (bundle +
   * object closure) are resident, and a request to make them so. A block
   * that is not ready is not built (not even by loadNow); `requestBlock`'s
   * promise re-queues it. Absent → every block is ready (whole DATs).
   *
   * BUG.scenery-pop-in-order — `urgent`: the block is inside the object
   * ring, so its objects should be on screen NOW (fetch at critical
   * priority, ahead of the prefetch ring and anything else queued). A
   * block already requested is asked again with urgent = true the moment
   * it enters the ring, which promotes its in-flight fetch.
   */
  blockData?: {
    isReady(blockX: number, blockY: number): boolean;
    request(blockX: number, blockY: number, urgent?: boolean): Promise<unknown>;
  };
  /**
   * RELEASE.dat-streaming — run one build step inside a streamed-DAT miss
   * scope; reports whether any read missed (DatStore.scoped). Absent → no tracking.
   */
  trackMisses?<T>(step: () => T): { result: T; missed: boolean; settled: Promise<unknown> };
  /** Scheduler clock (tests). */
  now?: () => number;
  /** Scheduler budget, ms (tests). */
  budgetMs?: number;
}

/** Everything one loaded landblock owns. */
interface ObjectBlock {
  key: number;
  bx: number;
  by: number;
  /** Within the object ring (drawn); false = built but hidden (prefetch / hysteresis). */
  shown: boolean;
  /** Per-object statics / building fallbacks + the interior cells' script-anchor groups. */
  objects: AnchorHolder[];
  /** Objects THIS streamer hid (ring or sealed interior); restored when both allow. */
  suppressed: Set<AnchorHolder>;
  /** Building fallbacks — the camera/collision raycast list (loadedBuildingMeshes). Always empty since C13c (no building mesh is built); no reader is left, so C14z deletes it with `loadedBuildingMeshes`. */
  raycastMeshes: AnchorHolder[];
  collisionKeys: CollisionKey[];
  /** Interior cells as records (cellVisibility.ts): one slot per built cell, the drawn flag the surface rule writes and the acgl2 cell feed reads, + stab set + doorway gates (null: no cells). */
  cellRecord: SurfaceBlockRecord | null;
  /** The script-anchor group of each built cell (by cell index): what `objects` holds for a cell, kept to retire it by index. */
  cellAnchors: Map<number, AnchorGroup>;
  /** The cells that carry script anchors: (slot, group) pairs, so the group's `visible` can follow the slot's without a lookup per frame (`syncCellAnchorVisibility`). */
  anchorLinks: Array<{ slot: SurfaceCellSlot; group: AnchorGroup }>;
  /** Slots THIS streamer hid (ring or sealed interior), as `suppressed` does for meshes. */
  suppressedSlots: Set<SurfaceCellSlot>;
  /**
   * DreamWeave perf (retail gap 7): buildings whose far-interior record could not be built because a streamed-DAT file
   * (a lower degrade level's GfxObj, the Setup) was not resident yet. Re-resolved when files arrive (retryFarInteriors).
   */
  farPending?: { building: LandblockInfo['buildings'][number]; gates: BuildingGate[]; worldOffsetX: number; worldOffsetZ: number }[];
  /** Cell indices built on PVS demand (not stab cells) — retired by retireSurfaceCells. */
  demandCells: Set<number>;
  numCells: number;
  /** Statics + buildings this block placed, mesh built or not (C3-sc: most statics have none), the per-block share of totalModelsPlaced; debug census and the start log only, no gate reads it. */
  modelsPlaced: number;
  /** DreamWeave collision-first (loadCollisionNow): stab cells whose render mesh waits for the visual job. */
  deferredCells?: number[];
  /** DreamWeave collision-first: the visual job has not finished; the block is never shown before it does. */
  visualsPending?: boolean;
  /** The animation hosts of this block's animated statics (StaticAnimationDriver handles), removed when the block goes. */
  animationHosts: number[];
}

const GATE_IDENTITY_QUAT = { w: 1, x: 0, y: 0, z: 0 };

/** resolveBuildingGatePolys' result: doorway and punch polygons per portal, and which portals lost a polygon. */
export interface ResolvedBuildingGatePolys {
  gatePolys: Map<number, ACVec3[][]>;
  punchPolys: Map<number, ACVec3[][]>;
  /** Portals whose polygon walk skipped a polygon (their resolved list is short). */
  incomplete: Set<number>;
  /** The walk failed in a way that may have lost any portal's polygon (a part that did not load, a throw). */
  allIncomplete: boolean;
}

/**
 * One building's doorway gates, with each portal punch made by `makePunch`. A portal's punch counts as
 * complete (its cells may be clipped to it, BUG.cell-floor-terrain-fight) only when every one of its
 * polygons resolved and the punch draws every one of them.
 */
export function buildingDoorGates(
  building: LandblockInfo['buildings'][number],
  resolved: ResolvedBuildingGatePolys,
  numCells: number,
  makePunch: (portalIndex: number, polys: ACVec3[][] | undefined) => { visible: boolean } | null,
): BuildingGate[] {
  return buildBuildingGates(building.portals, resolved.gatePolys, numCells,
    (portalIndex) => makePunch(portalIndex, resolved.punchPolys.get(portalIndex)),
    (portalIndex) => (resolved.allIncomplete || resolved.incomplete.has(portalIndex) ? -1 : resolved.punchPolys.get(portalIndex)?.length ?? 0));
}

/**
 * CORE.14.b.1 — world-space (AC coords) doorway polygons for one
 * building, keyed by CBldPortal index. Retail PView::DrawPortal
 * (@ 005a5ab0) maps each CPortalPoly in the building model's drawing BSP
 * to outdoor_portal_list[portal_index] — the building's CBldPortal at
 * that index. Validated against EoL cell.dat 2026-09-04: every
 * Holtburg/Cragstone building's BSP portal polys ↔ its CBldPortals 1:1
 * (indices 0..N-1, all polygonId lookups resolve). Any resolution
 * failure only leaves the affected portal's gate always open.
 */
export function resolveBuildingGatePolys(
  building: LandblockInfo['buildings'][number],
  worldOffsetX: number,
  worldOffsetZ: number,
  deps: Pick<LandblockObjectStreamerDeps, 'setupModels' | 'models' | 'warn'>,
): ResolvedBuildingGatePolys {
  const out = new Map<number, ACVec3[][]>();
  const punch = new Map<number, ACVec3[][]>();
  // BUG.cell-floor-terrain-fight - a portal whose polygon walk lost a polygon (an unloadable part, a
  // missing polygon or vertex, a throw) is incomplete: its punch may cover only part of the doorway.
  const incomplete = new Set<number>();
  const result: ResolvedBuildingGatePolys = { gatePolys: out, punchPolys: punch, incomplete, allIncomplete: false };
  try {
    const highByte = (building.modelId >> 24) & 0xff;
    const parts: { gfxId: number; frame: { origin: ACVec3; orientation: { w: number; x: number; y: number; z: number } } | null }[] = [];
    if (highByte === PortalFileType.Setup) {
      const setup = deps.setupModels.loadSetupModel(building.modelId);
      if (!setup) return result;
      const placement = placementFrameOf(setup);
      for (let pi = 0; pi < setup.parts.length; pi++) {
        parts.push({ gfxId: setup.parts[pi], frame: placement?.frames[pi] ?? null });
      }
    } else if (highByte === PortalFileType.GraphicsObject) {
      parts.push({ gfxId: building.modelId, frame: null });
    }
    const bldgOrigin = building.frame.origin;
    const bldgQuat = building.frame.orientation;
    for (const part of parts) {
      const gfx = deps.models.loadGfxObj(part.gfxId);
      // A part that does not load may hold any portal's polygon. A loaded part with no drawing BSP holds
      // none (portal polygons live in it); one with a BSP and no vertices loses every polygon it lists.
      if (!gfx) { result.allIncomplete = true; continue; }
      if (!gfx.drawingBSP) continue;
      if (!gfx.vertexArray) {
        for (const ref of collectDrawingPortalPolys(gfx.drawingBSP.rootNode)) incomplete.add(ref.portalIndex);
        continue;
      }
      let origin = bldgOrigin;
      let quat = bldgQuat;
      if (part.frame) {
        const composed = DungeonCollision.composeFrames(
          bldgOrigin, bldgQuat, part.frame.origin, part.frame.orientation);
        origin = composed.origin;
        quat = composed.orientation;
      }
      for (const ref of collectDrawingPortalPolys(gfx.drawingBSP.rootNode)) {
        if (ref.portalIndex < 0 || ref.portalIndex >= building.portals.length) continue;
        const poly = gfx.polygonMap.get(ref.polygonId);
        if (!poly) { incomplete.add(ref.portalIndex); continue; }
        const verts: ACVec3[] = [];
        for (const vi of poly.vertexIndices) {
          const v = gfx.vertexArray.vertices.get(vi);
          if (!v) { verts.length = 0; break; }
          const w = DungeonCollision.composeFrames(origin, quat, v.origin, GATE_IDENTITY_QUAT).origin;
          verts.push({ x: worldOffsetX + w.x, y: worldOffsetZ + w.y, z: w.z });
        }
        if (verts.length < 3) { incomplete.add(ref.portalIndex); continue; }
        const list = out.get(ref.portalIndex);
        if (list) list.push(verts);
        else out.set(ref.portalIndex, [verts]);
        // DrawPortalPolyInternal's edge guard reads the part-local vertices.
        const local = poly.vertexIndices.map(vi => gfx.vertexArray!.vertices.get(vi)!.origin);
        if (retailPortalPunchDrawn(local)) {
          const pl = punch.get(ref.portalIndex);
          if (pl) pl.push(verts);
          else punch.set(ref.portalIndex, [verts]);
        }
      }
    }
  } catch (err) {
    // Leave unresolved portals always open; none of this building's punches is trusted to clip.
    result.allIncomplete = true;
    deps.warn.warn(`building 0x${(building.modelId >>> 0).toString(16)} doorway gates unresolved`, err);
  }
  return result;
}

/**
 * BUG.scenery-pop-in-order — streamed blocks outside the object ring
 * (prefetch) fetched at once; the rest wait, re-scored as the player moves.
 * Blocks inside the ring are never held (critical priority).
 */
export const MAX_PREFETCH_BLOCK_FETCHES = 4;

/**
 * The world-space box of a building shell's camera-ray parts, as the pooled exterior's templates gave it: each part's local box (the referenced vertices) through its
 * world matrix by the eight corners of that box (what three's `Box3.applyMatrix4` did, which `Box3.setFromObject` used), the parts' boxes joined. Null for no part or no vertex:
 * such a building has no footprint to enter.
 */
export function shellBoundsOf(parts: readonly CollisionPart[]): ShellBox | null {
  let any = false;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const part of parts) {
    const pos = part.positions, idx = part.indices;
    const n = idx ? idx.length : Math.floor(pos.length / 3);
    let lx0 = Infinity, ly0 = Infinity, lz0 = Infinity, lx1 = -Infinity, ly1 = -Infinity, lz1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = (idx ? idx[i] : i) * 3;
      const px = pos[v], py = pos[v + 1], pz = pos[v + 2];
      if (px < lx0) lx0 = px; if (px > lx1) lx1 = px;
      if (py < ly0) ly0 = py; if (py > ly1) ly1 = py;
      if (pz < lz0) lz0 = pz; if (pz > lz1) lz1 = pz;
    }
    if (!(lx0 <= lx1)) continue;
    const m = part.world;
    for (let c = 0; c < 8; c++) {
      const px = c & 1 ? lx1 : lx0, py = c & 2 ? ly1 : ly0, pz = c & 4 ? lz1 : lz0;
      const x = m[0] * px + m[4] * py + m[8] * pz + m[12];
      const y = m[1] * px + m[5] * py + m[9] * pz + m[13];
      const z = m[2] * px + m[6] * py + m[10] * pz + m[14];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
      any = true;
    }
  }
  return any ? { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } } : null;
}

function keyOf(blockX: number, blockY: number): number {
  return ((blockX & 0xff) << 8) | (blockY & 0xff);
}

export class LandblockObjectStreamer {
  /** Render.LandscapeDrawDistance (the terrain grid radius). */
  private _loadRadius: number;

  private readonly loadedObjectBlocks = new Set<number>(); // LandblockInfo ids whose load has started
  private readonly blocks = new Map<number, ObjectBlock>(); // blockKey → completed block
  /** The player's block the ring is centred on (null until the first stream/load). */
  private center: { x: number; y: number } | null = null;
  /** The character's position as of the last pump with a viewer (owner distance rule P2: hiding hysteresis); unset until then, and again after an arrival. */
  private shownViewerSet = false;
  /** The hide band is on (off while the host's distance anchor is suspended: Map View). A flip is re-applied at the next pump. */
  private hideBand = true;
  private shownDirty = false;
  private shownViewerX = 0;
  private shownViewerZ = 0;
  // BUG.sealed-interior-renders-outdoor-terrain — inside a sealed interior
  // (EnvCell SeenOutside unset) the outdoor world must not be drawn at all:
  // the Holtburg starter cottage floor sits within meters of the host
  // landblock's terrain, so fog alone cannot hide the mound that intersects
  // the room. Each block tracks the objects the streamer hid so restoring
  // never force-shows meshes that were already invisible by design.
  private _landscapeVisible = true;
  /** blockKey → building/cell meshes for the camera raycast list. */
  readonly loadedBuildingMeshes = new Map<number, AnchorHolder[]>();
  readonly buildingShells: BuildingShell[] = [];
  /** The SHOWN blocks' interior cells as records: what the surface rule writes and the cell feed reads (blockKey → the block's cells). */
  readonly surfaceCellRecord = new SurfaceCellRecord();
  private _surfaceCellGeneration = 0; // bumped when a block's cells join / leave the registry
  /** Landblock statics + buildings placed since startup (a load-time statistic only). */
  private _totalModelsPlaced = 0;
  /** PERF.3 — interior cell meshes built so far (stab + demand), for the scene census. */
  private _cellMeshesBuilt = 0;

  /**
   * REND.landblock-streaming-one-frame — the per-frame, nearest-first,
   * time-budgeted object loader (pumped every frame in the main loop). The
   * player's own block and its neighbours always load synchronously, so
   * their collision exists before the player can reach it.
   */
  private readonly scheduler: LandblockLoadScheduler;

  constructor(private readonly deps: LandblockObjectStreamerDeps) {
    this._loadRadius = deps.loadRadius;
    this.scheduler = new LandblockLoadScheduler(
      (bx, by) => this.trackedSteps(bx, by),
      { budgetMs: deps.budgetMs ?? DEFAULT_LANDBLOCK_BUDGET_MS, syncRadius: 1, ...(deps.now ? { now: deps.now } : {}) },
    );
  }

  /** The landscape grid radius (Render.LandscapeDrawDistance). */
  get loadRadius(): number { return this._loadRadius; }
  /** PERF.5 — objects draw within this many blocks of the player's block (retail full-detail ring). */
  get objectRadius(): number { return objectRingRadius(this._loadRadius); }
  /** Object blocks are built (hidden beyond objectRadius) within this many blocks. */
  get prefetchRadius(): number { return this.objectRadius + OBJECT_PREFETCH_RINGS; }
  /** Object blocks unload beyond this many blocks. */
  get unloadRadius(): number { return objectUnloadRadius(this.objectRadius); }
  get landscapeVisible(): boolean { return this._landscapeVisible; }
  get surfaceCellGeneration(): number { return this._surfaceCellGeneration; }
  get totalModelsPlaced(): number { return this._totalModelsPlaced; }

  /** Whether a block's LandblockInfo has been (or is being) loaded. */
  isBlockLoaded(blockX: number, blockY: number): boolean {
    return this.loadedObjectBlocks.has((((blockX & 0xff) << 24) | ((blockY & 0xff) << 16) | 0xfffe) >>> 0);
  }

  /** Whether a loaded block's objects are drawn (inside the object ring). */
  isBlockShown(blockX: number, blockY: number): boolean {
    return this.blocks.get(keyOf(blockX, blockY))?.shown ?? false;
  }

  /** Collision keys currently registered for a block's statics / cells / buildings / scenery. */
  blockCollisionKeys(blockKey: number): readonly CollisionKey[] | undefined {
    return this.blocks.get(blockKey)?.collisionKeys;
  }

  /** Collision keys registered by the given blocks (block keys as keyOf; a block not loaded counts 0). The arrival ring's exact check sums its ring only (window.__ac.contentSize.ringCollisionKeys). */
  collisionKeysIn(blockKeys: Iterable<number>): number {
    let n = 0;
    for (const k of blockKeys) n += this.blocks.get(k)?.collisionKeys.length ?? 0;
    return n;
  }

  /** How many of the given blocks are loaded now (attribution for collisionKeysIn: a ring block missing at state 5 shows here). */
  blocksLoadedIn(blockKeys: Iterable<number>): number {
    let n = 0;
    for (const k of blockKeys) if (this.blocks.has(k)) n++;
    return n;
  }

  /** PERF.3/PERF.5 — what the streamer holds right now (scene census / tests). */
  census(): { blocks: number; shownBlocks: number; shownModels: number; cellMeshes: number; cellMeshesBuilt: number; demandCells: number; collisionKeys: number } {
    let shownBlocks = 0, shownModels = 0, cellMeshes = 0, demandCells = 0, collisionKeys = 0;
    for (const b of this.blocks.values()) {
      if (b.shown) { shownBlocks++; shownModels += b.modelsPlaced; }
      cellMeshes += b.cellRecord?.meshes.size ?? 0;
      demandCells += b.demandCells.size;
      collisionKeys += b.collisionKeys.length;
    }
    return { blocks: this.blocks.size, shownBlocks, shownModels, cellMeshes, cellMeshesBuilt: this._cellMeshesBuilt, demandCells, collisionKeys };
  }

  /** CORE.17.h.g.a — a new Render.LandscapeDrawDistance (the object ring stays inside it). */
  setLoadRadius(r: number): void {
    this._loadRadius = r;
  }

  setLandscapeVisible(visible: boolean): void {
    if (this._landscapeVisible === visible) return;
    this._landscapeVisible = visible;
    for (const block of this.blocks.values()) this.applyVisibility(block);
  }

  /**
   * Track whether the player is inside each building footprint. Uses
   * hysteresis: enter via the tight bbox (strict to avoid false-positives at
   * the edge), exit via the expanded enterBbox (loose to avoid flicker when
   * walking along the exterior wall).
   *
   * XZ-only containment (ignore Y): the building bbox extends from ground to
   * roof, but we only care about horizontal position — the player is "inside"
   * the building footprint regardless of how tall the roof is.
   */
  updateBuildingShells(playerX: number, playerZ: number): void {
    for (const shell of this.buildingShells) {
      // Hysteresis: strict bbox on entry, loose enterBbox on exit.
      const box = shell.wasInside ? shell.enterBbox : shell.bbox;
      shell.wasInside =
        playerX >= box.min.x && playerX <= box.max.x &&
        playerZ >= box.min.z && playerZ <= box.max.z;
    }
  }

  /** Load one landblock's objects to completion, synchronously. */
  loadNow(blockX: number, blockY: number): void {
    // A block the scheduler has half-built finishes first (it owns the load).
    this.scheduler.complete(blockX, blockY);
    const steps = this.trackedSteps(blockX, blockY);
    while (!steps.next().done) { /* drain every step now */ }
  }

  /**
   * DreamWeave collision-first (dreamweave/world/ArrivalRing, `?collisionfirst=`): loadNow, except
   * that the stab cells' render meshes and the show step (pools, surface registry) wait for a visual
   * job the scheduler runs later. Every collision key registers now, exactly as loadNow's. The block
   * stays hidden (isBlockShown false) until that job ends; complete() / loadNow finish it at once.
   * Returns whether a visual job was queued.
   */
  loadCollisionNow(blockX: number, blockY: number): boolean {
    this.scheduler.complete(blockX, blockY);
    const steps = this.trackedSteps(blockX, blockY, true);
    while (!steps.next().done) { /* drain every step now */ }
    return this.blocks.get(keyOf(blockX, blockY))?.visualsPending === true;
  }

  /** Blocks waiting for their streamed DAT files (RELEASE.dat-streaming). */
  private readonly awaitingData = new Set<number>();
  /** Blocks rebuilt because a build step missed a streamed file. */
  rebuiltBlockCount = 0;

  /**
   * RELEASE.dat-streaming — the block's steps, gated on its streamed files
   * and tracked for misses. Not ready → request the files, build nothing and
   * re-queue the block when they land. A build that missed a file is
   * rebuilt (unload + load) once the missed files are resident, so nothing
   * stays invisible because its bytes arrived late.
   */
  private *trackedSteps(blockX: number, blockY: number, deferVisuals = false): Generator<void, void, void> {
    const d = this.deps;
    const key = keyOf(blockX, blockY);
    if (d.blockData && !this.forcedReady.has(key) && !d.blockData.isReady(blockX, blockY)) {
      if (this.awaitingData.has(key)) { this.promoteIfInRing(blockX, blockY); return; }
      const urgent = this.inRing(blockX, blockY);
      // BUG.scenery-pop-in-order — a few prefetch fetches at a time: the rest
      // wait here, re-scored from wherever the player is when one lands, so a
      // block the player turned toward is never stuck behind ones issued
      // earlier for a direction they left (and on a bandwidth-bound link the
      // nearest block is not one of 25 sharing it).
      if (!urgent && this.prefetchFetchesInWindow() >= MAX_PREFETCH_BLOCK_FETCHES) {
        this.deferredData.add(key);
        return;
      }
      this.deferredData.delete(key);
      this.awaitingData.add(key);
      if (urgent) this.urgentData.add(key);
      d.blockData.request(blockX, blockY, urgent).then(
        () => this.requeueAfterData(blockX, blockY),
        (err) => { d.warn.warn(`landblock 0x${key.toString(16)} DAT files failed to stream — built with what is resident`, err); this.requeueAfterData(blockX, blockY, true); },
      );
      return;
    }
    yield* this.missTracked(blockX, blockY, this.loadSteps(blockX, blockY, deferVisuals));
  }

  /** Run a block's build steps tracked for streamed-DAT misses; a step that missed rebuilds the block once its files land. */
  private *missTracked(blockX: number, blockY: number, steps: Generator<void, void, void>): Generator<void, void, void> {
    const d = this.deps;
    if (!d.trackMisses) { yield* steps; return; }
    const settled: Promise<unknown>[] = [];
    for (;;) {
      const { result, missed, settled: s } = d.trackMisses(() => steps.next());
      if (missed) settled.push(s);
      if (result.done) break;
      yield;
    }
    if (settled.length > 0) {
      Promise.all(settled).then(() => this.rebuildBlock(blockX, blockY), () => { /* failed fetch: keep what was built */ });
    }
  }

  /** Waiting blocks already asked for at critical priority (BUG.scenery-pop-in-order). */
  private readonly urgentData = new Set<number>();
  /** Prefetch blocks not requested yet because MAX_PREFETCH_BLOCK_FETCHES were in flight. */
  private readonly deferredData = new Set<number>();

  /**
   * Prefetch fetches in flight for blocks still inside the prefetch window:
   * ones the player left behind (a teleport, a turn) no longer hold a slot,
   * so they never starve the blocks around where the player is now.
   */
  private prefetchFetchesInWindow(): number {
    if (!this.center) return 0;
    const r = this.prefetchRadius;
    let n = 0;
    for (const key of this.awaitingData) {
      if (this.urgentData.has(key)) continue;
      const bx = (key >> 8) & 0xff, by = key & 0xff;
      if (Math.abs(bx - this.center.x) <= r && Math.abs(by - this.center.y) <= r) n++;
    }
    return n;
  }

  /** Queue the deferred prefetch blocks again (scheduler order: nearest and ahead first). */
  private releaseDeferred(): void {
    if (this.deferredData.size === 0 || !this.center) return;
    const r = this.prefetchRadius;
    for (const key of this.deferredData) {
      const bx = (key >> 8) & 0xff, by = key & 0xff;
      if (Math.abs(bx - this.center.x) <= r && Math.abs(by - this.center.y) <= r) this.scheduler.request(bx, by, 0);
    }
    this.deferredData.clear();
  }

  /** A waiting block inside the object ring: promote its fetch once (BUG.scenery-pop-in-order). */
  private promoteIfInRing(blockX: number, blockY: number): void {
    const key = keyOf(blockX, blockY);
    if (!this.deps.blockData || !this.awaitingData.has(key) || this.urgentData.has(key) || !this.inRing(blockX, blockY)) return;
    this.urgentData.add(key);
    // The first request's promise re-queues the block; this one only re-prioritises the fetch.
    this.deps.blockData.request(blockX, blockY, true).catch(() => { /* reported by the first request */ });
  }

  /** Files arrived for a waiting block: queue it if the player is still near. */
  private forcedReady = new Set<number>();
  private requeueAfterData(blockX: number, blockY: number, force = false): void {
    const key = keyOf(blockX, blockY);
    this.awaitingData.delete(key);
    this.urgentData.delete(key);
    this.releaseDeferred();
    if (force) this.forcedReady.add(key);
    if (!this.center) return;
    const r = this.prefetchRadius;
    if (Math.abs(blockX - this.center.x) > r || Math.abs(blockY - this.center.y) > r) return;
    this.scheduler.request(blockX, blockY, 0);
  }

  /** Unload one block and queue it again (its missed streamed files are resident now). */
  private rebuildBlock(blockX: number, blockY: number): void {
    const key = keyOf(blockX, blockY);
    const block = this.blocks.get(key);
    if (!block) return;
    this.unloadBlock(key, block);
    this.rebuiltBlockCount++;
    if (!this.center) return;
    const dx = Math.abs(blockX - this.center.x), dy = Math.abs(blockY - this.center.y);
    // A shown block (the object ring) is rebuilt in the same call: queued,
    // its buildings and statics blinked out and its collision was gone for
    // the physics steps before the next pump (retail never unloads a block
    // to finish it — its DBObj::Get blocks until the file is local).
    if (dx <= this.objectRadius && dy <= this.objectRadius) { this.loadNow(blockX, blockY); return; }
    if (dx > this.prefetchRadius || dy > this.prefetchRadius) return;
    this.scheduler.request(blockX, blockY, 0);
  }

  /**
   * World entry / teleport: centre the ring on (cx, cy), build the object
   * ring synchronously and queue the hidden prefetch ring for the budgeted
   * loader (blocks beyond the unload radius — the old region — retire now).
   */
  loadAround(cx: number, cy: number): void {
    this.forgetViewer(); // an arrival: the old position says nothing about the new ring until the next pump brings a viewer
    this.recenter(cx, cy);
    const r = this.objectRadius;
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        const bx = cx + dx;
        const by = cy + dy;
        if (bx < 0 || bx > 0xff || by < 0 || by > 0xff) continue;
        this.loadNow(bx, by);
      }
    }
  }

  /**
   * REND.landblock-streaming-one-frame — the player's block changed (or the
   * radius did): re-centre the object ring, queue the prefetch window for the
   * budgeted loader, drop queued blocks the player walked away from, and
   * unload distant objects.
   */
  streamAround(cx: number, cy: number): void {
    // The viewer stays (a draw-distance change must not pop a block that is in the hide band); an arrival forgets it (`forgetViewer`, `loadAround`).
    this.recenter(cx, cy);
  }

  /** An arrival: forget the character's last position, so the ring is the plain one until the next pump brings a viewer (main.ts calls it before an arrival ring begins; `loadAround` does it itself). */
  forgetViewer(): void {
    this.shownViewerSet = false;
  }

  /**
   * Owner distance rule P2: whether hiding has the 48 m band. The host turns it off while the distance anchor is suspended (Map View keeps the plain ring, as
   * before the rule) and back on after; a change is applied at the next pump.
   */
  setHideBand(on: boolean): void {
    if (this.hideBand === on) return;
    this.hideBand = on;
    this.shownDirty = true;
  }

  /**
   * Run this frame's share of queued loads (pumped every frame by main.ts).
   * PERF.5 — retail re-grids on every block change (LScape::update_loadpoint
   * @ 00506cd0 → update_block), so the ring follows the player's block here,
   * not only on main.ts's 96 m terrain-refresh cadence. The centre stays the
   * CHARACTER's block so objects load no later than the ring says; with a
   * `viewer`, HIDING a block has hysteresis (owner distance rule P2, `wantShown`).
   */
  pump(playerBlockX: number, playerBlockY: number, viewer?: LoadViewer | null, policy?: LoadPolicy): void {
    // Owner distance rule P2: with the character's position known, a block is hidden only once the character is
    // SHOW_HYSTERESIS_M past the ring's edge (`wantShown`); the viewer is set first so a recentre already reads it.
    const moved = this.shownDirty || (viewer !== undefined && viewer !== null && (!this.shownViewerSet || viewer.x !== this.shownViewerX || viewer.z !== this.shownViewerZ));
    this.shownDirty = false;
    if (viewer !== undefined && viewer !== null) {
      this.shownViewerX = viewer.x; this.shownViewerZ = viewer.z; this.shownViewerSet = true;
    }
    if (!this.center || this.center.x !== playerBlockX || this.center.y !== playerBlockY) {
      this.recenter(playerBlockX, playerBlockY);
    } else if (moved) {
      // Only a block whose answer changed is touched (setBlockShown re-applies every object's visibility, too much to do per block per frame).
      for (const block of this.blocks.values()) { const w = this.wantShown(block); if (w !== block.shown) this.setBlockShown(block, w); }
    }
    // BUG.scenery-pop-in-order — budgeted loads go nearest-and-ahead first
    // from the player's exact position and facing (blockLoadScore).
    this.scheduler.pump(playerBlockX, playerBlockY, viewer, policy);
  }

  private recenter(cx: number, cy: number): void {
    this.center = { x: cx, y: cy };
    const prefetch = this.prefetchRadius;
    this.scheduler.cancelOutside(cx, cy, prefetch);
    this.scheduler.request(cx, cy, prefetch);
    this.unloadDistant(cx, cy);
    for (const block of this.blocks.values()) this.setBlockShown(block, this.wantShown(block));
    // BUG.scenery-pop-in-order — blocks still waiting for their files that
    // the ring just reached are fetched ahead of everything non-critical.
    for (const key of this.awaitingData) this.promoteIfInRing((key >> 8) & 0xff, key & 0xff);
  }

  /**
   * Owner distance rule P2: should this block's objects be shown now. Loading stays on `inRing` (the character's block +/- the object radius), so
   * nothing loads later than before. SHOWING follows the same ring, but a shown block is HIDDEN only once the character is more than
   * `SHOW_HYSTERESIS_M` past the ring's edge, measured per axis from the character to the block's footprint (Chebyshev): a ring block's footprint
   * distance is at most `objectRadius * 192` m, so a character jittering 47 m over a block line shows and hides nothing. Without a character position
   * (arrivals, tests that pump without a viewer) it is the plain ring. Allocation-free.
   */
  private wantShown(block: ObjectBlock): boolean {
    if (!this.shownViewerSet || !this.hideBand) return this.inRing(block.bx, block.by);
    const r = this.objectRadius * BLOCK_M;
    const x0 = block.bx * BLOCK_M, z0 = block.by * BLOCK_M;
    const x = this.shownViewerX, z = this.shownViewerZ;
    const ex = x < x0 ? x0 - x : x > x0 + BLOCK_M ? x - (x0 + BLOCK_M) : 0;
    const ez = z < z0 ? z0 - z : z > z0 + BLOCK_M ? z - (z0 + BLOCK_M) : 0;
    // In while the footprint is within `r` (a block AHEAD of a character exactly on a line is exactly `r` away and is in the plain ring; the block
    // behind it, also exactly `r` away, is not, and is shown one position early: never later than the plain ring), out only past `r + SHOW_HYSTERESIS_M`.
    return band(block.shown, ex > ez ? ex : ez, r, r + SHOW_HYSTERESIS_M);
  }

  private inRing(bx: number, by: number): boolean {
    if (!this.center) return true;
    const r = this.objectRadius;
    return Math.abs(bx - this.center.x) <= r && Math.abs(by - this.center.y) <= r;
  }

  /** Show / hide a block's objects: the world feed's object signal, per-object meshes and its surface-cell registry entry. */
  private setBlockShown(block: ObjectBlock, shown: boolean): void {
    // DreamWeave collision-first: never shown half-built; the visual job shows it when it ends.
    if (block.visualsPending) return;
    if (block.shown !== shown) {
      block.shown = shown;
      const d = this.deps;
      if (shown) {
        d.objectsShown?.(block.key, true);
        if (block.cellRecord) {
          this.surfaceCellRecord.blocks.set(block.key, block.cellRecord);
          this._surfaceCellGeneration++;
        }
      } else {
        d.objectsShown?.(block.key, false);
        if (this.surfaceCellRecord.blocks.delete(block.key)) this._surfaceCellGeneration++;
      }
    }
    this.applyVisibility(block);
  }

  /** A block's per-object meshes draw only while it is shown AND the landscape is. */
  private applyVisibility(block: ObjectBlock): void {
    if (block.shown && this._landscapeVisible) {
      for (const o of block.suppressed) o.visible = true;
      block.suppressed.clear();
      for (const slot of block.suppressedSlots) slot.visible = true;
      block.suppressedSlots.clear();
    } else {
      if (block.cellRecord) {
        for (const slot of block.cellRecord.meshes.values()) {
          if (slot.visible) {
            slot.visible = false;
            block.suppressedSlots.add(slot);
          }
        }
      }
      for (const o of block.objects) {
        if (o.visible) {
          o.visible = false;
          block.suppressed.add(o);
        }
      }
    }
  }

  /**
   * PERF.3 — build the render meshes of a block's interior cells that are not
   * built yet: the player's current cell + its VisibleCells PVS (main.ts
   * updateSurfaceCellVisibility), the only non-stab cells the surface rule
   * (applySurfaceCellVisibility) can show. Called before the rule is applied
   * in the same frame, so a cell is on screen exactly when it was before.
   * Returns how many meshes were built.
   */
  ensureSurfaceCells(blockKey: number, cellIndices: Iterable<number>): number {
    const block = this.blocks.get(blockKey);
    if (!block?.cellRecord) return 0;
    let built = 0;
    for (const idx of cellIndices) {
      if (idx < 0x0100 || idx >= 0x0100 + block.numCells || block.cellRecord.meshes.has(idx)) continue;
      // DreamWeave collision-first: a pending block's stab cells come from its visual job, never as demand cells.
      if (block.visualsPending && block.cellRecord.stabSet.has(idx)) continue;
      if (!this.buildDemandCellMesh(block, idx)) continue;
      block.demandCells.add(idx);
      built++;
    }
    if (built > 0) this.applyVisibility(block);
    return built;
  }

  /**
   * RELEASE.dat-streaming — a demand cell is built outside the block's
   * tracked steps, so its misses (an Environment, a texture, a static's
   * GfxObj evicted since the block was built) would leave an untextured or
   * half-furnished room until the player left the block. A build that
   * missed is dropped once the files land and the surface rule rebuilds it
   * on the next frame (surfaceCellGeneration).
   */
  private buildDemandCellMesh(block: ObjectBlock, idx: number): boolean {
    const track = this.deps.trackMisses;
    if (!track) return this.buildCellMesh(block, idx);
    const { result: ok, missed, settled } = track(() => this.buildCellMesh(block, idx));
    const mesh = block.cellAnchors.get(idx);
    if (missed) {
      settled.then(() => {
        if (this.blocks.get(block.key) !== block || !block.cellRecord) return;
        const built = block.cellAnchors.get(idx);
        if (built && built === mesh) {
          this.dropCellSlot(block, idx);
          block.demandCells.delete(idx);
          this.dropObject(block, built);
          this.deleteCellCollision(block, idx);
        }
        this._surfaceCellGeneration++;
      }, () => { /* failed fetch: keep what was built */ });
    }
    return ok;
  }

  /**
   * PERF.3 — retire the demand-built cell meshes of every block except
   * `keepBlockKey` (the block whose interior the player is in; -1 = none).
   * Stab cells stay: they draw from outdoors.
   */
  retireSurfaceCells(keepBlockKey: number): number {
    let retired = 0;
    for (const block of this.blocks.values()) {
      if (block.key === keepBlockKey || block.demandCells.size === 0 || !block.cellRecord) continue;
      for (const idx of block.demandCells) {
        const mesh = block.cellAnchors.get(idx);
        if (!mesh) continue;
        this.dropCellSlot(block, idx);
        this.dropObject(block, mesh);
        this.deleteCellCollision(block, idx);
        retired++;
      }
      block.demandCells.clear();
    }
    return retired;
  }

  /**
   * Make each cell's script-anchor group visible exactly when the cell's slot is drawn (the surface rule writes the slot, not the group), so the static script driver's
   * emitter visibility (`effectivelyVisible`) follows the cell: a demand-shown non-stab cell's torch shows, a culled cell's hides. Call it after the surface rule each frame;
   * it allocates nothing (an array walk per block, and only cells that carry anchors are listed).
   */
  syncCellAnchorVisibility(): void { this.blocks.forEach(this.syncBlockAnchors); }
  private readonly syncBlockAnchors = (block: ObjectBlock): void => {
    const links = block.anchorLinks;
    for (let i = 0; i < links.length; i++) { const l = links[i]; if (l.group.visible !== l.slot.visible) l.group.visible = l.slot.visible; }
  };

  /** Drop a retired cell's slot (and its suppression mark) from the record. */
  private dropCellSlot(block: ObjectBlock, idx: number): void {
    const group = block.cellAnchors.get(idx);
    block.cellAnchors.delete(idx);
    const slot = block.cellRecord?.meshes.get(idx);
    if (group) { const at = block.anchorLinks.findIndex((l) => l.group === group); if (at >= 0) block.anchorLinks.splice(at, 1); }
    if (!slot || !block.cellRecord) return;
    block.cellRecord.meshes.delete(idx);
    block.suppressedSlots.delete(slot);
  }

  /**
   * Register one interior cell: its slot in the cell record (hidden until the surface rule shows it) and the group of its statics' script anchors. acgl2 draws the cell
   * from the dats (C3-cl), so no mesh is built; false when the cell's data does not load yet.
   */
  private buildCellMesh(block: ObjectBlock, idx: number): boolean {
    const cellId = ((((block.bx & 0xff) << 24) | ((block.by & 0xff) << 16)) | idx) >>> 0;
    let anchors: AnchorGroup | null = null;
    const records = this.deps.anchorRecords;
    try { anchors = this.deps.envCells.createCellAnchors(cellId, records ? (spec) => records.make(spec) : null); } catch (err) {
      this.deps.warn.warn(`EnvCell 0x${cellId.toString(16)} failed to build`, err);
    }
    if (!anchors) return false;
    const inStabSet = block.cellRecord!.stabSet.has(idx);
    anchors.visible = inStabSet;
    this.deps.staticScripts?.attach(anchors);
    block.objects.push(anchors);
    block.cellAnchors.set(idx, anchors);
    const slot: SurfaceCellSlot = { visible: inStabSet };
    block.cellRecord!.meshes.set(idx, slot);
    if (anchors.anchors.length > 0) block.anchorLinks.push({ slot, group: anchors });
    this.setCellCollision(block, cellId, idx);
    this._cellMeshesBuilt++;
    return true;
  }

  /**
   * Make one script anchor (VISUAL.dat-static-default-scripts: a record at the static's frame, carrying the DefaultScript id for the static script driver) and hand it to the script
   * driver, which starts it on the next sync. Null without anchor records (test fakes).
   */
  private placeScriptAnchor(block: ObjectBlock, spec: StaticAnchorSpec): StaticAnchor | null {
    const d = this.deps;
    if (!d.anchorRecords) return null;
    const anchor = d.anchorRecords.make(spec);
    block.objects.push(anchor);
    d.staticScripts?.attach(anchor);
    return anchor;
  }

  /**
   * A static or scenery piece whose Setup has a DefaultScript and/or a DefaultAnimation (CPhysicsObj::InitDefaults @ 005139d0 plays the script and, for a STATIC object,
   * starts the animation): the script gets its anchor at `pose` (SOUND.scenery-default-scripts, the part-attached emitters ride the part placements the record carries), and the
   * animation's hooks run on a record (StaticAnimationDriver: the anchor's, or a node-less one when only a sound hook has anything to do). Nothing is built to draw: acgl2 draws the
   * object and loops its animation from the dats.
   */
  private placeDefaults(block: ObjectBlock, objId: number, setup: SetupModel | null, pose: ArrayLike<number>, anchorName: string): void {
    const d = this.deps;
    if (!setup) return;
    const animId = setup.defaultAnimation ?? 0;
    const scriptId = setup.defaultScript ?? 0;
    let anchorRecord: ObjectRecord | null = null;
    if (scriptId) {
      const anchor = this.placeScriptAnchor(block, { name: `${anchorName}_${(objId >>> 0).toString(16)}`, setupId: objId, scriptId, setup, pose });
      anchorRecord = anchor ? anchor.rec : null;
    }
    if (animId && d.animations) block.animationHosts.push(d.animations.add({ animId, anchor: anchorRecord, pose, setup }));
  }

  /** Remove one anchor (or cell group) a block owns: its scripts stop and its records go back. */
  private dropObject(block: ObjectBlock, obj: AnchorHolder): void {
    this.deps.staticScripts?.detach(obj);
    if ('anchors' in obj) { for (let i = 0; i < obj.anchors.length; i++) this.deps.anchorRecords?.release(obj.anchors[i]); } else this.deps.anchorRecords?.release(obj);
    block.suppressed.delete(obj);
    const oi = block.objects.indexOf(obj);
    if (oi >= 0) block.objects.splice(oi, 1);
    const ri = block.raycastMeshes.indexOf(obj);
    if (ri >= 0) block.raycastMeshes.splice(ri, 1);
  }

  /** CORE.14.b.1 — see resolveBuildingGatePolys (module level). */
  private resolveBuildingGatePolys(
    building: LandblockInfo['buildings'][number],
    worldOffsetX: number,
    worldOffsetZ: number,
  ): ResolvedBuildingGatePolys {
    return resolveBuildingGatePolys(building, worldOffsetX, worldOffsetZ, this.deps);
  }

  /**
   * REND.landblock-streaming-one-frame — a landblock's objects built as
   * resumable steps: the generator yields after each unit of work (a static
   * object, an interior cell, a building, the scenery), so the streaming
   * scheduler (LandblockLoadScheduler) can spread a row crossing over frames
   * under a time budget. Draining it in one go (loadNow) is the synchronous
   * load — the end state is identical either way.
   */
  *loadSteps(blockX: number, blockY: number, deferVisuals = false): Generator<void, void, void> {
    const d = this.deps;
    const infoId = (((blockX & 0xff) << 24) | ((blockY & 0xff) << 16) | 0xfffe) >>> 0;
    if (this.loadedObjectBlocks.has(infoId)) return;
    this.loadedObjectBlocks.add(infoId);

    const blockKey = keyOf(blockX, blockY);
    const block: ObjectBlock = {
      key: blockKey, bx: blockX, by: blockY, shown: false,
      objects: [], suppressed: new Set(), raycastMeshes: [],
      collisionKeys: [], cellRecord: null, cellAnchors: new Map(), anchorLinks: [], suppressedSlots: new Set(), demandCells: new Set(), numCells: 0, modelsPlaced: 0, animationHosts: [],
    };

    // A block without a LandblockInfo (CLandBlock::lbi_exists == 0) still
    // has its landscape scenery.
    const infoData = d.cellDb.getFileData(infoId);
    let info: LandblockInfo | null = null;
    if (infoData) {
      try { info = new LandblockInfo(new DatReader(infoData)); }
      catch (err) {
        d.warn.warn(`LandblockInfo 0x${infoId.toString(16)} unreadable — block has no statics/buildings`, err);
      }
    }
    if (info) yield* this.loadInfoSteps(block, info, deferVisuals);

    // PERF.5 — the block's landscape scenery rides the same full-detail ring
    // (CLandBlock::init_static_objs → get_land_scenes).
    if (d.buildScenery) {
      try {
        const scenery = d.buildScenery(blockX, blockY);
        if (scenery) {
          // get_land_scenes → makeObject → InitDefaults @ 005139d0: a scenery piece's Setup DefaultScript plays on an anchor at its frame
          // and its DefaultAnimation loops (acgl2 draws and steps it; its hooks run on a record).
          for (const entry of scenery.entries) {
            if (((entry.objId >> 24) & 0xff) !== PortalFileType.Setup) continue;
            this.placeDefaults(block, entry.objId, d.setupModels.loadSetupModel(entry.objId), entry.pose, 'scenery_script');
          }
          block.collisionKeys.push(...scenery.collisionKeys);
        }
      } catch (err) {
        d.warn.warn(`scenery for block 0x${blockKey.toString(16)} failed`, err);
      }
    }

    this.blocks.set(blockKey, block);
    // Files that landed while this block was still building were announced before it was listed: look once more.
    if (block.farPending?.length) this.retryFarInteriors();
    this.loadedBuildingMeshes.set(blockKey, block.raycastMeshes);
    if (deferVisuals) {
      // DreamWeave collision-first: hidden (its per-object meshes suppressed) until the visual job.
      this.applyVisibility(block);
      block.visualsPending = true;
      this.scheduler.requestVisual(blockX, blockY, this.missTracked(blockX, blockY, this.visualSteps(block)));
      return;
    }
    // Joins the pools / surface registry when inside the ring; otherwise
    // stays built but hidden (prefetch / hysteresis band).
    this.setBlockShown(block, this.wantShown(block));
  }

  /**
   * DreamWeave collision-first: a loaded block's deferred render work, one stab cell mesh per step,
   * then the show step. A throwing cell is reported and skipped; the show step runs in a finally, so
   * the block is always shown at the end unless it was unloaded meanwhile (unloadBlock cancels the job).
   */
  private *visualSteps(block: ObjectBlock): Generator<void, void, void> {
    let added = false;
    try {
      for (const idx of block.deferredCells ?? []) {
        if (this.blocks.get(block.key) !== block) return;
        if (!block.cellRecord || block.cellRecord.meshes.has(idx)) continue;
        try {
          if (this.buildCellMesh(block, idx)) added = true;
        } catch (err) {
          this.deps.warn.warn(`EnvCell 0x${((((block.bx & 0xff) << 24) | ((block.by & 0xff) << 16) | idx) >>> 0).toString(16)} failed to build`, err);
        }
        this.applyVisibility(block); // still hidden: the show step reveals the block whole
        yield;
      }
    } finally {
      if (this.blocks.get(block.key) === block && block.visualsPending) {
        block.visualsPending = false;
        block.deferredCells = undefined;
        this.setBlockShown(block, this.wantShown(block));
      }
    }
  }

  /** The LandblockInfo content of one block: statics, interior cells, buildings. */
  private *loadInfoSteps(block: ObjectBlock, info: LandblockInfo, deferVisuals = false): Generator<void, void, void> {
    const d = this.deps;
    const { key: blockKey, bx: blockX, by: blockY } = block;
    block.numCells = info.numCells;
    const bspKeys = block.collisionKeys;

    const worldOffsetX = blockX * 192;
    const worldOffsetZ = blockY * 192;

    // CORE.14.a - landblock statics (wells, fences, carts, furniture): collision runs per object, here; what they look like is acgl2's.
    for (let oi = 0; oi < info.objects.length; oi++) {
      const stab = info.objects[oi];
      if (!stab.id) continue;
      const highByte = (stab.id >> 24) & 0xff;
      const pos = stab.frame.origin;
      const rot = stab.frame.orientation;
      // C3-z: a static builds no mesh (acgl2 draws it from the dats, dreamweave/acgl2/feed.ts, and loops a DefaultAnimation itself). Only what its Setup's InitDefaults
      // needs is made: a transform-only script anchor at its exact DAT frame (VISUAL.holtburg-roof-plank: as ACE's CLandBlock init_static_objs places it, and as collision
      // does), whose emitters ride its record, and the hooks of a DefaultAnimation on a record.
      if (highByte === PortalFileType.Setup) {
        const pose = [worldOffsetX + pos.x, pos.z, worldOffsetZ + pos.y, -rot.x, -rot.z, -rot.y, rot.w, 1];
        this.placeDefaults(block, stab.id, d.setupModels.loadSetupModel(stab.id), pose, 'static_script');
      }
      this._totalModelsPlaced++;
      block.modelsPlaced++;

      // A landblock stab is a static CPhysicsObj: its collision is ACE
      // PhysicsObj.FindObjCollisions' rule (ObjectCollision.ts) — part BSPs
      // (each part at its placement frame, like the building loop below),
      // else the Setup's CylSpheres, else its Spheres, else none.
      const stabModel = d.objectPhysics(stab.id);
      if (stabModel) {
        try {
          bspKeys.push(...addObjectCollision(
            d.collision, (kind, i) => collisionKey.landblockStatic(blockKey, oi, kind, i), stabModel,
            { x: pos.x, y: pos.y, z: pos.z }, { w: rot.w, x: rot.x, y: rot.y, z: rot.z }, 1,
            worldOffsetX, worldOffsetZ,
          ));
        } catch (err) {
          d.warn.warn(`static 0x${(stab.id >>> 0).toString(16)} collision in block 0x${blockKey.toString(16)} failed`, err);
        }
      }
      yield;
    }

    // Interior cells. CORE.14.b — outdoors, only the cells the landblock's
    // building portals reference (CLandBlock::init_buildings builds its
    // stablist exclusively from CBldPortal otherCellId + stabList — the
    // through-the-door visible set) can draw; deeper rooms and under-terrain
    // dungeon complexes sharing the landblock draw only when the player is
    // inside (current cell + VisibleCells PVS, retail CObjCell::draw_visible,
    // main.ts updateSurfaceCellVisibility). PERF.3 — so only the stab cells'
    // render meshes are built here; the rest are built on PVS demand
    // (ensureSurfaceCells). Collision (cell BSP + cell statics) registers for
    // every cell a walking player can reach from those doorways.
    const prefix = (((blockX & 0xff) << 24) | ((blockY & 0xff) << 16)) >>> 0;
    const stabSet = collectBuildingStabCells(info.buildings, info.numCells);
    if (info.numCells > 0) {
      // CORE.14.b.1 — per-portal doorway gates, built for EVERY building
      // (even ones whose exterior mesh later fails to load) so no portal's
      // stab cells are orphaned. Union of gate cells === stabSet.
      const blockGates: BuildingGate[] = [];
      const lodChainFor = d.degradeLod.chainFor;
      const farDeps = lodChainFor
        ? { setupModels: d.setupModels, models: d.models, chainFor: (id: number) => lodChainFor.call(d.degradeLod, id) }
        : null;
      for (let buildingIndex = 0; buildingIndex < info.buildings.length; buildingIndex++) {
        const building = info.buildings[buildingIndex];
        const resolved = this.resolveBuildingGatePolys(building, worldOffsetX, worldOffsetZ);
        // DreamWeave perf (retail gap 7): the far-interior record, shared by this building's gates (null leaves them unlimited).
        const missEpoch = datMissEpoch();
        const interiorLod = farDeps && !resolved.allIncomplete
          ? resolveBuildingInteriorLod(building, worldOffsetX, worldOffsetZ, farDeps)
          : null;
        // The doorway punch is no longer a mesh made here (acgl2 draws it from the dats): the gates carry a punch RECORD instead - its world triangles, shown while the gate is open -
        // which the outdoor doorway cull (world-geom doorwayCull.ts) reads, and which makes `punchComplete` true for a gate whose every polygon resolved.
        const doorGates = buildingDoorGates(building, resolved, info.numCells, (_portalIndex, polys) => makeGatePunch(polys));
        // The hidden-doorway rule's key (world-geom gateQuery.ts): acgl2's WorldLoader builds the same key for this portal's doorway polygons (same landblock, same list index, same portal index).
        for (const gate of doorGates) if (gate.portalIndex !== undefined) { const k = gateKeyOfLandblockId(prefix, buildingIndex, gate.portalIndex); if (k !== -1) gate.queryKey = k; }
        if (interiorLod) for (const gate of doorGates) gate.interiorLod = interiorLod;
        else if (farDeps && !resolved.allIncomplete && !noDatMissSince(missEpoch) && doorGates.length > 0) {
          // A file missed while the record was read (streamed DATs): try again when files land, instead of leaving the doorways unlimited for the block's life.
          (block.farPending ??= []).push({ building, gates: doorGates, worldOffsetX, worldOffsetZ });
          this.farArrival ??= onDatMissResolved(() => this.retryFarInteriors());
        }
        blockGates.push(...doorGates);
      }
      block.cellRecord = { meshes: new Map(), stabSet, gates: blockGates };

      const envCache = new Map<number, Pick<EnvCell, 'staticObjects' | 'cellPortals'> | null>();
      const envOf = (idx: number): Pick<EnvCell, 'staticObjects' | 'cellPortals'> | null => {
        let env = envCache.get(idx);
        if (env === undefined) {
          try { env = d.envCells.loadEnvCell((prefix | idx) >>> 0); } catch (err) {
            env = null;
            d.warn.warn(`EnvCell 0x${((prefix | idx) >>> 0).toString(16)} unreadable`, err);
          }
          envCache.set(idx, env);
        }
        return env;
      };
      const walkable = collectWalkableCells(stabSet, info.numCells, idx => envOf(idx)?.cellPortals);
      for (const idx of [...walkable].sort((a, b) => a - b)) {
        const cellId = (prefix | idx) >>> 0;
        if (stabSet.has(idx)) {
          if (deferVisuals) (block.deferredCells ??= []).push(idx); // DreamWeave collision-first: visualSteps
          else this.buildCellMesh(block, idx);
        }
        try {
          // Register cell BSP with outdoor collision for floor detection (stairs in surface buildings)
          const collData = d.envCells.getCellCollisionData(cellId);
          if (collData) {
            d.collision.addCell(cellId, collData.cellStruct, collData.position, collData.outsidePortalPolygonIds, collData.neighborCellIds);
            bspKeys.push(cellId);
          }
          // Also register interior cell static objects (furniture, columns, etc.)
          // so the player cannot clip through them when inside a surface building
          // — the same FindObjCollisions rule as every other static object.
          const envCell = envOf(idx);
          if (envCell) {
            for (let si = 0; si < envCell.staticObjects.length; si++) {
              const stab = envCell.staticObjects[si];
              const model = d.objectPhysics(stab.id);
              if (!model) continue;
              try {
                bspKeys.push(...addObjectCollision(
                  d.collision, (kind, i) => collisionKey.cellStatic(cellId, si, kind, i), model,
                  stab.frame.origin, stab.frame.orientation, 1, worldOffsetX, worldOffsetZ,
                ));
              } catch (err) {
                d.warn.warn(`cell static 0x${(stab.id >>> 0).toString(16)} collision in 0x${cellId.toString(16)} failed`, err);
              }
            }
          }
        } catch (err) {
          d.warn.warn(`EnvCell 0x${cellId.toString(16)} failed to build`, err);
        }
        yield;
      }
    }

    // C3-sc - building exteriors build no three mesh (acgl2 draws the shells from the dats). What the shell still gives the host is its footprint
    // (the walk-in gate and the isIndoors state, `buildingShells`) and its camera-ray parts (the C8a collision record), both from the parts
    // CollisionPartBuilder makes of the textured faces the building pass draws.
    const buildingCollision: CollisionPart[] = [];
    for (let bi = 0; bi < info.buildings.length; bi++) {
      const building = info.buildings[bi];
      if (!building.modelId) continue;
      const pos = building.frame.origin;
      const rot = building.frame.orientation;
      let parts: CollisionPart[] = [];
      if (d.collisionBuild) {
        parts = d.collisionBuild.buildingParts(building.modelId, worldOffsetX, worldOffsetZ, pos, rot);
        buildingCollision.push(...parts);
      }
      const shellBox = shellBoundsOf(parts);

      // Add building exterior's GfxObj physics BSPs to outdoor collision
      // (BuildingObj.find_building_collisions); part frames are composed
      // exactly like every other static object (ObjectCollision.addObjectCollision).
      const bldgModel = d.objectPhysics(building.modelId);
      if (bldgModel) {
        try {
          bspKeys.push(...addObjectCollision(
            d.collision, (kind, i) => collisionKey.building(blockKey, bi, kind, i), bldgModel,
            { x: pos.x, y: pos.y, z: pos.z }, { w: rot.w, x: rot.x, y: rot.y, z: rot.z }, 1,
            worldOffsetX, worldOffsetZ, { building: true },
          ));
        } catch (err) {
          d.warn.warn(`building 0x${(building.modelId >>> 0).toString(16)} collision in block 0x${blockKey.toString(16)} failed`, err);
        }
      }

      // Track the building footprint for the walk-in gate + isIndoors HUD
      // state (the bbox only gates when the containment scan needs to run).
      if (shellBox) {
        // Expanded bbox for hysteresis: slightly larger for "enter" detection,
        // actual bbox for "exit" detection. Prevents flickering at boundaries.
        const enterBbox: ShellBox = { min: { x: shellBox.min.x - 1.5, y: shellBox.min.y, z: shellBox.min.z - 1.5 }, max: { x: shellBox.max.x + 1.5, y: shellBox.max.y, z: shellBox.max.z + 1.5 } };
        this.buildingShells.push({ blockKey, bbox: shellBox, enterBbox, wasInside: false });
      }
      this._totalModelsPlaced++;
      block.modelsPlaced++;
      yield;
    }
    if (d.collisionBuild) d.collision.collisionParts.setGroup(blockKey, collisionGroupKey(COLLISION_BUILDING, blockKey), buildingCollision);
  }

  /** File one interior cell's render geometry (and its statics) for the camera ray, replacing what the cell held. */
  private setCellCollision(block: ObjectBlock, cellId: number, idx: number): void {
    const build = this.deps.collisionBuild;
    if (!build) return;
    let parts: CellCollisionParts | null = null;
    try { parts = build.cellParts(cellId); } catch (err) { this.deps.warn.warn(`EnvCell 0x${cellId.toString(16)} collision parts failed`, err); }
    const rec = this.deps.collision.collisionParts;
    rec.setGroup(block.key, collisionGroupKey(COLLISION_CELL, block.key, idx), parts?.geometry ? [parts.geometry] : []);
    rec.setGroup(block.key, collisionGroupKey(COLLISION_STATIC, block.key, idx), parts?.statics ?? []);
  }

  private deleteCellCollision(block: ObjectBlock, idx: number): void {
    if (!this.deps.collisionBuild) return;
    const rec = this.deps.collision.collisionParts;
    rec.deleteGroup(block.key, collisionGroupKey(COLLISION_CELL, block.key, idx));
    rec.deleteGroup(block.key, collisionGroupKey(COLLISION_STATIC, block.key, idx));
  }

  /** Blocks unloaded so far (PERF.browser-memory-crash — the resource sweep runs after unloads). */
  unloadedBlockCount = 0;

  /** Unload objects from landblocks beyond the unload radius. */
  unloadDistant(centerBlockX: number, centerBlockY: number): void {
    const r = this.unloadRadius;
    for (const [blockKey, block] of this.blocks) {
      if (Math.abs(block.bx - centerBlockX) <= r && Math.abs(block.by - centerBlockY) <= r) continue;
      this.unloadBlock(blockKey, block);
    }
  }

  /** The arrival listener of the far-interior retry (null until a building's record is pending). */
  private farArrival: (() => void) | null = null;

  /**
   * DreamWeave perf (retail gap 7): re-resolve the far-interior records that were pending a streamed-DAT file. A building
   * whose files are all resident now gets its record (its gates then follow the rule); one that missed again stays pending.
   */
  private retryFarInteriors(): void {
    const d = this.deps;
    const lodChainFor = d.degradeLod.chainFor;
    let pending = 0;
    for (const block of this.blocks.values()) {
      const list = block.farPending;
      if (!list || list.length === 0) continue;
      if (!lodChainFor) { block.farPending = undefined; continue; }
      const farDeps = { setupModels: d.setupModels, models: d.models, chainFor: (id: number) => lodChainFor.call(d.degradeLod, id) };
      const keep: typeof list = [];
      for (const p of list) {
        const e = datMissEpoch();
        const lod = resolveBuildingInteriorLod(p.building, p.worldOffsetX, p.worldOffsetZ, farDeps);
        if (lod) { for (const g of p.gates) g.interiorLod = lod; }
        else if (!noDatMissSince(e)) keep.push(p);
      }
      block.farPending = keep.length ? keep : undefined;
      pending += keep.length;
    }
    if (pending === 0) this.releaseFarArrival();
  }

  /** Drop the far-interior arrival listener (a no-op when it is not held). */
  private releaseFarArrival(): void {
    if (this.farArrival) { this.farArrival(); this.farArrival = null; }
  }

  /** The streamer's teardown: releases the streamed-DAT arrival listener the far-interior retry holds. */
  dispose(): void {
    this.releaseFarArrival();
  }

  /** Retire one loaded block: its objects, shells, collision and raycast meshes. */
  private unloadBlock(blockKey: number, block: ObjectBlock): void {
    const d = this.deps;
    if (block.visualsPending) {
      // DreamWeave collision-first: the visual job dies with the block.
      block.visualsPending = false;
      this.scheduler.cancelVisual(block.bx, block.by);
    }
    this.setBlockShown(block, false);
    for (const obj of [...block.objects]) this.dropObject(block, obj);
    for (const id of block.animationHosts) d.animations?.remove(id);
    block.animationHosts.length = 0;
    // Remove tracked building shells for this block (pooled shells have
    // no live exterior mesh, so retire by owning block key).
    for (let i = this.buildingShells.length - 1; i >= 0; i--) {
      if (this.buildingShells[i].blockKey === blockKey) this.buildingShells.splice(i, 1);
    }
    // Every collision key the block registered (statics, cells, buildings, scenery).
    for (const key of block.collisionKeys) d.collision.removeKey(key);
    this.blocks.delete(blockKey);
    // The far-interior retry listens only while some loaded block has a record pending: the last such block going away ends it.
    if (block.farPending?.length && ![...this.blocks.values()].some((b) => b.farPending?.length)) this.releaseFarArrival();
    this.unloadedBlockCount++;
    this.loadedBuildingMeshes.delete(blockKey);
    d.collisionBuild && d.collision.collisionParts.deleteBlock(blockKey);
    this.loadedObjectBlocks.delete((((block.bx & 0xff) << 24) | ((block.by & 0xff) << 16) | 0xfffe) >>> 0);
  }
}

/**
 * The ring's readings for window.__ac.contentSize: collision keys of the ring's blocks only, and how many ring blocks are loaded.
 * Both null with no ring (null or empty): the perf tools skip a row a side does not measure.
 */
export function ringContentReadings(
  ring: ReadonlySet<number> | null,
  streamer: Pick<LandblockObjectStreamer, 'collisionKeysIn' | 'blocksLoadedIn'>,
): { ringCollisionKeys: number | null; ringBlocksLoaded: number | null } {
  if (!ring || ring.size === 0) return { ringCollisionKeys: null, ringBlocksLoaded: null };
  return { ringCollisionKeys: streamer.collisionKeysIn(ring), ringBlocksLoaded: streamer.blocksLoadedIn(ring) };
}
