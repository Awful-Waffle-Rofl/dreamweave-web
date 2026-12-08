/**
 * DreamWeave fork, auto-play: Patrol in a dungeon (design "Patrol": "In a dungeon: tour of the current dungeon"). The
 * tour is a circular route through the part of the dungeon the character can walk to from where Patrol was turned on:
 * the cells the cell graph's own route search reaches from the start cell with no fall at all (maxDrop 0: drops are never
 * taken) and through body-sized openings only, air cells and outside doorways left out - and, of those, only the cells a
 * body can also walk BACK from to the start with no fall (a cell in a one-way pocket would strand the walk). Every such
 * cell has one stand point (cellPath.cellStandPoint, on the cell's floor).
 *
 * Coverage model (owner ruling 2026-12-07: "monsters within 15 m will aggro, so the route need not hit every corner of
 * every room"): a kept point COVERS every tour cell whose stand point is within AGGRO_COVER_M of it (straight line, no
 * line of sight) and on its own storey (TOUR_STOREY_DZ_M). The kept points are a greedy set cover: the point covering
 * the most still-uncovered cells is kept next, so a point is kept only when it covers a cell no kept point covers, and
 * a cell that is within reach of a kept point is never walked to. The first point is the one covering the most cells of
 * those that also cover the start cell; a point near a portal (TOUR_PORTAL_CLEAR_M) is never kept, so the walk never
 * ends inside a portal, and when portal clearance leaves no point within AGGRO_COVER_M of the start cell, the nearest
 * eligible cell is the first point (the start cell's own area is then the one thing left uncovered). Any other cell a
 * portal-near point would have covered is covered by a neighbour.
 *
 * The kept points are put in a short circular walk: nearest neighbour from the point nearest the start, then 2-opt, on
 * walk distance over the cells' own doors (cellPath.walksNoFall, the route search's rule: no fall, no window or counter,
 * and bridges across air cells), not straight line, which cuts through walls. Every route leg is walked with no drop and
 * no leap (the controller sets RoutineEngine.routeNoDrops: AgentApi WalkOptions.noDrops).
 *
 * Positions are the cell graph's landblock frame (x east, y north, z up, metres); tourRoute turns them into agent global
 * metres (landblock frame + the landblock's origin, lb byte x 192) as map coordinates, with each point's height in the
 * route's `z` (map units: metres / 240, VirindiTank's), so the walk and the ground markers know which storey it is on.
 */
import type { Route } from '@ac/shared';
import { bridgeAcross, findRoute, cellStandPoint, walksNoFall, type CellGraph, type Vec3 } from '../../agent/cellPath.js';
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

/** A tour point with the cell it stands in (landblock frame). */
export interface TourCell { cell: number; p: Vec3 }

/** A tour of at least this many reached floor cells is padded to a 2-point walk when one point covers it whole (see dungeonTour). */
export const TOUR_PAD_MIN_CELLS = 20;

/** Whether a point at `a` covers one at `b`: within AGGRO_COVER_M in 3D, on the same storey. */
const covers = (a: Vec3, b: Vec3): boolean => dist3(a, b) <= AGGRO_COVER_M && Math.abs(a.z - b.z) <= TOUR_STOREY_DZ_M;

/** Walk distance used where the cell graph has no way between two cells (a bridge over an air cell): well over straight line. */
const noWayM = (a: Vec3, b: Vec3): number => 2 * dist3(a, b) + 50;

/**
 * Walk distances (metres) from tour cell index `src` to every tour cell over the cells' no-fall doors: each step goes from
 * a cell's stand point through the door to the next cell's stand point. Infinity for a cell no such way reaches.
 */
function walkFrom(src: number, cells: TourCell[], adj: Array<Array<[number, number]>>, targets?: ReadonlySet<number>): number[] {
  const dist = new Array<number>(cells.length).fill(Infinity);
  dist[src] = 0;
  let left = targets ? targets.size : -1;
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
    if (targets?.has(u) && --left === 0) break; // every target settled: their distances are final
    for (const [v, w] of adj[u]) if (d + w < dist[v]) { dist[v] = d + w; push([dist[v], v]); }
  }
  return dist;
}

/**
 * The no-fall walking graph over `cells` (indices into it): an edge per door a body walks through (cellPath.walksNoFall: the
 * route search's own rule, no fall, no window or counter, no outside doorway) and per bridge across an air cell
 * (cellPath.bridgeAcross); air cells are never nodes. The weight is the walk from one stand point through the door to the
 * next. Exported for the tests.
 */
export function walkGraph(g: CellGraph, cells: TourCell[]): Array<Array<[number, number]>> {
  const index = new Map<number, number>(cells.map((t, i) => [t.cell, i]));
  const adj: Array<Array<[number, number]>> = cells.map(() => []);
  const xy = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y);
  cells.forEach((t, i) => {
    for (const d of g.doors.get(t.cell) ?? []) {
      const j = index.get(d.b >>> 0);
      if (j === undefined || !walksNoFall(d, t.cell)) continue;
      const q = cells[j].p;
      adj[i].push([j, xy(t.p, d.at) + xy(d.at, q) + Math.abs(q.z - t.p.z)]);
    }
  });
  for (const air of g.airCells ?? []) {
    const ds = g.doors.get(air) ?? [];
    for (const dn of ds) for (const dm of ds) {
      if (dn === dm) continue;
      const i = index.get(dn.b >>> 0), j = index.get(dm.b >>> 0);
      if (i === undefined || j === undefined || i === j || !walksNoFall(dn, air) || !walksNoFall(dm, air) || !bridgeAcross(g, air, dn, dm)) continue;
      const p = cells[i].p, q = cells[j].p;
      adj[i].push([j, xy(p, dn.at) + xy(dn.at, dm.at) + xy(dm.at, q) + Math.abs(q.z - p.z)]);
    }
  }
  return adj;
}

/**
 * The tour's points from `start` in `startCell` (landblock frame), or why there is none: `incomplete` when the graph was
 * built while a cell file was still streaming (try again), `too-small` when fewer than 2 points can be kept. Only cells a
 * body can also walk BACK from to the start with no fall (no one-way pockets) are in the tour. The legs are not checked
 * here (building must stay cheap on the main thread): the walker's own route search plans each leg just before it is
 * walked, and RoutineEngine.visitPoint moves on from a point it cannot reach. A dungeon one point covers whole gets 2 points
 * (the walk to the farthest cell and back) when the reached area is a real one, TOUR_PAD_MIN_CELLS (20) floor cells or more
 * or at least half the landblock's floor cells; a tiny cut-off pocket (fewer than both) is `too-small`.
 */
export function dungeonTour(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[]): TourResult {
  const r = dungeonTourCells(g, startCell, start, avoid);
  return Array.isArray(r) ? r.map((t) => t.p) : r;
}

/** dungeonTour with the cell each point stands in (the cells the walker's route search is asked about). */
export function dungeonTourCells(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[]): TourCell[] | { refused: 'incomplete' | 'too-small' } {
  const it = tourSteps(g, startCell, start, avoid, { sliceMs: Infinity, now: () => 0 });
  for (;;) {
    const r = it.next();
    if (r.done) return r.value as TourCell[] | { refused: 'incomplete' | 'too-small' }; // never cancelled: no isStale
  }
}

/** What dungeonTour answers: the points in walk order, or why there are none. */
export type TourResult = Vec3[] | { refused: 'incomplete' | 'too-small' };

/** What a build answers inside: the stops, a refusal, or `cancelled` (the async build was told its answer is not wanted). */
type StepsResult = TourCell[] | { refused: 'incomplete' | 'too-small' | 'cancelled' };

/** How the tour build is cut into slices (dungeonTourAsync). */
export interface TourSliceOptions {
  /** Longest stretch of work between yields, in ms (default TOUR_SLICE_MS). */
  sliceMs?: number;
  /** The clock (default performance.now). */
  now?: () => number;
  /** Gives the frame back between slices (default: a macrotask, setTimeout 0). */
  yieldFrame?: () => Promise<void>;
  /** Asked after each yield: true drops the build there (its answer is `cancelled`; the caller no longer wants it). */
  isStale?: () => boolean;
}

/** The longest the tour build holds the main thread before giving the frame back (ms): half a 60 Hz frame. */
export const TOUR_SLICE_MS = 8;

/**
 * dungeonTour cut into slices of at most `sliceMs` of work, a frame given back between them, so building the tour of a big
 * dungeon never blocks one frame for long. The one stretch that cannot be cut is the route search that finds the reached
 * cells (cellPath.findRoute, the walker's own, 5 to 17 ms at most over every dungeon in the cell dat). The answer is the same as dungeonTour's.
 */
export async function dungeonTourAsync(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[], opts: TourSliceOptions = {}):
  Promise<Vec3[] | { refused: 'incomplete' | 'too-small' | 'cancelled' }> {
  const it = tourSteps(g, startCell, start, avoid, { sliceMs: opts.sliceMs ?? TOUR_SLICE_MS, now: opts.now ?? (() => performance.now()) });
  const yieldFrame = opts.yieldFrame ?? (() => new Promise<void>((r) => setTimeout(r, 0)));
  for (;;) {
    const r = it.next();
    if (r.done) return Array.isArray(r.value) ? r.value.map((t) => t.p) : r.value;
    await yieldFrame();
    if (opts.isStale?.()) return { refused: 'cancelled' };
  }
}

/** The build as a generator: it yields whenever `sliceMs` of work has gone by since the last yield (or the start). */
function* tourSteps(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[], clock: { sliceMs: number; now: () => number }): Generator<void, StepsResult, void> {
  if (g.complete === false) return { refused: 'incomplete' };
  startCell >>>= 0;
  let sliceAt = clock.now();
  const due = (): boolean => clock.now() - sliceAt >= clock.sliceMs;
  const reached = new Set<number>();
  findRoute(g, startCell, start, NO_CELL, start, [], { maxDrop: 0, bodyOnly: true, reached });
  reached.add(startCell);

  // The cells the body reaches, in cell-id order (deterministic), each with its stand point.
  const all: TourCell[] = [];
  for (const c of [...reached].sort((a, b) => a - b)) {
    if (g.airCells?.has(c)) continue;
    const p = cellStandPoint(g, c);
    if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) continue;
    all.push({ cell: c, p });
    if (due()) { yield; sliceAt = clock.now(); }
  }
  const floorCells = [...(g.floors?.keys() ?? [])].filter((c) => !g.airCells?.has(c)).length;

  /** The tour's cells in walk order, or a refusal. */
  function* build(): Generator<void, TourCell[] | 'too-small', void> {
    let cells = all;
    // Drop the cells with no no-fall way back to the start cell: a point in a one-way pocket strands the walk.
    const first = walkGraph(g, cells);
    if (due()) { yield; sliceAt = clock.now(); }
    const back = new Set<number>();
    let s = cells.findIndex((t) => t.cell === startCell);
    if (s >= 0) {
      const rev: number[][] = cells.map(() => []);
      first.forEach((l, i) => { for (const [j] of l) rev[j].push(i); });
      const stack = [s];
      back.add(s);
      while (stack.length) for (const i of rev[stack.pop()!]) if (!back.has(i)) { back.add(i); stack.push(i); }
      cells = cells.filter((_, i) => back.has(i));
      s = cells.findIndex((t) => t.cell === startCell); // the indices moved
    }
    const n = cells.length;
    // One point covering the whole reached area: padded to a walk of 2 for a real area (20 cells or more, or half the dungeon), refused for a tiny pocket.
    const padOk = n >= TOUR_PAD_MIN_CELLS || n * 2 >= floorCells;
    const adj = walkGraph(g, cells);
    if (due()) { yield; sliceAt = clock.now(); }
    const eligible = cells.map((t) => !avoid.some((a) => dist3(t.p, a) < TOUR_PORTAL_CLEAR_M));

    // coverOf[i]: the cells a point at cell i covers (the relation is symmetric); gain[i]: those still uncovered.
    // A grid of AGGRO_COVER_M squares finds the neighbours without comparing every pair (the lists come out in cell order).
    const grid = new Map<string, number[]>();
    const slot = (v: number): number => Math.floor(v / AGGRO_COVER_M);
    cells.forEach((t, i) => { const k = `${slot(t.p.x)},${slot(t.p.y)}`; const l = grid.get(k); if (l) l.push(i); else grid.set(k, [i]); });
    const coverOf: number[][] = [];
    for (let i = 0; i < n; i++) {
      const t = cells[i];
      const out: number[] = [];
      for (let gx = slot(t.p.x) - 1; gx <= slot(t.p.x) + 1; gx++) for (let gy = slot(t.p.y) - 1; gy <= slot(t.p.y) + 1; gy++) {
        for (const j of grid.get(`${gx},${gy}`) ?? []) if (j === i || covers(t.p, cells[j].p)) out.push(j);
      }
      coverOf.push(out.sort((a, b) => a - b));
      if (due()) { yield; sliceAt = clock.now(); }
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
    // Portal clearance can leave none: the nearest eligible cell is the first point then (the walk's entry).
    if (s >= 0) {
      let best = -1;
      for (const i of coverOf[s]) if (eligible[i] && better(i, best)) best = i;
      if (best < 0) for (let i = 0; i < n; i++) if (eligible[i] && (best < 0 || dist3(cells[i].p, cells[s].p) < dist3(cells[best].p, cells[s].p))) best = i;
      if (best >= 0) keep(best);
    }
    while (kept.length < TOUR_MAX_POINTS) {
      let best = -1;
      for (let i = 0; i < n; i++) if (eligible[i] && gain[i] > 0 && better(i, best)) best = i;
      if (best < 0) break;
      keep(best);
      if (due()) { yield; sliceAt = clock.now(); }
    }

    // Walk distances between kept points (symmetrised), over the walking graph.
    const keptSet = new Set(kept);
    const from = new Map<number, number[]>();
    for (const i of kept) {
      from.set(i, walkFrom(i, cells, adj, keptSet));
      if (due()) { yield; sliceAt = clock.now(); }
    }
    const dm = (a: number, b: number): number => {
      const x = Math.min(from.get(a)![b], from.get(b)![a]);
      return Number.isFinite(x) ? x : noWayM(cells[a].p, cells[b].p);
    };

    // A dungeon one point covers whole: add the cell farthest from it, so there is a walk (when most of the dungeon is reached).
    if (kept.length === 1 && padOk) {
      let far = -1;
      const d0 = walkFrom(kept[0], cells, adj);
      const reach = (i: number): number => (Number.isFinite(d0[i]) ? d0[i] : noWayM(cells[kept[0]].p, cells[i].p));
      for (let i = 0; i < n; i++) if (i !== kept[0] && eligible[i] && (far < 0 || reach(i) > reach(far))) far = i;
      if (far >= 0) {
        kept.push(far);
        const both = new Set(kept);
        for (const i of kept) from.set(i, walkFrom(i, cells, adj, both));
      }
    }
    if (kept.length < 2) return 'too-small';

    // Nearest neighbour from the kept point nearest the start (walking from the start cell), then 2-opt.
    const fromStart = s >= 0 ? walkFrom(s, cells, adj, new Set(kept)) : null;
    const startD = (i: number): number => { const w = fromStart?.[i]; return w !== undefined && Number.isFinite(w) ? w : noWayM(cells[i].p, start); };
    let firstK = 0;
    kept.forEach((i, k) => { if (startD(i) < startD(kept[firstK])) firstK = k; });
    const tour = [kept[firstK]];
    const left = new Set(kept.filter((_, k) => k !== firstK));
    while (left.size) {
      const last = tour[tour.length - 1];
      let best = -1;
      for (const i of left) if (best < 0 || dm(last, i) < dm(last, best) || (dm(last, i) === dm(last, best) && i < best)) best = i;
      tour.push(best);
      left.delete(best);
      if (due()) { yield; sliceAt = clock.now(); }
    }
    const m = tour.length;
    for (let pass = 0, improved = true; improved && pass < 50; pass++) {
      improved = false;
      for (let i = 1; i < m - 1; i++) {
        if (due()) { yield; sliceAt = clock.now(); }
        for (let j = i + 1; j < m; j++) {
          const a = tour[i - 1], b = tour[i], c = tour[j], d = tour[(j + 1) % m];
          if (dm(a, c) + dm(b, d) < dm(a, b) + dm(c, d) - 1e-9) {
            for (let lo = i, hi = j; lo < hi; lo++, hi--) [tour[lo], tour[hi]] = [tour[hi], tour[lo]];
            improved = true;
          }
        }
      }
    }
    return tour.map((i) => cells[i]);
  }

  const built = yield* build();
  return built === 'too-small' ? { refused: 'too-small' } : built;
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

/** dungeonPatrolPlan with the tour built in slices (dungeonTourAsync): the plan main.ts hands Patrol in a dungeon, so turning it on never blocks a frame for long. */
export async function dungeonPatrolPlanAsync(g: CellGraph, cell: number, start: Vec3, portals: Vec3[], opts: TourSliceOptions = {}):
  Promise<{ route: Route; hold: null; noDrops: true } | { refused: string }> {
  const t = await dungeonTourAsync(g, cell, start, portals, opts);
  if (!Array.isArray(t)) return { refused: t.refused === 'too-small' ? AUTO_COPY.patrolTourTooSmall : AUTO_COPY.patrolTourIncomplete }; // cancelled: nobody reads it
  return { route: tourRoute(t, cell), hold: null, noDrops: true };
}
