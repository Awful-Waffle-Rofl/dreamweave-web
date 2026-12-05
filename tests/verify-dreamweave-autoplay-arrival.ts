/**
 * DreamWeave fork, auto-play route walking: arrival is judged from where the body IS, and a dungeon tour is rolled through.
 *
 * Owner report (2026-12-05): "Automatic nav/patrol is not good. The character runs past the target and needs to backtrack
 * regularly." Cause: a walk judged arrival and steering from AgentHost.self(), which on the real host is the last movement frame
 * SENT (MovementSync.shouldSendPositionEvent: about 1 Hz while running), so a point was noticed up to a second of running late,
 * 11 m at a buffed run, past it; a non-rolling (dungeon) leg then "turned back for it" (AgentApi OVERSHOOT_*) and stood
 * while it slowed to a walk. Fix: the walk reads AgentHost.bodyPosition (AgentApi.liveMe), as the portal sentinel already did.
 * The second half: a dungeon tour stopped at every point; its points now roll when the next is on the same storey, the way goes on
 * nearly straight and no doorway is ahead (steer.ts legRolls, AgentApi.walkTo straightIn).
 *
 * The sim (tests/_harness/patrolSim.ts) runs the real RoutineEngine + AgentApi against the fake host with the real host's two
 * positions: self() the sent frame, bodyPosition() the live body. The control hosts leave bodyPosition out (the old walk).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, compassToYaw, yawToCompass } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { ROLL_MAX_M, STEER_INDOOR_STAND_DEG, legRolls, rollingRadius, routeTurnDeg } from '../packages/renderer/src/dreamweave/autoplay/steer.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { DUNGEON_CELL, OX, OY, corridor, installRealHostPosition, ring, runPatrol, type Metrics } from './_harness/patrolSim.ts';

const C = { x: OX + 96, y: OY + 96 };

describe('steer.ts: routeTurnDeg, legRolls', () => {
  it('the heading change at a point: 0 straight on, 90 at a right angle either way, 180 doubling back, 0 for a zero-length leg', () => {
    expect(routeTurnDeg({ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 0, y: 20 })).toBeCloseTo(0, 9);
    expect(routeTurnDeg({ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 })).toBeCloseTo(90, 9);
    expect(routeTurnDeg({ x: 0, y: 0 }, { x: 0, y: 10 }, { x: -10, y: 10 })).toBeCloseTo(90, 9);
    expect(routeTurnDeg({ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 0, y: 0 })).toBeCloseTo(180, 9);
    expect(routeTurnDeg({ x: 0, y: 0 }, { x: 0, y: 0.1 }, { x: 5, y: 5 })).toBe(0);
    // Across north: 350 -> 10 is 20 degrees, not 340.
    expect(routeTurnDeg({ x: 0, y: 0 }, { x: -1.74, y: 9.85 }, { x: 0, y: 19.7 })).toBeCloseTo(20, 0);
  });

  const base = { circular: true, noDrops: false, z: undefined, nextZ: undefined, turnDeg: 0, stops: false };
  it('outdoors every plain point of a circular route rolls; a stop, a once route or a no-drops run without heights does not', () => {
    expect(legRolls(base)).toBe(true);
    expect(legRolls({ ...base, turnDeg: 150 })).toBe(true);
    expect(legRolls({ ...base, stops: true })).toBe(false);
    expect(legRolls({ ...base, circular: false })).toBe(false);
    expect(legRolls({ ...base, noDrops: true })).toBe(false);
  });

  it('a dungeon tour point rolls only with no drops, the next point on its storey and a bend of at most the indoor stand-turn angle', () => {
    const tour = { ...base, noDrops: true, z: 94 / 240, nextZ: 94 / 240 };
    expect(legRolls(tour)).toBe(true);
    expect(legRolls({ ...tour, turnDeg: STEER_INDOOR_STAND_DEG })).toBe(true);
    expect(legRolls({ ...tour, turnDeg: STEER_INDOOR_STAND_DEG + 1 })).toBe(false);
    expect(legRolls({ ...tour, nextZ: (94 + 2.4) / 240 })).toBe(true);
    expect(legRolls({ ...tour, nextZ: (94 + 2.6) / 240 })).toBe(false);
    expect(legRolls({ ...tour, nextZ: (94 - 6) / 240 })).toBe(false);
    expect(legRolls({ ...tour, nextZ: undefined })).toBe(false);
    expect(legRolls({ ...tour, noDrops: false })).toBe(false);
    expect(legRolls({ ...tour, stops: true })).toBe(false);
  });
});

describe('a patrol walked on the real host\'s positions (self() the sent frame about 1 Hz, bodyPosition() live)', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  /** The outdoor ring: 8 points on 28 m, one lap and back to the first point. */
  const ringRun = (speed: number, tickMs: number, live = true): Promise<Metrics> => {
    const o = { speed, tickMs, points: ring(C, 28, 8), start: C, startHeading: 0, walks: 9 };
    return runPatrol(host, api, o, { live });
  };
  /** A dungeon corridor: 6 m x 8 m east, 6 x 8 m north, 6 x 8 m west (two right-angle corners), every point on one floor. */
  const corridorRun = (speed: number, tickMs: number, how: { live?: boolean; rolling?: boolean } = {}): Promise<Metrics> => {
    const start = { x: OX + 40, y: OY + 40 };
    const points = corridor(start, 48, 8);
    return runPatrol(host, api, { speed, tickMs, points, z: points.map(() => 94), dungeon: true, start, startHeading: 90 }, how);
  };
  const worst = (m: Metrics, key: 'awayM' | 'minM' | 'endM'): number => Math.max(...m.points.map((p) => p[key]));

  for (const speed of [4, 7, 11]) {
    it(`outdoor ring at ${speed} m/s: every point reached rolling, nothing run away from, no turn back, a lap no longer than the ring`, async () => {
      const m = await ringRun(speed, 100);
      expect(m.ok).toBe(m.walks);
      expect(m.walks).toBe(9);
      expect(m.turnBacks).toBe(0);
      expect(m.reversals).toBe(0);
      expect(m.stopTicks).toBe(0);
      // Not a metre run away from a point (the body is judged where it is, so it never goes by one unnoticed).
      expect(worst(m, 'awayM')).toBeLessThan(1);
      // Reached within the run's reach (ROLL_LEAD_S of running, 8 m at most) and a little over for the tick that noticed it.
      expect(worst(m, 'endM')).toBeLessThan(Math.min(ROLL_MAX_M, rollingRadius(2, speed)) + speed * 0.1 + 0.5);
      expect(m.ranM).toBeLessThan(m.idealM * 1.03);
    });
  }

  for (const speed of [4, 7, 11]) {
    it(`dungeon corridor at ${speed} m/s: no turn back, no metre run away from a point, stops only at the corners, within 1.1x the route's length`, async () => {
      const m = await corridorRun(speed, 100);
      expect(m.ok).toBe(m.walks);
      expect(m.walks).toBe(18);
      expect(m.turnBacks).toBe(0);
      expect(worst(m, 'awayM')).toBeLessThan(1);
      // Three bends at a point (the start's 90 degrees from east to its first leg is a standing turn too): at most a second's worth
      // of standing ticks at each, not at each of the 18 points as the unrolled walk stopped.
      expect(m.stopTicks).toBeLessThanOrEqual(18);
      expect(m.ranM).toBeLessThan(m.idealM * 1.1);
      // The straight points were rolled through: reached a run's reach early, not stopped at within 3 m.
      const rolled = m.points.filter((p) => p.endM > 3.4).length;
      expect(rolled).toBeGreaterThanOrEqual(speed === 4 ? 0 : 10);
      // ...but a corner (points 6 and 12 of 18, 90 degrees) is reached on the spot, then turned standing: no early cut through the wall.
      if (speed > 4) for (const k of [5, 11]) expect(m.points[k].endM, `corner point ${k + 1}`).toBeLessThan(3.3);
    });
  }

  it('control, the dungeon corridor as it was (judged from the sent frame, no rolling) at 11 m/s: it runs by points, turns back, stands', async () => {
    const m = await corridorRun(11, 100, { live: false, rolling: false });
    // The metrics above see the old walk: this is what the owner watched.
    expect(m.turnBacks).toBeGreaterThanOrEqual(10);
    expect(m.stopTicks).toBeGreaterThan(300);
    expect(m.ranM).toBeGreaterThan(m.idealM * 1.5);
  });

  it('control, the live position alone (no rolling) fixes the turn backs but still stops at every point; rolling alone on the sent frame still runs past', async () => {
    const live = await corridorRun(11, 100, { live: true, rolling: false });
    expect(live.turnBacks).toBe(0);
    expect(live.stopTicks).toBeGreaterThanOrEqual(25);
    const stale = await corridorRun(11, 100, { live: false, rolling: true });
    expect(stale.turnBacks + stale.points.filter((p) => p.awayM >= 1).length).toBeGreaterThan(0);
  });

  it('control, the outdoor ring judged from the sent frame at 11 m/s: it swings away from the points it is noticing late', async () => {
    const m = await ringRun(11, 100, false);
    expect(worst(m, 'awayM')).toBeGreaterThan(3);
    expect(m.ranM).toBeGreaterThan(m.idealM * 1.03);
  });

  it('a slow frame (500 ms ticks) at 11 m/s: the live position keeps the ring and the corridor free of turn backs', async () => {
    const r = await ringRun(11, 500);
    expect(r.turnBacks).toBe(0);
    expect(r.ok).toBe(r.walks);
    api.routine.stop();
    host = new FakeHost(); api = new AgentApi(host);
    const c = await corridorRun(11, 500);
    expect(c.turnBacks).toBe(0);
    expect(c.ok).toBe(c.walks);
  });

  /** A walk to a stationary monster 40 m north on the real host's positions; the look() distance and the live one when it resolves. */
  async function approach(speed: number, how: { report: boolean }): Promise<{ look: number; live: number; ok: boolean }> {
    const MONSTER = 0x80005001;
    host.me.x = 96; host.me.y = 20; host.me.yaw = compassToYaw(0);
    host.add({ guid: MONSTER, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96, y: 60 });
    host.physics = (dtMs: number): void => {
      if (!host.keys.has('KeyW')) return;
      const v = host.keys.has('ShiftLeft') === host.runDefault ? 3.12 : speed;
      host.me.x += -Math.sin(host.me.yaw) * v * dtMs / 1000;
      host.me.y += -Math.cos(host.me.yaw) * v * dtMs / 1000;
    };
    const position = installRealHostPosition(host);
    if (!how.report) host.reportPosition = undefined;
    api.steerTurns = true;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let out: { ok: boolean } | null = null;
    void api.walkTo(MONSTER, { within: 4.5, timeoutMs: 30_000 }).then((r) => { out = r; });
    for (let t = 0; t < 30_000 && !out; t += 100) {
      host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); position.frame();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(out).toMatchObject({ ok: true });
    // The walk resolved on this tick and the body has not moved since: what the routine's next look() reads.
    const seen = api.look().nearby.find((o) => o.guid === MONSTER);
    expect(seen).toBeDefined();
    return { look: seen!.dist, live: Math.hypot(host.me.x - 96, host.me.y - 60), ok: true };
  }

  for (const speed of [4, 7, 11]) {
    it(`a walk to a monster at ${speed} m/s: on the tick it arrives look() reads the distance the body is at, not the last sent frame's`, async () => {
      const r = await approach(speed, { report: true });
      expect(Math.abs(r.look - r.live)).toBeLessThan(0.3);
    });
  }

  it('control, without the arrival report the routine reads the sent frame: look() is metres short of the arrived body at 7 m/s', async () => {
    const r = await approach(7, { report: false });
    expect(Math.abs(r.look - r.live)).toBeGreaterThan(1);
  });

  describe('a run in a dungeon plans its doorway route from where the body is, not from the last sent frame', () => {
    const NPC = 0x80006001;
    const DOOR = 70;
    /** How far behind the live body (m) each route plan started. */
    let lag: number[];
    /** A rolling tour leg starts its walk mid-run: the body runs east at 11 m/s and its sent frame lags it by metres. */
    async function runningEast(): Promise<ReturnType<typeof installRealHostPosition>> {
      host.cellSealed = () => true;
      host.me.cell = DUNGEON_CELL; host.me.x = 62; host.me.y = 40; host.me.z = 94; host.me.yaw = compassToYaw(90);
      host.add({ guid: NPC, name: 'Door Keeper', cell: 0xa9b40107, x: 120, y: 40, z: 94 });
      host.physics = (dtMs: number): void => {
        if (!host.keys.has('KeyW')) return;
        host.me.x += -Math.sin(host.me.yaw) * 11 * dtMs / 1000;
        host.me.y += -Math.cos(host.me.yaw) * 11 * dtMs / 1000;
      };
      lag = [];
      // The cell graph's route has a doorway at x 70 for a leg that starts west of it and ends east of it.
      host.route = (_fc: number, f0: unknown, _tc: number, to: { x: number; y: number; z: number }) => {
        const f = f0 as { x: number; y: number };
        lag.push(Math.abs(host.me.x - f.x));
        return f.x < DOOR && to.x > DOOR ? [{ x: DOOR, y: f.y, z: 94 }, to] : null;
      };
      const position = installRealHostPosition(host);
      // W down (a MoveToState restarts the 1 s window) and a run of 1 s from x 62 to 73, past the doorway: the sent frame still names x 62.
      host.keys.add('KeyW');
      for (let i = 0; i < 10; i++) { host.t += 100; vi.advanceTimersByTime(100); host.physics(100); position.frame(); }
      expect(Math.abs(host.me.x - host.self().x), 'precondition: the sent frame lags the body').toBeGreaterThan(3);
      return position;
    }

    it('floorRoute (and so planRoute) starts from the live body', async () => {
      await runningEast();
      const before = lag.length;
      // A route with one doorway at x 90 to the keeper at x 120: its length is measured from the body, 90 - x + 30.
      host.route = (_fc: number, f0: unknown, _tc: number, to: { x: number; y: number; z: number }) => {
        lag.push(Math.abs(host.me.x - (f0 as { x: number }).x));
        return [{ x: 90, y: 40, z: 94 }, to];
      };
      const r = api.floorRoute(host.objs.get(NPC)!);
      expect(lag.length).toBeGreaterThan(before);
      expect(Math.max(...lag.slice(before))).toBeLessThan(0.5);
      expect(r).toMatchObject({ drops: 0 });
      expect((r as { len: number }).len).toBeCloseTo(90 - host.me.x + 30, 0);
    });

    it('a walk begun mid-run plans from the live body and, past the doorway, is not aimed back at it', async () => {
      const position = await runningEast();
      api.steerTurns = true;
      vi.spyOn(console, 'log').mockImplementation(() => {});
      void api.walkTo(NPC, { within: 2, timeoutMs: 30_000 });
      const headings: number[] = [];
      for (let i = 0; i < 12; i++) {
        host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); position.frame();
        headings.push(Math.abs(yawToCompass(host.me.yaw) - 90));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(lag.length).toBeGreaterThan(0);
      expect(Math.max(...lag)).toBeLessThan(0.5);
      // Live, the body is already past the doorway (x 70) when the walk begins: no doorway ahead of it, so the heading stays east.
      expect(host.me.x).toBeGreaterThan(DOOR);
      expect(Math.max(...headings)).toBeLessThan(5);
    });
  });

  it('indoors, a doorway still ahead is no rolling: the point is reached within its own range, not a run\'s reach early', async () => {
    host.me.cell = DUNGEON_CELL;
    host.cellSealed = () => true;
    host.me.x = 40; host.me.y = 40; host.me.z = 94; host.me.yaw = compassToYaw(90);
    host.physics = (dtMs: number): void => {
      if (!host.keys.has('KeyW')) return;
      host.me.x += -Math.sin(host.me.yaw) * 11 * dtMs / 1000;
      host.me.y += -Math.cos(host.me.yaw) * 11 * dtMs / 1000;
    };
    const position = installRealHostPosition(host);
    api.steerTurns = true;
    const goal = { x: OX + 90, y: OY + 40 };
    // A doorway of the cell graph's route 3 m short of the point: walked to first, and while it is ahead the point is not rolled.
    const door = { x: goal.x - 3, y: goal.y, z: 94 };
    let passed = false;
    vi.spyOn(api as unknown as { planRoute(): unknown[] }, 'planRoute').mockImplementation(() => (passed ? [] : [door]));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let out: { ok: boolean; message: string } | null = null;
    void api.walkTo(mapCoordsText(goal), { within: 3, rolling: true, noDrops: true, z: 94 }).then((r) => { out = r; });
    let minToGoal = Infinity;
    for (let t = 0; t < 30_000 && !out; t += 100) {
      host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); position.frame();
      if (host.me.x + OX > door.x) passed = true;
      minToGoal = Math.min(minToGoal, Math.hypot(host.me.x + OX - goal.x, host.me.y + OY - goal.y));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(out).toMatchObject({ ok: true });
    expect(out!.message).not.toMatch(/rolled on through it/);
    expect(Math.hypot(host.me.x + OX - goal.x, host.me.y + OY - goal.y)).toBeLessThan(3.3);
    expect(minToGoal).toBeLessThan(3.3);
  });
});
