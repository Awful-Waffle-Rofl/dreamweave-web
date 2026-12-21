/**
 * GeoPlan M1, shadow mode: beside each outdoor walk plan, the geometry route (navGeom.ts) is computed and traced, never acted on.
 * Nothing here feeds the walker: `plan` returns void and writes one trace line, and the summary says afterwards whether the grid search
 * the walker really used agreed. The NavGeom of a centre landblock is cached and rebuilt when the set of graphs around it changes; a query
 * runs at most once per budget window (a multiple of the last query's time), and one over SLOW_MS switches the walk's shadow off.
 */
import type { CellGraph } from './cellPath.js';
import { DEFAULT_MAX_EXPANSIONS, buildNavGeom, geoRoute, type DoorState, type GeoRouteQuery, type GeoRouteResult, type NavGeom, type V3 } from './navGeom.js';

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
  /** geoRoute's own wall-clock cap is 150 ms (a 'cap' null is expected); (graphs, build and query together) a shadow plan that overshoots it this far switches the walk's shadow off. */
  static readonly SLOW_MS = 300;
  /** Two doorway centres this near are the same doorway. */
  static readonly SAME_DOOR_M = 4;

  /** The last few centres' geometry (insertion order is recency): a NavGeom copies the walls of nine landblocks, so the cache is small. */
  static readonly CACHE_MAX = 4;
  private readonly cache = new Map<number, { graphs: CellGraph[]; geom: NavGeom }>();
  /** The throttle is the shadow's, across every walk: one query per window however many walks begin. */
  private lastEnd = -Infinity;
  private lastMs = 0;

  /** @internal */
  get cacheSize(): number { return this.cache.size; }
  /** @internal Whether a query may run now: the window is a multiple of the last query's cost, MIN_GAP_MS at least. */
  due(t: number): boolean { return t - this.lastEnd >= Math.max(GeoShadow.MIN_GAP_MS, this.lastMs * GeoShadow.WINDOW_FACTOR); }
  /** @internal */
  spent(end: number, ms: number): void { this.lastEnd = end; this.lastMs = ms; }

  constructor(
    private readonly graphsAround: (cell: number) => CellGraph[],
    private readonly trace: (msg: string) => void,
    private readonly deps: GeoShadowDeps = { now: () => performance.now(), build: buildNavGeom, route: geoRoute },
  ) {}

  /** The NavGeom around `cell`'s landblock; rebuilt (and its build time traced) when the graphs around it are not the ones it was built from. */
  geomFor(cell: number): NavGeom | null {
    const t0 = this.deps.now();
    const graphs = this.graphsAround(cell);
    if (!graphs.length) return null;
    const centre = (cell & 0xffff0000) >>> 0;
    const had = this.cache.get(centre);
    if (had && had.graphs.length === graphs.length && had.graphs.every((g, i) => g === graphs[i])) {
      this.cache.delete(centre); this.cache.set(centre, had);
      return had.geom;
    }
    const geom = this.deps.build(graphs, { now: this.deps.now });
    this.cache.delete(centre);
    this.cache.set(centre, { graphs, geom });
    while (this.cache.size > GeoShadow.CACHE_MAX) this.cache.delete(this.cache.keys().next().value as number);
    this.trace(`geo shadow: built NavGeom for ${geom.landblocks.length} landblock(s), ${geom.walls.length} walls, ${geom.doorways.length} doorways in ${(this.deps.now() - t0).toFixed(0)} ms (graphs and build)`);
    return geom;
  }

  /** The shadow of one walk. */
  walk(): GeoShadowWalk { return new GeoShadowWalk(this); }

  /** GeoPlan M2: the driver of one walk (the same geometry cache, promoted from shadow to the walker's first tier). */
  drive(): GeoDriveWalk { return new GeoDriveWalk(this); }

  /** @internal */
  get clock(): () => number { return this.deps.now; }
  /** @internal */
  get router(): typeof geoRoute { return this.deps.route; }
  /** @internal */
  say(msg: string): void { this.trace(msg); }
}

export class GeoShadowWalk {
  private off = false;
  private queries = 0;
  /** The first route the shadow found: its first doorway's centre (global), null when it had no doorway; undefined before any query found one. */
  private geoFirst: { x: number; y: number } | null | undefined;
  private geoReachesGoal = false;
  private gridFirst: { x: number; y: number } | null | undefined;
  private ended = false;

  constructor(private readonly owner: GeoShadow) {}

  /** Switch this walk's shadow off (a failure in the walker's own code around it). */
  disable(): void { this.off = true; }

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
      const t0 = clock();
      if (!this.owner.due(t0)) return;
      const geom = this.owner.geomFor(cell);
      if (!geom) return;
      let why = 'unknown';
      const r = this.owner.router(geom, { start, goal, now: clock, onNull: (w) => { why = w; }, ...(doors ? { doors } : {}) });
      const end = clock();
      const spent = end - t0;
      this.owner.spent(end, spent);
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


/** The geo route the walker takes as its first tier (GeoPlan M2): the route, its length, and the geometry it was planned on. */
export interface GeoDriven { points: V3[]; doorways: number[]; lengthM: number; expansions: number; ms: number; clearanceUsed: number; geom: NavGeom }

/** A disk the route must keep out of: where a leg's straight probe stopped (a tree or prop the map data does not hold). */
export interface GeoAvoidDisk { x: number; y: number; r: number }

/**
 * One walk's use of the geometry route as the walker's FIRST tier (GeoPlan M2). Unlike GeoShadowWalk it is read back: `route` answers the points the walker
 * walks, or null for any reason (the walker then goes on with today's grid ladder). It holds the avoid disks of the walk (a refused leg's stop point, kept
 * for the rest of the walk) and writes one `geo route:` line per query. Never throws.
 */
export class GeoDriveWalk {
  /** The radius (m) of the disk kept out of the route round a refused leg's stop point. */
  static readonly AVOID_R_M = 0.8;
  /** A disk keeps this far (m) clear of the walk's goal and start: past it the disk would shut the route's own ends (the body stands there; the goal is the aim). */
  static readonly AVOID_KEEP_M = 0.5;
  /** A disk clipped to under this radius (m) is not laid: it would keep nothing out. */
  static readonly AVOID_MIN_R_M = 0.3;
  /** Re-queries one refused leg gets before the grid search takes that leg. */
  static readonly LEG_REQUERIES = 2;
  /** Re-queries one walk may make for refused legs, however far it got (a bound on a loop). */
  static readonly MAX_REQUERIES = 12;
  /** A body farther than this from every segment of the route has been moved by something else (a fight): the route is asked again from where it stands. */
  static readonly OFF_ROUTE_M = 6;
  /** At least this long between two re-queries the walker asks for itself (off the route, a door changed). */
  static readonly REQUERY_GAP_MS = 2000;
  /** How often the doors of the route are looked at. */
  static readonly DOOR_WATCH_MS = 500;
  /** A door object this near (m) to a doorway's centre is that doorway's door. */
  static readonly DOOR_MATCH_M = 3;
  /** Door objects within this many metres of the body are matched to the route's doorways. */
  static readonly DOOR_SCAN_M = 60;

  private readonly avoids: GeoAvoidDisk[] = [];
  private last: { geom: NavGeom; doorways: number[]; path: V3[] } | null = null;
  private off = false;
  private lastAt = -Infinity;
  private doorAt = -Infinity;
  private doorSigAt = '';

  constructor(private readonly owner: GeoShadow) {}

  get avoidDisks(): ReadonlyArray<GeoAvoidDisk> { return this.avoids; }
  /** True once a query ran over GeoShadow.SLOW_MS: the walk asks no more (the grid ladder takes over). */
  get backedOff(): boolean { return this.off; }
  /** The route last answered, start included (global): what OFF_ROUTE_M is measured against. */
  get path(): ReadonlyArray<V3> { return this.last?.path ?? []; }

  /**
   * Keep a disk of radius `r` at (x, y) out of every route this walk asks for from now on, except over `keep` (the walk's goal and start): the disk is clipped to stop
   * AVOID_KEEP_M short of the nearest of them, and not laid at all when that leaves under AVOID_MIN_R_M (a route cannot be asked round a disk over its own end: the
   * answer is always unreachable). Returns the disk laid, or null when none was.
   */
  avoid(x: number, y: number, keep: ReadonlyArray<{ x: number; y: number } | null | undefined> = [], r: number = GeoDriveWalk.AVOID_R_M): GeoAvoidDisk | null {
    let rr = r;
    for (const k of keep) if (k) rr = Math.min(rr, Math.hypot(k.x - x, k.y - y) - GeoDriveWalk.AVOID_KEEP_M);
    if (!(rr >= GeoDriveWalk.AVOID_MIN_R_M)) return null;
    const d = { x, y, r: rr };
    this.avoids.push(d);
    return d;
  }

  /** True once the walker may ask again for itself (REQUERY_GAP_MS since the last query). */
  gapPassed(): boolean { return this.owner.clock() - this.lastAt >= GeoDriveWalk.REQUERY_GAP_MS; }

  /** The shortest distance (m, plan view) from (x, y) to the last route's segments; Infinity with no route. */
  offRoute(x: number, y: number): number {
    const p = this.last?.path;
    if (!p || p.length < 2) return Infinity;
    let best = Infinity;
    for (let i = 1; i < p.length; i++) {
      const a = p[i - 1], b = p[i];
      const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)));
    }
    return best;
  }

  /**
   * Whether a door of the last route has opened or shut since it was planned (or since the last true): the state `doors` gives each of its doorways, compared
   * with the one the route was planned on. Rate-limited (DOOR_WATCH_MS): between looks it answers false, and false when the route holds no doorway.
   */
  doorChanged(doors: (geom: NavGeom) => ReadonlyMap<number, DoorState> | undefined): boolean {
    try {
      const l = this.last;
      if (!l || !l.doorways.length) return false;
      const t = this.owner.clock();
      if (t - this.doorAt < GeoDriveWalk.DOOR_WATCH_MS) return false;
      this.doorAt = t;
      const m = doors(l.geom);
      const sig = GeoDriveWalk.sig(l.doorways, m);
      const changed = sig !== this.doorSigAt;
      this.doorSigAt = sig;
      return changed;
    } catch { return false; }
  }

  private static sig(ids: ReadonlyArray<number>, m: ReadonlyMap<number, DoorState> | undefined): string { return ids.map((id) => `${id}:${m?.get(id) ?? 'open'}`).join(','); }

  /** The route from `start` to `goal` (global), or null (with the walker to go on by its own ladder). `why` is said in the trace line. */
  route(cell: number, start: V3, goal: V3, doors: (geom: NavGeom) => ReadonlyMap<number, DoorState> | undefined, why: string): GeoDriven | null {
    if (this.off) return null;
    const clock = this.owner.clock;
    const t0 = clock();
    try {
      const geom = this.owner.geomFor(cell);
      if (!geom) { this.owner.say(`geo route: none (no map data held for this area) [${why}]`); return null; }
      let reason = 'unknown';
      const dm = doors(geom);
      const q: GeoRouteQuery & { avoid?: ReadonlyArray<GeoAvoidDisk> } = { start, goal, now: clock, onNull: (w) => { reason = w; }, ...(dm ? { doors: dm } : {}), ...(this.avoids.length ? { avoid: this.avoids.map((d) => ({ ...d })) } : {}) };
      const r: GeoRouteResult | null = this.owner.router(geom, q);
      const end = clock();
      this.lastAt = end;
      if (end - t0 > GeoShadow.SLOW_MS) {
        this.off = true;
        this.owner.say(`geo route: query took ${(end - t0).toFixed(0)} ms (over ${GeoShadow.SLOW_MS}); no more geo queries for the rest of this walk`);
      }
      if (!r) {
        this.last = null;
        this.owner.say(`geo route: none (${reason}) after ${(end - t0).toFixed(0)} ms${reason === 'budget' ? ` (up to ${DEFAULT_MAX_EXPANSIONS} exp)` : ''} [${why}]; the grid ladder takes it`);
        return null;
      }
      let len = 0, p: V3 = start;
      for (const pt of r.points) { len += Math.hypot(pt.x - p.x, pt.y - p.y); p = pt; }
      this.last = { geom, doorways: r.doorways, path: [start, ...r.points] };
      this.doorSigAt = GeoDriveWalk.sig(r.doorways, dm);
      this.doorAt = end;
      this.owner.say(`geo route: ${r.points.length} pts, ${len.toFixed(0)} m, ${r.doorways.length} doorways, ${r.expansions} exp, ${r.ms.toFixed(0)} ms (clearance ${r.clearanceUsed})${this.avoids.length ? `, ${this.avoids.length} avoid disk(s)` : ''} [${why}]`);
      return { points: r.points, doorways: r.doorways, lengthM: len, expansions: r.expansions, ms: r.ms, clearanceUsed: r.clearanceUsed, geom };
    } catch (e) {
      this.last = null;
      this.owner.say(`geo route: failed (${e instanceof Error ? e.message : String(e)}); the grid ladder takes it`);
      return null;
    }
  }
}
