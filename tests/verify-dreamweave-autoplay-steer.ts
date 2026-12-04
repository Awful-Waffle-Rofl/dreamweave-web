/**
 * DreamWeave fork, auto-play Patrol movement (agent/steer.ts, AgentApi.walkTo rolling / steerTurns, RoutineEngine.visitPoint).
 *
 * Owner reports (2026-12-04): "Patrol is clunky. Often overshoots the target, backs up, etc" and "Turning on patrol seems to
 * break turn rules with an instant-reface happening".
 *
 * - steer.ts: the turn step at the client's turn rate (1.5 rad/s, x1.5 running), the dt a step covers, the rolling radius.
 * - The real walk (AgentApi against the fake host, the body run at a real run speed and ticked at a good and a slow frame
 *   rate) round the patrol ring: rolling + steering never reverses, never stops at a point, never slows to a walk, and
 *   finishes the lap; the stock walk (control) does at least one of those. The turn is made at the turn rate, standing
 *   when it is a big one, never by assigning the heading; the stock walk (control) reverses its heading in one tick.
 * - The wiring: the auto profile asks for both, RoutineEngine hands the first to the API for the run and the second to
 *   every plain outdoor circular route leg (and to no dungeon tour leg), and a stop gives the API its stock steering back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, compassToYaw, yawToCompass } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import {
  ROLL_HOLD_MS, ROLL_LEAD_S, ROLL_MAX_M, ROLL_SPEED_FALLBACK_MPS, STEER_MAX_DT_S, STEER_NOMINAL_DT_S, STEER_TURN_FIRST_DEG,
  rollingRadius, stepHeading, steerDt, turnRateDegPerS,
} from '../packages/renderer/src/agent/steer.ts';
import { RING_POINTS, patrolRing, ringRoute } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { tourRoute } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const OX = ((HOLTBURG >>> 24) & 0xff) * 192;
const OY = ((HOLTBURG >>> 16) & 0xff) * 192;
/** The compass heading change from a to b, in (-180, 180]. */
const turned = (a: number, b: number): number => { const d = (((b - a) % 360) + 360) % 360; return d > 180 ? d - 360 : d; };

describe('steer.ts: stepHeading', () => {
  it('the keyboard turn rate: 1.5 rad/s standing, x1.5 running', () => {
    expect(turnRateDegPerS(false)).toBeCloseTo((1.5 * 180) / Math.PI, 9);
    expect(turnRateDegPerS(true)).toBeCloseTo((2.25 * 180) / Math.PI, 9);
  });

  it('turns at most the rate over dt, the short way round, and says what is left', () => {
    const rate = turnRateDegPerS(false);
    const a = stepHeading(0, 90, 0.1, false);
    expect(a.deg).toBeCloseTo(rate * 0.1, 9);
    expect(a.remaining).toBeCloseTo(90 - rate * 0.1, 9);
    // 350 -> 10 is 20 degrees right through north, not 340 left.
    expect(stepHeading(350, 20, 0.1, false).deg).toBeCloseTo(350 + rate * 0.1, 9);
    // 10 -> 340 is 30 degrees left, through north.
    expect(stepHeading(10, 340, 0.1, false).deg).toBeCloseTo(10 - rate * 0.1, 9);
    expect(stepHeading(5, 340, 0.1, false).deg).toBeCloseTo(360 + 5 - rate * 0.1, 9);
    // Running turns faster.
    expect(stepHeading(0, 90, 0.1, true).deg).toBeCloseTo(turnRateDegPerS(true) * 0.1, 9);
  });

  it('within one step of the wanted heading: exactly on it, nothing left; never overshoots it', () => {
    expect(stepHeading(100, 104, 0.1, false)).toEqual({ deg: 104, remaining: 0 });
    expect(stepHeading(359, 1, 1, false)).toEqual({ deg: 1, remaining: 0 });
    let h = 0;
    for (let i = 0; i < 100; i++) h = stepHeading(h, 137, 0.1, true).deg;
    expect(h).toBe(137);
  });
});

describe('steer.ts: steerDt, rollingRadius', () => {
  it('a step covers the time since the last one; none, a stale one or a backwards clock is the nominal tick', () => {
    expect(steerDt(1000, 1100)).toBeCloseTo(0.1, 9);
    expect(steerDt(1000, 1400)).toBeCloseTo(0.4, 9);
    expect(steerDt(null, 5000)).toBe(STEER_NOMINAL_DT_S);
    expect(steerDt(1000, 1000 + STEER_MAX_DT_S * 1000 + 1)).toBe(STEER_NOMINAL_DT_S);
    expect(steerDt(2000, 1500)).toBe(STEER_NOMINAL_DT_S);
  });

  it('a run\'s reach in ROLL_LEAD_S, at least the profile\'s own range, at most ROLL_MAX_M; unmeasured: the fallback speed', () => {
    expect(rollingRadius(2, 10)).toBeCloseTo(10 * ROLL_LEAD_S, 9);
    expect(rollingRadius(2, 3)).toBe(2);
    expect(rollingRadius(2, 100)).toBe(ROLL_MAX_M);
    expect(rollingRadius(2, 0)).toBeCloseTo(ROLL_SPEED_FALLBACK_MPS * ROLL_LEAD_S, 9);
    expect(rollingRadius(2, NaN)).toBeCloseTo(ROLL_SPEED_FALLBACK_MPS * ROLL_LEAD_S, 9);
  });
});

describe('the real walk round the patrol ring', () => {
  let host: FakeHost;
  let api: AgentApi;
  const anchor = { x: OX + 96, y: OY + 96 };
  const RUN_MPS = 11;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // The body runs at a real run speed (a high Run skill), not the fake's 4 m/s: Shift (walk) is the walking pace.
    host.physics = (dtMs: number): void => {
      if (!host.keys.has('KeyW')) return;
      const v = host.keys.has('ShiftLeft') === host.runDefault ? 3.12 : RUN_MPS;
      host.me.x += -Math.sin(host.me.yaw) * v * dtMs / 1000;
      host.me.y += -Math.cos(host.me.yaw) * v * dtMs / 1000;
    };
  });
  afterEach(() => { vi.useRealTimers(); });

  interface Sample { x: number; y: number; heading: number; w: boolean; shift: boolean; dt: number }

  /** Walk each of `points` in turn (global metres), ticking every `tickMs`; every tick's body state is sampled after it. */
  async function tour(points: Array<{ x: number; y: number }>, o: { rolling: boolean; steer: boolean; tickMs: number; startHeading: number }) {
    host.me.x = 96; host.me.y = 96;
    host.me.yaw = compassToYaw(o.startHeading);
    api.steerTurns = o.steer;
    const samples: Sample[] = [{ x: host.me.x, y: host.me.y, heading: o.startHeading, w: false, shift: false, dt: o.tickMs / 1000 }];
    const results: Array<{ ok: boolean; message: string }> = [];
    for (const pt of points) {
      let out: { ok: boolean; message: string } | null = null;
      void api.walkTo(mapCoordsText(pt), { within: 2, ...(o.rolling ? { rolling: true } : {}) }).then((r) => { out = r; });
      for (let t = 0; t < 90_000 && !out; t += o.tickMs) {
        host.t += o.tickMs;
        vi.advanceTimersByTime(o.tickMs);
        host.physics(o.tickMs);
        api.tick();
        samples.push({ x: host.me.x, y: host.me.y, heading: yawToCompass(host.me.yaw), w: host.keys.has('KeyW'), shift: host.keys.has('ShiftLeft'), dt: o.tickMs / 1000 });
        await Promise.resolve(); await Promise.resolve();
      }
      results.push(out ?? { ok: false, message: 'never finished' });
    }
    return { samples, results };
  }

  /** What the owner saw, counted from the samples after the character first got going. */
  function judge(samples: Sample[]) {
    const first = samples.findIndex((s, i) => i > 0 && Math.hypot(s.x - samples[i - 1].x, s.y - samples[i - 1].y) > 0.5);
    const from = Math.max(1, first + 1);
    let reversals = 0, stops = 0, slowed = 0, maxTurn = 0, maxTurnDt = 0;
    for (let i = from; i < samples.length - 1; i++) {
      const a = samples[i - 1], b = samples[i], c = samples[i + 1];
      const v1 = { x: b.x - a.x, y: b.y - a.y }, v2 = { x: c.x - b.x, y: c.y - b.y };
      if (Math.hypot(v1.x, v1.y) > 0.05 && Math.hypot(v2.x, v2.y) > 0.05 && v1.x * v2.x + v1.y * v2.y < 0) reversals++;
      if (Math.hypot(v2.x, v2.y) < 0.05) stops++;
      else if (Math.hypot(v2.x, v2.y) / c.dt < RUN_MPS * 0.6) slowed++;
    }
    for (let i = 1; i < samples.length; i++) {
      const d = Math.abs(turned(samples[i - 1].heading, samples[i].heading));
      if (d > maxTurn) { maxTurn = d; maxTurnDt = samples[i].dt; }
    }
    return { reversals, stops, slowed, maxTurn, maxTurnDt };
  }

  /** A full lap from point 0 round and back to point 0, the character starting at the anchor facing the way of the first leg. */
  const lap = (): Array<{ x: number; y: number }> => { const r = patrolRing(anchor); return [...r, r[0]]; };

  for (const tickMs of [100, 500]) {
    it(`rolling + steering, ticked every ${tickMs} ms at ${RUN_MPS} m/s: the lap is finished with no reversal, no stop and no walk`, async () => {
      const { samples, results } = await tour(lap(), { rolling: true, steer: true, tickMs, startHeading: 0 });
      expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
      expect(results).toHaveLength(RING_POINTS + 1);
      const j = judge(samples);
      if (process.env.STEER_DEBUG) console.warn(samples.map((s, i) => `${i} ${s.x.toFixed(1)},${s.y.toFixed(1)} h${s.heading.toFixed(0)} W${s.w ? 1 : 0} S${s.shift ? 1 : 0}`).join('\n'));
      expect(j.reversals).toBe(0);
      expect(j.stops).toBe(0);
      expect(j.slowed).toBe(0);
      // Round the ring, not across it, and inside the 40 m hold: at 100 ms every sample past the first leg is 20-30 m from the
      // anchor; at a 2 fps frame rate (a 5.5 m stride, a 6.6 m reach, a 64 degree turn per tick) the corners are cut and swung
      // wider, 14-36 m.
      const ring = samples.slice(Math.ceil(2000 / tickMs)).map((s) => Math.hypot(s.x - 96, s.y - 96));
      expect(Math.min(...ring)).toBeGreaterThan(tickMs === 100 ? 20 : 14);
      expect(Math.max(...ring)).toBeLessThan(tickMs === 100 ? 30 : 36);
    });
  }

  it('control, the stock walk ticked every 500 ms (a slow frame): it stops at points, or slows, or reverses for one it ran by', async () => {
    const { samples, results } = await tour(lap(), { rolling: false, steer: false, tickMs: 500, startHeading: 0 });
    expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
    const j = judge(samples);
    // The assertion the rolling run above passes at 0, failing here is the proof the metric sees the old behaviour.
    expect(j.reversals + j.stops + j.slowed).toBeGreaterThan(2);
  });

  it('control, the stock walk ticked every 100 ms: it stops at every point it reaches (the keys are let go between legs)', async () => {
    const { samples } = await tour(lap(), { rolling: false, steer: false, tickMs: 100, startHeading: 0 });
    expect(judge(samples).stops).toBeGreaterThanOrEqual(RING_POINTS - 1);
  });

  it('a rolling arrival holds W for the next leg, and lets go after ROLL_HOLD_MS when none takes over', async () => {
    const ring = patrolRing(anchor);
    host.me.x = 96; host.me.y = 96; host.me.yaw = compassToYaw(0);
    let out: { ok: boolean; message: string } | null = null;
    void api.walkTo(mapCoordsText(ring[0]), { within: 2, rolling: true }).then((r) => { out = r; });
    for (let t = 0; t < 30_000 && !out; t += 100) { host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    expect(out).toMatchObject({ ok: true });
    expect(out!.message).toMatch(/rolled on through it|arrived/);
    expect(host.keys.has('KeyW')).toBe(true);
    for (let t = 0; t < ROLL_HOLD_MS - 100; t += 100) { host.t += 100; vi.advanceTimersByTime(100); api.tick(); }
    expect(host.keys.has('KeyW')).toBe(true);
    for (let t = 0; t < 300; t += 100) { host.t += 100; vi.advanceTimersByTime(100); api.tick(); }
    expect(host.keys.has('KeyW')).toBe(false);
  });

  it('a rolling walk to a point on a leg that is NOT rolled (no rolling option) still releases on arrival', async () => {
    const ring = patrolRing(anchor);
    host.me.x = 96; host.me.y = 96; host.me.yaw = compassToYaw(0);
    let out: { ok: boolean } | null = null;
    void api.walkTo(mapCoordsText(ring[0]), { within: 2 }).then((r) => { out = r; });
    for (let t = 0; t < 30_000 && !out; t += 100) { host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    expect(out).toMatchObject({ ok: true });
    expect(host.keys.has('KeyW')).toBe(false);
  });

  describe('turning', () => {
    it('steering: turning to face the way of the first leg from the opposite heading takes the turn rate\'s time, standing, with no snap', async () => {
      const { samples, results } = await tour(lap().slice(0, 3), { rolling: true, steer: true, tickMs: 100, startHeading: 180 });
      expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
      const j = judge(samples);
      // Never more than the standing-or-running turn rate over a tick.
      expect(j.maxTurn).toBeLessThanOrEqual(turnRateDegPerS(true) * j.maxTurnDt + 1e-6);
      // Stood while turning more than STEER_TURN_FIRST_DEG: no sample with a big turn still to make has moved on.
      const run = samples.findIndex((s) => s.w);
      expect(run).toBeGreaterThan(5);
      const standing = samples.slice(0, run);
      expect(Math.max(...standing.map((s) => Math.hypot(s.x - 96, s.y - 96)))).toBeLessThan(0.01);
      // 180 degrees at 1.5 rad/s is about 2.1 s; W goes down once within STEER_TURN_FIRST_DEG of the way (~1.4 s).
      const turnedBy = Math.abs(turned(180, samples[run - 1].heading));
      expect(turnedBy).toBeGreaterThan(180 - STEER_TURN_FIRST_DEG - turnRateDegPerS(false) * 0.1 - 1);
      expect(turnedBy).toBeLessThan(180);
    });

    it('control, the stock walk assigns the wanted heading: 180 degrees in one tick', async () => {
      const { samples } = await tour(lap().slice(0, 1), { rolling: false, steer: false, tickMs: 100, startHeading: 180 });
      expect(judge(samples).maxTurn).toBeGreaterThan(170);
    });

    it('steering at a slow frame rate: a 500 ms tick turns at most its own share of the rate, never the whole way at once', async () => {
      const { samples } = await tour(lap().slice(0, 1), { rolling: true, steer: true, tickMs: 500, startHeading: 180 });
      const j = judge(samples);
      expect(j.maxTurn).toBeLessThanOrEqual(turnRateDegPerS(true) * 0.5 + 1e-6);
      expect(j.maxTurn).toBeLessThan(90);
    });
  });
});

describe('the wiring: profile -> engine -> walk', () => {
  const loadout = { items: [{ name: 'Yaoji', id: 0x50000301 }], consumables: [], unexamined: [] };
  const anchor = { x: OX + 96, y: OY + 96 };
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  it('the auto profile steers every walk, and rolls an outdoor route only (a route with heights is a dungeon tour)', () => {
    expect(buildAutoProfile(loadout).settings).toMatchObject({ DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: false });
    expect(buildAutoProfile(loadout, ringRoute(anchor)).settings).toMatchObject({ DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: true });
    const tour = tourRoute([{ x: 10, y: 10, z: 0 }, { x: 20, y: 10, z: 0 }], 0xa9b40100);
    expect(tour.z).toBeDefined();
    expect(buildAutoProfile(loadout, tour).settings).toMatchObject({ DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: false });
  });

  it('RoutineEngine.start gives the API steering for the run and stop takes it back; a profile without the setting never has it', () => {
    expect(api.steerTurns).toBe(false);
    api.routine.start(buildAutoProfile(loadout, ringRoute(anchor)), 'player');
    expect(api.steerTurns).toBe(true);
    api.routine.stop();
    expect(api.steerTurns).toBe(false);
    const p = buildAutoProfile(loadout, ringRoute(anchor));
    delete p.settings!.DreamWeaveSteerTurn;
    api.routine.start(p, 'player');
    expect(api.steerTurns).toBe(false);
  });

  it('the ring\'s legs are walked rolling; the tour\'s legs (heights) and a profile without the setting are not', async () => {
    const seen: Array<{ rolling?: boolean }> = [];
    const walk = vi.spyOn(api, 'walkTo').mockImplementation(async (_t, opts) => { seen.push({ rolling: opts?.rolling }); return { ok: true, message: 'arrived' }; });
    host.me.x = 96; host.me.y = 96;
    const legs = async (profile: ReturnType<typeof buildAutoProfile>): Promise<void> => {
      seen.length = 0;
      walk.mockClear();
      api.routine.start(profile, 'player');
      for (let t = 0; t < 6000 && seen.length < 2; t += 100) { host.t += 100; vi.advanceTimersByTime(100); api.tick(); await vi.advanceTimersByTimeAsync(0); }
      api.routine.stop();
    };
    await legs(buildAutoProfile(loadout, ringRoute(anchor)));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.rolling === true), JSON.stringify(seen)).toBe(true);
    const off = buildAutoProfile(loadout, ringRoute(anchor));
    off.settings!.DreamWeaveRollingRoute = false;
    await legs(off);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.rolling === undefined), JSON.stringify(seen)).toBe(true);
    const tour = tourRoute([{ x: 96, y: 96, z: 94 }, { x: 110, y: 96, z: 94 }], HOLTBURG);
    api.routine.routeNoDrops = true;
    await legs(buildAutoProfile(loadout, tour));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.rolling === undefined), JSON.stringify(seen)).toBe(true);
    // The engine's own guard, with the profile's switch forced on: a route with heights, or a no-drops run, is never rolled.
    const forced = buildAutoProfile(loadout, tour);
    forced.settings!.DreamWeaveRollingRoute = true;
    api.routine.routeNoDrops = false; // heights alone
    await legs(forced);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.rolling === undefined), JSON.stringify(seen)).toBe(true);
    api.routine.routeNoDrops = false;
    const noDropsRing = buildAutoProfile(loadout, ringRoute(anchor));
    api.routine.routeNoDrops = true;
    await legs(noDropsRing);
    api.routine.routeNoDrops = false;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.rolling === undefined), JSON.stringify(seen)).toBe(true);
  });
});
