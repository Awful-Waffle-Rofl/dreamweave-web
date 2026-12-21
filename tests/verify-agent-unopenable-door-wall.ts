/**
 * A door that is shut and won't open by hand is a wall to the route planner, like a door found locked: the walk's own cell
 * route chose a dead-end door (ItemUseable No, no lever or plate link) twice in a strict playtest, though routes round it
 * existed. planRoute leaves such a door out of the route while another route exists; when it is the only way it plans
 * through it as before (the walk's route trace says so), and a door standing open is no wall. One search when no such door lies on the
 * route; the doors a walk went round and its route line belong to that walk alone.
 *
 * Dat-free: a fake host whose cell graph is two doorways, west (the short way) and east (the long way), each answering
 * only while its doorway is not in the route's `closed` list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

type P = { x: number; y: number; z: number };
const LB = 0x7b9d0000; // an invented landblock: no real one is meant
const ROOM_FROM = (LB | 0x0101) >>> 0;
const ROOM_TO = (LB | 0x0110) >>> 0;
const WEST = { x: 76.5, y: 40, z: 94 }; // the short way's doorway, landblock-local
const EAST = { x: 83.5, y: 40, z: 94 }; // the long way's doorway
const WEST_DOOR = 0x7b9de037;
const EAST_DOOR = 0x7b9de06f;
const GOAL: P = { x: 80, y: 60, z: 94 };

const near = (a: P, b: P): boolean => Math.hypot(a.x - b.x, a.y - b.y) < 2.5;

describe('planRoute: a shut door that won\'t open by hand is a wall', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  let closedSeen: P[][];
  let calls: number;
  /** The walk's own value (AgentApi.leverNote), as walkTo makes it: only a plan given one traces or records. */
  let note: { round: Set<number>; said: string };
  /** The cell graph: the west way (when `west`), the east way (when `east`); a way answers only while its doorway is not closed. */
  const graph = (ways: { west: boolean; east: boolean }) => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) => {
      const closed = opts?.closed ?? [];
      closedSeen.push(closed);
      calls++;
      if (ways.west && !closed.some((c) => near(c, WEST))) return [{ ...WEST, feet: WEST.z }, to];
      if (ways.east && !closed.some((c) => near(c, EAST))) return [{ x: 83.5, y: 40, z: 94, feet: 94 }, { x: 80, y: 50, z: 94, feet: 94 }, to];
      return null;
    }) as unknown as typeof host.route;
  };
  const door = (guid: number, at: P, extra: Partial<AgentHostObject> = {}): AgentHostObject =>
    host.add({ guid, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM_FROM, x: at.x, y: at.y, z: at.z, ...extra });
  const goalObject = (): AgentHostObject => ({ guid: 0x7b9d0099, name: 'Chest', itemType: 0, objectDescFlags: 0, cell: ROOM_TO, ...GOAL } as AgentHostObject);
  type PlanRoute = (gl: { x: number; y: number }, o: AgentHostObject | null, closed: P[], avoid: P[], quiet: boolean, noDropFirst: boolean, alsoNoLeap: P[], note?: { round: Set<number>; said: string }) => P[];
  /** planRoute as a walk calls it (with the walk's note) unless `withNote` is false (approach, the line-of-fire check, the attack run-up). */
  const plan = (o: { withNote?: boolean; quiet?: boolean; closed?: P[] } = {}): P[] =>
    (api as unknown as { planRoute: PlanRoute }).planRoute(toGlobal(ROOM_TO, GOAL.x, GOAL.y), goalObject(), o.closed ?? [], [], o.quiet ?? false, false, [], o.withNote === false ? undefined : note);
  const routeLines = (): string[] => lines.filter((l) => /walk route: (routing round|only way through)/.test(l));
  const lockedOnly = (): number[] | null => (api as unknown as { lastLockedOnly: number[] | null }).lastLockedOnly;
  const origin = toGlobal(LB, 0, 0);
  /** Which doorway (west or east) the planned route passes through. */
  const way = (r: P[]): 'west' | 'east' | 'none' => {
    const at = (c: P): boolean => r.some((p) => near({ x: p.x - origin.x, y: p.y - origin.y, z: p.z }, c));
    return at(WEST) ? 'west' : at(EAST) ? 'east' : 'none';
  };

  beforeEach(() => {
    vi.useFakeTimers();
    lines = [];
    closedSeen = [];
    calls = 0;
    note = AgentApi.leverNote();
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = ROOM_FROM; host.me.x = 80; host.me.y = 30; host.me.z = 94;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('two ways, the shorter through a shut door ItemUseable No: the route goes the other way, and the trace says it went round', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    expect(way(plan())).toBe('east');
    expect(closedSeen[0].some((c) => near(c, WEST))).toBe(false); // the first search is the as-before one
    expect(closedSeen.at(-1)!.some((c) => near(c, WEST))).toBe(true); // the second asks the door's doorway closed
    expect(note.round).toEqual(new Set([WEST_DOOR]));
    expect(lines.some((l) => /\[AC:Agent\] walk route: routing round Door #7b9de037: shut and won't open by hand .* another doorway route exists/.test(l))).toBe(true);
  });

  it('the only way goes through such a door: the route still goes through it, and the trace says it is the only way', () => {
    graph({ west: true, east: false });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    expect(way(plan())).toBe('west');
    expect(note.round.size).toBe(0); // not gone round
    expect(lockedOnly()).toBeNull(); // the door was never found locked: the locked-door signal is not the one that fires
    expect(lines.some((l) => /\[AC:Agent\] walk route: only way through: Door #7b9de037 shut and won't open by hand/.test(l))).toBe(true);
    // Control: the same graph asked with the door usable by hand gives the same route and no signal.
    host.objs.clear();
    door(WEST_DOOR, WEST, { useability: 0 });
    expect(way(plan())).toBe('west');
    expect(routeLines()).toHaveLength(1); // still only the first plan's line
  });

  it('the same door seen open is passable: the route may use it, and nothing remembers it was shut', () => {
    graph({ west: true, east: true });
    const d = door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    expect(way(plan())).toBe('east'); // shut: round it
    d.physicsState = 0x4; // its lever opened it (ethereal)
    expect(way(plan())).toBe('west');
    expect(closedSeen.at(-1)!.some((c) => near(c, WEST))).toBe(false);
    d.physicsState = 0; // it swung shut again
    expect(way(plan())).toBe('east');
  });

  it('a shut door that IS usable by hand is not avoided (a Use opens it: the walk\'s ordinary door handling)', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: 0x8 }); // ItemUseable Remote: opens by hand
    expect(way(plan())).toBe('west');
    expect(closedSeen.every((c) => !c.some((p) => near(p, WEST)))).toBe(true);
    expect(lines.some((l) => /won't open by hand/.test(l))).toBe(false);
  });

  it('a door the client refused by hand this session counts too (no ItemUseable on it)', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST);
    expect(way(plan())).toBe('west');
    (api as unknown as { doorsRefusedByHand: Set<number> }).doorsRefusedByHand.add(WEST_DOOR);
    expect(way(plan())).toBe('east');
  });

  it('both ways shut and not by hand: no way round either, so planned through the shorter (only that door is named)', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    door(EAST_DOOR, EAST, { useability: USEABLE_NO });
    expect(way(plan())).toBe('west');
    expect(routeLines()[0]).toMatch(/only way through: Door #7b9de037 /); // the one on the route planned through, and only it
  });

  it('a door of another landblock is not this plan\'s wall', () => {
    graph({ west: true, east: true });
    host.add({ guid: 0x7b9ee037, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, cell: (0x7b9e0105 >>> 0), x: WEST.x, y: WEST.y, z: WEST.z });
    expect(way(plan())).toBe('west');
  });

  // ---- Cost: the as-before route first, a second search only when a shut door that won't open by hand is on it ----

  it('route searches: one when no such door exists, one when it lies off the route, two when it is on the route (round it, or the only way)', () => {
    graph({ west: true, east: true });
    plan();
    expect(calls, 'no lever door at all').toBe(1);
    door(0x7b9de0aa, { x: 150, y: 150, z: 94 }, { useability: USEABLE_NO }); // shut and not by hand, far from any doorway the route uses
    calls = 0; closedSeen = [];
    expect(way(plan())).toBe('west');
    expect(calls, 'a lever door in the landblock but off the route').toBe(1);
    expect(closedSeen[0].some((c) => near(c, { x: 150, y: 150, z: 94 })), 'the first search is the as-before one: that door is not in it').toBe(false);
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    calls = 0;
    expect(way(plan())).toBe('east');
    expect(calls, 'on the route, another way exists').toBe(2);
    graph({ west: true, east: false });
    calls = 0;
    expect(way(plan())).toBe('west');
    expect(calls, 'on the route, the only way').toBe(2);
  });

  // ---- A door already in closed or found locked is the same doorway: listed once ----

  it('a door already in `closed` is not listed twice (and is no lever door: one search)', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    const g = toGlobal(ROOM_FROM, WEST.x, WEST.y);
    expect(way(plan({ closed: [{ x: g.x, y: g.y, z: WEST.z }] }))).toBe('east');
    expect(closedSeen[0].filter((c) => near(c, WEST))).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('a door found locked and not by hand is not listed twice either', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    const g = toGlobal(ROOM_FROM, WEST.x, WEST.y);
    (api as unknown as { lockedDoors: Map<number, unknown> }).lockedDoors.set(WEST_DOOR, { cell: ROOM_FROM, x: g.x, y: g.y, z: WEST.z, why: 'locked', at: 0, sides: [], tries: 2 });
    expect(way(plan())).toBe('east');
    expect(closedSeen[0].filter((c) => near(c, WEST))).toHaveLength(1);
    expect(calls).toBe(1);
  });

  // ---- Who traces and who records ----

  it('only a plan given the walk\'s note traces or records; a quiet plan never does', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    expect(way(plan({ withNote: false }))).toBe('east'); // approach, the line-of-fire check, the run-up: same route, no note
    expect(way(plan({ quiet: true }))).toBe('east');
    expect(routeLines()).toEqual([]);
    expect(note.round.size).toBe(0);
    expect(way(plan())).toBe('east');
    expect(routeLines()).toHaveLength(1);
    expect(note.round).toEqual(new Set([WEST_DOOR]));
    plan(); // the same answer again in the same walk: said once
    expect(routeLines()).toHaveLength(1);
  });
});

describe('a walk and the doors it went round', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;
  const LEVER = 0x70145013;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    host.me.x = 70; host.me.y = 40;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const roundLines = (): number => lines.filter((l) => /walk route: routing round Door #70145013/.test(l)).length;
  /** The lever door shut in the west doorway (x 76.5), a plain door in the east one (83.5): the west way is the short one. */
  const setup = () => {
    let eastOpen = false;
    host.wall = (x, y) => {
      const onWall = (inBand(x, 76.5, 0.4) || inBand(x, 83.5, 0.4)) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9;
      return onWall && !(inBand(x, 83.5, 0.5) && y > 39.4 && y < 40.6 && eastOpen);
    };
    host.add({ guid: LEVER, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, x: 75.8, y: 40 });
    const east = host.add({ guid: 0x8000004a, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 84.2, y: 40 });
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, cell: 0xa9b40105, x: 80, y: 40 });
    host.add({ guid: 0x8000004c, name: 'Statue', itemType: 0x10, cell: 0xa9b40105, x: 70, y: 60 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) => {
      if (to.y > 55) return [to]; // the statue: a way that touches no doorway
      return opts?.closed?.some((c) => Math.hypot(c.x - 76.5, c.y - 40) <= 2.5) ? [{ x: 85, y: 40, z: 94 }, { x: 83.5, y: 40, z: 94 }, to] : [{ x: 76.5, y: 40, z: 94 }, to];
    }) as typeof host.route;
    const use = host.use;
    host.use = (g: number) => { if (g === east.guid) { eastOpen = true; east.physicsState = 0x4; } return use(g); };
    return { shutEast: () => { eastOpen = false; east.physicsState = 0; } };
  };

  it('a second walk with the same plan traces its route line again (the line is said once per walk, not once per process)', async () => {
    const w = setup();
    const p1 = api.walkTo('Skeleton Warrior', { within: 1.5 });
    run(api, host, 120_000);
    expect((await p1).ok).toBe(true);
    const first = roundLines();
    expect(first).toBeGreaterThan(0);
    host.me.x = 70; host.me.y = 40; w.shutEast();
    const p2 = api.walkTo('Skeleton Warrior', { within: 1.5 });
    run(api, host, 120_000);
    expect((await p2).ok).toBe(true);
    expect(roundLines(), 'the second walk\'s own line').toBeGreaterThan(first);
  });

  it('a plan made by something else while a walk is under way (the attack run-up, approach) does not put its door in the walk\'s answer', async () => {
    setup();
    const origin = toGlobal(0xa9b40000, 0, 0);
    let other: P[] | null = null;
    const planRoute = (api as unknown as { planRoute: (gl: { x: number; y: number }, o: AgentHostObject | null) => P[] }).planRoute.bind(api);
    // The walk is to the statue (a way that passes no doorway); mid-walk another caller plans a route to the warrior behind the lever door.
    const p = api.walkTo('Statue', { within: 1.5, giveUp: () => {
      if (!other) other = planRoute(toGlobal(0xa9b40105, 80, 40), host.object(0x8000004b) as AgentHostObject);
      return null;
    } });
    run(api, host, 60_000);
    const r = await p;
    expect(other, 'the other caller planned, and went round the lever door').not.toBeNull();
    expect(other!.some((q) => Math.abs(q.x - origin.x - 83.5) < 2.5), 'its route is the east way').toBe(true);
    expect(r.ok).toBe(true);
    expect(r.message).not.toMatch(/went round/);
  });
});
