/**
 * Doors that won't open by hand, with and without the strict playtest's data. #874 made a shut not-by-hand door a wall to the planner while a way round exists;
 * in a strict run the page is also told which doors the playbook's `leverDoors` names an opener for (AgentApi.setDataOpenerDoors), and then:
 *   - a shut not-by-hand door NOT in the set has nothing in the data that opens it: a wall, never planned through; with no way without it the walk ends `lever-only`
 *     naming it (the executor reports that as the guide's data-gap);
 *   - one IN the set is the soft tier: gone round while a way avoids it and every wall, the only way through otherwise (the walk ends `lever-only` at it for the executor's
 *     lever step), and met on the way it is stopped at, never gone round onto a door nothing opens.
 * Without the set (normal play) nothing changes from #874.
 *
 * Dat-free: fake host, invented landblock for the plan tests, the same walled box as verify-agent-lever-doors.ts for the walks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal, type AgentHostObject, type LeverNote } from '../packages/renderer/src/agent/AgentApi.ts';
import { READ_METHODS } from '../packages/renderer/src/agent/claudeControl.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { NOT_IN_VIEW, globalOf, guidTarget, pointTarget } from '../tools/playtest/lever-doors.ts';
import { stopReasonOf } from '../tools/playtest/session.ts';

type P = { x: number; y: number; z: number };
const near = (a: P, b: P): boolean => Math.hypot(a.x - b.x, a.y - b.y) < 2.5;

// ------------------------------------------------------------------------------------------------ plan level

const LB = 0x7b9d0000; // an invented landblock: no real one is meant
const ROOM_FROM = (LB | 0x0101) >>> 0;
const ROOM_TO = (LB | 0x0110) >>> 0;
const SHORT = { x: 76.5, y: 40, z: 94 }; // the short way's doorway, landblock-local
const LONG = { x: 83.5, y: 40, z: 94 }; // the long way's doorway
const D1 = 0x7b9de037; // a door
const D2 = 0x7b9de06f; // another
const GOAL: P = { x: 80, y: 60, z: 94 };
const origin = toGlobal(LB, 0, 0);

describe('planRoute with the playtest\'s doors-with-an-opener set', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  let note: LeverNote;
  let calls: number;
  /** The cell graph: the short way and the long way, each answering only while its doorway is not in the route's `closed` list (`ways` says which exist). */
  const graph = (ways: { short: boolean; long: boolean }) => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) => {
      const closed = opts?.closed ?? [];
      calls++;
      if (ways.short && !closed.some((c) => near(c, SHORT))) return [{ ...SHORT, feet: SHORT.z }, to];
      if (ways.long && !closed.some((c) => near(c, LONG))) return [{ ...LONG, feet: LONG.z }, { x: 80, y: 50, z: 94, feet: 94 }, to];
      return null;
    }) as unknown as typeof host.route;
  };
  /** A shut door ItemUseable No standing in a doorway. */
  const leverDoor = (guid: number, at: P): AgentHostObject =>
    host.add({ guid, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, cell: ROOM_FROM, x: at.x, y: at.y, z: at.z });
  const goalObject = (): AgentHostObject => ({ guid: 0x7b9d0099, name: 'Chest', itemType: 0, objectDescFlags: 0, cell: ROOM_TO, ...GOAL } as AgentHostObject);
  type PlanRoute = (gl: { x: number; y: number }, o: AgentHostObject | null, closed: P[], avoid: P[], quiet: boolean, noDropFirst: boolean, alsoNoLeap: P[], note?: LeverNote) => P[];
  const plan = (o: { quiet?: boolean } = {}): P[] =>
    (api as unknown as { planRoute: PlanRoute }).planRoute(toGlobal(ROOM_TO, GOAL.x, GOAL.y), goalObject(), [], [], o.quiet ?? false, false, [], note);
  const way = (r: P[]): 'short' | 'long' | 'none' => {
    const at = (c: P): boolean => r.some((p) => near({ x: p.x - origin.x, y: p.y - origin.y, z: p.z }, c));
    return at(SHORT) ? 'short' : at(LONG) ? 'long' : 'none';
  };
  const routeLines = (): string[] => lines.filter((l) => /walk route: (routing round|only way through|wall)/.test(l));

  beforeEach(() => {
    vi.useFakeTimers();
    lines = [];
    calls = 0;
    note = AgentApi.leverNote();
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = ROOM_FROM; host.me.x = 80; host.me.y = 30; host.me.z = 94;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('the shorter way is through a door with no opener in the data (D1), the longer through one with an opener (D2): D1 is a wall, the route is the longer way through D2, and says so', () => {
    graph({ short: true, long: true });
    leverDoor(D1, SHORT); leverDoor(D2, LONG);
    api.setDataOpenerDoors([D2]);
    expect(way(plan())).toBe('long');
    expect(note.wall).toBeNull();
    expect(routeLines()).toHaveLength(1);
    expect(routeLines()[0]).toMatch(/only way through: Door #7b9de06f shut and won't open by hand, and the data names an opener for it; no other doorway route, and Door #7b9de037 left out: wall, no opener in the data/);
  });

  it('a door with an opener (D2) on the shorter way and one without (D1) on the longer: the route goes through D2, never round onto D1', () => {
    graph({ short: true, long: true });
    leverDoor(D2, SHORT); leverDoor(D1, LONG);
    api.setDataOpenerDoors([D2]);
    expect(way(plan())).toBe('short');
    expect(note.wall).toBeNull();
    expect(routeLines()[0]).toMatch(/only way through: Door #7b9de06f /);
  });

  it('no way without the door that has no opener in the data: no route, and the plan names the wall (the walk ends on it)', () => {
    graph({ short: true, long: false });
    leverDoor(D1, SHORT);
    api.setDataOpenerDoors([D2]);
    expect(plan()).toEqual([]);
    expect(note.wall).toEqual([D1]);
    expect(routeLines()[0]).toMatch(/wall: Door #7b9de037 shut and won't open by hand, and no opener in the data/);
  });

  it('every lever door a wall (an empty set): the shorter way is walled and so is the longer', () => {
    graph({ short: true, long: true });
    leverDoor(D1, SHORT); leverDoor(D2, LONG);
    api.setDataOpenerDoors([]);
    expect(plan()).toEqual([]);
    expect(note.wall).toEqual([D1]); // the door on the route the plan would have taken
  });

  it('a way that passes neither lever door is taken: round both, whatever the data says', () => {
    graph({ short: true, long: true });
    leverDoor(D1, SHORT);
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) => {
      calls++;
      return (opts?.closed ?? []).some((c) => near(c, SHORT)) ? [{ ...LONG, feet: LONG.z }, to] : [{ ...SHORT, feet: SHORT.z }, to];
    }) as unknown as typeof host.route;
    api.setDataOpenerDoors([D2]);
    expect(way(plan())).toBe('long');
    expect(note.wall).toBeNull();
    expect(routeLines()[0]).toMatch(/routing round Door #7b9de037/);
  });

  it('no set (normal play): as before, a lever door is gone round while a way exists and planned through when it is the only way; nothing is a wall', () => {
    graph({ short: true, long: true });
    leverDoor(D1, SHORT); leverDoor(D2, LONG);
    expect(way(plan())).toBe('short'); // both shut, no way round: the shorter, as #874
    expect(note.wall).toBeNull();
    expect(routeLines()[0]).toMatch(/only way through: Door #7b9de037 shut and won't open by hand \(a lever/);
    graph({ short: true, long: false });
    expect(way(plan())).toBe('short');
    expect(note.wall).toBeNull();
  });

  it('a quiet plan records no wall and says nothing', () => {
    graph({ short: true, long: false });
    leverDoor(D1, SHORT);
    api.setDataOpenerDoors([D2]);
    expect(plan({ quiet: true })).toEqual([]);
    expect(note.wall).toBeNull();
    expect(routeLines()).toEqual([]);
  });

  it('dataOpenerDoors is a read method on purpose: the clear a playtest sends when it ends must reach the page while a player has control (claudeControl.ts says why)', () => {
    expect(READ_METHODS.has('dataOpenerDoors')).toBe(true);
  });

  it('setDataOpenerDoors returns the count, and null clears it', () => {
    expect(api.setDataOpenerDoors([D1, D1, D2])).toBe(2);
    expect(api.setDataOpenerDoors(null)).toBe(0);
    graph({ short: true, long: false });
    leverDoor(D1, SHORT);
    expect(way(plan())).toBe('short'); // cleared: #874
  });
});

// ------------------------------------------------------------------------------------------------ walk level

const LEVER = 0x70145013; // the door in the west doorway
const EAST = 0x8000004a; // the door in the east doorway
const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;

describe('a walk with the playtest\'s doors-with-an-opener set', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    host.me.x = 70; host.me.y = 40;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /**
   * A 7 m box round (80, 40) with a doorway west (76.5, the short way) and east (83.5). The west door is NOT a lever door when the walk's first plan is made (a door far off in
   * a sealed dungeon is not in the client's object list yet: ObjectMaint) and shows ItemUseable No from the first route question on (`westSeenLate`). The east door is a plain door,
   * or (`eastLever`) a shut lever door in view from the start. `west: false` leaves no way but the west one.
   */
  const setup = (o: { westSeenLate?: boolean; eastLever?: boolean; west?: boolean; westLever?: boolean } = {}) => {
    let eastOpen = false;
    host.wall = (x, y) => {
      const onWall = (inBand(x, 76.5, 0.4) || inBand(x, 83.5, 0.4)) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9;
      return onWall && !(inBand(x, 83.5, 0.5) && y > 39.4 && y < 40.6 && eastOpen);
    };
    const west = host.add({ guid: LEVER, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, ...(o.westSeenLate ? {} : { useability: USEABLE_NO }), x: 75.8, y: 40 });
    const east = host.add({ guid: EAST, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, ...(o.eastLever ? { useability: USEABLE_NO } : {}), x: 84.2, y: 40 });
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: 0xa9b40105, x: 80, y: 40 });
    let asked = 0;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) => {
      asked++;
      if (asked === 1 && o.westSeenLate) west.useability = USEABLE_NO; // the door comes into the client's view after the first plan
      const westShut = opts?.closed?.some((c) => Math.hypot(c.x - 76.5, c.y - 40) <= 2.5);
      const eastShut = opts?.closed?.some((c) => Math.hypot(c.x - 83.5, c.y - 40) <= 2.5);
      if (!westShut && o.west !== false) return [{ x: 76.5, y: 40, z: 94 }, to];
      return eastShut ? null : [{ x: 85, y: 40, z: 94 }, { x: 83.5, y: 40, z: 94 }, to];
    }) as typeof host.route;
    const use = host.use;
    host.use = (g: number) => { if (g === east.guid && !o.eastLever) { eastOpen = true; east.physicsState = 0x4; } return use(g); };
  };
  const walk = async () => {
    const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
    run(api, host, 120_000);
    return p;
  };

  it('control: with no set the walk meets the late-seen door, goes round it by the east door, and gets there (#874)', async () => {
    setup({ westSeenLate: true });
    const r = await walk();
    expect(r.ok).toBe(true);
    expect(host.sent).toContain(`use ${EAST.toString(16)}`);
    expect(r.reason).toBeUndefined();
  });

  it('with the set, a door the data has an opener for, met on the way, ends the walk lever-only AT it: not gone round by the east door, not used', async () => {
    setup({ westSeenLate: true });
    api.setDataOpenerDoors([LEVER]);
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(r.reason).toEqual({ kind: 'lever-only', doors: [{ guid: LEVER, name: 'Door' }] });
    expect(host.sent).not.toContain(`use ${LEVER.toString(16)}`);
    expect(host.sent).not.toContain(`use ${EAST.toString(16)}`);
    expect(lines.some((l) => /Door #70145013 shut, and it won't open by hand .*the data names an opener for it: ending here for it, not going round/.test(l))).toBe(true);
  });

  it('with the set, that door met while a door nothing opens stands on the other way (the east one, in view): still ends at the door with the opener, never onto the wall', async () => {
    setup({ westSeenLate: true, eastLever: true });
    api.setDataOpenerDoors([LEVER]);
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(r.reason).toEqual({ kind: 'lever-only', doors: [{ guid: LEVER, name: 'Door' }] });
    expect(host.sent).not.toContain(`use ${EAST.toString(16)}`);
  });

  // The playtest walks to a switch it cannot see by its point (lever-doors.ts): that walk must say which lever door stops it, and the guid walk must say "not in view".
  it('with the set, a walk to a POINT behind such a door ends lever-only too, and a guid nothing answers to reads as not in view', async () => {
    setup({ westSeenLate: true });
    api.setDataOpenerDoors([LEVER]);
    const point = { cell: 0xa9b40105, x: 80, y: 40, z: 94 };
    const { target, z } = pointTarget(point);
    const p = api.walkTo(target, { within: 1.5, z, knownGoal: { cell: point.cell, ...globalOf(point), z } });
    run(api, host, 120_000);
    const r = await p;
    expect(stopReasonOf({ reason: r.reason })).toEqual({ kind: 'lever-only', doors: [{ guid: LEVER, name: 'Door' }] });
    const q = api.walkTo(guidTarget(0x70145123), {});
    run(api, host, 2000);
    expect((await q).message).toMatch(NOT_IN_VIEW);
    // walkTo's other wording for an id it does not hold.
    expect('no object #70145123 in view (it died, left, or was never seen here)').toMatch(NOT_IN_VIEW);
  });

  it('with the set, a door NOT in it met on the way is a wall: gone round it by the east door when that way is open', async () => {
    setup({ westSeenLate: true });
    api.setDataOpenerDoors([0x70145099]);
    const r = await walk();
    expect(r.ok).toBe(true);
    expect(host.sent).toContain(`use ${EAST.toString(16)}`);
    expect(host.sent).not.toContain(`use ${LEVER.toString(16)}`);
  });

  it('with the set, the way round a door met is itself through a door nothing opens: the walk ends lever-only naming the wall', async () => {
    setup({ westSeenLate: true, eastLever: true });
    api.setDataOpenerDoors([]);
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(r.reason?.kind).toBe('lever-only');
    expect(r.reason?.doors.map((d) => d.guid)).toEqual([EAST]);
    expect(host.sent).not.toContain(`use ${EAST.toString(16)}`);
  });

  it('with the set, the only way there is through a door in view that nothing opens: the walk ends at once, before it moves, naming that door and saying there is no opener in the data', async () => {
    setup({ eastLever: true });
    host.object(EAST)!.useability = USEABLE_NO;
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) =>
      (opts?.closed?.some((c) => Math.hypot(c.x - 76.5, c.y - 40) <= 2.5) ? null : [{ x: 76.5, y: 40, z: 94 }, to])) as typeof host.route;
    api.setDataOpenerDoors([EAST]); // an opener for another door; the west one has none
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(r.reason).toEqual({ kind: 'lever-only', doors: [{ guid: LEVER, name: 'Door' }] });
    expect(r.message).toMatch(/no opener in the data: a wall/);
    expect(host.me.x).toBeCloseTo(70, 0); // never walked toward it
    expect(host.sent.filter((s) => s.startsWith('use'))).toEqual([]);
  });

  it('control: the same only-way door with no set is not refused before the walk moves (the walker plans through it, as in #874)', async () => {
    setup({});
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) =>
      (opts?.closed?.some((c) => Math.hypot(c.x - 76.5, c.y - 40) <= 2.5) ? null : [{ x: 76.5, y: 40, z: 94 }, to])) as typeof host.route;
    const r = await walk();
    expect(r.message).not.toMatch(/no opener in the data/);
    expect(lines.some((l) => /walk route: only way through: Door #70145013 shut and won't open by hand \(a lever/.test(l))).toBe(true);
    expect(lines.some((l) => /walk route: wall/.test(l))).toBe(false);
    expect(host.sent).not.toContain(`use ${LEVER.toString(16)}`);
  });
});
