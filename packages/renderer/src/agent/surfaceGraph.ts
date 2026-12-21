/**
 * surfaceGraph - the walkable surfaces of ONE cell as a graph, and a route over them.
 *
 * A cell can hold several storeys over the same x,y: a spiral stair is a single EnvCell whose walkable polygons (treads, landings,
 * a base) climb 15 m while the cell graph (cellPath.ts) knows only its doorways, so a route from the base to the top inside the
 * cell was one straight leg 15 m high. This module joins the cell's floor polygons (the `CellGraph.floors` loadCellGraph already
 * builds) into a graph a body can walk, and finds the shortest way along it, emitting a waypoint at every crossing from one
 * surface to the next.
 *
 * Two polygons are joined when a body steps from one onto the other:
 *  - their edges lie along one another (parallel, within `seam` metres seen from above, overlapping by MIN_OVERLAP_M): a tread's
 *    edge is inset from its neighbour's (0.15 m in a real tower), so a join through shared vertices breaks the stair into
 *    1-5 polygon pieces; or
 *  - an edge of one lies on the other (a flight's first tread starts on the base's floor, inside its outline);
 * AND the two planes are no more than `stepUp` apart there (a walkable slope needs no step at all: every polygon the cell graph
 * keeps already has normal.z >= PhysicsGlobals.FloorZ).
 *
 * Pure: no DOM, clock or dat access, so the cell graph, the walker and (later) routePlannerCells (#797) can all read it.
 */
import type { FloorPoly, Vec3 } from './cellPath.js';

/** The most a body steps up on foot (m): cellPath.WALK_STEP_UP_M, the human Setup's StepUpHeight. cellPath passes its own value. */
export const SURFACE_STEP_UP_M = 0.6;
/** How far apart (seen from above) two surfaces' edges may be and still join: a tread's edge is inset about 0.15 m from the next. */
export const SURFACE_SEAM_M = 0.25;
/** Two edges must run along one another for at least this long (m) to join, so two polygons touching at a corner do not. */
export const MIN_OVERLAP_M = 0.1;
/** Two edges whose unit directions' cross product is over this are not parallel (sin of the angle between them). */
const PARALLEL_SIN = 0.25;
/** A route's point is dropped when it lies within this of the line between its neighbours (m): a flight of treads is one straight run. */
const COLLINEAR_M = 0.06;
/** How far (m) a start or goal's height may be from the surface it is placed on. */
export const SURFACE_SNAP_M = 1.2;

export interface SurfaceOptions { stepUp?: number; seam?: number }

/** A crossing from one surface onto the next: where, on the plane of the surface stepped onto. */
export interface SurfaceLink { to: number; at: Vec3 }
export interface SurfaceGraph { polys: FloorPoly[]; adj: SurfaceLink[][] }

const zOn = (f: FloorPoly, x: number, y: number): number => (f.d - f.n.x * x - f.n.y * y) / f.n.z;

function insideXY(pts: Vec3[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Distance (seen from above) from (x, y) to the outline of a polygon. */
function edgeDistance(pts: Vec3[], x: number, y: number): number {
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const ex = b.x - a.x, ey = b.y - a.y, l2 = ex * ex + ey * ey;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (a.x + ex * t), y - (a.y + ey * t)));
  }
  return best;
}

/** Whether (x, y) is on the polygon, or within `tol` of its outline. */
const onPoly = (pts: Vec3[], x: number, y: number, tol: number): boolean => insideXY(pts, x, y) || edgeDistance(pts, x, y) <= tol;

/** Where a body crosses from `a` onto `b` along their edges (landscape xy), or null when no edge of one runs along an edge of the other. */
function edgeContact(a: FloorPoly, b: FloorPoly, seam: number): { x: number; y: number } | null {
  let best: { x: number; y: number; len: number } | null = null;
  for (let i = 0; i < a.pts.length; i++) {
    const a0 = a.pts[i], a1 = a.pts[(i + 1) % a.pts.length];
    const ax = a1.x - a0.x, ay = a1.y - a0.y, la = Math.hypot(ax, ay);
    if (la < 1e-6) continue;
    const ux = ax / la, uy = ay / la;
    for (let j = 0; j < b.pts.length; j++) {
      const b0 = b.pts[j], b1 = b.pts[(j + 1) % b.pts.length];
      const bx = b1.x - b0.x, by = b1.y - b0.y, lb = Math.hypot(bx, by);
      if (lb < 1e-6 || Math.abs(ux * (by / lb) - uy * (bx / lb)) > PARALLEL_SIN) continue;
      // b's end points along a's edge (t) and across it (s).
      const t0 = (b0.x - a0.x) * ux + (b0.y - a0.y) * uy, t1 = (b1.x - a0.x) * ux + (b1.y - a0.y) * uy;
      const s0 = -(b0.x - a0.x) * uy + (b0.y - a0.y) * ux, s1 = -(b1.x - a0.x) * uy + (b1.y - a0.y) * ux;
      if (Math.abs(s0) > seam || Math.abs(s1) > seam) continue;
      const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(la, Math.max(t0, t1));
      if (hi - lo < MIN_OVERLAP_M) continue;
      const m = (lo + hi) / 2;
      const s = Math.abs(t1 - t0) > 1e-9 ? (s0 + ((m - t0) / (t1 - t0)) * (s1 - s0)) / 2 : s0 / 2;
      if (!best || hi - lo > best.len) best = { x: a0.x + ux * m - uy * s, y: a0.y + uy * m + ux * s, len: hi - lo };
    }
  }
  return best;
}

/** Where an edge of `b` lies on `a` (the edge's middle is on a's outline or inside it), or null. `b` starts on `a`: a flight begins on the floor. */
function edgeOnPoly(a: FloorPoly, b: FloorPoly, seam: number): { x: number; y: number } | null {
  let best: { x: number; y: number; d: number } | null = null;
  for (let j = 0; j < b.pts.length; j++) {
    const b0 = b.pts[j], b1 = b.pts[(j + 1) % b.pts.length];
    const x = (b0.x + b1.x) / 2, y = (b0.y + b1.y) / 2;
    if (!onPoly(a.pts, x, y, seam)) continue;
    const d = Math.abs(zOn(a, x, y) - zOn(b, x, y));
    if (!best || d < best.d) best = { x, y, d };
  }
  return best;
}

/**
 * The point of polygon `f` nearest (x, y) seen from above, nudged a hair inside it: a crossing lands ON the surface stepped onto, not in the
 * gap between two treads (a waypoint over no floor is one a body cannot stand on).
 */
function onto(f: FloorPoly, x: number, y: number): Vec3 {
  let px = x, py = y;
  if (!insideXY(f.pts, x, y)) {
    let best = Infinity;
    for (let i = 0; i < f.pts.length; i++) {
      const a = f.pts[i], b = f.pts[(i + 1) % f.pts.length];
      const ex = b.x - a.x, ey = b.y - a.y, l2 = ex * ex + ey * ey;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / l2)) : 0;
      const cx = a.x + ex * t, cy = a.y + ey * t, d = Math.hypot(x - cx, y - cy);
      if (d < best) { best = d; px = cx; py = cy; }
    }
    const mx = f.pts.reduce((t, p) => t + p.x, 0) / f.pts.length, my = f.pts.reduce((t, p) => t + p.y, 0) / f.pts.length;
    const l = Math.hypot(mx - px, my - py) || 1;
    px += ((mx - px) / l) * 0.03; py += ((my - py) / l) * 0.03;
  }
  return { x: px, y: py, z: zOn(f, px, py) };
}

/** Joins the polygons of one cell by edge overlap (see the file's header). `seam` 0 joins only polygons whose outlines touch exactly. */
export function buildSurfaceGraph(polys: FloorPoly[], opts: SurfaceOptions = {}): SurfaceGraph {
  const stepUp = opts.stepUp ?? SURFACE_STEP_UP_M, seam = opts.seam ?? SURFACE_SEAM_M;
  const adj: SurfaceLink[][] = polys.map(() => []);
  const box = polys.map((f) => ({
    x0: Math.min(...f.pts.map((p) => p.x)) - seam, x1: Math.max(...f.pts.map((p) => p.x)) + seam,
    y0: Math.min(...f.pts.map((p) => p.y)) - seam, y1: Math.max(...f.pts.map((p) => p.y)) + seam,
  }));
  for (let i = 0; i < polys.length; i++) {
    for (let j = i + 1; j < polys.length; j++) {
      const bi = box[i], bj = box[j];
      if (bi.x1 < bj.x0 || bj.x1 < bi.x0 || bi.y1 < bj.y0 || bj.y1 < bi.y0) continue;
      const at = edgeContact(polys[i], polys[j], seam) ?? edgeOnPoly(polys[i], polys[j], seam) ?? edgeOnPoly(polys[j], polys[i], seam);
      if (!at) continue;
      const zi = zOn(polys[i], at.x, at.y), zj = zOn(polys[j], at.x, at.y);
      if (Math.abs(zi - zj) > stepUp + 1e-6) continue;
      adj[i].push({ to: j, at: onto(polys[j], at.x, at.y) });
      adj[j].push({ to: i, at: onto(polys[i], at.x, at.y) });
    }
  }
  return { polys, adj };
}

/** The surface a body at `p` stands on: the polygon under (x, y) whose height there is nearest `p.z`, within SURFACE_SNAP_M; -1 when none. */
export function surfaceAt(g: SurfaceGraph, p: Vec3, snap = SURFACE_SNAP_M): number {
  let best = -1, bestD = snap + 1e-9;
  g.polys.forEach((f, i) => {
    if (!insideXY(f.pts, p.x, p.y)) return;
    const d = Math.abs(zOn(f, p.x, p.y) - p.z);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

/**
 * The shortest way over the surfaces from `from` to `to`: a point at each crossing from one surface onto the next (on the surface
 * stepped onto), then `to`. Null when either end is on no surface or the surfaces do not join them. Points on a straight run (a flight of
 * treads) are dropped.
 */
export function surfaceRoute(g: SurfaceGraph, from: Vec3, to: Vec3): Vec3[] | null {
  const s = surfaceAt(g, from), t = surfaceAt(g, to);
  if (s < 0 || t < 0) return null;
  if (s === t) return [to];
  // Dijkstra over the polygons; an entry's position is where the body came onto that polygon.
  const at = new Map<number, Vec3>([[s, from]]);
  const best = new Map<number, number>([[s, 0]]);
  const prev = new Map<number, number>();
  const open = new Set<number>([s]), done = new Set<number>();
  while (open.size) {
    let n = -1, nd = Infinity;
    for (const o of open) { const d = best.get(o)!; if (d < nd) { nd = d; n = o; } }
    open.delete(n);
    if (n === t) break;
    done.add(n);
    const here = at.get(n)!;
    for (const l of g.adj[n]) {
      if (done.has(l.to)) continue;
      const d = nd + Math.hypot(l.at.x - here.x, l.at.y - here.y, l.at.z - here.z);
      if (d < (best.get(l.to) ?? Infinity)) { best.set(l.to, d); prev.set(l.to, n); at.set(l.to, l.at); open.add(l.to); }
    }
  }
  if (!best.has(t)) return null;
  const pts: Vec3[] = [];
  for (let n = t; n !== s; n = prev.get(n)!) pts.unshift(at.get(n)!);
  pts.push(to);
  return thin(from, pts);
}

/** Drops each point that lies within COLLINEAR_M of the straight line from the point kept before it to the one after it. */
function thin(from: Vec3, pts: Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  let a = from;
  for (let i = 0; i < pts.length - 1; i++) {
    const p = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, l2 = dx * dx + dy * dy + dz * dz;
    const k = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy + (p.z - a.z) * dz) / l2)) : 0;
    if (Math.hypot(a.x + dx * k - p.x, a.y + dy * k - p.y, a.z + dz * k - p.z) <= COLLINEAR_M) continue;
    out.push(p);
    a = p;
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/** Half-metre steps along the line's own length (3D): a line straight up has run 0 and still has a length to be walked. */
function lineSamples(a: Vec3, b: Vec3): number {
  return Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) / 0.5));
}

/**
 * Whether the straight line from `a` to `b` stays on the surfaces: at every half metre along it a polygon lies under the line within
 * `tol` of its height there. A plain ramp passes; a line that cuts across a flight's turns, over its well, does not.
 */
export function lineOnSurfaces(polys: FloorPoly[], a: Vec3, b: Vec3, tol: number): boolean {
  const n = lineSamples(a, b);
  for (let i = 0; i <= n; i++) {
    const k = i / n, x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k, z = a.z + (b.z - a.z) * k;
    if (!polys.some((f) => insideXY(f.pts, x, y) && Math.abs(zOn(f, x, y) - z) <= tol)) return false;
  }
  return true;
}

/**
 * The most the straight line from `a` to `b` is off the floors that lie under it: at each half metre along it, the distance from the line's
 * height to the nearest surface under that point, the largest over the line (0 when no surface is under any of it). A line a storey or more
 * from the floors beneath it passes through a stairwell; a ramp and its landing, however bent, keeps close to them.
 */
export function lineStoreyGap(polys: FloorPoly[], a: Vec3, b: Vec3): number {
  const n = lineSamples(a, b);
  let worst = 0;
  for (let i = 0; i <= n; i++) {
    const k = i / n, x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k, z = a.z + (b.z - a.z) * k;
    let nearest = Infinity;
    for (const f of polys) if (insideXY(f.pts, x, y)) nearest = Math.min(nearest, Math.abs(zOn(f, x, y) - z));
    if (Number.isFinite(nearest)) worst = Math.max(worst, nearest);
  }
  return worst;
}
