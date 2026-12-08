/**
 * DreamWeave fork, auto-play: Patrol in a dungeon (design "Patrol": "In a dungeon: tour of the current dungeon"). The
 * tour is a circular route through the part of the dungeon the character can walk to from where Patrol was turned on:
 * the cells the cell graph's own route search reaches from the start cell with no fall at all (maxDrop 0: drops are never
 * taken, so every point can be walked back from) and through body-sized openings only, air cells and outside doorways
 * left out. Every such cell has one stand point (cellPath.cellStandPoint, on the cell's floor).
 *
 * Coverage model (owner ruling 2026-12-07: "monsters within 15 m will aggro, so the route need not hit every corner of
 * every room"): a kept point COVERS every tour cell whose stand point is within AGGRO_COVER_M of it (straight line, no
 * line of sight) and on its own storey (TOUR_STOREY_DZ_M). The kept points are a greedy set cover: the point covering
 * the most still-uncovered cells is kept next, so a point is kept only when it covers a cell no kept point covers, and
 * a cell that is within reach of a kept point is never walked to. The first point is the one covering the most cells of
 * those that also cover the start cell, so the start cell's area is always covered. A point near a portal
 * (TOUR_PORTAL_CLEAR_M) is never kept, so the walk never ends inside a portal; its cell is covered by a neighbour. The
 * kept points are then put in a short circular walk: nearest neighbour from the point nearest the start, then 2-opt,
 * on walk distance over the cells' own doors (not straight line, which cuts through walls). Every route leg is walked
 * with no drop and no leap (the controller sets RoutineEngine.routeNoDrops: AgentApi WalkOptions.noDrops).
 *
 * Positions are the cell graph's landblock frame (x east, y north, z up, metres); tourRoute turns them into agent global
 * metres (landblock frame + the landblock's origin, lb byte x 192) as map coordinates, with each point's height in the
 * route's `z` (map units: metres / 240, VirindiTank's), so the walk and the ground markers know which storey it is on.
 */
import type { Route } from '@ac/shared';
import { findRoute, cellStandPoint, type CellDoor, type CellGraph, type Vec3 } from '../../agent/cellPath.js';
import { mapCoordsText } from '../../agent/RoutineEngine.js';
import { AUTO_COPY } from './copy.js';
import { PATROL_ROUTE_NAME } from './patrolRing.js';

/**
 * A kept point covers the tour cells whose stand point is within this of it (metres, straight line, no line of sight):
 * the distance within which a monster is taken to aggro on the character (owner ruling 2026-12-07).
 */
export const AGGRO_COVER_M = 15;
/**
 * A point more than this above or below another is on another storey and covers nothing of it, however near in 3D
 * (metres): a room right over another, 6 m up, is a place of its own to walk to.
 */
export const TOUR_STOREY_DZ_M = 3;
/** The most points a tour has. */
export const TOUR_MAX_POINTS = 200;
/** No tour point within this of a portal (metres): a walk that ends in one teleports the character. */
export const TOUR_PORTAL_CLEAR_M = 4;

/** A goal cell no graph has (cell ids carry the landblock in their high half): the route search never reaches it, so it fills `reached`. */
const NO_CELL = 0;

const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * Whether door `d` of cell `c` is a way on with no fall (cellPath's own rule for maxDrop 0): a wall doorway, a stair up or
 * down through a floor opening, or a floor opening onto a floor at its own height. Only the walk distances that order the
 * points use it; which cells are in the tour is the route search's answer.
 */
function walkableDoor(d: CellDoor, c: number): boolean {
  if (d.b === 0xffff) return false;
  if (d.below === undefined || d.climb) return true;
  if (d.below === c) return false;
  return d.landing !== null && d.landing !== undefined && d.at.z - d.landing <= 0;
}

/** A cell with its stand point (landblock frame). */
interface TourCell { cell: number; p: Vec3 }

/** Whether a point at `a` covers one at `b`: within AGGRO_COVER_M in 3D, on the same storey. */
const covers = (a: Vec3, b: Vec3): boolean => dist3(a, b) <= AGGRO_COVER_M && Math.abs(a.z - b.z) <= TOUR_STOREY_DZ_M;

/** Walk distance used where the cell graph has no way between two cells (a bridge over an air cell): well over straight line. */
const noWayM = (a: Vec3, b: Vec3): number => 2 * dist3(a, b) + 50;

/**
 * Walk distances (metres) from tour cell index `src` to every tour cell over the cells' no-fall doors: each step goes from
 * a cell's stand point through the door to the next cell's stand point. Infinity for a cell no such way reaches.
 */
function walkFrom(src: number, cells: TourCell[], adj: Array<Array<[number, number]>>): number[] {
  const dist = new Array<number>(cells.length).fill(Infinity);
  dist[src] = 0;
  const heap: Array<[number, number]> = [[0, src]];
  const push = (e: [number, number]): void => {
    heap.push(e);
    for (let i = heap.length - 1; i > 0;) { const par = (i - 1) >> 1; if (heap[par][0] <= heap[i][0]) break; [heap[par], heap[i]] = [heap[i], heap[par]]; i = par; }
  };
  const pop = (): [number, number] => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, u] = pop();
    if (d > dist[u]) continue;
    for (const [v, w] of adj[u]) if (d + w < dist[v]) { dist[v] = d + w; push([dist[v], v]); }
  }
  return dist;
}

/**
 * The tour's points from `start` in `startCell` (landblock frame), or why there is none: `incomplete` when the graph was
 * built while a cell file was still streaming (try again), `too-small` when fewer than 2 points can be kept. A dungeon
 * one point covers whole still gets 2 points (the walk to the farthest cell and back), so the character has a route.
 */
export function dungeonTour(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[]): Vec3[] | { refused: 'incomplete' | 'too-small' } {
  if (g.complete === false) return { refused: 'incomplete' };
  startCell >>>= 0;
  const reached = new Set<number>();
  findRoute(g, startCell, start, NO_CELL, start, [], { maxDrop: 0, bodyOnly: true, reached });
  reached.add(startCell);

  // The tour cells, in cell-id order (deterministic), each with its stand point.
  const cells: TourCell[] = [];
  for (const c of [...reached].sort((a, b) => a - b)) {
    if (g.airCells?.has(c)) continue;
    const p = cellStandPoint(g, c);
    if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) continue;
    cells.push({ cell: c, p });
  }
  const n = cells.length;
  const index = new Map<number, number>(cells.map((t, i) => [t.cell, i]));
  const eligible = cells.map((t) => !avoid.some((a) => dist3(t.p, a) < TOUR_PORTAL_CLEAR_M));

  // coveredBy[i]: the cells a point at cell i covers (the relation is symmetric); gain[i]: those still uncovered.
  const coverOf: number[][] = cells.map(() => []);
  for (let i = 0; i < n; i++) {
    coverOf[i].push(i);
    for (let j = i + 1; j < n; j++) if (covers(cells[i].p, cells[j].p)) { coverOf[i].push(j); coverOf[j].push(i); }
  }
  const covered = new Array<boolean>(n).fill(false);
  const gain = coverOf.map((l) => l.length);
  const kept: number[] = [];
  const keep = (i: number): void => {
    kept.push(i);
    for (const c of coverOf[i]) {
      if (covered[c]) continue;
      covered[c] = true;
      for (const k of coverOf[c]) gain[k]--;
    }
  };
  const nearStart = (i: number): number => dist3(cells[i].p, start);
  const better = (i: number, best: number): boolean => best < 0 || gain[i] > gain[best] || (gain[i] === gain[best] && nearStart(i) < nearStart(best));
  // The first point covers the start cell (so the cap can never drop its area), with the most gain among those that do.
  const s0 = index.get(startCell);
  if (s0 !== undefined) {
    let best = -1;
    for (const i of coverOf[s0]) if (eligible[i] && better(i, best)) best = i;
    if (best >= 0) keep(best);
  }
  while (kept.length < TOUR_MAX_POINTS) {
    let best = -1;
    for (let i = 0; i < n; i++) if (eligible[i] && gain[i] > 0 && better(i, best)) best = i;
    if (best < 0) break;
    keep(best);
  }

  // Walk distances between kept points (symmetrised), over the cells' no-fall doors.
  const adj: Array<Array<[number, number]>> = cells.map(() => []);
  cells.forEach((t, i) => {
    for (const d of g.doors.get(t.cell) ?? []) {
      const j = index.get(d.b >>> 0);
      if (j === undefined || !walkableDoor(d, t.cell)) continue;
      const q = cells[j].p;
      adj[i].push([j, Math.hypot(d.at.x - t.p.x, d.at.y - t.p.y) + Math.hypot(q.x - d.at.x, q.y - d.at.y) + Math.abs(q.z - t.p.z)]);
    }
  });
  const from = new Map<number, number[]>(kept.map((i) => [i, walkFrom(i, cells, adj)]));
  const dm = (a: number, b: number): number => {
    const x = Math.min(from.get(a)![b], from.get(b)![a]);
    return Number.isFinite(x) ? x : noWayM(cells[a].p, cells[b].p);
  };

  // A dungeon one point covers whole: add the cell farthest from it, so there is a walk.
  if (kept.length === 1) {
    let far = -1;
    const d0 = from.get(kept[0])!;
    const reach = (i: number): number => (Number.isFinite(d0[i]) ? d0[i] : noWayM(cells[kept[0]].p, cells[i].p));
    for (let i = 0; i < n; i++) if (i !== kept[0] && eligible[i] && (far < 0 || reach(i) > reach(far))) far = i;
    if (far >= 0) { from.set(far, walkFrom(far, cells, adj)); kept.push(far); }
  }
  if (kept.length < 2) return { refused: 'too-small' };

  // Nearest neighbour from the kept point nearest the start (walking from the start cell when the graph has a way), then 2-opt.
  const fromStart = s0 !== undefined ? walkFrom(s0, cells, adj) : null;
  const startD = (i: number): number => { const w = fromStart?.[i]; return w !== undefined && Number.isFinite(w) ? w : noWayM(cells[i].p, start); };
  let firstK = 0;
  kept.forEach((i, k) => { if (startD(i) < startD(kept[firstK])) firstK = k; });
  const tour = [kept[firstK]];
  const left = new Set(kept.filter((_, k) => k !== firstK));
  while (left.size) {
    let best = -1;
    for (const i of left) if (best < 0 || dm(tour[tour.length - 1], i) < dm(tour[tour.length - 1], best) || (dm(tour[tour.length - 1], i) === dm(tour[tour.length - 1], best) && i < best)) best = i;
    tour.push(best);
    left.delete(best);
  }
  const m = tour.length;
  for (let pass = 0, improved = true; improved && pass < 50; pass++) {
    improved = false;
    for (let i = 1; i < m - 1; i++) {
      for (let j = i + 1; j < m; j++) {
        const a = tour[i - 1], b = tour[i], c = tour[j], d = tour[(j + 1) % m];
        if (dm(a, c) + dm(b, d) < dm(a, b) + dm(c, d) - 1e-9) {
          for (let lo = i, hi = j; lo < hi; lo++, hi--) [tour[lo], tour[hi]] = [tour[hi], tour[lo]];
          improved = true;
        }
      }
    }
  }
  return tour.map((i) => cells[i].p);
}

/** The tour as a circular route: map coordinates (landblock frame + `landblock`'s origin) and each point's height in `z` (metres / 240). */
export function tourRoute(points: Vec3[], landblock: number): Route {
  const lbX = ((landblock >>> 24) & 0xff) * 192, lbY = ((landblock >>> 16) & 0xff) * 192;
  return {
    name: PATROL_ROUTE_NAME,
    mode: 'circular',
    points: points.map((p) => mapCoordsText({ x: p.x + lbX, y: p.y + lbY })),
    z: points.map((p) => p.z / 240),
  };
}

/** ObjectDescriptionFlag.Portal (agent/AgentApi.ts classify). */
const ODF_PORTAL = 0x40000;

/** What portalSpots reads of a world object (agent/AgentApi.ts AgentHostObject: cell-local x, y, z). */
export interface PortalCandidate { cell: number | null; x: number; y: number; z: number; objectDescFlags: number; wielderId?: number; containerId?: number }

/** Where the portals in `landblock`'s cells stand, landblock frame: the tour's avoid points. */
export function portalSpots(objects: Iterable<PortalCandidate>, landblock: number): Vec3[] {
  const lb = landblock >>> 16;
  const out: Vec3[] = [];
  for (const o of objects) {
    if (!o.cell || (o.cell >>> 16) !== lb || o.wielderId || o.containerId || !((o.objectDescFlags >>> 0) & ODF_PORTAL)) continue;
    out.push({ x: o.x, y: o.y, z: o.z });
  }
  return out;
}

/**
 * Patrol's plan in a dungeon (main.ts): the tour from where the character stands, no hold anchor (the tour is the area),
 * or the refusal line for the player.
 */
export function dungeonPatrolPlan(g: CellGraph, cell: number, start: Vec3, portals: Vec3[]):
  { route: Route; hold: null; noDrops: true } | { refused: string } {
  const t = dungeonTour(g, cell, start, portals);
  if (!Array.isArray(t)) return { refused: t.refused === 'incomplete' ? AUTO_COPY.patrolTourIncomplete : AUTO_COPY.patrolTourTooSmall };
  return { route: tourRoute(t, cell), hold: null, noDrops: true };
}
