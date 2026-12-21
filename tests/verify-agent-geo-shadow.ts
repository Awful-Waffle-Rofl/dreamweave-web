/**
 * GeoPlan M1, shadow mode: every outdoor walk plan in AgentApi.walkTo also computes the geometry route and writes one `geo shadow:` trace line,
 * with no change to the walk. A fake host with a wall and a gap, simulated clocks, nothing waits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type WalkResult } from '../packages/renderer/src/agent/AgentApi.ts';
import type { CellGraph, WallSeg } from '../packages/renderer/src/agent/cellPath.ts';
import { GeoShadow } from '../packages/renderer/src/agent/geoShadow.ts';
import { buildNavGeom, geoRoute, type GeoRouteResult } from '../packages/renderer/src/agent/navGeom.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const STATUE = 0x8000a001;
const wall = (x0: number, y0: number, x1: number, y1: number): WallSeg => ({ x0, y0, x1, y1, zMin: 0, zMax: 200 });
/** The landblock the fake host stands in, holding the same wall its physics has: y 40 from x 40 to 120, a 3 m gap at x 110..113. */
const graph = (): CellGraph => ({
  landblock: (HOLTBURG & 0xffff0000) >>> 0, doors: new Map(), complete: true,
  walls: [wall(40, 40, 110, 40), wall(113, 40, 120, 40)],
});

interface Outcome { r: WalkResult | null; x: number; y: number; lines: string[]; geo: string[]; grids: number; objectCalls: number }
type Inject = { route?: () => never; build?: () => never; graphs?: () => never; slow?: number };
const PEDESTAL = 0x7a9b4044;

/** The wall-and-gap walk (a plain outdoor walk), or with `doorway` the pedestal walk of verify-agent-walk-progress (a doorway route, a door to open). */
async function walk(shadow: boolean, o: { doorway?: boolean; inject?: Inject } = {}): Promise<Outcome> {
  const host = new FakeHost();
  const api = new AgentApi(host);
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  const before = AgentApi.GEO_SHADOW, beforeRoute = AgentApi.GEO_ROUTE;
  AgentApi.GEO_SHADOW = shadow;
  // The shadow is the mode of GEO_ROUTE off (with it on, the geometry drives the walk: verify-agent-geo-route.ts).
  AgentApi.GEO_ROUTE = false;
  try {
    const g = graph();
    let grids = 0;
    host.navGraphs = () => { grids++; if (o.inject?.graphs) o.inject.graphs(); return [g]; };
    // The shadow's own clock offset: a slow query is seen by the guard, but moves no time the walker reads (a real one would; see the PR).
    let shadowClock = 0;
    if (o.inject && (o.inject.route || o.inject.build || o.inject.slow)) {
      const route = ((): GeoRouteResult | null => { if (o.inject!.route) o.inject!.route(); shadowClock += o.inject!.slow ?? 0; return null; }) as unknown as typeof geoRoute;
      const build = ((gs: CellGraph[]) => { if (o.inject!.build) o.inject!.build(); return buildNavGeom(gs); }) as typeof buildNavGeom;
      (api as unknown as { geoShadowOf: GeoShadow }).geoShadowOf = new GeoShadow((c) => host.navGraphs?.(c) ?? [], (m) => console.log(`[AC:Agent] ${m}`), { now: () => host.t + shadowClock, build, route });
    }
    let objectCalls = 0;
    const object = host.object.bind(host);
    host.object = (guid: number) => { objectCalls++; return object(guid); };
    host.floors = () => [94];
    host.me.x = 80; host.me.y = 20; host.me.z = 94;
    if (o.doorway) {
      host.wall = (x, y) => (Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 110 && x < 113)) || Math.hypot(x - 80, y - 41) < 1.2;
      const door = host.add({ guid: PEDESTAL, name: 'Pedestal Weak Spot', objectDescFlags: 0x1000, physicsState: 0, x: 80, y: 39.3 });
      host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: 0xa9b40176, x: 80, y: 60 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, op?: { closed?: unknown[] }) =>
        (op?.closed?.length ? null : [{ x: 80, y: 40.5, z: 94 }, to])) as typeof host.route;
      const use = host.use;
      host.use = (gd: number) => { if (gd === PEDESTAL) door.physicsState = 0x4; return use(gd); };
    } else {
      host.wall = (x, y) => Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 110 && x < 113);
      host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: HOLTBURG, x: 80, y: 60 });
    }
    let done: WalkResult | null = null;
    const p = api.walkTo('Bronze Statue of a Drudge', { within: 1.5, timeoutMs: 600_000 }).then((r) => { done = r; return r; });
    for (let i = 0; i < 6000 && !done; i++) { run(api, host, 100); await Promise.resolve(); }
    const r = await Promise.race([p, Promise.resolve(null)]);
    return { r, x: host.me.x, y: host.me.y, lines: lines.filter((l) => !l.includes('geo shadow:')), geo: lines.filter((l) => l.includes('geo shadow:')), grids, objectCalls };
  } finally {
    AgentApi.GEO_SHADOW = before;
    AgentApi.GEO_ROUTE = beforeRoute;
    vi.restoreAllMocks();
  }
}

describe('the geometry route is traced beside an outdoor walk plan', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes one build line, a route line with its fields and the grid choice, and a summary at the walk end', async () => {
    const o = await walk(true);
    expect(o.r?.ok).toBe(true);
    const built = o.geo.filter((l) => /geo shadow: built NavGeom for \d+ landblock\(s\), \d+ walls, \d+ doorways in \d+ ms/.test(l));
    expect(built).toHaveLength(1);
    const routes = o.geo.filter((l) => / geo shadow: route /.test(l));
    expect(routes.length).toBeGreaterThanOrEqual(1);
    expect(routes[0]).toMatch(/^\[AC:Agent\] geo shadow: route (\d+) pts, (\d+) m, (\d+) doorways, (\d+) exp, (\d+) ms \(clearance 0\.\d+\) \| grid: \S/);
    // The wall is between the start and the statue: the way round through the gap is longer than the 40 m straight line.
    expect(Math.max(...routes.map((l) => Number(/route \d+ pts, (\d+) m/.exec(l)![1])))).toBeGreaterThan(40);
    const end = o.geo.filter((l) => /geo shadow: walk ended at the goal; geo found a route, .*; \d+ queries/.test(l));
    expect(end).toHaveLength(1);
    expect(o.geo.at(-1)).toBe(end[0]);
  });

  it('does not change the walk: the answer, where the body ended and every other trace line are the same with the shadow off', async () => {
    const off = await walk(false);
    const on = await walk(true);
    expect(off.geo).toEqual([]);
    expect(on.geo.length).toBeGreaterThan(0);
    expect(on.r).toEqual(off.r);
    expect([on.x, on.y]).toEqual([off.x, off.y]);
    expect(on.lines).toEqual(off.lines);
    expect(off.grids).toBe(0);
    // The goal is resolved by the walker alone: the shadow adds no host.object read (goal() and goalLocal() write walker state).
    expect(on.objectCalls).toBe(off.objectCalls);
  });

  it('does not change a doorway walk (a route, a door to open) either', async () => {
    const off = await walk(false, { doorway: true });
    const on = await walk(true, { doorway: true });
    expect(off.r?.ok).toBe(true);
    expect(on.geo.length).toBeGreaterThan(0);
    expect(on.r).toEqual(off.r);
    expect([on.x, on.y]).toEqual([off.x, off.y]);
    expect(on.lines).toEqual(off.lines);
    expect(on.objectCalls).toBe(off.objectCalls);
  });

  it.each([
    ['geoRoute throws', { route: () => { throw new Error('boom route'); } }],
    ['buildNavGeom throws', { build: () => { throw new Error('boom build'); } }],
    ['the host\'s navGraphs throws', { graphs: () => { throw new Error('boom graphs'); } }],
    ['a query is slow (400 ms)', { slow: 400 }],
  ] as Array<[string, Inject]>)('does not change the walk when %s', async (_n, inject) => {
    const off = await walk(false);
    const on = await walk(true, { inject });
    expect(on.r).toEqual(off.r);
    expect([on.x, on.y]).toEqual([off.x, off.y]);
    expect(on.lines).toEqual(off.lines);
    expect(on.objectCalls).toBe(off.objectCalls);
  });

  it('is off without a host that gives graphs', async () => {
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
      expect(lines.filter((l) => l.includes('geo shadow:'))).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  });
});

describe('the shadow\'s cost guard, on a simulated clock', () => {
  const lb = (HOLTBURG & 0xffff0000) >>> 0;
  const start = { x: 169 * 192 + 80, y: 180 * 192 + 20, z: 94 };
  const goal = { x: 169 * 192 + 80, y: 180 * 192 + 60, z: 94 };
  const never = (): GridChoiceLike => ({ text: 'direct', firstDoor: null });
  type GridChoiceLike = { text: string; firstDoor: { x: number; y: number } | null };

  /** A shadow whose route takes `cost` simulated ms; `t.v` is the clock. */
  function rig(cost: () => number) {
    const t = { v: 0 };
    const said: string[] = [];
    let routed = 0, built = 0;
    const route = ((): GeoRouteResult => {
      routed++; t.v += cost();
      return { points: [goal], expansions: 5, ms: 3, clearanceUsed: 0.3, doorways: [] };
    }) as unknown as typeof geoRoute;
    const build = ((g: CellGraph[]) => { built++; return buildNavGeom(g, { now: () => t.v }); }) as typeof buildNavGeom;
    const g = graph();
    const shadow = new GeoShadow(() => [g], (m) => said.push(m), { now: () => t.v, build, route });
    return { t, said, shadow, count: () => ({ routed, built }) };
  }

  it('skips a query while the last one is inside its window, and runs again after it', () => {
    const k = rig(() => 20);
    const w = k.shadow.walk();
    w.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(1);
    k.t.v += 500; w.plan(HOLTBURG, start, goal, never);
    k.t.v += 400; w.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(1);
    k.t.v += 200; w.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(2);
    expect(k.said.filter((m) => m.includes(' route ')).length).toBe(2);
    // The geometry was built once for the walk (the graph set did not change), and its build time said once.
    expect(k.count().built).toBe(1);
    expect(k.said.filter((m) => m.includes('built NavGeom'))).toHaveLength(1);
    expect(lb).toBe(0xa9b40000);
  });

  it('a window grows with the query\'s cost (10x it, 1 s at least)', () => {
    const k = rig(() => 140);
    const w = k.shadow.walk();
    w.plan(HOLTBURG, start, goal, never);
    k.t.v += 1300; w.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(1);
    k.t.v += 200; w.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(2);
  });

  it('a query that overshoots the 150 ms cap (over 300 ms) is logged and the rest of that walk is not shadowed; the next walk is', () => {
    const k = rig(() => 400);
    const w = k.shadow.walk();
    w.plan(HOLTBURG, start, goal, never);
    expect(k.said.some((m) => /query took 400 ms \(over 300\): shadow off for the rest of this walk/.test(m))).toBe(true);
    expect(w.backedOff).toBe(true);
    k.t.v += 600_000; w.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(1);
    const w2 = k.shadow.walk();
    w2.plan(HOLTBURG, start, goal, never);
    expect(k.count().routed).toBe(2);
  });

  it('a null with reason cap is traced and does not switch the shadow off', () => {
    const t = { v: 0 };
    const said: string[] = [];
    const route = ((_g: unknown, q: { onNull?: (r: 'cap') => void }) => { t.v += 160; q.onNull?.('cap'); return null; }) as unknown as typeof geoRoute;
    const shadow = new GeoShadow(() => [graph()], (m) => said.push(m), { now: () => t.v, build: buildNavGeom, route });
    const w = shadow.walk();
    w.plan(HOLTBURG, start, goal, never);
    expect(said.some((m) => /geo shadow: none \(cap\) after 160 ms \| grid: direct/.test(m))).toBe(true);
    expect(w.backedOff).toBe(false);
    t.v += 5000; w.plan(HOLTBURG, start, goal, never);
    expect(said.filter((m) => m.includes('none (cap)'))).toHaveLength(2);
  });

  it('times the graphs lookup with the build: a slow graphsAround is in the trace and trips the guard', () => {
    const t = { v: 0 };
    const said: string[] = [];
    const g = graph();
    const route = (() => ({ points: [goal], expansions: 1, ms: 1, clearanceUsed: 0.3, doorways: [] })) as unknown as typeof geoRoute;
    const shadow = new GeoShadow(() => { t.v += 320; return [g]; }, (m) => said.push(m), { now: () => t.v, build: buildNavGeom, route });
    const w = shadow.walk();
    w.plan(HOLTBURG, start, goal, never);
    expect(said.some((m) => /built NavGeom .* in 320 ms \(graphs and build\)/.test(m))).toBe(true);
    expect(w.backedOff).toBe(true);
  });

  it('the throttle is across walks: 20 walks 100 ms apart run one query a second', () => {
    const k = rig(() => 5);
    for (let i = 0; i < 20; i++) { k.shadow.walk().plan(HOLTBURG, start, goal, never); k.t.v += 100; }
    // 2 s of walks: the queries at t = 0 and t = 1000 (each 5 ms long, the window 1 s).
    expect(k.count().routed).toBe(2);
  });

  it('keeps at most CACHE_MAX geometries however many centres are walked through', () => {
    const t = { v: 0 };
    const shadow = new GeoShadow((c) => [{ ...graph(), landblock: (c & 0xffff0000) >>> 0 }], () => {}, { now: () => t.v, build: buildNavGeom, route: geoRoute });
    for (let i = 0; i < 9; i++) shadow.geomFor((((0xa9 + i) << 24) | (0xb4 << 16) | 0x19) >>> 0);
    expect(shadow.cacheSize).toBe(GeoShadow.CACHE_MAX);
  });

  it('rebuilds the geometry when the set of graphs around the centre changes, and not otherwise', () => {
    const a = graph(), b: CellGraph = { ...graph(), landblock: 0xa9b50000 };
    let set = [a];
    const t = { v: 0 };
    const said: string[] = [];
    const shadow = new GeoShadow(() => set, (m) => said.push(m), { now: () => t.v, build: buildNavGeom, route: geoRoute });
    const g1 = shadow.geomFor(HOLTBURG);
    expect(shadow.geomFor(HOLTBURG)).toBe(g1);
    set = [a, b];
    const g2 = shadow.geomFor(HOLTBURG);
    expect(g2).not.toBe(g1);
    expect(said.filter((m) => m.includes('built NavGeom'))).toHaveLength(2);
  });
});
