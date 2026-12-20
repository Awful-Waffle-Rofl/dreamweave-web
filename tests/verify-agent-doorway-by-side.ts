/**
 * Run 9's hub walk (2026-12-20): the doorway at the foot of the Facility Hub's ramp was still missed, and the body turned back up it.
 * The crossing test fired on every tick step of 4 m or less and on none above it, and the walker had a gap of about 1.6 s with no tick
 * while it ran 12 m/s down the ramp (about 20 m). The pass loop also looked only at route[0], and only with no legs, so one miss
 * blocked every doorway after it for good. Now:
 *  (1) a doorway with a plane is passed by SIDE: the body on its far side (the way the route goes on), inside its width, on its storey;
 *  (2) the step cap is the walk's teleport limit (PORTAL_JUMP_M), not 4 m, and the step is from the last tick (tickFrom);
 *  (3) passing is monotone: every doorway the body is past goes, with or without legs, and a later one it stands past takes the earlier
 *      ones along;
 *  (4) a leg is never aimed at a doorway the body is already past;
 *  (5) a rejected run's tick near a doorway is traced, with the tick gap and the step.
 * Simulated clocks only. The real AgentApi on the fake host (tests/_harness/agentFake.ts) with a scripted body for the run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, DOORWAY_STEP_MAX_M, doorwayBeyond, doorwayCrossed, doorwayLevel, planelessPassed, type DoorPlane } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

/** A doorway in the wall x = 0, 2 m wide, facing +x. */
const PLANE: DoorPlane = { x: 0, y: 0, nx: 1, ny: 0, half: 1 };

describe('doorwayBeyond: the body on the far side, inside the width', () => {
  const next = { x: 10, y: 0 };
  it('past the plane inside the width is beyond, however it got there', () => {
    expect(doorwayBeyond(PLANE, { x: 0.5, y: 0.2 }, next)).toBe(true);
    expect(doorwayBeyond(PLANE, { x: 9.7, y: -1 }, next)).toBe(true);
    expect(doorwayBeyond(PLANE, { x: 11.9, y: 1.4 }, next)).toBe(true);
  });

  it('not past the depth of the way on plus 2 m: a hairpin\'s return leg in the strip behind the doorway is not "beyond"', () => {
    expect(doorwayBeyond(PLANE, { x: 12.1, y: 0 }, next)).toBe(false);
    expect(doorwayBeyond(PLANE, { x: 25, y: 1.4 }, next)).toBe(false);
    // The next point on the plane: the fixed cap (6 m) from the side the route came from.
    const along = { x: 0, y: 10 };
    expect(doorwayBeyond({ ...PLANE, from: { x: -6, y: 0 } }, { x: 5.9, y: 0 }, along)).toBe(true);
    expect(doorwayBeyond({ ...PLANE, from: { x: -6, y: 0 } }, { x: 6.1, y: 0 }, along)).toBe(false);
  });

  it('short of the plane, or on it, is not beyond', () => {
    expect(doorwayBeyond(PLANE, { x: -0.5, y: 0 }, next)).toBe(false);
    expect(doorwayBeyond(PLANE, { x: 0.01, y: 0 }, next)).toBe(false);
    expect(doorwayBeyond(PLANE, { x: -9, y: 0 }, next)).toBe(false);
  });

  it('beside the plane outside the width (walking along the wall past the opening) is not beyond; the margin is a body\'s radius', () => {
    expect(doorwayBeyond(PLANE, { x: 4, y: 4 }, next)).toBe(false);
    expect(doorwayBeyond(PLANE, { x: 4, y: 1.45 }, next)).toBe(true);
    expect(doorwayBeyond(PLANE, { x: 4, y: 1.55 }, next)).toBe(false);
  });

  it('the way on is the next point\'s side, else away from where the route came from, else unknown (not beyond)', () => {
    expect(doorwayBeyond(PLANE, { x: -2, y: 0 }, { x: -10, y: 0 })).toBe(true);
    const alongWall = { x: 0, y: 10 }; // on the plane
    expect(doorwayBeyond({ ...PLANE, from: { x: -6, y: 0 } }, { x: 3, y: 0 }, alongWall)).toBe(true);
    expect(doorwayBeyond({ ...PLANE, from: { x: -6, y: 0 } }, { x: -3, y: 0 }, alongWall)).toBe(false);
    expect(doorwayBeyond(PLANE, { x: 3, y: 0 }, alongWall)).toBe(false);
  });
});

describe('planelessPassed: the geometry of the last step, no walk-memo', () => {
  const P = { x: 10, y: 0, z: 0 };
  it('on it (0.3 m) or a run\'s step whose closest approach lies on the step within 1 m with the next point further along', () => {
    expect(planelessPassed(P, { x: 8, y: 0.2 }, { x: 10.1, y: 0.2 }, 0, { x: 20, y: 0 })).toBe(true);
    expect(planelessPassed(P, { x: 2, y: 0.7 }, { x: 14, y: 0.7 }, 0, { x: 20, y: 0 })).toBe(true);
    expect(planelessPassed(P, { x: 2, y: 1.2 }, { x: 14, y: 1.2 }, 0, { x: 20, y: 0 })).toBe(false);
    expect(planelessPassed(P, { x: 2, y: 0.7 }, { x: 14, y: 0.7 }, 0, { x: 0, y: 0 })).toBe(false);
    expect(planelessPassed(P, { x: 12, y: 0.7 }, { x: 16, y: 0.7 }, 0, { x: 20, y: 0 })).toBe(false);
  });
  it('a slow step (under 1 m) is not widened, a step over the teleport limit is no step, another storey is no pass', () => {
    expect(planelessPassed(P, { x: 9.5, y: 0.7 }, { x: 10.2, y: 0.7 }, 0, { x: 20, y: 0 })).toBe(false);
    expect(planelessPassed(P, { x: -40, y: 0.7 }, { x: 14, y: 0.7 }, 0, { x: 20, y: 0 })).toBe(false);
    expect(planelessPassed(P, { x: 2, y: 0.7 }, { x: 14, y: 0.7 }, 6, { x: 20, y: 0 })).toBe(false);
  });
});

describe('doorwayLevel: stacked storeys', () => {
  it('the body on the doorway\'s own floor is on its level, one a storey above or below is not', () => {
    const door = { z: 0, zTop: 6 };
    expect(doorwayLevel(door, 0)).toBe(true);
    expect(doorwayLevel(door, 3)).toBe(true);
    expect(doorwayLevel(door, 6)).toBe(false);
    expect(doorwayLevel(door, -6)).toBe(false);
    expect(doorwayLevel({}, 99)).toBe(true);
  });
});

describe('doorwayCrossed: the step cap is the teleport limit', () => {
  it('a 20 m tick (1.6 s at 12 m/s) that crossed the plane inside its width is a pass; a teleport is not', () => {
    expect(DOORWAY_STEP_MAX_M).toBe(40);
    expect(doorwayCrossed(PLANE, { x: -12, y: 0.5 }, { x: 8, y: 0.5 }, { x: 20, y: 0 })).toBe(true);
    expect(doorwayCrossed(PLANE, { x: -30, y: 0.5 }, { x: 15, y: 0.5 }, { x: 20, y: 0 })).toBe(false);
  });
});

const ROOM = 0xa9b40105;
const GOAL_ROOM = 0xa9b40106;
const GOAL = 0x8000004b;
/** Global x of landblock-local 0 in the fake host's landblock (0xA9 * 192). */
const GX = 0xa9 * 192;

describe('the walker passes a doorway by side after a long tick gap', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(`x${host.me.x.toFixed(1)} ${String(m)}`); });
    host.me.cell = ROOM; host.me.x = 60; host.me.y = 40;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 110, y: 40 });
    // A wall far off the way: the walk has a probe, nothing is in the run's way.
    host.wall = (_x, y) => y > 200;
    api.walkRoute.setEnabled(true);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const plane = (x: number): { x: number; y: number; nx: number; ny: number; half: number } => ({ x, y: 40, nx: 1, ny: 0, half: 1 });
  /** The doorways at the given local x (each in a wall facing +x, 2 m wide), `bare` ones with no plane. */
  const routeVia = (xs: number[], bare: number[] = []): void => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
      [...xs.map((x) => ({ x, y: 40, z: 94, ...(bare.includes(x) ? {} : { plane: { ...plane(x), from: { x: 60, y: 40 } } }) })), to]) as typeof host.route;
  };
  /** The body's place on each of the next ticks, then the host's own physics. */
  const scripted = (pts: Array<[number, number]>): void => {
    let i = 0;
    const real = host.physics.bind(host);
    host.physics = (dt: number) => { if (i < pts.length) { host.me.x = pts[i][0]; host.me.y = pts[i][1]; i++; } else real(dt); };
  };
  const doorways = (): number => api.walkRoute.snapshot().doorways.length;
  const ticks = (n: number): void => { for (let i = 0; i < n; i++) run(api, host, 100); };

  it('run 9\'s shape: a 10 m gap past the ramp doorway, 1 m to the side, is passed and the body is not turned back', () => {
    routeVia([80]);
    scripted([[60, 40], [62.4, 41], [72.4, 41], [82.4, 41]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways()).toBe(1);
    ticks(1); // the 10 m step 72.4 -> 82.4 went over the plane
    expect(doorways()).toBe(0);
    ticks(30);
    expect(host.me.x, lines.join('\n')).toBeGreaterThan(82.4);
  });

  it('a body already beyond the plane, having crossed it outside its width (round a wall corner), is passed once it is in line with the opening', () => {
    routeVia([80]);
    scripted([[60, 40], [72.4, 44.5], [82.4, 44.5], [84, 41]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways(), 'beyond but 4.5 m along the wall: not through the opening').toBe(1);
    ticks(1); // x 84, y 41: beyond, inside the width: no step crossed the plane there, the side says it is passed
    expect(doorways()).toBe(0);
  });

  it('two doorways skipped in one long tick are both dropped', () => {
    routeVia([80, 86]);
    scripted([[60, 40], [62.4, 41], [72.4, 41], [91, 41]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways()).toBe(2);
    ticks(1);
    expect(doorways()).toBe(0);
  });

  it('a doorway an earlier one the body could not pass stands in front of is dropped with it: the body is past the later one and nearer it', () => {
    // The first (no plane, 3 m off the run: no rule passes it) would block the later doorway for good.
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) =>
      [{ x: 75, y: 43, z: 94 }, { x: 86, y: 40, z: 94, plane: { ...plane(86), from: { x: 60, y: 40 } } }, to]) as typeof host.route;
    scripted([[60, 40], [62.4, 41], [72.4, 41], [90, 41]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways()).toBe(2);
    ticks(1);
    expect(doorways(), lines.join('\n')).toBe(0);
  });

  it('a doorway on another storey (the body 6 m above its floor) is not passed by side', () => {
    routeVia([80]);
    scripted([[60, 40], [62.4, 41], [72.4, 41], [82.4, 41], [84, 41]]);
    const real = host.physics.bind(host);
    host.physics = (dt: number) => { real(dt); host.me.z = 100; };
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(6);
    expect(doorways()).toBe(1);
  });

  it('walking along the wall past the opening (beyond the plane, outside the width) is not a pass', () => {
    routeVia([80]);
    scripted([[60, 40], [72.4, 46], [82.4, 46], [86, 46], [90, 46]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(6);
    expect(doorways()).toBe(1);
  });

  it('with search legs leading the aim, a doorway the body stands past is dropped at once (the pass loop is not gated on there being no legs)', () => {
    // A slab across the straight way: the walk searches round it and its legs lead the aim to the doorway at x 80.
    host.wall = (x, y) => x > 64 && x < 66 && y > 30 && y < 44;
    routeVia([80]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(1);
    expect(lines.some((l) => /walk search found/.test(l)), lines.join('\n')).toBe(true);
    expect(doorways()).toBe(1);
    host.me.x = 84; host.me.y = 40.5; // the run goes on past the doorway while the search's legs are still the aim
    ticks(1);
    expect(doorways(), lines.join('\n')).toBe(0);
  });

  it('a leg is never aimed at a doorway the body already stands past (a fresh route that still lists it)', () => {
    host.me.x = 84; host.me.y = 40;
    routeVia([80, 100]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(2);
    const straight = lines.filter((l) => /walk leg straight/.test(l));
    expect(straight.length, lines.join('\n')).toBeGreaterThan(0);
    // The first leg is to the doorway at x 100, not back to the one at x 80 (global x GX + 80).
    expect(straight[0]).not.toContain(`to (${(GX + 80).toFixed(1)},`);
  });

  it('a no-plane doorway the run\'s 10 m tick went straight over is passed (the cap is the teleport limit, not 4 m)', () => {
    routeVia([80], [80]);
    scripted([[60, 40], [62.4, 40], [72.4, 40], [82.4, 40]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways()).toBe(1);
    ticks(1);
    expect(doorways()).toBe(0);
  });

  it('a hairpin: the body stands in the strip behind the LAST doorway (the return leg), deeper than the way on goes: nothing is dropped', () => {
    // Out east to the doorway at x 50, round, and back west through the doorway at x 30 (facing west) to the goal at x 25: the body starts at x 10,
    // in the strip behind the return doorway, 20 m past its plane with the goal only 5 m past it.
    host.objs.get(GOAL)!.x = 25; host.objs.get(GOAL)!.y = 41.5;
    host.me.x = 10;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [
      { x: 50, y: 40, z: 94, plane: { x: 50, y: 40, nx: 1, ny: 0, half: 1, from: { x: 10, y: 40 } } },
      { x: 30, y: 41.5, z: 94, plane: { x: 30, y: 41.5, nx: -1, ny: 0, half: 1, from: { x: 50, y: 40 } } }, to]) as typeof host.route;
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways(), lines.join('\n')).toBe(2);
  });

  it('the skip-ahead refuses to skip an `across` step (a drop or leap likewise) before the later doorway', () => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [
      { x: 70, y: 47, z: 94, across: true },
      { x: 80, y: 40, z: 94, plane: { ...plane(80), half: 8, from: { x: 70, y: 47 } } }, to]) as typeof host.route;
    scripted([[60, 40], [62.4, 41], [72.4, 41], [84, 41]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(2);
    expect(doorways(), lines.join('\n')).toBe(2);
    ticks(2); // the body is now 4 m past the doorway at x 80; the across step before it is walked, never skipped
    expect(doorways(), lines.join('\n')).toBe(2);
  });

  it('the skip-ahead refuses to skip an earlier doorway that is nearer the body than the later one', () => {
    // A (plane, 5 m to the side of the run, narrow) is not passed; B (wide) is, and the body is nearer A than B.
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [
      { x: 88, y: 46, z: 94, plane: { x: 88, y: 46, nx: 1, ny: 0, half: 1, from: { x: 60, y: 40 } } },
      { x: 86, y: 40, z: 94, plane: { x: 86, y: 40, nx: 1, ny: 0, half: 6, from: { x: 88, y: 46 } } }, to]) as typeof host.route;
    scripted([[60, 40], [62.4, 41], [72.4, 41], [90, 44]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    expect(doorways()).toBe(2);
    ticks(1);
    expect(doorways(), lines.join('\n')).toBe(2);
  });

  it('the skip-ahead needs the later doorway on the body\'s own floor: a tall opening whose top reaches the floor above does not admit it', () => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [
      { x: 88, y: 46, z: 94, plane: { x: 88, y: 46, nx: 1, ny: 0, half: 1, from: { x: 60, y: 40 } } },
      { x: 86, y: 40, z: 94, feet: 94, top: 104, plane: { x: 86, y: 40, nx: 1, ny: 0, half: 6, from: { x: 88, y: 46 } } }, to]) as typeof host.route;
    scripted([[60, 40], [62.4, 41], [72.4, 41], [90, 41]]);
    const real = host.physics.bind(host);
    host.physics = (dt: number) => { real(dt); host.me.z = 100; }; // the floor above: inside the tall opening's band, 6 m over its own floor
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(4);
    expect(doorways(), lines.join('\n')).toBe(2);
  });

  it('with search legs under way, a planeless doorway the last step went by is dropped (not only a plane)', () => {
    host.wall = (x, y) => x > 64 && x < 66 && y > 30 && y < 44;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 70, y: 40.7, z: 94 }, to]) as typeof host.route;
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(1);
    expect(lines.some((l) => /walk search found/.test(l)), lines.join('\n')).toBe(true);
    expect(doorways()).toBe(1);
    host.me.x = 76; host.me.y = 40; // 16 m on, 0.7 m beside the point: not within 0.3 m of the step, within the run's 1 m, 6 m from it
    ticks(1);
    expect(doorways(), lines.join('\n')).toBe(0);
  });

  it('with search legs under way the walk-memo\'s "the next point is a straight walk from here" does not pass a planeless doorway 2 m off (it would cut the legs short)', () => {
    host.wall = (x, y) => x > 64 && x < 66 && y > 30 && y < 44;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 90, y: 41.5, z: 94 }, to]) as typeof host.route;
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(1);
    expect(lines.some((l) => /walk search found/.test(l)), lines.join('\n')).toBe(true);
    expect(doorways()).toBe(1);
    host.me.x = 88; host.me.y = 41.6; // 2 m from the point, not past it by the step's geometry; the way on from here is a straight walk
    ticks(1);
    expect(doorways(), lines.join('\n')).toBe(1);
  });

  it('a replan between two ticks (prev cleared) does not hide the step: a 33 m tick over a planeless doorway 0.7 m aside is passed', () => {
    // An NPC steps onto the leg: the walk plans round it once (prev = null), then the next tick covers 33 m.
    host.physics = () => undefined; // the body stands where the test puts it
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 90, y: 40.7, z: 94 }, to]) as typeof host.route;
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(1);
    host.add({ guid: 0x80002203, name: 'Wandering Pathwarden', itemType: 0x10, objectDescFlags: 0, cell: ROOM, x: 66, y: 40 });
    for (let i = 0; i < 40 && !lines.some((l) => /a body stands on the way/.test(l)); i++) ticks(1);
    expect(lines.some((l) => /a body stands on the way/.test(l)), lines.join('\n')).toBe(true);
    expect(doorways()).toBe(1);
    host.me.x = 93; host.me.y = 40; // 33 m on from where the last tick saw it (under the teleport limit)
    ticks(1);
    expect(doorways(), lines.join('\n')).toBe(0);
  });

  it('the slow walk is unchanged: passed within the straight-walk reach of the doorway, not before', () => {
    routeVia([80]);
    host.me.x = 70;
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    let passedAt = -1;
    for (let i = 0; i < 400 && passedAt < 0; i++) { run(api, host, 100); if (doorways() === 0) passedAt = host.me.x; }
    expect(passedAt).toBeGreaterThan(77.4);
    expect(passedAt).toBeLessThan(81.2);
  });

  it('a rejected run\'s tick near a doorway is traced with the tick gap and the step', () => {
    routeVia([80]);
    scripted([[60, 40], [72.4, 46], [82.4, 46]]);
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 });
    ticks(3);
    const l = lines.find((x) => /doorway at \(.*\) not passed: tick gap/.test(x));
    expect(l, lines.join('\n')).toBeDefined();
    expect(l).toMatch(/tick gap \d+ ms, step 13\.8 m, side -20\.0 -> -7\.6, lateral 6\.0 of 1\.0, level ok/);
  });
});
