/**
 * Run 8's hub return walk (2026-12-20): two walker faults at a run of about 12 m/s (2.4 m a tick).
 *
 *  (1) A doorway is passed by crossing its plane. The walker's pass test was 2D (within 0.3 m of the doorway point, of the step's
 *      segment, or within 2.5 m with a clear walk on): the body ran down a ramp 0.5-1.5 m to the side of the doorway, never counted
 *      it as passed and turned back up the stairs to reach it. A wall doorway now carries its plane (cellPath RoutePoint.plane) and
 *      is passed when a tick's step crosses it inside its width (doorwayCrossed); one with no plane is passed when the step's
 *      segment came within the step's own length of it.
 *  (2) The shut door on the run ahead is opened before the body reaches it: the walk looked for a shut door only in the doorway the
 *      aim was at (or at the body), so a door two doorways on was met by running into it (doorAlongRun, every tick).
 *
 * Simulated clocks only. The real AgentApi on the fake host (tests/_harness/agentFake.ts) with a scripted body for the run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, DOORWAY_PLANE_MARGIN_M, toGlobal, DOOR_LANE_M, DOOR_LOOKAHEAD_MAX_M, DOOR_REJECT_RETRY_MS, DOOR_SCAN_M, doorAlongRun, doorLookaheadReach, doorwayCrossed, type DoorPlane } from '../packages/renderer/src/agent/AgentApi.ts';
import { findRoute, type CellDoor } from '../packages/renderer/src/agent/cellPath.ts';
import { cellOf, smallGraph } from './_harness/plannerFakeGraph.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

/** A doorway in the wall x = 0: its plane faces +x, 2 m wide. */
const PLANE: DoorPlane = { x: 0, y: 0, nx: 1, ny: 0, half: 1 };

describe('doorwayCrossed: a step crossing the doorway\'s plane inside its width', () => {
  it('a run of 2.4 m a tick 1 m to the side of the doorway point crosses it', () => {
    expect(doorwayCrossed(PLANE, { x: -1.2, y: 1 }, { x: 1.2, y: 1 }, { x: 10, y: 0 })).toBe(true);
  });

  it('a slow walk straight through crosses it', () => {
    expect(doorwayCrossed(PLANE, { x: -0.1, y: 0 }, { x: 0.2, y: 0 }, { x: 10, y: 0 })).toBe(true);
  });

  it('a doorway not yet reached is not passed', () => {
    expect(doorwayCrossed(PLANE, { x: -4.8, y: 1 }, { x: -2.4, y: 1 }, { x: 10, y: 0 })).toBe(false);
    expect(doorwayCrossed(PLANE, { x: -2.4, y: 0 }, { x: -0.01, y: 0 }, { x: 10, y: 0 })).toBe(false);
  });

  it('crossing it the wrong way (away from the point the route goes on to) is not passing it', () => {
    expect(doorwayCrossed(PLANE, { x: 1.2, y: 1 }, { x: -1.2, y: 1 }, { x: 10, y: 0 })).toBe(false);
    // With no next point either way counts.
    expect(doorwayCrossed(PLANE, { x: 1.2, y: 1 }, { x: -1.2, y: 1 }, null)).toBe(true);
  });

  it('with the point after the doorway on its plane (a turn along the wall), the side the route came from orients the crossing', () => {
    const turn: DoorPlane = { ...PLANE, from: { x: -6, y: 0 } };
    const along = { x: 0, y: 10 }; // on the plane
    expect(doorwayCrossed(turn, { x: -1.2, y: 1 }, { x: 1.2, y: 1 }, along)).toBe(true);
    expect(doorwayCrossed(turn, { x: 1.2, y: 1 }, { x: -1.2, y: 1 }, along)).toBe(false);
    // The route's own side unknown and the next point on the plane: either way (nothing to orient by).
    expect(doorwayCrossed(PLANE, { x: 1.2, y: 1 }, { x: -1.2, y: 1 }, along)).toBe(true);
  });

  it('crossing the plane outside the doorway\'s width (the wall beside it) is not passing it; the margin is a body\'s radius', () => {
    expect(doorwayCrossed(PLANE, { x: -1.2, y: 3 }, { x: 1.2, y: 3 }, { x: 10, y: 0 })).toBe(false);
    const edge = PLANE.half + DOORWAY_PLANE_MARGIN_M;
    expect(doorwayCrossed(PLANE, { x: -1, y: edge - 0.05 }, { x: 1, y: edge - 0.05 }, { x: 10, y: 0 })).toBe(true);
    expect(doorwayCrossed(PLANE, { x: -1, y: edge + 0.05 }, { x: 1, y: edge + 0.05 }, { x: 10, y: 0 })).toBe(false);
  });

  it('a step longer than the teleport limit (a portal, a recall) is no pass; one a long tick gap makes (12 m) still is', () => {
    expect(doorwayCrossed(PLANE, { x: -30, y: 0 }, { x: 30, y: 0 }, { x: 40, y: 0 })).toBe(false);
    expect(doorwayCrossed(PLANE, { x: -6, y: 0 }, { x: 6, y: 0 }, { x: 10, y: 0 })).toBe(true);
  });

  it('works for a plane facing any way (a doorway in a wall running along x)', () => {
    const north: DoorPlane = { x: 50, y: 20, nx: 0, ny: -1, half: 0.8 };
    expect(doorwayCrossed(north, { x: 50.6, y: 21.2 }, { x: 50.6, y: 18.8 }, { x: 50, y: 5 })).toBe(true);
    expect(doorwayCrossed(north, { x: 52, y: 21.2 }, { x: 52, y: 18.8 }, { x: 50, y: 5 })).toBe(false);
  });
});

describe('the cell router puts a wall doorway\'s plane on its route point', () => {
  it('a doorway with a width carries its plane; one without (a hand-built door, a stair\'s hatch) carries none', () => {
    const lb = 0x8a020000;
    const g = smallGraph(lb);
    const first = cellOf(lb, 0), last = cellOf(lb, 5);
    const bare = findRoute(g, first, { x: 5, y: 5, z: 0 }, last, { x: 110, y: 5, z: 0 })!;
    expect(bare.some((p) => p.plane)).toBe(false);
    for (const list of g.doors.values()) for (const d of list as CellDoor[]) d.half = 1.25;
    const wide = findRoute(g, first, { x: 5, y: 5, z: 0 }, last, { x: 110, y: 5, z: 0 })!;
    const doorways = wide.filter((p) => p.plane);
    expect(doorways).toHaveLength(5);
    for (const p of doorways) {
      expect(p.plane!.half).toBe(1.25);
      expect(p.plane!.y).toBe(5);
      expect(Math.hypot(p.plane!.nx, p.plane!.ny)).toBeCloseTo(1);
      expect(Math.abs(p.plane!.nx)).toBeCloseTo(1);
      expect(p.plane!.x).toBe(p.x);
    }
    expect(doorways.map((p) => p.plane!.x)).toEqual([20, 40, 60, 80, 100]);
  });
});

const ROOM = 0xa9b40105;
const GOAL_ROOM = 0xa9b40106;
const DOOR = 0x7860aaaa;
const OFF_DOOR = 0x7860bbbb;
const GOAL = 0x8000004b;

describe('the walker passes a doorway it runs by at 2.4 m a tick', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.me.cell = ROOM; host.me.x = 70; host.me.y = 40;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 95, y: 40 });
    // A slab across the straight way from the body, just past the doorway: from the doorway's far side no straight walk reaches the next point
    // (the hub's ramp and stairs did the same to the 2.5 m clear-walk test), so only the plane can pass the doorway.
    host.wall = (x, y) => x > 83 && x < 86 && y > 39 && y < 42;
    api.walkRoute.setEnabled(true);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** The doorway at (80, 40) in the wall x = 80, 2 m wide, with or without its plane. */
  const routeVia = (plane: boolean): void => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
      [{ x: 80, y: 40, z: 94, ...(plane ? { plane: { x: 80, y: 40, nx: 1, ny: 0, half: 1 } } : {}) }, to]) as typeof host.route;
  };
  /** The body runs along y = `y`, one scripted position per tick (2.4 m a tick = 24 m/s here: a fast run, a slow frame rate). */
  const scripted = (xs: number[], y: number): void => {
    let i = 0;
    host.physics = () => { if (i < xs.length) { host.me.x = xs[i++]; host.me.y = y; } };
  };
  const doorways = (): number => api.walkRoute.snapshot().doorways.length;

  it('run 8\'s case: 1 m to the side at 2.4 m a tick, the aim leaves the doorway the tick it is crossed (it stayed on it on main)', () => {
    routeVia(true);
    scripted([72.4, 74.8, 77.2, 79.6, 82.0, 84.4], 41);
    void api.walkTo('Skeleton Warrior', { within: 1.5 });
    run(api, host, 100);
    expect(doorways()).toBe(1);
    for (const x of [74.8, 77.2, 79.6]) { run(api, host, 100); expect(doorways(), `body at x ${x}`).toBe(1); }
    run(api, host, 100); // the body is at x 82.0: it has crossed x = 80 one metre off the doorway point
    expect(doorways()).toBe(0);
  });

  describe('a doorway with no plane (a leap, a floor hatch, a slanted split)', () => {
    it('a fast run directly through it passes it, the tick its step does', () => {
      routeVia(false);
      scripted([72.4, 74.8, 77.2, 79.6, 82.0, 84.4], 40);
      void api.walkTo('Skeleton Warrior', { within: 1.5 });
      run(api, host, 100);
      for (const x of [74.8, 77.2, 79.6]) { run(api, host, 100); expect(doorways(), `body at x ${x}`).toBe(1); }
      run(api, host, 100); // x 82.0: the step 79.6 -> 82.0 went over the point
      expect(doorways()).toBe(0);
    });

    for (const y of [42, 41.5]) {
      it(`a run ${y - 40} m beside it does not pass it (a wall corner cut)`, () => {
        routeVia(false);
        scripted([72.4, 74.8, 77.2, 79.6, 82.0], y);
        void api.walkTo('Skeleton Warrior', { within: 1.5 });
        for (let i = 0; i < 6; i++) { run(api, host, 100); expect(doorways(), `step ${i}`).toBe(1); }
      });
    }

    it('a run 6 m above it (another storey) does not pass it', () => {
      routeVia(false);
      scripted([72.4, 74.8, 77.2, 79.6, 82.0], 40.6); // beside the point: only the fallback could pass it
      const real = host.physics.bind(host);
      host.physics = (dt: number) => { real(dt); host.me.z = 100; };
      void api.walkTo('Skeleton Warrior', { within: 1.5 });
      for (let i = 0; i < 6; i++) { run(api, host, 100); expect(doorways(), `step ${i}`).toBe(1); }
    });

    it('the slow walk is unchanged: passed on it (0.3 m), not before', () => {
      routeVia(false);
      host.wall = null;
      void api.walkTo('Skeleton Warrior', { within: 1.5 });
      let passedAt = -1;
      for (let i = 0; i < 400 && passedAt < 0; i++) { run(api, host, 100); if (doorways() === 0) passedAt = host.me.x; }
      expect(passedAt).toBeGreaterThan(79.4);
      expect(passedAt).toBeLessThan(80.9);
    });
  });

  it('a doorway the body runs by outside its width (the wall beside it) is not passed by the plane', () => {
    routeVia(true);
    scripted([72.4, 74.8, 77.2, 79.6, 82.0], 44); // 4 m off the doorway's centre: past half 1 + the margin
    void api.walkTo('Skeleton Warrior', { within: 1.5 });
    for (let i = 0; i < 6; i++) run(api, host, 100);
    expect(doorways()).toBe(1);
  });

  it('the normal slow walk through the doorway is unchanged: passed on it (0.3 m), not before', () => {
    routeVia(true);
    host.wall = null;
    void api.walkTo('Skeleton Warrior', { within: 1.5 });
    let passedAt = -1;
    for (let i = 0; i < 400 && passedAt < 0; i++) { run(api, host, 100); if (doorways() === 0) passedAt = host.me.x; }
    expect(passedAt).toBeGreaterThan(79.4);
    expect(passedAt).toBeLessThan(80.9);
  });

  it('a doorway on another storey (the body 6 m above its floor) is not passed by crossing its plane', () => {
    routeVia(true);
    scripted([72.4, 74.8, 77.2, 79.6, 82.0], 41);
    const real = host.physics.bind(host);
    host.physics = (dt: number) => { real(dt); host.me.z = 100; };
    void api.walkTo('Skeleton Warrior', { within: 1.5 });
    for (let i = 0; i < 6; i++) run(api, host, 100);
    expect(doorways()).toBe(1);
  });
});

describe('doorAlongRun: the nearest shut door on the run ahead', () => {
  const level = (): boolean => true;
  const run0 = { x: 0, y: 0, z: 0 };
  const path = [{ x: 10, y: 0, z: 0 }, { x: 20, y: 0, z: 0 }, { x: 30, y: 0, z: 0 }];

  it('a door between the body and a point two doorways ahead is found; the nearest first', () => {
    const near = { x: 14, y: 0.3, z: 0 }, far = { x: 26, y: 0, z: 0 };
    expect(doorAlongRun(run0, path, [far, near], 40, level)).toBe(near);
    expect(doorAlongRun(run0, path, [far], 40, level)).toBe(far);
  });

  it('a door off the path, behind the body, beyond the look-ahead, or on another storey is not on the run', () => {
    const side = { x: 14, y: 5, z: 0 }, behind = { x: -3, y: 0, z: 0 }, beyond = { x: 26, y: 0, z: 0 }, up = { x: 14, y: 0, z: 6 };
    expect(doorAlongRun(run0, path, [side, behind], 40, level)).toBeUndefined();
    expect(doorAlongRun(run0, path, [beyond], 12, level)).toBeUndefined();
    expect(doorAlongRun(run0, path, [up], 40, (d, z) => Math.abs(d.z - z) < 1.5)).toBeUndefined();
  });

  it('the lane is a doorway\'s width: a door 1.3 m off the line (a side room\'s, through the wall) is not on the run, one 0.5 m off is', () => {
    expect(DOOR_LANE_M).toBeLessThan(0.8);
    expect(doorAlongRun(run0, path, [{ x: 14, y: 1.3, z: 0 }], 40, level)).toBeUndefined();
    const near = { x: 14, y: 0.5, z: 0 };
    expect(doorAlongRun(run0, path, [near], 40, level)).toBe(near);
  });

  it('the reach is about a second of run at the pace, between 3 m and the cap', () => {
    expect(doorLookaheadReach(0)).toBe(3);
    expect(doorLookaheadReach(12)).toBe(12);
    expect(doorLookaheadReach(300)).toBe(DOOR_LOOKAHEAD_MAX_M);
    expect(DOOR_LOOKAHEAD_MAX_M).toBeLessThanOrEqual(25);
  });

  it('follows the corners of the path: a door round the bend counts, the straight line past the bend does not', () => {
    const bent = [{ x: 10, y: 0, z: 0 }, { x: 10, y: 10, z: 0 }];
    const round = { x: 10, y: 6, z: 0 }, onLine = { x: 16, y: 0, z: 0 };
    expect(doorAlongRun(run0, bent, [round], 40, level)).toBe(round);
    expect(doorAlongRun(run0, bent, [onLine], 40, level)).toBeUndefined();
  });
});

describe('the walk opens a shut door two doorways on before the body reaches it', () => {
  let host: FakeHost;
  let api: AgentApi;
  let usedAt: Array<{ guid: number; bodyX: number }>;
  let trace: string[];
  const state = { open: false };
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    trace = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { trace.push(`${host.t} x${host.me.x.toFixed(1)} ${String(m)}`); });
    state.open = false;
    usedAt = [];
    host.me.cell = ROOM; host.me.x = 55; host.me.y = 40;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 100, y: 40 });
    // The doorways at x 62 and x 90 and, between them, a door at x 76 (14 m from either: in neither doorway). The straight probe does not see it (the walk's
    // own collision knows doors it has not met: a door the client released, one that came into view), so nothing but the look-ahead opens it before the body is on it.
    host.wall = (_x, y) => y > 200;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 62, y: 40, z: 94 }, { x: 90, y: 40, z: 94 }, to]) as typeof host.route;
    const door = host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x: 76, y: 40 });
    // A second shut door 6 m off the line of the run: no way is shut by it.
    const off = host.add({ guid: OFF_DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x: 76, y: 46 });
    const use = host.use;
    host.use = (g: number) => {
      usedAt.push({ guid: g, bodyX: host.me.x });
      if (g === DOOR) { state.open = true; door.physicsState = 0x4; }
      if (g === OFF_DOOR) off.physicsState = 0x4;
      return use(g);
    };
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('opens the door on the run while the body is still well short of it, once, and never the door off the line', async () => {
    const p = api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 120_000 });
    run(api, host, 90_000);
    const r = await p;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const mine = usedAt.filter((u) => u.guid === DOOR);
    expect(mine, trace.join('\n')).toHaveLength(1);
    // About a second of run ahead of the door (the body walks 3.1 m a second), well before the body is on it at x 76.
    expect(mine[0].bodyX).toBeLessThan(75);
    expect(usedAt.filter((u) => u.guid === OFF_DOOR)).toHaveLength(0);
  });
});

describe('the door look-ahead\'s limits', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  const SIDE = 0x7860cccc, BEHIND = 0x7860dddd;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(`x${host.me.x.toFixed(1)} ${String(m)}`); });
    host.me.cell = ROOM; host.me.x = 20; host.me.y = 40;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 160, y: 40 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 24, y: 40, z: 94 }, { x: 150, y: 40, z: 94 }, to]) as typeof host.route;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const door = (guid: number, x: number, y: number): void => { host.add({ guid, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x, y }); };
  const looked = (): string[] => lines.filter((l) => /closed door lies on the run ahead/.test(l));
  const uses = (g: number): number => host.sent.filter((s) => s === `use ${g.toString(16)}`).length;

  it('a lag catch-up (a 25 m step in one tick) is no pace: the door 10 m on is not looked for at 250 m/s', () => {
    host.wall = (_x, y) => y > 200;
    host.objs.get(GOAL)!.x = 90;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 24, y: 40, z: 94 }, { x: 80, y: 40, z: 94 }, to]) as typeof host.route;
    door(DOOR, 55, 40);
    let i = 0;
    const real = host.physics.bind(host);
    host.physics = (dt: number) => { if (i === 0) { i++; return; } if (i === 1) { i++; host.me.x = 45; return; } real(dt); };
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 8; k++) run(api, host, 100);
    expect(host.me.x).toBeGreaterThan(44);
    expect(host.me.x).toBeLessThan(49);
    expect(lines.filter((l) => /going to open|closed door/.test(l)), lines.join('\n')).toEqual([]);
  });

  it('a shut door on a clear straight run (the probe does not see it) is opened before the body reaches it', () => {
    host.wall = (_x, y) => y > 200;
    door(DOOR, 60, 40);
    const use = host.use;
    let bodyAtUse = -1;
    host.use = (g: number) => { if (g === DOOR && bodyAtUse < 0) bodyAtUse = host.me.x; return use(g); };
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 150; k++) run(api, host, 100);
    expect(looked(), lines.join('\n')).toHaveLength(1);
    expect(uses(DOOR)).toBe(1);
    expect(bodyAtUse).toBeLessThan(59);
  });

  it('a door 1.3 m off the line, behind a wall (a side room\'s), is not opened and starts no search', () => {
    host.wall = (x, y) => x > 28 && x < 60 && y > 40.6 && y < 41;
    door(SIDE, 40, 41.3);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 150; k++) run(api, host, 100);
    expect(host.me.x).toBeGreaterThan(40);
    expect(uses(SIDE)).toBe(0);
    expect(looked(), lines.join('\n')).toEqual([]);
    expect(lines.filter((l) => /door search|searching .*door/.test(l))).toEqual([]);
  });

  it('a door on the line the straight way cannot reach (a wall across the run before it) is left alone, not searched for', () => {
    host.wall = (x) => x > 41.5 && x < 42.5;
    host.objs.get(GOAL)!.x = 60;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 24, y: 40, z: 94 }, { x: 56, y: 40, z: 94 }, to]) as typeof host.route;
    door(BEHIND, 43.6, 40);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 120; k++) run(api, host, 100);
    expect(uses(BEHIND)).toBe(0);
    expect(lines.filter((l) => /going to open|closed door/.test(l)), lines.join('\n')).toEqual([]);
  });

  it('a door in the lane that the straight probe cannot reach (a pillar between, off the run) is not looked for until the way to it is clear', () => {
    host.wall = (x, y) => x > 42.2 && x < 42.4 && y > 40.05 && y < 41.2;
    host.objs.get(GOAL)!.x = 60;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 24, y: 40, z: 94 }, { x: 56, y: 40, z: 94 }, to]) as typeof host.route;
    door(BEHIND, 45, 40.7); // 0.7 m off the run: in the lane
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 150; k++) run(api, host, 100);
    const chose = lines.filter((l) => /going to open Door/.test(l));
    // Looked for once the body is past the pillar (clear straight way), never while it stood in the pillar's lee.
    expect(chose.length, lines.join('\n')).toBeGreaterThan(0);
    for (const l of chose) expect(Number(/^x([\d.]+) /.exec(l)![1]), l).toBeGreaterThan(42.6);
    expect(DOOR_REJECT_RETRY_MS).toBeLessThanOrEqual(1000); // asked again within a run's few metres, not after the door is behind
  });

  it('a look-ahead door the body runs past before its Use is dropped, never Used afterwards', () => {
    host.wall = (_x, y) => y > 200;
    host.objs.get(GOAL)!.x = 90;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 24, y: 40, z: 94 }, { x: 80, y: 40, z: 94 }, to]) as typeof host.route;
    door(DOOR, 60, 40);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 150 && !looked().length; k++) run(api, host, 100);
    expect(looked(), lines.join('\n')).toHaveLength(1);
    expect(uses(DOOR)).toBe(0);
    host.me.x = 64; // run on 4 m past the door in one tick (a slow frame)
    for (let k = 0; k < 40; k++) run(api, host, 100);
    expect(uses(DOOR), lines.join('\n')).toBe(0);
  });

  it('with legs leading the aim (a way round a wall), a door on the straight line is not made a detour', () => {
    host.wall = (x, y) => x > 50 && x < 52 && y > 30 && y < 44;
    host.objs.get(GOAL)!.x = 74;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 70, y: 40, z: 94 }, to]) as typeof host.route;
    door(DOOR, 24, 40.5);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 120; k++) run(api, host, 100);
    expect(lines.some((l) => /walk search found/.test(l)), lines.join('\n')).toBe(true); // legs were planned round the wall
    expect(looked(), lines.join('\n')).toEqual([]);
    expect(uses(DOOR)).toBe(0);
  });

  it('the shut doors are listed about twice a second, not every tick', () => {
    host.wall = (_x, y) => y > 200;
    for (let k = 0; k < 30; k++) host.add({ guid: 0x7000 + k, name: 'Barrel', cell: ROOM, x: 30 + k, y: 60 });
    const nearby = vi.spyOn(api, 'nearby');
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    for (let k = 0; k < 50; k++) run(api, host, 100); // 5 s
    const scans = nearby.mock.calls.filter((c) => c[0] === DOOR_SCAN_M).length;
    expect(scans).toBeGreaterThanOrEqual(1);
    expect(scans).toBeLessThanOrEqual(10);
  });
});

describe('planRoute stamps where each plane\'s route comes from', () => {
  it('plane.from is the point before the doorway (the walk\'s start for the first), in global metres', () => {
    vi.useFakeTimers();
    try {
      const host = new FakeHost();
      const api = new AgentApi(host);
      host.me.cell = ROOM; host.me.x = 70; host.me.y = 40;
      const goal = host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 95, y: 40 });
      const pl = (x: number): { x: number; y: number; nx: number; ny: number; half: number } => ({ x, y: 40, nx: 1, ny: 0, half: 1 });
      host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
        [{ x: 80, y: 40, z: 94, plane: pl(80) }, { x: 88, y: 40, z: 94, plane: pl(88) }, to]) as typeof host.route;
      const steps = (api as unknown as { planRoute(gl: { x: number; y: number }, o: unknown): Array<{ x: number; plane?: { x: number; from?: { x: number; y: number } } }> })
        .planRoute(toGlobal(GOAL_ROOM, 95, 40), goal);
      expect(steps).toHaveLength(2);
      const start = toGlobal(ROOM, 70, 40), first = toGlobal(ROOM, 80, 40);
      expect(steps[0].plane!.from).toEqual(start);
      expect(steps[1].plane!.from).toEqual(first);
      expect(steps[1].plane!.x).toBe(toGlobal(ROOM, 88, 40).x);
    } finally { vi.useRealTimers(); }
  });
});
