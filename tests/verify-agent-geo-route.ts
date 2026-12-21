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
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import type { NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';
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
  /** The walk's `within` (m); 1.5 when absent. */
  within?: number;
  /** Wraps the host's probe (global metres): a physics the fake's 5 cm walk cannot be. */
  probeWrap?: (base: NavProbe) => NavProbe;
  /** Called once, with the host, after its wall is set and before the walk starts (a door object, a hooked use). */
  setup?: (host: FakeHost) => void;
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
    if (w.probeWrap) { const wrapped = w.probeWrap(host.navProbe as NavProbe); Object.defineProperty(host, 'navProbe', { get: () => wrapped }); }
    host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: HOLTBURG, x: w.goal.x, y: w.goal.y });
    w.setup?.(host);
    if (w.doorway) {
      const dw = w.doorway;
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
        [{ x: dw.x, y: dw.y, z: 94, plane: { x: OX + dw.x, y: OY + dw.y, nx: 0, ny: dw.ny, half: 1.5 } }, to]) as typeof host.route;
    }
    let done: WalkResult | null = null;
    const p = api.walkTo('Bronze Statue of a Drudge', { within: w.within ?? 1.5, timeoutMs: 900_000 }).then((r) => { done = r; return r; });
    let ticks = 0;
    for (; ticks < (w.maxTicks ?? 9000) && !done; ticks++) { w.onTick?.(host, ticks); run(api, host, 100); await Promise.resolve(); }
    const r = await Promise.race([p, Promise.resolve(null)]);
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

/** A physics a stepped walk cannot follow but the body's own run can: a leg shorter than 1.2 m that crosses the line y = `lineY` (global) stops 0.3 m short of it. */
const snagAt = (lineY: number) => (base: NavProbe): NavProbe => (from, to) => {
  const r = base(from, to);
  if (!r) return r;
  const short = Math.hypot(to.x - from.x, to.y - from.y) < 1.2;
  return short && from.y < lineY && r.y >= lineY ? { x: from.x, y: lineY - 0.3, z: from.z } : r;
};

describe('a leg the probe\'s own run reaches is not refused', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** A clear field, but the stepped walk's short legs snag on the line y 40; the long probe (the body's own run) passes it. */
  const SNAG: World = { wall: () => false, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 }, probeWrap: snagAt(OY + 40), stub: straightStub(false) };

  it('a leg whose probe stops at its end is accepted: no strike, no disk, no grid search, and the walk arrives', async () => {
    const o = await walk(SNAG);
    expect(o.r?.ok, o.r?.message).toBe(true);
    expect(o.lines.some((l) => /walk leg straight [\d.]+ m to \(\d+\.\d, \d+\.\d\): the probe's run stops 0\.\d\d m from its end/.test(l)), o.lines.join('\n')).toBe(true);
    expect(o.lines.filter((l) => /refused|blocked straight|still refused/.test(l))).toEqual([]);
    expect(o.queries).toHaveLength(1);
    expect(o.searchPoints).toBe(0);
  });

  it('a probe stop within the goal\'s reach of a pillar standing at the goal is accepted too', async () => {
    // The statue stands inside a 1 m pillar: the long probe stops 1 m short of its middle, inside the 1.5 m reach.
    const o = await walk({ ...SNAG, wall: (x, y) => Math.hypot(x - 80, y - 60) < 1 });
    expect(o.r?.ok, o.r?.message).toBe(true);
    expect(o.lines.some((l) => /the probe's run stops 1\.\d\d m from its end \(within the goal's reach\)/.test(l)), o.lines.join('\n')).toBe(true);
    expect(o.lines.filter((l) => /refused|blocked straight/.test(l))).toEqual([]);
  });

  it('a stop short of the leg and outside the goal\'s reach is still a refusal', async () => {
    // The pillar is 3 m across: the probe stops 3 m short of the statue's middle, outside its 1.5 m reach.
    const o = await walk({ ...SNAG, wall: (x, y) => Math.hypot(x - 80, y - 60) < 3, maxTicks: 600 });
    expect(o.lines.some((l) => /walk: geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) refused, the probe stops at/.test(l)), o.lines.join('\n')).toBe(true);
  });

  it('a leg end taken on the probe\'s word more than GEO_ACCEPTS_MAX times is refused after all (a body that cannot walk it)', async () => {
    // A fight carries the body back to the start line, 15 m to one side or the other, every 6 s: the walk asks again and plans the same leg end again and again.
    const o = await walk({ ...SNAG, maxTicks: 900, onTick: (host, tick) => { if (tick >= 40 && tick % 60 === 40) { host.me.x = (tick / 60) % 2 < 1 ? 95 : 65; host.me.y = 20; } } });
    expect(o.lines.filter((l) => /the probe's run stops/.test(l))).toHaveLength(AgentApi.GEO_ACCEPTS_MAX);
    // After the last one the repair runs as it did: here the stop is the goal itself, so no disk fits there and the grid search takes the leg.
    expect(o.lines.some((l) => /too near the goal or the body for a disk there/.test(l)), o.lines.join('\n')).toBe(true);
  });
});

describe('a stall on a leg taken on the probe\'s word replans once with the repair', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('the body stands against a fence the probe is blind to: the accept count is spent and the walk plans again, not the wall-by-a-hair dodge into "stuck"', async () => {
    // The probe sees no fence (a straight line, snagging the stepped walk's short legs at y 40 so the geo tier is asked); the body is stopped by a real one at y 40.
    const blind = (): NavProbe => snagAt(OY + 40)((from, to) => ({ x: to.x, y: to.y, z: from.z }));
    const o = await walk({ wall: (x, y) => Math.abs(y - 40) < 0.4 && Math.abs(x - 80) < 30, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 }, stub: straightStub(true), probeWrap: blind, maxTicks: 700 });
    expect(o.lines.filter((l) => /the probe's run stops/.test(l)), o.lines.join('\n')).toHaveLength(1);
    expect(o.lines.some((l) => /walk: the body stood still on the leg to \(\d+\.\d, \d+\.\d\) that the probe said was open; planning it again with the repair/.test(l)), o.lines.join('\n')).toBe(true);
    // The replan went to the repair (no disk fits at the goal, so the grid search takes the leg), once: the count was spent.
    expect(o.lines.some((l) => /too near the goal or the body for a disk there/.test(l)), o.lines.join('\n')).toBe(true);
    expect(o.lines.filter((l) => /the body stood still on the leg/.test(l))).toHaveLength(1);
  });
});

describe('no avoid disk covers the walk\'s goal or its start', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const covers = (o: Outcome, p: { x: number; y: number }): number => o.queries.reduce((n, q) => n + ((q as GeoRouteQuery & { avoid?: Array<{ x: number; y: number; r: number }> }).avoid ?? []).filter((d) => Math.hypot(d.x - (OX + p.x), d.y - (OY + p.y)) <= d.r).length, 0);

  it('a leg refused at a pillar over the goal lays no disk on the goal; the grid search takes the leg', async () => {
    // A 0.5 m pillar at the statue's own place, so the probe stops 0.5 m short of its middle; a goal reach of 0.4 m leaves that stop outside it.
    const world: World = { wall: (x, y) => Math.hypot(x - 80, y - 60) < 0.5, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 }, stub: straightStub(true), within: 0.4, maxTicks: 500 };
    const o = await walk(world);
    expect(o.lines.some((l) => /geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) refused at \(\d+\.\d, \d+\.\d\), too near the goal or the body for a disk there; the grid search takes this leg/.test(l)), o.lines.join('\n')).toBe(true);
    expect(covers(o, world.goal)).toBe(0);
    // No query of the walk carried a disk at all: the one refusal it had was the pillar's, at the goal.
    expect(o.queries.every((q) => ((q as GeoRouteQuery & { avoid?: unknown[] }).avoid ?? []).length === 0)).toBe(true);
  });

  it('a leg refused hard against the body\'s start lays no disk on the start', async () => {
    // A 0.5 m pillar 0.95 m north of the start: the probe stops 0.45 m from the body.
    const world: World = { wall: (x, y) => Math.hypot(x - 80, y - 20.95) < 0.5, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 }, stub: straightStub(true), maxTicks: 500 };
    const o = await walk(world);
    expect(covers(o, world.start)).toBe(0);
    expect(o.lines.some((l) => /too near the goal or the body for a disk there/.test(l)), o.lines.join('\n')).toBe(true);
  });

  it('GeoDriveWalk.avoid clips a disk short of what it must keep clear, and lays none when too little is left', () => {
    const g: CellGraph = { landblock: LB, doors: new Map(), complete: true, walls: [] };
    const d = new GeoShadow(() => [g], () => undefined, { now: () => 0, build: buildNavGeom, route: geoRoute }).drive();
    expect(d.avoid(100, 100, [{ x: 100, y: 110 }])).toEqual({ x: 100, y: 100, r: GeoDriveWalk.AVOID_R_M });
    // 1.0 m from a kept point: 0.5 m of disk (AVOID_KEEP_M clear of it).
    expect(d.avoid(200, 200, [{ x: 201, y: 200 }])!.r).toBeCloseTo(1 - GeoDriveWalk.AVOID_KEEP_M, 9);
    // The nearest of several; a null or undefined entry is nothing to keep.
    expect(d.avoid(300, 300, [null, undefined, { x: 300, y: 330 }, { x: 301.2, y: 300 }])!.r).toBeCloseTo(1.2 - GeoDriveWalk.AVOID_KEEP_M, 9);
    const laid = d.avoidDisks.length;
    // 0.7 m from a kept point leaves 0.2 m (under AVOID_MIN_R_M): none laid.
    expect(d.avoid(400, 400, [{ x: 400.7, y: 400 }])).toBeNull();
    expect(d.avoid(500, 500, [{ x: 500, y: 500 }])).toBeNull();
    expect(d.avoidDisks).toHaveLength(laid);
  });
});

describe('a closed door the geo leg runs into', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const DOOR = 0x7860aaaa;
  /** A door leaf across the straight way, 3 m wide at y 40 (the arch the map data shows open): a wall while shut. */
  const leaf = (open: () => boolean) => (x: number, y: number): boolean => !open() && Math.abs(y - 40) < 0.4 && Math.abs(x - 80) < 1.5;
  interface Door { used: number[]; open: boolean }
  const doorWorld = (d: Door, door: { useability?: number }, stub: Stub): World => ({
    wall: leaf(() => d.open), walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 }, stub,
    setup: (host) => {
      const obj = host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 80, y: 40, ...door });
      const use = host.use;
      host.use = (g: number) => { d.used.push(g); if (g === DOOR && !door.useability) { d.open = true; obj.physicsState = 0x4; } return use(g); };
    },
  });

  it('opens a known closed door the probe stops at, and walks on: one query, no disk, no grid search', async () => {
    const d: Door = { used: [], open: false };
    const o = await walk(doorWorld(d, {}, straightStub(false)));
    expect(o.r?.ok, o.r?.message + o.lines.join('\n')).toBe(true);
    expect(d.used.filter((g) => g === DOOR)).toHaveLength(1);
    expect(o.lines.some((l) => /walk: a closed door stops the geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\); going to open Door #7860aaaa first/.test(l)), o.lines.join('\n')).toBe(true);
    expect(o.lines.filter((l) => /refused|blocked straight|still refused/.test(l))).toEqual([]);
    expect(o.queries).toHaveLength(1);
  });

  it('a door only a lever opens is not opened by hand: the leg is repaired round it (a disk and a new route) and the walk arrives', async () => {
    const d: Door = { used: [], open: false };
    // The leaf is 3 m wide; the router's way round passes 3.5 m east of the stop point.
    const o = await walk(doorWorld(d, { useability: USEABLE_NO }, straightStub(true)));
    expect(o.r?.ok, o.r?.message + o.lines.join('\n')).toBe(true);
    expect(d.used).toEqual([]);
    expect(o.lines.some((l) => /a closed door stops the geo leg/.test(l))).toBe(false);
    expect(o.lines.some((l) => /walk: geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) refused, the probe stops at \(\d+\.\d, \d+\.\d\); asking the route again round it \(1 of 2\)/.test(l))).toBe(true);
    expect(o.queries).toHaveLength(2);
  });

  it('a locked door the route cannot go round falls to the grid search, which takes the leg (and never uses the door by hand)', async () => {
    const d: Door = { used: [], open: false };
    // A router that ignores the disks: its way is always through the door; two re-queries, then the grid ladder.
    const o = await walk({ ...doorWorld(d, { useability: USEABLE_NO }, straightStub(false)), maxTicks: 1500 });
    expect(d.used).toEqual([]);
    expect(o.lines.some((l) => /still refused after 2 re-queries; the grid search takes this leg/.test(l)), o.lines.join('\n')).toBe(true);
    expect(o.lines.some((l) => /walk leg blocked straight; searching/.test(l))).toBe(true);
  });
});

describe('a refused geo leg traces what the client holds at the stop point', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('names a nearby object with its wcid, type, kind, distance and reach, and leaves out one 3 m or more away', async () => {
    const o = await walk({
      ...TREE, stub: straightStub(true),
      setup: (host) => {
        host.add({ guid: 0x80001234, name: 'Old Stump', wcid: 1234, itemType: 0x80, objectDescFlags: 0, x: 80.5, y: 38.6 });
        host.add({ guid: 0x80001235, name: 'Far Cairn', wcid: 99, itemType: 0x80, objectDescFlags: 0, x: 80, y: 30 });
        host.objectReach = (g) => (g === 0x80001234 ? 0.9 : 0);
      },
    });
    const line = o.lines.find((l) => /walk: geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) stops at \(\d+\.\d, \d+\.\d\); /.test(l));
    expect(line, o.lines.join('\n')).toBeDefined();
    expect(line).toMatch(/1 object\(s\) within 3 m of it: Old Stump #80001234 \(wcid 1234, type 0x80, \w+, \d\.\d m, reach 0\.9 m\)/);
    expect(line).not.toMatch(/Far Cairn/);
  });

  it('says so when nothing is held there', async () => {
    const o = await walk({ ...TREE, stub: straightStub(true) });
    expect(o.lines.some((l) => /stops at \(\d+\.\d, \d+\.\d\); no object the walk can see within 3 m of it/.test(l)), o.lines.join('\n')).toBe(true);
  });

  it('a door there is listed as a door with its state', async () => {
    const o = await walk({
      wall: (x, y) => Math.abs(y - 40) < 0.4 && Math.abs(x - 80) < 1.5, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 60 }, stub: straightStub(true), maxTicks: 40,
      setup: (host) => { host.add({ guid: 0x7860bbbb, name: 'Door', wcid: 5, objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, x: 80, y: 40 }); },
    });
    expect(o.lines.some((l) => /stops at \(\d+\.\d, \d+\.\d\); 1 object\(s\) within 3 m of it: Door #7860bbbb \(wcid 5, type 0x0, door, door locked \(lever\), \d\.\d m/.test(l)), o.lines.join('\n')).toBe(true);
  });
});

describe('the refusal trace reaches the stop point and is written once per leg end', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('lists an object at a stop point 78 m from the body (the scan is round the stop, not the body)', async () => {
    const o = await walk({
      wall: (x, y) => Math.hypot(x - 80, y - 100) < 1.5, walls: [], start: { x: 80, y: 20 }, goal: { x: 80, y: 160 }, stub: straightStub(true), maxTicks: 60,
      setup: (host) => { host.add({ guid: 0x80001236, name: 'Far Stump', wcid: 7, itemType: 0x80, objectDescFlags: 0, x: 80.2, y: 98.7 }); },
    });
    const line = o.lines.find((l) => /geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) stops at \(\d+\.\d, \d+\.\d\); /.test(l));
    expect(line, o.lines.join('\n')).toMatch(/1 object\(s\) within 3 m of it: Far Stump #80001236 \(wcid 7,/);
    // The stop is more than DOOR_SCAN_M (40 m) from the body.
    const stop = /stops at \((\d+\.\d), (\d+\.\d)\)/.exec(line!)!;
    expect(Math.hypot(Number(stop[1]) - (OX + 80), Number(stop[2]) - (OY + 20))).toBeGreaterThan(60);
  });

  it('is written once for a leg end however often it is refused again', async () => {
    // A router that ignores the disks: the same leg is refused on the plan and on both re-queries.
    const o = await walk({ ...TREE, stub: straightStub(false) });
    expect(o.queries.length).toBeGreaterThanOrEqual(3);
    expect(o.lines.filter((l) => /walk: geo leg of [\d.]+ m to \(\d+\.\d, \d+\.\d\) stops at/.test(l))).toHaveLength(1);
  });
});
