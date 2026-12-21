/**
 * GeoPlan M1, shadow mode: beside each outdoor walk plan, the geometry route (navGeom.ts) is computed and traced, never acted on.
 * Nothing here feeds the walker: `plan` returns void and writes one trace line, and the summary says afterwards whether the grid search
 * the walker really used agreed. The NavGeom of a centre landblock is cached and rebuilt when the set of graphs around it changes; a query
 * runs at most once per budget window (a multiple of the last query's time), and one over SLOW_MS switches the walk's shadow off.
 */
import type { CellGraph } from './cellPath.js';
import { DEFAULT_MAX_EXPANSIONS, buildNavGeom, geoRoute, type NavGeom, type V3 } from './navGeom.js';

export interface GeoShadowDeps {
  /** Milliseconds, any origin (the host clock in the game; a simulated one in tests). */
  now: () => number;
  build: typeof buildNavGeom;
  route: typeof geoRoute;
}

/** What the grid planner chose beside the geometry route, read after the walker planned. */
export interface GridChoice {
  /** found / none / stretch / searching / straight, with its size, as the trace says it. */
  text: string;
  /** The first doorway the walker's own route holds (global), when it holds one. */
  firstDoor: { x: number; y: number } | null;
}

export class GeoShadow {
  /** A query is at most this share of the walk's time: the next one waits WINDOW_FACTOR times the last one's cost. */
  static readonly WINDOW_FACTOR = 10;
  /** And never sooner than this after the last one. */
  static readonly MIN_GAP_MS = 1000;
  /** geoRoute's own wall-clock cap is 150 ms (a 'cap' null is expected); a query that overshoots it this far switches the walk's shadow off. */
  static readonly SLOW_MS = 300;
  /** Two doorway centres this near are the same doorway. */
  static readonly SAME_DOOR_M = 4;

  private readonly cache = new Map<number, { graphs: CellGraph[]; geom: NavGeom }>();

  constructor(
    private readonly graphsAround: (cell: number) => CellGraph[],
    private readonly trace: (msg: string) => void,
    private readonly deps: GeoShadowDeps = { now: () => performance.now(), build: buildNavGeom, route: geoRoute },
  ) {}

  /** The NavGeom around `cell`'s landblock; rebuilt (and its build time traced) when the graphs around it are not the ones it was built from. */
  geomFor(cell: number): NavGeom | null {
    const graphs = this.graphsAround(cell);
    if (!graphs.length) return null;
    const centre = (cell & 0xffff0000) >>> 0;
    const had = this.cache.get(centre);
    if (had && had.graphs.length === graphs.length && had.graphs.every((g, i) => g === graphs[i])) return had.geom;
    const t0 = this.deps.now();
    const geom = this.deps.build(graphs, { now: this.deps.now });
    const ms = this.deps.now() - t0;
    this.cache.set(centre, { graphs, geom });
    this.trace(`geo shadow: built NavGeom for ${geom.landblocks.length} landblock(s), ${geom.walls.length} walls, ${geom.doorways.length} doorways in ${ms.toFixed(0)} ms`);
    return geom;
  }

  /** The shadow of one walk. */
  walk(): GeoShadowWalk { return new GeoShadowWalk(this); }

  /** @internal */
  get clock(): () => number { return this.deps.now; }
  /** @internal */
  get router(): typeof geoRoute { return this.deps.route; }
  /** @internal */
  say(msg: string): void { this.trace(msg); }
}

export class GeoShadowWalk {
  private lastEnd = -Infinity;
  private lastMs = 0;
  private off = false;
  private queries = 0;
  /** The first route the shadow found: its first doorway's centre (global), null when it had no doorway; undefined before any query found one. */
  private geoFirst: { x: number; y: number } | null | undefined;
  private geoReachesGoal = false;
  private gridFirst: { x: number; y: number } | null | undefined;
  private ended = false;

  constructor(private readonly owner: GeoShadow) {}

  /** True once a query ran too long: the rest of the walk is not shadowed. */
  get backedOff(): boolean { return this.off; }
  get queryCount(): number { return this.queries; }

  /**
   * Shadow one outdoor plan. `grid` reads what the walker chose (called only when a line is written). Never throws and returns nothing:
   * the walker must not be able to see it.
   */
  plan(cell: number, start: V3, goal: V3, grid: () => GridChoice, doors?: ReadonlyMap<number, 'open' | 'closed' | 'locked'>): void {
    try {
      if (this.off) return;
      const clock = this.owner.clock;
      const t = clock();
      if (t - this.lastEnd < Math.max(GeoShadow.MIN_GAP_MS, this.lastMs * GeoShadow.WINDOW_FACTOR)) return;
      const geom = this.owner.geomFor(cell);
      if (!geom) return;
      const t0 = clock();
      let why = 'unknown';
      const r = this.owner.router(geom, { start, goal, now: clock, onNull: (w) => { why = w; }, ...(doors ? { doors } : {}) });
      const spent = clock() - t0;
      this.lastEnd = clock();
      this.lastMs = spent;
      this.queries++;
      const g = grid();
      if (this.gridFirst === undefined && g.firstDoor) this.gridFirst = g.firstDoor;
      if (r) {
        let len = 0, p = start;
        for (const q of r.points) { len += Math.hypot(q.x - p.x, q.y - p.y); p = q; }
        const door = r.doorways.length ? geom.doorways.find((d) => d.id === r.doorways[0]) : undefined;
        const first = door ? { x: geom.originX + door.cx, y: geom.originY + door.cy } : null;
        if (this.geoFirst === undefined) { this.geoFirst = first; this.geoReachesGoal = true; }
        this.owner.say(`geo shadow: route ${r.points.length} pts, ${len.toFixed(0)} m, ${r.doorways.length} doorways, ${r.expansions} exp, ${r.ms.toFixed(0)} ms (clearance ${r.clearanceUsed}) | grid: ${g.text}`);
      } else {
        if (this.geoFirst === undefined) this.geoFirst = null;
        this.owner.say(`geo shadow: none (${why}) after ${spent.toFixed(0)} ms${why === 'budget' ? ` (up to ${DEFAULT_MAX_EXPANSIONS} exp)` : ''} | grid: ${g.text}`);
      }
      if (spent > GeoShadow.SLOW_MS) {
        this.off = true;
        this.owner.say(`geo shadow: query took ${spent.toFixed(0)} ms (over ${GeoShadow.SLOW_MS}): shadow off for the rest of this walk`);
      }
    } catch (e) {
      this.off = true;
      this.owner.say(`geo shadow: failed (${e instanceof Error ? e.message : String(e)}): shadow off for the rest of this walk`);
    }
  }

  /** The walk's end: one line, whether the grid search agreed with the first shadow route. Silent when no query ran. */
  finish(reachedGoal: boolean, gridDoors: ReadonlyArray<{ x: number; y: number }>): void {
    try {
      if (!this.queries || this.ended) return;
      this.ended = true;
      const first = this.gridFirst ?? gridDoors[0] ?? null;
      let door: string;
      if (this.geoFirst === undefined) door = 'no first doorway to compare';
      else if (this.geoFirst === null && first === null) door = 'both without a doorway';
      else if (this.geoFirst === null || first === null) door = `first doorway differs (geo ${this.geoFirst ? 'has one' : 'none'}, grid ${first ? 'has one' : 'none'})`;
      else door = Math.hypot(this.geoFirst.x - first.x, this.geoFirst.y - first.y) <= GeoShadow.SAME_DOOR_M ? 'same first doorway' : 'different first doorway';
      this.owner.say(`geo shadow: walk ended ${reachedGoal ? 'at the goal' : 'short of the goal'}; geo ${this.geoReachesGoal ? 'found a route' : 'found none'}, ${door}; ${this.queries} queries${this.off ? ', backed off' : ''}`);
    } catch { /* the shadow never touches the walk */ }
  }
}
