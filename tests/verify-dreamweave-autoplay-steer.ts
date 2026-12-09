/**
 * DreamWeave fork, auto-play Patrol movement (dreamweave/autoplay/steer.ts, AgentApi.walkTo rolling / steerTurns, RoutineEngine.visitPoint).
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
import { AgentApi, compassToYaw, parseMapCoords, yawToCompass } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import {
  ROLL_HOLD_MS, ROLL_LEAD_S, ROLL_MAX_M, ROLL_SPEED_FALLBACK_MPS, STEER_MAX_DT_S, STEER_NOMINAL_DT_S, STEER_TURN_FIRST_DEG,
  FACE_WITHIN_DEG, needsStandTurn, rollingRadius, stepHeading, steerDt, turnRateDegPerS,
} from '../packages/renderer/src/dreamweave/autoplay/steer.ts';
import { RING_POINTS, patrolRing, ringRoute } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { tourRoute } from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import { type CombatSpellTableEntry } from '../packages/renderer/src/agent/macro/combatPlan.ts';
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

describe('steer.ts: needsStandTurn', () => {
  it('indoors any change over 30 degrees stands, from a run too; the landscape keeps 60 from standing and 120 from a run', () => {
    expect(needsStandTurn(true, 31, 0, true)).toBe(true);
    expect(needsStandTurn(true, 30, 0, true)).toBe(false);
    expect(needsStandTurn(false, 90, 90, true)).toBe(false);
    expect(needsStandTurn(false, 90, 90, false)).toBe(true);
    expect(needsStandTurn(false, 90, 60, false)).toBe(false);
    expect(needsStandTurn(false, 170, 130, true)).toBe(true);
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

  /** The tracer's rolling-arrival lines: the reach (m) and the measured run speed (m/s). */
  const arrivals = (log: string[]): Array<{ reach: number; run: number }> => log.flatMap((l) => {
    const m = /rolling arrival, reach ([\d.]+) m \(run ([\d.]+) m\/s\)/.exec(l);
    return m ? [{ reach: Number(m[1]), run: Number(m[2]) }] : [];
  });

  /** A rolling leg to the ring's first point, ticked every 100 ms until it arrives; the character is left running. */
  async function rollToFirstPoint(): Promise<void> {
    const ring = patrolRing(anchor);
    host.me.x = 96; host.me.y = 96; host.me.yaw = compassToYaw(0);
    let out: { ok: boolean } | null = null;
    void api.walkTo(mapCoordsText(ring[0]), { within: 2, rolling: true }).then((r) => { out = r; });
    for (let t = 0; t < 30_000 && !out; t += 100) { host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    expect(out).toMatchObject({ ok: true });
    expect(host.keys.has('KeyW')).toBe(true);
  }
  const taskLabel = (): string | null => (api as unknown as { task: { label: string } | null }).task?.label ?? null;

  describe('a rolling arrival\'s held run is for the next walk only', () => {
    const monster = () => host.add({ guid: 0x80004001, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 96, y: 121 });

    it('an attack right after it: the task is "attacking" and no forward key is held at once, nor after a second of ticks', async () => {
      await rollToFirstPoint();
      monster();
      api.attack(0x80004001);
      expect(taskLabel()).toMatch(/^attacking /);
      expect(host.keys.has('KeyW')).toBe(false);
      expect(host.keys.has('ShiftLeft')).toBe(false);
      const from = { x: host.me.x, y: host.me.y };
      for (let t = 0; t < 1000; t += 100) { host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); }
      expect(taskLabel()).toMatch(/^attacking /);
      expect(host.keys.has('KeyW')).toBe(false);
      expect(Math.hypot(host.me.x - from.x, host.me.y - from.y)).toBeLessThan(0.5);
    });

    it('the tick lets go once ROLL_HOLD_MS has passed even with a task current (defence in depth behind startTask\'s release)', async () => {
      await rollToFirstPoint();
      // startTask lets go of the hold itself, so put a task in by hand: tick()'s release must not wait for there to be none.
      (api as unknown as { task: unknown }).task = { label: 'a task', step: () => null, cancel: () => {}, resolve: () => {} };
      for (let t = 0; t < ROLL_HOLD_MS + 200; t += 100) { host.t += 100; vi.advanceTimersByTime(100); api.tick(); }
      expect(host.keys.has('KeyW')).toBe(false);
    });

    it('stopMoving() ends the hold, so nothing lets go of (or takes up) keys later', async () => {
      await rollToFirstPoint();
      expect((api as unknown as { rollHold: unknown }).rollHold).not.toBeNull();
      api.stopMoving();
      expect((api as unknown as { rollHold: unknown }).rollHold).toBeNull();
      expect(host.keys.has('KeyW')).toBe(false);
    });
  });

  it('the reach is a run\'s reach, measured over the time between position changes: a host whose self() refreshes every 1000 ms', async () => {
    // The real host's self() is the last SENT movement frame (MovementSync: position events about 1 Hz), so the position moves
    // in 11 m steps once a second; the yaw is live (cameraController.playerYaw). A speed taken per tick reads about 10x too high.
    let snap = { ...host.me };
    let snapAt = -Infinity;
    host.self = () => { if (host.t - snapAt >= 1000) { snap = { ...host.me }; snapAt = host.t; } return { ...snap, yaw: host.me.yaw }; };
    const log: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { log.push(a.join(' ')); });
    host.me.x = 96; host.me.y = 20; host.me.yaw = compassToYaw(0);
    api.steerTurns = true;
    let out: { ok: boolean } | null = null;
    void api.walkTo(mapCoordsText({ x: OX + 96, y: OY + 100 }), { within: 2, rolling: true }).then((r) => { out = r; });
    for (let t = 0; t < 30_000 && !out; t += 100) { host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick(); await Promise.resolve(); await Promise.resolve(); }
    expect(out).toMatchObject({ ok: true });
    const a = arrivals(log);
    expect(a).toHaveLength(1);
    expect(a[0].run).toBeGreaterThan(RUN_MPS - 2);
    expect(a[0].run).toBeLessThan(RUN_MPS + 2);
    // ~ 11 m/s x 0.6 s = 6.6 m: not the 8 m ceiling a per-tick reading pins it at.
    expect(a[0].reach).toBeGreaterThan(5.5);
    expect(a[0].reach).toBeLessThan(7.5);
  });

  describe('indoors: no arcing while running', () => {
    const INDOOR = 0xa9b40105;
    /** Heading and displacement per tick for a walk from (96, 96) facing north to a point 45 degrees off it, 40 m away. */
    async function corner(cell: number) {
      host.me.x = 96; host.me.y = 96; host.me.yaw = compassToYaw(0);
      host.me.cell = cell;
      api.steerTurns = true;
      const goal = { x: OX + 96 + 40 * Math.sin(Math.PI / 4), y: OY + 96 + 40 * Math.cos(Math.PI / 4) };
      const samples: Sample[] = [{ x: host.me.x, y: host.me.y, heading: 0, w: false, shift: false, dt: 0.1 }];
      let out: { ok: boolean } | null = null;
      void api.walkTo(mapCoordsText(goal), { within: 2 }).then((r) => { out = r; });
      for (let t = 0; t < 20_000 && !out; t += 100) {
        host.t += 100; vi.advanceTimersByTime(100); host.physics(100); api.tick();
        samples.push({ x: host.me.x, y: host.me.y, heading: yawToCompass(host.me.yaw), w: host.keys.has('KeyW'), shift: host.keys.has('ShiftLeft'), dt: 0.1 });
        await Promise.resolve(); await Promise.resolve();
      }
      // Ticks that moved the body while the heading was still more than 30 degrees off the way to the goal.
      let ranOff = 0, stood = 0;
      for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1], b = samples[i];
        const want = (Math.atan2(goal.x - OX - a.x, goal.y - OY - a.y) * 180) / Math.PI;
        const off = Math.abs(turned(a.heading, want));
        const moved = Math.hypot(b.x - a.x, b.y - a.y) > 0.05;
        if (off > 30.5 && moved) ranOff++;
        if (off > 30.5 && !moved) stood++;
      }
      return { samples, ranOff, stood, ok: out };
    }

    it('a 45 degree turn is made standing, at the turn rate, and then run', async () => {
      const r = await corner(INDOOR);
      expect(r.ranOff).toBe(0);
      expect(r.stood).toBeGreaterThanOrEqual(1);
      expect(judge(r.samples).maxTurn).toBeLessThanOrEqual(turnRateDegPerS(true) * 0.1 + 1e-6);
      // It sets off after the turn (the walk itself may end short indoors on the fake, which has no rooms: only the turn is judged).
      expect(r.samples.some((s) => Math.hypot(s.x - 96, s.y - 96) > 3)).toBe(true);
    });

    it('control, the same corner on the landscape: from standing 45 degrees is run as an arc', async () => {
      const r = await corner(HOLTBURG);
      expect(r.ranOff).toBeGreaterThan(0);
    });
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

  it('the auto profile steers every walk, and rolls a patrol route (a route with heights is a dungeon tour: rolled where legRolls allows)', () => {
    expect(buildAutoProfile(loadout).settings).toMatchObject({ DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: false });
    expect(buildAutoProfile(loadout, ringRoute(anchor)).settings).toMatchObject({ DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: true });
    const tour = tourRoute([{ x: 10, y: 10, z: 0 }, { x: 20, y: 10, z: 0 }], 0xa9b40100);
    expect(tour.z).toBeDefined();
    expect(buildAutoProfile(loadout, tour).settings).toMatchObject({ DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: true });
  });

  it('a run that dies in the engine\'s tick fault path, even when stop() itself throws, leaves the API with its stock steering', () => {
    api.routine.start(buildAutoProfile(loadout, ringRoute(anchor)), 'player');
    expect(api.steerTurns).toBe(true);
    const stop = vi.spyOn(api.routine, 'stop').mockImplementation(() => { throw new Error('stop failed'); });
    try {
      (api.routine as unknown as { tickFault(e: unknown): void }).tickFault(new Error('boom'));
      expect(api.steerTurns).toBe(false);
    } finally { stop.mockRestore(); }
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

  it('the ring\'s legs are walked rolling; a tour\'s legs (heights) only through a straight point on one storey, and a profile without the setting never', async () => {
    const seen: Array<{ rolling?: boolean; x?: number }> = [];
    const walk = vi.spyOn(api, 'walkTo').mockImplementation(async (t, opts) => { seen.push({ rolling: opts?.rolling, x: Math.round((parseMapCoords(String(t))?.x ?? 0) - OX) }); return { ok: true, message: 'arrived' }; });
    host.me.x = 96; host.me.y = 96;
    const legs = async (profile: ReturnType<typeof buildAutoProfile>): Promise<void> => {
      seen.length = 0;
      walk.mockClear();
      api.routine.start(profile, 'player');
      for (let t = 0; t < 6000 && seen.length < 4; t += 100) { host.t += 100; vi.advanceTimersByTime(100); api.tick(); await vi.advanceTimersByTimeAsync(0); }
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
    // A two-point tour doubles back at each point (180 degrees): a stop at each, as is a point whose next is a storey up.
    const tour = tourRoute([{ x: 96, y: 96, z: 94 }, { x: 110, y: 96, z: 94 }], HOLTBURG);
    api.routine.routeNoDrops = true;
    await legs(buildAutoProfile(loadout, tour));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.rolling === undefined), JSON.stringify(seen)).toBe(true);
    const upstairs = tourRoute([{ x: 96, y: 96, z: 94 }, { x: 110, y: 96, z: 94 }, { x: 124, y: 96, z: 101 }, { x: 138, y: 96, z: 101 }], HOLTBURG);
    await legs(buildAutoProfile(loadout, upstairs));
    // Heights 94, 94, 101, 101 at x 96, 110, 124, 138. The first point (96) doubles back on the last (180 degrees) and the second
    // (110) has the next one 7 m up: stopped at. The third (124: straight on, the next on its floor) is rolled; the fourth (138:
    // the next, round the loop, is 7 m down) is stopped at.
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(new Map(seen.map((s) => [s.x, s.rolling])), JSON.stringify(seen)).toEqual(new Map([[96, undefined], [110, undefined], [124, true], [138, undefined]]));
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

describe('a cast at a target behind you: faced at the turn rate first', () => {
  const GOLEM = 0x80003001;
  const WAND = 0x70000001;
  let host: FakeHost;
  let api: AgentApi;
  let casts: Array<{ at: number; heading: number }>;
  const heads: Array<{ t: number; h: number }> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    const t0 = Date.now();
    host.now = () => Date.now() - t0;
    const spells = new Map<number, CombatSpellTableEntry & { desc: string; baseMana: number }>([
      [86, { name: 'Force Bolt I', desc: '', category: 122, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
      [6, { name: 'Heal Self I', desc: '', category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
    ]);
    host.spells = () => [86, 6].map((id) => {
      const sp = spells.get(id)!;
      return { id, name: sp.name, school: sp.school === 1 ? 'War' : 'Life', level: 1, category: sp.category, power: sp.power, projectile: sp.school === 1, range: 30, ...(sp.bitfield & 0x8 ? { self: true } : {}) };
    });
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells });
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [
      { id: 34, name: 'War Magic', training: 'trained', base: 40, buffed: 40 }, { id: 33, name: 'Life Magic', training: 'trained', base: 40, buffed: 40 },
    ];
    (host as unknown as { lineOfFire: () => unknown }).lineOfFire = () => ({ dist: 10, blockedAt: null });
    host.inv = [{ guid: WAND, name: 'Training Wand', where: 'equipped', slot: 'Held', type: 'Caster', itemType: 0x8000 }];
    host.me.mana = { current: 100, max: 100 };
    host.me.yaw = compassToYaw(180); // facing south; the golem is 10 m north
    host.add({ guid: GOLEM, name: 'Sparring Golem', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 30 });
    host.attackPending = () => false;
    casts = [];
    heads.length = 0;
    host.cast = (id: number, tg: number | null) => {
      host.sent.push(`cast ${id} ${tg === null ? 'self' : tg.toString(16)}`);
      casts.push({ at: host.now(), heading: yawToCompass(host.me.yaw) });
      host.dying.add(GOLEM);
      return true;
    };
    api = new AgentApi(host);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  async function castAt(steer: boolean): Promise<void> {
    api.steerTurns = steer;
    expect(api.attack('Sparring Golem').ok).toBe(true);
    for (let t = 0; t < 6000; t += 100) { await vi.advanceTimersByTimeAsync(100); heads.push({ t: host.now(), h: yawToCompass(host.me.yaw) }); api.tick(); }
  }

  it('steerTurns: turns the 180 degrees at the hold-run turn rate (about 1.3 s), casts after facing, never before', async () => {
    await castAt(true);
    expect(casts.length).toBeGreaterThan(0);
    // 180 degrees at 129 degrees/s (a player's A / D with the default Run hold key, standing), less the FACE_WITHIN_DEG already counted
    // as facing: about 1.3 s, never the first tick.
    expect(casts[0].at).toBeGreaterThan(1100);
    expect(casts[0].at).toBeLessThan(1800);
    expect(Math.abs(turned(casts[0].heading, 0))).toBeLessThanOrEqual(FACE_WITHIN_DEG);
    let maxStep = 0;
    for (let i = 1; i < heads.length; i++) maxStep = Math.max(maxStep, Math.abs(turned(heads[i - 1].h, heads[i].h)));
    expect(maxStep).toBeLessThanOrEqual(turnRateDegPerS(true) * 0.1 + FACE_WITHIN_DEG + 1e-6);
    expect(maxStep).toBeGreaterThan(0);
  });

  it('control, without steerTurns the cast\'s turn snaps: faced and cast within the first tick or two', async () => {
    await castAt(false);
    expect(casts.length).toBeGreaterThan(0);
    expect(casts[0].at).toBeLessThan(600);
  });
});
