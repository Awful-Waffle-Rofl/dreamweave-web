/**
 * The walker's door point is the door's own place, not the live body plus a sent-frame distance (Phase 3 fix F18), from the
 * Training Academy runs of 2026-12-18 (21:26Z, "Academy Library"): the door detour sometimes stalled in front of a door and
 * sometimes went straight through.
 *  (a) nearby() and describe() measure a door's dist and bearing from self(), the last frame SENT; the walk added them to the LIVE
 *      body (bodyPosition), which runs 0-3 m ahead of it, so the door point landed behind the closed leaf, the close-by search
 *      (stand within 1.6 m) never reached it, and whether the door was recognised at all hung on shutDoorAhead's 2.5 m window;
 *  (b) the door detour's wide search ran with jumps (about 13 points/s) and was not a rung of the ladder, so it stood the 30 s
 *      SEARCH_WALL_MS (14 s observed, then a 20 s give-up) instead of TIER_SEARCH_WALL_MS; it is on foot and capped now;
 *  (c) the trace of a doorway nothing finds a way into names the avoid disks and doors round it, and the door-detour line says how
 *      far the body is from the last sent frame.
 * The real AgentApi on the fake host (tests/_harness/agentFake.ts), in a box room with a doorway in its west wall.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch } from '../packages/renderer/src/agent/navPlanner.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const ROOM = 0xa9b40105;
const GOAL_ROOM = 0xa9b40106;
const DOOR = 0x7860aaaa;
const DOOR_X = 75.8;
const DOOR_Y = 40;
const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;

/** A 7 m box round (80, 40), a doorway in its west wall (x 76.5) shut by the door's leaf until it is open. */
function room(host: FakeHost, door: { physicsState?: number }): void {
  host.wall = (x, y) => {
    const onWall = inBand(x, 76.5, 0.4) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9 || inBand(x, 83.5, 0.4) && y > 36.1 && y < 43.9;
    const gap = inBand(x, 76.5, 0.5) && y > 39.4 && y < 40.6;
    const open = ((door.physicsState ?? 0) & 0x4) !== 0;
    const leaf = !open && inBand(x, 76.5, 1.0) && y > 39.4 && y < 40.6;
    return (onWall && !(gap && open)) || leaf;
  };
}

describe('the walker\'s door point (F18)', () => {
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
  const all = (): string => lines.map((l) => `${l.t} ${l.text}`).join('\n');
  const find = (re: RegExp): number => lines.findIndex((l) => re.test(l.text));
  const uses = (g: number): number => host.sent.filter((s) => s === `use ${g.toString(16)}`).length;

  /**
   * Indoors at (70, 40), the goal in the room past the west doorway, a shut door in it. The client's last SENT frame stands `lag` m
   * behind the live body (west of it), as a run's first metres do (MovementSync's 1 s position-event window).
   */
  function setup(lag: number): { state: { physicsState: number } } {
    host.me.cell = ROOM; host.me.x = 70; host.me.y = 40;
    const state = { physicsState: 0 };
    room(host, state);
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 40 });
    host.routeTo = [{ x: 76.5, y: 40, z: 94 }];
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
      (o?.closed?.length ? null : [{ x: 76.5, y: 40, z: 94 }, to])) as typeof host.route;
    host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x: DOOR_X, y: DOOR_Y });
    const use = host.use;
    host.use = (g: number) => {
      if (g === DOOR) { state.physicsState = 0x4; const d = host.objs.get(DOOR); if (d) d.physicsState = 0x4; }
      return use(g);
    };
    if (lag) {
      host.self = () => ({ ...host.me, x: host.me.x - lag });
      host.bodyPosition = () => ({ cell: host.me.cell, x: host.me.x, y: host.me.y, z: host.me.z });
    }
    return { state };
  }

  describe('(a) the door point is the door\'s own place, whatever the sent frame lags', () => {
    it('objectPoint of a door seen from a frame 3 m behind the body is the door\'s true global position', () => {
      setup(3);
      const door = api.nearby(12, undefined, undefined, undefined, true).find((o) => o.guid === DOOR)!;
      // Measured from the sent frame (3 m behind): 8.8 m, not the 5.8 m the live body is from it.
      expect(door.dist).toBeCloseTo(8.8, 1);
      const truth = toGlobal(ROOM, DOOR_X, DOOR_Y);
      const at = api.objectPoint(door);
      expect(at.x).toBeCloseTo(truth.x, 6);
      expect(at.y).toBeCloseTo(truth.y, 6);
    });

    it('a door the host no longer holds falls back to the sent frame\'s own measure', () => {
      setup(0);
      const door = api.nearby(12, undefined, undefined, undefined, true).find((o) => o.guid === DOOR)!;
      host.objs.delete(DOOR);
      const at = api.objectPoint(door);
      const truth = toGlobal(ROOM, DOOR_X, DOOR_Y);
      expect(Math.hypot(at.x - truth.x, at.y - truth.y)).toBeLessThan(0.15);
    });

    for (const lag of [0, 1, 2.9, 5]) {
      it(`the shut door in the doorway ahead is recognised and opened first with the sent frame ${lag} m behind the body`, async () => {
        setup(lag);
        const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
        run(api, host, 60_000);
        const r = await p;
        expect(r.ok, all()).toBe(true);
        expect(uses(DOOR), all()).toBe(1);
        const i = find(/the doorway ahead has a closed door; going to open Door/);
        expect(i, all()).toBeGreaterThanOrEqual(0);
        // The door point it goes to is the door's own: (75.8, 40) local, whatever the lag; the line names how far behind the frame is.
        const g = toGlobal(ROOM, DOOR_X, DOOR_Y);
        expect(lines[i].text).toContain(`door at (${g.x.toFixed(1)}, ${g.y.toFixed(1)})`);
        expect(lines[i].text).toContain(`the body ${lag.toFixed(1)} m from the last sent frame`);
        // No search round the door, no doorway left out.
        expect(find(/no way into the doorway|searching wider|searching wide straight/), all()).toBe(-1);
      });
    }
  });

  describe('(b) the door detour\'s wide search is on foot and a rung of the ladder', () => {
    /**
     * The door's own point stands in solid rock (a 6 m slab round it): no search reaches within 1.6 m of it. Every search then hangs
     * until its wall cuts it, and the walls are what is measured. The wide search of the detour is the second search of the walk.
     */
    const seen = new Map<PathSearch, { hasJumps: boolean; after: string }>();
    function sealed(): void {
      host.floors = () => [94];
      setup(0);
      const wall = host.wall!;
      host.wall = (x, y) => wall(x, y) || (inBand(x, DOOR_X, 3.1) && inBand(y, DOOR_Y, 3.1) && !(x > 77.5));
      vi.spyOn(PathSearch.prototype, 'step').mockImplementation(function (this: PathSearch) {
        if (!seen.has(this)) seen.set(this, { hasJumps: this.hasJumps, after: lines[lines.length - 1]?.text ?? '' });
        return null;
      });
    }

    it('the wider search round to the door carries no jumps or drops', () => {
      sealed();
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 40_000);
      const list = [...seen.values()];
      const wider = list.find((s) => /searching wider round to it/.test(s.after));
      expect(wider, all() + JSON.stringify(list)).toBeDefined();
      expect(wider!.hasJumps, all()).toBe(false);
      expect(lines.find((l) => /searching wider round to it/.test(l.text))!.text).toMatch(/on foot/);
    });

    it('each door-detour search stands TIER_SEARCH_WALL_MS (6 s) indoors, not the 30 s of a last resort', () => {
      sealed();
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 40_000);
      const stopped = lines.filter((l) => /walk search stopped after \d+ s standing still/.test(l.text)).map((l) => Number(/after (\d+) s/.exec(l.text)![1]));
      // The close-by search and the wider one, both cut at the rung wall.
      expect(find(/searching wider round to it/), all()).toBeGreaterThanOrEqual(0);
      expect(stopped.length, all()).toBeGreaterThanOrEqual(2);
      expect(stopped.slice(0, 2).every((s) => s >= 6 && s <= 8), JSON.stringify(stopped) + all()).toBe(true);
      // And the cut "none" of the close-by search did not end the escalation: the wider search followed it.
      const firstStop = lines.findIndex((l) => /walk search stopped after \d+ s standing still/.test(l.text));
      expect(find(/searching wider round to it/)).toBeGreaterThan(firstStop - 1);
    });
  });

  describe('(c) the trace of a doorway nothing finds a way into', () => {
    it('names the doors (and avoid disks) round it', () => {
      // A plinth stands in the doorway (no search reaches it), an open door beside it; no shut door, so the walk leaves the doorway out.
      host.floors = () => [94];
      host.me.cell = ROOM; host.me.x = 60; host.me.y = 20; host.me.z = 94;
      host.wall = (x, y) => (Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 95 && x < 98)) || Math.hypot(x - 80, y - 41) < 1.2 && Math.abs(y - 40.5) < 1.3;
      host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 80, y: 60 });
      host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0x4, cell: ROOM, x: 82, y: 40.5 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, o?: { closed?: unknown[] }) =>
        (o?.closed?.length ? null : [{ x: 80, y: 40.5, z: 94 }, to])) as typeof host.route;
      void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
      run(api, host, 60_000);
      const stand = find(/\(something stands in it\)/);
      expect(stand, all()).toBeGreaterThanOrEqual(0);
      const near = lines.find((l) => /walk: near that doorway:/.test(l.text));
      expect(near, all()).toBeDefined();
      expect(near!.text).toContain(`doors: Door #${DOOR.toString(16)} open at (`);
      expect(near!.text).toMatch(/within 4 m$/);
    });
  });
});
