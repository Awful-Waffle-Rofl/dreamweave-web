/**
 * The door look-ahead and Cindrue's stair top (regression from the doorway-pass round, #820).
 *
 * The body stood upstairs (z 69); the run's first point was the stair-top doorway, its second the foot of the stair, 0.3 m from a shut door a
 * floor down (z 66). doorAlongRun interpolates the run's z from the body to the doorway beyond, so the door read as on the body's storey; the
 * look-ahead set it as the detour, and the next tick the "gone by" clear (doorBehind against the run's first point) cleared it again, about
 * 600 set/clear flips while the body jittered and never reached the stair top.
 *
 * AgentApi.lookAheadDoorWanted is the one rule the look-ahead now applies:
 *  (1) a door the clear would drop (behind the run's first point) is not set;
 *  (2) a door must be on the body's own storey, not only the run's interpolated one there: a door a floor below is left until the walk is down.
 *
 * The rule itself is pinned directly (it takes plain points). That runDoorAhead applies it is pinned on the fake host, in the layout of
 * verify-agent-doorway-plane.ts (route points far apart, the door in neither doorway, the straight probe blind to it, no legs): the same layout
 * with the door on the body's floor is opened by the look-ahead, so the floor-below run is held back by the rule and by nothing else.
 * The real Cindrue stair (verify-agent-cindrue-door.ts, dat-gated) is the end-to-end pin for the flip itself.
 *
 * Simulated clocks only. The real AgentApi on the fake host (tests/_harness/agentFake.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

describe('lookAheadDoorWanted: the one rule for setting a look-ahead door', () => {
  const at = { x: 0, y: 0, z: 69 };
  it('a door ahead of the way on, on the body\'s floor, is wanted', () => {
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, { x: 8, y: 0.4, z: 69 })).toBe(true);
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, { x: 8, y: 0.4, z: 68 })).toBe(true); // within a storey
  });

  it('(1) a door behind the way on to the first point (the clear would drop it) is not wanted; the rule is the clear\'s own', () => {
    const behind = { x: -1.7, y: 0.5, z: 69 };
    expect(AgentApi.doorBehind(at, { x: 5, y: 0 }, behind)).toBe(true);
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, behind)).toBe(false);
    // Just short of the clear's margin (0.3 m behind) it is still wanted: the two cannot disagree.
    const edge = { x: -0.25, y: 0.5, z: 69 };
    expect(AgentApi.doorBehind(at, { x: 5, y: 0 }, edge)).toBe(false);
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, edge)).toBe(true);
  });

  it('(2) a door a storey or more away from the body is not wanted, above or below', () => {
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, { x: 8, y: 0, z: 66 })).toBe(false);
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, { x: 8, y: 0, z: 72 })).toBe(false);
    expect(AgentApi.lookAheadDoorWanted(at, { x: 5, y: 0 }, { x: 8, y: 0, z: 69 - AgentApi.DOOR_STOREY_M })).toBe(false);
  });

  it('with no first point only the storey counts', () => {
    expect(AgentApi.lookAheadDoorWanted(at, undefined, { x: -5, y: 0, z: 69 })).toBe(true);
    expect(AgentApi.lookAheadDoorWanted(at, undefined, { x: -5, y: 0, z: 66 })).toBe(false);
  });
});

const ROOM = 0xa9b40105;
const GOAL_ROOM = 0xa9b40106;
const DOOR = 0x7860aaaa;
const GOAL = 0x8000004b;

describe('runDoorAhead applies it (the fake host, the layout of the doorway-plane look-ahead test)', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(`x${host.me.x.toFixed(1)} ${String(m)}`); });
    // Doorways at x 62 and x 90 and a door at x 76, in neither; the straight probe does not see it (wall = nothing near), so only the look-ahead opens it.
    host.wall = (_x, y) => y > 200;
    host.me.cell = ROOM; host.me.x = 55; host.me.y = 40;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** The body on its floor `bodyZ` (the fake body keeps its z); the first doorway at `z0`, the second and the goal at `z1`; the door at `doorZ`. */
  const setup = (bodyZ: number, z0: number, z1: number, doorZ: number): void => {
    host.me.z = bodyZ;
    host.add({ guid: GOAL, name: 'Skeleton Warrior', itemType: 0x10, cell: GOAL_ROOM, x: 100, y: 40, z: z1 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }) => [{ x: 62, y: 40, z: z0 }, { x: 90, y: 40, z: z1 }, to]) as typeof host.route;
    const d = host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, cell: ROOM, x: 76, y: 40, z: doorZ });
    const use = host.use;
    host.use = (g: number) => { if (g === DOOR) d.physicsState = 0x4; return use(g); };
  };
  const looked = (): string[] => lines.filter((l) => /closed door lies on the run ahead/.test(l));
  const uses = (): number => host.sent.filter((s) => s === `use ${DOOR.toString(16)}`).length;
  const walk = (ticks: number): void => { void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 600_000 }); for (let k = 0; k < ticks; k++) run(api, host, 100); };

  it('control: the door on the body\'s floor, on the run, is opened once by the look-ahead, well short of it', () => {
    setup(69, 69, 69, 69);
    const use = host.use;
    let bodyAtUse = -1;
    host.use = (g: number) => { if (g === DOOR && bodyAtUse < 0) bodyAtUse = host.me.x; return use(g); };
    walk(120);
    expect(looked(), lines.join('\n')).toHaveLength(1);
    expect(uses()).toBe(1);
    expect(bodyAtUse).toBeLessThan(75);
  });

  it('(2) the same run with the door a floor below the body is not looked for: no set, no Use', () => {
    // The run's z at the door is 68.4 (both doorways and the goal at 68.4, within a storey of the body's 69, so the walk keeps going), the door's 67.4: level for the
    // run (1.0 m), 1.6 m below the body.
    setup(69, 68.4, 68.4, 67.4);
    walk(120);
    expect(host.me.x).toBeGreaterThan(70); // the walk ran on past where the control looked
    expect(looked(), lines.join('\n')).toEqual([]);
    expect(uses()).toBe(0);
  });
});
