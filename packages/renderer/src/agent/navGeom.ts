/**
 * navGeom - the geometry route planner: a reduced visibility graph over the walls the cell graph already reads.
 *
 * The walker's grid search probes physics at about 6 ms a point and floods the near side of a long wall before it turns
 * (design: Geometry route planner). This plans over obstacle geometry instead:
 *
 *  - W1 `buildNavGeom`: the obstacles of up to 3 x 3 neighbouring landblocks' CellGraphs, re-framed to global metres -
 *    #826's wall segments (CellGraph.walls, with their height bands and 8 m buckets from cellPath), the steep physics
 *    polygons of statics and their cylinders and spheres (CellGraph.statics), steep terrain triangle edges (past
 *    TerrainCollision.ACE_FLOOR_Z) and raised floor edges that drop more than a step. Each is inflated by the body's radius
 *    plus a clearance, and the corner nodes of those inflated shapes (outside every other one) are the graph's nodes.
 *  - W2 `geoRoute`: A* over the nodes with lazy edge visibility (a segment against the inflated obstacles, through the
 *    buckets, height-banded), cell doorways as nodes, doors priced by their state, and a graded clearance: the default
 *    0.3 m, then once more at 0.05 m (nodes built on first need) before giving up.
 *
 * Plain data: a NavGeom holds arrays, Maps and numbers only (no functions, no class instances), so a worker can build it
 * and post it. Coordinates inside it are GLOBAL metres minus its `originX/originY` (a multiple of 192): the 8 m buckets and
 * float precision stay small. Everything in and out of `geoRoute` is global metres: landblock X * 192 + local x.
 *
 * A missing neighbour is treated as OPEN TERRAIN: no walls, no steep ground, no band reference there (the band falls back to
 * the lower end's own height), so a route may cross a block that was not given. A route across a seam is only as good as the
 * graphs handed in.
 *
 * Not in the data (trees and other scenery exist only in the live collision world): the physics probe checks each chosen leg.
 */
import { RUN_ANIM_SPEED, TerrainCollision, computeCellSplitDir } from '@ac/shared';
import { DOOR_OPEN_S } from './navCost.js';
import { BODY_RADIUS_M } from './portalAvoid.js';
import { WALL_BAND_HI_M, WALL_BAND_LO_M, WALL_BUCKET_M, bandRefFrom, bucketKey, inBand, lowDoorway, walkableExit, wallIndex, type CellGraph, type StaticCircle, type WallSeg } from './cellPath.js';

export type V3 = { x: number; y: number; z: number };
export type DoorState = 'open' | 'closed' | 'locked';

/** The owner's default corner clearance beyond the body's radius (m). */
export const DEFAULT_CLEARANCE_M = 0.3;
/** The clearance the one retry uses when the default finds no route (m). */
export const MIN_CLEARANCE_M = 0.05;
/** The default cap on nodes a query may expand. */
export const DEFAULT_MAX_EXPANSIONS = 4000;
/** A node closer than this to another obstacle than the inflation radius is dropped; `r` itself is the boundary a collinear seam sits on, so the test is a little over it. */
const NODE_KEEP_FACTOR = 1.001;
/** Edge visibility tests a query may spend per expansion it is allowed (the budget's second cap: a goal walled in tests every node against every other). */
const TESTS_PER_EXPANSION = 25;
/** The wall-clock work cap of a query (ms, by the query's own clock): past it the answer is null with reason 'cap'. */
export const DEFAULT_MAX_MS = 150;
/** The cap's clock is read every this many edge tests and this many expansions, so a small query reads the clock only at its two ends. */
const CAP_CHECK_TESTS = 64, CAP_CHECK_EXPANSIONS = 32;
/** How many blocking walls a node remembers (the walls that stopped the last edges into it). */
const WITNESSES_PER_NODE = 6;
/** Edges one clearance-and-band cache holds before it starts over. */
const EDGE_CACHE_MAX = 1_500_000;
/** An edge may graze an inflated obstacle by this much before it counts as inside it (m): float noise on a boundary. */
const EDGE_EPS = 1e-7;
/** How far either side of a doorway's plane its two nodes stand (m). */
const DOOR_NODE_OFFSET_M = 0.4;
/** A wall shorter than this has no corners worth a node (m). */
const MIN_WALL_M = 0.02;
/** A circle becomes a polygon with this many sides, each tangent to it (so the polygon holds the circle: conservative by under 8%). */
const CIRCLE_SIDES = 8;
/** Terrain obstacle edges are in every height band. */
const TERRAIN_Z = 1e4;

export interface GeoRouteQuery {
  start: V3; goal: V3; clearance?: number; doors?: ReadonlyMap<number, DoorState>; maxExpansions?: number; now?: () => number;
  /** Run speed (m/s) a closed door's DOOR_OPEN_S is converted at; RUN_ANIM_SPEED (run rate 1) when absent. */
  runSpeed?: number;
  /** Wall-clock work cap in ms by `now` (DEFAULT_MAX_MS): a query that has run longer answers null with reason 'cap'. */
  maxMs?: number;
  /** Called when the answer is null, with why: 'unreachable' (no route at either clearance), 'budget' (maxExpansions or its edge-test allowance spent), 'cap' (maxMs spent). */
  onNull?: (reason: GeoNullReason) => void;
  /**
   * Per-query circular obstacles in global metres, in every height band: a spot the physics probe refused a leg at (a server door the dats do not show, a prop). Each is inflated
   * like any obstacle (the body's radius plus the clearance) and is never written into the geometry: the next query without it sees the same NavGeom as before.
   * A query that has them builds its own nodes, edge cache and bucket index, so it is dearer than one without: it is for the re-plan after a refusal.
   */
  avoid?: ReadonlyArray<{ x: number; y: number; r: number }>;
}
export type GeoNullReason = 'unreachable' | 'budget' | 'cap';
export interface GeoRouteResult { points: V3[]; expansions: number; ms: number; clearanceUsed: number; doorways: number[];
  /** Additive: edges tested for visibility (the work behind `expansions`). */
  edgeTests?: number }

/** A cell doorway the planner may route through: an outside wall doorway, its span in the NavGeom frame. */
export interface NavDoorway {
  /** doorwayId(cell, index). */
  id: number;
  /** The doorway's cell. */
  cell: number;
  /** The plane's extent seen from above: its two ends. */
  x0: number; y0: number; x1: number; y1: number;
  /** The centre, and the unit normal. */
  cx: number; cy: number; nx: number; ny: number;
  /** The opening's floor and top (feet height). */
  zBottom: number; zTop: number;
}

/** The corner nodes of the obstacles inflated by `radius`: parallel arrays, `door[i]` the NavGeom.doorways index a node stands at (-1: a corner). */
export interface NavNodeSet {
  clearance: number; radius: number; xs: number[]; ys: number[]; door: number[];
  /** The height span of the wall each node is a corner of (a doorway node: the opening's): a node is a turn only where that wall is in the body's band. */
  zLo: number[]; zHi: number[];
  /** The lowest ground offset at which the wall a node is a corner of binds (WallSeg.offMin; -Infinity for a wall that binds every body): the node is a turn only for a query at or over it. */
  offLo: number[];
}

export interface NavGeomStats {
  landblocks: number;
  walls: number;
  /** Where the walls came from: the cells' and buildings' (CellGraph.walls), statics', terrain edges, drop edges, circle polygons. */
  wallsBySource: { graph: number; statics: number; terrain: number; drops: number; circles: number };
  circles: number;
  doorways: number;
  /** Nodes per clearance. */
  nodes: Record<string, number>;
  /** Milliseconds the build took, per clearance (the obstacle set is built once, and counted in the first); a clearance built later by a query is not listed. */
  buildMs: Record<string, number>;
}

export interface NavGeom {
  /** Global metres of the frame's origin (a multiple of 192). */
  originX: number; originY: number;
  /** The landblocks (0xXXYY0000) it was built from. */
  landblocks: number[];
  /** Every obstacle segment (frame metres), the raw shapes: the inflation is the query's distance test. */
  walls: WallSeg[];
  /** The statics' cylinders and spheres (also in `walls` as polygons). */
  circles: StaticCircle[];
  doorways: NavDoorway[];
  /** Terrain height grids by absolute landblock (bx * 256 + by) for the walls' height band. */
  terrain: Map<number, { heights: number[]; bx: number; by: number }>;
  /** The clearance a query uses when it gives none. */
  clearance: number;
  nodeSets: Map<number, NavNodeSet>;
  /**
   * Edge visibility between nodes, kept across queries: per clearance and band (the ground offset of the query's ends, in quarter metres) a map from a node pair
   * to whether a wall blocks it. Only a node-to-node edge is kept (a query's own ends vary). Safe to drop: `edgeCache.clear()` before posting the geom.
   */
  edgeCache: Map<string, Map<number, boolean>>;
  /** Per clearance and band, whether each node stands clear of the obstacles in that band (0 not yet read, 1 yes, 2 no): the same cache rule as `edgeCache`. */
  nodeOk: Map<string, Uint8Array>;
  stats: NavGeomStats;
}

const defaultNow = (): number => performance.now();
const blockOf = (lb: number): { bx: number; by: number } => ({ bx: (lb >>> 24) & 0xFF, by: (lb >>> 16) & 0xFF });

/**
 * A cell doorway's id: its cell id, plus 2^32 for each outside doorway of that cell before it in the cell's door list, so the first (usually
 * the only) one is just the cell id. Numbers stay exact (under 2^53).
 */
export const doorwayId = (cell: number, index: number): number => (cell >>> 0) + index * 0x100000000;

/** The squared distance from point (px, py) to segment (x0,y0)-(x1,y1); `hitT` is left at the parameter of the nearest point. */
let hitT = 0;
function ptSegD2(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const ex = x1 - x0, ey = y1 - y0, l2 = ex * ex + ey * ey;
  let t = 0;
  if (l2 > 0) { t = ((px - x0) * ex + (py - y0) * ey) / l2; t = t < 0 ? 0 : t > 1 ? 1 : t; }
  hitT = t;
  const dx = px - x0 - ex * t, dy = py - y0 - ey * t;
  return dx * dx + dy * dy;
}
/** The squared distance between segments ab and cd; `hitT` is left at the parameter along ab of the nearest point. */
function segSegD2(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const rx = bx - ax, ry = by - ay, sx = dx - cx, sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) > 1e-12) {
    const t = ((cx - ax) * sy - (cy - ay) * sx) / den;
    const u = ((cx - ax) * ry - (cy - ay) * rx) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) { hitT = t; return 0; }
  }
  // a and b against cd, c and d against ab
  let best = ptSegD2(ax, ay, cx, cy, dx, dy), bt = 0;
  let d = ptSegD2(bx, by, cx, cy, dx, dy); if (d < best) { best = d; bt = 1; }
  d = ptSegD2(cx, cy, ax, ay, bx, by); if (d < best) { best = d; bt = hitT; }
  d = ptSegD2(dx, dy, ax, ay, bx, by); if (d < best) { best = d; bt = hitT; }
  hitT = bt;
  return best;
}

/** Whether (x, y) is steeper ground than a body walks (TerrainCollision.ACE_FLOOR_Z), on terrain the geom has. Missing terrain is open. */
function steepAt(terrain: NavGeom['terrain'], x: number, y: number): boolean {
  const bx = Math.floor(x / 192), by = Math.floor(y / 192);
  const t = terrain.get(bx * 256 + by);
  if (!t) return false;
  const [gx, gy] = TerrainCollision.sampleGradient(t.heights, x - bx * 192, y - by * 192, t.bx, t.by);
  return 1 / Math.sqrt(gx * gx + gy * gy + 1) < TerrainCollision.ACE_FLOOR_Z;
}

/** The terrain height at frame metres (x, y), NaN where the geom has no terrain. */
function terrainHeightAt(terrain: NavGeom['terrain'], x: number, y: number): number {
  const bx = Math.floor(x / 192), by = Math.floor(y / 192), t = terrain.get(bx * 256 + by);
  return t ? TerrainCollision.sampleHeight(t.heights, x - bx * 192, y - by * 192, t.bx, t.by) : NaN;
}

/** The edges between steep and walkable terrain triangles, as terrain-high wall segments (frame metres). */
function terrainEdges(terrain: NavGeom['terrain']): WallSeg[] {
  const out: WallSeg[] = [];
  const CELL = TerrainCollision.CELL_SIZE;
  for (const [key, t] of terrain) {
    const ox = Math.floor(key / 256) * 192, oy = (key % 256) * 192;
    for (let col = 0; col < 8; col++) for (let row = 0; row < 8; row++) {
      const nwse = computeCellSplitDir(t.bx, t.by, col, row);
      const x = ox + col * CELL, y = oy + row * CELL;
      const sw = [x, y], se = [x + CELL, y], nw = [x, y + CELL], ne = [x + CELL, y + CELL];
      // The cell's two triangles, each with the point inside it that the gradient is read at.
      const tris = nwse
        ? [{ v: [sw, se, nw], s: [0.25, 0.25] }, { v: [se, ne, nw], s: [0.75, 0.75] }]
        : [{ v: [sw, nw, ne], s: [0.25, 0.75] }, { v: [sw, se, ne], s: [0.75, 0.25] }];
      for (const tri of tris) {
        if (!steepAt(terrain, x + tri.s[0] * CELL, y + tri.s[1] * CELL)) continue;
        const cx = (tri.v[0][0] + tri.v[1][0] + tri.v[2][0]) / 3, cy = (tri.v[0][1] + tri.v[1][1] + tri.v[2][1]) / 3;
        for (let i = 0; i < 3; i++) {
          const p = tri.v[i], q = tri.v[(i + 1) % 3];
          const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
          const l = Math.hypot(mx - cx, my - cy) || 1;
          // Just past the edge, away from the triangle's middle: the neighbour across it (the same cell's other triangle, or the next cell's, or the next block's).
          if (steepAt(terrain, mx + ((mx - cx) / l) * 0.05, my + ((my - cy) / l) * 0.05)) continue;
          out.push({ x0: p[0], y0: p[1], x1: q[0], y1: q[1], zMin: -TERRAIN_Z, zMax: TERRAIN_Z });
        }
      }
    }
  }
  return out;
}

/** A circle as a polygon of tangent sides (wall segments), so the planner's one obstacle shape is the segment. */
function circleWalls(c: StaticCircle): WallSeg[] {
  const rv = c.r / Math.cos(Math.PI / CIRCLE_SIDES);
  const out: WallSeg[] = [];
  for (let k = 0; k < CIRCLE_SIDES; k++) {
    const a0 = ((k - 0.5) * 2 * Math.PI) / CIRCLE_SIDES, a1 = ((k + 0.5) * 2 * Math.PI) / CIRCLE_SIDES;
    out.push({ x0: c.x + rv * Math.cos(a0), y0: c.y + rv * Math.sin(a0), x1: c.x + rv * Math.cos(a1), y1: c.y + rv * Math.sin(a1), zMin: c.zMin, zMax: c.zMax });
  }
  return out;
}

/**
 * The corner nodes of `walls` inflated by `r`: each end of a wall gives the two corners of its square cap, one node per position (the corners every wall that meets
 * there gives are one; its height span is theirs together). Which of them stand clear of the other obstacles depends on the height the body walks at (a gate's lintel
 * is no obstacle to the jambs under it), so that is decided when a query reads them (`usable`), not here.
 */
function cornerNodes(walls: WallSeg[], doorways: NavDoorway[], r: number): NavNodeSet {
  const xs: number[] = [], ys: number[] = [], door: number[] = [], zLo: number[] = [], zHi: number[] = [], offLo: number[] = [];
  const at = new Map<number, number>();
  for (const w of walls) {
    const dx = w.x1 - w.x0, dy = w.y1 - w.y0, len = Math.hypot(dx, dy);
    if (len < MIN_WALL_M) continue;
    const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
    for (const [px, py, sgn] of [[w.x1, w.y1, 1], [w.x0, w.y0, -1]] as const) {
      for (const side of [1, -1]) {
        const x = px + r * (ux * sgn + nx * side), y = py + r * (uy * sgn + ny * side);
        const k = Math.round(x * 100) * 4194304 + Math.round(y * 100);
        const have = at.get(k);
        const rl = w.offMin ?? -Infinity;
        if (have === undefined) { at.set(k, xs.length); xs.push(x); ys.push(y); door.push(-1); zLo.push(w.zMin); zHi.push(w.zMax); offLo.push(rl); }
        else { zLo[have] = Math.min(zLo[have], w.zMin); zHi[have] = Math.max(zHi[have], w.zMax); offLo[have] = Math.min(offLo[have], rl); }
      }
    }
  }
  doorways.forEach((d, i) => {
    for (const side of [1, -1]) {
      xs.push(d.cx + d.nx * DOOR_NODE_OFFSET_M * side); ys.push(d.cy + d.ny * DOOR_NODE_OFFSET_M * side);
      door.push(i); zLo.push(d.zBottom); zHi.push(d.zTop); offLo.push(-Infinity);
    }
  });
  return { clearance: r - BODY_RADIUS_M, radius: r, xs, ys, door, zLo, zHi, offLo };
}

/**
 * Build the obstacle set and corner nodes from up to 3 x 3 neighbouring landblocks' CellGraphs.
 * `opts.clearance`: the default clearance beyond the body's radius (DEFAULT_CLEARANCE_M); its nodes are built now. The retry's nodes (MIN_CLEARANCE_M) are built on the
 * first query that needs them, or now with `opts.retry` (a worker that has the time). `opts.now`: the clock `stats.buildMs` reads (performance.now).
 */
export function buildNavGeom(graphs: readonly CellGraph[], opts: { clearance?: number; now?: () => number; retry?: boolean } = {}): NavGeom {
  const now = opts.now ?? defaultNow;
  const t0 = now();
  const clearance = opts.clearance ?? DEFAULT_CLEARANCE_M;
  const blocks = graphs.map((g) => ({ g, ...blockOf(g.landblock) }));
  const minBx = Math.min(...blocks.map((b) => b.bx)), minBy = Math.min(...blocks.map((b) => b.by));
  const originX = (Number.isFinite(minBx) ? minBx : 0) * 192, originY = (Number.isFinite(minBy) ? minBy : 0) * 192;
  const walls: WallSeg[] = [];
  const by = { graph: 0, statics: 0, terrain: 0, drops: 0, circles: 0 };
  const circles: StaticCircle[] = [];
  const doorways: NavDoorway[] = [];
  const terrain: NavGeom['terrain'] = new Map();
  const seg = (w: WallSeg, ox: number, oy: number): WallSeg => ({ x0: w.x0 + ox, y0: w.y0 + oy, x1: w.x1 + ox, y1: w.y1 + oy, zMin: w.zMin, zMax: w.zMax, ...(w.offMin !== undefined ? { offMin: w.offMin } : {}) });
  for (const { g, bx, by: byy } of blocks) {
    const ox = bx * 192 - originX, oy = byy * 192 - originY;
    for (const w of g.walls ?? []) { walls.push(seg(w, ox, oy)); by.graph++; }
    for (const w of g.statics?.walls ?? []) { walls.push(seg(w, ox, oy)); by.statics++; }
    for (const w of g.statics?.drops ?? []) { walls.push(seg(w, ox, oy)); by.drops++; }
    for (const c of g.statics?.circles ?? []) {
      const fc = { ...c, x: c.x + ox, y: c.y + oy };
      circles.push(fc);
      for (const w of circleWalls(fc)) { walls.push(w); by.circles++; }
    }
    const tr = g.terrain ?? g.statics?.terrain;
    if (tr) terrain.set((bx - originX / 192) * 256 + (byy - originY / 192), { heights: tr.heights, bx: tr.bx, by: tr.by });
    for (const [cell, list] of g.doors) {
      let idx = 0;
      for (const d of list) {
        if (d.b !== 0xFFFF) continue;
        const id = doorwayId(cell, idx++);
        if (!(walkableExit(d) || lowDoorway(d)) || d.half === undefined || !(d.half > 0)) continue;
        const h = Math.hypot(d.normal.x, d.normal.y);
        if (h < 0.5) continue;
        const nx = d.normal.x / h, ny = d.normal.y / h, tx = -ny, ty = nx;
        doorways.push({
          id, cell: cell >>> 0, cx: d.at.x + ox, cy: d.at.y + oy, nx, ny,
          x0: d.at.x + ox - tx * d.half, y0: d.at.y + oy - ty * d.half, x1: d.at.x + ox + tx * d.half, y1: d.at.y + oy + ty * d.half,
          zBottom: d.bottom ?? d.at.z, zTop: (d.bottom ?? d.at.z) + (d.height ?? 2),
        });
      }
    }
  }
  // Terrain keys above are relative to the origin block; the walls' frame is the same.
  for (const w of terrainEdges(terrain)) { walls.push(w); by.terrain++; }
  const geom: NavGeom = {
    originX, originY, landblocks: blocks.map((b) => g32(b.g.landblock)), walls, circles, doorways, terrain, clearance, nodeSets: new Map(), edgeCache: new Map(), nodeOk: new Map(),
    stats: { landblocks: blocks.length, walls: walls.length, wallsBySource: by, circles: circles.length, doorways: doorways.length, nodes: {}, buildMs: {} },
  };
  let tPrev = t0;
  for (const c of new Set(opts.retry ? [clearance, MIN_CLEARANCE_M] : [clearance])) {
    nodeSetFor(geom, c);
    const t = now();
    geom.stats.buildMs[String(c)] = t - tPrev;
    tPrev = t;
  }
  return geom;
}
const g32 = (n: number): number => n >>> 0;

/** The corner nodes at `clearance`, built once per geom and clearance. */
export function nodeSetFor(geom: NavGeom, clearance: number): NavNodeSet {
  let s = geom.nodeSets.get(clearance);
  if (!s) {
    s = cornerNodes(geom.walls, geom.doorways, BODY_RADIUS_M + clearance);
    geom.nodeSets.set(clearance, s);
    geom.stats.nodes[String(clearance)] = s.xs.length;
  }
  return s;
}

/**
 * The nodes and bucket index a query that has avoid disks reads: the geometry's own, plus the corners and sides of each disk (a tangent polygon, every band). Nothing of the
 * geometry is touched: the node arrays are copied and only the buckets the disks reach are copied before the polygon's sides are added.
 */
function withAvoid(geom: NavGeom, base: NavNodeSet, baseIdx: Map<number, WallSeg[]>, baseOk: Uint8Array, avoid: ReadonlyArray<{ x: number; y: number; r: number }>): { ns: NavNodeSet; idx: Map<number, WallSeg[]>; ok: Uint8Array } | null {
  const extra: WallSeg[] = [];
  const disks: Array<{ x: number; y: number; reach: number }> = [];
  for (const a of avoid) {
    if (!(Number.isFinite(a.x) && Number.isFinite(a.y) && a.r > 0)) continue;
    const c = { x: a.x - geom.originX, y: a.y - geom.originY, r: a.r, zMin: -TERRAIN_Z, zMax: TERRAIN_Z };
    for (const w of circleWalls(c)) extra.push(w);
    // A node nearer a disk's polygon than this may have been read as clear without it.
    disks.push({ x: c.x, y: c.y, reach: c.r / Math.cos(Math.PI / CIRCLE_SIDES) + base.radius * NODE_KEEP_FACTOR });
  }
  if (!extra.length) return null;
  const more = cornerNodes(extra, [], base.radius);
  const ns: NavNodeSet = {
    clearance: base.clearance, radius: base.radius,
    xs: base.xs.concat(more.xs), ys: base.ys.concat(more.ys), door: base.door.concat(more.door), zLo: base.zLo.concat(more.zLo), zHi: base.zHi.concat(more.zHi), offLo: base.offLo.concat(more.offLo),
  };
  const idx = new Map(baseIdx);
  for (const [k, list] of wallIndex(extra)) idx.set(k, idx.get(k)?.concat(list) ?? list);
  // Result-neutral (a node inside a disk can only be used through an edge that is blocked anyway): it only keeps the search from carrying nodes a disk has already taken.
  // The geometry's own reads of which nodes stand clear carry over (a disk only adds an obstacle, so a node read as unusable stays so); the ones near a disk are read again.
  const ok = new Uint8Array(ns.xs.length);
  ok.set(baseOk.subarray(0, Math.min(baseOk.length, base.xs.length)));
  for (let i = 0; i < base.xs.length; i++) {
    if (!ok[i]) continue;
    for (const d of disks) if ((base.xs[i] - d.x) ** 2 + (base.ys[i] - d.y) ** 2 < d.reach * d.reach) { ok[i] = 0; break; }
  }
  return { ns, idx, ok };
}

/** Everything one query reads. */
interface QueryCtx {
  geom: NavGeom;
  r: number;
  ref: (x: number, y: number) => number;
  doors: ReadonlyMap<number, DoorState> | undefined;
  /** Metres a closed door costs. */
  doorM: number;
  /** The edge cache for this clearance and band. */
  cache: Map<number, boolean>;
  /** The walls' buckets. */
  idx: Map<number, WallSeg[]>;
  /** Per node of the clearance's set: whether it is usable in this band (NavGeom.nodeOk). */
  ok: Uint8Array;
  /**
   * The query's ground offset (the walkers' feet over the terrain under them, to the quarter metre the band is read at). A geometry with no terrain at all reads the lower end's own
   * height (ground taken as 0); a geometry with terrain whose ends it cannot read gets Infinity, so every floor wall binds (the safe side).
   * It is ONE number for the query (the smaller end's): a query whose ends are at different levels is not protected by floor walls, and a deck far higher over the ground at a wall
   * than at the ends (more than twice the query's offset: a flat deck on a slope of about its height over thirty metres) is walked off again. The walker's probe plus an avoid disk is the fallback.
   */
  offHi: number;
}

/**
 * The cost in metres added by the doorways segment (ax,ay)-(bx,by) crosses (Infinity: a locked one), and with `out` the ids crossed in order along it.
 * A doorway counts when its height span reaches into the body's span there (inBand), as a wall does.
 */
function doorPrice(q: QueryCtx, ax: number, ay: number, bx: number, by: number, out?: number[]): number {
  const ds = q.geom.doorways;
  if (!ds.length) return 0;
  let cost = 0;
  const hits: Array<{ t: number; id: number }> = [];
  const dx = bx - ax, dy = by - ay;
  const minX = Math.min(ax, bx) - 6, maxX = Math.max(ax, bx) + 6, minY = Math.min(ay, by) - 6, maxY = Math.max(ay, by) + 6;
  for (const d of ds) {
    if (d.cx < minX || d.cx > maxX || d.cy < minY || d.cy > maxY) continue;
    const ex = d.x1 - d.x0, ey = d.y1 - d.y0;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((d.x0 - ax) * ey - (d.y0 - ay) * ex) / den;
    const u = ((d.x0 - ax) * dy - (d.y0 - ay) * dx) / den;
    if (t <= 0 || t >= 1 || u < 0 || u > 1) continue;
    if (!inBand({ x0: 0, y0: 0, x1: 0, y1: 0, zMin: d.zBottom, zMax: d.zTop }, q.ref(ax + t * dx, ay + t * dy))) continue;
    const st = q.doors?.get(d.id) ?? 'open';
    if (st === 'locked') return Infinity;
    if (st === 'closed') cost += q.doorM;
    hits.push({ t, id: d.id });
  }
  if (out) for (const h of hits.sort((p, s) => p.t - s.t)) out.push(h.id);
  return cost;
}

/** The buckets a walk along a segment has visited (scratch). */
const walked = new Set<number>();
/** The wall that made the last `blocked` call say yes (scratch): a later test of a nearby segment tries this one first. */
let witness: WallSeg | null = null;

/**
 * Whether wall `w` stops the segment (ax,ay)-(bx,by) at radius `r` in the body's band: the segment comes within r of it (a free end may stand nearer than r, and
 * then the line may not get nearer than that end already is) at a place where the wall's span reaches into the body's span.
 */
function wallStops(q: QueryCtx, w: WallSeg, ax: number, ay: number, bx: number, by: number, freeA: boolean, freeB: boolean): boolean {
  // A floor's own wall binds only a query whose ground offset reaches it (exact, and before any distance is read).
  if (w.offMin !== undefined && q.offHi < w.offMin) return false;
  const r = q.r, r2 = (r - EDGE_EPS) * (r - EDGE_EPS);
  const d2 = segSegD2(ax, ay, bx, by, w.x0, w.y0, w.x1, w.y1);
  if (d2 >= r2) return false;
  const t = hitT;
  let need2 = r * r;
  if (freeA) need2 = Math.min(need2, ptSegD2(ax, ay, w.x0, w.y0, w.x1, w.y1));
  if (freeB) need2 = Math.min(need2, ptSegD2(bx, by, w.x0, w.y0, w.x1, w.y1));
  need2 = Math.max(need2, 1e-6);
  const nn = Math.max(0, Math.sqrt(need2) - EDGE_EPS);
  if (d2 >= nn * nn) return false;
  return inBand(w, q.ref(ax + t * (bx - ax), ay + t * (by - ay)));
}

/**
 * Whether the segment (ax,ay)-(bx,by) comes within the inflation radius of an obstacle whose height span reaches into the body's span there.
 * `freeA` / `freeB`: that end is a query point, not a node: it may stand nearer a wall than the radius (a goal against a wall, a start in a
 * doorway), and then the line must not get nearer that wall than the end already is. A yes leaves the wall that stopped it in `witness`.
 *
 * The walls are looked up in the buckets the segment's capsule passes through (a walk from (ax, ay) on, not the segment's whole box: a long edge touches a thin
 * line of buckets, and the wall that blocks it is usually near an end, so the walk ends early).
 */
function blocked(q: QueryCtx, ax: number, ay: number, bx: number, by: number, freeA: boolean, freeB: boolean): boolean {
  const r = q.r, idx = q.idx;
  const dxs = bx - ax, dys = by - ay;
  const len = Math.sqrt(dxs * dxs + dys * dys);
  const steps = Math.max(1, Math.ceil(len / (WALL_BUCKET_M / 2)));
  const reach = len / steps / 2 + r + 1e-6;
  const loX = Math.min(ax, bx) - r, hiX = Math.max(ax, bx) + r, loY = Math.min(ay, by) - r, hiY = Math.max(ay, by) + r;
  walked.clear();
  for (let s = 0; s <= steps; s++) {
    const x = ax + (dxs * s) / steps, y = ay + (dys * s) / steps;
    const x1 = Math.floor((x + reach) / WALL_BUCKET_M), y1 = Math.floor((y + reach) / WALL_BUCKET_M);
    for (let i = Math.floor((x - reach) / WALL_BUCKET_M); i <= x1; i++) for (let j = Math.floor((y - reach) / WALL_BUCKET_M); j <= y1; j++) {
      const k = bucketKey(i, j);
      if (walked.has(k)) continue;
      walked.add(k);
      const list = idx.get(k);
      if (!list) continue;
      for (let wi = 0; wi < list.length; wi++) {
        const w = list[wi];
        // The wall's own box against the segment's, grown by r.
        if ((w.x0 < loX && w.x1 < loX) || (w.x0 > hiX && w.x1 > hiX) || (w.y0 < loY && w.y1 < loY) || (w.y0 > hiY && w.y1 > hiY)) continue;
        if (wallStops(q, w, ax, ay, bx, by, freeA, freeB)) { witness = w; return true; }
      }
    }
  }
  return false;
}

/**
 * Whether node `i` is a corner a body walking in the query's band can turn at: the wall it is a corner of reaches into the body's span there, and no other wall that
 * does is within the inflation radius of it (a node on the boundary of a neighbour, as the joint of two collinear walls is, counts as inside it: NODE_KEEP_FACTOR).
 * Read once per node and band.
 */
function usable(q: QueryCtx, ns: NavNodeSet, i: number): boolean {
  const v = q.ok[i];
  if (v) return v === 1;
  const x = ns.xs[i], y = ns.ys[i], h = q.ref(x, y);
  let good = ns.zHi[i] > h + WALL_BAND_LO_M && ns.zLo[i] < h + WALL_BAND_HI_M && q.offHi >= ns.offLo[i];
  if (good) {
    const lim = q.r * (ns.door[i] >= 0 ? 1 : NODE_KEEP_FACTOR), lim2 = lim * lim;
    const x1 = Math.floor((x + lim) / WALL_BUCKET_M), y1 = Math.floor((y + lim) / WALL_BUCKET_M);
    scan: for (let bx = Math.floor((x - lim) / WALL_BUCKET_M); bx <= x1; bx++) for (let by = Math.floor((y - lim) / WALL_BUCKET_M); by <= y1; by++) {
      const list = q.idx.get(bucketKey(bx, by));
      if (list) for (const w of list) if (inBand(w, h) && (w.offMin === undefined || q.offHi >= w.offMin) && ptSegD2(x, y, w.x0, w.y0, w.x1, w.y1) < lim2) { good = false; break scan; }
    }
  }
  q.ok[i] = good ? 1 : 2;
  return good;
}

/**
 * Whether the point (ex, ey) is walled in at this clearance: it sees neither the other end (ox, oy) nor a single node, so no route leaves it. Looks at the nearest
 * nodes first (an open point sees one at once); a point inside an obstacle's inflation tests them all, which is the price of answering null without a search.
 */
function sealed(q: QueryCtx, ns: NavNodeSet, ex: number, ey: number, ox: number, oy: number, spent: Spent): 'sealed' | 'open' | 'cap' {
  spent.tests++;
  if (!blocked(q, ex, ey, ox, oy, true, true)) return 'open';
  const d2 = (i: number): number => (ns.xs[i] - ex) * (ns.xs[i] - ex) + (ns.ys[i] - ey) * (ns.ys[i] - ey);
  const order: number[] = [];
  for (let i = 0; i < ns.xs.length; i++) {
    if ((i & 255) === 255 && overCap(spent)) return 'cap';
    if (usable(q, ns, i) && !lockedNode(q, ns, i)) order.push(i);
  }
  order.sort((a, b) => d2(a) - d2(b));
  let k = 0;
  for (const i of order) {
    spent.tests++;
    if ((++k & 63) === 0 && overCap(spent)) return 'cap';
    if (!blocked(q, ex, ey, ns.xs[i], ns.ys[i], true, false)) return 'open';
  }
  return 'sealed';
}

/** Whether node `i` is a doorway node of a door the query was told is locked: no way through it, so no use as a turn. */
function lockedNode(q: QueryCtx, ns: NavNodeSet, i: number): boolean {
  return ns.door[i] >= 0 && q.doors?.get(q.geom.doorways[ns.door[i]].id) === 'locked';
}

/** A binary min-heap on `f`. */
interface Entry { f: number; node: number; ver: number }
class Heap {
  private a: Entry[] = [];
  get size(): number { return this.a.length; }
  push(e: Entry): void {
    const a = this.a;
    let i = a.push(e) - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): Entry {
    const a = this.a, top = a[0], last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

interface RoutePt { x: number; y: number; door: number }
type SearchOut = { kind: 'route'; pts: RoutePt[]; cost: number } | { kind: 'none' } | { kind: 'budget' } | { kind: 'cap' };
/** What a query has spent so far: nodes closed (`n`, the expansions) and edges tested for visibility (`tests`). */
interface Spent { n: number; tests: number; hits: number; now: () => number; t0: number; capMs: number }
/** Whether the query has run past its work cap by its own clock. */
const overCap = (spent: Spent): boolean => spent.now() - spent.t0 > spent.capMs;

/**
 * One A* over the nodes at one clearance. With a finite `limit` only the nodes inside the ellipse (start and goal its foci, `limit` the sum of distances) are
 * used, and a way costing more than `limit` is not taken: any way cheaper than `limit` lies inside it, so the answer under it is the best there is.
 *
 * Edges are tested lazily, when they come off the queue. A node holds one live entry: the cheapest straight-line way into it from a node already closed (the optimistic
 * cost). When that edge is found blocked its parent is struck off for that node and the next-best closed node takes its place, so a node is only ever tested against the
 * parents that could still be best. A node's cost is final when its tested entry is the cheapest on the queue (the straight distance is a consistent estimate).
 */
function search(q: QueryCtx, ns: NavNodeSet, sx: number, sy: number, gx: number, gy: number, limit: number, maxExp: number, maxTests: number, spent: Spent): SearchOut {
  const px = [sx, gx], py = [sy, gy], doorOf = [-1, -1], gid = [-1, -1];
  for (let i = 0; i < ns.xs.length; i++) {
    if (Math.hypot(ns.xs[i] - sx, ns.ys[i] - sy) + Math.hypot(ns.xs[i] - gx, ns.ys[i] - gy) > limit) continue;
    if ((i & 255) === 255 && overCap(spent)) return { kind: 'cap' };
    if (!usable(q, ns, i) || lockedNode(q, ns, i)) continue;
    px.push(ns.xs[i]); py.push(ns.ys[i]); doorOf.push(ns.door[i]); gid.push(i);
  }
  const n = px.length;
  /** The edge cache key of a node pair: the two ids in one number, collision-free for any node count (a * count + b). */
  const nodeCount = ns.xs.length;
  const dist = (a: number, b: number): number => { const dx = px[a] - px[b], dy = py[a] - py[b]; return Math.sqrt(dx * dx + dy * dy); };
  const h = (i: number): number => { const dx = px[i] - gx, dy = py[i] - gy; return Math.sqrt(dx * dx + dy * dy); };
  const closed = new Uint8Array(n), tested = new Uint8Array(n);
  const gOf = new Float64Array(n), bestG = new Float64Array(n).fill(Infinity);
  const bestFrom = new Int32Array(n).fill(-1), ver = new Int32Array(n), parent = new Int32Array(n).fill(-1);
  /** Per node, the closed nodes whose edge into it was found blocked (struck off its parent list). */
  const failedFrom: number[][] = [];
  /** Per node, the wall that last stopped an edge into it: the next edge into it is tried against that wall first (a wall that stopped one parent usually stops its neighbours). */
  const wit: Array<WallSeg[] | undefined> = new Array(n);
  const stamp = new Int32Array(n);
  let stampN = 0;
  const closedList: number[] = [];
  const heap = new Heap();
  const offer = (m: number, g: number, from: number, isTested: boolean): void => {
    bestG[m] = g; bestFrom[m] = from; tested[m] = isTested ? 1 : 0; ver[m]++;
    if (g + h(m) <= limit) heap.push({ f: g + h(m), node: m, ver: ver[m] });
  };
  /**
   * A node's entry was blocked: the next-best closed parent that has not failed for it. The closed nodes are put in a min-heap by their optimistic cost into the node once
   * (a snapshot; its top is the next parent to try, struck off when it fails); nodes closed since are read from the tail of the closed list, so the work of a failure does
   * not grow with the closed set.
   */
  const snapV: Array<number[] | undefined> = new Array(n), snapC: Array<number[] | undefined> = new Array(n), snapLen = new Int32Array(n);
  const snapPop = (m: number): void => {
    const vs = snapV[m]!, cs = snapC[m]!;
    const v = vs.pop()!, c = cs.pop()!;
    const last = vs.length;
    if (last === 0) return;
    let i = 0;
    for (;;) {
      let k = 2 * i + 1;
      if (k >= last) break;
      if (k + 1 < last && cs[k + 1] < cs[k]) k++;
      if (cs[k] >= c) break;
      vs[i] = vs[k]; cs[i] = cs[k]; i = k;
    }
    vs[i] = v; cs[i] = c;
  };
  const siftUp = (vs: number[], cs: number[], from: number): void => {
    const v = vs[from], c = cs[from];
    let i = from;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cs[p] <= c) break;
      vs[i] = vs[p]; cs[i] = cs[p]; i = p;
    }
    vs[i] = v; cs[i] = c;
  };
  const repair = (m: number): void => {
    stampN++;
    const bad = failedFrom[m];
    if (bad) for (const v of bad) stamp[v] = stampN;
    let vs = snapV[m], cs = snapC[m];
    if (!vs || !cs) { vs = snapV[m] = []; cs = snapC[m] = []; }
    // Absorb the nodes closed since the last look (the ones that already failed for m stay out).
    for (let i = snapLen[m]; i < closedList.length; i++) {
      const v = closedList[i];
      if (stamp[v] === stampN) continue;
      vs.push(v); cs.push(gOf[v] + dist(v, m));
      siftUp(vs, cs, vs.length - 1);
    }
    snapLen[m] = closedList.length;
    if (vs.length === 0) { bestG[m] = Infinity; bestFrom[m] = -1; ver[m]++; return; }
    offer(m, cs[0], vs[0], false);
  };
  /** Node m's entry from v was blocked: strike v off m's parents (the snapshot's top is popped, any other goes on the failed list). */
  const strike = (m: number, v: number): void => {
    const top = snapV[m];
    if (top && top.length > 0 && top[0] === v) snapPop(m);
    else (failedFrom[m] ??= []).push(v);
  };
  offer(0, 0, -1, true);
  while (heap.size) {
    const e = heap.pop(), m = e.node;
    if (closed[m] || e.ver !== ver[m]) continue;
    if (!tested[m]) {
      const v = bestFrom[m];
      const key = v > 1 && m > 1 ? (gid[v] < gid[m] ? gid[v] * nodeCount + gid[m] : gid[m] * nodeCount + gid[v]) : -1;
      let isBlocked = key >= 0 ? q.cache.get(key) : undefined;
      if (isBlocked !== undefined && (++spent.hits & 255) === 0 && overCap(spent)) return { kind: 'cap' };
      if (isBlocked === undefined) {
        const ws = wit[m];
        if (ws) for (const w of ws) if (wallStops(q, w, px[v], py[v], px[m], py[m], v <= 1, m <= 1)) { isBlocked = true; break; }
        if (isBlocked === undefined) {
          if (++spent.tests > maxTests) return { kind: 'budget' };
          if (spent.tests % CAP_CHECK_TESTS === 0 && spent.now() - spent.t0 > spent.capMs) return { kind: 'cap' };
          isBlocked = blocked(q, px[v], py[v], px[m], py[m], v <= 1, m <= 1);
          if (isBlocked && witness) { const l = wit[m] ??= []; if (l.length >= WITNESSES_PER_NODE) l.shift(); l.push(witness); }
        }
        if (key >= 0) { if (q.cache.size > EDGE_CACHE_MAX) q.cache.clear(); q.cache.set(key, isBlocked); }
      }
      if (isBlocked) { strike(m, v); repair(m); continue; }
      const dp = doorPrice(q, px[v], py[v], px[m], py[m]);
      if (!Number.isFinite(dp)) { strike(m, v); repair(m); continue; }
      if (dp > 0) { offer(m, bestG[m] + dp, v, true); continue; }
    }
    closed[m] = 1; gOf[m] = bestG[m]; parent[m] = bestFrom[m];
    if (m === 1) {
      const idx: number[] = [];
      for (let i = 1; i !== -1; i = parent[i]) idx.push(i);
      return { kind: 'route', pts: idx.reverse().map((i) => ({ x: px[i], y: py[i], door: doorOf[i] })), cost: gOf[1] };
    }
    if (++spent.n > maxExp) return { kind: 'budget' };
    if (spent.n % CAP_CHECK_EXPANSIONS === 0 && spent.now() - spent.t0 > spent.capMs) return { kind: 'cap' };
    closedList.push(m);
    for (let k = 1; k < n; k++) {
      if (closed[k]) continue;
      const c = gOf[m] + dist(m, k);
      if (c < bestG[k]) offer(k, c, m, false);
    }
  }
  return { kind: 'none' };
}

/** The frame coordinates of a query's ends, and the height band its walls are read in: the terrain under the walk plus the ends' offset from it (bandRefFrom), cached per `bandKey`. */
function queryBand(geom: NavGeom, start: V3, goal: V3): { sx: number; sy: number; gx: number; gy: number; ref: (x: number, y: number) => number; bandKey: number; offHi: number } {
  const sx = start.x - geom.originX, sy = start.y - geom.originY, gx = goal.x - geom.originX, gy = goal.y - geom.originY;
  const ground = geom.terrain.size ? (x: number, y: number): number => terrainHeightAt(geom.terrain, x, y) : null;
  const lowZ = Math.min(start.z, goal.z);
  const base = bandRefFrom(ground, (p) => Number.isFinite(ground ? ground(p.x, p.y) : NaN), { x: sx, y: sy, z: start.z }, { x: gx, y: gy, z: goal.z });
  // The band's ground offset (the walkers' ends above the terrain), to a quarter metre, and the band itself is read at that offset: the edge and node caches are kept per
  // quantised band, so every query that shares one must see the same walls (an answer may not depend on which query filled the cache first).
  let bandKey = Math.round(lowZ * 4);
  let offQ = NaN;
  if (ground) {
    const g0 = ground(sx, sy), g1 = ground(gx, gy);
    const off = Number.isFinite(g0) ? base(sx, sy) - g0 : Number.isFinite(g1) ? base(gx, gy) - g1 : NaN;
    if (Number.isFinite(off)) { bandKey = Math.round(off * 4) + 1_000_000; offQ = Math.round(off * 4) / 4; }
  }
  const lowQ = Math.round(lowZ * 4) / 4;
  // No terrain under a point (a missing neighbour): the lower end's own height, to the same quarter metre.
  const ref = (x: number, y: number): number => {
    if (ground && Number.isFinite(offQ)) { const g = ground(x, y); if (Number.isFinite(g)) return g + offQ; }
    return lowQ;
  };
  return { sx, sy, gx, gy, ref, bandKey, offHi: ground && Number.isFinite(offQ) ? offQ : geom.terrain.size ? Infinity : lowQ };
}

/**
 * Plan a route from `q.start` to `q.goal` over the obstacle geometry (global metres). `points` leave out the start and end at the goal; `doorways` are the ids of
 * the cell doorways it passes through, in order. At the default clearance first (q.clearance, else the geom's), then once at MIN_CLEARANCE_M. Null: no route at
 * either clearance within `maxExpansions` nodes (counted across both).
 * Doors: 'open' and absent ones are free, 'closed' ones cost DOOR_OPEN_S at `q.runSpeed` (RUN_ANIM_SPEED), 'locked' ones are never used.
 * Heights in `points` are estimates (the terrain under each plus the walker's offset from it); the goal keeps the given z.
 */
export function geoRoute(geom: NavGeom, q: GeoRouteQuery): GeoRouteResult | null {
  const now = q.now ?? defaultNow;
  const t0 = now();
  const maxExp = q.maxExpansions ?? DEFAULT_MAX_EXPANSIONS;
  const { sx, sy, gx, gy, ref, bandKey, offHi } = queryBand(geom, q.start, q.goal);
  const doorM = DOOR_OPEN_S * (q.runSpeed ?? RUN_ANIM_SPEED);
  const spent: Spent = { n: 0, tests: 0, hits: 0, now, t0, capMs: q.maxMs ?? DEFAULT_MAX_MS };
  const fail = (why: GeoNullReason): null => { q.onNull?.(why); return null; };
  const maxTests = maxExp * TESTS_PER_EXPANSION;
  const direct = Math.hypot(gx - sx, gy - sy);
  const first = q.clearance ?? geom.clearance;
  const tries = first > MIN_CLEARANCE_M ? [first, MIN_CLEARANCE_M] : [first];
  for (const c of tries) {
    let ns = nodeSetFor(geom, c);
    const cacheKey = `${c}|${bandKey}`;
    let cache = geom.edgeCache.get(cacheKey);
    if (!cache) geom.edgeCache.set(cacheKey, cache = new Map());
    let ok = geom.nodeOk.get(cacheKey);
    if (!ok) geom.nodeOk.set(cacheKey, ok = new Uint8Array(ns.xs.length));
    let idx = wallIndex(geom.walls);
    // Avoid disks change which nodes stand clear and which edges are blocked: this query's caches and nodes are its own and are never kept.
    const av = q.avoid?.length ? withAvoid(geom, ns, idx, ok, q.avoid) : null;
    if (av) { ns = av.ns; idx = av.idx; cache = new Map(); ok = av.ok; }
    const ctx: QueryCtx = { geom, r: BODY_RADIUS_M + c, ref, doors: q.doors, doorM, cache, idx, ok, offHi };
    const ends = [sealed(ctx, ns, sx, sy, gx, gy, spent)];
    if (ends[0] === 'cap') return fail('cap');
    if (ends[0] === 'open') ends.push(sealed(ctx, ns, gx, gy, sx, sy, spent));
    if (ends[ends.length - 1] === 'cap') return fail('cap');
    if (ends.includes('sealed')) continue;
    // A near ellipse first (most routes are a short detour), then the whole set.
    for (const limit of [direct * 1.2 + 12, Infinity]) {
      const r = search(ctx, ns, sx, sy, gx, gy, limit, maxExp, maxTests, spent);
      if (r.kind === 'budget') return fail('budget');
      if (r.kind === 'cap') return fail('cap');
      if (r.kind === 'none') continue;
      const points: V3[] = [];
      const doorways: number[] = [];
      let ax = sx, ay = sy;
      for (let i = 1; i < r.pts.length; i++) {
        const p = r.pts[i];
        const ids: number[] = [];
        doorPrice(ctx, ax, ay, p.x, p.y, ids);
        for (const id of ids) if (doorways[doorways.length - 1] !== id) doorways.push(id);
        const last = i === r.pts.length - 1;
        points.push(last ? { x: q.goal.x, y: q.goal.y, z: q.goal.z }
          : { x: p.x + geom.originX, y: p.y + geom.originY, z: p.door >= 0 ? geom.doorways[p.door].zBottom : ref(p.x, p.y) });
        ax = p.x; ay = p.y;
      }
      return { points, expansions: spent.n, ms: now() - t0, clearanceUsed: c, doorways, edgeTests: spent.tests };
    }
  }
  return fail('unreachable');
}
