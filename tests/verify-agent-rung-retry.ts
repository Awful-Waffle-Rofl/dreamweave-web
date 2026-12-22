/**
 * The standing doorway search indoors (AgentApi.walkTo), from the strict FacilityHubColier run 7 (2026-12-22): the runner's walk-in to a creature inside a
 * house stood its doorway search for 6 s (TIER_SEARCH_WALL_MS), was cut at 1,597 points where run 4's search of the same doorway had found its way in
 * 1,967 points and 5.5 s, and the walk then reported the doorway as "something stands in it" and left it out for good.
 *  (a) a standing search gets a bigger slice of a slow frame (a strict playtest's PLAYTEST_SEARCH_FRAME_SHARE 0.7 and PLAYTEST_SEARCH_FRAME_MAX_MS 50, against the normal-play 0.4 and 25), so the search that needs
 *      more than the old slice's points in 6 s is found, and the search's trace says the frame time and points a second it measured;
 *  (b) a doorway whose indoor rung was cut at 6 s is deferred, not shut: with no other route it is given back and its retry stands RETRY_RUNG_WALL_MS;
 *  (c) the retry is bounded: a doorway is deferred once per walk, and a retry cut again leaves it out for good (the walk is not a loop of searches);
 *  (d) the trace of a cut says "search cut at <s> s after <n> points", not "something stands in it", and a doorway far from the body is not
 *      reported as having no door round it.
 * The real AgentApi on the fake host (tests/_harness/agentFake.ts), in a box room with a wall to go round to the doorway. The search's cost is
 * fixed per point (a clock the test hands PathSearch.step), so a point is a number of ms whatever the machine running the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch } from '../packages/renderer/src/agent/navPlanner.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const ROOM = 0xa9b40105;
const GOAL_ROOM = 0xa9b40106;
/** The points the box search of `scene()` expands before it finds the doorway (the control test checks it). */
const NEEDED = 700;
const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;

describe('the standing doorway search: throughput, the deferred rung cut, its bounded retry, the honest trace', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: Array<{ t: number; text: string }>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    // The bigger standing-search slice is a strict playtest's (AgentApi.setPlaytestSearchSlice); these tests are about it.
    api.setPlaytestSearchSlice(true);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push({ t: host.t, text: String(m) }); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const all = (): string => lines.map((l) => `${l.t} ${l.text}`).join('\n');
  const count = (re: RegExp): number => lines.filter((l) => re.test(l.text)).length;
  const find = (re: RegExp): number => lines.findIndex((l) => re.test(l.text));

  /** Every point the search expands costs `costMs` of the slice the walk gives it (the clock PathSearch.step reads), so a slice of S ms is S / costMs points. */
  function pointCost(costMs: number): void {
    const real = PathSearch.prototype.step;
    vi.spyOn(PathSearch.prototype, 'step').mockImplementation(function (this: PathSearch, budgetMs?: number) {
      let calls = 0;
      return real.call(this, budgetMs, () => calls++ * costMs);
    });
  }

  /**
   * Indoors at (60, 40) with the doorway of the route at (84, 40), a wall (x 72, y 29 to 46) between them with the way round its north end (y 46 to 52), inside
   * the search box: the box search finds the doorway, in some hundreds of points. `walledIn`: the doorway is walled off as well (no search reaches it).
   * The cell router knows the doorway and, with it left out, no other route.
   */
  function scene(o: { walledIn?: boolean; doorX?: number; second?: boolean } = {}): void {
    const dx = o.doorX ?? 84;
    host.floors = () => [94];
    host.me.cell = ROOM; host.me.x = 60; host.me.y = 40; host.me.z = 94;
    // `second`: a second doorway B at (84, 56), ringed by a wall no search gets through (its search runs the whole box and is cut at the rung's wall too).
    host.wall = (x, y) => inBand(x, 72, 0.4) && y > 29 && y < 46 || (!!o.walledIn && Math.hypot(x - dx, y - 40) > 1.5 && Math.hypot(x - dx, y - 40) < 2.5)
      || (!!o.second && Math.hypot(x - 84, y - 56) > 1.5 && Math.hypot(x - 84, y - 56) < 2.5);
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: dx + 8, y: 40 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o2?: { closed?: Array<{ x: number; y: number }> }) => {
      const shut = (x: number, y: number): boolean => !!o2?.closed?.some((c) => Math.hypot(c.x - x, c.y - y) <= 2.5);
      if (!shut(dx, 40)) return [{ x: dx, y: 40, z: 94 }, to];
      if (o.second && !shut(84, 56)) return [{ x: 84, y: 56, z: 94 }, to];
      return null;
    }) as typeof host.route;
  }

  it('control: the scene needs some hundreds of points and the walk finds its way when the search is cheap', async () => {
    scene();
    pointCost(0.05);
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    run(api, host, 30_000);
    const r = await p;
    expect(r.ok, all()).toBe(true);
    const i = find(/walk search found after (\d+) points/);
    expect(i, all()).toBeGreaterThanOrEqual(0);
    const n = Number(/after (\d+) points/.exec(lines[i].text)![1]);
    // The other tests size the cost of a point from NEEDED: if the planner's points for this scene move, move it.
    expect(n, all()).toBeGreaterThan(NEEDED * 0.8);
    expect(n, all()).toBeLessThan(NEEDED * 1.2);
  });

  it('(a) a search that needs more points than the old slice gave it in 6 s is found, and the trace says the frame time and points a second', async () => {
    scene();
    // The slice 25 ms of a 100 ms frame (the old maximum) reaches 6 s short of the scene's NEEDED points, the new 50 ms does not.
    const N = NEEDED;
    // 10 frames a second: the old slice reaches 6 s * 10 * 25 / cost points, the new twice that. Cost chosen so N is 1.5 times the old reach.
    const cost = (6 * 10 * 25) / (N * 1.5);
    pointCost(cost);
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    run(api, host, 40_000);
    const r = await p;
    expect(r.ok, all()).toBe(true);
    expect(count(/walk search stopped after/), all()).toBe(0);
    expect(count(/something stands in it|search cut at/), all()).toBe(0);
    const line = lines.find((l) => /walk search found after/.test(l.text))!.text;
    // Frames of 100 ms, and the points a second the slice gave: about 10 frames * 50 ms / cost.
    const m = /frames (\d+) ms, (\d+) points\/s/.exec(line);
    expect(m, line).not.toBeNull();
    expect(Number(m![1])).toBe(100);
    expect(Number(m![2])).toBeGreaterThan(0.6 * (10 * 50) / cost);
    expect(Number(m![2])).toBeLessThan(1.2 * (10 * 50) / cost);
  });

  it('(b) a rung cut at 6 s defers the doorway: once no other route is left it is given back, its retry stands longer and finds the way', async () => {
    // Doorway A needs about 10 s of search (cut at the 6 s rung wall); the route round it, doorway B, is ringed in and its search is cut at 6 s too.
    scene({ second: true });
    const N = NEEDED;
    const cost = (10 * 50 * 9) / N;
    pointCost(cost);
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 200_000 });
    run(api, host, 90_000);
    const r = await p;
    expect(r.ok, all()).toBe(true);
    const cut = find(/walk: no way into the doorway at \(\d+\.\d, \d+\.\d\) \(search cut at [\d.]+ s after \d+ points; left out for now/);
    expect(cut, all()).toBeGreaterThanOrEqual(0);
    expect(lines[cut].text).not.toMatch(/something stands in it/);
    const again = find(/no other doorway route; 1 doorway\(s\) left out on a capped search alone searched again in full, 1 doorway\(s\)/);
    expect(again, all()).toBeGreaterThan(cut);
    const found = lines.findIndex((l, i) => i > again && /walk search found after \d+ points/.test(l.text));
    expect(found, all()).toBeGreaterThan(again);
    // The retry stood past the 6 s rung wall (the first search was cut at 6 s).
    const secs = Number(/in ([\d.]+) s/.exec(lines[found].text)![1]);
    expect(secs, all()).toBeGreaterThan(AgentApi.TIER_SEARCH_WALL_MS / 1000);
    expect(secs, all()).toBeLessThanOrEqual(AgentApi.RETRY_RUNG_WALL_MS / 1000 + 1);
  });

  it('(c) the retry is bounded: a doorway no retry finds is deferred once, searched once more, then left out for good', async () => {
    scene({ second: true });
    // So costly a point that not even the retry's 15 s gets through the box.
    pointCost(40);
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    let done = false;
    void p.then(() => { done = true; });
    run(api, host, 200_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(done, all()).toBe(true);
    // Two doorways, A (the one that needs long) and B (the route round it, ringed in). Each is deferred once ("left out for now"); once no route is left A is
    // given back once (one "searched again in full") and its retry, the one search that stands RETRY_RUNG_WALL_MS, is cut for good: nothing is deferred twice.
    expect(count(/left out for now/), all()).toBe(2);
    expect(count(/searched again in full/), all()).toBe(1);
    expect(count(/the most a retried rung stands/), all()).toBe(1);
    expect(count(/walk: no way into the doorway at \(\d+\.\d, \d+\.\d\) \(search cut at [\d.]+ s after \d+ points; left out\)/), all()).toBeGreaterThanOrEqual(2);
    const stopped = lines.filter((l) => /walk search stopped after \d+ s standing still/.test(l.text)).map((l) => Number(/after (\d+) s/.exec(l.text)![1]));
    expect(stopped.slice(0, 3), JSON.stringify(stopped)).toEqual([6, 6, 15]);
  });

  it('(d) a search that ran its course (a doorway walled off) is still "something stands in it", not a cut', async () => {
    scene({ walledIn: true });
    pointCost(0.05);
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 60_000 });
    run(api, host, 30_000);
    void p;
    expect(count(/walk: no way into the doorway at \(\d+\.\d, \d+\.\d\) \(something stands in it\)/), all()).toBeGreaterThanOrEqual(1);
    expect(count(/search cut at/), all()).toBe(0);
  });

  it('(d) a doorway far from the body is not reported as having no door: the doors round it are looked for as far as it is, and past the limit the trace says it did not look', () => {
    // The doorway 52 m from the body: past the old radius (4 + 40 m) the door shut beside it was not looked for, and the trace said "no door".
    scene({ walledIn: true, doorX: 112 });
    pointCost(0.05);
    host.add({ guid: 0x7860aaaa, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x: 112, y: 41.5 });
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 60_000 });
    run(api, host, 30_000);
    const near = lines.find((l) => /walk: near that doorway:/.test(l.text));
    expect(near, all()).toBeDefined();
    expect(near!.text).toMatch(/doors: Door #7860aaaa shut at/);
    expect(AgentApi.DOORWAY_NEAR_LOOK_MAX_M).toBeGreaterThan(AgentApi.DOORWAY_NEAR_TRACE_M + 40);
  });
});
