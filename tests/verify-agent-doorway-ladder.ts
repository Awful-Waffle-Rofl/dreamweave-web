/**
 * The walker's doorway ladder (AgentApi.walkTo), Phase 3 fix F2, from the watched Training Academy runs of 2026-12-18:
 *  (a) a shut door in the doorway the plan did not know of (the client had released it a moment before, or it came into view
 *      while the box search ran) is opened FIRST: not left out as "something stands in it" and searched round for 17-27 s
 *      (stall S1, 21 s; the baseline run's two stalls at 0x7204024c and 0x7204032c, the second one lost the portal's 30 s);
 *  (b) a stair or floor opening indoors that the box search found no way to tries the wide search straight for the goal before
 *      the wider and jump searches (stall S6, 58 s, the straight search then found the way in 71 points), and each indoor rung of
 *      the ladder stands at most TIER_SEARCH_WALL_MS; out on the landscape the old order stands;
 *  (c) the wait after a door Use ends when the door reads open (8 Uses of ~2.2-2.8 s each), 2 s staying its cap.
 * The real AgentApi on the fake host (tests/_harness/agentFake.ts), in a box room with a doorway in its west wall.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch } from '../packages/renderer/src/agent/navPlanner.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const ROOM = 0xa9b40105;
/** The goal's own room (the cell router joins the two by the doorway; one room to itself has no route). */
const GOAL_ROOM = 0xa9b40106;
const DOOR = 0x7860aaaa;
const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;

/** A 7 m box round (80, 40), a doorway in its west wall (x 76.5) shut by the door's leaf until it is open. */
function room(host: FakeHost, door: { physicsState?: number }): void {
  host.wall = (x, y) => {
    const onWall = inBand(x, 76.5, 0.4) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9 || inBand(x, 83.5, 0.4) && y > 36.1 && y < 43.9;
    const gap = inBand(x, 76.5, 0.5) && y > 39.4 && y < 40.6;
    const open = ((door.physicsState ?? 0) & 0x4) !== 0;
    // The shut leaf is a slab 2 m thick across the doorway: no search gets within the goal-reach of the doorway's point.
    const leaf = !open && inBand(x, 76.5, 1.0) && y > 39.4 && y < 40.6;
    return (onWall && !(gap && open)) || leaf;
  };
}

describe('the walker\'s doorway ladder', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: Array<{ t: number; text: string }>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push({ t: host.t, text: String(m) }); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const find = (re: RegExp): number => lines.findIndex((l) => re.test(l.text));
  const uses = (g: number): number => host.sent.filter((s) => s === `use ${g.toString(16)}`).length;

  /** Indoors at (70, 40), the goal (a Skeleton Warrior) in the room past the west doorway, the cell router knowing that doorway. */
  function setup(opts: { doorLost?: boolean; doorFlipsAfterMs?: number | null; doorAtStart?: boolean }): { door: ReturnType<FakeHost['add']>; useAt: number[]; addDoor: () => void } {
    host.me.cell = ROOM; host.me.x = 70; host.me.y = 40;
    const state: { physicsState?: number } = { physicsState: 0 };
    room(host, state);
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 40 });
    host.routeTo = [{ x: 76.5, y: 40, z: 94 }];
    // The closed route (a doorway left out) has no other way.
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
      (o?.closed?.length ? null : [{ x: 76.5, y: 40, z: 94 }, to])) as typeof host.route;
    const door = { guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x: 75.8, y: 40, ...(opts.doorLost ? { lost: true } : {}) };
    const addDoor = (): void => { const d = host.add(door); (d as { physicsState?: number }).physicsState = state.physicsState; host.objs.set(DOOR, d); };
    if (opts.doorAtStart !== false) addDoor();
    const useAt: number[] = [];
    const use = host.use;
    host.use = (g: number) => {
      if (g === DOOR) {
        useAt.push(host.t);
        const open = (): void => { state.physicsState = 0x4; const d = host.objs.get(DOOR); if (d) d.physicsState = 0x4; };
        if (opts.doorFlipsAfterMs === undefined) open();
        else if (opts.doorFlipsAfterMs !== null) setTimeout(open, opts.doorFlipsAfterMs);
      }
      return use(g);
    };
    return { door: host.objs.get(DOOR) ?? (door as never), useAt, addDoor };
  }

  describe('(a) a shut door the plan did not know of is opened first', () => {
    it('a door the client released (lost) at plan time still blocks the probe: one Use, before any search round it', async () => {
      const { useAt } = setup({ doorLost: true });
      const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
      run(api, host, 60_000);
      const r = await p;
      expect(r.ok, lines.map((l) => l.text).join('\n')).toBe(true);
      expect(uses(DOOR)).toBe(1);
      const use = useAt[0];
      // Before the Use no search ran that gave up on the doorway, and none was widened.
      expect(lines.filter((l) => l.t < use && /no way into the doorway|searching wider|jumps and drops|searching wide straight/.test(l.text))).toEqual([]);
    });

    it('a door that came into view while the box search ran is opened at the stall, before the doorway is left out or any wider search', async () => {
      const { useAt, addDoor } = setup({ doorAtStart: false });
      // The leg is planned with no door known; the door appears (released, then re-created) as its search begins.
      const log = console.log as unknown as { getMockImplementation(): (m: unknown) => void };
      const base = log.getMockImplementation();
      let appeared = false;
      vi.spyOn(console, 'log').mockImplementation((m: unknown) => { base(m); if (!appeared && /walk leg blocked straight; searching/.test(String(m))) { appeared = true; addDoor(); } });
      const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
      run(api, host, 60_000);
      const r = await p;
      expect(appeared, lines.map((l) => l.text).join('\n')).toBe(true);
      expect(r.ok, lines.map((l) => l.text).join('\n')).toBe(true);
      expect(uses(DOOR)).toBe(1);
      const use = useAt[0];
      expect(lines.filter((l) => l.t < use && /\(something stands in it\)|searching wider|jumps and drops|searching wide straight/.test(l.text))).toEqual([]);
      expect(find(/a closed door is in it; dealing with the door/), lines.map((l) => `${l.t} ${l.text}`).join('\n')).toBeGreaterThanOrEqual(0);
    });
  });

  describe('(c) the wait after a door Use ends when the door reads open', () => {
    it('a door that flips open 0.4 s after the Use: the walk plans on by 0.5 s, not 2 s', async () => {
      const { useAt } = setup({ doorFlipsAfterMs: 400 });
      const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
      run(api, host, 60_000);
      const r = await p;
      expect(r.ok, lines.map((l) => l.text).join('\n')).toBe(true);
      expect(uses(DOOR)).toBe(1);
      const i = find(/reads open; on without waiting/);
      expect(i, lines.map((l) => l.text).join('\n')).toBeGreaterThanOrEqual(0);
      expect(lines[i].t - useAt[0]).toBeLessThanOrEqual(600);
      // The next leg after the door was planned within 0.7 s of the Use.
      const next = lines.find((l) => l.t > useAt[0] && /walk leg straight/.test(l.text));
      expect(next!.t - useAt[0]).toBeLessThanOrEqual(700);
    });

    it('a door that never flips open is still waited out for the 2 s cap', async () => {
      const { useAt } = setup({ doorFlipsAfterMs: null });
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 20_000 });
      run(api, host, 9_000);
      expect(useAt.length).toBeGreaterThanOrEqual(1);
      expect(find(/reads open; on without waiting/)).toBe(-1);
      // No walk line follows the first Use sooner than DOOR_SWING_WAIT_MS.
      const after = lines.filter((l) => l.t > useAt[0] && /walk (leg|search|route|stall|door|:)/.test(l.text) && !/^.*walk: (giving up)/.test(l.text));
      expect(after.length).toBeGreaterThan(0);
      expect(after[0].t - useAt[0]).toBeGreaterThanOrEqual(2000);
    });
  });

  describe('(b) the straight wide search goes before wider and jumps for a stair or floor opening indoors; each rung stands 6 s at most', () => {
    /**
     * An east-west wall at y 40 with a gap far to the east (past the box, inside the wide margin), the cell router's doorway in
     * it 6 m up (a stair's top) with a plinth standing in it: no search reaches that doorway, the straight wide search for the
     * goal goes round by the gap. `cell`: the room's (indoors) or the landscape's.
     */
    function wall(cell: number): void {
      host.floors = () => [94];
      host.me.cell = cell; host.me.x = 60; host.me.y = 20; host.me.z = 94;
      host.wall = (x, y) => (Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 110 && x < 113)) || Math.hypot(x - 80, y - 41) < 1.2;
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 60 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
        (o?.closed?.length ? null : [{ x: 80, y: 40.5, z: 100 }, to])) as typeof host.route;
    }

    it('indoors the straight wide search is the second rung, and finds the way round', async () => {
      wall(ROOM);
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 120_000);
      const r = await p;
      expect(r.ok, lines.map((l) => l.text).join('\n')).toBe(true);
      const wide = find(/searching wide straight for the goal/);
      const wider = find(/no way inside the search box; searching wider/);
      const jumps = find(/no way on foot; searching with jumps and drops/);
      expect(wide, lines.map((l) => l.text).join('\n')).toBeGreaterThanOrEqual(0);
      expect(wider === -1 || wide < wider).toBe(true);
      expect(jumps === -1 || wide < jumps).toBe(true);
      expect(lines[wide].text).toMatch(/is 6\.0 m up and the box search found no way/);
    });

    it('each indoor rung is cut at TIER_SEARCH_WALL_MS, in the new order; the old waits stand out on the landscape', async () => {
      // Every search hangs until its wall cuts it: the walls are what is measured.
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
      wall(ROOM);
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
      run(api, host, 100_000);
      host.t += 0;
      const stopped = lines.filter((l) => /walk search stopped after \d+ s standing still/.test(l.text)).map((l) => Number(/after (\d+) s/.exec(l.text)![1]));
      expect(stopped.length, lines.map((l) => l.text).join('\n')).toBeGreaterThanOrEqual(3);
      // The box rung and the straight rung (route kept to fall back on) are cut at 6 s, as is every rung of the ladder after them.
      expect(stopped.slice(0, 3).every((s) => s >= 6 && s <= 8), JSON.stringify(stopped) + lines.map((l) => `\n${l.t} ${l.text}`).join("")).toBe(true);
      expect(Math.max(...stopped.slice(0, 3))).toBeLessThan(10);
      const order = lines.map((l) => l.text).filter((t) => /searching wide straight for the goal|no way inside the search box; searching wider|no way on foot; searching with jumps/.test(t));
      expect(order[0]).toMatch(/searching wide straight for the goal/);
      void p;
    });

    it('out on the landscape the order stands: wider and jumps first, the straight search last', async () => {
      wall(0xa9b40019);
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 120_000);
      const r = await p;
      const text = lines.map((l) => l.text).join('\n');
      expect(r.ok, text).toBe(true);
      const wide = find(/searching wide straight for the goal/);
      const wider = find(/no way inside the search box; searching wider/);
      expect(wider, text).toBeGreaterThanOrEqual(0);
      expect(wide, text).toBeGreaterThan(wider);
    });

    it('out on the landscape no rung is cut at 6 s: the leg\'s first search stands LEG_SEARCH_WALL_MS, every search after it SEARCH_WALL_MS', () => {
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
      wall(0xa9b40019);
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
      run(api, host, 60_000);
      const stopped = lines.filter((l) => /walk search stopped after \d+ s standing still/.test(l.text)).map((l) => Number(/after (\d+) s/.exec(l.text)![1]));
      expect(stopped.length, lines.map((l) => l.text).join('\n')).toBeGreaterThanOrEqual(2);
      expect(stopped[0], JSON.stringify(stopped)).toBe(AgentApi.LEG_SEARCH_WALL_MS / 1000);
      expect(stopped.slice(1).every((s) => s >= 30), JSON.stringify(stopped)).toBe(true);
    });
  });

  describe('the straight wide search that goes first for a stair is on foot, and gives the route back when it finds nothing', () => {
    /**
     * The wall at y 40 with its gap far to the east, the stair doorway (6 m up) behind it with nothing standing in it, and the goal
     * walled in a ring: the box search finds no way to the doorway, the wide search straight for the goal finds none either (the
     * ring), and the wider search finds the doorway by the gap. `ringed`: the goal's ring is shut (else the wide search wins).
     */
    function ringRoom(): void {
      // The floor climbs 6 m over the 12 m before the wall (a ramp), so the doorway behind it is a stair's top, 6 m above the start.
      host.floors = (_x, y) => [88 + 6 * Math.min(1, Math.max(0, (y - 28) / 12))];
      host.me.cell = ROOM; host.me.x = 60; host.me.y = 20; host.me.z = 88;
      host.wall = (x, y) => (Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 95 && x < 98)) || Math.abs(Math.hypot(x - 80, y - 60) - 3) < 0.4;
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 60 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
        (o?.closed?.length ? null : [{ x: 80, y: 40.5, z: 94 }, to])) as typeof host.route;
    }
    const texts = (): string[] => lines.map((l) => l.text);

    it('wide-first finding no way: the route is taken back, then the wider search runs and finds the doorway', () => {
      ringRoom();
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 30_000);
      const all = texts().join('\n');
      const wide = find(/searching wide straight for the goal/);
      const back = find(/the straight wide search found no way; back to the 1 doorway\(s\) of the route/);
      const wider = find(/no way inside the search box; searching wider/);
      expect(wide, all).toBeGreaterThanOrEqual(0);
      expect(back, all).toBeGreaterThan(wide);
      expect(wider, all).toBeGreaterThan(back);
      // The wider search (the doorway's own) is the one that finds the way, by the gap.
      expect(lines.slice(wider).some((l) => /walk search found after \d+ points/.test(l.text)), all).toBe(true);
    });

    it('it carries no jumps or drops (the later jump rung does): the rungs run box, straight (on foot), wider, jumps', () => {
      ringRoom();
      // A doorway no search reaches either: the plinth of the first test stands in it.
      const wall = host.wall!;
      host.wall = (x, y) => wall(x, y) || Math.hypot(x - 80, y - 41) < 1.2 && Math.abs(y - 40.5) < 1.3;
      const jumpsOf: boolean[] = [];
      const seen = new Set<PathSearch>();
      const step = PathSearch.prototype.step;
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(function (this: PathSearch, ...a: Parameters<PathSearch['step']>) {
        if (!seen.has(this)) { seen.add(this); jumpsOf.push(this.hasJumps); }
        return step.apply(this, a);
      });
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 60_000);
      const all = texts().join('\n');
      const wide = lines.find((l) => /searching wide straight for the goal/.test(l.text));
      expect(wide, all).toBeDefined();
      expect(wide!.text).toMatch(/on foot/);
      expect(wide!.text).not.toMatch(/jumps and drops included/);
      // The ladder still has its jump rung after it.
      expect(find(/no way on foot; searching with jumps and drops/), all).toBeGreaterThan(find(/searching wide straight for the goal/));
      // Search 1 is the box, 2 the straight one: neither carries jumps; some later rung does.
      expect(jumpsOf[0], JSON.stringify(jumpsOf)).toBe(false);
      expect(jumpsOf[1], JSON.stringify(jumpsOf)).toBe(false);
      expect(jumpsOf.slice(2).some(Boolean), JSON.stringify(jumpsOf)).toBe(true);
    });
  });

  describe('a search cut at the rung wall is not an exhausted one', () => {
    /** A search that expands `perSecond` points a second of simulated time and never ends: for a drop edge, or past a wall to a doorway. */
    function slowDropSearch(perSecond: number, edge = true, searches = new Set<PathSearch>()): () => number {
      const t0 = host.t;
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(function (this: PathSearch) { searches.add(this); return null; });
      vi.spyOn(PathSearch.prototype, 'progress', 'get').mockImplementation(() => ({ expanded: Math.floor(((host.t - t0) / 1000) * perSecond), open: 1 }));
      host.floors = () => [94];
      host.me.cell = ROOM; host.me.x = 60; host.me.y = 20; host.me.z = 94;
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 60 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
        [{ x: 70, y: 30, z: 94, ...(edge ? { drop: 6, landing: 88 } : {}) }, to]) as unknown as typeof host.route;
      if (!edge) host.wall = (x) => x > 64.5 && x < 65.5;
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      return () => find(/walk search stopped after \d+ s standing still \(the most one rung/);
    }

    it('a drop-edge search at 10 points a second is not cut before it has 100 points', () => {
      const cut = slowDropSearch(10);
      run(api, host, 9_500);
      expect(find(/searching for the edge to drop from/)).toBeGreaterThanOrEqual(0);
      expect(cut()).toBe(-1);
      run(api, host, 2_000);
      expect(cut()).toBeGreaterThanOrEqual(0);
    });

    it('a search that is not for a drop edge is still cut at 6 s, whatever its points', () => {
      const cut = slowDropSearch(10, false);
      run(api, host, 7_500);
      expect(find(/searching for the edge to drop from/)).toBe(-1);
      expect(cut(), texts2().join('\n')).toBeGreaterThanOrEqual(0);
    });

    it('one that cannot reach 100 points still ends at the 15 s retry-rung wall', () => {
      const cut = slowDropSearch(1);
      run(api, host, 14_000);
      expect(cut()).toBe(-1);
      run(api, host, 2_000);
      expect(cut()).toBeGreaterThanOrEqual(0);
    });

    it('under 5 points a second with no edge to find, the wider search is still tried inside the 20 s no-progress window', () => {
      const searches = new Set<PathSearch>();
      const cut = slowDropSearch(3, true, searches);
      run(api, host, 19_000);
      expect(cut(), texts2().join('\n')).toBeGreaterThanOrEqual(0);
      expect(searches.size, texts2().join('\n')).toBeGreaterThan(1);
    });

    it('a floor opening whose take-off search was cut at 6 s is not given up on (dropsFailed)', () => {
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
      host.floors = () => [94];
      host.me.cell = ROOM; host.me.x = 60; host.me.y = 20; host.me.z = 94;
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 60 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
        [{ x: 70, y: 30, z: 94, drop: 6, landing: 88 }, to]) as unknown as typeof host.route;
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 9_000);
      const all = texts2().join('\n');
      expect(find(/walk leg drops .* searching for the edge to drop from/), all).toBeGreaterThanOrEqual(0);
      expect(find(/walk search stopped after \d+ s standing still \(the most one rung/), all).toBeGreaterThanOrEqual(0);
      expect(find(/no drop or jump gets down through the opening/), all).toBe(-1);
    });
    const texts2 = (): string[] => lines.map((l) => l.text);
  });

  describe('(a) a released door that never opens', () => {
    it('is used once or twice and given up on: the walk ends, no loop of Uses', async () => {
      const { useAt } = setup({ doorLost: true, doorFlipsAfterMs: null });
      const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 60_000 });
      let done = false;
      void p.then(() => { done = true; });
      // Each door Use credits the walk 30 s (the detour's), so the walk's own 60 s timeout ends it well after that.
      run(api, host, 200_000);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(done, lines.slice(-12).map((l) => `${l.t} ${l.text}`).join('\n')).toBe(true);
      expect(useAt.length).toBeGreaterThanOrEqual(1);
      expect(useAt.length).toBeLessThanOrEqual(2);
    });
  });

  describe('a capped rung result is not replayed to the last resort', () => {
    it('on foot the wide-first search and the last resort share a signature: the last resort stands its own wall, not the capped "none"', () => {
      // Every search hangs until its wall cuts it. The wide-first search is cut at 6 s (a capped, boxed none, remembered); the last resort
      // after the ladder is the same search from the same place on foot, and must stand its full wall rather than be handed that none.
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
      host.floors = (_x, y) => [88 + 6 * Math.min(1, Math.max(0, (y - 28) / 12))];
      host.me.cell = ROOM; host.me.x = 60; host.me.y = 20; host.me.z = 88;
      host.wall = (x, y) => (Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 95 && x < 98)) || Math.hypot(x - 80, y - 41) < 1.2;
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 60 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
        (o?.closed?.length ? null : [{ x: 80, y: 40.5, z: 94 }, to])) as typeof host.route;
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000, noDrops: true });
      run(api, host, 300_000);
      const all = lines.map((l) => `${l.t} ${l.text}`).join('\n');
      expect(find(/the straight wide search found no way; back to the 1 doorway/), all).toBeGreaterThanOrEqual(0);
      // The last resort ("no door on the way helps; searching wide straight for the goal") stands its full wall (30 s), and is not handed the
      // wide-first search's capped "none" ("the same search from here found no way ...") at once.
      const last = lines.findIndex((l) => /no door on the way helps; searching wide straight for the goal/.test(l.text));
      expect(last, all).toBeGreaterThanOrEqual(0);
      // (Lines of the idle trace, if the build has one, are not part of what the search says.)
      const after = lines.slice(last + 1).filter((l) => !/walk (idle|waiting):/.test(l.text)).slice(0, 3).map((l) => l.text).join('\n');
      expect(after, all).not.toMatch(/the same search from here found no way/);
      expect(after, all).toMatch(/walk search stopped after 3\d s standing still/);
    });
  });

  describe('the long way round stays the fallback after a wide search found a way', () => {
    /** A long wall (x 80, y -55..300) with a 2 m gap at y 52..54, the doorway route's one doorway in it at y 40 (a solid wall: no search
     * gets into it), and its way round 30 doorways south. The test shuts the gap once the body is up at it, so the wide search that found
     * the way through it finds none from there. Indoors, so the wide search stands its rung wall. */
    function wall(gapShut: () => boolean): void {
      host.wall = (x, y) => inBand(x, 80, 1.5) && y > -55 && y < 300 && !(y > 52 && y < 54 && !gapShut());
      host.me.cell = ROOM; host.me.x = 70; host.me.y = 40;
      host.add({ guid: 0x8000004b, name: 'Tusker Pup', itemType: 0x10, cell: GOAL_ROOM, x: 90, y: 40 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, opts?: { closed?: Array<{ x: number; y: number; z: number }> }) => {
        const shut = opts?.closed?.some((c) => Math.hypot(c.x - 80, c.y - 40) <= 2.5);
        if (!shut) return [{ x: 80, y: 40, z: 94 }, to];
        return [...Array.from({ length: 30 }, (_, i) => ({ x: 70, y: 36 - i * 3.3, z: 94 })), to];
      }) as typeof host.route;
    }

    it('the wide search finds the way, a later leg is blocked and the wide search from there finds none: the 30 doorways are taken after all', () => {
      let shut = false;
      wall(() => shut);
      void api.walkTo('Tusker Pup', { within: 1.5, timeoutMs: 300_000 });
      for (let i = 0; i < 400 && host.me.y < 48; i++) run(api, host, 100);
      expect(find(/the way round it is 30 doorway\(s\) against 1, so a wide search for the goal first/), lines.map((l) => l.text).join('\n')).toBeGreaterThanOrEqual(0);
      expect(host.me.y, 'the wide search never got the body up to the gap').toBeGreaterThanOrEqual(48);
      shut = true;
      run(api, host, 120_000);
      expect(find(/the wide search found no way either; routing round by 30 doorway\(s\)/), lines.slice(-14).map((l) => `${l.t} ${l.text}`).join('\n')).toBeGreaterThanOrEqual(0);
    });
  });
});
