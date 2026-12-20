/**
 * A travel step knows its goal's cell and exact 3D point; the walk takes them as given instead of re-deriving the room from map text.
 *
 * The case (FacilityHub, Castle of Baron Nuvillus, 2026-12-20): the body stood in the outdoors of landblock A, 6.5 m short of the seam; the step was
 * the upper room 0xDF61010F of a building in the NEIGHBOURING landblock B. travelHost.walkRequest sent `walkTo` the point as 2D map text, and walkTo's
 * coordinate branch re-derived the room through coordsCell, which looks only in the body's own landblock: no room, so planRoute got no goal object, never
 * planned the doorway route in B's frame, and the walk headed straight into the building's wall.
 *
 * These tests run the real entry points (the travel host's `walk` over the real AgentApi, and AgentApi.walkTo) on a fake host whose route answers only in B's
 * frame, on a simulated clock (no real delays). A control with no cell keeps the old behaviour, so the discriminating assertions are shown to bite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import { mapCoordsText } from '../packages/renderer/src/dreamweave/autoplay/mapCoords.ts';
import type { WalkAction } from '../packages/renderer/src/dreamweave/autoplay/travelController.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

type Pt = { x: number; y: number; z: number };
type Ask = { fromCell: number; from: Pt; toCell: number; to: Pt };

/** Landblock A, and B one landblock north of it (B's y origin is A's plus 192 m); the names follow tests/verify-agent-cross-landblock-interior-goal.ts. */
const A = 0x7b300000;
const B = 0x7b310000;
const A_OUT = (A | 0x0001) >>> 0;
const B_OUT = (B | 0x0001) >>> 0;
const B_ROOM = (B | 0x010f) >>> 0;
const B_DOOR = { x: 75, y: 4, z: 18 };
const GOAL = { x: 79.7612, y: 33.3517, z: 26.3647 };

describe('a walk to a step whose room lies in the next landblock', () => {
  let host: FakeHost;
  let api: AgentApi;
  let asks: Ask[];
  const goalGlobal = () => { const g = toGlobal(B_ROOM, GOAL.x, GOAL.y); return { x: g.x, y: g.y, z: GOAL.z }; };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    asks = [];
    // The graph answers only in B's own frame, from B's outdoor cell: as the real one does for a building of B.
    host.route = ((fromCell: number, from: Pt, toCell: number, to: Pt) => {
      asks.push({ fromCell, from: { ...from }, toCell, to: { ...to } });
      return (fromCell & 0xffff0000) >>> 0 === B && (toCell & 0xffff0000) >>> 0 === B ? [{ ...B_DOOR, feet: B_DOOR.z }, to] : null;
    }) as unknown as typeof host.route;
    // 6.5 m short of the seam: A's local y 185.5 is B's -6.5.
    host.me.cell = A_OUT; host.me.x = 75.1; host.me.y = 185.5; host.me.z = 18;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** Runs `p` on the simulated clock (the host's own clock and the fake timers; the body is held still) until it settles, a bounded number of simulated seconds. */
  async function settle<T>(p: Promise<T>, steps = 400): Promise<T> {
    let done = false;
    void p.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < steps && !done; i++) { run(api, host, 500, { physics: false }); await vi.advanceTimersByTimeAsync(0); }
    return p;
  }

  const walkAction = (withCell: boolean): WalkAction => ({
    kind: 'walk', step: 0, label: 'the upper room', point: goalGlobal(), ...(withCell ? { cell: B_ROOM } : {}), within: 3, indoor: true, distanceM: 40,
  });
  const travelHost = () => createAgentTravelHost(api, { now: () => host.t, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });

  it('travel host: the walk is planned in B\'s frame, to the step\'s own cell and exact point', async () => {
    await settle(travelHost().walk(walkAction(true), { alive: () => true }));
    expect(asks.length).toBeGreaterThan(0);
    const first = asks[0]!;
    expect(first.fromCell).toBe(B_OUT);
    expect(first.toCell).toBe(B_ROOM);
    // The exact point, to the digit: the 2D map text the old call went through rounds to about 2 cm and drops the height.
    expect(first.to.x).toBeCloseTo(GOAL.x, 6);
    expect(first.to.y).toBeCloseTo(GOAL.y, 6);
    expect(first.to.z).toBe(GOAL.z);
  });

  it('control: the same step with no cell is the old walk (map text, re-derived: no goal room, no route asked)', async () => {
    await settle(travelHost().walk(walkAction(false), { alive: () => true }));
    expect(asks.filter((a) => a.toCell === B_ROOM)).toEqual([]);
  });

  it('AgentApi.walkTo with knownGoal: the goal object is the step\'s cell and point, and the re-plan on a landblock change still sees it', async () => {
    const goalLocalCells: Array<number | undefined> = [];
    const plan = (api as unknown as { planRoute: (...a: unknown[]) => unknown }).planRoute.bind(api);
    (api as unknown as { planRoute: (...a: unknown[]) => unknown }).planRoute = (g: unknown, o: { cell?: number } | null, ...rest: unknown[]) => { goalLocalCells.push(o?.cell); return plan(g, o, ...rest); };
    const g = goalGlobal();
    const p = api.walkTo(mapCoordsText(g), { within: 3, timeoutMs: 20_000, z: g.z, knownGoal: { cell: B_ROOM, ...g } });
    // Cross the seam while the walk runs: the body is in B's outdoors now, and every later plan still gets the room.
    run(api, host, 1000, { physics: false });
    host.me.cell = B_OUT; host.me.y = 2;
    await settle(p);
    expect(goalLocalCells.length).toBeGreaterThan(0);
    expect(goalLocalCells.every((c) => c === B_ROOM)).toBe(true);
  });

  it('AgentApi.walkTo without knownGoal, from the neighbouring landblock: the goal object is null (the fault this fixes)', async () => {
    const seen: Array<number | undefined> = [];
    const plan = (api as unknown as { planRoute: (...a: unknown[]) => unknown }).planRoute.bind(api);
    (api as unknown as { planRoute: (...a: unknown[]) => unknown }).planRoute = (g: unknown, o: { cell?: number } | null, ...rest: unknown[]) => { seen.push(o?.cell); return plan(g, o, ...rest); };
    const g = goalGlobal();
    await settle(api.walkTo(mapCoordsText(g), { within: 3, timeoutMs: 10_000, z: g.z }));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toBeUndefined();
  });

  it('knownGoal for an outdoor cell changes nothing (a landscape goal has no room to name): the goal object stays null', async () => {
    const seen: Array<number | undefined> = [];
    const plan = (api as unknown as { planRoute: (...a: unknown[]) => unknown }).planRoute.bind(api);
    (api as unknown as { planRoute: (...a: unknown[]) => unknown }).planRoute = (g: unknown, o: { cell?: number } | null, ...rest: unknown[]) => { seen.push(o?.cell); return plan(g, o, ...rest); };
    const g = toGlobal(B_OUT, 80, 30);
    await settle(api.walkTo(mapCoordsText(g), { within: 3, timeoutMs: 10_000, knownGoal: { cell: (B | 0x0006) >>> 0, x: g.x, y: g.y, z: 18 } }));
    expect(seen.every((c) => c === undefined)).toBe(true);
  });
});
