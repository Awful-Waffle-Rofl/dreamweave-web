/**
 * The walker's window spot (cellPath.findRouteViaOutside -> counterSpot) and doorways set aside on a capped search.
 * A strict playtest stood 60 s outside a house (2026-12-22): the leg to the front door stopped at its point cap, the
 * door was set aside, and the re-plan returned the spot outside a window, 5.8 m from the item behind walls, the same
 * spot ten times a second. Three rules:
 *  1. the window spot is a route only within the target's own use range (any object type; unknown range: no spot);
 *  2. a doorway only set aside gets its full search before any route that is not a body-sized doorway route;
 *  3. a re-plan that starts with a doorway or spot already left out is no other route.
 * The house here is a hand-built cell graph, so the file runs in CI; the last block replays the failing walk on the dats.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHost, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch, type NavPoint, type NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';
import { counterSpot, findRouteViaOutside, loadCellGraph, type CellDoor, type CellGraph, type RouteOptions } from '../packages/renderer/src/agent/cellPath.ts';
import { withinUseReach, type UseReach } from '../packages/renderer/src/agent/useReach.ts';
import { cellGraphLegDeps } from '../packages/renderer/src/dreamweave/autoplay/legPlan.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const LB = 0xa9b40000;
const OUT = 0xa9b40019;
/** The goal's room: a door in its west wall, a window in its east wall. */
const ROOM = 0xa9b40105;
/** A shed with a door of its own that leads nowhere else (the house has a door-sized way that is not the goal's). */
const SHED = 0xa9b40106;

const door = (a: number, x: number, y: number, height: number, bottom: number): CellDoor =>
  ({ a, b: 0xffff, at: { x, y, z: bottom + height / 2 }, normal: { x: 1, y: 0, z: 0 }, height, bottom, grounded: true });

/** The house: ROOM spans x 76.5..83.5, y 36.5..43.5. */
function house(opts: { shed?: boolean } = {}): CellGraph {
  const doors = new Map<number, CellDoor[]>([[ROOM, [door(ROOM, 76.5, 40, 2.5, 94), door(ROOM, 83.5, 40, 1.5, 95)]]]);
  const centers = new Map([[ROOM, { x: 80, y: 40, z: 95.5 }]]);
  if (opts.shed) { doors.set(SHED, [door(SHED, 60, 60, 2.5, 94)]); centers.set(SHED, { x: 62, y: 60, z: 95.5 }); }
  return { landblock: LB, doors, centers, complete: true } as CellGraph;
}
const WINDOW_SPOT = { x: 84.3, y: 40 };
const START = { x: 60, y: 40, z: 94 };
/** A goal 2.3 m from the window spot (in the room's east end), and one 7.3 m from it (by the west door). */
const NEAR_WINDOW = { x: 82, y: 40, z: 94 };

const reach = (at: { x: number; y: number; z: number }, range: number): UseReach => ({ at, range, radius: 0.1, height: 0.5, selfRadius: 0.48, selfHeight: 1.8 });
const routeTo = (g: CellGraph, goal: { x: number; y: number; z: number }, opts: RouteOptions) => findRouteViaOutside(g, OUT, START, ROOM, goal, { maxDrop: 0, ...opts });
/** The front door shut: what is left of the house's ways in. */
const SHUT = [{ x: 76.5, y: 40, z: 94 }];

describe('the window spot is limited by the target\'s use range', () => {
  const g = house({ shed: true });

  it('in range: the route ends on the spot', () => {
    expect(counterSpot(g, ROOM, NEAR_WINDOW)!.at.x).toBeCloseTo(WINDOW_SPOT.x, 3);
    const r = routeTo(g, NEAR_WINDOW, { closed: SHUT, useReach: reach(NEAR_WINDOW, 3) })!;
    expect(r.at(-1)).toMatchObject({ across: true });
    expect(r.at(-1)!.x).toBeCloseTo(WINDOW_SPOT.x, 3);
  });

  it('just out of range: no route, and no climb through the window either', () => {
    // Edge to edge: 2.3 m between the middles less the radii 0.48 and 0.1 is 1.72 m.
    expect(withinUseReach({ ...WINDOW_SPOT, z: 94 }, reach(NEAR_WINDOW, 1.73))).toBe(true);
    expect(withinUseReach({ ...WINDOW_SPOT, z: 94 }, reach(NEAR_WINDOW, 1.71))).toBe(false);
    expect(routeTo(g, NEAR_WINDOW, { closed: SHUT, useReach: reach(NEAR_WINDOW, 1.73) })!.at(-1)).toMatchObject({ across: true });
    expect(routeTo(g, NEAR_WINDOW, { closed: SHUT, useReach: reach(NEAR_WINDOW, 1.71) })).toBeNull();
  });

  it('unknown range: no spot', () => {
    expect(routeTo(g, NEAR_WINDOW, { closed: SHUT, useReach: null })).toBeNull();
  });

  it('refused, there is no climb through the window either: a house whose one door is shut', () => {
    // No shed here, so the pass after the spot has nothing but the window to go in by; with the range left unlimited it is there to take.
    const one = house();
    expect(routeTo(one, NEAR_WINDOW, { closed: SHUT })).not.toBeNull();
    expect(routeTo(one, NEAR_WINDOW, { closed: SHUT, useReach: reach(NEAR_WINDOW, 0.6) })).toBeNull();
    expect(routeTo(one, NEAR_WINDOW, { closed: SHUT, useReach: null })).toBeNull();
  });

  it('a house whose only way in is 1.6 m high is walked into, whatever the range: no door of this landblock is shut', () => {
    const low = house();
    low.doors.set(ROOM, [low.doors.get(ROOM)![1]]);
    for (const useReach of [undefined, null, reach(NEAR_WINDOW, 0.6), reach(NEAR_WINDOW, 30)]) {
      const r = routeTo(low, NEAR_WINDOW, { useReach })!;
      expect(r, String(useReach?.range ?? useReach)).not.toBeNull();
      expect(r.map((p) => p.x)).toContain(83.5);
      expect(r.at(-1)).toMatchObject({ x: NEAR_WINDOW.x });
      expect(r.some((p) => p.across)).toBe(false);
    }
  });

  it('a caller that passes no range (the route ribbon, a spawn ranking) is not limited: the spot, as before', () => {
    // A hall behind a door, the goal's room behind a 1.6 m portal off it, and a window in the hall.
    const HALL = 0xa9b40107, BACK = 0xa9b40108;
    const portal = (a: number, b: number): CellDoor => ({ a, b, at: { x: 90, y: 40, z: 94.8 }, normal: { x: 1, y: 0, z: 0 }, height: 1.6, bottom: 94 });
    const two: CellGraph = {
      landblock: LB, complete: true,
      doors: new Map([[HALL, [door(HALL, 76.5, 40, 2.5, 94), door(HALL, 83.5, 43, 1.5, 95), portal(HALL, BACK)]], [BACK, [portal(BACK, HALL)]]]),
      centers: new Map([[HALL, { x: 80, y: 40, z: 95.5 }], [BACK, { x: 93, y: 40, z: 95.5 }]]),
    } as CellGraph;
    const goal = { x: 93, y: 40, z: 94 };
    const hint = findRouteViaOutside(two, OUT, START, BACK, goal, { maxDrop: 0 })!;
    expect(hint.at(-1)).toMatchObject({ across: true });
    expect(findRouteViaOutside(two, OUT, START, BACK, goal, { maxDrop: 0, useReach: null })).toBeNull();
    expect(cellGraphLegDeps(two).route(OUT, START, BACK, goal)).toEqual(hint);
  });

  it('the range counts height, as the server\'s cylinder distance does', () => {
    const from = { x: 0, y: 0, z: 0 };
    // 3 m up: out, however near across the floor.
    expect(withinUseReach(from, reach({ x: 0.6, y: 0, z: 3 }, 0.6))).toBe(false);
    // 1.5 m up, inside your own height: the distance is between the bodies' radii, in three dimensions.
    expect(withinUseReach(from, reach({ x: 0.9, y: 0, z: 1.5 }, 1.2))).toBe(true);
    expect(withinUseReach(from, reach({ x: 0.9, y: 0, z: 1.5 }, 1.1))).toBe(false);
  });

  it('body-sized only (a doorway set aside): no spot even in range, and no climb through the window of a one-door house', () => {
    expect(routeTo(g, NEAR_WINDOW, { closed: SHUT, useReach: reach(NEAR_WINDOW, 30), bodyOnly: true })).toBeNull();
    expect(routeTo(house(), NEAR_WINDOW, { closed: SHUT, bodyOnly: true })).toBeNull();
    // With nothing shut both go in by the door.
    expect(routeTo(house(), NEAR_WINDOW, { bodyOnly: true })!.map((p) => p.x)).toContain(76.5);
  });
});

describe('the walk', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  /** The options as the host's route declares them: what the walk hands the planner. */
  type HostRouteOpts = NonNullable<Parameters<AgentHost['route']>[4]>;
  let plans: Array<{ closed: number; bodyOnly: boolean; useReach: boolean; reach: HostRouteOpts['useReach']; result: string }>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    plans = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;
  /** The house's walls: the west door is a gap a body walks through, the east window is wall to a body. */
  function walls(): void {
    host.wall = (x, y) => (inBand(x, 76.5, 0.3) && y > 36.2 && y < 43.8 && !inBand(y, 40, 0.9))
      || (inBand(x, 83.5, 0.3) && y > 36.2 && y < 43.8)
      || ((inBand(y, 36.5, 0.3) || inBand(y, 43.5, 0.3)) && x > 76.2 && x < 83.8);
  }
  function realRoute(g: CellGraph): void {
    host.route = ((fc: number, from: { x: number; y: number; z: number }, tc: number, to: { x: number; y: number; z: number }, o: RouteOptions) => {
      const r = findRouteViaOutside(g, fc, from, tc, to, o);
      const given: HostRouteOpts = o;
      plans.push({ closed: o.closed?.length ?? 0, bodyOnly: !!given.bodyOnly, useReach: !!given.useReach, reach: given.useReach, result: r ? (r.at(-1)!.across ? 'window' : r.some((p) => p.x === 76.5) ? 'door' : 'other') : 'none' });
      return r;
    }) as unknown as typeof host.route;
  }
  /** Indoors the goal stands; you start outside, west of the house. */
  function setup(goal: Partial<AgentHostObject> & { name: string }): void {
    walls();
    host.me.cell = OUT; host.me.x = START.x; host.me.y = START.y;
    host.add({ guid: 0x7a9b4001, cell: ROOM, radius: 0.1, height: 0.5, ...NEAR_WINDOW, ...goal });
  }
  /** The leg's capped first search finds nothing (as the live one did at 700 points); every other search runs. */
  function capFirstSearch(most = Infinity): { capped: number; full: number } {
    const n = { capped: 0, full: 0 };
    const step = PathSearch.prototype.step;
    const seen = new WeakSet<PathSearch>();
    const cut = new WeakSet<PathSearch>();
    vi.spyOn(PathSearch.prototype, 'step').mockImplementation(function (this: PathSearch, ...a: Parameters<PathSearch['step']>) {
      const max = (this as unknown as { maxNodes: number }).maxNodes;
      if (!seen.has(this)) { seen.add(this); if (max === AgentApi.LEG_SEARCH_POINTS) { if (n.capped++ < most) cut.add(this); } else if (max === 4000) n.full++; }
      if (cut.has(this)) return { status: 'none', expanded: AgentApi.LEG_SEARCH_POINTS + 1, nearest: null, boxed: false, enclosed: false, area: 0 };
      return step.apply(this, a);
    });
    return n;
  }
  const walk = async (name: string, ms = 120_000): Promise<{ ok: boolean; message: string }> => {
    const p = api.walkTo(name, { within: 1.2, timeoutMs: ms });
    run(api, host, ms);
    return p;
  };
  const said = (re: RegExp): number => lines.filter((l) => re.test(l)).length;

  it('a door whose first search hits the cap, a window near the goal but out of range: the door is kept, searched wider, and the walk arrives', async () => {
    const g = house({ shed: true });
    realRoute(g);
    setup({ name: 'Acid Axe', itemType: 0x1, useRadius: 0.6 });
    // A screen across the straight way to the doorstep, so the leg is searched rather than walked straight.
    const house_ = host.wall!;
    host.wall = (x, y) => house_(x, y) || (inBand(x, 68, 0.3) && inBand(y, 40, 3));
    const n = capFirstSearch();
    const r = await walk('Acid Axe');
    expect(r.ok, lines.join('\n')).toBe(true);
    expect(r.message).not.toMatch(/at the counter/);
    expect(n.capped).toBeGreaterThanOrEqual(1);
    // Which path ran: set aside, the body-only re-plan with nothing left (so no window), then the door's own wider search.
    expect(said(/left out for now, searched again if no other route is left\); no other doorway route/)).toBeGreaterThanOrEqual(1);
    expect(said(/no way inside the search box; searching wider/)).toBeGreaterThanOrEqual(1);
    const aside = plans.findIndex((p) => p.closed === 1);
    expect(plans[aside]).toMatchObject({ bodyOnly: true, result: 'none' });
    expect(plans.some((p) => p.result === 'window')).toBe(false);
    expect(host.me.x).toBeGreaterThan(76.5);
  });

  it('a window spot in range is not taken either while the door is only set aside', async () => {
    realRoute(house({ shed: true }));
    setup({ name: 'Acid Axe', itemType: 0x1, useRadius: 20 });
    const house_ = host.wall!;
    host.wall = (x, y) => house_(x, y) || (inBand(x, 68, 0.3) && inBand(y, 40, 3));
    capFirstSearch();
    const r = await walk('Acid Axe');
    expect(r.ok, lines.join('\n')).toBe(true);
    expect(said(/no way inside the search box; searching wider/)).toBeGreaterThanOrEqual(1);
    expect(plans.some((p) => p.result === 'window')).toBe(false);
  });

  it('two doorways set aside: the first is given back and searched in full before the window spot', async () => {
    const g = house({ shed: true });
    g.doors.get(ROOM)!.push({ a: ROOM, b: 0xffff, at: { x: 80, y: 36.5, z: 95.25 }, normal: { x: 0, y: 1, z: 0 }, height: 2.5, bottom: 94, grounded: true });
    realRoute(g);
    setup({ name: 'Acid Axe', itemType: 0x1, useRadius: 20 });
    // The house with its south doorway open too, and screens across the straight ways.
    host.wall = (x, y) => (inBand(x, 76.5, 0.3) && y > 36.2 && y < 43.8 && !inBand(y, 40, 0.9))
      || (inBand(x, 83.5, 0.3) && y > 36.2 && y < 43.8) || (inBand(y, 43.5, 0.3) && x > 76.2 && x < 83.8)
      || (inBand(y, 36.5, 0.3) && x > 76.2 && x < 83.8 && !inBand(x, 80, 0.9))
      || (inBand(x, 68, 0.3) && inBand(y, 40, 3));
    const n = capFirstSearch();
    const r = await walk('Acid Axe');
    expect(r.ok, lines.join('\n')).toBe(true);
    expect(n.capped).toBeGreaterThanOrEqual(2);
    expect(said(/1 doorway\(s\) left out on a capped search alone searched again in full, \d+ doorway/)).toBeGreaterThanOrEqual(1);
    expect(plans.some((p) => p.result === 'window')).toBe(false);
  });

  /** No door into the goal's room at all: the window is the only way, as with a shopkeeper's booth. */
  const booth = (): CellGraph => {
    const g = house({ shed: true });
    g.doors.set(ROOM, [g.doors.get(ROOM)![1]]);
    return g;
  };
  for (const [what, extra] of [['an NPC', { itemType: 0x10, objectDescFlags: 0x200 }], ['an item on the ground', { itemType: 0x1 }]] as const) {
    it(`${what} within its use range of the window spot: the walk stands there and says so`, async () => {
      realRoute(booth());
      setup({ name: 'Thing', useRadius: 3, ...extra });
      const r = await walk('Thing', 30_000);
      expect(r.ok, lines.join('\n')).toBe(true);
      expect(r.message).toMatch(/^arrived at the counter/);
      expect(withinUseReach(host.me, reach(NEAR_WINDOW, 3))).toBe(true);
      expect(host.me.x).toBeGreaterThan(83.5);
    });

    it(`${what} out of range of the window spot: it is no route`, async () => {
      realRoute(booth());
      setup({ name: 'Thing', useRadius: 0.6, ...extra });
      const r = await walk('Thing', 30_000);
      expect(r.message).not.toMatch(/at the counter/);
      expect(plans.length).toBeGreaterThan(0);
      expect(plans.some((p) => p.useReach)).toBe(true);
      expect(plans.some((p) => p.result === 'window')).toBe(false);
    });
  }

  it('an object the host gives no use radius for: unknown range, no spot', async () => {
    realRoute(booth());
    setup({ name: 'Thing', itemType: 0x1 });
    const r = await walk('Thing', 30_000);
    expect(r.message).not.toMatch(/at the counter/);
    expect(plans.some((p) => p.useReach || p.result === 'window')).toBe(false);
    // Unknown is said to the planner as null, not left out: left out, it would not limit the spot.
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.every((p) => p.reach === null)).toBe(true);
  });

  it('a map point takes the range of an object in view standing on it, and none when nothing stands there', () => {
    setup({ name: 'Thing', itemType: 0x1, useRadius: 3 });
    const of = (x: number): UseReach | null => (api as unknown as { useReachOf(o: AgentHostObject): UseReach | null }).useReachOf({ guid: 0, name: 'point', itemType: 0, objectDescFlags: 0, cell: ROOM, x, y: 40, z: 94 });
    expect(of(82.4)).toMatchObject({ range: 3, radius: 0.1, height: 0.5 });
    expect(of(79)).toBeNull();
    // The same spot a storey up or down is not where the object stands.
    host.objs.get(0x7a9b4001)!.z = 100;
    expect(of(82.4)).toBeNull();
  });

  it('near the spot but out of range there is not "arrived at the counter"', async () => {
    host.me.x = 80; host.me.y = 38;
    host.add({ guid: 0x7a9b4001, name: 'Renald', itemType: 0x10, cell: ROOM, x: 80, y: 41, z: 94, radius: 0.3, height: 1.8, useRadius: 1 });
    host.route = () => [{ x: 80, y: 38.6, z: 94, across: true }] as never;
    const p = api.walkTo('Renald', { within: 0.5, timeoutMs: 20_000 });
    run(api, host, 25_000);
    expect((await p).message).not.toMatch(/at the counter/);
  });

  it('a target that goes out of view during the walk is still judged by its use range', async () => {
    realRoute(booth());
    setup({ name: 'Keeper', itemType: 0x10, objectDescFlags: 0x200, useRadius: 3 });
    api.tick();
    api.look();
    const p = api.walkTo(0x7a9b4001, { within: 1.2, timeoutMs: 10_000 });
    // Released out of range as the walk sets off (world/ObjectMaint.ts), then deleted.
    host.objs.get(0x7a9b4001)!.lost = true;
    host.objs.delete(0x7a9b4001);
    run(api, host, 12_000);
    await p;
    expect(plans[0], lines.join('\n')).toMatchObject({ useReach: true, result: 'window' });
  });

  it('a walk that ends at the spot never drops it as passed: it is walked until the target is in range', async () => {
    // Already within the 0.3 m at which a doorway point counts as passed, and still a little out of range.
    host.me.x = 80; host.me.y = 38.45;
    // In range only within a few centimetres of the spot (2.4 m between the middles, less 0.3 and 0.48).
    host.add({ guid: 0x7a9b4001, name: 'Keeper', itemType: 0x10, cell: ROOM, x: 80, y: 41, z: 94, radius: 0.3, height: 1.8, useRadius: 1.65 });
    host.wall = (x, y) => inBand(y, 39.5, 0.2) && inBand(x, 80, 3); // the counter
    // The route is given once: a walk that dropped the spot could not get it back from a re-plan.
    let given = false;
    host.route = () => { const r = given ? null : [{ x: 80, y: 38.6, z: 94, across: true }]; given = true; return r as never; };
    const p = api.walkTo('Keeper', { within: 0.5, timeoutMs: 20_000 });
    run(api, host, 25_000);
    expect((await p).message, lines.join('\n')).toMatch(/^arrived at the counter/);
  });

  /** A spot walled in on every side: no search gets into it. */
  const ring = (x: number, y: number, cx: number, cy: number): boolean => { const d = Math.max(Math.abs(x - cx), Math.abs(y - cy)); return d > 0.6 && d < 1.2; };
  type Pt = { x: number; y: number; z: number };
  type Shut = Array<{ x: number; y: number }>;
  const shutAt = (closed: Shut | undefined, x: number, y: number): boolean => !!closed?.some((c) => Math.hypot(c.x - x, c.y - y) < 0.5);

  it('the loop guard tells a doorway over the one left out from the same doorway', async () => {
    host.me.x = 60; host.me.y = 40;
    host.add({ guid: 0x7a9b4001, name: 'Thing', cell: ROOM, ...NEAR_WINDOW });
    host.wall = (x, y) => ring(x, y, 72, 40) || ring(x, y, NEAR_WINDOW.x, NEAR_WINDOW.y);
    host.route = ((_fc: number, _f: unknown, _tc: number, to: Pt, o: { closed?: Array<Pt> }) =>
      [{ x: 72, y: 40, z: o.closed?.length ? 100 : 94 }, to]) as unknown as typeof host.route;
    void api.walkTo('Thing', { within: 1.2, timeoutMs: 30_000 });
    run(api, host, 20_000);
    expect(said(/walk: no way into the doorway at .*routing round it, 1 doorway/), lines.join('\n')).toBeGreaterThanOrEqual(1);
  });

  it('the plan that asks whether a lever door blocks the way does not count a doorway only set aside as shut', async () => {
    host.me.x = 60; host.me.y = 40;
    host.add({ guid: 0x8000004b, name: 'Thing', cell: ROOM, ...NEAR_WINDOW });
    // Doorway A (walled in, its capped search finds nothing) is set aside; the way round is doorway B, with a door in it
    // that refuses a Use as a lever door does.
    const A = { x: 72, y: 40 }, B = { x: 66, y: 46 };
    host.add({ guid: 0x70000001, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: B.x, y: B.y + 0.6 });
    host.wall = (x, y) => ring(x, y, A.x, A.y);
    const asked: Shut[] = [];
    host.route = ((_fc: number, _f: unknown, _tc: number, to: Pt, o: { closed?: Array<Pt> }) => {
      asked.push(o.closed ?? []);
      if (!shutAt(o.closed, A.x, A.y)) return [{ ...A, z: 94 }, to];
      return shutAt(o.closed, B.x, B.y + 0.6) ? null : [{ ...B, z: 94 }, to];
    }) as unknown as typeof host.route;
    capFirstSearch();
    const use = host.use;
    host.use = (g: number) => { if (g === 0x70000001) api.pushChat("You can't open or close this Door that way", 0x1a); return use(g); };
    void api.walkTo('Thing', { within: 1.2, timeoutMs: 60_000 });
    run(api, host, 30_000);
    const query = asked.find((c) => shutAt(c, B.x, B.y + 0.6));
    expect(query, lines.join('\n')).toBeDefined();
    expect(shutAt(query, A.x, A.y)).toBe(false);
  });

  it('a set-aside doorway the body then stands in is no longer set aside: the next plan is not limited to body-sized ways', async () => {
    host.me.x = 60; host.me.y = 40;
    host.add({ guid: 0x8000004b, name: 'Thing', cell: ROOM, ...NEAR_WINDOW });
    // Doorway A a metre off behind a thin screen; the way round is doorway B, and the body is held still, so the walk stalls
    // on the way to B where it stands, at A.
    const A = { x: 61.2, y: 40 }, B = { x: 60, y: 46 };
    host.wall = (x, y) => inBand(x, 60.7, 0.15) && inBand(y, 40, 1);
    host.physics = () => {};
    const asked: Array<{ closed: Shut; bodyOnly: boolean; at: number }> = [];
    host.route = ((_fc: number, _f: unknown, _tc: number, to: Pt, o: { closed?: Array<Pt>; bodyOnly?: boolean }) => {
      asked.push({ closed: o.closed ?? [], bodyOnly: !!o.bodyOnly, at: lines.length });
      return [{ ...(shutAt(o.closed, A.x, A.y) ? B : A), z: 94 }, to];
    }) as unknown as typeof host.route;
    capFirstSearch(1);
    void api.walkTo('Thing', { within: 1.2, timeoutMs: 60_000 });
    run(api, host, 30_000);
    const i = lines.findIndex((l) => /you stand in it now/.test(l));
    expect(i, lines.join('\n')).toBeGreaterThanOrEqual(0);
    expect(asked.find((a) => a.bodyOnly), 'control: A was set aside, and planned body-only').toBeDefined();
    // The plan made for that line is the last one asked before it.
    expect(asked.filter((a) => a.at <= i).at(-1)).toMatchObject({ closed: [], bodyOnly: false });
  });

  it('a re-plan that keeps returning the spot just set aside ends the walk\'s re-planning (no ten-a-second loop)', async () => {
    host.me.cell = OUT; host.me.x = 60; host.me.y = 40;
    host.add({ guid: 0x7a9b4001, name: 'Thing', cell: ROOM, ...NEAR_WINDOW });
    // A spot walled in on every side, and a planner that answers with it whatever is shut.
    const ring = (x: number, y: number, cx: number, r0: number, r1: number): boolean => Math.max(Math.abs(x - cx), Math.abs(y - 40)) > r0 && Math.max(Math.abs(x - cx), Math.abs(y - 40)) < r1;
    host.wall = (x, y) => ring(x, y, 72, 0.8, 1.4) || ring(x, y, NEAR_WINDOW.x, 2, 2.8); // the goal too: no way but the planner's
    let calls = 0;
    host.route = () => { calls++; return [{ x: 72, y: 40, z: 94, across: true }] as never; };
    const p = api.walkTo('Thing', { within: 1.2, timeoutMs: 30_000 });
    run(api, host, 35_000);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(said(/the re-plan starts with the doorway at .*already left out/)).toBeGreaterThan(0);
    expect(said(/walk: no way into the doorway/)).toBeLessThan(10);
    expect(calls).toBeLessThan(40);
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the failing walk on the dats (landblock 0x8493)', () => {
  const BX = 0x84, BY = 0x93, OX = BX * 192, OY = BY * 192;
  const HOUSE_LB = 0x84930000;
  const AXE = { guid: 0x78493009, name: 'Acid Axe', itemType: 0x1, cell: 0x84930113, x: 156.642, y: 137.126, z: 223.205, useRadius: 0.6 };
  /** The house's doors (world DB landblock_instance of weenie 1148; landcell 0x36), shut. */
  const DOORS = [
    { guid: 0x78493002, x: 177.511, y: 135.946, w: -0.707107, qz: 0.707107 },
    { guid: 0x78493003, x: 167.157, y: 137.375, w: 0.707107, qz: 0.707107 },
    { guid: 0x78493004, x: 157.157, y: 129.625, w: 0.707107, qz: 0.707107 },
    { guid: 0x78493005, x: 149.632, y: 129.625, w: 0.707107, qz: -0.707107 },
  ];
  const SHUT_STATE = 0x10008, OPEN_STATE = 0x1000c;
  let graph: CellGraph;
  let makeHost: () => FakeHost;

  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const { DungeonCollision } = await import('../packages/renderer/src/world/DungeonCollision.ts');
    const { outdoorGroundY } = await import('../packages/renderer/src/world/outdoorGround.ts');
    const { stepPlayerMovement } = await import('../packages/renderer/src/player/OutdoorMovement.ts');
    graph = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), HOUSE_LB);
    const factory = await buildLandblockWorld(BX, BY, {
      interiors: true,
      blockers: DOORS.map((d) => ({ guid: d.guid, worldX: OX + d.x, worldY: 224, worldZ: OY + d.y, collisionRadius: 0, setupId: 0x0200037e, quat: { w: d.w, x: 0, y: 0, z: d.qz }, scale: 1, physicsState: SHUT_STATE })),
    });
    makeHost = () => {
      let host!: FakeHost;
      const stateOf = (guid: number): number | undefined => host.objs.get(guid)?.physicsState;
      const world = (slide: { slidingNormal: unknown }) => {
        const base = factory(slide as never, stateOf);
        const dc = base.outdoorCollision as InstanceType<typeof DungeonCollision>;
        const groundAt = (x: number, z: number, y: number) => outdoorGroundY({ terrainHeight: (a, b) => base.terrain.getHeightAt(a, b), floorHeight: (a, b, f) => dc.getFloorHeight(a, b, f), cellAt: (a, b, f) => dc.findCellContaining(a, b, f + dc.lowerSphereHeight) }, x, z, y);
        return { services: { ...base, groundAt }, groundAt };
      };
      // main.ts navProbe: a fresh sliding normal per probe.
      const probe: NavProbe = (from, to) => {
        const { services, groundAt } = world({ slidingNormal: null });
        const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 0.15));
        let x = from.x, z = from.y, floorY = from.z;
        for (let i = 1; i <= n; i++) {
          const tx = from.x + ((to.x - from.x) * i) / n, tz = from.y + ((to.y - from.y) * i) / n;
          const st = stepPlayerMovement({ x, z, floorY, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null }, tx - x, tz - z, 1 / 30, services);
          const g = groundAt(st.x, st.z, floorY + 0.6);
          if (g === null || g === undefined || floorY - g > services.stepDownHeight + 0.05) break;
          const moved = Math.hypot(st.x - x, st.z - z);
          x = st.x; z = st.z; floorY = g;
          if (moved < 0.01) break;
        }
        return { x, y: z, z: floorY } as NavPoint;
      };
      const slide = { slidingNormal: null };
      class HouseHost extends FakeHost {
        override physics(dtMs: number): void {
          const dirs: Array<[string, number]> = [['KeyW', 0], ['KeyS', Math.PI], ['KeyZ', Math.PI / 2], ['KeyC', -Math.PI / 2]];
          const held = dirs.filter(([k]) => this.keys.has(k));
          if (!held.length) return;
          const speed = this.keys.has('ShiftLeft') ? 3.12 : 4;
          for (let t = 0; t < dtMs / 1000 - 1e-9; t += 1 / 30) {
            for (const [, turn] of held) {
              const yaw = this.me.yaw + turn;
              const x = OX + this.me.x, y = OY + this.me.y, z = this.me.z;
              const { services, groundAt } = world(slide);
              const st = stepPlayerMovement({ x, z: y, floorY: z, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null }, -Math.sin(yaw) * speed / 30, -Math.cos(yaw) * speed / 30, 1 / 30, services);
              const g = groundAt(st.x, st.z, z + 0.6);
              if (g === null || g === undefined || z - g > 0.65) continue;
              this.me.x = st.x - OX; this.me.y = st.z - OY; this.me.z = g;
            }
          }
        }
        override get navProbe(): NavProbe { return probe; }
      }
      host = new HouseHost();
      host.wall = null;
      host.me.cell = 0x8493002f; host.me.x = 25479.5 - OX; host.me.y = 28379.1 - OY; host.me.z = 224;
      host.route = ((fc: number, from: { x: number; y: number; z: number }, tc: number, to: { x: number; y: number; z: number }, o: RouteOptions) => findRouteViaOutside(graph, fc, from, tc, to, o)) as unknown as typeof host.route;
      host.add(AXE);
      for (const d of DOORS) host.add({ guid: d.guid, name: 'Door', objectDescFlags: 0x1000, physicsState: SHUT_STATE, useRadius: 2, cell: HOUSE_LB | 0x36, x: d.x, y: d.y, z: 224 });
      const use = host.use;
      host.use = (g: number) => { const o = host.objs.get(g); if (o?.name === 'Door') o.physicsState = OPEN_STATE; return use(g); };
      return host;
    };
  }, 180_000);

  it('walks in to the axe with no help', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    let host!: FakeHost;
    let t0 = 0;
    const log = vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(`${((host.t - t0) / 1000).toFixed(1)} ${String(m)}`); });
    try {
      host = makeHost();
      t0 = host.t;
      const api = new AgentApi(host);
      let done: { ok: boolean; message: string } | null = null;
      void api.walkTo(AXE.guid, { timeoutMs: 120_000 }).then((r) => { done = r; });
      let still = 0, longest = 0, run_ = 0, took = 0;
      for (let i = 0; i < 1300 && !done; i++) {
        const before = { x: host.me.x, y: host.me.y };
        run(api, host, 100);
        await Promise.resolve(); await Promise.resolve();
        took = host.t - t0;
        if (Math.hypot(host.me.x - before.x, host.me.y - before.y) < 0.02) { still += 100; run_ += 100; longest = Math.max(longest, run_); } else run_ = 0;
      }
      const r = done as unknown as { ok: boolean; message: string } | null;
      process.stdout.write(`[window-range] 0x8493 walk: ${r ? (r.ok ? 'arrived' : 'failed') : 'unfinished'} after ${(took / 1000).toFixed(1)} s simulated, standing still ${(still / 1000).toFixed(1)} s in all, ${(longest / 1000).toFixed(1)} s at most; ended at (${(OX + host.me.x).toFixed(1)}, ${(OY + host.me.y).toFixed(1)}, z ${host.me.z.toFixed(2)}): ${r?.message ?? ''}\n`);
      process.stdout.write(lines.filter((l) => /doorway|search (none|stopped)|re-plan|Door/.test(l)).slice(0, 25).map((l) => l.slice(0, 260)).join('\n') + '\n');
      expect(r?.ok, lines.slice(-60).join('\n')).toBe(true);
      expect(r!.message).not.toMatch(/at the counter/);
      expect(Math.hypot(host.me.x - AXE.x, host.me.y - AXE.y)).toBeLessThan(3);
      expect(took).toBeLessThan(60_000);
      expect(longest).toBeLessThan(10_000);
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  }, 300_000);
});
