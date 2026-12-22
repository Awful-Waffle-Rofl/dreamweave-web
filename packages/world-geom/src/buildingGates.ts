/**
 * CORE.14.b — the landblock's outdoor-visible interior-cell set.
 *
 * Retail never draws a landblock's EnvCells just because the viewer is in
 * the landblock. While the viewer is outdoors, the only interior cells a
 * landblock draws are the ones its building portals reference:
 * CLandBlock::init_buildings builds the block's stablist exclusively from
 * CBuildingObj::add_to_stablist → per-portal CBldPortal::add_to_stablist
 * (dedup'd union of each portal's stab_list — the DAT-precomputed set of
 * cells visible through that doorway/window), and
 * CLandBlock::grab_visible_cells loads exactly that list
 * (CEnvCell::grab_visible). All decompiled-EoL-client citations; ACE
 * mirrors the data in ACE.DatLoader/Entity/CBldPortal.cs.
 *
 * Cells no building references — deeper rooms and under-terrain dungeon
 * complexes sharing the landblock — are drawn only when the viewer is
 * inside: current cell + its VisibleCells PVS (CObjCell::draw_visible),
 * which the renderer applies per-frame elsewhere.
 */

import type { DegradeChain } from './degrade.js';
import { makeGatePortalPoly, type GatePlane, type GatePortalPoly, type Vec3Like } from './gatePortalPoly.js';
import { gateQueryStats } from './gateQuery.js';

/** Minimal shape of a building as parsed from LandblockInfo (BuildInfo). */
export interface BuildingPortalRef {
  portals: {
    otherCellId: number;
    stabList: number[];
  }[];
}

/** Interior cell indices are 0x0100..0xFFFD within a landblock (0xFFFE =
 *  LandblockInfo, 0xFFFF = terrain; 0x0000-0x00FF = outdoor land cells). */
function isInteriorIndex(idx: number, numCells: number): boolean {
  return idx >= 0x0100 && idx < 0x0100 + numCells;
}

/**
 * Union of every building portal's stab list (plus the portal's own
 * otherCellId — the doorway room itself), filtered to valid interior
 * indices. This is the retail CLandBlock stablist: the set of interior
 * cells this landblock renders while the viewer is outdoors.
 */
export function collectBuildingStabCells(
  buildings: BuildingPortalRef[],
  numCells: number,
): Set<number> {
  const stabSet = new Set<number>();
  for (const building of buildings) {
    for (const portal of building.portals) {
      if (isInteriorIndex(portal.otherCellId, numCells)) stabSet.add(portal.otherCellId);
      for (const stab of portal.stabList) {
        if (isInteriorIndex(stab, numCells)) stabSet.add(stab);
      }
    }
  }
  return stabSet;
}

/**
 * PERF.3 — the interior cells a player walking in from outdoors can reach:
 * the portal-graph closure (EnvCell CellPortals' otherCellId, same block) of
 * the building-portal cells. Retail enters an interior from a land cell only
 * through a building (CSortCell::find_transit_cells → CBuildingObj::
 * find_building_transit_cells, each CBldPortal's other cell; ACE Physics/
 * Common/SortCell.cs:33-42, BuildingObj.cs:54-71), then moves cell to cell
 * through CellPortals (CEnvCell::find_transit_cells; ACE EnvCell.cs:311-)
 * — a portal whose otherCellId is 0xFFFF leads back outside. A cell outside this closure (an
 * under-terrain dungeon reached only by a portal/teleport) can never hold an
 * outdoor-walking player, so its collision is not needed on the surface;
 * teleporting into it runs the dungeon path's own collision instead.
 *
 * @param seeds      interior cell indices entered from outdoors (the stab set)
 * @param portalsOf  a cell's CellPortals (null when the cell is unreadable)
 */
export function collectWalkableCells(
  seeds: Iterable<number>,
  numCells: number,
  portalsOf: (cellIndex: number) => readonly { otherCellId: number }[] | null | undefined,
): Set<number> {
  const out = new Set<number>();
  const queue: number[] = [];
  for (const s of seeds) {
    if (isInteriorIndex(s, numCells) && !out.has(s)) { out.add(s); queue.push(s); }
  }
  while (queue.length > 0) {
    const idx = queue.pop()!;
    for (const portal of portalsOf(idx) ?? []) {
      const next = portal.otherCellId;
      if (isInteriorIndex(next, numCells) && !out.has(next)) { out.add(next); queue.push(next); }
    }
  }
  return out;
}

// ── CORE.14.b.1 — per-portal frustum/plane gating ─────────────────────────
//
// Retail refines the stab-list rule per frame: a building portal's stab
// cells draw only while its doorway POLYGON is on screen. PView::DrawPortal
// (decompiled EoL client @ 005a5ab0) maps each CPortalPoly in the building
// model's drawing BSP to outdoor_portal_list[portal_index] (the building's
// CBldPortal), and PView::ConstructView(CBldPortal*, CPolygon*) @ 005a59a0
// (1) sidedness-tests the viewer against the polygon plane — portal_side==0
// requires POSITIVE, else NEGATIVE; portal_side = (~flags>>1)&1 per
// CBldPortal::UnPack @ 0053bc40, so flags bit 0x2 SET is portal_side 0 (POSITIVE
// side) and CLEAR is portal_side 1 (NEGATIVE side) —
// and (2) clips the polygon against the view frustum; a fully clipped or
// wrong-side portal draws zero interior cells. We reproduce that as a
// conservative superset: bounding-sphere-vs-frustum instead of exact
// polygon clipping, in-plane viewers pass, and a portal with no resolved
// polygon stays always open — never hiding a cell retail would draw.

// The gate polygon types and makeGatePortalPoly are three-free and live in @ac/world-geom (the portal flood there needs them);
// they stay importable from here.
export type Vec3 = Vec3Like;
export type { GatePlane, GatePortalPoly };
export { makeGatePortalPoly };

/** One CBldPortal's gate: the cells it opens + its doorway polygon(s). */
export interface BuildingGate {
  /** interior cell indices (otherCellId + stabList, range-filtered) */
  cells: number[];
  /** doorway polys; empty → gate always open (no geometry resolved) */
  polys: GatePortalPoly[];
  /**
   * The cells that open directly onto the doorway (the portal's otherCellId, range-filtered; a subset of `cells`). The closed-door rule (closedDoorGates.ts) keeps these and drops
   * the rest of `cells`. Absent: the gate has no entry record and a closed door never narrows it.
   */
  entryCells?: number[];
  /**
   * VISUAL.landblock-statics-missing-vs-retail — the portal-poly punch
   * (world/PortalPunch.ts) retail draws whenever ConstructView draws this
   * portal: shown exactly while the gate is open.
   */
  punch?: { visible: boolean; tris?: Float64Array | null } | null;
  /**
   * BUG.cell-floor-terrain-fight - the punch covers every doorway polygon of
   * this portal, so its stab cells can be held to the punched pixels
   * (cellClip below). False when a polygon is unresolved (no polys: the gate
   * is always open) or skipped by DrawPortalPolyInternal's edge guard
   * (retailPortalPunchDrawn): the cells reached through it draw unclipped.
   */
  punchComplete?: boolean;
  /**
   * The building's far-interior record (see BuildingInteriorLod): shared by every gate of one building. Absent
   * (null / undefined) leaves the gate to the side + frustum test alone.
   */
  interiorLod?: BuildingInteriorLod | null;
  /** This gate's portal index in its building's CBldPortal list (buildBuildingGates sets it; a gate drops out of the list when it opens no cell, so it is not the array index). */
  portalIndex?: number;
  /**
   * The hidden-doorway rule's key (gateQuery.ts): block key, building index in the landblock's list and portal index packed into one int, the same int acgl2 files its
   * doorway probe under (WorldLoader `buildingGateKey`). Absent: the gate is never judged by it.
   */
  queryKey?: number;
}

/**
 * Retail draws a building's interior from outside only through the doorway polygons of the building part's
 * CURRENT degrade level: RenderDeviceD3D::DrawBuilding @ 0059f2a0 refreshes part 0's level
 * (CPhysicsPart::UpdateViewerDistance @ 0050e030: the viewer's 3-D distance to part 0's sort centre, over
 * gfxobj_scale.z, through GfxObjDegradeInfo::get_degrade @ 0051e4b0), then CPhysicsPart::Draw(part 0, portals
 * only) walks THAT level's drawing BSP (RenderDeviceD3D::DrawMeshInternal @ 0059f360 ->
 * BSPTREE::build_draw_portals_only -> BSPPORTAL::portal_draw_portals_only @ 0053d870 -> PView::DrawPortal
 * @ 005a5ab0, the only place a building portal adds its stab cells). A level whose BSP has no portal node
 * (most lower levels: 91% of the world's portal buildings) draws no doorway, so no interior cell, furniture or
 * punch; a null level draws no building at all. Data-driven per building: a building whose lower levels keep
 * their portal nodes keeps its interior at those distances.
 */
export interface BuildingInteriorLod {
  /** Part 0's level-0 sort centre in AC world coordinates (x east, y north, z up). */
  cx: number;
  cy: number;
  cz: number;
  /** 1 / part 0's gfxobj_scale.z: get_degrade sees the distance divided by it. */
  invScale: number;
  /** Per degrade level: does gfxobj[level]'s drawing BSP hold a portal node (INVALID levels: false). */
  levelHasPortals: readonly boolean[];
  /** Part 0's degrade chain, handed back to SurfaceView.interiorLevel. */
  chain: DegradeChain;
  /** The last pass's answer, so the building's several gates share one level pick per pass (memoShown in applySurfaceCellVisibility). */
  memoPass?: number;
  memoShown?: boolean;
}

/** Camera view for gating, in AC world coordinates. */
export interface SurfaceView {
  /**
   * Positions tested against the portal plane — pass if ANY is on the
   * enterable side. Retail tests only the render viewpoint (the camera), and
   * main.ts passes only the camera: BUG.doorway-pvs-over-terrain — the
   * player as a second viewpoint opened a doorway's gate and punch from its
   * closed side while the camera trailed through it (the punch erased the
   * terrain's depth and road overlays seen out of the door). A camera inside
   * a building cell is drawn from that cell instead (the indoor view record, records/cellVisibility.ts).
   */
  viewpoints: Vec3[];
  /** frustum planes, inward normals: n·p + d >= 0 inside */
  frustum: GatePlane[];
  /**
   * The far-interior rule (BuildingInteriorLod): the degrade level a part's chain takes at a viewer distance
   * (DegradeLod.levelFor: same prefs, bias, force level and disable switch as every part's degrade). Absent
   * leaves the rule off: a doorway's cells draw at any distance.
   */
  interiorLevel?: (chain: DegradeChain, distance: number) => number;
  /**
   * The point the far-interior rule measures its distance from, AC world coordinates: the character, when the distance anchor is placed (`gateDistanceOrigin`). Only the DISTANCE moves to it;
   * which side of a doorway a viewpoint is on, and the frustum, stay the camera's (`viewpoints`). Absent (no anchor: before login, Map View): the camera, as before.
   */
  distanceOrigin?: Vec3;
  /**
   * The level pick the far-interior rule uses with `distanceOrigin`: `interiorLevel` with a band (`DegradeLod.levelForBanded`): `distance` is already divided by the part's scale, `invScale` is
   * that 1 / scale, `prevLevel` the level the building last had (NaN: none). Absent: `distanceOrigin` is ignored and the camera decides, as before.
   */
  interiorLevelBanded?: (chain: DegradeChain, distance: number, invScale: number, prevLevel: number) => number;
  /**
   * The degrade level the building's exterior shell (part 0) last settled on, from the renderer's own band history (acgl2 `World.shellLevelOf`), by the doorway key base of the building
   * (the key of its portal 0); 255 or more: the shell has no history yet. With `distanceOrigin`, the doorway takes THIS as the band's previous level instead of keeping a history of its own:
   * the shell's level moves on every frame the part is in view, the doorway's only on frames its gate is open, so two histories drift apart inside the band and leave a punch on a hidden shell.
   */
  shellLevel?: (shellKey: number) => number;
  /**
   * The closed-door rule (closedDoorGates.ts DoorTracker.blocked): gates whose doorway is filled by closed, opaque doors. A blocked gate still opens (its punch shows, the door draws) but
   * contributes only its `entryCells`. Absent leaves the rule off.
   */
  closedDoorGates?: ReadonlySet<object>;
  /**
   * The hidden-doorway rule (gateQuery.ts): true = the gate's doorway drew no samples last frame, so it stays closed this frame. Absent leaves the rule off. It runs after
   * the side, frustum and far-interior tests and is asked only for a gate that carries a `queryKey`.
   */
  gateHidden?: (queryKey: number) => boolean;
}

/** The last applySurfaceCellVisibility's doorway gates: `gates` open by side and frustum, of which `closedGates` (and their `closedCells`) the far-interior rule closed (always 0 with the rule off). Debug / ablation control. */
export const interiorLodStats = { gates: 0, closedGates: 0, closedCells: 0 };

/** The last applySurfaceCellVisibility's closed-door rule: `narrowedGates` open gates narrowed to their entry cells, `droppedCells` the cells that stayed shut because of it (a cell another open gate of the block reaches is not counted). */
export const closedDoorStats = { narrowedGates: 0, droppedCells: 0 };

/**
 * Whether a building's current degrade level keeps its doorway polygons (true when the rule is off, the gate
 * carries no record, or the view has no viewpoint). The viewpoint is the camera, as retail's viewer_pos; the DISTANCE is measured from `view.distanceOrigin` (the character, with a band, see
 * `selectDegradeLevelBandedIn`) when the host sets it, because the doorway side and the frustum need the eye but a distance threshold must not move when the camera swings on its boom.
 */
/** One count per applySurfaceCellVisibility pass: a record's memo is valid only inside the pass that made it. */
let interiorLodPass = 0;

export function interiorLodShown(lod: BuildingInteriorLod | null | undefined, view: SurfaceView, shellKey = -1): boolean {
  const pick = view.interiorLevel;
  if (!lod || !pick) return true;
  const origin = view.distanceOrigin, banded = view.interiorLevelBanded;
  const vp = origin !== undefined && banded !== undefined ? origin : view.viewpoints[0];
  if (!vp) return true;
  const dx = lod.cx - vp.x, dy = lod.cy - vp.y, dz = lod.cz - vp.z;
  // The sum runs in the pool's order (three x, three y = AC z, three z = AC y): the building exterior's pick
  // (SceneryInstancePool.selectLevel, partDistanceOnly) is then the same double, so the two never straddle a threshold.
  const distance = Math.sqrt(dx * dx + dz * dz + dy * dy) * lod.invScale;
  // From the character (the exterior shell's measure, acgl2 World.bandedLevel): the same band, so the doorway and the shell are one level. The plain pick keeps the history current for an anchor that appears later.
  let prev = NaN;
  if (vp === origin && shellKey !== -1 && view.shellLevel !== undefined) { const s = view.shellLevel(shellKey); if (s < 255) prev = s; } // the shell's level is the history; none yet: the plain level
  const level = vp === origin && banded !== undefined ? banded(lod.chain, distance, lod.invScale, prev) : pick(lod.chain, distance);
  return lod.levelHasPortals[level] === true;
}

/** interiorLodShown, once per record per pass: a building's gates share the record (and the viewer), so they share the answer. */
function interiorLodShownOncePerPass(lod: BuildingInteriorLod | null | undefined, view: SurfaceView, shellKey: number): boolean {
  if (!lod) return true;
  if (lod.memoPass === interiorLodPass) return lod.memoShown === true;
  const shown = interiorLodShown(lod, view, shellKey);
  lod.memoPass = interiorLodPass; lod.memoShown = shown;
  return shown;
}

/** Client F_EPSILON — in-plane viewers PASS (conservative superset). */
const PLANE_EPSILON = 0.0002;

interface PortalPolyRef {
  portalIndex: number;
  polygonId: number;
}

/**
 * Collect every portal-poly reference from a drawing BSP ("PORT" nodes'
 * inPortals) — the retail CPortalPoly list for a building model part.
 */
export function collectDrawingPortalPolys(
  node: {
    type?: string;
    posNode?: unknown;
    negNode?: unknown;
    inPortals?: PortalPolyRef[];
  } | null | undefined,
): PortalPolyRef[] {
  const out: PortalPolyRef[] = [];
  const walk = (n: typeof node): void => {
    if (!n) return;
    if (n.inPortals) out.push(...n.inPortals);
    walk(n.posNode as typeof node);
    walk(n.negNode as typeof node);
  };
  walk(node);
  return out;
}

/**
 * Per-CBldPortal gates for one building. polysByPortal maps a portal's
 * index in `portals` to its world-space doorway polygon vertex lists
 * (usually one; the caller resolved them from the model's drawing BSP).
 * A portal with no resolvable polygon gets an always-open gate.
 */
export function buildBuildingGates(
  portals: { flags: number; otherCellId: number; stabList: number[] }[],
  polysByPortal: Map<number, Vec3[][]>,
  numCells: number,
  makePunch?: (portalIndex: number) => { visible: boolean } | null,
  /**
   * How many of the portal's doorway polygons the punch draws (retailPortalPunchDrawn); negative when the
   * polygon walk lost one of them (LandblockObjectStreamer.buildingDoorGates), which leaves the punch incomplete.
   */
  punchedPolyCount?: (portalIndex: number) => number,
): BuildingGate[] {
  const gates: BuildingGate[] = [];
  for (let i = 0; i < portals.length; i++) {
    const portal = portals[i];
    const cellSet = new Set<number>();
    if (isInteriorIndex(portal.otherCellId, numCells)) cellSet.add(portal.otherCellId);
    for (const stab of portal.stabList) {
      if (isInteriorIndex(stab, numCells)) cellSet.add(stab);
    }
    if (cellSet.size === 0) continue;
    const polys: GatePortalPoly[] = [];
    for (const verts of polysByPortal.get(i) ?? []) {
      const poly = makeGatePortalPoly(verts, portal.flags);
      if (poly) polys.push(poly);
    }
    const punch = makePunch?.(i) ?? null;
    const resolved = polysByPortal.get(i)?.length ?? 0;
    const punchComplete = punch !== null && polys.length > 0 && polys.length === resolved
      && (punchedPolyCount?.(i) ?? 0) === resolved;
    const entryCells = isInteriorIndex(portal.otherCellId, numCells) ? [portal.otherCellId] : [];
    gates.push({ cells: [...cellSet], entryCells, polys, punch, punchComplete, portalIndex: i });
  }
  return gates;
}

/**
 * Retail ConstructView(CBldPortal*, CPolygon*) as a conservative predicate:
 * open iff some doorway poly has a viewpoint on its enterable side AND its
 * bounding sphere touches the frustum. No polys → always open.
 */
export function gateOpen(gate: BuildingGate, view: SurfaceView): boolean {
  if (gate.polys.length === 0) return true;
  outer: for (const poly of gate.polys) {
    const { nx, ny, nz, d } = poly.plane;
    let enterable = false;
    for (const vp of view.viewpoints) {
      const dist = nx * vp.x + ny * vp.y + nz * vp.z + d;
      if (poly.requirePositive ? dist >= -PLANE_EPSILON : dist <= PLANE_EPSILON) {
        enterable = true;
        break;
      }
    }
    if (!enterable) continue;
    const c = poly.center;
    for (const fp of view.frustum) {
      if (fp.nx * c.x + fp.ny * c.y + fp.nz * c.z + fp.d < -poly.radius) continue outer;
    }
    return true;
  }
  return false;
}

/** One loaded landblock's interior meshes + its outdoor-visible stab set. */
export interface SurfaceCellBlock<M extends { visible: boolean } = { visible: boolean }> {
  /** interior cell index (0x0100+) → cell render mesh */
  meshes: Map<number, M>;
  /** building-portal stab list — the outdoor-visible cell set */
  stabSet: Set<number>;
  /**
   * CORE.14.b.1 — per-portal gates (union of cells === stabSet). When
   * present and a view is supplied, the outdoor rule narrows to the gates
   * whose doorway polygon is on screen; otherwise the full stab set draws.
   */
  gates?: BuildingGate[];
}

/**
 * Apply the retail surface interior draw rule to every registered block:
 * a cell renders iff it is in its block's building-portal stab set
 * (outdoor rule), or the viewer stands in that block and the cell is the
 * viewer's cell / in its VisibleCells PVS (indoor rule,
 * CObjCell::draw_visible).
 *
 * @param registry        blockKey ((blockX<<8)|blockY) → block cells
 * @param playerBlockKey  blockKey of the viewer's current cell, or -1 outdoors
 * @param pvs             viewer's current cell index + its VisibleCells
 *                        (interior indices); ignored when playerBlockKey is -1
 * @param view            camera viewpoint + frustum (AC world coords) for
 *                        per-portal gating (CORE.14.b.1); omitted → the
 *                        whole stab set draws (pre-gating behavior)
 */
/** applySurfaceCellVisibility's per-block scratch (it runs every frame; cleared per block, never reallocated). */
const scratchOpenCells = new Set<number>();
const scratchNarrowed: BuildingGate[] = [];
const scratchDropped = new Set<number>();

export function applySurfaceCellVisibility<M extends { visible: boolean }>(
  registry: Map<number, SurfaceCellBlock<M>>,
  playerBlockKey: number,
  pvs: Set<number>,
  view?: SurfaceView,
): void {
  const openCells = scratchOpenCells;
  interiorLodPass++;
  interiorLodStats.gates = 0; interiorLodStats.closedGates = 0; interiorLodStats.closedCells = 0;
  closedDoorStats.narrowedGates = 0; closedDoorStats.droppedCells = 0;
  gateQueryStats.closedGates = 0; gateQueryStats.closedCells = 0;
  for (const [blockKey, block] of registry) {
    const inPlayerBlock = blockKey === playerBlockKey;
    if (view && block.gates) {
      openCells.clear();
      for (const gate of block.gates) {
        let open = gateOpen(gate, view);
        if (open) {
          interiorLodStats.gates++;
          if (!interiorLodShownOncePerPass(gate.interiorLod, view, gate.queryKey !== undefined && gate.queryKey !== -1 ? gate.queryKey & ~0xff : -1)) {
            open = false;
            interiorLodStats.closedGates++;
            interiorLodStats.closedCells += gate.cells.length;
          } else if (view.gateHidden && gate.queryKey !== undefined && view.gateHidden(gate.queryKey)) {
            // The hidden-doorway rule (gateQuery.ts): the doorway drew no samples last frame. Its gate closes like the far-interior rule's; another open gate reaching the same cell keeps it.
            open = false;
            gateQueryStats.closedGates++;
            gateQueryStats.closedCells += gate.cells.length;
          }
        }
        if (open) {
          // A closed-door gate keeps the doorway (punch, door, entry cells) and drops the rooms reached only through it; another open gate reaching a cell keeps it.
          // A gate with no entry cell (the portal's otherCellId is not an interior index) is never narrowed: there is nothing to keep behind the doorway, so it stays fully open.
          const entry = view.closedDoorGates?.has(gate) && gate.entryCells && gate.entryCells.length > 0 ? gate.entryCells : undefined;
          if (entry) { closedDoorStats.narrowedGates++; scratchNarrowed.push(gate); }
          for (const c of entry ?? gate.cells) openCells.add(c);
        }
        if (gate.punch) gate.punch.visible = open;
      }
      for (const [idx, mesh] of block.meshes) {
        mesh.visible = openCells.has(idx) || (inPlayerBlock && pvs.has(idx));
      }
      if (scratchNarrowed.length > 0) {
        scratchDropped.clear();
        for (const g of scratchNarrowed) for (const c of g.cells) if (!openCells.has(c) && !(inPlayerBlock && pvs.has(c))) scratchDropped.add(c);
        closedDoorStats.droppedCells += scratchDropped.size;
        scratchNarrowed.length = 0;
      }
    } else {
      for (const [idx, mesh] of block.meshes) {
        mesh.visible = block.stabSet.has(idx) || (inPlayerBlock && pvs.has(idx));
      }
      // Ungated: every stab cell draws, so every portal punches.
      if (block.gates) for (const gate of block.gates) if (gate.punch) gate.punch.visible = true;
    }
  }
}

/**
 * DECOMP.interior-objects-culled — whether a surface interior cell draws
 * this frame under the rule above (`cellId` is the full 0xXXYYcccc id).
 * A registered block's cell with no built mesh is not drawn (PERF.3 builds
 * every cell the rule can show); undefined when the block is not
 * registered. Objects in the cell draw with it (`PView::DrawCells` @
 * 005a4840 → `DrawObjCell` @ 005a1a40).
 */
export function surfaceCellDrawn<M extends { visible: boolean }>(
  registry: Map<number, SurfaceCellBlock<M>>,
  cellId: number,
): boolean | undefined {
  const block = registry.get(cellId >>> 16);
  if (!block) return undefined;
  return block.meshes.get(cellId & 0xffff)?.visible ?? false;
}

/**
 * DECOMP.interior-objects-culled — whether ANY cell renderer draws the cell
 * an object stands in: the dungeon stream (while the viewer is in it) or
 * the surface building-cell rule. undefined when neither holds the cell.
 */
export function objectCellDrawn<M extends { visible: boolean }>(
  cellId: number,
  dungeonDrawn: ((cellId: number) => boolean | undefined) | null,
  registry: Map<number, SurfaceCellBlock<M>>,
): boolean | undefined {
  const inDungeon = dungeonDrawn?.(cellId);
  if (inDungeon) return true;
  const onSurface = surfaceCellDrawn(registry, cellId);
  return onSurface !== undefined ? onSurface : inDungeon;
}
