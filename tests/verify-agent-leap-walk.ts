/**
 * AGENT.leap-advances-route, the walker's side (AgentApi.walkTo), no DATs: flat floors over a pit, a route that leaps it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const DUNGEON = 0xa9b40100;
type Rect = [number, number, number, number]; // x0 x1 y0 y1
type Point = { x: number; y: number; z: number; leap?: number };

let host: FakeHost;
let api: AgentApi;
let lines: string[];
beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  host = new FakeHost();
  api = new AgentApi(host);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Floors at height 0 in `rects`, a pit 30 m deep elsewhere; you at (45, 50), the goal an object, the route the host's. */
function world(rects: Rect[], route: Point[], goal = { x: 70, y: 50 }): void {
  host.floors = (x, y) => (rects.some((r) => x >= r[0] && x <= r[1] && y >= r[2] && y <= r[3]) ? [0] : [-30]);
  Object.assign(host.me, { cell: DUNGEON + 0x21, x: 45, y: 50, z: 0 });
  host.add({ guid: 0x800000c0, name: 'Far Post', cell: DUNGEON + 0x22, x: goal.x, y: goal.y, z: 0 });
  host.routeTo = route;
  // As the real planner does with a doorway shut: a route leaping to it is no route.
  host.route = ((_from: number, _f: unknown, _to: number, to: { x: number; y: number; z: number }, opts?: { closed?: Array<{ x: number; y: number }> }) =>
    (opts?.closed?.some((c) => route.some((p) => p.leap !== undefined && Math.hypot(c.x - p.x, c.y - p.y) < 1)) ? null : [...route, to])) as FakeHost['route'];
}
const NEAR: Rect = [40, 50, 48, 52];
const FAR: Rect = [53, 72, 47, 53];
/** The route over the 3 m gap: the leap's far side, then two points aside that a landing takes a straight way past. */
const JOG: Point[] = [{ x: 53.5, y: 50, z: 0, leap: 3 }, { x: 58, y: 52.8, z: 0 }, { x: 62, y: 52.8, z: 0 }, { x: 66, y: 50, z: 0 }];
/** A near side that is one spot: the only take-off there is. */
const PILLAR: Rect = [44.8, 45.2, 49.8, 50.2];
const PILLAR_ROUTE: Point[] = [{ x: 49.5, y: 50, z: 0, leap: 2.8 }, { x: 60, y: 50, z: 0 }, { x: 66, y: 50, z: 0 }];
const PAST_PILLAR: Rect = [48, 72, 47, 53];

/** A stepping stone in a 7.5 m gap: no jump crosses it, two do. */
const STONE: Rect = [52.5, 55, 48, 52];
const STONE_WORLD: Rect[] = [NEAR, STONE, [57.5, 72, 47, 53]];
const STONE_ROUTE: Point[] = [{ x: 59, y: 50, z: 0, leap: 7.5 }, { x: 66, y: 50, z: 0 }];

const goWalking = (opts: { stayWith?: string; giveUp?: () => string | null; progress?: { tierStarts: number; routeLeftM: number | null; routeEpoch: number } } = {}) => api.walkTo('Far Post', { within: 1.5, timeoutMs: 300_000, ...opts });
/** The walk run to its end, and the body's furthest aside (y) once across the gap. */
async function walk(ms = 90_000, opts: Parameters<typeof goWalking>[0] = {}) {
  const p = goWalking(opts);
  let aside = 0;
  for (let t = 0; t < ms; t += 100) { run(api, host, 100); if (host.me.x > 53 && host.me.z === 0) aside = Math.max(aside, host.me.y); }
  return { ...(await p), aside };
}
const said = (re: RegExp): string[] => lines.filter((l) => re.test(l));
/** While a take-off is being checked (a search found one, not refused yet), the jump your legs give is a feeble one. */
function feebleAtTakeoff(refusals: number, when: () => boolean = () => true): void {
  const real = Object.getOwnPropertyDescriptor(FakeHost.prototype, 'jumpLaunch')!.get!;
  Object.defineProperty(host, 'jumpLaunch', {
    configurable: true,
    get() {
      const launch = real.call(host) as NonNullable<FakeHost['jumpLaunch']>;
      const refused = said(/does not hold from where you stand/).length;
      const checking = said(/walk search found/).length > refused && refused < refusals && when();
      return checking ? (power: number, walkPace: boolean) => ({ ...launch(power, walkPace), up: 0.5 }) : launch;
    },
  });
}

describe('walkTo across a route leap', () => {
  it('jumps once and walks on from where the landing took the route, never back to a point flown past', async () => {
    world([NEAR, FAR], JOG);
    const r = await walk();
    expect(r).toMatchObject({ ok: true });
    expect(host.launches.length).toBe(1);
    expect(said(/the leap took the route on; [1-9]/)).toHaveLength(1);
    expect(r.aside).toBeLessThan(51);
  });

  it('a stepping stone in the gap: nothing jumps straight across, so the search with hops crosses it, before any step aside', async () => {
    world(STONE_WORLD, STONE_ROUTE);
    const progress = { tierStarts: 0, routeLeftM: null, routeEpoch: 0 };
    let before = 0, after: number | null = null;
    const r = await walk(90_000, {
      progress,
      giveUp: () => {
        if (!said(/hops on the way/).length) before = progress.tierStarts;
        else after ??= progress.tierStarts;
        return null;
      },
    });
    expect(said(/hops on the way/)).toHaveLength(1);
    // The hops do it: not the step-aside tries, not the wide search straight for the goal.
    expect(said(/a step aside/)).toHaveLength(0);
    expect(said(/searching wide/)).toHaveLength(0);
    expect(r).toMatchObject({ ok: true });
    expect(host.launches.length).toBe(2);
    // A rung of its own to the caller's give-up window.
    expect(after).toBe(before + 1);
  });

  it('the jump across refused from the stone: the walk says so with you standing on it, and the next walk goes on', async () => {
    world(STONE_WORLD, STONE_ROUTE);
    feebleAtTakeoff(Infinity, () => host.me.x > STONE[0]);
    const r = await walk(200_000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/did not hold from where you stood/);
    expect(r.message).not.toMatch(/lifestone/);
    expect(host.launches.length).toBe(1);
    expect(host.me.z).toBe(0);
    expect(host.me.x).toBeGreaterThanOrEqual(STONE[0]);
    expect(host.me.x).toBeLessThanOrEqual(STONE[1]);
    expect(host.me.health).toEqual({ current: 50, max: 50 });
    // A new walk has no refusals of its own: with your legs as they are, it goes on from the stone.
    delete (host as { jumpLaunch?: unknown }).jumpLaunch;
    expect(await walk()).toMatchObject({ ok: true });
  });

  it('a landing 3 m past the planned touchdown counts by where the body came to rest', async () => {
    world([NEAR, FAR], JOG);
    host.onLaunch = () => { host.me.x += 3; };
    const r = await walk();
    expect(r).toMatchObject({ ok: true });
    expect(said(/landed off the plan/)).toHaveLength(0);
    expect(said(/the leap took the route on/)).toHaveLength(1);
  });

  it('a take-off refused once is not left out: the only one there is, it is taken again and jumped', async () => {
    world([PILLAR, PAST_PILLAR], PILLAR_ROUTE);
    feebleAtTakeoff(1);
    const r = await walk();
    expect(said(/does not hold/)).toHaveLength(1);
    expect(r).toMatchObject({ ok: true });
    expect(host.launches.length).toBe(1);
  });

  it('refused twice the take-off is left out: the walk ends saying so, not closed in, and remembers the leap briefly', async () => {
    // The goal on an island no jump reaches, so the wide search finds nothing either.
    world([PILLAR, PAST_PILLAR, [90, 92, 49, 51]], PILLAR_ROUTE, { x: 91, y: 50 });
    feebleAtTakeoff(Infinity);
    const r = await walk(200_000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/the take-off of the 2\.8 m leap did not hold from where you stood 2 times/);
    expect(r.message).not.toMatch(/closed in|lifestone/);
    expect(said(/searching wide straight/)).toHaveLength(1);
    expect(host.launches.length).toBe(0);
    expect(said(/does not hold/)).toHaveLength(2);
    expect(said(/hops on the way/)).toHaveLength(1);
    const remembered = said(/remembering the 2.8 m leap/);
    expect(remembered.length).toBeGreaterThan(0);
    expect(remembered.filter((l) => !l.includes('for 1 min'))).toEqual([]);
  });

  it('a refusal at one leap does not shorten the memory of a later one that has no jump at all', async () => {
    world([NEAR, [53, 62, 47, 53], [85, 100, 47, 53]], [{ x: 54.5, y: 50, z: 0, leap: 3 }, { x: 60, y: 50, z: 0 }, { x: 86, y: 50, z: 0, leap: 23 }], { x: 92, y: 50 });
    feebleAtTakeoff(1);
    const r = await walk(60_000, { giveUp: () => (said(/hops on the way/).length ? 'enough' : null) });
    expect(r.ok).toBe(false);
    expect(said(/does not hold/)).toHaveLength(1);
    expect(host.launches.length).toBe(1);
    expect(said(/remembering the 23.0 m leap/)).toEqual([expect.stringContaining('for 5 min')]);
  });

  it('a walk that fails past a leap it did jump does not end for that leap\'s earlier refusal', async () => {
    world([NEAR, [53, 62, 47, 53], [85, 100, 47, 53]], [{ x: 54.5, y: 50, z: 0, leap: 3 }, { x: 60, y: 50, z: 0 }, { x: 86, y: 50, z: 0, leap: 23 }], { x: 92, y: 50 });
    feebleAtTakeoff(1);
    const r = await walk(200_000);
    expect(said(/does not hold/)).toHaveLength(1);
    expect(host.launches.length).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.message).not.toMatch(/did not hold/);
    expect(said(/remembering the 3.0 m leap/)).toHaveLength(0);
  });

  /** A near side too narrow to step aside on: a search that fails from it finds the floor closed in. */
  const LEDGE: Rect = [40, 50, 49.8, 50.2];
  const HOP_ROUTE: Point[] = [{ x: 59, y: 50, z: 0, leap: 7.5 }, { x: 66, y: 50, z: 0 }];

  it('a stone 2 m down you cannot climb out of: the wide search has its turn before anything says closed in', async () => {
    world([LEDGE], HOP_ROUTE);
    host.floors = (x, y) => (x <= LEDGE[1] && y >= LEDGE[2] && y <= LEDGE[3] && x >= LEDGE[0] ? [0] : x >= 52.5 && x <= 55 && y >= 48 && y <= 52 ? [-2] : x >= 57.5 && x <= 72 && y >= 47 && y <= 53 ? [0] : [-30]);
    Object.assign(host.me, { x: 45, y: 50, z: 0 });
    const r = await walk(200_000);
    expect(said(/searching wide straight/)).toHaveLength(1);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/the only doorway route there leaps/);
    expect(said(/remembering the 7.5 m leap/)).toHaveLength(1);
  });

  it('a first hop that comes down back on the near side is searched for once more, and crosses', async () => {
    world([LEDGE, STONE, [57.5, 72, 47, 53]], HOP_ROUTE);
    let launched = 0;
    host.onLaunch = () => { if (!launched++) { host.airborne!.vx = 0; host.airborne!.vy = 0; host.me.x -= 2; } };
    const r = await walk(200_000);
    expect(said(/hops on the way/)).toHaveLength(2);
    expect(r).toMatchObject({ ok: true });
    expect(host.launches.length).toBe(3);
  });

  it('hops that keep coming down on the near side get that one more search and no other', async () => {
    world([LEDGE, STONE, [57.5, 72, 47, 53]], HOP_ROUTE);
    host.onLaunch = () => { host.airborne!.vx = 0; host.airborne!.vy = 0; host.me.x -= 2; };
    const r = await walk(200_000);
    expect(r.ok).toBe(false);
    expect(said(/hops on the way/)).toHaveLength(2);
  });

  it('refused once, then jumped down a floor into a dead end: closed in, not the old refusal', async () => {
    world([NEAR], [{ x: 54.5, y: 50, z: -2, leap: 3 }, { x: 66, y: 50, z: 0 }]);
    host.floors = (x, y) => (x >= NEAR[0] && x <= NEAR[1] && y >= NEAR[2] && y <= NEAR[3] ? [0] : x >= 53 && x <= 57 && y >= 47 && y <= 53 ? [-2] : [-30]);
    feebleAtTakeoff(1);
    const r = await walk(200_000);
    expect(said(/does not hold/)).toHaveLength(1);
    expect(host.launches.length).toBe(1);
    expect(r.message).toMatch(/closed in.*lifestone/);
    expect(r.message).not.toMatch(/did not hold/);
    expect(said(/remembering the 3.0 m leap/)).toHaveLength(0);
  });

  it('refused once, then a jump that misses into a closed pocket: closed in, with the way out advised', async () => {
    world([NEAR, FAR, [48, 58, 60, 64]], JOG);
    feebleAtTakeoff(1);
    host.onLaunch = () => { host.me.y += 12; };
    const r = await walk(200_000);
    expect(said(/does not hold/)).toHaveLength(1);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/closed in.*lifestone/);
    expect(r.message).not.toMatch(/did not hold/);
  });

  it('take-offs that never hold, with room to try others: nothing is jumped and the walk gives up at its limit', async () => {
    world([NEAR, FAR], JOG);
    feebleAtTakeoff(Infinity);
    const r = await walk(200_000);
    expect(host.launches.length).toBe(0);
    expect(r).toMatchObject({ ok: false });
    expect(said(/does not hold/)).toHaveLength(AgentApi.LEAP_REFUSALS_MAX);
    expect(said(/remembering the 3.0 m leap/)).toEqual([expect.stringContaining('for 1 min')]);
  });

  it('a jump flown long into the pit is said to have come down off the route, not short', async () => {
    world([NEAR, FAR], JOG);
    host.onLaunch = () => { host.me.x += 30; };
    const r = await walk();
    expect(r).toMatchObject({ ok: false });
    expect(r.message).toMatch(/came down off the route/);
    expect(r.message).not.toMatch(/short \(/);
  });

  it('a jump that falls in the gap is said to have come down short', async () => {
    world([NEAR, FAR], JOG);
    host.onLaunch = () => { host.airborne!.vx = 0; host.airborne!.vy = 0; host.me.x += 1.5; };
    const r = await walk();
    expect(r.message).toMatch(/came down short/);
  });

  it('a jump that drops into the gap just short of its landing came down short, not off the route', async () => {
    world([NEAR, FAR], JOG);
    host.onLaunch = () => {
      const [from, to] = [...said(/walk jump from/)[0].matchAll(/\((\d+\.\d+), /g)].map((m) => Number(m[1]));
      host.floors = (x, y) => (x <= NEAR[1] && y >= NEAR[2] && y <= NEAR[3] ? [0] : [-30]);
      host.airborne!.vx = 0; host.airborne!.vy = 0; host.me.x += to - from - 0.5;
    };
    const r = await walk();
    expect(r.message).toMatch(/came down short/);
  });

  it('with stay_with, waits at the take-off for a fellow behind, though the jump lands well short of the leap point', () => {
    world([NEAR, FAR], [{ x: 59, y: 50, z: 0, leap: 3 }, { x: 66, y: 50, z: 0 }]);
    host.add({ guid: 0x500000aa, name: 'Pal', cell: DUNGEON + 0x21, x: 42, y: 50, z: 0 });
    Object.assign(host, { fellows: () => [{ guid: 0x500000aa, name: 'Pal', health: { cur: 50, max: 50 } }] });
    void goWalking({ stayWith: 'Pal' });
    run(api, host, 12_000);
    expect(said(/waiting at the take-off of a 3.0 m gap for Pal/)).toHaveLength(1);
    expect(host.launches.length).toBe(0);
  });
});
