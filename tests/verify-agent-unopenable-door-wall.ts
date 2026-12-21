/**
 * A door that is shut and won't open by hand is a wall to the route planner, like a door found locked: the walk's own cell
 * route chose a dead-end door (ItemUseable No, no lever or plate link) twice in a strict playtest, though routes round it
 * existed. planRoute leaves such a door out of the route while another route exists; when it is the only way it plans
 * through it as before (lastLeverOnly says so), and a door standing open is no wall.
 *
 * Dat-free: a fake host whose cell graph is two doorways, west (the short way) and east (the long way), each answering
 * only while its doorway is not in the route's `closed` list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { FakeHost } from './_harness/agentFake.ts';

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
  /** The cell graph: the west way (when `west`), the east way (when `east`); a way answers only while its doorway is not closed. */
  const graph = (ways: { west: boolean; east: boolean }) => {
    host.route = ((_fc: number, _f: unknown, _tc: number, to: P, opts?: { closed?: P[] }) => {
      const closed = opts?.closed ?? [];
      closedSeen.push(closed);
      if (ways.west && !closed.some((c) => near(c, WEST))) return [{ ...WEST, feet: WEST.z }, to];
      if (ways.east && !closed.some((c) => near(c, EAST))) return [{ x: 83.5, y: 40, z: 94, feet: 94 }, { x: 80, y: 50, z: 94, feet: 94 }, to];
      return null;
    }) as unknown as typeof host.route;
  };
  const door = (guid: number, at: P, extra: Partial<AgentHostObject> = {}): AgentHostObject =>
    host.add({ guid, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM_FROM, x: at.x, y: at.y, z: at.z, ...extra });
  const goalObject = (): AgentHostObject => ({ guid: 0x7b9d0099, name: 'Chest', itemType: 0, objectDescFlags: 0, cell: ROOM_TO, ...GOAL } as AgentHostObject);
  const plan = (): P[] => (api as unknown as { planRoute(gl: { x: number; y: number }, o: AgentHostObject | null): P[] }).planRoute(toGlobal(ROOM_TO, GOAL.x, GOAL.y), goalObject());
  const leverOnly = (): number[] | null => (api as unknown as { lastLeverOnly: number[] | null }).lastLeverOnly;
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
    expect(closedSeen[0].some((c) => near(c, WEST))).toBe(true); // the door's doorway was asked closed
    expect(leverOnly()).toBeNull();
    expect(lines.some((l) => /\[AC:Agent\] walk route: routing round Door #7b9de037: shut and won't open by hand .* another doorway route exists/.test(l))).toBe(true);
  });

  it('the only way goes through such a door: the route still goes through it, and lastLeverOnly and the trace say it is the only way', () => {
    graph({ west: true, east: false });
    door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    expect(way(plan())).toBe('west');
    expect(leverOnly()).toEqual([WEST_DOOR]);
    expect(lockedOnly()).toBeNull(); // the door was never found locked: the locked-door signal is not the one that fires
    expect(lines.some((l) => /\[AC:Agent\] walk route: only way through: Door #7b9de037 shut and won't open by hand/.test(l))).toBe(true);
    // Control: the same graph asked with the door usable by hand gives the same route and no signal.
    host.objs.clear();
    door(WEST_DOOR, WEST, { useability: 0 });
    expect(way(plan())).toBe('west');
    expect(leverOnly()).toBeNull();
  });

  it('the same door seen open is passable: the route may use it, and nothing remembers it was shut', () => {
    graph({ west: true, east: true });
    const d = door(WEST_DOOR, WEST, { useability: USEABLE_NO });
    expect(way(plan())).toBe('east'); // shut: round it
    d.physicsState = 0x4; // its lever opened it (ethereal)
    expect(way(plan())).toBe('west');
    expect(closedSeen.at(-1)!.some((c) => near(c, WEST))).toBe(false);
    expect(leverOnly()).toBeNull();
    d.physicsState = 0; // it swung shut again
    expect(way(plan())).toBe('east');
  });

  it('a shut door that IS usable by hand is not avoided (a Use opens it: the walk\'s ordinary door handling)', () => {
    graph({ west: true, east: true });
    door(WEST_DOOR, WEST, { useability: 0x8 }); // ItemUseable Remote: opens by hand
    expect(way(plan())).toBe('west');
    expect(closedSeen.every((c) => !c.some((p) => near(p, WEST)))).toBe(true);
    expect(leverOnly()).toBeNull();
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
    expect(leverOnly()).toEqual([WEST_DOOR]); // the one on the route planned through
  });

  it('a door of another landblock is not this plan\'s wall', () => {
    graph({ west: true, east: true });
    host.add({ guid: 0x7b9ee037, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, cell: (0x7b9e0105 >>> 0), x: WEST.x, y: WEST.y, z: WEST.z });
    expect(way(plan())).toBe('west');
  });
});
