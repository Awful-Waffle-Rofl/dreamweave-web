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

interface Outcome { r: WalkResult | null; x: number; y: number; lines: string[]; geo: string[]; grids: number }

async function walk(shadow: boolean): Promise<Outcome> {
  const host = new FakeHost();
  const api = new AgentApi(host);
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  const before = AgentApi.GEO_SHADOW;
  AgentApi.GEO_SHADOW = shadow;
  try {
    const g = graph();
    let grids = 0;
    host.navGraphs = () => { grids++; return [g]; };
    host.floors = () => [94];
    host.me.x = 80; host.me.y = 20; host.me.z = 94;
    host.wall = (x, y) => Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 110 && x < 113);
    host.add({ guid: STATUE, name: 'Bronze Statue of a Drudge', itemType: 0x10, cell: HOLTBURG, x: 80, y: 60 });
    let done: WalkResult | null = null;
    const p = api.walkTo('Bronze Statue of a Drudge', { within: 1.5, timeoutMs: 600_000 }).then((r) => { done = r; return r; });
    for (let i = 0; i < 6000 && !done; i++) { run(api, host, 100); await Promise.resolve(); }
    const r = await Promise.race([p, Promise.resolve(null)]);
    return { r, x: host.me.x, y: host.me.y, lines: lines.filter((l) => !l.includes('geo shadow:')), geo: lines.filter((l) => l.includes('geo shadow:')), grids };
  } finally {
    AgentApi.GEO_SHADOW = before;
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
    expect(Number(/route \d+ pts, (\d+) m/.exec(routes[0])![1])).toBeGreaterThan(40);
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
