/**
 * cellPath — routes through a dungeon landblock's EnvCells: the agent API's
 * indoor walkTo (docs/agent-play.md) and the live probes
 * (HARNESS.first-hour-stairs; tools/lib/cell-path.ts re-exports this).
 *
 * ACE's MoveTo walks a straight line, so a target on another floor (the
 * academy's Outer Courtyard portal at z 12) is never reached by Use alone.
 * This builds the landblock's cell graph from the cell DAT (each EnvCell's
 * CellPortals, OtherCellId 0xFFFF = outside), places a waypoint at every
 * portal polygon's centroid in the landblock frame (Environment CellStruct
 * vertices through the EnvCell's Position frame), and finds the shortest
 * waypoint route between two points with Dijkstra. Walking the route
 * portal-to-portal keeps each straight leg inside one cell.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { CellLandblock } from '@ac/dat-parser/file-types/CellLandblock.js';
import { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import { Environment, type CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { LandblockInfo } from '@ac/dat-parser/file-types/LandblockInfo.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { TerrainCollision } from '@ac/shared';
import { placementFrameOf } from '../models/SetupModelGroup.js';
import { BODY_RADIUS_M } from './portalAvoid.js';
import { MIN_CLEARANCE_M, buildNavGeom, geoRoute, type GeoNullReason, type NavGeom } from './navGeom.js';
import { buildSurfaceGraph, lineOnSurfaces, lineStoreyGap, surfaceRoute, type SurfaceGraph } from './surfaceGraph.js';

export interface Vec3 { x: number; y: number; z: number }

/**
 * One doorway between two cells (or a cell and the outside, other = 0xFFFF):
 * its polygon's centroid and unit normal (Newell), both in the landblock frame.
 */
/**
 * `height` is the opening's vertical extent; `bottom` is its lowest point (a doorway's floor: where feet go through).
 * A horizontal (floor / ceiling) portal also says which cell is `below` it, whether that cell's walkable floor
 * `climb`s to within CLIMB_REACH_M of it (a stair rising through the opening; else a body only falls through it),
 * and the `landing`: the walkable height in the lower cell under the opening (null = none under it).
 */
/**
 * An outside doorway (b = 0xFFFF) is `grounded` when a body on the landscape can walk up to it: the terrain is at
 * its feet, or the walkable surfaces outside it (the building's own porch, a landblock static's ramp or steps) join
 * up, a step at a time, down to the terrain. false: a door on a ledge with no way up to it (Nanto's scriveners'
 * hall 0xE63D: four doors 5 m up on porches no stair reaches, and a ground door up a ramp static, 2026-10-11).
 * undefined: not known (no terrain to measure against).
 */
/**
 * `landingCell`: the cell whose floor the fall lands on. Under a shaft (the cell below has no floor under the opening:
 * an air cell, or a storey with a hole of its own) it is farther down than `below` (cellPath shaftLanding).
 */
/**
 * `half`: a wall doorway's half width along its plane (the polygon's reach either side of `at`, metres); absent on a horizontal portal
 * and where the plane has no horizontal direction. With `normal` and `at` it is the doorway's plane as a route point carries it (RoutePoint.plane).
 * `extent`: a horizontal portal's footprint seen from above (its polygon's bounds); the stair a body climbs through it is the
 * lower cell's floor under that footprint (stairTop).
 * `slanted`: a steep split between two cells of one room rather than a hole in a floor or ceiling: a portal leaning past
 * the horizontal test (|normal.z| > 0.7) that is a body's height tall (OPENING_MIN_HEIGHT_M) with its low edge on the
 * lower cell's floor. A body walks through it at that edge, so it is passable both ways (climb) and routed to at its
 * feet. Sand Shallow's corridor south of 0x02A00140 is two cells split by such a plane (0x013E under, 0x013F over, the
 * plane from the doorway's top at z -15 down to the floor at -18 5 m on): read as a ceiling hole, 0x013E led nowhere,
 * the only route was 0x013F's 0.75 m sliver of the doorway at z -15, every walk through there stood ~60 s searching for
 * a point no body stands on ("no way into the doorway at (424.0, 30655.0) (something stands in it)") before a wide
 * search walked straight through (both stream players, ten times in an hour, 2026-10-19 13:46–14:47Z).
 */
export interface CellDoor { a: number; b: number; at: Vec3; normal: Vec3; height?: number; bottom?: number; below?: number; climb?: boolean; slanted?: boolean; extent?: { minX: number; maxX: number; minY: number; maxY: number }; half?: number; landing?: number | null; landingCell?: number; grounded?: boolean }

/** PhysicsGlobals.FloorZ: the least normal.z a walkable polygon has (ACE ObjectInfo.GetWalkableZ). */
const FLOOR_Z = 0.66417414618662751;

/**
 * How near a horizontal portal the lower cell's walkable floor must rise for a body to go UP through it:
 * the planner's own vertical reach (navPlanner's 1.5 m). The Banderling Ruin atrium (landblock 0x01E0) is a
 * 3 × 3 grid of ground rooms (floor z 0) open to the air cells above them at z 6: no floor rises toward those
 * ceiling portals, so the way up is the corner ramps, never straight up through the hole (2026-10-10).
 */
export const CLIMB_REACH_M = 1.5;
/** A slanted split's low edge within this of the lower cell's floor top is on that floor (m): a body steps through it. */
export const STEP_ONTO_M = 0.5;
/** A slanted split's point stays in a route when the line between the doorways either side passes farther than this from it (m, in plan). */
export const SLANT_OFF_LINE_M = 0.75;

/** A walkable polygon of a cell in the landblock frame: its points and plane (n · p = d). */
export interface FloorPoly { pts: Vec3[]; n: Vec3; d: number }

/** The walkable polygons (normal.z ≥ FloorZ) of a cell's physics polygons, through the cell's frame. */
function walkablePolys(cell: EnvCell, struct: CellStruct): FloorPoly[] {
  const out: FloorPoly[] = [];
  for (const poly of struct.physicsPolygons.values()) {
    if (poly.vertexIndices.length < 3) continue;
    const pts = poly.vertexIndices.map((vi) => frameToParent(cell.position, struct.vertexArray.vertices.get(vi)!.origin));
    const n = newell(pts);
    if (n.z < FLOOR_Z) continue;
    out.push({ pts, n, d: n.x * pts[0].x + n.y * pts[0].y + n.z * pts[0].z });
  }
  return out;
}

/**
 * The walkable polygons of a cell's static object (a Setup's parts at its placement frame, or a lone GfxObj),
 * from their physics polygons, in the landblock frame. A staircase is often a static, not the cell's own
 * geometry: the Holtburg archmage's tower climbs to its upper floor on Setup 0x020001B4 (2026-10-10).
 * `ok` is false when a file wasn't readable yet (a streamed set's miss).
 */
function staticFloors(portalDat: DatDatabase, id: number, at: Frame, walls?: WallSeg[], sink?: StaticObstacles): { polys: FloorPoly[]; ok: boolean } {
  const polys: FloorPoly[] = [];
  let ok = true;
  // The sink (navGeom): the object's steep physics polygons when it has a physics BSP, else its cylinders, else its spheres, as the collision world
  // registers one (ObjectCollision: hasPhysicsBSP first, then cylSpheres, then spheres).
  const sinkWalls: WallSeg[] = [];
  let anyBsp = false;
  const addGfx = (gid: number, part: Frame | null): void => {
    const data = portalDat.getFileData(gid);
    if (!data) { ok = false; return; }
    let gfx: GfxObj;
    try { gfx = new GfxObj(new DatReader(data)); } catch { return; }
    const verts = gfx.vertexArray?.vertices;
    if (!verts) return;
    if (gfx.physicsBSP) anyBsp = true;
    for (const poly of gfx.physicsPolygons.values()) {
      if (poly.vertexIndices.length < 3) continue;
      const pts = poly.vertexIndices.map((vi) => { const o = verts.get(vi)!.origin; return frameToParent(at, part ? frameToParent(part, o) : o); });
      const n = newell(pts);
      if (n.z < FLOOR_Z) {
        const w = walls || sink ? wallSeg(pts, n) : null;
        if (w) { walls?.push(w); sink && sinkWalls.push(w); }
        continue;
      }
      polys.push({ pts, n, d: n.x * pts[0].x + n.y * pts[0].y + n.z * pts[0].z });
    }
  };
  const kind = id >>> 24;
  if (kind === 0x01) addGfx(id, null);
  else if (kind === 0x02) {
    const data = portalDat.getFileData(id);
    if (!data) return { polys, ok: false };
    let setup: SetupModel;
    try { setup = new SetupModel(new DatReader(data)); } catch { return { polys, ok }; }
    const placement = placementFrameOf(setup);
    setup.parts.forEach((gid, i) => addGfx(gid, placement?.frames[i] ?? null));
    if (sink) {
      if (anyBsp) sink.walls.push(...sinkWalls);
      else if (setup.cylSpheres.length) for (const c of setup.cylSpheres) { const o = frameToParent(at, c.origin); sink.circles.push({ x: o.x, y: o.y, r: c.radius, zMin: o.z, zMax: o.z + c.height }); }
      else for (const c of setup.spheres) { const o = frameToParent(at, c.origin); sink.circles.push({ x: o.x, y: o.y, r: c.radius, zMin: o.z - c.radius, zMax: o.z + c.radius }); }
    }
    return { polys, ok };
  }
  if (sink && anyBsp) sink.walls.push(...sinkWalls);
  return { polys, ok };
}

/** The unit normal of a polygon by Newell's method (vertex order: AC's front side). */
function newell(pts: Vec3[]): Vec3 {
  let nx = 0, ny = 0, nz = 0;
  for (let j = 0; j < pts.length; j++) {
    const c = pts[j], n = pts[(j + 1) % pts.length];
    nx += (c.y - n.y) * (c.z + n.z); ny += (c.z - n.z) * (c.x + n.x); nz += (c.x - n.x) * (c.y + n.y);
  }
  const l = Math.hypot(nx, ny, nz) || 1;
  return { x: nx / l, y: ny / l, z: nz / l };
}

/** Point (x, y) inside the polygon's outline seen from above (even-odd). */
function insideXY(pts: Vec3[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** How far (seen from above) a shaft's next floor opening may be from the one fallen through: the same shaft. */
const SHAFT_REACH_M = 6;

/**
 * The floor a body falling through horizontal portal `d` lands on when the cell below has no floor under it: down
 * through each cell's own floor opening under the point (at most 16 storeys) to the first floor there. Null when a
 * cell on the way has no floor and no opening under the point (it lands nowhere known).
 */
function shaftLanding(doors: Map<number, CellDoor[]>, floors: Map<number, FloorPoly[]>, d: CellDoor): { z: number; cell: number } | null {
  let cell = d.below!, top = d.at.z;
  for (let i = 0; i < 16; i++) {
    const down = (doors.get(cell) ?? [])
      .filter((e) => e.b !== 0xFFFF && Math.abs(e.normal.z) > 0.7 && e.below === e.b && e.at.z < top - 0.01)
      .sort((p, q) => Math.hypot(p.at.x - d.at.x, p.at.y - d.at.y) - Math.hypot(q.at.x - d.at.x, q.at.y - d.at.y))[0];
    if (!down || Math.hypot(down.at.x - d.at.x, down.at.y - d.at.y) > SHAFT_REACH_M) return null;
    const f = floorUnder(floors.get(down.b) ?? [], d.at.x, d.at.y, down.at.z);
    if (f !== null) return { z: f, cell: down.b };
    cell = down.b; top = down.at.z;
  }
  return null;
}

/** The highest walkable height at (x, y) at or under `top` among `floors`, or null. */
function floorUnder(floors: FloorPoly[], x: number, y: number, top: number): number | null {
  let best: number | null = null;
  for (const f of floors) {
    if (!insideXY(f.pts, x, y)) continue;
    const z = (f.d - f.n.x * x - f.n.y * y) / f.n.z;
    if (z <= top + 0.05 && (best === null || z > best)) best = z;
  }
  return best;
}

/** A steep polygon's footprint (landblock frame): a wall a body cannot pass, as a segment with its height span. */
export interface WallSeg { x0: number; y0: number; x1: number; y1: number; zMin: number; zMax: number;
  /**
   * Optional (navGeom): the wall binds only a query whose ground offset (the body's feet over the terrain under them) is at least this: a floor's own wall, for the bodies standing
   * on that floor and none on the ground beside it. An offset belongs to the whole query, so the answer cannot change from one side of a wall to the other as the terrain slopes.
   */
  offMin?: number }

/** A polygon more upright than this (|normal.z|) is not a floor, a roof or a ramp: a wall. */
export const WALL_MAX_NZ = 0.5;

/** The footprint of `pts` (unit normal `n`) as a wall, or null for a floor, a roof or a polygon with no width. */
export function wallSeg(pts: Vec3[], n: Vec3): WallSeg | null {
  const h = Math.hypot(n.x, n.y);
  if (Math.abs(n.z) >= WALL_MAX_NZ || h < 0.5) return null;
  const tx = -n.y / h, ty = n.x / h;
  const cx = pts.reduce((t, q) => t + q.x, 0) / pts.length, cy = pts.reduce((t, q) => t + q.y, 0) / pts.length;
  const ts = pts.map((q) => (q.x - cx) * tx + (q.y - cy) * ty);
  const lo = Math.min(...ts), hi = Math.max(...ts);
  if (hi - lo < 0.05) return null;
  const zs = pts.map((q) => q.z);
  return { x0: cx + tx * lo, y0: cy + ty * lo, x1: cx + tx * hi, y1: cy + ty * hi, zMin: Math.min(...zs), zMax: Math.max(...zs) };
}

/** A static's cylinder or sphere seen from above (landblock frame): a post, a well, a lamp. `zMin`..`zMax` is its height span. */
export interface StaticCircle { x: number; y: number; r: number; zMin: number; zMax: number }
/**
 * The obstacles a landblock's statics add to its walls, for navGeom (the planner reads CellGraph.walls as it did; these are extra):
 * `walls` the steep physics polygons of statics with a physics BSP (cell statics and the landblock's own), `circles` the cylinders and spheres
 * of those without one, and `drops` the raised floor edges that fall more than a step to the terrain (floorDropEdges). Plain data.
 */
export interface StaticObstacles { walls: WallSeg[]; circles: StaticCircle[]; drops: WallSeg[]; /** The terrain of a landblock whose CellGraph.terrain is unset (no LandblockInfo). */ terrain?: { heights: number[]; bx: number; by: number } }

export interface CellGraph {
  landblock: number;
  /**
   * The landblock's walls (the steep physics polygons of its cells that are no portal, and of its buildings' models): what stands between
   * the landscape and an outside doorway (outdoorBlocked). Absent when none was read.
   */
  walls?: WallSeg[];
  /** Cell id (0xXXYYCCCC) → the doors of that cell. */
  doors: Map<number, CellDoor[]>;
  /** Cell id → the mean of its geometry's vertices (landblock frame): which side of a doorway is inside. */
  centers?: Map<number, Vec3>;
  /**
   * Cells with no walkable floor at all: the air over an atrium or a pit (Banderling Ruin 0x01E00120,
   * open down to 0x01E00105). A body that goes in falls through the cell's floor opening, so a route
   * through one only goes down.
   */
  airCells?: Set<number>;
  /**
   * The walkable surfaces just outside each outside doorway, joined a step at a time (its porch, a ramp up to
   * it): whether a body standing on the landscape is already up there (CellDoor.grounded).
   */
  exitFloors?: Map<CellDoor, FloorPoly[]>;
  /** Where those surfaces meet the terrain (their corners within a step of it): the foot of the ramp or stair a body walks up from the landscape. */
  exitContacts?: Map<CellDoor, Vec3[]>;
  /** The landblock's terrain heights (9 x 9, TerrainCollision.sampleHeight's input) when the region's height table was given: the walls' height band is measured from the ground. Plain data, so the graph survives a structured clone. */
  terrain?: { heights: number[]; bx: number; by: number };
  /** Obstacles of the landblock's statics that `walls` does not hold (navGeom). Absent on a hand-built graph. */
  statics?: StaticObstacles;
  /** Cell id → its walkable polygons (its own and its statics'), landblock frame: which cell a point stands in (floorsAt). */
  floors?: Map<number, FloorPoly[]>;
  /**
   * False when a file it needed was not readable yet (a streamed set's miss: the read returns null and
   * the fetch starts), so the graph may lack doors. Don't keep it; build it again on the next route.
   */
  complete?: boolean;
}

/** Rotate `v` by the unit quaternion (w, x, y, z), then add the origin: the frame's local → parent transform. */
export function frameToParent(f: Frame, v: Vec3): Vec3 {
  const { w, x, y, z } = f.orientation;
  // v' = v + 2w(q×v) + 2q×(q×v)
  const cx = y * v.z - z * v.y, cy = z * v.x - x * v.z, cz = x * v.y - y * v.x;
  const ccx = y * cz - z * cy, ccy = z * cx - x * cz, ccz = x * cy - y * cx;
  return {
    x: v.x + 2 * (w * cx + ccx) + f.origin.x,
    y: v.y + 2 * (w * cy + ccy) + f.origin.y,
    z: v.z + 2 * (w * cz + ccz) + f.origin.z,
  };
}

/**
 * `landHeightTable`: the region's LandDefs.LandHeightTable (RegionDesc 0x13000000), for the terrain under each
 * outside doorway (CellDoor.grounded). Without it no doorway's grounding is known.
 */
export interface CellGraphOptions { landHeightTable?: ArrayLike<number> }

/** The human body (Setup 0x02000001): how high it steps up (StepUpHeight, 0.6 m in the end-of-retail DAT). */
const HUMAN_SETUP = 0x02000001;

/** Whether the graph holds every door of its landblock: only a graph marked incomplete (a streamed read that missed) does not. A hand-built graph (no flag) is whole. */
export const graphIsWhole = (g: CellGraph): boolean => g.complete !== false;

/** Read every EnvCell of `landblock` (0xXXYY0000) and its doors. */
export function loadCellGraph(cellDat: DatDatabase, portalDat: DatDatabase, landblock: number, opts: CellGraphOptions = {}): CellGraph {
  const lb = (landblock & 0xFFFF0000) >>> 0;
  const envs = new Map<number, Environment | null>();
  const doors = new Map<number, CellDoor[]>();
  const centers = new Map<number, Vec3>();
  const floors = new Map<number, FloorPoly[]>();
  const walls: WallSeg[] = [];
  const statics: StaticObstacles = { walls: [], circles: [], drops: [] };
  let complete = true;
  // The landblock's LandblockInfo says how many EnvCells it has (NumCells, numbered from 0x0100; any past them are
  // orphans). Without it, read on until the first gap. A streamed store answers a cell still in flight with null:
  // a gap below NumCells is a miss, not the end, so the graph is incomplete (not kept) rather than cut short.
  const infoData = cellDat.getFileData((lb | 0xFFFE) >>> 0);
  let info: LandblockInfo | null = null;
  if (infoData) { try { info = new LandblockInfo(new DatReader(infoData)); } catch { info = null; } }
  const last = info ? 0x0100 + info.numCells - 1 : 0xFFFD;
  for (let n = 0x0100; n <= last; n++) {
    const id = (lb | n) >>> 0;
    const data = cellDat.getFileData(id);
    // none at all may be a bundle still in flight. Without the LandblockInfo (it streams in on its own) a gap is no proof of the end: the cells past it may be in flight.
    if (!data) { if (info || n === 0x0100) complete = false; if (info) continue; if (n > 0x0100) complete = false; break; }
    const cell = new EnvCell(new DatReader(data));
    if (!envs.has(cell.environmentId)) {
      const e = portalDat.getFileData(cell.environmentId);
      envs.set(cell.environmentId, e ? new Environment(new DatReader(e)) : null);
      if (!e) complete = false;
    }
    const struct = envs.get(cell.environmentId)?.cells.get(cell.cellStructure);
    if (struct) {
      const fl = walkablePolys(cell, struct);
      for (const st of cell.staticObjects) {
        const r = staticFloors(portalDat, st.id, st.frame, undefined, statics);
        fl.push(...r.polys);
        if (!r.ok) complete = false;
      }
      floors.set(id, fl);
      const portalIds = new Set(cell.cellPortals.map((q) => q.polygonId));
      for (const [pid, poly] of struct.physicsPolygons) {
        if (portalIds.has(pid) || poly.vertexIndices.length < 3) continue;
        const pts = poly.vertexIndices.map((vi) => frameToParent(cell.position, struct.vertexArray.vertices.get(vi)!.origin));
        const w = wallSeg(pts, newell(pts));
        if (w) walls.push(w);
      }
    }
    if (struct) {
      let cx = 0, cy = 0, cz = 0, k = 0;
      for (const v of struct.vertexArray.vertices.values()) {
        const p = frameToParent(cell.position, v.origin);
        cx += p.x; cy += p.y; cz += p.z; k++;
      }
      if (k) centers.set(id, { x: cx / k, y: cy / k, z: cz / k });
    }
    const list: CellDoor[] = [];
    for (const p of cell.cellPortals) {
      const poly = struct?.polygons.get(p.polygonId);
      if (!struct || !poly || poly.vertexIndices.length === 0) continue;
      const pts = poly.vertexIndices.map((vi) => frameToParent(cell.position, struct.vertexArray.vertices.get(vi)!.origin));
      const k = pts.length;
      const at = { x: pts.reduce((t, q) => t + q.x, 0) / k, y: pts.reduce((t, q) => t + q.y, 0) / k, z: pts.reduce((t, q) => t + q.z, 0) / k };
      let nx = 0, ny = 0, nz = 0;
      for (let j = 0; j < k; j++) {
        const c = pts[j], n = pts[(j + 1) % k];
        nx += (c.y - n.y) * (c.z + n.z); ny += (c.z - n.z) * (c.x + n.x); nz += (c.x - n.x) * (c.y + n.y);
      }
      const nl = Math.hypot(nx, ny, nz) || 1;
      const normal = { x: nx / nl, y: ny / nl, z: nz / nl };
      const b = p.otherCellId === 0xFFFF ? 0xFFFF : (lb | p.otherCellId) >>> 0;
      const zs = pts.map((q) => q.z);
      const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
      // A wall doorway's reach along its plane: how far its polygon's corners lie from the centroid along the horizontal tangent.
      const hn = Math.hypot(normal.x, normal.y);
      const half = hn >= 0.5 && Math.abs(normal.z) <= 0.7 ? Math.max(...pts.map((q) => Math.abs((q.x - at.x) * (-normal.y / hn) + (q.y - at.y) * (normal.x / hn)))) : undefined;
      list.push({ a: id, b, at, normal, height: Math.max(...zs) - Math.min(...zs), bottom: Math.min(...zs),
        ...(Math.abs(normal.z) > 0.7 ? { extent: { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) } } : {}),
        ...(half !== undefined ? { half } : {}) });
    }
    doors.set(id, list);
  }
  // Horizontal portals: which side is below, whether its floor climbs to the opening, and where a fall through it lands.
  for (const list of doors.values()) for (const d of list) {
    if (Math.abs(d.normal.z) <= 0.7 || d.b === 0xFFFF) continue;
    const ca = centers.get(d.a), cb = centers.get(d.b);
    if (!ca || !cb) continue;
    const below = ca.z < cb.z ? d.a : d.b;
    const fl = floors.get(below) ?? [];
    const top = fl.reduce((t, f) => Math.max(t, ...f.pts.map((q) => q.z)), -Infinity);
    d.below = below;
    d.climb = top >= d.at.z - CLIMB_REACH_M;
    // A tall slanted split whose low edge is on the lower cell's floor: walked through at that edge (CellDoor.slanted).
    if (d.height !== undefined && d.height >= OPENING_MIN_HEIGHT_M && d.bottom !== undefined && top >= d.bottom - STEP_ONTO_M && top <= d.bottom + STEP_ONTO_M) {
      d.slanted = true;
      d.climb = true;
    }
    d.landing = floorUnder(fl, d.at.x, d.at.y, d.at.z);
    if (d.landing !== null) d.landingCell = below;
  }
  // A fall down a shaft: no floor of the cell below lies under the opening (an air cell, or a storey with its own hole
  // there), so the body falls on through that cell's floor opening to the first floor under the point. The doll
  // dungeon's rift 0x029002E7 falls through 0x0298, 0x0235, 0x01EE, the edge slivers of 0x01B6, 0x0155 and 0x012C onto
  // 0x010B's floor 42 m down (2026-10-16); with "no landing" every such shaft was unroutable and its depth unknown.
  for (const list of doors.values()) for (const d of list) {
    if (d.below === undefined || d.climb || d.landing !== null || d.b === 0xFFFF) continue;
    const l = shaftLanding(doors, floors, d);
    if (l) { d.landing = l.z; d.landingCell = l.cell; }
  }
  const airCells = new Set([...floors].filter(([, f]) => f.length === 0).map(([c]) => c));
  // A thin floorless cell a stair climbs straight through (the archmage tower's 0.2 m slab 0xA9B4011E between
  // the stair's top at 68.8 and the upper floor at 69): the stair that climbs into it climbs on out of it.
  for (const c of [...airCells]) {
    const list = doors.get(c) ?? [];
    const into = list.filter((d) => d.below !== undefined && d.below !== c && d.climb);
    const out = list.filter((d) => d.below === c && into.some((i) => d.at.z - i.at.z <= CLIMB_REACH_M));
    if (!into.length || !out.length) continue;
    airCells.delete(c);
    for (const d of out) {
      d.climb = true;
      // The upper cell's copy of the same opening.
      for (const e of doors.get(d.b) ?? []) if (e.b === c && samePoint(e.at, d.at)) e.climb = true;
    }
  }
  const graph: CellGraph = { landblock: lb, doors, centers, airCells, floors, walls, statics, complete };
  if (info && opts.landHeightTable) {
    const r = groundExits(graph, cellDat, portalDat, info, opts.landHeightTable);
    if (!r) graph.complete = false;
  } else if (opts.landHeightTable) {
    // A landblock with no LandblockInfo (open country) still has terrain: navGeom reads its steep ground and the band's ground. Kept out of CellGraph.terrain, which the existing planner reads as it was.
    const heights = landHeights(cellDat, graph.landblock, opts.landHeightTable);
    if (heights) statics.terrain = { heights, bx: (graph.landblock >>> 24) & 0xFF, by: (graph.landblock >>> 16) & 0xFF };
  }
  return graph;
}

/** The landblock's 9 x 9 terrain heights (TerrainCollision.sampleHeight's input), or null when its file is not readable. */
function landHeights(cellDat: DatDatabase, landblock: number, table: ArrayLike<number>): number[] | null {
  const lbData = cellDat.getFileData((landblock | 0xFFFF) >>> 0);
  if (!lbData) return null;
  try { return CellLandblock.read(new DatReader(lbData)).heights.map((h) => table[h]); } catch { return null; }
}

/**
 * Every floor of the landblock's cells under (x, y) (landblock frame): one entry per cell and floor height, highest
 * first. A map coordinate names a point seen from above (VirindiTank's nav points and Decal's coordinates are a dungeon
 * landblock's own frame / 240, as ACE Position.GetMapCoords), so a point in a dungeon is in the cell whose floor is
 * under it; on a dungeon's stacked floors there is one per storey, and the caller picks the storey (its height).
 */
export function floorsAt(g: CellGraph, x: number, y: number): Array<{ cell: number; z: number }> {
  const out: Array<{ cell: number; z: number }> = [];
  for (const [cell, fl] of g.floors ?? []) {
    for (const f of fl) {
      if (!insideXY(f.pts, x, y)) continue;
      const z = zOn(f, x, y);
      if (!out.some((o) => o.cell === cell && Math.abs(o.z - z) < 0.05)) out.push({ cell, z });
    }
  }
  return out.sort((a, b) => b.z - a.z);
}

/**
 * Where a body stands in cell `cell` (landblock frame): on its floor under the middle of its geometry when there is
 * floor there, else on the middle of its largest walkable polygon (a ramp's, a ring corridor's). Null for a cell the
 * graph doesn't hold or one with no floor (the air over a pit). `walk_to target="0x039C0104"` named a cell, and the
 * walk took the id for an object and answered "target vanished" (Bulwark, Hollow Lair 0x039C, 2026-10-16).
 */
/**
 * The first and last interior cell ids of the graph's landblock (0xXXYY0100 … its last EnvCell): what a cell id of
 * this dungeon can be. Null for a landblock with none. Bulwark noted the Horrible Mu-miyahs' cells as 0x01850248 /
 * 024E / 0214 from the world DB's decimal obj_Cell_Id (25493832 = 0x01850148), cells Daiklos (0x0100–0x0210) has not
 * (2026-10-16).
 */
export function cellIdRange(g: CellGraph): { first: number; last: number } | null {
  let first = Infinity, last = -Infinity;
  for (const c of g.doors.keys()) { if ((c & 0xffff) < 0x100) continue; first = Math.min(first, c >>> 0); last = Math.max(last, c >>> 0); }
  return Number.isFinite(first) ? { first, last } : null;
}

export function cellStandPoint(g: CellGraph, cell: number): Vec3 | null {
  const fl = g.floors?.get(cell >>> 0);
  if (!fl || !fl.length) return null;
  const c = g.centers?.get(cell >>> 0);
  if (c) {
    const under = fl.filter((f) => insideXY(f.pts, c.x, c.y)).map((f) => zOn(f, c.x, c.y)).sort((a, b) => Math.abs(a - c.z) - Math.abs(b - c.z));
    if (under.length) return { x: c.x, y: c.y, z: under[0] };
  }
  const area = (f: FloorPoly): number => {
    let s = 0;
    for (let i = 0, j = f.pts.length - 1; i < f.pts.length; j = i++) s += (f.pts[j].x + f.pts[i].x) * (f.pts[j].y - f.pts[i].y);
    return Math.abs(s) / 2;
  };
  const big = [...fl].sort((a, b) => area(b) - area(a))[0];
  const x = big.pts.reduce((s, p) => s + p.x, 0) / big.pts.length, y = big.pts.reduce((s, p) => s + p.y, 0) / big.pts.length;
  return { x, y, z: zOn(big, x, y) };
}

/** Height of polygon `f`'s plane at (x, y). */
const zOn =(f: FloorPoly, x: number, y: number): number => (f.d - f.n.x * x - f.n.y * y) / f.n.z;

/** How far apart (seen from above) two surfaces' edges may be and still join: a body's foot crosses the seam. */
const SEAM_M = 0.25;

/**
 * Whether a body steps from surface `a` onto surface `b`: a corner of one lies on an edge of the other (within
 * SEAM_M seen from above) no more than a step (`step`) above or below it.
 */
function joins(a: FloorPoly, b: FloorPoly, step: number): boolean {
  const touch = (p: FloorPoly, q: FloorPoly): boolean => {
    for (const v of p.pts) {
      for (let i = 0; i < q.pts.length; i++) {
        const e0 = q.pts[i], e1 = q.pts[(i + 1) % q.pts.length];
        const ex = e1.x - e0.x, ey = e1.y - e0.y;
        const l2 = ex * ex + ey * ey;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((v.x - e0.x) * ex + (v.y - e0.y) * ey) / l2)) : 0;
        const cx = e0.x + ex * t, cy = e0.y + ey * t;
        if (Math.hypot(v.x - cx, v.y - cy) <= SEAM_M && Math.abs(v.z - (e0.z + (e1.z - e0.z) * t)) <= step) return true;
      }
    }
    return false;
  };
  return touch(a, b) || touch(b, a);
}

/**
 * Mark each outside doorway grounded or not (CellDoor.grounded) and keep the surfaces outside it
 * (CellGraph.exitFloors). The surfaces are the walkable physics polygons of the landblock's buildings and
 * statics (LandblockInfo Buildings and Objects); the ground is the terrain (CellLandblock heights through the
 * LandHeightTable, split as the client splits it). From the surface a body stands on just outside the doorway,
 * the walk spreads to every surface that joins it a step up or down (the human StepUpHeight); it is grounded
 * when one of them meets the terrain. Returns false when a file it needed was not readable yet.
 */
function groundExits(g: CellGraph, cellDat: DatDatabase, portalDat: DatDatabase, info: LandblockInfo, table: ArrayLike<number>): boolean {
  const lbData = cellDat.getFileData((g.landblock | 0xFFFF) >>> 0);
  const humanData = portalDat.getFileData(HUMAN_SETUP);
  if (!lbData || !humanData) return false;
  let land: CellLandblock, step: number;
  try { land = CellLandblock.read(new DatReader(lbData)); step = new SetupModel(new DatReader(humanData)).stepUpHeight; } catch { return true; }
  const heights = land.heights.map((h) => table[h]);
  const bx = (g.landblock >>> 24) & 0xFF, by = (g.landblock >>> 16) & 0xFF;
  const ground = (x: number, y: number): number => TerrainCollision.sampleHeight(heights, x, y, bx, by);
  g.terrain = { heights, bx, by };
  const polys: FloorPoly[] = [];
  let ok = true;
  g.walls ??= [];
  for (const b of info.buildings) { const r = staticFloors(portalDat, b.modelId, b.frame, g.walls); polys.push(...r.polys); ok &&= r.ok; }
  for (const o of info.objects) { const r = staticFloors(portalDat, o.id, o.frame, undefined, g.statics ??= { walls: [], circles: [], drops: [] }); polys.push(...r.polys); ok &&= r.ok; }
  (g.statics ??= { walls: [], circles: [], drops: [] }).drops.push(...floorDropEdges(polys, ground, step));
  const exitFloors = new Map<CellDoor, FloorPoly[]>();
  const exitContacts = new Map<CellDoor, Vec3[]>();
  for (const list of g.doors.values()) for (const d of list) {
    const out = outsideSurfaces(d, g.centers?.get(d.a), polys, ground, step);
    if (!out) continue;
    d.grounded = out.grounded;
    exitFloors.set(d, out.floors);
    const contacts: Vec3[] = [];
    for (const f of out.floors) for (const q of f.pts) if (Math.abs(q.z - ground(q.x, q.y)) <= step) contacts.push(q);
    if (contacts.length) exitContacts.set(d, contacts);
  }
  g.exitFloors = exitFloors;
  g.exitContacts = exitContacts;
  return ok;
}

/** How far past a floor's edge the drop check looks for a surface a body steps onto (m). */
const DROP_LOOK_M = 0.4;
/** How far above the terrain a raised floor still counts as a foundation a ground body is stopped by (m): a body's height. A floor higher than that leaves room to walk under it (an arch, a gate under a wall-walk, a stair's undercroft). */
const DROP_FOUNDATION_MAX_M = 2.0;
/** How far a floor's own wall reaches above the floor (m): past the body's band floor (WALL_BAND_LO_M, with a margin), so a body standing ON the floor has it in its band. */
const DROP_FLOOR_BAND_M = 0.45;
/** Where that wall for a body on the floor starts above the floor (m): high enough that a body on the ground, whose band tops out WALL_BAND_HI_M over the terrain, has it in its band only under a low floor. */
const DROP_FLOOR_WALL_FROM_M = 0.3;
/**
 * How far past the floor's edge the wall for a body on the floor stands (m). A wall is inflated by the body's radius, so a wall at the edge would keep the
 * body's centre a radius in from it, and a ramp or a flight of stairs narrower than two radii would be sealed along its whole length; a body on the floor
 * falls when its CENTRE passes the edge, so the wall stands one radius out and the inflation puts the centre at the edge.
 */
const DROP_FLOOR_OUTSET_M = BODY_RADIUS_M;
/** How far past an edge the nearest look for a surface a body steps onto reads (m): the next tread of a flight, whatever its depth. */
const DROP_NEAR_LOOK_M = 0.05;
/**
 * How far a floor wall's end is pulled back where its stretch ends at a seam (a ramp's mouth, a step onto another floor) rather than at the floor's own corner (m): the
 * wall's inflated end cap reaches a body radius past the end, so a mouth as wide as a ramp would be narrowed by two caps. A corner stays closed.
 */
const DROP_SEAM_RETRACT_M = BODY_RADIUS_M;
/** The most a wall's floor may rise along it (m): the band starts WALL_BAND_LO_M over a body's feet, and a body within a radius of the wall's lower end must have the wall's top under it, so a ramp's flank is cut into stretches of this rise. */
const DROP_STRETCH_RISE_M = 0.2;
/**
 * How much of a floor's height over the terrain a body's offset must reach for the floor's wall to bind it: half, so a body on the floor may stand that far under it
 * (a slope across a deck, the quarter metre an offset is read to) and a body on the ground, whose offset is nothing, stays clear of a floor that is only a step up.
 * Capped where the foundation's band ends (floorDropEdges), so no offset is left between the two.
 * Limit: a query has one offset, so a flat deck that stands more than twice the query's offset over the ground at a wall (a long deck on a hillside, about its height over thirty metres
 * of fall; the hole in a 3 m deck is crossed from a slope of 0.05) does not bind it there.
 */
const DROP_FLOOR_OFF_SHARE = 0.5;
/** The step the drop edge is cut into pieces by, to read the floor's height over the terrain along it (m). */
const DROP_SPLIT_M = 0.5;

/**
 * The raised edges of walkable surfaces `polys` (a porch, a terrace, a ramp's flank): an edge whose floor stands more than `step` over the terrain
 * (`ground`) at both ends and over the terrain just past it, with no other surface within a step of it there (so a stair's riser, a ramp's foot
 * and the seam between two floor polygons are no drop; a surface within a step of the edge's height right past it (DROP_NEAR_LOOK_M) or a little further
 * (DROP_LOOK_M) is a step, whatever its tread depth). Each stretch is two WallSegs: the footprint from the terrain under it up to the edge, which stops a body on the
 * ground (a foundation), and a wall one body radius past the edge (DROP_FLOOR_OUTSET_M) reaching DROP_FLOOR_BAND_M over the floor, which stops a body on the
 * floor with its centre at the edge, so a narrow ramp keeps its width.
 * Only the stretches where the floor stands no more than `foundationMax` over the terrain get the foundation: a body walks under a floor higher
 * than itself (a gate under a wall-walk, a ramp over its own undercroft), and the walls the solid parts have are their own steep polygons. The wall past the edge
 * is emitted at any height over the terrain (a body on a wall-walk falls off its inner edge as it does off a porch's), and binds only bodies standing on the floor
 * (WallSeg.offMin), so a body on the ground beside a low floor is not kept a second radius from it.
 */
export function floorDropEdges(polys: FloorPoly[], ground: (x: number, y: number) => number, step: number, foundationMax: number = DROP_FOUNDATION_MAX_M): WallSeg[] {
  const out: WallSeg[] = [];
  // The surfaces on a WALL_BUCKET_M grid by their boxes: the look past an edge asks only the ones near it.
  const grid = new Map<number, FloorPoly[]>();
  for (const f of polys) {
    const xs = f.pts.map((q) => q.x), ys = f.pts.map((q) => q.y);
    const x1 = Math.floor(Math.max(...xs) / WALL_BUCKET_M), y1 = Math.floor(Math.max(...ys) / WALL_BUCKET_M);
    for (let bx = Math.floor(Math.min(...xs) / WALL_BUCKET_M); bx <= x1; bx++) for (let by = Math.floor(Math.min(...ys) / WALL_BUCKET_M); by <= y1; by++) {
      const k = bucketKey(bx, by);
      const list = grid.get(k);
      if (list) list.push(f); else grid.set(k, [f]);
    }
  }
  for (const f of polys) {
    const k = f.pts.length;
    for (let i = 0; i < k; i++) {
      const p = f.pts[i], q = f.pts[(i + 1) % k];
      const len = Math.hypot(q.x - p.x, q.y - p.y);
      if (len < 0.05) continue;
      if (p.z - ground(p.x, p.y) <= step || q.z - ground(q.x, q.y) <= step) continue;
      // The side away from the floor's own outline.
      const nx = -(q.y - p.y) / len, ny = (q.x - p.x) / len;
      const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
      const side = insideXY(f.pts, mx + nx * 0.05, my + ny * 0.05) ? -1 : 1;
      /** Whether the edge is a drop at fraction t along it: no other surface within a step of its height just past it (read piece by piece: a long edge may run along another floor for part of its length). */
      const dropAt = (t: number): boolean => [DROP_NEAR_LOOK_M, DROP_LOOK_M].every((look) => {
        const x = p.x + (q.x - p.x) * t + side * nx * look, y = p.y + (q.y - p.y) * t + side * ny * look, z = p.z + (q.z - p.z) * t;
        if (z - ground(x, y) <= step) return false;
        return !grid.get(bucketKey(Math.floor(x / WALL_BUCKET_M), Math.floor(y / WALL_BUCKET_M)))?.some((o) => o !== f && insideXY(o.pts, x, y) && Math.abs(zOn(o, x, y) - z) <= step);
      });
      // The stretches of the edge where the floor is a foundation (more than a step over the terrain, no more than a body's height).
      const pieces = Math.max(1, Math.ceil(len / DROP_SPLIT_M));
      const at = (t: number): { x: number; y: number; z: number; g: number } => {
        const x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t, z = p.z + (q.z - p.z) * t;
        return { x, y, z, g: ground(x, y) };
      };
      const holds = (e: { z: number; g: number }): boolean => e.z - e.g > step;
      /** Whether a point's floor is within a body's height of the terrain: the foundation stands there. */
      const found = (e: { z: number; g: number }): boolean => e.z - e.g <= foundationMax;
      let from: ReturnType<typeof at> | null = null, prev = at(0), zLo = Infinity, zHi = -Infinity, fLo = Infinity, fromIdx = 0, fromSeam = false, stretchFound = false, gHi = -Infinity;
      const flush = (end: ReturnType<typeof at>, endIdx: number, split = false): void => {
        if (from) {
          if (stretchFound) out.push({ x0: from.x, y0: from.y, x1: end.x, y1: end.y, zMin: zLo - 1, zMax: zHi });
          const ox = side * nx * DROP_FLOOR_OUTSET_M, oy = side * ny * DROP_FLOOR_OUTSET_M;
          const sx = end.x - from.x, sy = end.y - from.y, sl = Math.hypot(sx, sy);
          let ra = fromSeam ? DROP_SEAM_RETRACT_M : 0, rb = !split && endIdx < pieces ? DROP_SEAM_RETRACT_M : 0;
          if (ra + rb > sl - 0.05) { const k = Math.max(0, (sl - 0.05) / (ra + rb)); ra *= k; rb *= k; }
          const ux = sl > 0 ? sx / sl : 0, uy = sl > 0 ? sy / sl : 0;
          out.push({ x0: from.x + ux * ra + ox, y0: from.y + uy * ra + oy, x1: end.x - ux * rb + ox, y1: end.y - uy * rb + oy, zMin: fLo + DROP_FLOOR_WALL_FROM_M, zMax: zHi + DROP_FLOOR_BAND_M, offMin: Math.min((fLo - gHi) * DROP_FLOOR_OFF_SHARE, zHi - gHi - WALL_BAND_LO_M) });
        }
        from = null; zLo = Infinity; zHi = -Infinity; fLo = Infinity; gHi = -Infinity;
      };
      for (let j = 1; j <= pieces; j++) {
        const cur = at(j / pieces);
        if (holds(prev) && holds(cur) && dropAt((j - 0.5) / pieces)) {
          // A stretch is all foundation or all floor wall alone: it is cut where the floor passes the foundation's height (the floor wall carries on, joined: no seam).
          const fnd = found(prev) && found(cur);
          if (from && fnd !== stretchFound) { flush(prev, j - 1, true); from = prev; fromIdx = j - 1; fromSeam = false; }
          // A wall's height span stays small (DROP_STRETCH_RISE_M) over its lowest floor, or the foundation of a ramp's upper part would stand in the band of a body on its lower part.
          if (from && Math.max(zHi, prev.z, cur.z) - Math.min(fLo, prev.z, cur.z) > DROP_STRETCH_RISE_M) { flush(prev, j - 1, true); from = prev; fromIdx = j - 1; fromSeam = false; }
          if (!from) { from = prev; fromIdx = j - 1; fromSeam = j - 1 > 0; }
          stretchFound = fnd;
          zLo = Math.min(zLo, prev.g, cur.g); gHi = Math.max(gHi, prev.g, cur.g); zHi = Math.max(zHi, prev.z, cur.z); fLo = Math.min(fLo, prev.z, cur.z);
        } else flush(prev, j - 1);
        prev = cur;
      }
      flush(prev, pieces);
    }
  }
  return out;
}

/**
 * The walkable surfaces just outside outside-doorway `d` of a cell whose geometry's middle is `centre`, joined a step at a time, and whether
 * one of them meets the terrain (`ground`: its height at a point). A wall doorway's surfaces are the ones a body's feet reach just through it;
 * a roof exit (roofExit: a ceiling opening) is linked to the outdoor surface right above it, at the opening's own plan position and height,
 * so a goal on that surface has a way: up the stair and out onto it. Null for a door that is no way out for a body (a window or counter, a
 * wall doorway with no known floor) or a wall doorway of a cell with no known middle.
 */
export function outsideSurfaces(d: CellDoor, centre: Vec3 | undefined, polys: FloorPoly[], ground: (x: number, y: number) => number, step: number): { floors: FloorPoly[]; grounded: boolean } | null {
  if (d.b !== 0xFFFF || d.bottom === undefined) return null;
  const roof = roofExit(d, centre);
  if (!roof && !(walkableExit(d) || lowDoorway(d))) return null;
  let q: { x: number; y: number }, feet: number;
  /** Where the surfaces outside the doorway are first looked for: under a wall doorway's outside step, along a roof opening's rim. */
  let rim: Array<{ x: number; y: number }>;
  if (roof) {
    q = { x: d.at.x, y: d.at.y };
    feet = d.at.z;
    rim = openingRim(d);
  } else {
    if (!centre) return null;
    const h = Math.hypot(d.normal.x, d.normal.y);
    const nx = d.normal.x / h, ny = d.normal.y / h;
    const side = (centre.x - d.at.x) * nx + (centre.y - d.at.y) * ny > 0 ? -1 : 1;
    // Where a body's feet are just through the doorway, on the outside.
    q = { x: d.at.x + side * nx * 0.3, y: d.at.y + side * ny * 0.3 };
    feet = d.bottom;
    rim = [q];
  }
  // A surface meets the terrain where a corner is within a step of it, or its edge passes through it.
  const meetsGround = (f: FloorPoly): boolean => {
    let above = false, below = false;
    for (const v of f.pts) {
      const dz = v.z - ground(v.x, v.y);
      if (Math.abs(dz) <= step) return true;
      if (dz > 0) above = true; else below = true;
    }
    return above && below;
  };
  const seen = new Set<FloorPoly>(polys.filter((f) => rim.some((r) => (roof ? nearXY(f.pts, r.x, r.y, RIM_NEAR_M) : insideXY(f.pts, r.x, r.y)) && Math.abs(zOn(f, r.x, r.y) - feet) <= step)));
  const queue = [...seen];
  let grounded = Math.abs(ground(q.x, q.y) - feet) <= step;
  for (let i = 0; i < queue.length; i++) {
    const f = queue[i];
    if (meetsGround(f)) grounded = true;
    for (const o of polys) if (!seen.has(o) && joins(f, o, step)) { seen.add(o); queue.push(o); }
  }
  return { floors: queue, grounded };
}

/** A roof surface this near (seen from above) an opening's outline borders it: a body steps out onto it (m). */
const RIM_NEAR_M = 0.3;
/** Whether (x, y) is on a polygon, or within `tol` of its outline. */
function nearXY(pts: Vec3[], x: number, y: number, tol: number): boolean {
  if (insideXY(pts, x, y)) return true;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const ex = b.x - a.x, ey = b.y - a.y, l2 = ex * ex + ey * ey;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / l2)) : 0;
    if (Math.hypot(x - (a.x + ex * t), y - (a.y + ey * t)) <= tol) return true;
  }
  return false;
}
/**
 * The points along the outline of a horizontal opening (every half metre of its extent's rim), and its centre. A stair's roof hatch has no
 * surface under its own middle (it is the hole): the surface it opens onto is the rim round it, a roof walk that frames the opening.
 */
function openingRim(d: CellDoor): Array<{ x: number; y: number }> {
  const out = [{ x: d.at.x, y: d.at.y }];
  const e = d.extent;
  if (!e) return out;
  const nx = Math.max(1, Math.ceil((e.maxX - e.minX) / 0.5)), ny = Math.max(1, Math.ceil((e.maxY - e.minY) / 0.5));
  for (let i = 0; i <= nx; i++) { const x = e.minX + ((e.maxX - e.minX) * i) / nx; out.push({ x, y: e.minY }, { x, y: e.maxY }); }
  for (let j = 0; j <= ny; j++) { const y = e.minY + ((e.maxY - e.minY) * j) / ny; out.push({ x: e.minX, y }, { x: e.maxX, y }); }
  return out;
}

/**
 * A ceiling opening to the outside (CellPortal OtherCellId 0xFFFF, a horizontal opening above the middle of its cell's geometry): the way out of a stair's
 * top cell onto the roof over it. Classified by where it is, not by its polygon's winding (the normal's sign says which way the polygon was drawn, not
 * which side is up); a cell whose middle is unknown has none. No wall doorway, so walkableExit and lowDoorway say no to it; groundExits links it to the outdoor surface above it all the same.
 */
export const roofExit = (d: CellDoor, centre?: Vec3): boolean => d.b === 0xFFFF && !!centre && Math.abs(d.normal.z) > 0.7 && d.at.z > centre.z;

/** Whether `p` (feet) stands on one of the surfaces outside doorway `d`: already up on its porch. */
function standsOutside(g: CellGraph, d: CellDoor, p: Vec3): boolean {
  return (g.exitFloors?.get(d) ?? []).some((f) => insideXY(f.pts, p.x, p.y) && Math.abs(zOn(f, p.x, p.y) - p.z) <= 0.5);
}

const dist = (p: Vec3, q: Vec3): number => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);

/** The body's span above its feet that a wall must reach into to stop it (m): a low kerb is stepped over, a lintel above head height is walked under. */
export const WALL_BAND_LO_M = 0.4;
export const WALL_BAND_HI_M = 1.4;
/** A crossing this near the end of the line is the end's own wall (the doorway it ends at), not one in the way. */
const WALL_END_SLACK_M = 0.15;

/** The coarse walk-around check's grid (m), and the expansions it may spend: the planner's 4000 points at its 0.6 m grid are about this many at this one. */
export const WALK_GRID_M = 2;
export const WALK_BUDGET = 360;
/** How far beyond the box of the two ends the coarse search may wander (m): the planner's own margin. */
export const WALK_MARGIN_M = 12;
/** The expansions one planning call (routeViaOutside) may spend on all its walk-around checks; past it the route is the old one, with no walls consulted. */
export const VIA_WALK_BUDGET = 14000;
/** The most room-to-room legs one chain tries (findRoute calls between two outside doorways); past it the best so far stands. */
export const CHAIN_LEG_MAX = 160;
/** A way in through the open doorways this many times longer than the way through those and the ones only the budget closed is not taken (the budget's own mistake). */
export const DETOUR_RATIO = 3;
/** The budget the check is repeated with for the doorways the normal one closed, as a multiple of WALK_BUDGET. */
export const DETOUR_BUDGET_FACTOR = 8;
/** A route this long over the straight line to the goal (m) is not worth a second look. */
const DETOUR_FLOOR_M = 20;

/**
 * GeoPlan M2 (W6): the entrance check asks the geometry route planner (navGeom) first. A route found means the doorway is reachable from outside; a null of
 * reason 'unreachable' means it is not; a 'cap' or 'budget' null, a graph with no geometry, or `enabled` off, leave the answer to the grid search below, unchanged.
 * `enabled` is the walker's GEO_ROUTE switch (AgentApi sets it; off is exactly the grid search). `geomFor` is where the geometry comes from: by default one graph's
 * own (a landblock's walls, statics and terrain; its neighbours are open ground there), and `openings` asks for the building's openings as walls, as #829's
 * grid search does (the same walls, gateways exempt, so the planner's doorway nodes are shut behind them). The owner may swap in a wider cache (GeoShadow's).
 */
/**
 * The work cap of one entrance query (ms): a cap answers null and the grid search follows, so a long cap only adds time on top of the grid's. The planner's own
 * default (150 ms) is for a walk's one route query; the entrance check asks up to a planning call's worth of them.
 */
export const ENTRANCE_GEO_MAX_MS = 40;
export const entranceGeo: {
  enabled: boolean;
  /** The host's own geometry cache (GeoShadow's), when it has one: the plain (no openings) geometry of a graph is taken from it instead of being built again. */
  shared: ((g: CellGraph) => NavGeom | null) | null;
  geomFor: (g: CellGraph, openings: boolean) => NavGeom | null;
  route: typeof geoRoute;
  /** Counts, for tests: queries asked, and what they answered ('found', or the null's reason, or 'none' with no geometry). */
  stats: { asked: number; found: number; unreachable: number; capped: number; none: number };
} = {
  enabled: true,
  shared: null,
  geomFor: (g, openings) => entranceGeomOf(g, openings),
  route: geoRoute,
  stats: { asked: 0, found: 0, unreachable: 0, capped: 0, none: 0 },
};
const entranceGeoms = { plain: new WeakMap<CellGraph, NavGeom | null>(), opened: new WeakMap<CellGraph, { walls: WallSeg[] | undefined; geom: NavGeom | null }>() };
function entranceGeomOf(g: CellGraph, openings: boolean): NavGeom | null {
  if (!g.walls?.length) return null;
  if (!openings) {
    const shared = entranceGeo.shared?.(g);
    if (shared?.landblocks.includes(g.landblock >>> 0)) return shared;
    if (!entranceGeoms.plain.has(g)) entranceGeoms.plain.set(g, buildNavGeom([g]));
    return entranceGeoms.plain.get(g)!;
  }
  const walls = wallsWithOpenings(g);
  const had = entranceGeoms.opened.get(g);
  if (had && had.walls === g.walls) return had.geom;
  const geom = buildNavGeom([{ ...g, walls }]);
  entranceGeoms.opened.set(g, { walls: g.walls, geom });
  return geom;
}
/** The planner's verdict on walking from `a` to `b` over the landscape of `g`: true / false, or null when it has none (the grid search then decides). */
function geoWalkVerdict(g: CellGraph, a: Vec3, b: Vec3, openings: boolean): boolean | null {
  if (!entranceGeo.enabled) return null;
  const stats = entranceGeo.stats;
  stats.asked++;
  const geom = entranceGeo.geomFor(g, openings);
  if (!geom) { stats.none++; return null; }
  const ox = ((g.landblock >>> 24) & 0xFF) * 192, oy = ((g.landblock >>> 16) & 0xFF) * 192;
  let why: GeoNullReason | null = null;
  // A goal ON a doorway's plane (the doorstep of a ground-level doorway is the doorway's own point) stands in that doorway's opening wall, which the grid search
  // ends on without crossing (a segment that ends at a wall does not hit it). The planner would seal it inside the wall's inflation: end the walk just short of the
  // plane instead, on the start's side, by the body's radius and the retry's clearance.
  let gx = b.x, gy = b.y;
  const len = Math.hypot(b.x - a.x, b.y - a.y), back = BODY_RADIUS_M + MIN_CLEARANCE_M + 0.05;
  if (openings && len > 2 * back) { gx = b.x - ((b.x - a.x) / len) * back; gy = b.y - ((b.y - a.y) / len) * back; }
  const r = entranceGeo.route(geom, { start: { x: a.x + ox, y: a.y + oy, z: a.z }, goal: { x: gx + ox, y: gy + oy, z: b.z }, maxMs: ENTRANCE_GEO_MAX_MS, onNull: (w) => { why = w; } });
  if (r) { stats.found++; return true; }
  if (why === 'unreachable') { stats.unreachable++; return false; }
  stats.capped++;
  return null;
}

/** Counts, for tests and probes: walkFeasible's calls and the expansions it spent (all, and the last call's). */
export const walkStats = { calls: 0, expanded: 0, last: 0 };

/**
 * The openings of a landblock's outside doorways (cell exits, b == 0xFFFF in a wall) as walls across them, one list per graph. An outside walk that goes
 * through an opening is a walk through a building, not over the landscape: a passage into one of its rooms (an entrance hall, a corridor with doors in
 * it) is closed by doors the graph does not know, and the way in by another entrance is the one the planner's own probe then searches for in vain
 * (a building with two entrances, one reachable from the outside only through the other's corridor, whose doors are shut).
 * A floor opening (a roof hatch, a stair's hole) is no wall doorway and has none.
 */
function wallsWithOpenings(g: CellGraph): WallSeg[] | undefined {
  const walls = g.walls;
  if (!walls?.length) return walls;
  let list = openingWalls.get(walls);
  if (list) return list;
  list = [...walls];
  const exits: CellDoor[] = [];
  for (const doors of g.doors.values()) for (const d of doors) if (d.b === 0xFFFF && Math.abs(d.normal.z) <= 0.7 && !d.slanted) exits.push(d);
  // A gateway (a gate house's passage: a doorway on each side, a straight way between them) is open ground: the walk goes through it. A passage that turns
  // between its doorways, with rooms and doorways in it, is a way into the building, and doors the graph does not know can shut it. Each pair is asked
  // once, and only within GATEWAY_MAX_M of each other: a passage is a few metres long, and a town's exits far apart are never its two ends.
  const gateway = new Set<CellDoor>();
  for (let i = 0; i < exits.length; i++) for (let j = i + 1; j < exits.length; j++) {
    const a = exits[i], b = exits[j];
    if (gateway.has(a) && gateway.has(b)) continue;
    if (Math.hypot(a.at.x - b.at.x, a.at.y - b.at.y) > GATEWAY_MAX_M) continue;
    if (throughPassage(g, a, b)) { gateway.add(a); gateway.add(b); }
  }
  for (const d of exits) {
    if (gateway.has(d)) continue;
    const h = Math.hypot(d.normal.x, d.normal.y);
    if (h < 0.5) continue;
    const half = d.half ?? Math.max(0.5, ((d.extent?.maxX ?? 0) - (d.extent?.minX ?? 0)) / 2 || 1);
    const tx = -d.normal.y / h, ty = d.normal.x / h;
    const feet = d.bottom ?? d.at.z - 1.4;
    list.push({ x0: d.at.x - tx * half, y0: d.at.y - ty * half, x1: d.at.x + tx * half, y1: d.at.y + ty * half, zMin: feet - 0.1, zMax: feet + (d.height && d.height > 0 ? d.height : 2.5) });
  }
  openingWalls.set(walls, list);
  return list;
}
const openingWalls = new WeakMap<WallSeg[], WallSeg[]>();

/** The way between two outside doorways of a gateway is at most this many times the straight line between them. */
export const GATEWAY_STRAIGHT_RATIO = 1.15;
/** The line between a gateway's two ends is at least this parallel (cosine) to its doorways' normals. */
export const GATEWAY_ALIGNED = 0.9;
/** The two ends of a gateway stand at most this far apart (m). */
export const GATEWAY_MAX_M = 30;
/** Whether outside doorways `d` and `o` are the two ends of a gateway: opening onto opposite sides, a way through the rooms between them nearly straight. */
function throughPassage(g: CellGraph, d: CellDoor, o: CellDoor): boolean {
  const straight = Math.hypot(o.at.x - d.at.x, o.at.y - d.at.y);
  if (straight < 1 || !doorwaysFaceApart(g, d, o)) return false;
  // A straight passage runs along its doorways' normals: the line from one to the other is (nearly) parallel to them. A cheap test before the route.
  const hd = Math.hypot(d.normal.x, d.normal.y);
  if (hd < 0.5 || Math.abs((o.at.x - d.at.x) * d.normal.x + (o.at.y - d.at.y) * d.normal.y) / (hd * straight) < GATEWAY_ALIGNED) return false;
  const way = findRoute(g, d.a, d.at, o.a, o.at);
  if (!way) return false;
  let len = 0, p: Vec3 = d.at;
  for (const q of way) { len += Math.hypot(q.x - p.x, q.y - p.y); p = q; }
  return len <= GATEWAY_STRAIGHT_RATIO * straight;
}

/** A shared allowance a planning call spends its walk-around checks from; `over` says it ran out (the answers after that are not to be trusted or kept). */
export interface WalkMeter { left: number; over: boolean; /** The kept answers this meter has been charged for already (a question asked twice in one planning call is paid once). */ paid?: Map<CellDoor, Set<string>> }
export const newWalkMeter = (): WalkMeter => ({ left: VIA_WALK_BUDGET, over: false });

export const WALL_BUCKET_M = 8;
const wallBuckets = new WeakMap<WallSeg[], Map<number, WallSeg[]>>();
export const bucketKey = (bx: number, by: number): number => (bx + 4096) * 8192 + (by + 4096);

/** The walls bucketed on a WALL_BUCKET_M grid by their boxes, built once per walls list. */
export function wallIndex(walls: WallSeg[]): Map<number, WallSeg[]> {
  let idx = wallBuckets.get(walls);
  if (idx) return idx;
  idx = new Map();
  for (const w of walls) {
    const x0 = Math.floor(Math.min(w.x0, w.x1) / WALL_BUCKET_M), x1 = Math.floor(Math.max(w.x0, w.x1) / WALL_BUCKET_M);
    const y0 = Math.floor(Math.min(w.y0, w.y1) / WALL_BUCKET_M), y1 = Math.floor(Math.max(w.y0, w.y1) / WALL_BUCKET_M);
    for (let bx = x0; bx <= x1; bx++) for (let by = y0; by <= y1; by++) {
      const k = bucketKey(bx, by);
      const list = idx.get(k);
      if (list) list.push(w); else idx.set(k, [w]);
    }
  }
  wallBuckets.set(walls, idx);
  return idx;
}

/** Calls `visit` on the walls whose buckets the box touches (a wall may come more than once); stops, and says so, when it returns true. */
export function anyWallIn(walls: WallSeg[], minX: number, minY: number, maxX: number, maxY: number, visit: (w: WallSeg) => boolean): boolean {
  const idx = wallIndex(walls);
  const x1 = Math.floor(maxX / WALL_BUCKET_M), y1 = Math.floor(maxY / WALL_BUCKET_M);
  for (let bx = Math.floor(minX / WALL_BUCKET_M); bx <= x1; bx++) for (let by = Math.floor(minY / WALL_BUCKET_M); by <= y1; by++) {
    const list = idx.get(bucketKey(bx, by));
    if (list) for (const w of list) if (visit(w)) return true;
  }
  return false;
}

/**
 * The height the body's span is measured from at a place on the way from `a` to `b` (feet): the terrain there plus how far above it the lower end
 * stands (a body on a foundation walks on at that height over a hillside; one on the ground, to a terrace doorstep up the stair, walks the ground:
 * the raised end does not lift the line). Without terrain in the graph, the lower end's own height.
 */
function bandRef(g: CellGraph, a: Vec3, b: Vec3): (x: number, y: number) => number {
  const t = g.terrain;
  return bandRefFrom(t ? (x, y) => TerrainCollision.sampleHeight(t.heights, x, y, t.bx, t.by) : null, (p) => p.x >= 0 && p.x <= 192 && p.y >= 0 && p.y <= 192, a, b);
}

/**
 * bandRef's rule for any ground: `ground` the terrain height at a point (null: none known, the lower end's own height), `inBlock` whether a point
 * is on the terrain that `ground` knows (an end off it would sample the edge's height, not its own: its offset is not read). navGeom reads it over
 * a 3 x 3 union of landblocks.
 */
export function bandRefFrom(ground: ((x: number, y: number) => number) | null, inBlock: (p: Vec3) => boolean, a: Vec3, b: Vec3): (x: number, y: number) => number {
  if (!ground) { const z = Math.min(a.z, b.z); return () => z; }
  // An end off the block counts as standing on the ground (offset 0): dropping it from the minimum would let a raised doorstep at the other end lift the band over every ground wall.
  const offs = [a, b].filter(inBlock).map((p) => p.z - ground(p.x, p.y));
  const off = offs.length < 2 ? Math.min(0, ...offs) : Math.min(...offs);
  return (x, y) => ground(x, y) + off;
}

/** Whether a wall's height span reaches into the body's span at that reference height. */
export const inBand = (w: WallSeg, ref: number): boolean => w.zMax > ref + WALL_BAND_LO_M && w.zMin < ref + WALL_BAND_HI_M;

/**
 * Whether the segment (x0,y0)-(x1,y1), a body's step, crosses a wall whose span reaches into the body's span there. `tMax` ends the part of the
 * line that counts (1 = all of it).
 */
function stepHitsWall(walls: WallSeg[], ref: (x: number, y: number) => number, x0: number, y0: number, x1: number, y1: number, tMax: number): boolean {
  const dx = x1 - x0, dy = y1 - y0;
  return anyWallIn(walls, Math.min(x0, x1) - 0.01, Math.min(y0, y1) - 0.01, Math.max(x0, x1) + 0.01, Math.max(y0, y1) + 0.01, (w) => {
    const ex = w.x1 - w.x0, ey = w.y1 - w.y0;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) return false;
    const t = ((w.x0 - x0) * ey - (w.y0 - y0) * ex) / den;
    const u = ((w.x0 - x0) * dy - (w.y0 - y0) * dx) / den;
    if (t <= 0 || t >= tMax || u < 0 || u > 1) return false;
    return inBand(w, ref(x0 + t * dx, y0 + t * dy));
  });
}

/**
 * Whether the planner can find the way over the landscape from `a` to `b` (CellGraph.walls across the way): a coarse A* (WALK_GRID_M, 8 neighbours, the
 * same Euclidean distance to the goal as the planner's) within `budget` expansions (WALK_BUDGET: the number the planner's own 4000-point cap comes to
 * on this grid). A wall with a way round its end is found at once; a long wall with one gate in it floods the basin in front of it, as the planner
 * does (run 10's castle). No wall in the box of the two ends and the planner's margin: yes, without a search. `meter` is spent from, and says when it
 * ran out (the answer is then "yes", for the caller to discard).
 */
export function walkFeasible(g: CellGraph, a: Vec3, b: Vec3, opts: { budget?: number; meter?: WalkMeter; openings?: boolean } = {}): boolean {
  walkStats.calls++;
  walkStats.last = 0;
  const walls = opts.openings ? wallsWithOpenings(g) : g.walls;
  if (!walls?.length) return true;
  const budget = opts.budget ?? WALK_BUDGET, meter = opts.meter;
  if (meter?.over) return true;
  const ref = bandRef(g, a, b);
  const minX = Math.min(a.x, b.x) - WALK_MARGIN_M, maxX = Math.max(a.x, b.x) + WALK_MARGIN_M, minY = Math.min(a.y, b.y) - WALK_MARGIN_M, maxY = Math.max(a.y, b.y) + WALK_MARGIN_M;
  if (!anyWallIn(walls, minX, minY, maxX, maxY, (w) => inBand(w, ref((w.x0 + w.x1) / 2, (w.y0 + w.y1) / 2)) || inBand(w, ref(w.x0, w.y0)) || inBand(w, ref(w.x1, w.y1)))) return true;
  const verdict = geoWalkVerdict(g, a, b, !!opts.openings);
  if (verdict !== null) return verdict;
  const key = (i: number, j: number): number => (i + 4096) * 8192 + (j + 4096);
  const h = (i: number, j: number): number => Math.hypot(a.x + i * WALK_GRID_M - b.x, a.y + j * WALK_GRID_M - b.y);
  const best = new Map<number, number>([[key(0, 0), 0]]);
  const open: Array<{ i: number; j: number; g: number; f: number }> = [{ i: 0, j: 0, g: 0, f: h(0, 0) }];
  const closed = new Set<number>();
  let expanded = 0;
  const done = (answer: boolean): boolean => { walkStats.expanded += expanded; walkStats.last = expanded; if (meter) meter.left -= expanded; return answer; };
  while (open.length) {
    let k = 0;
    for (let n = 1; n < open.length; n++) if (open[n].f < open[k].f) k = n;
    const c = open.splice(k, 1)[0];
    const ck = key(c.i, c.j);
    if (closed.has(ck)) continue;
    closed.add(ck);
    const cx = a.x + c.i * WALK_GRID_M, cy = a.y + c.j * WALK_GRID_M;
    if (h(c.i, c.j) <= WALK_GRID_M * 1.25 && !stepHitsWall(walls, ref, cx, cy, b.x, b.y, 1)) return done(true);
    if (++expanded > budget) return done(false);
    if (meter && meter.left - expanded < 0) { meter.over = true; return done(true); }
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      if (!di && !dj) continue;
      const ni = c.i + di, nj = c.j + dj, x1 = a.x + ni * WALK_GRID_M, y1 = a.y + nj * WALK_GRID_M;
      if (x1 < minX || x1 > maxX || y1 < minY || y1 > maxY) continue;
      const nk = key(ni, nj);
      if (closed.has(nk)) continue;
      const ng = c.g + Math.hypot(di, dj) * WALK_GRID_M;
      if (ng >= (best.get(nk) ?? Infinity)) continue;
      if (stepHitsWall(walls, ref, cx, cy, x1, y1, 1)) continue;
      best.set(nk, ng);
      open.push({ i: ni, j: nj, g: ng, f: ng + h(ni, nj) });
    }
  }
  return done(false);
}

/** The answers doorwayOpenFrom has given, per graph (and walls list) and doorway, by where the start was to the nearest MEMO_START_M. */
const doorMemo = new WeakMap<CellGraph, { walls: WallSeg[] | undefined; byDoor: Map<CellDoor, Map<string, { open: boolean; cost: number }>>; n: number }>();
export const MEMO_START_M = 4;
export const MEMO_MAX = 4096;

/**
 * Whether a body on the landscape at `from` can walk to outside doorway `e` (walkFeasible): to its doorstep when that is on the terrain, else
 * (a doorway up a ramp or stair, a terrace) to the nearest few places its surfaces meet the terrain, the foot of the way up. A doorway whose
 * surfaces are known but meet the terrain nowhere it can reach (a courtyard's stair behind the front wall) is not. Answers are kept per graph
 * for starts in the same MEMO_START_M square (and 2 m of height), up to MEMO_MAX of them; with a `budget` or `meter` of its own they are not kept.
 */
export function doorwayOpenFrom(g: CellGraph, e: CellDoor, from: Vec3, opts: { budget?: number; meter?: WalkMeter; openings?: boolean } = {}): boolean {
  if (!g.walls?.length) return true;
  // Not kept with a budget of its own (but the retry's larger one, DETOUR_BUDGET_FACTOR times the first, which has its own key), nor with a tall wall within a square's reach of the start: there the two sides of a wall are one square.
  const keep = (opts.budget === undefined || opts.budget === WALK_BUDGET * DETOUR_BUDGET_FACTOR) && !wallNear((opts.openings ? wallsWithOpenings(g) : undefined) ?? g.walls, from, MEMO_START_M);
  let memo = doorMemo.get(g);
  if (!memo || memo.walls !== g.walls) { memo = { walls: g.walls, byDoor: new Map(), n: 0 }; doorMemo.set(g, memo); }
  const k = `${Math.round(from.x / MEMO_START_M)},${Math.round(from.y / MEMO_START_M)},${Math.round(from.z / 2)}${opts.openings ? 'o' : ''}${opts.budget === undefined ? '' : 'b'}${entranceGeo.enabled ? 'g' : ''}`;
  if (keep) {
    const hit = memo.byDoor.get(e)?.get(k);
    if (hit) {
      // A kept answer costs the planning call what it cost when it was worked out, so a call that repeats an earlier one meets the same ceiling.
      const m = opts.meter;
      if (m && !m.over && !paidFor(m, e, k)) { m.left -= hit.cost; if (m.left < 0) m.over = true; }
      return hit.open;
    }
  }
  const step = doorstep(g, e);
  const feet = g.exitFloors?.get(e)?.length ? g.exitContacts?.get(e) : undefined;
  const o = { budget: opts.budget, meter: opts.meter, openings: opts.openings };
  const spent = walkStats.expanded;
  const answer = !feet?.length
    ? walkFeasible(g, from, step, o)
    : [...feet].sort((p, q) => Math.hypot(p.x - from.x, p.y - from.y) - Math.hypot(q.x - from.x, q.y - from.y)).slice(0, 3).some((c) => walkFeasible(g, from, c, o));
  if (keep && !opts.meter?.over) {
    if (memo.n >= MEMO_MAX) { memo.byDoor.clear(); memo.n = 0; }
    let per = memo.byDoor.get(e);
    if (!per) { per = new Map(); memo.byDoor.set(e, per); }
    per.set(k, { open: answer, cost: walkStats.expanded - spent });
    memo.n++;
    if (opts.meter) paidFor(opts.meter, e, k); // worked out in this call: already paid for
  }
  return answer;
}

/** Marks a kept answer as paid for by this meter; true if it already was. */
function paidFor(m: WalkMeter, e: CellDoor, k: string): boolean {
  const per = (m.paid ??= new Map()).get(e) ?? new Set<string>();
  m.paid.set(e, per);
  if (per.has(k)) return true;
  per.add(k);
  return false;
}

/** Whether a wall that reaches into the body's span at `p` (feet) has its box within `r` of it. */
function wallNear(walls: WallSeg[], p: Vec3, r: number): boolean {
  return anyWallIn(walls, p.x - r, p.y - r, p.x + r, p.y + r, (w) =>
    w.zMax > p.z + WALL_BAND_LO_M && w.zMin < p.z + WALL_BAND_HI_M
    && Math.max(w.x0, w.x1) >= p.x - r && Math.min(w.x0, w.x1) <= p.x + r && Math.max(w.y0, w.y1) >= p.y - r && Math.min(w.y0, w.y1) <= p.y + r);
}

/**
 * Whether the straight line from `a` to `b` (a walk across the landscape) is stopped by one of the landblock's walls (CellGraph.walls): a segment
 * crossing it whose height span reaches into the body's span (WALL_BAND_LO_M..WALL_BAND_HI_M above the local ground, bandRef).
 */
export function outdoorBlocked(g: CellGraph, a: Vec3, b: Vec3): boolean {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1e-6 || !g.walls?.length) return false;
  return stepHitsWall(g.walls, bandRef(g, a, b), a.x, a.y, b.x, b.y, 1 - WALL_END_SLACK_M / len);
}

/**
 * A route point: a doorway's centroid (`floor` when it is a horizontal portal, |normal.z| > 0.7) or the target.
 * `feet` is a wall doorway's floor height, where a body's feet pass through it. The centroid is
 * 1.25–1.55 m above that in a 2.5–3.1 m door: the Holtburg tavern, 2026-10-09.
 */
export type RoutePoint = Vec3 & { floor?: boolean; feet?: number; drop?: number; landing?: number;
  /** A wall doorway's opening top (its floor `feet` plus its height): a ramp may cross it well above its floor. */
  top?: number;
  /** The route's end: where a body stands to deal with a goal across a counter or window (counterSpot), not the goal itself. */
  across?: boolean;
  /**
   * Reached by a running jump across a floorless cell (RouteOptions.jumpAcross): the gap's width, metres. The doorway
   * at the near lip is left out of the route: the walk's jump search finds the edge and the leap (navPlanner).
   */
  leap?: number;
  /**
   * A wall doorway's plane (landblock-local): its centre, the unit horizontal normal and the half width along it. The walker counts the
   * doorway passed when a tick's step crosses this plane inside its extent (AgentApi doorwayCrossed): a run of 2 m a tick passes a
   * doorway 1 m to the side of its point and a distance test never sees it. Only on the doorway's own point (not a doorstep, a leap's
   * landing or a slanted split's foot), whose centre is `plane`'s.
   */
  plane?: { x: number; y: number; nx: number; ny: number; half: number } };
const withFeet = (d: CellDoor, p: Vec3): RoutePoint => {
  const plane = p === d.at && d.half !== undefined && !d.slanted && Math.abs(d.normal.z) <= 0.7 ? planeOf(d) : undefined;
  return d.bottom === undefined && !plane ? p : { ...p, ...(d.bottom === undefined ? {} : { feet: d.bottom, ...(d.height !== undefined && d.height > 0 ? { top: d.bottom + d.height } : {}) }), ...(plane ? { plane } : {}) };
};
function planeOf(d: CellDoor): { x: number; y: number; nx: number; ny: number; half: number } {
  const h = Math.hypot(d.normal.x, d.normal.y) || 1;
  return { x: d.at.x, y: d.at.y, nx: d.normal.x / h, ny: d.normal.y / h, half: d.half! };
}

/** Two points within 1 cm: the same doorway (each side's copy of a door shares its centroid). */
export const samePoint = (p: Vec3, q: Vec3): boolean => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) < 0.01;

/**
 * The shortest route from `from` in cell `fromCell` to `to` in cell `toCell`:
 * the doorway centroids to pass through, then `to`. Doorways at an `avoid`
 * point are left out (a floor portal found to be a drop, not a stair). Nodes are the doors;
 * two doors of one cell are joined by their straight-line distance. A door is
 * shared by the cells on both sides, so its two halves (each cell's own copy)
 * are merged by key a<b. Returns null when no route exists.
 */
export function findRoute(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, avoid: Vec3[] = [], opts: RouteOptions = {}): RoutePoint[] | null {
  // Through body-sized openings when there's a way; any opening beats none.
  const all = opts.avoid?.length ? [...avoid, ...opts.avoid] : avoid;
  return searchRoute(g, fromCell, from, toCell, to, all, true, opts) ?? (opts.bodyOnly ? null : searchRoute(g, fromCell, from, toCell, to, all, false, opts));
}

/**
 * `maxDrop`: the highest fall through a floor opening the route may take (metres; default no limit).
 * The agent sets it from the fall damage the player's health can take (jumpPlan.safeDropHeight).
 */
export interface RouteOptions {
  maxDrop?: number;
  /**
   * Where a door stands that a Use did not open (locked, or opened only by a key or a quest item): every doorway
   * within CLOSED_DOOR_M of one is left out of the route. The Holtburg drudge statue's Pedestal Weak Spot (a Door
   * weenie in the pedestal's opening 0xA9B40178) sent a walk to open it again and again (2026-10-11).
   */
  closed?: Vec3[];
  /**
   * Doorways (their centroids, as a route point gives them) the walk found it can't pass: a fall through a
   * floor opening with a rail round it higher than the player's jump clears. The AC1999 tutorial's balcony
   * fence is 2 m tall: below Jump 65 the way down is the ramp and the key room's locked door (2026-10-11).
   */
  avoid?: Vec3[];
  /** Only openings a body walks through (no window or counter as a last resort). */
  bodyOnly?: boolean;
  /**
   * The widest gap (metres, seen from above) the player's running jump crosses with room to land: a route may go
   * across a floorless cell from one wall doorway to another at the same height (LEAP_RISE_M) no farther apart.
   * The doll dungeon's upper floor (landblock 0x0290) is two halves joined only across the 10 m rift 0x029002E7 over a
   * 42 m shaft; the far half's ramps are the way down to its lower floors (2026-10-16). Unset: no leaps.
   */
  jumpAcross?: number;
  /**
   * Leaps not to take, by where they land (a route point's leap point, LEAP_LAND_M past the far lip): a leap whose landing
   * doorway is within NO_LEAP_NEAR_M of one is left out, in that direction only. The agent fills it with the leaps its
   * own jump failed this session (no take-off found, or came down short). Mountain Keep's 7.1 m corner leap over the pit
   * 0x01D202A7 from 0x02A6 to 0x029D was planned into every walk to 0x01D20340 from the east, 20+ times on 2026-10-17,
   * though no take-off search found it from that side (soldier.log 20:27:33Z: 1566 points) and the one jump came down
   * short (04:22Z); the other way (0x029D → 0x02A6) carries.
   */
  noLeapTo?: Vec3[];
  /**
   * Filled (when given) with every cell a body gets to from the start by the route's own rules when no route reaches the
   * goal: the part of the dungeon you can walk (routeCutOff). Air cells are left out.
   */
  reached?: Set<number>;
}

/** A leap left out (RouteOptions.noLeapTo) lands this near (m, seen from above; within 2 m of height) its landing doorway. */
export const NO_LEAP_NEAR_M = 2.5;
/** A leap's two doorways may differ this much in sill height (m): across, not up onto a ledge. */
export const LEAP_RISE_M = 1;
/** A leap across a gap costs this much extra route length: a walk round up to this much longer is taken instead. */
export const LEAP_PENALTY_M = 20;

/** How near a doorway a door that would not open stands (seen from above; within 3 m of height). */
export const CLOSED_DOOR_M = 2.5;
const shutIn = (d: CellDoor, closed: Vec3[] | undefined): boolean => {
  const at = d.slanted ? slantFoot(d) : d.at;
  return !!closed?.some((c) => Math.hypot(c.x - at.x, c.y - at.y) <= CLOSED_DOOR_M && Math.abs(c.z - (d.bottom ?? d.at.z)) <= 3);
};

/**
 * Where a slanted split (CellDoor.slanted) meets the lower cell's floor, under its centroid's line of steepest descent:
 * the point a body walks through it at (the plane's low edge, at its bottom). Its centroid is the plane's middle, over
 * the lower floor but up on the upper side's slope: Tusker Habitat's 0x0107 / 0x0108 split centroid (12.8, −60, −10.3)
 * has its low edge at (10, −60, −12), where the sunken strip 0x0108 meets the room's flat floor.
 */
export function slantFoot(d: CellDoor): Vec3 {
  const nz = d.normal.z;
  if (d.bottom === undefined || Math.abs(nz) < 1e-6) return d.at;
  // The plane's height gradient (dz/dx, dz/dy); down it from the centroid to the bottom.
  const gx = -d.normal.x / nz, gy = -d.normal.y / nz, g2 = gx * gx + gy * gy;
  if (g2 < 1e-6) return d.at;
  const k = (d.at.z - d.bottom) / g2;
  return { x: d.at.x - gx * k, y: d.at.y - gy * k, z: d.bottom };
}

/**
 * A fall through an opening costs this much extra route length: a walk round by stairs or a ramp up
 * to this much longer is taken instead (the agent walks when a walk exists, and drops only when not).
 */
export const DROP_PENALTY_M = 30;

/**
 * Passing door `d` from inside cell `c`: up through a floor opening only where a stair climbs to it,
 * down through one by its stair or as a fall onto a floor under it no higher than `maxDrop`.
 */
function passable(d: CellDoor, c: number, maxDrop: number): boolean {
  if (d.below === undefined || d.climb) return true;
  if (d.below === c) return false; // up through a hole in the ceiling: no floor reaches it
  return d.landing !== null && d.landing !== undefined && d.at.z - d.landing <= maxDrop;
}

/**
 * Whether a body walks through door `d` out of cell `c` to another cell on foot with no fall: the route search's own rule
 * at `maxDrop: 0` with `bodyOnly` (an outside doorway, a window or counter too low for a body, and a fall are out). Patrol's
 * dungeon tour orders its points by walk distance over exactly these doors (dreamweave/autoplay/dungeonTour.ts).
 */
export function walksNoFall(d: CellDoor, c: number): boolean {
  return d.b !== 0xFFFF && !tooLow(d) && passable(d, c, 0);
}

/** How far either side of a wall doorway's centre the sill probe reads the floor (m): a stride's worth. */
export const SILL_PROBE_M = 0.5;
export interface Sill {
  /** The far floor's height over the near one (m): positive is a step or ledge UP when passing the doorway out of the near cell. */
  rise: number;
  /** A point on the near cell's floor a stride before the doorway, and one on the far cell's floor a stride past it. */
  near: Vec3; far: Vec3;
}
/**
 * The sill rise of wall doorway `d` passed out of cell `from` (one of its two cells): the far cell's floor a stride past the
 * doorway over the near cell's floor a stride before it, read from the cells' walkable floors. null when the graph has no floors
 * or centres to say, or either floor is missing there (no verdict: treat it as walkable, as the route search always has).
 * A ledge a body has to jump onto reads above WALK_STEP_UP_M; a stair top or a threshold reads under it.
 */
export function sillRise(g: CellGraph, d: CellDoor, from: number): Sill | null {
  if (d.b === 0xFFFF || Math.abs(d.normal.z) > 0.7) return null;
  const to = from === d.a ? d.b : from === d.b ? d.a : null;
  const ca = g.centers?.get(d.a);
  const fl = g.floors?.get(from >>> 0), tl = to === null ? undefined : g.floors?.get(to >>> 0);
  if (to === null || !ca || !fl || !tl) return null;
  const hl = Math.hypot(d.normal.x, d.normal.y);
  if (hl < 1e-6) return null;
  const nx = d.normal.x / hl, ny = d.normal.y / hl;
  // Which way is cell `a`: along the normal when the centre is on its positive side.
  const towardA = nx * (ca.x - d.at.x) + ny * (ca.y - d.at.y) >= 0 ? 1 : -1;
  const sgn = from === d.a ? towardA : -towardA;
  const feet = d.bottom ?? d.at.z;
  const nxp = d.at.x + sgn * nx * SILL_PROBE_M, nyp = d.at.y + sgn * ny * SILL_PROBE_M;
  const fxp = d.at.x - sgn * nx * SILL_PROBE_M, fyp = d.at.y - sgn * ny * SILL_PROBE_M;
  const nz = floorUnder(fl, nxp, nyp, feet + CLIMB_REACH_M), fz = floorUnder(tl, fxp, fyp, feet + CLIMB_REACH_M + 1);
  if (nz === null || fz === null) return null;
  return { rise: fz - nz, near: { x: nxp, y: nyp, z: nz }, far: { x: fxp, y: fyp, z: fz } };
}
/**
 * What a sill rise asks of a body: 'walk' (a step: WALK_STEP_UP_M, the stride the collision climbs), 'steep' (up to
 * STAIR_SILL_RISE_M: a ramp or a stair's last riser may be walked, a ledge cannot: the walk is kept, priced as a walk, and
 * left for the verifier to refuse, with the hop beside it), 'jump' (above that: a ledge, never walked).
 */
export function sillClass(rise: number): 'walk' | 'steep' | 'jump' {
  return rise <= WALK_STEP_UP_M + 0.01 ? 'walk' : rise <= STAIR_SILL_RISE_M ? 'steep' : 'jump';
}

/**
 * A doorway's node key in the door net: its two cells, the smaller id first, `${a}:${b}` (the two cells' copies of one doorway share it).
 * It is also the key a caller puts in the route planner's `lockedDoors` set.
 */
export const doorKey = (a: number, b: number): string => (a < b ? `${a}:${b}` : `${b}:${a}`);

/** One edge out of a node of the door net: to door node `to`, through cell `cell`; `leap` is the gap's width when it is a leap across an air cell. */
export interface DoorEdge { to: string; cell: number; leap?: number }
/**
 * The door net a route search runs over: its nodes are the doorways (keyed a<b, the two cells' copies merged), plus START and GOAL,
 * and `edgesFrom` lists the moves the route's own rules allow out of a node (a doorway of the same cell, a fall through a floor
 * opening, a leap across an air cell, the goal). `findRoute` and the whole-route planner (routePlanner.ts) both read it, so one
 * set of rules says which doorways join.
 */
export interface DoorNet {
  START: string; GOAL: string;
  /** Doorway key -> where a body goes through it (the route point). */
  pos: Map<string, RoutePoint>;
  door: Map<string, CellDoor>;
  cellsOf: Map<string, number[]>;
  posOf(n: string): RoutePoint;
  cellsAt(n: string): number[];
  edgesFrom(n: string): DoorEdge[];
}

export function buildDoorNet(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, avoid: Vec3[], bodySized: boolean, opts: RouteOptions = {}): DoorNet {
  const maxDrop = opts.maxDrop ?? Infinity;
  fromCell >>>= 0; toCell >>>= 0;
  const key = (d: CellDoor): string => doorKey(d.a, d.b);
  // Node positions: average both sides' centroid copies (they coincide up to float error).
  const pos = new Map<string, RoutePoint>();
  const door = new Map<string, CellDoor>();
  const cellsOf = new Map<string, number[]>();
  // The no-fall body-sized case of `usable` plus `passable` is also exported as walksNoFall (Patrol's dungeon tour orders its points over
  // those doors): change one, change both.
  const usable = (d: CellDoor): boolean => d.b !== 0xFFFF && !(bodySized && tooLow(d)) && !avoid.some((a) => samePoint(a, d.at)) && !shutIn(d, opts.closed);
  for (const [cell, list] of g.doors) for (const d of list) {
    if (!usable(d)) continue;
    const k = key(d);
    if (!door.has(k)) door.set(k, d);
    if (!pos.has(k)) {
      const fall = d.below !== undefined && !d.climb && d.landing !== null && d.landing !== undefined;
      pos.set(k, Math.abs(d.normal.z) > 0.7 && !d.slanted ? { ...(d.climb ? climbAim(g, d) ?? lowerCopy(g, d).at : d.at), floor: true, ...(fall ? { drop: d.at.z - d.landing!, landing: d.landing! } : {}) } : withFeet(d, d.slanted ? slantFoot(d) : d.at));
    }
    const cs = cellsOf.get(k) ?? [];
    cs.push(cell);
    cellsOf.set(k, cs);
  }
  const doorsIn = (cell: number): string[] => (g.doors.get(cell) ?? []).filter(usable).map(key);
  const START = 'start', GOAL = 'goal';
  const posOf = (n: string): RoutePoint => (n === START ? from : n === GOAL ? to : pos.get(n)!);
  const floorSide = (n: string, c: number): boolean => (cellsOf.get(n) ?? []).some((x) => x !== c && !g.airCells?.has(x));
  /** From wall doorway `n` into air cell `c` across to wall doorway `m` of it: the gap's width when a jump makes it. */
  const leapAcross = (n: string, m: string, c: number): number | undefined => {
    const reach = opts.jumpAcross;
    if (!reach || n === START || m === GOAL) return undefined;
    const dn = door.get(n), dm = door.get(m);
    if (!dn || !dm || Math.abs(dn.normal.z) > 0.7 || Math.abs(dm.normal.z) > 0.7) return undefined;
    if (Math.abs((dn.bottom ?? dn.at.z) - (dm.bottom ?? dm.at.z)) > LEAP_RISE_M) return undefined;
    const w = Math.hypot(dn.at.x - dm.at.x, dn.at.y - dm.at.y);
    if (opts.noLeapTo?.some((p) => Math.hypot(p.x - dm.at.x, p.y - dm.at.y) <= NO_LEAP_NEAR_M && Math.abs(p.z - (dm.bottom ?? dm.at.z)) < 2)) return undefined;
    // Floor on both sides: a leap from a ledge to a ledge, never on into more air.
    return w <= reach && floorSide(n, c) && floorSide(m, c) ? w : undefined;
  };
  /** Whether doorways `n` and `m` of floorless cell `c` stand on one bridge through it (bridgeAcross). */
  const bridged = (n: string, m: string, c: number): boolean => {
    const dn = door.get(n), dm = door.get(m);
    return !!dn && !!dm && bridgeAcross(g, c, dn, dm);
  };
  /**
   * Whether doorway `n` of floorless cell `c` is a floor opening a stair climbs up through into `c` and `m` is a wall doorway
   * of `c` on that stair's top (stairExit): the body that came up the stair stands on its top and walks out of the cell by
   * `m`, with no air to cross. The mirror of the descent (a wall doorway in, a floor opening out), which is exempt above. A
   * doorway across the air, or up a shaft above a small opening (a ladder-like climb), still needs a leap. `climb` is
   * also set by the slanted-split and thin-air-cell rules in loadCellGraph, so a stair that climbs on through a thin slab
   * cell, or a slanted split, is entered the same way. A pit (climb false) is no way in; a graph with no floors says nothing.
   */
  const climbedInto = (n: string, m: string, c: number): boolean => {
    const dn = door.get(n), dm = door.get(m);
    if (!dn || !dm || !dn.climb || dn.below === undefined || dn.below === c) return false;
    if (Math.abs(dn.normal.z) <= 0.7 || Math.abs(dm.normal.z) > 0.7) return false;
    return stairExit(g, dn, dm, c)?.ok ?? false;
  };
  // Cells a node touches: start/goal are inside one cell, a door joins two.
  const cellsAt = (n: string): number[] => (n === START ? [fromCell] : n === GOAL ? [toCell] : cellsOf.get(n) ?? []);
  const edgesFrom = (n: string): DoorEdge[] => {
    const out: DoorEdge[] = [];
    for (const c of cellsAt(n)) {
      const next = doorsIn(c);
      if (c === toCell) next.push(GOAL);
      for (const m of next) {
        if (m === n) continue;
        const dm = door.get(m);
        if (dm && !passable(dm, c, maxDrop)) continue;
        // In a cell with no floor the only way on is down through its floor opening (from where we
        // stand, any way: a body reported in one is at its edge, or already falling), a jump across it, or
        // on from the top of the stair that climbed into it (climbedInto).
        let leap: number | undefined;
        if (n !== START && g.airCells?.has(c) && m !== GOAL && !(dm && dm.below !== undefined && dm.below !== c) && !climbedInto(n, m, c) && !bridged(n, m, c)) {
          leap = leapAcross(n, m, c);
          if (leap === undefined) continue;
        }
        out.push(leap === undefined ? { to: m, cell: c } : { to: m, cell: c, leap });
      }
    }
    return out;
  };
  return { START, GOAL, pos, door, cellsOf, posOf, cellsAt, edgesFrom };
}

function searchRoute(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, avoid: Vec3[], bodySized: boolean, opts: RouteOptions = {}): RoutePoint[] | null {
  fromCell >>>= 0; toCell >>>= 0;
  if (fromCell === toCell) return [...(surfaceLeg(g, fromCell, from, to) ?? []), to];
  const { START, GOAL, door, cellsOf, posOf, edgesFrom } = buildDoorNet(g, fromCell, from, toCell, to, avoid, bodySized, opts);
  const best = new Map<string, number>([[START, 0]]);
  const prev = new Map<string, string>();
  const open = new Set<string>([START]);
  const done = new Set<string>();
  // Doors reached by a leap across an air cell, and the gap's width.
  const leapTo = new Map<string, number>();
  // The cell each node was reached through (the move's own cell): a leg between two points of one cell that climbs storeys is routed over its surfaces.
  const via = new Map<string, number>();
  while (open.size) {
    let n = '', nd = Infinity;
    for (const o of open) { const d = best.get(o)!; if (d < nd) { nd = d; n = o; } }
    open.delete(n);
    if (n === GOAL) break;
    done.add(n);
    for (const { to: m, leap, cell } of edgesFrom(n)) {
      if (done.has(m)) continue;
      const d = nd + dist(posOf(n), posOf(m)) + (posOf(m).drop !== undefined ? DROP_PENALTY_M : 0) + (leap !== undefined ? LEAP_PENALTY_M : 0);
      if (d < (best.get(m) ?? Infinity)) {
        best.set(m, d); prev.set(m, n); open.add(m); via.set(m, cell);
        if (leap !== undefined) leapTo.set(m, leap); else leapTo.delete(m);
      }
    }
  }
  if (!best.has(GOAL)) {
    if (opts.reached) {
      opts.reached.add(fromCell);
      for (const k of best.keys()) for (const c of cellsOf.get(k) ?? []) if (!g.airCells?.has(c)) opts.reached.add(c);
    }
    return null;
  }
  const nodes: string[] = [];
  for (let n = GOAL; n !== START; n = prev.get(n)!) nodes.unshift(n);
  // A wall doorway into a floorless cell, with the route's next step a fall through that cell's floor
  // opening, is not a point a body stands on: the cell is air, and a rail or fence often stands in the
  // doorway itself. The AC1999 tutorial's balcony 0x017E012E looks into the air over the training pit
  // (0x017E012D) through a doorway whose centre is in the line of its fence (statics 0x020003B3/B4), so the
  // walk to that point never arrived and the drop was never tried (2026-10-11). The walk goes from the
  // doorway before straight to the drop: its search finds the edge (or the rail) to drop or jump from.
  const intoAir = (n: string, m: string): boolean => {
    if (n === START || n === GOAL || m === GOAL || posOf(n).floor || posOf(m).drop === undefined) return false;
    const below = door.get(m)?.below;
    return (cellsOf.get(n) ?? []).some((c) => c !== below && !!g.airCells?.has(c) && (cellsOf.get(m) ?? []).includes(c));
  };
  // The doorway at a leap's near lip is no point to stand on either (a body stops a radius short of it): the walk goes
  // from the doorway before straight for the far side, and its jump search finds the edge and the leap.
  // The leap's point is LEAP_LAND_M past the far lip (on along the leap), not the lip's own doorway: a landing is a
  // radius or so past the edge, and a point on the edge itself is one the walk can't get within reach of.
  const leapPoint = (n: string, i: number): RoutePoint => {
    const lip = posOf(nodes[i - 1] ?? START), far = posOf(n);
    const dx = far.x - lip.x, dy = far.y - lip.y, l = Math.hypot(dx, dy) || 1;
    return { ...far, x: far.x + (dx / l) * LEAP_LAND_M, y: far.y + (dy / l) * LEAP_LAND_M, leap: leapTo.get(n)! };
  };
  // A slanted split inside one room (CellDoor.slanted) is no doorway to aim at when the way from the doorway before to the
  // one after runs through it anyway (a corridor split along its length: its centroid hangs over the floor, mid-room).
  // One off that line is kept: Tusker Habitat's rooms (0x5B47) are a ring of corner ramps (0x0107) round a sunken strip
  // (0x0108) split from them by such a plane, and the straight line from the doorway 0x0109 → 0x0107 (10, −65) to the
  // strip's far doorway (15, −60) cut over the ramp's corner, 1.6 m off the split, where the body climbed it and stuck
  // above the strip (both stream players' walks there, 2026-10-17; replayed on the cell DAT, 2026-10-19).
  const offLine = (i: number): boolean => {
    const p = posOf(nodes[i - 1] ?? START), q = posOf(nodes[i + 1]), m = posOf(nodes[i]);
    const dx = q.x - p.x, dy = q.y - p.y, l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((m.x - p.x) * dx + (m.y - p.y) * dy) / l2)) : 0;
    return Math.hypot(p.x + t * dx - m.x, p.y + t * dy - m.y) > SLANT_OFF_LINE_M;
  };
  const kept = (i: number): boolean => !intoAir(nodes[i], nodes[i + 1]) && !leapTo.has(nodes[i + 1]) && !(nodes[i + 1] !== undefined && door.get(nodes[i])?.slanted && !offLine(i));
  const out: RoutePoint[] = [];
  nodes.forEach((n, i) => {
    if (!kept(i)) return;
    const p = leapTo.has(n) ? leapPoint(n, i) : posOf(n);
    // A leg inside one cell from the point before it (a doorway or the start): up a spiral stair it follows the treads, not a line through the well.
    if (i === 0 || (kept(i - 1) && !leapTo.has(n) && !posOf(nodes[i - 1]).leap)) {
      const a = i === 0 ? from : posOf(nodes[i - 1]);
      const mids = surfaceLeg(g, via.get(n)!, a, p);
      if (mids) out.push(...mids);
    }
    out.push(p);
  });
  return out;
}

/** A leg rising at least this (m) inside one cell is checked against the cell's surfaces: a stair's flight, not a doorstep or a ramp. */
export const STOREY_LEG_MIN_RISE_M = 1.5;
/** ... and its straight line is at least this far (m) off the floors under it somewhere: the agent's storey gap (AgentApi.FLOOR_APART_M). */
export const STOREY_LEG_GAP_M = 2.5;
/** The steepest rise over run a body walks: the slope of the least walkable normal (FLOOR_Z), tan(acos FLOOR_Z), about 1.13. */
export const MAX_WALK_SLOPE = Math.sqrt(1 - FLOOR_Z * FLOOR_Z) / FLOOR_Z;
/** A straight line from `a` to `b` that rises or drops more per metre along than a body can walk (a pure vertical counts). */
export function steeperThanWalkable(a: Vec3, b: Vec3): boolean {
  return Math.abs(b.z - a.z) > MAX_WALK_SLOPE * Math.hypot(b.x - a.x, b.y - a.y);
}
const surfaces = new WeakMap<CellGraph, Map<number, SurfaceGraph>>();
/** The cell's walkable surfaces joined (surfaceGraph.ts), built once per graph and cell. */
export function cellSurfaces(g: CellGraph, cell: number): SurfaceGraph | null {
  const fl = g.floors?.get(cell >>> 0);
  if (!fl || !fl.length) return null;
  let per = surfaces.get(g);
  if (!per) { per = new Map(); surfaces.set(g, per); }
  let sg = per.get(cell >>> 0);
  if (!sg) { sg = buildSurfaceGraph(fl, { stepUp: WALK_STEP_UP_M }); per.set(cell >>> 0, sg); }
  return sg;
}

/**
 * The points between `a` and `b` (not them) of a walk inside one cell that climbs or drops storeys, along the cell's own surfaces: the treads
 * of a spiral stair that is ONE EnvCell (28 floor polygons climbing 15 m through an 8 x 8 m room in one tower), where the
 * straight line is one leg 15 m high through the well. Null when the leg is no storey climb (a doorstep, a ramp the line follows), an end is on
 * none of the cell's surfaces, or they do not join the two: the straight leg stands, as it always was.
 */
export function surfaceLeg(g: CellGraph, cell: number, a: RoutePoint, b: RoutePoint): Vec3[] | null {
  if (!isInterior(cell)) return null;
  const pa = { x: a.x, y: a.y, z: a.floor ? a.z : a.feet ?? a.z }, pb = { x: b.x, y: b.y, z: b.floor ? b.z : b.feet ?? b.z };
  if (Math.abs(pa.z - pb.z) < STOREY_LEG_MIN_RISE_M) return null;
  const sg = cellSurfaces(g, cell);
  if (!sg || lineOnSurfaces(sg.polys, pa, pb, WALK_STEP_UP_M)) return null;
  // Only a line through a stairwell is routed over the surfaces: one that stays within a storey of the floors under it (a ramp and its landing, cut
  // across the bend) was walked straight before, and still is. A line steeper than a body can walk (a hop between stacked loops, 6 m up over 2 m
  // along) is no walk at any gap: the floors stacked under it keep the gap small, but the line is still a climb through the air.
  if (lineStoreyGap(sg.polys, pa, pb) < STOREY_LEG_GAP_M && !steeperThanWalkable(pa, pb)) return null;
  const r = surfaceRoute(sg, pa, pb);
  return r && r.length > 1 ? r.slice(0, -1) : null;
}

/** A doorway's feet within this height of a bridge's deck stands on it (m). */
export const BRIDGE_LEVEL_M = 0.5;
/** …and its doorway this near the deck's edge, seen from above (m): a body's step onto it. */
export const BRIDGE_NEAR_M = 1;

/** A doorway out of a floorless cell this near a stair's top floor (seen from above) is stepped to from it (m): a stride, wider than BRIDGE_NEAR_M. */
export const STAIR_EXIT_NEAR_M = 1.5;

/**
 * The most a body steps up on foot (m): DungeonCollision.STEP_UP_HEIGHT, the human Setup's StepUpHeight (a test pins them equal;
 * this module stays free of the collision world's imports).
 */
export const WALK_STEP_UP_M = 0.6;
/** A sill up to this far above a stair's top is a walk only where the floor beyond it continues the stair (stairExit) (m). */
export const STAIR_SILL_RISE_M = 1.01;

/** The lower cell's floor polygons within BRIDGE_NEAR_M of floor opening `d`'s footprint (CellDoor.extent, else its centre), seen from above: the polygons stairTop reads. */
function stairNearPolys(g: CellGraph, d: CellDoor): FloorPoly[] {
  const e = d.extent ?? { minX: d.at.x, maxX: d.at.x, minY: d.at.y, maxY: d.at.y };
  return (g.floors?.get((d.below ?? 0) >>> 0) ?? []).filter((p) => {
    const xs = p.pts.map((q) => q.x), ys = p.pts.map((q) => q.y);
    return Math.max(...xs) >= e.minX - BRIDGE_NEAR_M && Math.min(...xs) <= e.maxX + BRIDGE_NEAR_M && Math.max(...ys) >= e.minY - BRIDGE_NEAR_M && Math.min(...ys) <= e.maxY + BRIDGE_NEAR_M;
  });
}

/**
 * The top of the stair that climbs through floor opening `d` (loadCellGraph's `climb`): the height of the lower cell's highest
 * walkable floor under the opening's footprint (CellDoor.extent, else its centre) (BRIDGE_NEAR_M slack), and the bounds of the
 * VERTICES of the floor polygons there that are within STEP_ONTO_M of that height (a ramp quad's low end is no part of the
 * top). null when the lower cell's floors are unknown or none lies there. The cell-wide top (loadCellGraph's own `climb`
 * test) says only that some floor rises near the opening, not where a body steps off it.
 */
function stairTop(g: CellGraph, d: CellDoor): { z: number; minX: number; maxX: number; minY: number; maxY: number } | null {
  const near = stairNearPolys(g, d);
  const z = Math.max(-Infinity, ...near.flatMap((p) => p.pts.map((q) => q.z)));
  if (z === -Infinity) return null;
  const pts = near.flatMap((p) => p.pts.filter((q) => q.z >= z - STEP_ONTO_M));
  return { z, minX: Math.min(...pts.map((q) => q.x)), maxX: Math.max(...pts.map((q) => q.x)), minY: Math.min(...pts.map((q) => q.y)), maxY: Math.max(...pts.map((q) => q.y)) };
}

/**
 * Whether a body can stand at (x, y) at about height `z` on one of `floors`: a walkable polygon covers the spot in plan and
 * its plane there is within `tol` of `z`.
 */
function standableAt(floors: FloorPoly[], x: number, y: number, z: number, tol: number): boolean {
  return floors.some((f) => f.n.z > 1e-6 && insideXY(f.pts, x, y) && Math.abs((f.d - f.n.x * x - f.n.y * y) / f.n.z - z) <= tol);
}

/**
 * Floor opening `d`'s copy in its LOWER cell (CellDoor.below): the hole as the cell under it outlines it, where the stair's
 * floor is. The upper cell's copy of the same opening can have a different centre and extent (0x8602's 0x0152 / 0x02CC: (147.5, -152.5)
 * from below, (150, -150) from above), so a route that reads whichever copy `g.doors` yields first depends on cell-id order. With
 * several openings between the same two cells, the copy nearest `d` in plan.
 */
function lowerCopy(g: CellGraph, d: CellDoor): CellDoor {
  if (d.below === undefined) return d;
  let best = d, bestD = Infinity;
  for (const x of g.doors.get(d.below >>> 0) ?? []) {
    if (x.below !== d.below || !((x.a === d.a && x.b === d.b) || (x.a === d.b && x.b === d.a))) continue;
    const dist = Math.hypot(x.at.x - d.at.x, x.at.y - d.at.y);
    if (dist < bestD) { best = x; bestD = dist; }
  }
  return best;
}

/**
 * Where a route aims at floor opening `d` that a stair climbs through (CellDoor.climb), or null for the opening's own centre
 * `d.at`. The centre is right where the stair's top reaches the opening. A U-stair or a switchback leaves the floor under
 * the centre far below the opening (the flat landing at the bottom: a point in mid-air a body cannot reach, which the
 * walk's search then burned minutes failing to satisfy), the real top lying off to one side. Where nothing standable
 * lies under the centre within a step (WALK_STEP_UP_M) of the opening's height, aim at the top of the stair instead
 * (stairTop): the centre of its footprint at its height, else the centroid of the nearest (to the opening centre, in plan) of the
 * polygons stairTop read that have a point at the top. Geometry only, read from the opening's LOWER copy (lowerCopy), so both
 * copies of one opening give one answer.
 *
 * An aim is kept only where a body that climbed this opening's stair can step onto it: standable (a floor under it within a step of its height),
 * no more than BRIDGE_NEAR_M outside the opening's footprint in plan (a stair top farther off is another stair, or the climb
 * of an air cell reached by a doorway: stairExit's rule, not this opening's centre), no more than a step (WALK_STEP_UP_M)
 * below the opening's height (a lower top is a drop to the opening, not a stair to it), and no more than a climb's reach
 * (CLIMB_REACH_M) above it (a floor of a tall cell far over the opening is no top of the stair that climbs through it). null when
 * the centre is standable, or no candidate passes: the old centre stays.
 */
export function climbAim(g: CellGraph, d: CellDoor): Vec3 | null {
  const lo = lowerCopy(g, d);
  if (lo.below === undefined || !lo.climb || lo.slanted) return null;
  const floors = g.floors?.get(lo.below >>> 0);
  if (!floors || !floors.length) return null;
  const tol = WALK_STEP_UP_M + 0.01;
  if (standableAt(floors, lo.at.x, lo.at.y, lo.at.z, tol)) return null;
  const top = stairTop(g, lo);
  if (!top || top.z < lo.at.z - CLIMB_REACH_M) return null;
  const e = lo.extent ?? { minX: lo.at.x, maxX: lo.at.x, minY: lo.at.y, maxY: lo.at.y };
  const ok = (c: Vec3): boolean => c.x >= e.minX - BRIDGE_NEAR_M && c.x <= e.maxX + BRIDGE_NEAR_M && c.y >= e.minY - BRIDGE_NEAR_M && c.y <= e.maxY + BRIDGE_NEAR_M
    && c.z >= lo.at.z - WALK_STEP_UP_M && c.z <= lo.at.z + CLIMB_REACH_M && standableAt(floors, c.x, c.y, c.z, tol);
  const mid = { x: (top.minX + top.maxX) / 2, y: (top.minY + top.maxY) / 2, z: top.z };
  if (ok(mid)) return mid;
  // The footprint's centre is off the floor (an L-shaped top): the centroid of the nearest polygon with a point at the top.
  const cands = stairNearPolys(g, lo)
    .filter((f) => f.pts.length >= 3 && f.pts.some((q) => q.z >= top.z - 0.01))
    .map((f) => ({ x: f.pts.reduce((t, q) => t + q.x, 0) / f.pts.length, y: f.pts.reduce((t, q) => t + q.y, 0) / f.pts.length, z: top.z }))
    .sort((p, q) => Math.hypot(p.x - lo.at.x, p.y - lo.at.y) - Math.hypot(q.x - lo.at.x, q.y - lo.at.y));
  return cands.find(ok) ?? null;
}

/**
 * Leaving floorless cell `air` by wall doorway `m` from the top of the stair that climbs through floor opening `n`:
 * `rise`, the doorway's sill above the stair top; `near`, the doorway within STAIR_EXIT_NEAR_M of the top's footprint (seen
 * from above); `continues`, the floor of the cell beyond the doorway reaching within WALK_STEP_UP_M of the top near the
 * doorway (the last treads can belong to that cell, so the sill stands higher than the step); and `ok`: near, and the rise a
 * step (WALK_STEP_UP_M), or up to STAIR_SILL_RISE_M with the floor beyond continuing the stair, or any drop of that much.
 * null when the stair's top is unknown.
 */
export function stairExit(g: CellGraph, n: CellDoor, m: CellDoor, air: number): { rise: number; near: boolean; continues: boolean; ok: boolean } | null {
  const top = stairTop(g, n);
  if (!top) return null;
  const rise = (m.bottom ?? m.at.z) - top.z;
  const near = m.at.x >= top.minX - STAIR_EXIT_NEAR_M && m.at.x <= top.maxX + STAIR_EXIT_NEAR_M && m.at.y >= top.minY - STAIR_EXIT_NEAR_M && m.at.y <= top.maxY + STAIR_EXIT_NEAR_M;
  const beyond = (m.a >>> 0) === (air >>> 0) ? m.b : m.a;
  const continues = (g.floors?.get(beyond >>> 0) ?? []).some((p) => {
    const xs = p.pts.map((q) => q.x), ys = p.pts.map((q) => q.y);
    return m.at.x >= Math.min(...xs) - BRIDGE_NEAR_M && m.at.x <= Math.max(...xs) + BRIDGE_NEAR_M && m.at.y >= Math.min(...ys) - BRIDGE_NEAR_M && m.at.y <= Math.max(...ys) + BRIDGE_NEAR_M
      && p.pts.some((q) => Math.abs(q.z - top.z) <= WALK_STEP_UP_M + 0.01);
  });
  const ok = near && rise >= -STAIR_SILL_RISE_M && (rise <= WALK_STEP_UP_M + 0.01 || (rise <= STAIR_SILL_RISE_M && continues));
  return { rise, near, continues, ok };
}

/**
 * A walkway through a floorless cell: the cell under one of its floor openings has its floor right at the opening
 * (the landing is the opening's own height), and doorways `a` and `b` of the air cell both stand at that height beside
 * that floor. A body walks along it from one to the other, as along any floor. Mountain Keep's pits (landblock 0x01D2)
 * are crossed at −6 by bridges: the deck of 0x01D20124 (x 85–95, y −72 to −68) lies at the floor opening of the air cell
 * 0x01D201FF, between that cell's west doorway to 0x01D201FB and its east one into 0x01D20201 (bottoms −6). The route
 * took the air cell as "down only", so every route across the pit wanted a 7.1 m leap or a fall (2026-10-16).
 */
export function bridgeAcross(g: CellGraph, air: number, a: CellDoor, b: CellDoor): boolean {
  air >>>= 0;
  const feet = (d: CellDoor): number => (Math.abs(d.normal.z) > 0.7 ? d.at.z : d.bottom ?? d.at.z);
  for (const e of g.doors.get(air) ?? []) {
    // A floor opening down into a cell whose floor is right there (landing at the opening): that cell's floor is a deck.
    if (Math.abs(e.normal.z) <= 0.7 || e.below === undefined || e.below === air || e.landing === null || e.landing === undefined) continue;
    if (Math.abs(e.landing - e.at.z) > BRIDGE_LEVEL_M) continue;
    const deck = (g.floors?.get(e.below >>> 0) ?? []).filter((p) => p.pts.every((q) => Math.abs(q.z - e.landing!) <= BRIDGE_LEVEL_M));
    if (!deck.length) continue;
    const on = (d: CellDoor): boolean => {
      if (d === e || (d.a === e.a && d.b === e.b) || (d.a === e.b && d.b === e.a)) return true;
      if (Math.abs(feet(d) - e.landing!) > BRIDGE_LEVEL_M) return false;
      return deck.some((p) => {
        const xs = p.pts.map((q) => q.x), ys = p.pts.map((q) => q.y);
        return d.at.x >= Math.min(...xs) - BRIDGE_NEAR_M && d.at.x <= Math.max(...xs) + BRIDGE_NEAR_M && d.at.y >= Math.min(...ys) - BRIDGE_NEAR_M && d.at.y <= Math.max(...ys) + BRIDGE_NEAR_M;
      });
    };
    if (on(a) && on(b)) return true;
  }
  return false;
}

/** How far past a leap's far lip its route point lies (m): where the body stands after landing. */
export const LEAP_LAND_M = 1.5;

/** A floorless cell between where you are and where you want to be, and the two ways past it a body may have. */
export interface RouteGap {
  /** The floorless cell (a rift, a shaft, a pit's air). */
  air: number;
  /** The doorway into it from your side (its sill: feet height), landblock frame. */
  from: Vec3;
  /** Across: the doorway on the far side at your height, and the open air between the two (seen from above), m. */
  to?: Vec3;
  width?: number;
  /** Whether the far side leads on foot to the goal's cell. */
  acrossToGoal: boolean;
  /** Down: the floor a fall into it lands on, and how far below the sill (null: no floor found under it). */
  landing: number | null;
  depth: number | null;
  /** Whether the floor it lands on leads on foot to the goal's cell. */
  downToGoal: boolean;
}

/**
 * The cells a body gets to from `start` on foot: through every wall doorway a body fits (no window or counter), up or
 * down a floor opening where a stair climbs through it, and down one as a fall no deeper than `maxDrop` onto a known
 * floor (one way); never into a cell with no floor.
 */
function onFoot(g: CellGraph, start: number, maxDrop: number): Set<number> {
  const seen = new Set<number>([start >>> 0]);
  const queue = [start >>> 0];
  while (queue.length) {
    const c = queue.pop()!;
    for (const d of g.doors.get(c) ?? []) {
      const b = d.b >>> 0;
      if (d.b === 0xFFFF || seen.has(b) || g.airCells?.has(b) || !g.doors.has(b) || tooLow(d)) continue;
      if (d.below !== undefined && !d.climb && !(d.below === b && d.landing !== null && d.landing !== undefined && d.at.z - d.landing <= maxDrop)) continue;
      seen.add(b);
      queue.push(b);
    }
  }
  return seen;
}

/**
 * Why no doorway route joins `fromCell` to `toCell` when a floorless cell stands between: the gaps beside the part
 * of the dungeon you can walk (each air cell a wall doorway of it opens into), with the width across to a floor at
 * your height and the fall into it (its shaft's floor, cellPath shaftLanding). Those leading to the goal come first,
 * then the narrowest. Null when the goal is walkable from here, or no gap borders where you can walk. `maxDrop`: the
 * falls through floor openings that count as walking on (the walk's own, jumpPlan.safeDropHeight; default 12 m).
 * The doll dungeon (0x0290): the entrance half of the upper floor meets the rest only at the 10 m rift 0x029002E7
 * over a 42 m shaft (2026-10-16).
 */
export function routeBarrier(g: CellGraph, fromCell: number, toCell: number, opts: { maxDrop?: number } = {}): RouteGap[] | null {
  fromCell >>>= 0; toCell >>>= 0;
  const maxDrop = opts.maxDrop ?? 12;
  if (!g.doors.has(fromCell)) return null;
  const mine = onFoot(g, fromCell, maxDrop);
  if (mine.has(toCell)) return null;
  const reaches = new Map<number, boolean>();
  const leadsToGoal = (cell: number | undefined): boolean => {
    if (cell === undefined) return false;
    cell >>>= 0;
    if (!reaches.has(cell)) reaches.set(cell, onFoot(g, cell, maxDrop).has(toCell));
    return reaches.get(cell)!;
  };
  const out: RouteGap[] = [];
  for (const [c, list] of g.doors) {
    if (!mine.has(c)) continue;
    for (const d of list) {
      const air = d.b >>> 0;
      if (d.b === 0xFFFF || !g.airCells?.has(air) || Math.abs(d.normal.z) > 0.7 || tooLow(d)) continue;
      const feet = d.bottom ?? d.at.z;
      const gap: RouteGap = { air, from: { x: d.at.x, y: d.at.y, z: feet }, acrossToGoal: false, landing: null, depth: null, downToGoal: false };
      // Across: the nearest doorway of the air cell onto another floor at this height, the goal's side first.
      for (const e of g.doors.get(air) ?? []) {
        const far = e.b >>> 0;
        if (e.b === 0xFFFF || far === c || g.airCells?.has(far) || Math.abs(e.normal.z) > 0.7 || tooLow(e) || mine.has(far)) continue;
        if (Math.abs((e.bottom ?? e.at.z) - feet) > LEAP_RISE_M) continue;
        const w = Math.hypot(e.at.x - d.at.x, e.at.y - d.at.y);
        const toGoal = leadsToGoal(far);
        if (gap.width === undefined || (toGoal && !gap.acrossToGoal) || (toGoal === gap.acrossToGoal && w < gap.width)) {
          gap.width = w; gap.to = { x: e.at.x, y: e.at.y, z: e.bottom ?? e.at.z }; gap.acrossToGoal = toGoal;
        }
      }
      // Down: its floor opening's landing (a shaft's floor farther down).
      const down = (g.doors.get(air) ?? []).filter((e) => e.b !== 0xFFFF && Math.abs(e.normal.z) > 0.7 && e.below === e.b)
        .sort((p, q) => Math.hypot(p.at.x - d.at.x, p.at.y - d.at.y) - Math.hypot(q.at.x - d.at.x, q.at.y - d.at.y))[0];
      if (down && down.landing !== null && down.landing !== undefined) {
        gap.landing = down.landing;
        gap.depth = feet - down.landing;
        gap.downToGoal = leadsToGoal(down.landingCell);
      }
      if (gap.width === undefined && gap.depth === null) continue;
      const same = out.findIndex((o) => o.air === air);
      if (same < 0) out.push(gap);
      else if ((gap.acrossToGoal && !out[same].acrossToGoal) || (gap.width ?? Infinity) < (out[same].width ?? Infinity)) out[same] = gap;
    }
  }
  if (!out.length) return null;
  const rank = (q: RouteGap): number => (q.acrossToGoal || q.downToGoal ? 0 : 1);
  return out.sort((p, q) => rank(p) - rank(q) || (p.width ?? Infinity) - (q.width ?? Infinity));
}

/**
 * Why no doorway route joins two rooms of one landblock when no floorless gap beside you leads there either
 * (routeBarrier): the part of the dungeon you can walk is joined to the goal's only by openings overhead (a pit you are
 * at the bottom of, a walkway over you), or not at all. Mountain Keep (landblock 0x01D2): the −6 halls under the 0 m
 * walkways (0x01D201D3 / 01D4 under 0x01D201D0, 0x01C0, 0x0192 …) are reached from the Holtburg portal's side only by a
 * 7.1 m leap and a 6 m drop off the walkway, and from the way in (0x01D202F7) by drops; nothing climbs back, so every
 * walk from there to the Holtburg portal, 0x01F6, 0x010C or the Surface portal by the way in ended "walls all round"
 * after minutes of searching (Claude Arcanist, 2026-10-17 04:24–04:45Z). Their way out is up: the doorways climb to
 * z 36 (0x01D203A5, where the world's other Surface portal stands).
 * Null when a route exists, the graph is incomplete, or either end isn't one of the graph's rooms.
 */
export interface RouteCutOff {
  /** From the goal's side a walk does get here: how (its falls through floor openings, its leaps). Null: no way either way. */
  back: { drops: Array<{ depth: number; at: Vec3 }>; leaps: number[] } | null;
  /**
   * The lowest opening overhead that leads on out of the rooms you can walk (into a cell you can't reach, not a dead-end
   * shaft): how far above the floor under it (m). Null: none.
   */
  climb: { cell: number; above: number; height: number; at: Vec3 } | null;
  /** The highest floor among the rooms you can walk to from here, and its cell. */
  top: { cell: number; z: number };
  /** The rooms you can walk to from here (air cells left out). */
  reach: Set<number>;
}

export function routeCutOff(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, opts: { maxDrop?: number; jumpAcross?: number; noLeapTo?: Vec3[] } = {}): RouteCutOff | null {
  fromCell >>>= 0; toCell >>>= 0;
  if (g.complete === false || fromCell === toCell || !g.doors.has(fromCell) || !g.doors.has(toCell)) return null;
  const maxDrop = opts.maxDrop ?? 12;
  const reach = new Set<number>();
  const ro: RouteOptions = { maxDrop, bodyOnly: true, ...(opts.jumpAcross ? { jumpAcross: opts.jumpAcross } : {}), ...(opts.noLeapTo?.length ? { noLeapTo: opts.noLeapTo } : {}), reached: reach };
  if (findRoute(g, fromCell, from, toCell, to, [], ro)) return null;
  if (reach.has(toCell)) return null;
  let climb: RouteCutOff['climb'] = null;
  let top = { cell: fromCell, z: from.z };
  for (const c of reach) {
    const fl = g.floors?.get(c) ?? [];
    for (const f of fl) for (const q of f.pts) if (q.z > top.z) top = { cell: c, z: q.z };
    for (const d of g.doors.get(c) ?? []) {
      // Up through an opening no stair climbs to, into a cell you can't walk to.
      if (d.b === 0xFFFF || d.below !== c || d.climb || reach.has(d.b >>> 0)) continue;
      const above = d.b >>> 0;
      // A dead end overhead (a shaft whose only opening is this one) leads nowhere.
      if (g.airCells?.has(above) && (g.doors.get(above) ?? []).filter((e) => e.b !== 0xFFFF && (e.b >>> 0) !== c && !reach.has(e.b >>> 0)).length === 0) continue;
      const under = floorUnder(fl, d.at.x, d.at.y, d.at.z);
      const floorZ = under ?? fl.reduce((t, f) => Math.max(t, ...f.pts.map((q) => q.z)), -Infinity);
      if (!Number.isFinite(floorZ)) continue;
      const height = d.at.z - floorZ;
      if (!climb || height < climb.height) climb = { cell: c, above, height, at: d.at };
    }
  }
  const back = findRouteViaOutside(g, toCell, to, fromCell, from, { maxDrop: Infinity, ...(opts.jumpAcross ? { jumpAcross: opts.jumpAcross } : {}) });
  return {
    back: back ? { drops: back.filter((p) => p.drop !== undefined).map((p) => ({ depth: p.drop!, at: { x: p.x, y: p.y, z: p.z } })), leaps: back.filter((p) => p.leap !== undefined).map((p) => p.leap!) } : null,
    climb, top, reach,
  };
}

const isInterior = (cell: number): boolean => ((cell >>> 0) & 0xffff) >= 0x100;

/** How far outside an outside doorway the landscape leg aims, so it approaches the door instead of the wall behind it. */
export const DOORSTEP_M = 1.5;

/**
 * The point DOORSTEP_M outside an outside doorway: along the doorway's
 * normal, on the side away from its cell's centre. Without the cell's
 * centre, the doorway itself.
 */
export function doorstep(g: CellGraph, d: CellDoor): RoutePoint {
  const c = g.centers?.get(d.a);
  const h = Math.hypot(d.normal.x, d.normal.y);
  if (!c || h < 0.5) return withFeet(d, d.at); // no centre, or a floor/ceiling portal
  const nx = d.normal.x / h, ny = d.normal.y / h;
  const side = (c.x - d.at.x) * nx + (c.y - d.at.y) * ny > 0 ? -1 : 1;
  return withFeet(d, { x: d.at.x + side * nx * DOORSTEP_M, y: d.at.y + side * ny * DOORSTEP_M, z: d.at.z });
}

/**
 * A route that may start or end outdoors (a landscape cell, index < 0x100):
 * through the building's outside doorway (a CellPortal with OtherCellId
 * 0xFFFF) that makes the whole trip shortest. Interior to interior is
 * findRoute; outdoor to outdoor is a straight line ([to]).
 */
export function findRouteViaOutside(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, opts: RouteOptions = {}): RoutePoint[] | null {
  // A goal behind a counter (a shopkeeper in his booth): no body walks to it; the route goes to where a player stands
  // to deal with it, across the counter. The route used to climb through the counter as "any opening beats none"
  // and the walk stood at it for 45 s (Renald the Elder, behind Holtburg's street window 0xA9B4014F, 2026-10-12).
  const meter = newWalkMeter(); // one allowance for all the passes below
  let r = isInterior(toCell) && !opts.bodyOnly ? routeViaOutside(g, fromCell, from, toCell, to, { ...opts, bodyOnly: true }, meter) : null;
  if (!r && isInterior(toCell)) {
    const spot = counterSpot(g, toCell, to);
    if (spot) {
      const there = spot.cell === toCell ? null : routeViaOutside(g, fromCell, from, spot.cell, spot.at, { ...opts, bodyOnly: true }, meter);
      if (there) r = [...there.slice(0, -1), { ...spot.at, across: true }];
    }
  }
  r ??= routeViaOutside(g, fromCell, from, toCell, to, opts, meter);
  return r && r.filter((p, i) => i === 0 || !samePoint(p, r![i - 1]));
}

/** How far beyond a counter or window's plane a body stands to deal across it (its radius, 0.48 m, and a margin). */
export const COUNTER_STAND_M = 0.8;

/**
 * Where a player stands to deal with someone at `to` in `toCell` when only counters and windows lead there: the cells
 * reached from `toCell` through too-low openings (the booth, the thin cell of a service window) are the far side; each
 * too-low opening out of them onto a cell outside that set, or onto the landscape, has a standing spot COUNTER_STAND_M
 * past its plane. The spot nearest the goal (the service window it stands at). Null when none.
 */
export function counterSpot(g: CellGraph, toCell: number, to: Vec3): { cell: number; at: RoutePoint } | null {
  toCell >>>= 0;
  const behind = new Set<number>([toCell]);
  const queue = [toCell];
  while (queue.length) {
    const c = queue.shift()!;
    for (const d of g.doors.get(c) ?? []) if (d.b !== 0xFFFF && tooLow(d) && !behind.has(d.b >>> 0)) { behind.add(d.b >>> 0); queue.push(d.b >>> 0); }
  }
  let best: { cell: number; at: RoutePoint; d: number } | null = null;
  for (const c of behind) {
    const centre = g.centers?.get(c);
    for (const d of g.doors.get(c) ?? []) {
      if (!tooLow(d) || (d.b !== 0xFFFF && behind.has(d.b >>> 0))) continue;
      const h = Math.hypot(d.normal.x, d.normal.y);
      if (!centre || h < 0.5) continue;
      const nx = d.normal.x / h, ny = d.normal.y / h;
      // Away from the booth's side of the opening.
      const side = (centre.x - d.at.x) * nx + (centre.y - d.at.y) * ny > 0 ? -1 : 1;
      const feet = d.b === 0xFFFF ? undefined : (g.doors.get(d.b >>> 0) ?? []).length ? counterFloor(g, d) : undefined;
      const at: RoutePoint = { x: d.at.x + side * nx * COUNTER_STAND_M, y: d.at.y + side * ny * COUNTER_STAND_M, z: feet ?? to.z };
      const cell = d.b === 0xFFFF ? ((toCell & 0xffff0000) | 0x0001) >>> 0 : d.b >>> 0;
      const dd = Math.hypot(at.x - to.x, at.y - to.y);
      if (!best || dd < best.d) best = { cell, at, d: dd };
    }
  }
  return best && { cell: best.cell, at: best.at };
}

/** The floor a body stands on in front of a counter: the lowest walk-in doorway's sill of the cell on the far side, else the goal's. */
function counterFloor(g: CellGraph, d: CellDoor): number | undefined {
  const sills = (g.doors.get(d.b >>> 0) ?? []).filter((x) => !tooLow(x) && Math.abs(x.normal.z) <= 0.7 && x.bottom !== undefined).map((x) => x.bottom!);
  return sills.length ? Math.min(...sills) : undefined;
}

/**
 * The lowest upright opening a body walks through: the human Setup (0x02000001) is 1.835 m tall.
 * Holtburg's portals split cleanly by height. Doors are 2.49–3.9 m tall. Windows, service counters
 * and the tavern's bar are 1.5–1.8 m, with a sill up to 1 m above the floor. walk_to Sedor went to
 * the blacksmith's counter and a tavern walk to the bar, 2026-10-09.
 */
export const OPENING_MIN_HEIGHT_M = 1.83;

/** An upright portal (|normal.z| ≤ 0.7) too low for a body: a window, a counter, a vent. */
const tooLow = (d: CellDoor): boolean => Math.abs(d.normal.z) <= 0.7 && d.height !== undefined && d.height < OPENING_MIN_HEIGHT_M;

/**
 * The shortest outside opening tried as a way in when no doorway the landscape reaches leads there: a body ducks
 * through a slightly low one, given its sill is on the ground (CellDoor.grounded). The tunnel under Holtburg's drudge
 * statue (A9B4) is entered through cell 0x177's outside portal, 1.79 m tall, its sill on the ramp's top at z 66.21
 * over the town at z 66: the body walks through it (verify-bug-holtburg-statue-tunnel-wall), as players did live.
 * Taken only as a window, the route had nothing but the statue's other opening (0x178's, sill at z 68 over a floorless
 * cell, grounded false), which no walk reaches: every search toward it found no way, minutes of standing in the
 * stream rehearsals of 2026-10-13. House windows (1.68 m) stay below it.
 */
export const LOW_DOOR_MIN_M = 1.75;

/** An upright outside opening a little under a body's height (LOW_DOOR_MIN_M up to OPENING_MIN_HEIGHT_M). */
export function lowDoorway(d: CellDoor): boolean {
  return Math.abs(d.normal.z) <= 0.7 && d.height !== undefined && d.height >= LOW_DOOR_MIN_M && d.height < OPENING_MIN_HEIGHT_M;
}

/** An outside doorway a body can walk through: an upright opening as tall as a body, not a window, counter or roof hole. */
export function walkableExit(d: CellDoor): boolean {
  return Math.abs(d.normal.z) <= 0.7 && !tooLow(d);
}

/**
 * The outside doorways onto a balcony that `p` (feet) stands on: a building's own outdoor surface no stair from the
 * landscape reaches (its doorway not grounded, and `p` on the surfaces outside it, standsOutside). Such a spot is
 * outdoors by cell (the server names the landcell under it) but its only way is through the building. Empty: `p` is
 * on the landscape (or a porch that meets it), as any outdoor point was taken to be.
 */
function perchExits(g: CellGraph, p: Vec3, closed: Vec3[] | undefined): CellDoor[] {
  const out: CellDoor[] = [];
  for (const list of g.doors.values()) for (const d of list) {
    if (d.b === 0xFFFF && d.grounded === false && !shutIn(d, closed) && standsOutside(g, d, p)) out.push(d);
  }
  return out.sort((a, b) => dist(a.at, p) - dist(b.at, p));
}

/**
 * How many of a balcony's doorways a route tries, the nearest to the spot on it first: each is a whole route through the
 * landblock's doorways (a ring balcony in 0x9EE5 has four, ~150 ms a route from the landscape).
 */
export const PERCH_EXITS_MAX = 2;

function routeViaOutside(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, opts: RouteOptions, meter: WalkMeter = newWalkMeter()): RoutePoint[] | null {
  const fromIn = isInterior(fromCell), toIn = isInterior(toCell);
  // An outdoor end on a balcony (a building's upper outdoor surface, reached only through its upper doorways): the
  // Master Scrivener of War Magic stands on the 0x49B6 scriveners' balcony at z 243, outdoor cell 0x49B60006 (ACE
  // places a cell-0 landblock_instance on the landcell, Position.SetPosition), 3 m over the room 0x49B60130 under it.
  // As "outdoors" the route left by the ground door 0x0133 and the walk searched under the balcony for 5 minutes
  // (Arcanist, 2026-10-16 18:32Z); the way is up the stair (0x013E) and out by 0x0135 or 0x013F onto it.
  const toPerch = toIn ? [] : perchExits(g, to, opts.closed);
  const fromPerch = fromIn ? [] : perchExits(g, from, opts.closed);
  // On the same balcony (or both on the landscape): a straight line.
  if (!fromIn && !toIn && (toPerch.some((d) => fromPerch.includes(d)) || (!toPerch.length && !fromPerch.length))) return [to];
  if (toPerch.length || fromPerch.length) {
    let best: RoutePoint[] | null = null, bestLen = Infinity;
    const length = (pts: RoutePoint[]): number => pts.reduce((t, p, i) => t + dist(i ? pts[i - 1] : from, p), 0);
    const consider = (r: RoutePoint[] | null): void => { if (r && length(r) < bestLen) { bestLen = length(r); best = r; } };
    if (toPerch.length) {
      // To a doorway onto the goal's balcony (from the landscape, a room of any building, or another balcony), and out.
      for (const b of toPerch.slice(0, PERCH_EXITS_MAX)) {
        const into = routeViaOutside(g, fromCell, from, b.a, withFeet(b, b.at), opts, meter);
        if (into) consider([...into, doorstep(g, b), to]);
      }
    } else {
      // Off a balcony: to its doorway's step, in, then on as from that room.
      for (const b of fromPerch.slice(0, PERCH_EXITS_MAX)) {
        const out = routeViaOutside(g, b.a, b.at, toCell, to, opts, meter);
        if (out) consider([doorstep(g, b), withFeet(b, b.at), ...out]);
      }
    }
    // None through them (a door shut on the way): on as before, the walk's searches and jumps may still find one.
    if (best) return best;
    if (!fromIn && !toIn) return [to];
  }
  if (fromIn && toIn) {
    const inside = findRoute(g, fromCell, from, toCell, to, [], opts);
    if (inside) return inside;
  }
  const all: CellDoor[] = [];
  for (const list of g.doors.values()) for (const d of list) if (d.b === 0xFFFF && !shutIn(d, opts.closed)) all.push(d);
  const doors = all.filter(walkableExit);
  const exits = doors.length ? doors : all; // a building with no door-sized opening: any way out beats none
  // A doorway the landscape walks up to, or one whose porch the outdoor end already stands on, before a door on a
  // ledge no stair reaches: Nanto's scriveners' hall has four doors 5 m up and one up a ramp (2026-10-11). With
  // none of those giving a route, any doorway (the walk's jumps may still get there).
  const reachable = (e: CellDoor, outdoorEnd: Vec3 | null): boolean => e.grounded !== false || (outdoorEnd !== null && standsOutside(g, e, outdoorEnd));
  const outdoorEnd = fromIn ? (toIn ? null : to) : from;
  const preferred = exits.filter((e) => reachable(e, outdoorEnd));
  // Next, a slightly low opening whose sill is on the ground (LOW_DOOR_MIN_M), before a doorway no walk reaches.
  const low = doors.length ? all.filter((e) => lowDoorway(e) && (e.grounded === true || (outdoorEnd !== null && standsOutside(g, e, outdoorEnd)))) : [];
  // The doorways the landscape end walks to in a straight line with no wall across it come first: the shortest way through the building's
  // doorways, by their distances, picked the one nearest the goal inside a courtyard that the landscape end cannot reach from where it stands
  // (run 10's castle: a doorway of the baron's room, behind the front wall, over the gate the walk had to go in by).
  // None of those has an inside way to the goal (the gate house's passage opens on a courtyard, whose stair climbs to the goal's own doorway):
  // in by an open doorway, through the building to another doorway on the outside, and across the outside to the one the goal's rooms open from.
  // One allowance for all of this call's walk-around checks: past it the walls are no longer consulted and the route is the old one.
  const via = (list: CellDoor[]): RoutePoint[] | null => {
    const open = outdoorEnd ? list.filter((e) => doorwayOpenFrom(g, e, outdoorEnd, { meter, openings: true })) : list;
    if (meter.over) return bestViaExits(g, fromCell, from, toCell, to, list, opts);
    // The check's budget closed every doorway (a body far from the building: the coarse search ran out before it got there): none is known open, and the
    // shortest way in stood. Ask again with the larger budget, the doorways in the order of the routes through them, until one is open: a doorway a
    // wall (or a building's own passage) shuts off is found shut at its cost, and the next shortest way is asked, not the nearest doorstep taken.
    if (outdoorEnd !== null && !open.length && list.length > 1 && !meter.over) {
      const ordered = list.map((e) => ({ e, r: bestViaExits(g, fromCell, from, toCell, to, [e], opts) })).filter((x) => x.r)
        .sort((p, q) => routeLength(from, p.r!) - routeLength(from, q.r!));
      for (const { e, r } of ordered) {
        if (doorwayOpenFrom(g, e, outdoorEnd, { budget: WALK_BUDGET * DETOUR_BUDGET_FACTOR, meter, openings: true })) return r;
        if (meter.over) break;
      }
      return bestViaExits(g, fromCell, from, toCell, to, list, opts);
    }
    const walled = outdoorEnd !== null && open.length < list.length;
    const r = (walled && open.length ? bestViaExits(g, fromCell, from, toCell, to, open, opts) : null)
      ?? (walled && open.length && !fromIn && toIn ? bestViaChain(g, from, toCell, to, open, list, opts, meter) : null);
    if (!r) return bestViaExits(g, fromCell, from, toCell, to, list, opts);
    // A way in much longer than one through the doorways the budget alone closed (open on a larger one) is the budget's mistake: take that one.
    const straight = Math.hypot(to.x - from.x, to.y - from.y);
    const len = routeLength(from, r);
    if (len > DETOUR_RATIO * Math.max(straight, DETOUR_FLOOR_M)) {
      const slow = meter.over ? [] : list.filter((e) => !open.includes(e) && doorwayOpenFrom(g, e, outdoorEnd!, { budget: WALK_BUDGET * DETOUR_BUDGET_FACTOR, meter, openings: true }));
      if (slow.length && !meter.over) {
        const alt = bestViaExits(g, fromCell, from, toCell, to, [...open, ...slow], opts);
        if (alt && len > DETOUR_RATIO * routeLength(from, alt)) return alt;
      }
    }
    return r;
  };
  return (preferred.length ? via(preferred) : null)
    ?? (low.length ? via(low) : null)
    ?? (preferred.length < exits.length ? via(exits) : null);
}

/** The length of the route from `start` through its points. */
const routeLength = (start: Vec3, pts: RoutePoint[]): number => pts.reduce((t, p, i) => t + dist(i ? pts[i - 1] : start, p), 0);

/** Whether two outside doorways open onto different sides of the building (their doorsteps lie in opposing directions from them): a gate house's two arches, not two doors beside each other. */
export function doorwaysFaceApart(g: CellGraph, a: CellDoor, b: CellDoor): boolean {
  const sa = doorstep(g, a), sb = doorstep(g, b);
  return (sa.x - a.at.x) * (sb.x - b.at.x) + (sa.y - a.at.y) * (sb.y - b.at.y) < 0;
}

/**
 * The most outside doorways a route through a building chains (doorways a landscape body can walk to first: the nearest this many).
 */
export const CHAIN_FIRST_MAX = 4;

/**
 * From the landscape into a building whose goal rooms have no inside way from the doorways the landscape reaches: in through an open doorway
 * `e1` (no wall across the line to its doorstep), through the rooms to another outside doorway `e2` (a courtyard, a roof), across the outside
 * to a doorway `e3` the goal's rooms open from, and in. The shortest over the combinations; each hop's route points are the same as a single
 * doorway's (its doorstep, then the doorway's own point with its plane), so the walk passes, opens and draws them alike. Null with no chain.
 */
function bestViaChain(g: CellGraph, from: Vec3, toCell: number, to: Vec3, open: CellDoor[], all: CellDoor[], opts: RouteOptions, meter: WalkMeter): RoutePoint[] | null {
  const length = (start: Vec3, pts: RoutePoint[]): number => pts.reduce((t, p, i) => t + dist(i ? pts[i - 1] : start, p), 0);
  const enter = new Map<CellDoor, RoutePoint[] | null>();
  const intoGoal = (e: CellDoor): RoutePoint[] | null => {
    if (!enter.has(e)) enter.set(e, findRoute(g, e.a, e.at, toCell, to, [], opts));
    return enter.get(e)!;
  };
  const finals = all.filter((e) => intoGoal(e));
  if (!finals.length) return null;
  let best: RoutePoint[] | null = null, bestLen = Infinity;
  const firsts = [...open].sort((a, b) => dist(a.at, from) - dist(b.at, from)).slice(0, CHAIN_FIRST_MAX);
  let legs = 0;
  const reach = new Map<CellDoor, Map<CellDoor, boolean>>();
  for (const e1 of firsts) {
    const s1 = doorstep(g, e1);
    for (const e2 of all) {
      if (e2 === e1) continue; // out by the doorway it came in by is no way on
      // Out by another doorway of the entry cell is: a gate house of one cell, an archway through it, has one on each side.
      if (e2.a === e1.a && !doorwaysFaceApart(g, e1, e2)) continue;
      if (++legs > CHAIN_LEG_MAX) return best;
      const leg = findRoute(g, e1.a, e1.at, e2.a, withFeet(e2, e2.at), [], opts);
      if (!leg) continue;
      const s2 = doorstep(g, e2);
      for (const e3 of finals) {
        if (e3 === e1 || e3.a === e2.a) continue;
        const s3 = doorstep(g, e3);
        // The outside walk from the one to the other: to the doorstep, or, up a ramp or stair, to where its surfaces meet the terrain. Asked once per pair.
        if (meter.over) return best;
        let seen = reach.get(e2);
        if (!seen) reach.set(e2, seen = new Map());
        let reached = seen.get(e3);
        if (reached === undefined) {
          // Without the openings, on purpose: the chain leaves one building by a doorway and crosses its own courtyard to another doorway of the same
          // building; that courtyard is bounded by the building's openings, which must not be walls here.
          reached = doorwayOpenFrom(g, e3, s2, { meter });
          if (meter.over) return best; // the ceiling: the best route so far stands
          seen.set(e3, reached);
        }
        if (!reached) continue;
        const route = [doorstep(g, e1), withFeet(e1, e1.at), ...leg, s2, s3, withFeet(e3, e3.at), ...intoGoal(e3)!];
        const len = length(from, route);
        if (len < bestLen) { bestLen = len; best = route; }
      }
    }
  }
  return best;
}

/** The shortest route through one of `exits` (out of one building and into another through two of them). */
function bestViaExits(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, exits: CellDoor[], opts: RouteOptions): RoutePoint[] | null {
  const fromIn = isInterior(fromCell), toIn = isInterior(toCell);
  let best: RoutePoint[] | null = null;
  let bestLen = Infinity;
  const length = (start: Vec3, pts: RoutePoint[]): number => pts.reduce((t, p, i) => t + dist(i ? pts[i - 1] : start, p), 0);
  if (fromIn && toIn) {
    // Two buildings: out through one doorway, across the landscape, in through another.
    for (const out of exits) {
      const leave = findRoute(g, fromCell, from, out.a, withFeet(out, out.at), [], opts);
      if (!leave) continue;
      for (const into of exits) {
        const enter = findRoute(g, into.a, into.at, toCell, to, [], opts);
        if (!enter) continue;
        const route = [...leave, doorstep(g, out), doorstep(g, into), withFeet(into, into.at), ...enter];
        const len = length(from, route);
        if (len < bestLen) { bestLen = len; best = route; }
      }
    }
    return best;
  }
  for (const e of exits) {
    let route: RoutePoint[] | null;
    if (toIn) {
      // Outdoors → the doorway → inside.
      const inside = findRoute(g, e.a, e.at, toCell, to, [], opts);
      route = inside ? [doorstep(g, e), withFeet(e, e.at), ...inside] : null;
    } else {
      // Inside → the doorway → outdoors.
      const inside = findRoute(g, fromCell, from, e.a, withFeet(e, e.at), [], opts);
      route = inside ? [...inside, doorstep(g, e), to] : null;
    }
    if (!route) continue;
    const len = length(from, route);
    if (len < bestLen) { bestLen = len; best = route; }
  }
  return best;
}

/**
 * The client's playerYaw that faces from `from` toward `to` (AC landblock
 * frame). The client moves forward by (−sin yaw, −cos yaw) in Three's (X, Z),
 * and Three X/Z are AC x/y (ServerObjectManager acPositionToWorld).
 */
export function yawToward(from: { x: number; y: number }, to: { x: number; y: number }): number {
  return Math.atan2(-(to.x - from.x), -(to.y - from.y));
}

/**
 * Whether feet height `z` is on the level of route point `p`. A wall doorway's
 * centroid sits 1.5–3 m above its floor; a floor portal's is the floor itself.
 * Off by more means the player stands on a floor stacked above or below it
 * (the academy's stairwells overlap in plan).
 */
export function onLevel(p: RoutePoint, z: number): boolean {
  return p.floor ? Math.abs(z - p.z) < 2 : z > p.z - 4 && z < p.z + 1;
}
