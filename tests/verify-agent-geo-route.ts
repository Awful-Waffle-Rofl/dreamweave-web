/**
 * GeoPlan M2, the walker switch (AgentApi.GEO_ROUTE): the geometry route (navGeom.ts) is the first tier of an outdoor walk. A fake host with walls,
 * simulated clocks, nothing waits. Four things are pinned here:
 *   - a long wall with one gate: the geo route walks round by the gate where the grid ladder floods (search point count is the measure);
 *   - a leg the probe refuses (a tree the map data lacks) is asked again with an avoid disk at the probe's stop point, kept for the walk; after two such
 *     asks the grid search takes that leg;
 *   - a null (any reason) leaves the walk to today's ladder;
 *   - a body moved off the route (a fight) and a door of the route changing ask the route again from where the body stands.
 * The `GEO_ROUTE` off position is held by running the walk family with GEO_ROUTE=0 (tests/_harness/geo-route-env.ts), not here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type WalkResult } from '../packages/renderer/src/agent/AgentApi.ts';
import type { CellGraph, WallSeg } from '../packages/renderer/src/agent/cellPath.ts';
import { GeoDriveWalk, GeoShadow } from '../packages/renderer/src/agent/geoShadow.ts';
import { buildNavGeom, geoRoute, type GeoRouteQuery, type GeoRouteResult, type NavGeom } from '../packages/renderer/src/agent/navGeom.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const OX = ((HOLTBURG >>> 24) & 0xff) * 192, OY = ((HOLTBURG >>> 16) & 0xff) * 192;
const STATUE = 0x8000a001;
const LB = (HOLTBURG & 0xffff0000) >>> 0;
const wall = (x0: number, y0: number, x1: number, y1: number): WallSeg => ({ x0, y0, x1, y1, zMin: 0, zMax: 200 });

type Stub = (geom: NavGeom, q: GeoRouteQuery & { avoid?: ReadonlyArray<{ x: number; y: number; r: number }> }) => GeoRouteResult | null;
interface World {
  /** The physics wall (landblock-local). */
  wall: (x: number, y: number) => boolean;
  /** What the map data holds (landblock-local walls). */
  walls: WallSeg[];
  /** Neighbouring landblocks' walls (dx east of the walk's own landblock, local coordinates), for a wall that runs on past the walk's own. */
  neighbours?: Array<{ dx: number; walls: WallSeg[] }>;
  start: { x: number; y: number };
  goal: { x: number; y: number };
  /** A router standing in for geoRoute (null: the real one). */
  stub?: Stub;
  /** Called once a tick, with the host and the tick number. */
  onTick?: (host: FakeHost, tick: number) => void;
  maxTicks?: number;
  /** Each query of the stub router takes this many simulated ms (the driver's clock is the host's plus this skew). */
  slowMs?: number;
  /** A doorway route (landblock-local point, plane normal): the goal is behind it, as a building's. */
  doorway?: { x: number; y: number; ny: number };
}
interface Outcome { r: WalkResult | null; lines: string[]; geo: string[]; searchPoints: number; x: number; y: number; ticks: number; queries: GeoRouteQuery[] }

/** `search: points` summed over every `walk search ... after N points` line the walk wrote. */
const searchPoints = (lines: string[]): number => lines.reduce((n, l) => n + Number(/walk search \w+ after (\d+) points/.exec(l)?.[1] ?? 0), 0);

async function walk(w: World, o: { geoRoute?: boolean } = {}): Promise<Outcome> {
  const host = new FakeHost();
  const api = new AgentApi(host);
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  const before = AgentApi.GEO_ROUTE;
  AgentApi.GEO_ROUTE = o.geoRoute ?? true;
  const queries: GeoRouteQuery[] = [];
  try {
    const graphs: CellGraph[] = [{ landblock: LB, doors: new Map(), complete: true, walls: w.walls },
      ...(w.neighbours ?? []).map((n) => ({ landblock: (LB + n.dx * 0x01000000) >>> 0, doors: new Map(), complete: true, walls: n.walls }))];
    host.navGraphs = () => graphs;
    let skew = 0;
    if (w.stub) {
      const stub = w.stub;
      const route = ((geom: NavGeom, q: GeoRouteQuery) => { queries.push(q); skew += w.slowMs ?? 0; return stub(geom, q); }) as unknown as typeof geoRoute;
      (api as unknown as { geoShadowOf: GeoShadow }).geoShadowOf = new GeoShadow((c) => host.navGraphs?.(c) ?? [], (m) => console.log(`[AC:Agent] ${m}`), { now: () => host.t + skew, build: buildNavGeom, route });
    }
    host.floors = () => [94];
    host.me.x = w.start.x; host.me.y = w.start.y; host.me.z = 94;
    host.wall = w.wall;
    host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: HOLTBURG, x: w.goal.x, y: w.goal.y });
    if (w.doorway) {
      const dw = w.doorway;
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
        [{ x: dw.x, y: dw.y, z: 94, plane: { x: OX + dw.x, y: OY + dw.y, nx: 0, ny: dw.ny, half: 1.5 } }, to]) as typeof host.route;
    }
    let done: WalkResult | null = null;
    const p = api.walkTo('Bronze Statue of a Drudge', { within: 1.5, timeoutMs: 900_000 }).then((r) => { done = r; return r; });
    let ticks = 0;
    for (; ticks < (w.maxTicks ?? 9000) && !done; ticks++) { w.onTick?.(host, ticks); run(api, host, 100); await Promise.resolve(); }
    const r = await Promise.race([p, Promise.resolve(null)]);
    if (process.env.GEO_DEBUG) process.stderr.write(`--- walk (geoRoute ${AgentApi.GEO_ROUTE}) ticks ${ticks} ok ${r?.ok}\n${lines.filter((l) => !/^\[AC:Agent\] walk: (hit|keeping)/.test(l)).slice(0, 60).join('\n')}\n`);
    return { r, lines, geo: lines.filter((l) => l.includes('geo route:')), searchPoints: searchPoints(lines), x: host.me.x, y: host.me.y, ticks, queries };
  } finally {
    AgentApi.GEO_ROUTE = before;
    vi.restoreAllMocks();
  }
}

/**
 * A 576 m wall at y 96.5 across three landblocks (x -192 to 384, in the walk's own landblock's coordinates) with a 4 m gate 182 m east of the walk (x 202..206),
 * start and goal on either side of it at x 20: the grid's boxes (12 m, 35 m, 80 m) never reach the gate. The way round by the gate is some 440 m.
 */
const GATE: World = {
  wall: (x, y) => Math.abs(y - 96.5) < 0.4 && x > -192 && x < 384 && !(x > 202 && x < 206),
  walls: [wall(0, 96.5, 192, 96.5)],
  neighbours: [{ dx: -1, walls: [wall(0, 96.5, 192, 96.5)] }, { dx: 1, walls: [wall(0, 96.5, 10, 96.5), wall(14, 96.5, 192, 96.5)] }],
  start: { x: 20, y: 60 },
  goal: { x: 20, y: 130 },
  maxTicks: 12_000,
};

/** A tree the map data lacks: a 1.5 m disk across the straight way from (80, 20) to (80, 60). */
const TREE: World = {
  wall: (x, y) => Math.hypot(x - 80, y - 40) < 1.5,
  walls: [],
  start: { x: 80, y: 20 },
  goal: { x: 80, y: 60 },
};

/** A router standing in for geoRoute: the straight way, or round a tree: east of the first avoid disk (when `honour`). */
const straightStub = (honour: boolean): Stub => (_g, q) => {
  const goal = { x: q.goal.x, y: q.goal.y, z: q.goal.z };
  const d = q.avoid?.[0];
  const via = honour && d ? [{ x: d.x + 3.5, y: d.y, z: q.start.z }] : [];
  return { points: [...via, goal], expansions: 7, ms: 1, clearanceUsed: 0.3, doorways: [] };
};

describe('the geometry route is the first tier of an outdoor walk', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('walks round a long wall by its one gate with a handful of search points where the grid ladder floods', async () => {
    const on = await walk(GATE);
    expect(on.r?.ok, on.r?.message).toBe(true);
    const routes = on.geo.filter((l) => / geo route: \d+ pts, \d+ m, \d+ doorways, \d+ exp, \d+ ms \(clearance 0\.\d+\)/.test(l));
    expect(routes.length).toBeGreaterThanOrEqual(1);
    // The way round by the gate (x 170) is well over twice the 70 m straight line.
    expect(Number(/geo route: \d+ pts, (\d+) m/.exec(routes[0])![1])).toBeGreaterThan(280);
    expect(on.searchPoints).toBeLessThan(400);
    // The same walk without the geo route: the grid ladder searches thousands of points (or never gets there at all).
    const off = await walk(GATE, { geoRoute: false });
    expect(off.geo).toEqual([]);
    expect(off.searchPoints).toBeGreaterThan(on.searchPoints * 10);
  }, 120_000);

  it('asks the geometry once per plan and traces one line with points, metres, expansions, ms and clearance', async () => {
    const on = await walk(GATE);
    expect(on.geo[0]).toMatch(/^\[AC:Agent\] geo route: \d+ pts, \d+ m, 0 doorways, \d+ exp, \d+ ms \(clearance 0\.3\) \[plan\]$/);
    expect(on.lines.filter((l) => / geo shadow: (route|none|walk ended)/.test(l))).toEqual([]);
  }, 120_000);

  it('leaves a clear straight way alone: no query, no trace line', async () => {
    const on = await walk({ wall: () => false, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 } });
    expect(on.r?.ok).toBe(true);
    expect(on.geo).toEqual([]);
  });

  it('is not used with GEO_ROUTE off: no query, no graphs read, no geo trace', async () => {
    let graphs = 0;
    const host = new FakeHost();
    const api = new AgentApi(host);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    const before = AgentApi.GEO_ROUTE, beforeShadow = AgentApi.GEO_SHADOW;
    AgentApi.GEO_ROUTE = false; AgentApi.GEO_SHADOW = false;
    try {
      host.navGraphs = () => { graphs++; return [{ landblock: LB, doors: new Map(), complete: true, walls: GATE.walls }]; };
      host.floors = () => [94];
      host.me.x = 80; host.me.y = 20; host.me.z = 94;
      host.wall = TREE.wall;
      host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: HOLTBURG, x: 80, y: 60 });
      let done: WalkResult | null = null;
      void api.walkTo('Bronze Statue of a Drudge', { within: 1.5 }).then((r) => { done = r; });
      for (let i = 0; i < 3000 && !done; i++) { run(api, host, 100); await Promise.resolve(); }
      expect(done).not.toBeNull();
      expect(graphs).toBe(0);
      expect(lines.filter((l) => l.includes('geo route:') || l.includes('geo shadow:'))).toEqual([]);
    } finally { AgentApi.GEO_ROUTE = before; AgentApi.GEO_SHADOW = beforeShadow; vi.restoreAllMocks(); }
  });
});

describe('an outdoor walk to a building\'s doorway', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('takes the geometry route to the first doorway (the wall\'s gate in between), then walks on to the goal', async () => {
    // The doorway is north of the wall (y 100), the goal 8 m behind it: the walk's doorway route has the one doorway, and the geo route is planned to it.
    const o = await walk({ ...GATE, goal: { x: 20, y: 108 }, doorway: { x: 20, y: 100, ny: 1 } });
    expect(o.r?.ok, o.r?.message).toBe(true);
    const first = o.geo[0];
    expect(first).toMatch(/geo route: \d+ pts, \d+ m, 0 doorways, \d+ exp, \d+ ms \(clearance 0\.3\) \[plan\]$/);
    // To the doorway (y 100), round by the gate: far more than the 40 m straight line.
    expect(Number(/geo route: \d+ pts, (\d+) m/.exec(first)![1])).toBeGreaterThan(300);
    expect(o.searchPoints).toBeLessThan(400);
  }, 120_000);
});

describe('a leg the probe refuses is repaired, then falls to the grid', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks the route again with an avoid disk of 0.8 m at the probe\'s stop point, and arrives by the new way', async () => {
    const o = await walk({ ...TREE, stub: straightStub(true) });
    expect(o.r?.ok, o.r?.message).toBe(true);
    // Two queries: the plan's (no disk), and the re-query with one disk at the probe's stop (just short of the tree, on x 80).
    expect(o.queries).toHaveLength(2);
    expect(o.queries[0].avoid ?? []).toEqual([]);
    const d = (o.queries[1] as GeoRouteQuery & { avoid?: Array<{ x: number; y: number; r: number }> }).avoid!;
    expect(d).toHaveLength(1);
    expect(d[0].r).toBe(0.8);
    expect(d[0].x).toBeCloseTo(OX + 80, 0);
    expect(d[0].y - OY).toBeGreaterThan(36);
    expect(d[0].y - OY).toBeLessThan(39);
    expect(o.lines.some((l) => /walk: geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) refused, the probe stops at \(\d+\.\d, \d+\.\d\); asking the route again round it \(1 of 2\)/.test(l))).toBe(true);
    expect(o.geo.map((l) => /\[([^\[\]]*)\]$/.exec(l)![1])).toEqual(['plan', 'leg refused, re-query 1']);
    // The grid search never ran.
    expect(o.searchPoints).toBe(0);
  });

  it('keeps the disks for the rest of the walk: a later query carries every disk', async () => {
    // A second tree on the way round: the stub honours the first disk only, so the re-query's route meets tree two and a third query carries both disks.
    const two: World = { ...TREE, wall: (x, y) => Math.hypot(x - 80, y - 40) < 1.5 || Math.hypot(x - 83.5, y - 38.5) < 1.2, stub: straightStub(true) };
    const o = await walk(two);
    expect(o.r?.ok, o.r?.message).toBe(true);
    const sizes = o.queries.map((q) => (q as { avoid?: unknown[] }).avoid?.length ?? 0);
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    expect(sizes.slice(0, 3)).toEqual([0, 1, 2]);
  });

  it('after two failed re-queries the grid search takes the leg, boxed to it, and the walk arrives', async () => {
    // A router that ignores the disks: every answer is the straight way through the tree.
    const o = await walk({ ...TREE, stub: straightStub(false) });
    expect(o.r?.ok, o.r?.message).toBe(true);
    expect(o.queries).toHaveLength(3);
    expect(o.lines.some((l) => /walk: geo leg to \(\d+\.\d, \d+\.\d\) still refused after 2 re-queries; the grid search takes this leg/.test(l))).toBe(true);
    expect(o.lines.some((l) => /walk leg blocked straight; searching/.test(l))).toBe(true);
    expect(o.searchPoints).toBeGreaterThan(0);
    expect(o.searchPoints).toBeLessThan(2000);
  });
});

describe('a null falls back to today\'s ladder', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** The wall and gap of verify-agent-geo-shadow.ts: y 40 from x 40 to 120, a 3 m gap at x 110..113 (the grid finds it). */
  const SHORT: World = {
    wall: (x, y) => Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 110 && x < 113),
    walls: [wall(40, 40, 110, 40), wall(113, 40, 120, 40)],
    start: { x: 80, y: 20 },
    goal: { x: 80, y: 60 },
  };

  it.each(['unreachable', 'budget', 'cap'] as const)('on a null (%s) the walk is today\'s ladder: same answer, same body, same other trace lines', async (reason) => {
    const off = await walk(SHORT, { geoRoute: false });
    const on = await walk({ ...SHORT, stub: (_g, q) => { q.onNull?.(reason); return null; } });
    expect(off.r?.ok).toBe(true);
    // One line per plan: the walk plans again after a stall, and asks again each time (the grid ladder's own stall replan is unchanged).
    expect(on.geo.length, on.geo.join(' || ')).toBeGreaterThanOrEqual(1);
    expect(on.geo.every((l) => /geo route: none/.test(l))).toBe(true);
    expect(on.geo[0]).toMatch(new RegExp(`geo route: none \\(${reason}\\) after \\d+ ms.*\\[plan\\]; the grid ladder takes it$`));
    expect(on.r).toEqual(off.r);
    expect([on.x, on.y]).toEqual([off.x, off.y]);
    const quiet = (ls: string[]): string[] => ls.filter((l) => !l.includes('geo route:') && !l.includes('geo shadow:'));
    expect(quiet(on.lines)).toEqual(quiet(off.lines));
  });

  it('on a thrown error too', async () => {
    const off = await walk(SHORT, { geoRoute: false });
    const on = await walk({ ...SHORT, stub: () => { throw new Error('boom'); } });
    expect(on.geo[0]).toMatch(/geo route: failed \(boom\); the grid ladder takes it/);
    expect(on.r).toEqual(off.r);
    expect([on.x, on.y]).toEqual([off.x, off.y]);
  });

  it('no walk without the host\'s graphs is asked for geometry', async () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    try {
      host.floors = () => [94];
      host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: HOLTBURG, x: 80, y: 30 });
      let done: WalkResult | null = null;
      void api.walkTo('Bronze Statue of a Drudge', { within: 1.5 }).then((r) => { done = r; });
      for (let i = 0; i < 300 && !done; i++) { run(api, host, 100); await Promise.resolve(); }
      expect(lines.filter((l) => l.includes('geo route:'))).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  });
});

/** A wall like GATE's with its gate only 60 m east (x 80..84): the grid ladder's far search (80 m margin) finds it. */
const NEAR_GATE: World = {
  wall: (x, y) => Math.abs(y - 96.5) < 0.4 && x > -192 && x < 384 && !(x > 80 && x < 84),
  walls: [wall(0, 96.5, 80, 96.5), wall(84, 96.5, 192, 96.5)],
  neighbours: [{ dx: -1, walls: [wall(0, 96.5, 192, 96.5)] }, { dx: 1, walls: [wall(0, 96.5, 192, 96.5)] }],
  start: { x: 20, y: 60 },
  goal: { x: 20, y: 130 },
  maxTicks: 12_000,
};

describe('a null leaves the ladder\'s far route alone', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('a stall replan after a geo null keeps the far route the grid ladder found: the same trace as with the switch off', async () => {
    // At tick 150 (the body on the far route's first leg, 32 m short of its point) a tree the map and the leg's probe did not know stands on the way: the body
    // stalls on it, and the walk plans again (stall 1 and 2 plan; a stall the dodge step takes does not). The same in both runs.
    let tree = false;
    const wallWithTree = (x: number, y: number): boolean => NEAR_GATE.wall(x, y) || (tree && Math.hypot(x - 54, y - 93) < 1.4);
    const hold = (_h: FakeHost, tick: number): void => { if (tick === 150) tree = true; };
    const world: World = { ...NEAR_GATE, wall: wallWithTree, onTick: hold };
    const off = await walk(world, { geoRoute: false });
    tree = false;
    const on = await walk({ ...world, stub: (_g, q) => { q.onNull?.('budget'); return null; } });
    expect(off.lines.some((l) => /searching 80 m round/.test(l))).toBe(true);
    expect(off.lines.some((l) => /walk stall 1/.test(l))).toBe(true);
    expect(on.geo.length).toBeGreaterThanOrEqual(2);
    const quiet = (ls: string[]): string[] => ls.filter((l) => !l.includes('geo route:') && !l.includes('geo shadow:'));
    expect(quiet(on.lines)).toEqual(quiet(off.lines));
    expect(on.r).toEqual(off.r);
  }, 120_000);
});

describe('the geo tier backs off', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('after a query over 300 ms no more queries are asked this walk, and the grid ladder takes the walk', async () => {
    const o = await walk({ ...TREE, stub: straightStub(true), slowMs: 400 });
    expect(o.r?.ok, o.r?.message).toBe(true);
    expect(o.queries).toHaveLength(1);
    expect(o.lines.some((l) => /geo route: query took 4\d\d ms \(over 300\); no more geo queries for the rest of this walk/.test(l))).toBe(true);
    // The refused leg went to the grid search, not to a re-query.
    expect(o.lines.some((l) => /walk leg blocked straight; searching/.test(l))).toBe(true);
  });

  it('a query under 300 ms does not switch it off', async () => {
    const o = await walk({ ...TREE, stub: straightStub(true), slowMs: 250 });
    expect(o.r?.ok, o.r?.message).toBe(true);
    expect(o.queries.length).toBeGreaterThanOrEqual(2);
  });

  it('a walk dragged off its route again and again asks at most MAX_REQUERIES more times', async () => {
    // Every 3 s from tick 100 the body is carried 25 m north or south of where it was (a fight's displacement).
    const o = await walk({ ...GATE, maxTicks: 900, onTick: (host, tick) => { if (tick >= 100 && tick % 30 === 0) host.me.y = host.me.y > 30 ? host.me.y - 25 : host.me.y + 25; } });
    expect(o.geo.length).toBeGreaterThan(8);
    expect(o.geo.length).toBeLessThanOrEqual(1 + GeoDriveWalk.MAX_REQUERIES);
  }, 120_000);
});

describe('the route is asked again from where the body stands', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('after a fight moved the body off the route: one more query, from the new spot, and the walk arrives', async () => {
    let moved = false;
    const o = await walk({
      ...GATE,
      // 20 s in (the body is some 60 m along the way east), a fight has carried it 25 m back.
      onTick: (host, tick) => { if (tick === 200 && !moved) { moved = true; host.me.x -= 0; host.me.y = Math.max(20, host.me.y - 25); } },
    });
    expect(moved).toBe(true);
    expect(o.r?.ok, o.r?.message).toBe(true);
    expect(o.geo.map((l) => /\[([^\[\]]*)\]$/.exec(l)![1])[0]).toBe('plan');
    expect(o.geo.length).toBeGreaterThanOrEqual(2);
    expect(o.lines.some((l) => /walk: the body is \d+ m off the geo route; asking it again from here/.test(l))).toBe(true);
    expect(o.geo.some((l) => /\[re-query \d+\]$/.test(l))).toBe(true);
  }, 120_000);

  it('does not ask again while the body is on the route', async () => {
    const o = await walk(GATE);
    expect(o.r?.ok).toBe(true);
    expect(o.geo).toHaveLength(1);
  }, 120_000);
});

describe('GeoDriveWalk', () => {
  const g: CellGraph = { landblock: LB, doors: new Map(), complete: true, walls: [] };
  let t = 0;
  const say: string[] = [];
  const mk = (route: typeof geoRoute): GeoDriveWalk => new GeoShadow(() => [g], (m) => say.push(m), { now: () => t, build: buildNavGeom, route }).drive();
  const A = { x: OX + 10, y: OY + 10, z: 94 };
  const B = { x: OX + 10, y: OY + 90, z: 94 };

  it('a door of the route that opens or shuts is seen once, and the doors are looked at every DOOR_WATCH_MS', () => {
    t = 0; say.length = 0;
    const d = mk((() => ({ points: [B], expansions: 1, ms: 0, clearanceUsed: 0.3, doorways: [7] })) as unknown as typeof geoRoute);
    let state: 'open' | 'closed' = 'closed';
    const doors = (): ReadonlyMap<number, 'open' | 'closed' | 'locked'> => new Map([[7, state]]);
    expect(d.route(HOLTBURG, A, B, doors, 'plan')).not.toBeNull();
    expect(d.doorChanged(doors)).toBe(false);
    t += GeoDriveWalk.DOOR_WATCH_MS; state = 'open';
    expect(d.doorChanged(doors)).toBe(true);
    t += GeoDriveWalk.DOOR_WATCH_MS;
    expect(d.doorChanged(doors)).toBe(false);
    // Between looks: nothing, however the door moves.
    state = 'closed'; t += 100;
    expect(d.doorChanged(doors)).toBe(false);
    t += GeoDriveWalk.DOOR_WATCH_MS;
    expect(d.doorChanged(doors)).toBe(true);
  });

  it('a route with no doorway never reports a door change', () => {
    t = 0;
    const d = mk((() => ({ points: [B], expansions: 1, ms: 0, clearanceUsed: 0.3, doorways: [] })) as unknown as typeof geoRoute);
    d.route(HOLTBURG, A, B, () => undefined, 'plan');
    t += 10_000;
    expect(d.doorChanged(() => new Map([[7, 'closed']]))).toBe(false);
  });

  it('measures how far a body is from the route, and asks again only after REQUERY_GAP_MS', () => {
    t = 0;
    const d = mk((() => ({ points: [B], expansions: 1, ms: 0, clearanceUsed: 0.3, doorways: [] })) as unknown as typeof geoRoute);
    expect(d.offRoute(A.x, A.y)).toBe(Infinity);
    d.route(HOLTBURG, A, B, () => undefined, 'plan');
    expect(d.offRoute(A.x + 3, A.y + 40)).toBeCloseTo(3, 5);
    expect(d.offRoute(A.x, A.y - 10)).toBeCloseTo(10, 5);
    expect(d.gapPassed()).toBe(false);
    t += GeoDriveWalk.REQUERY_GAP_MS;
    expect(d.gapPassed()).toBe(true);
  });

  it('passes the walk\'s avoid disks, and only the real router sees them', () => {
    t = 0;
    const seen: Array<unknown> = [];
    const d = mk(((_g: NavGeom, q: GeoRouteQuery & { avoid?: unknown }) => { seen.push(q.avoid); return { points: [B], expansions: 1, ms: 0, clearanceUsed: 0.3, doorways: [] }; }) as unknown as typeof geoRoute);
    d.route(HOLTBURG, A, B, () => undefined, 'plan');
    d.avoid(A.x + 1, A.y + 1);
    d.route(HOLTBURG, A, B, () => undefined, 'again');
    expect(seen).toEqual([undefined, [{ x: A.x + 1, y: A.y + 1, r: 0.8 }]]);
  });
});
