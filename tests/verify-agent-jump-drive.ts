/**
 * AUTO-PLAY.jump-drive (Auto Play P3, JD): the agent's jump driven closed-loop from the frame loop (agent/jumpDrive.ts).
 *
 * The old drive (AgentApi.leap) put Space, W and Space-up in through setTimeout, so the power the game measured (press frame to
 * release frame, CharacterAnimController.jumpPowerAt) depended on the frame rate, and a W that landed before the frame that saw
 * the press made the charge a running one. These tests run the REAL CameraController and CharacterAnimController in main.ts's
 * frame order (the agent's hook, then the jump release, then update) on a simulated clock at 16, 100 and 250 ms frames:
 *   - the release is on the first frame whose own power bar has reached the target (within one frame's worth), and the old
 *     timer path, run through the same rig, does not hold the same property;
 *   - a charge that is not a standing one is cancelled and made again, and the direction keys go down only after a standing one;
 *   - the jump has landed when the body is down and still, so a body still falling when the old timer would have ended it is
 *     judged where it comes to rest;
 *   - every one of the 17 modes presses the keys that give its launch velocity on the real controller;
 *   - the planner and jumpLaunchFor take a mode; the record and its one planned-against-actual line carry the fields.
 * No real delay: the clock is the rig's own.
 */
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getJumpVelocity } from '@ac/shared';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand, MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';
import { jumpLaunchVelocity } from '../packages/renderer/src/player/JumpLaunch.js';
import {
  JUMP_MODES, jumpLaunchFor, modeVelocity, type JumpMode,
} from '../packages/renderer/src/agent/jumpCalc.js';
import {
  JumpDrive, jumpLine, modeKeys, type JumpControllerState, type JumpDriveIO, type JumpLaunchInfo, type JumpRecord, type JumpTouchdownInfo,
} from '../packages/renderer/src/agent/jumpDrive.js';
import { judgeLanding, jumpOptions, reaimJump, type JumpKit } from '../packages/renderer/src/agent/jumpPlan.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const g = globalThis as unknown as { document?: unknown };
let savedDocument: unknown;
beforeAll(() => { savedDocument = g.document; g.document = { activeElement: null }; });
afterAll(() => { g.document = savedDocument; });

const STYLE = 0x3d;

/** The local player as main.ts runs it, around the real controllers; the frame order is main.ts's. */
function rig(o: { frameMs: number; stance?: number; runRate?: number; runIsDefault?: boolean; floorZ?: (x: number, y: number) => number; jumpSkill?: number }) {
  const mm = {
    queueAction: () => {}, setStanceFromId: () => {}, changeStyle: () => true,
    requestMotion: (): boolean => true, setForwardMotion: (): boolean => true, removeLinkAnimations: (): void => {},
    isPlayingAction: false, motion: MotionManager.compositeKey(STYLE, MotionCommand.Ready & 0xFFFFF),
    stance: MotionManager.compositeKey(STYLE, MotionCommand.Ready & 0xFFFFF), styleKey: STYLE,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cac = new CharacterAnimController(mm as any);
  if (o.stance !== undefined) cac.setStance(o.stance);
  const cc = new CameraController();
  cc.runRate = o.runRate ?? 1;
  cc.runIsDefault = o.runIsDefault ?? true;
  const floorZ = o.floorZ ?? (() => 0);
  const body = { x: 0, y: 0, z: 0 };
  let air: { vx: number; vy: number; vz: number } | null = null;
  let coast: { x: number; y: number } | null = null;
  let launch: JumpLaunchInfo | null = null;
  let touchdown: JumpTouchdownInfo | null = null;
  let seq = 0;
  let t = 1000.37; // not on a whole frame: a frame at 16.67 ms never lines up with a decision's own clock
  const keyLog: Array<{ t: number; code: string; down: boolean; charging: boolean; standing: boolean }> = [];
  const cancelled: number[] = [];
  const launches: JumpLaunchInfo[] = [];
  const key = (code: string, down: boolean): void => {
    keyLog.push({ t, code, down, charging: cac.jumpCharging, standing: cac.standingLongJump });
    if (down) cc.simulateKeyDown(code, 'agent'); else cc.simulateKeyUp(code, 'agent');
  };
  const io: JumpDriveIO = {
    key,
    state: (now): JumpControllerState => ({
      charging: cac.jumpCharging, standing: cac.standingLongJump, power: cac.jumpPowerAt(now / 1000),
      ...(cac.jumpChargeStartMs !== null ? { chargeStartMs: cac.jumpChargeStartMs } : {}),
      airborne: cac.airborne, body: { ...body }, launch, touchdown, chargeEnd: cac.lastChargeEnd,
    }),
    cancelCharge: () => { cancelled.push(t); cac.cancelJumpCharge('agent'); },
    releaseAt: (power, now) => cac.releaseJumpAt(power, now / 1000),
    paceShift: (walk) => walk === cc.runIsDefault,
  };
  const skill = o.jumpSkill ?? 100;
  /** main.ts's frame, after the agent's hook: the release read, the launch, then update(); then the body's physics. */
  const frame = (hook: (now: number) => void): void => {
    const dt = o.frameMs / 1000;
    t += o.frameMs;
    hook(t);
    const wasStanding = cac.standingLongJump;
    const power = cac.jumpCharging && !cc.isJumpHeld ? cac.triggerJump(cc, t / 1000) : null;
    if (power !== null) {
      const up = getJumpVelocity(0, skill, power);
      const l = jumpLaunchVelocity(cc, up);
      launch = { seq: ++seq, t, power, standing: wasStanding, local: { ...l.local }, jumpSkill: skill, burden: 0, runRate: cc.runRate, at: { ...body } };
      launches.push(launch);
      air = { vx: l.world.x, vy: l.world.z, vz: up };
      coast = null;
    }
    cc.standingLongJump = cac.standingLongJump;
    cac.update(dt, cc, t / 1000);
    // Body: 1/120 s steps; touchdown on the first step whose feet are at or under the floor, falling; then a coasting friction.
    for (let s = 0; s < dt - 1e-9; s += 1 / 120) {
      const h = Math.min(1 / 120, dt - s);
      if (air) {
        body.x += air.vx * h; body.y += air.vy * h;
        body.z += air.vz * h - 4.9 * h * h; air.vz -= 9.8 * h;
        const f = floorZ(body.x, body.y);
        if (air.vz < 0 && body.z <= f) {
          body.z = f;
          touchdown = { seq: ++seq, t, at: { ...body }, impactVz: air.vz };
          coast = air.vx || air.vy ? { x: air.vx, y: air.vy } : null;
          air = null;
          cac.onLanded();
        }
      } else if (coast) {
        body.x += coast.x * h; body.y += coast.y * h;
        const k = Math.exp(-3 * h);
        coast = { x: coast.x * k, y: coast.y * k };
        if (Math.hypot(coast.x, coast.y) < 0.05) coast = null;
      }
    }
  };
  return { cac, cc, io, frame, body, keyLog, cancelled, launches, now: () => t, get launch() { return launch; } };
}

type Rig = ReturnType<typeof rig>;

function drive(r: Rig, o: { mode?: JumpMode; power: number; frameMax?: number; ceilingMs?: number; maxAttempts?: number }): { d: JumpDrive; frames: number } {
  const d = new JumpDrive(r.io, { mode: o.mode ?? { dir: 'F', pace: 'run' }, power: o.power, ceilingMs: o.ceilingMs ?? 30_000, ...(o.maxAttempts ? { maxAttempts: o.maxAttempts } : {}) }, 1);
  let frames = 0;
  while (!d.done && frames < (o.frameMax ?? 4000)) { r.frame((now) => d.frame(now)); frames++; }
  return { d, frames };
}

describe('the release is the controller\'s own power bar, at any frame rate', () => {
  const TARGETS = [0.2, 0.55, 0.9];
  for (const frameMs of [16, 100, 250]) {
    it(`${frameMs} ms frames: the power launched is at the target, within one frame's worth over, and the charge was standing`, () => {
      for (const target of TARGETS) {
        const r = rig({ frameMs });
        const { d } = drive(r, { power: target });
        expect(d.record.outcome, `target ${target}`).toBe('landed');
        const l = d.record.launch!;
        expect(l.standing).toBe(true);
        expect(l.power).toBeGreaterThanOrEqual(target - 1e-9);
        expect(l.power - target).toBeLessThanOrEqual(frameMs / 1000 + 1e-9);
        // The record says what the release saw and what launched.
        expect(d.record.powerUsed).toBe(l.power);
        expect(d.record.powerAtRelease).toBeGreaterThanOrEqual(target - 1e-9);
        // The release frame is the first at which the bar read the target: the frame before it read less.
        expect(l.power - frameMs / 1000).toBeLessThan(target);
      }
    });
  }

  /**
   * The old drive, through the same rig: Space down when the agent decides, W 60 ms later, Space up after max(120, hold) ms, all
   * by timers (AgentApi.leap before this change). A decision between frames (an RPC's, a timer's) lands off the frame grid.
   */
  function oldTimerLeap(r: Rig, target: number, offsetMs: number): { standing: boolean; power: number } | null {
    const timers: Array<{ at: number; fn: () => void }> = [];
    const hold = Math.max(120, Math.round(target * 1000));
    let started = false;
    let frames = 0;
    const start = r.now() + offsetMs;
    while (!r.launch && frames++ < 400) {
      r.frame((now) => {
        // Timers fire between frames, at their own times, in order; a frame sees what has fired by its time.
        if (!started && now >= start) {
          started = true;
          r.io.key('Space', true);
          timers.push({ at: start + 60, fn: () => { r.io.key('KeyW', true); } }, { at: start + hold, fn: () => r.io.key('Space', false) });
        }
        timers.sort((a, b) => a.at - b.at);
        while (timers.length && timers[0].at <= now) timers.shift()!.fn();
      });
    }
    const l = r.launch as JumpLaunchInfo | null;
    return l ? { standing: l.standing, power: l.power } : null;
  }
  const holdsProperty = (res: { standing: boolean; power: number } | null, target: number, frameMs: number): boolean =>
    !!res && res.standing && res.power >= target - 1e-9 && res.power - target <= frameMs / 1000 + 1e-9;

  it('the old timer path does not hold the same property: a decision between frames makes a running charge, or the wrong power', () => {
    const failures: string[] = [];
    for (const frameMs of [16, 100, 250]) {
      for (const target of TARGETS) {
        // Decided 30% into a frame: the press is seen by the NEXT frame, 70% of a frame later.
        const r = rig({ frameMs });
        const res = oldTimerLeap(r, target, frameMs * 0.3);
        if (!holdsProperty(res, target, frameMs)) failures.push(`${frameMs} ms, target ${target}: ${res ? `standing ${res.standing}, power ${res.power.toFixed(3)}` : 'no launch'}`);
      }
    }
    // It fails at the frame rates where a frame is longer than the 60 ms the W waited, and the new drive holds at every one of them.
    expect(failures.some((f) => f.startsWith('100 ms'))).toBe(true);
    expect(failures.some((f) => f.startsWith('250 ms'))).toBe(true);
    expect(holdsProperty(oldTimerLeap(rig({ frameMs: 100 }), 0.55, 30), 0.55, 100)).toBe(false);
    for (const frameMs of [16, 100, 250]) {
      const r = rig({ frameMs });
      const { d } = drive(r, { power: 0.55 });
      expect(holdsProperty({ standing: d.record.launch!.standing, power: d.record.launch!.power }, 0.55, frameMs)).toBe(true);
    }
  });

  it('presses Space with nothing held, and the direction keys only once the controller reports a standing charge', () => {
    const r = rig({ frameMs: 100 });
    // A direction key left down by an earlier action: the drive lets go of it before the charge.
    r.cc.simulateKeyDown('KeyW', 'agent');
    drive(r, { power: 0.5, mode: { dir: 'FR', pace: 'run' } });
    const down = (code: string) => r.keyLog.find((k) => k.code === code && k.down);
    const space = down('Space')!;
    expect(r.keyLog.some((k) => k.code === 'KeyW' && !k.down && k.t < space.t)).toBe(true);
    for (const code of ['KeyW', 'KeyC']) {
      const k = down(code)!;
      expect(k.t).toBeGreaterThan(space.t);
      expect(k.charging && k.standing).toBe(true);
    }
    // Space goes up before the direction keys do, and they go up once the launch is made.
    const spaceUp = r.keyLog.find((k) => k.code === 'Space' && !k.down && k.t > space.t)!;
    expect(spaceUp.t).toBeGreaterThanOrEqual(down('KeyW')!.t);
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0].local.x).toBeGreaterThan(0);
    expect(r.launches[0].local.y).toBeGreaterThan(0);
  });
});

describe('the power launched is the one asked for, whatever the frame rate', () => {
  const FULL = { normal: 1000, dual: 800 };
  /** One driven jump; `frameMs` gives each frame its length, told whether the charge runs. */
  const jump = (target: number, frameMs: (charging: boolean) => number, stance?: number) => {
    const o = { frameMs: 16, ...(stance === undefined ? {} : { stance }) };
    const r = rig(o);
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: target, ceilingMs: 30_000 }, 1);
    for (let i = 0; i < 4000 && !d.done; i++) {
      o.frameMs = frameMs(r.cac.jumpCharging);
      r.frame((now) => d.frame(now));
    }
    return { r, d };
  };
  const rates: Array<[string, () => (charging: boolean) => number]> = [
    ...[144, 60, 30, 15, 10].map((hz): [string, () => () => number] => [`${hz} frames a second`, () => () => 1000 / hz]),
    ['60 a second with one 150 ms hitch in the charge', () => {
      let hitched = false;
      return (charging) => (charging && !hitched ? ((hitched = true), 150) : 1000 / 60);
    }],
  ];

  it.each(rates)('%s: the launch, its record and the drive\'s record all carry the planned power', (_name, frames) => {
    for (const [stance, full] of [[undefined, FULL.normal], [MotionStance.DualWieldCombat, FULL.dual]] as const) {
      for (const target of [0.02, 0.05, 0.1, 0.45, 1]) {
        const { r, d } = jump(target, frames(), stance);
        expect(d.record.outcome).toBe('landed');
        expect(r.launches).toHaveLength(1);
        const power = d.record.launch!.power;
        expect(power, `target ${target}`).toBeCloseTo(target, 12);
        expect(d.record.powerAtRelease).toBe(power);
        expect(d.record.powerUsed).toBe(power);
        expect(d.record.launch!.standing).toBe(true);
        expect(d.record.launch!.local.z).toBe(getJumpVelocity(0, 100, power));
        // Never ahead of the bar: the key was down at least as long as the power takes.
        expect(d.record.releaseFrameAt! - d.record.pressFrameAt!).toBeGreaterThanOrEqual(target * full - 1e-6);
      }
    }
  });

  it('a player\'s own release is read off the bar of the frame that sees it, as ever', () => {
    const r = rig({ frameMs: 100 });
    const none = (): void => {};
    r.cc.simulateKeyDown('Space', 'player');
    for (let i = 0; i < 4; i++) r.frame(none);
    const start = r.cac.jumpChargeStartMs!;
    r.cc.simulateKeyUp('Space', 'player');
    r.frame(none);
    expect(r.launches[0].power).toBeCloseTo((r.now() - start) / 1000, 9);
    expect(r.launches[0].power).toBeCloseTo(0.4, 9);
  });

  it('a release set while the player still holds the key is void: their own release counts, off the bar', () => {
    const r = rig({ frameMs: 100 });
    r.cc.simulateKeyDown('Space', 'player');
    for (let i = 0; i < 4; i++) r.frame(() => {});
    r.frame((now) => { expect(r.io.releaseAt(0.2, now)).toBe(0.2); });
    expect(r.launches).toHaveLength(0);
    r.cc.simulateKeyUp('Space', 'player');
    r.frame(() => {});
    expect(r.launches[0].power).toBeCloseTo(0.5, 9);
  });

  it('a release before the charge has begun launches nothing and leaves nothing behind for the next charge', () => {
    const r = rig({ frameMs: 100 });
    r.frame((now) => { expect(r.io.releaseAt(0.7, now)).toBeNull(); });
    r.cc.simulateKeyDown('Space', 'player');
    for (let i = 0; i < 3; i++) r.frame(() => {});
    r.cc.simulateKeyUp('Space', 'player');
    r.frame(() => {});
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0].power).toBeCloseTo(0.3, 9);
  });

  it('a release never launches more than the bar has reached, and a cancelled one is forgotten', () => {
    const r = rig({ frameMs: 100 });
    r.cc.simulateKeyDown('Space', 'agent');
    for (let i = 0; i < 3; i++) r.frame(() => {});
    r.frame((now) => { expect(r.io.releaseAt(0.9, now)).toBeCloseTo(0.3, 9); r.cc.simulateKeyUp('Space', 'agent'); });
    expect(r.launches[0].power).toBeCloseTo(0.3, 9);
    const again = rig({ frameMs: 100 });
    again.cc.simulateKeyDown('Space', 'agent');
    for (let i = 0; i < 6; i++) again.frame(() => {});
    again.frame((now) => { again.io.releaseAt(0.1, now); again.cac.cancelJumpCharge('agent'); again.cc.simulateKeyUp('Space', 'agent'); });
    expect(again.launches).toHaveLength(0);
    again.cc.simulateKeyDown('Space', 'agent');
    for (let i = 0; i < 3; i++) again.frame(() => {});
    again.cc.simulateKeyUp('Space', 'agent');
    again.frame(() => {});
    expect(again.launches[0].power).toBeCloseTo(0.3, 9);
  });
});

describe('a charge that is not standing is cancelled and made again', () => {
  it('a turn key held at the press: cancelled (no jump), Space let go, and the next charge standing launches', () => {
    const r = rig({ frameMs: 50 });
    r.cc.simulateKeyDown('KeyA', 'player'); // someone else is turning: CMotionInterp::is_standing_still fails
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.4, ceilingMs: 30_000 }, 1);
    let released = false;
    for (let i = 0; i < 600 && !d.done; i++) {
      r.frame((now) => {
        d.frame(now);
        // The turn key goes up after the first retry.
        if (!released && d.record.retries.length === 1) { released = true; r.cc.simulateKeyUp('KeyA', 'player'); }
      });
    }
    expect(d.record.outcome).toBe('landed');
    expect(d.record.retries.map((x) => x.why)).toEqual(['not-standing']);
    expect(d.record.attempts).toBe(2);
    expect(r.cancelled).toHaveLength(1);
    // Exactly one jump was made: the first charge launched nothing, and no direction key went down in it.
    expect(r.launches).toHaveLength(1);
    expect(r.launches[0].standing).toBe(true);
    const firstCharge = r.keyLog.filter((k) => k.t <= r.cancelled[0]);
    expect(firstCharge.some((k) => k.code === 'KeyW' && k.down)).toBe(false);
  });

  it('gives up with no jump when every charge is a running one (after maxAttempts)', () => {
    const r = rig({ frameMs: 50 });
    r.cc.simulateKeyDown('KeyA', 'player');
    const { d } = drive(r, { power: 0.4, maxAttempts: 3 });
    expect(d.record.outcome).toBe('not-standing');
    expect(d.record.attempts).toBe(3);
    expect(r.launches).toHaveLength(0);
    // Nothing is left held by the drive.
    expect(r.cc.isJumpHeld).toBe(false);
    expect(r.cc.isMovingForward).toBe(false);
    expect(r.cac.jumpCharging).toBe(false);
  });
});

describe('landed means the body is down and still, not that a timer ran out', () => {
  it('a body still falling when the old timer would have ended the jump is judged where it comes to rest', () => {
    // The plan expected the floor under the take-off level; there is a 20 m drop beyond 1.2 m: the flight lasts far longer.
    const floorZ = (x: number, y: number): number => (Math.hypot(x, y) > 1.2 ? -20 : 0);
    const plannedFlight = 0.9;
    const r = rig({ frameMs: 33, floorZ });
    const power = 0.6;
    const hold = power * 1000;
    const oldExpiry = hold + Math.max(plannedFlight * 1000 + 700, 300); // AgentApi's old `until`, from the leap
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power, ceilingMs: 60_000, planned: { power, holdMs: hold, flight: plannedFlight } }, 1);
    let airborneAtOldExpiry: boolean | null = null;
    let launchedAt: number | null = null;
    for (let i = 0; i < 4000 && !d.done; i++) {
      r.frame((now) => {
        d.frame(now);
        if (d.record.spaceDownAt !== null && airborneAtOldExpiry === null && now - d.record.spaceDownAt >= oldExpiry) airborneAtOldExpiry = r.cac.airborne;
        if (launchedAt === null && r.launch) launchedAt = now;
      });
    }
    expect(airborneAtOldExpiry).toBe(true); // the old timer would have judged a body in mid-fall
    expect(d.record.outcome).toBe('landed');
    expect(d.record.touchdown!.at!.z).toBe(-20);
    expect(d.record.rest!.z).toBe(-20);
    // Down and still: it came to rest after the coast, not at the touchdown.
    expect(Math.hypot(d.record.rest!.x - d.record.touchdown!.at!.x, d.record.rest!.y - d.record.touchdown!.at!.y)).toBeGreaterThan(0.05);
    expect(d.record.restAt!).toBeGreaterThan(d.record.touchdown!.t);
    expect(d.record.touchdown!.impactVz!).toBeLessThan(-15);
  });

  it('the clock is only the outer ceiling: a body that never comes down ends the drive, airborne', () => {
    const r = rig({ frameMs: 100, floorZ: () => -1e9 });
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.3, ceilingMs: 2000, airExtraMs: 1500 }, 1);
    for (let i = 0; i < 400 && !d.done; i++) r.frame((now) => d.frame(now));
    expect(d.record.outcome).toBe('ceiling-airborne');
    expect(r.cc.isJumpHeld).toBe(false);
  });

  it('ending before the release cancels the charge: a clock stalled past the ceiling mid-charge launches nothing', () => {
    const r = rig({ frameMs: 16 });
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.9, ceilingMs: 2000 }, 1);
    for (let i = 0; i < 12; i++) r.frame((now) => d.frame(now));
    expect(r.cac.jumpCharging).toBe(true);
    expect(d.done).toBe(false);
    // The page stalls: the next frame is 5 s later, past the ceiling, mid-charge (the bar would read full there).
    d.frame(r.now() + 5000);
    expect(d.record.outcome).toBe('ceiling');
    expect(r.cancelled.length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 20; i++) r.frame((now) => d.frame(now));
    expect(r.launches).toHaveLength(0);
    expect(r.cac.jumpCharging).toBe(false);
    expect(r.cc.isJumpHeld).toBe(false);
  });

  it('a teleport mid-charge ends the drive and launches nothing; mid-air it ends it with nothing held', () => {
    const charging = rig({ frameMs: 16 });
    const d1 = new JumpDrive(charging.io, { mode: { dir: 'F', pace: 'run' }, power: 0.9, ceilingMs: 30_000 }, 1);
    for (let i = 0; i < 12; i++) charging.frame((now) => d1.frame(now));
    expect(charging.cac.jumpCharging).toBe(true);
    charging.body.x += 400; // a portal, a recall
    charging.frame((now) => d1.frame(now));
    expect(d1.record.outcome).toBe('teleport');
    for (let i = 0; i < 20; i++) charging.frame((now) => d1.frame(now));
    expect(charging.launches).toHaveLength(0);
    expect(charging.cc.isJumpHeld).toBe(false);

    const air = rig({ frameMs: 16 });
    const d2 = new JumpDrive(air.io, { mode: { dir: 'F', pace: 'run' }, power: 0.4, ceilingMs: 30_000 }, 1);
    for (let i = 0; i < 400 && !(air.launches.length && air.cac.airborne); i++) air.frame((now) => d2.frame(now));
    expect(air.cac.airborne).toBe(true);
    air.body.y += 250;
    air.frame((now) => d2.frame(now));
    expect(d2.record.outcome).toBe('teleport');
    expect(d2.record.rest).not.toBeNull();
    expect(air.cc.isJumpHeld).toBe(false);
    expect(air.keyLog.filter((k) => k.down).every((k) => air.keyLog.some((u) => !u.down && u.code === k.code && u.t >= k.t))).toBe(true);
  });

  it('a 100 m drop across a 600 ms frame hitch is not a teleport: the fall is vertical, the drive judges it landed', () => {
    const r = rig({ frameMs: 600, floorZ: (x, y) => (Math.hypot(x, y) > 1.2 ? -100 : 0) });
    const { d } = drive(r, { power: 0.5 });
    expect(d.record.outcome).toBe('landed');
    expect(d.record.touchdown!.impactVz!).toBeLessThan(-30);
  });

  it('a normal long fall is not a teleport: a 20 m drop at 250 ms frames lands', () => {
    const r = rig({ frameMs: 250, floorZ: (x, y) => (Math.hypot(x, y) > 1.2 ? -20 : 0) });
    const { d } = drive(r, { power: 0.5 });
    expect(d.record.outcome).toBe('landed');
  });

  it('dual-wield stance charges in 0.8 s: the same target is released sooner, within one frame of its own bar', () => {
    for (const frameMs of [16, 100]) {
      const dual = rig({ frameMs, stance: MotionStance.DualWieldCombat });
      const { d } = drive(dual, { power: 0.8 });
      expect(d.record.outcome).toBe('landed');
      const l = d.record.launch!;
      expect(l.power).toBeGreaterThanOrEqual(0.8 - 1e-9);
      // One frame is frameMs / 800 of the 0.8 s bar.
      expect(l.power - 0.8).toBeLessThanOrEqual(frameMs / 800 + 1e-9);
      const held = d.record.releaseFrameAt! - d.record.pressFrameAt!;
      expect(held).toBeGreaterThanOrEqual(640 - 1e-6);
      expect(held).toBeLessThanOrEqual(640 + frameMs + 1e-6);
      // The same target on the 1.0 s bar holds longer: the stance is what the drive followed.
      const normal = rig({ frameMs });
      const { d: dn } = drive(normal, { power: 0.8 });
      expect(dn.record.releaseFrameAt! - dn.record.pressFrameAt!).toBeGreaterThanOrEqual(800 - 1e-6);
    }
  });

  it('a standing jump straight up is down and at rest where it left', () => {
    const r = rig({ frameMs: 33 });
    const { d } = drive(r, { power: 0.5, mode: { dir: 'none', pace: 'run' } });
    expect(d.record.outcome).toBe('landed');
    expect(d.record.rest).toEqual({ x: 0, y: 0, z: 0 });
    expect(d.record.launch!.local.x).toBe(0);
    expect(d.record.launch!.local.y).toBe(0);
  });
});

describe('all 17 modes press the keys that give their launch velocity', () => {
  const EXPECT_KEYS: Record<string, string[]> = {
    none: [], F: ['KeyW'], B: ['KeyS'], L: ['KeyZ'], R: ['KeyC'], FL: ['KeyW', 'KeyZ'], FR: ['KeyW', 'KeyC'], BL: ['KeyS', 'KeyZ'], BR: ['KeyS', 'KeyC'],
  };
  it('there are 17 modes: eight directions at both paces and straight up', () => {
    expect(JUMP_MODES).toHaveLength(17);
  });
  for (const runIsDefault of [true, false]) {
    for (const runRate of [1, 2.5]) {
      it(`RunAsDefaultMovement ${runIsDefault ? 'on' : 'off'}, run rate ${runRate}: modeKeys on the real controller = modeVelocity`, () => {
        for (const mode of JUMP_MODES) {
          const cc = new CameraController();
          cc.runRate = runRate;
          cc.runIsDefault = runIsDefault;
          const keys = modeKeys(mode, (walk) => walk === runIsDefault);
          // The direction keys are the mode's; the hold-run key goes with them exactly when the pace needs it.
          expect(keys.filter((k) => k !== 'ShiftLeft'), `${mode.dir}`).toEqual(EXPECT_KEYS[mode.dir]);
          expect(keys.includes('ShiftLeft'), `${mode.dir} ${mode.pace}`).toBe(mode.dir !== 'none' && (mode.pace === 'walk') === runIsDefault);
          for (const k of keys) cc.simulateKeyDown(k, 'agent');
          const live = cc.stateVelocity();
          const calc = modeVelocity(mode, runRate);
          expect(live.side, `${mode.dir} ${mode.pace} side`).toBeCloseTo(calc.side, 9);
          expect(live.forward, `${mode.dir} ${mode.pace} forward`).toBeCloseTo(calc.forward, 9);
        }
      });
    }
  }
  it('drives every mode: a standing charge, then the launch velocity of that mode, at 33 ms frames', () => {
    for (const mode of JUMP_MODES) {
      const r = rig({ frameMs: 33, runRate: 1.8 });
      const { d } = drive(r, { power: 0.3, mode });
      expect(d.record.outcome, `${mode.dir} ${mode.pace}`).toBe('landed');
      const l = d.record.launch!;
      expect(l.standing).toBe(true);
      const v = modeVelocity(mode, 1.8);
      expect(l.local.x, `${mode.dir} ${mode.pace}`).toBeCloseTo(v.side, 9);
      expect(l.local.y, `${mode.dir} ${mode.pace}`).toBeCloseTo(v.forward, 9);
      // Nothing is left held once the jump is over.
      expect(r.cc.isMovingForward || r.cc.isMovingBackward || r.cc.isStrafingLeft || r.cc.isStrafingRight).toBe(false);
    }
  });
});

describe('the planner and the launch take a mode', () => {
  const state = { jumpSkillCurrent: 150, staminaCurrent: 100, burden: 0.3, runRate: 1.6, stanceId: 0 };
  it('jumpLaunchFor: a pace alone is the forward mode as before; a mode gives its own forward and side', () => {
    const fwd = jumpLaunchFor(state, 0.5, false);
    expect(fwd.side).toBe(0);
    expect(fwd.forward).toBeCloseTo(modeVelocity({ dir: 'F', pace: 'run' }, 1.6).forward, 9);
    expect(jumpLaunchFor(state, 0.5, true).forward).toBeCloseTo(3.12, 9);
    for (const mode of JUMP_MODES) {
      const l = jumpLaunchFor(state, 0.5, mode);
      const v = modeVelocity(mode, 1.6);
      expect(l.forward).toBeCloseTo(v.forward, 9);
      expect(l.side).toBeCloseTo(v.side, 9);
      expect(l.up).toBe(fwd.up);
    }
  });

  const flat: JumpKit = {
    floor: (x, y, z) => { void x; void y; return z >= -0.05 ? 0 : null; },
    airStep: (f, dx, dy) => ({ x: f.x + dx, y: f.y + dy }),
    launch: (power, walk, dir) => {
      const v = modeVelocity({ dir: dir ?? 'F', pace: walk ? 'walk' : 'run' }, 1);
      return { forward: v.forward, side: v.side, up: getJumpVelocity(0, 100, power) };
    },
    chargeSeconds: 1,
  };
  it('forward alone by default: no mode, no facing on a spec (the walker plans as before)', () => {
    const opts = jumpOptions(flat, { x: 0, y: 0, z: 0 }, { x: 1, y: 0 }, { maxDamage: 50, minDistance: 0.6 });
    // A flat floor has nothing to cross, but a jump that lands a body-length on is an option.
    for (const o of opts) { expect(o.mode).toBeUndefined(); expect(o.facing).toBeUndefined(); }
  });
  it('a sidestep or backward mode travels the planned way facing another: facing = the travel turned back by the mode\'s angle', () => {
    const east = { x: 1, y: 0 };
    // One mode at a time: two modes that land on the same spot are the same option (the first stays).
    const only = (m: 'R' | 'L' | 'B' | 'FR') => jumpOptions(flat, { x: 0, y: 0, z: 0 }, east, { maxDamage: 50, minDistance: 0.6, dirs: [m], max: 40 });
    const by = (m: 'R' | 'L' | 'B' | 'FR') => only(m).filter((o) => o.mode === m);
    const opts = [...only('R'), ...only('L'), ...only('B'), ...only('FR')];
    expect(by('R').length).toBeGreaterThan(0);
    // Strafing right to travel east: face north (a quarter turn left of the travel).
    expect(by('R')[0].facing!.x).toBeCloseTo(0, 6);
    expect(by('R')[0].facing!.y).toBeCloseTo(1, 6);
    expect(by('L')[0].facing!.y).toBeCloseTo(-1, 6);
    // Backward to travel east: face west.
    expect(by('B')[0].facing!.x).toBeCloseTo(-1, 6);
    // Every spec still lands along the travel direction.
    for (const o of opts) { expect(o.dir).toEqual(east); expect(o.to.y).toBeCloseTo(0, 6); expect(o.to.x).toBeGreaterThan(0); }
    // A diagonal's facing is the travel turned by the diagonal's own angle (forward-right: face left of the travel by atan2(side, fwd)).
    const fr = by('FR')[0];
    const v = modeVelocity({ dir: 'FR', pace: fr.walk ? 'walk' : 'run' }, 1);
    const phi = Math.atan2(v.side, v.forward);
    expect(fr.facing!.x).toBeCloseTo(Math.cos(phi), 6);
    expect(fr.facing!.y).toBeCloseTo(Math.sin(phi), 6);
  });
  it('re-aiming keeps the mode and its facing', () => {
    const opts = jumpOptions(flat, { x: 0, y: 0, z: 0 }, { x: 1, y: 0 }, { maxDamage: 50, minDistance: 0.6, dirs: ['R'], max: 40 });
    const plan = opts[opts.length - 1];
    const again = reaimJump(flat, { x: -0.2, y: 0.1, z: 0 }, plan, 50);
    expect(again?.mode).toBe('R');
    expect(again?.facing).toBeDefined();
  });
});

describe('the record and its line', () => {
  it('every field a live run reads is filled, and the line says planned then actual', () => {
    const r = rig({ frameMs: 100, jumpSkill: 120 });
    const d = new JumpDrive(r.io, {
      mode: { dir: 'F', pace: 'walk' }, power: 0.45, ceilingMs: 30_000,
      planned: { power: 0.45, holdMs: 450, from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 2.5, z: 0 }, flight: 0.9, settle: 1.5, walk: true },
    }, 7);
    while (!d.done) r.frame((now) => d.frame(now));
    const rec: JumpRecord = d.record;
    expect(rec.seq).toBe(7);
    expect(rec.outcome).toBe('landed');
    expect(rec.attempts).toBe(1);
    expect(rec.standingAtPress).toBe(true);
    // Press frame <= release frame; the key injections bracket the charge.
    expect(rec.spaceDownAt).not.toBeNull();
    expect(rec.keysDownAt!).toBeGreaterThanOrEqual(rec.spaceDownAt!);
    expect(rec.spaceUpAt!).toBeGreaterThanOrEqual(rec.keysDownAt!);
    expect(rec.pressFrameAt! - rec.spaceDownAt!).toBeGreaterThanOrEqual(-1e-6);
    expect(rec.releaseFrameAt!).toBeGreaterThan(rec.pressFrameAt!);
    expect(rec.releaseFrameAt!).toBeGreaterThanOrEqual(rec.spaceUpAt!);
    expect(rec.powerAtRelease!).toBeGreaterThanOrEqual(0.45);
    expect(rec.powerUsed!).toBe(rec.launch!.power);
    expect(rec.posAtPress).not.toBeNull();
    expect(rec.posAtRelease).not.toBeNull();
    expect(rec.launch).toMatchObject({ jumpSkill: 120, burden: 0, runRate: 1, standing: true });
    expect(rec.launch!.local.z).toBeCloseTo(getJumpVelocity(0, 120, rec.launch!.power), 9);
    expect(rec.touchdown!.impactVz!).toBeLessThan(0);
    expect(rec.rest).not.toBeNull();
    expect(rec.planned).toMatchObject({ power: 0.45, holdMs: 450, flight: 0.9, settle: 1.5, walk: true });
    const line = jumpLine(rec);
    // The touchdown error leads the line, then the plan, then what happened.
    expect(line).toMatch(/^jump #7 F walk landed: touchdown [0-9.]+ m off the planned touchdown \(z [+-][0-9.]+ m\), slid [0-9.]+ m to rest \| planned walk power 0\.45 hold 450 ms .* \| actual 1 charge, standing;/);
    expect(line).toContain('launch local (');
    expect(line).toContain('skill 120');
    expect(line).toContain('touchdown (');
    expect(d.record.touchError).not.toBeNull();
    expect(d.record.slideM).not.toBeNull();
  });
});

describe('through the agent: AgentApi.jumpDriven on a host with a jump controller', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function flatHost(): FakeHost {
    const host = new FakeHost();
    host.floors = () => [0];
    host.me.z = 0;
    return host;
  }

  it('a forward-right jump: the keys, the launch, the ring buffer and the record', async () => {
    const host = flatHost();
    const api = new AgentApi(host);
    let result: Awaited<ReturnType<AgentApi['jumpDriven']>> | null = null;
    void api.jumpDriven({ dir: 'FR', power: 0.5 }).then((r) => { result = r; });
    for (let i = 0; i < 100 && !result; i++) { run(api, host, 100); await Promise.resolve(); }
    expect(result).not.toBeNull();
    const r = result!;
    expect(r.ok).toBe(true);
    expect(r.record!.mode).toEqual({ dir: 'FR', pace: 'run' });
    expect(r.record!.launch!.standing).toBe(true);
    expect(r.record!.launch!.power).toBeGreaterThanOrEqual(0.5 - 1e-9);
    expect(r.record!.launch!.power).toBeLessThan(0.5 + 1 / 30 + 1e-9);
    const v = modeVelocity({ dir: 'FR', pace: 'run' }, 1);
    expect(host.launches).toHaveLength(1);
    expect(host.launches[0].forward).toBeCloseTo(v.forward, 9);
    expect(api.jumpRecords()).toHaveLength(1);
    expect(api.jumpRecords()[0]).toBe(r.record);
    // The one line in the walker's trace form.
    const line = jumpLine(r.record!);
    expect(line).toContain('FR run landed');
  });

  it('refuses a host with no jump controller', async () => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    expect((await api.jumpDriven({})).ok).toBe(false);
  });

  it('a host.key that throws never escapes into the frame loop, and the jump still ends', async () => {
    const host = flatHost();
    const api = new AgentApi(host);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let result: Awaited<ReturnType<AgentApi['jumpDriven']>> | null = null;
    void api.jumpDriven({ dir: 'F', power: 0.5 }).then((r) => { result = r; });
    run(api, host, 150);
    host.key = () => { throw new Error('socket closed'); };
    for (let i = 0; i < 40 && !result; i++) {
      expect(() => run(api, host, 250)).not.toThrow();
      await Promise.resolve();
    }
    const warned = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(result).not.toBeNull();
    expect(warned.some((w) => /jump drive/.test(w))).toBe(true);
  });

  it('a second jump replaces the first (one jump at a time): the first ends aborted, with nothing held', async () => {
    const host = flatHost();
    const api = new AgentApi(host);
    let first: Awaited<ReturnType<AgentApi['jumpDriven']>> | null = null;
    void api.jumpDriven({ dir: 'F', power: 0.9 }).then((r) => { first = r; });
    run(api, host, 300);
    void api.jumpDriven({ dir: 'none', power: 0.2 });
    await Promise.resolve();
    expect((first as unknown as { record: JumpRecord } | null)?.record.outcome).toBe('aborted');
    run(api, host, 4000);
    expect(host.keys.has('Space')).toBe(false);
    expect(host.keys.has('KeyW')).toBe(false);
  });
});

describe('the landing verdict: the first ground contact against the planned touchdown, never the rest', () => {
  const open = { floor: (): number | null => 0 };
  /** A platform at z 10 for x <= 6, ground at z 0 beyond it (a drop of 10 m at the edge). */
  const platform = { floor: (x: number): number | null => (x <= 6 ? 10 : 0) };
  const P = (x: number, y: number, z: number) => ({ x, y, z });

  it('open ground: a touchdown on the plan that then slides 1 m is ON plan, the slide its own figure', () => {
    const v = judgeLanding(open, P(10, 0, 0), P(10.05, 0, 0), P(11.05, 0, 0));
    expect(v.rule).toBe('point');
    expect(v.onTarget).toBe(true);
    expect(v.slideM).toBeCloseTo(1, 6);
    expect(v.errH).toBeCloseTo(0.05, 6);
  });

  it('open ground: a touchdown 1 m off is OFF plan even when the slide ends it at the planned spot', () => {
    const v = judgeLanding(open, P(10, 0, 0), P(11, 0, 0), P(10, 0, 0));
    expect(v.onTarget).toBe(false);
    expect(v.errH).toBeCloseTo(1, 6);
    expect(v.slideM).toBeCloseTo(1, 6);
  });

  it('a host with no touchdown record is judged by its rest', () => {
    expect(judgeLanding(open, P(10, 0, 0), null, P(10.1, 0, 0)).onTarget).toBe(true);
    expect(judgeLanding(open, P(10, 0, 0), null, P(12, 0, 0)).onTarget).toBe(false);
  });

  it('a platform: a touchdown 0.8 m from the planned point, still on the platform, passes (the point rule would fail it)', () => {
    const v = judgeLanding(platform, P(4.4, 0, 10), P(5.2, 0, 10), P(5.2, 0, 10));
    expect(v.rule).toBe('surface');
    expect(v.onTarget).toBe(true);
    expect(v.errH).toBeCloseTo(0.8, 6);
    // 2 m off, on the platform: still on target (the edge holds the player).
    expect(judgeLanding(platform, P(3.5, 0, 10), P(5.5, 0, 10), P(5.5, 0, 10)).onTarget).toBe(true);
  });

  it('a 30 degree slope below an edge: a touchdown 0.6 m downhill (z -0.35) is a good landing, not a miss', () => {
    const k = Math.tan((30 * Math.PI) / 180);
    const slope = { floor: (x: number): number | null => (x <= 20 ? k * x : 0) };
    const plan = P(18, 0, k * 18);
    const at = P(17.4, 0, k * 17.4);
    const v = judgeLanding(slope, plan, at, at);
    expect(v.rule).toBe('surface');
    expect(at.z - plan.z).toBeCloseTo(-0.346, 2);
    expect(v.onTarget).toBe(true);
    // Past the top edge (the floor drops to 0) is still a fail.
    expect(judgeLanding(slope, plan, P(21, 0, 0), P(21, 0, 0)).onTarget).toBe(false);
  });

  it('stairs below an edge: a touchdown 0.6 m back down the flight (z -0.3) is a good landing; past the top is not', () => {
    const stairs = { floor: (x: number): number | null => (x <= 12 ? 0.3 * Math.floor(x / 0.5) : 0) };
    const plan = P(10.1, 0, 6.0);
    const down = P(9.5, 0, 5.7);
    const v = judgeLanding(stairs, plan, down, down);
    expect(v.rule).toBe('surface');
    expect(v.onTarget).toBe(true);
    expect(judgeLanding(stairs, plan, P(12.4, 0, 0), P(12.4, 0, 0)).onTarget).toBe(false);
  });

  it('a platform over open void (no floor to find under the edge) falls back to the point rule', () => {
    const voided = { floor: (x: number): number | null => (x <= 6 ? 10 : null) };
    const near = judgeLanding(voided, P(5, 0, 10), P(5.3, 0, 10), P(5.3, 0, 10));
    expect(near.rule).toBe('point');
    expect(near.onTarget).toBe(true);
    // 0.8 m on the platform fails the 0.75 m point rule: with no edge to find it is judged as open ground.
    const far = judgeLanding(voided, P(4.4, 0, 10), P(5.2, 0, 10), P(5.2, 0, 10));
    expect(far.rule).toBe('point');
    expect(far.onTarget).toBe(false);
  });

  it('a platform: a touchdown just past the edge fails, however the body then sits', () => {
    // Touched down 0.3 m past the edge: the floor there is the ground below, the feet at the platform's height or on the ground.
    expect(judgeLanding(platform, P(5.5, 0, 10), P(6.3, 0, 10), P(5.9, 0, 10)).onTarget).toBe(false);
    expect(judgeLanding(platform, P(5.5, 0, 10), P(6.3, 0, 0), P(6.3, 0, 0)).onTarget).toBe(false);
    // Across a gap on another platform of the same height is not the planned surface either.
    const two = { floor: (x: number): number | null => (x <= 6 || (x >= 9 && x <= 12) ? 10 : 0) };
    expect(judgeLanding(two, P(5.5, 0, 10), P(10, 0, 10), P(10, 0, 10)).onTarget).toBe(false);
  });
});

describe('through the walker: the verdict reads the touchdown on a bounded target', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const inX = (x: number): boolean => x > 70 && x < 90;
  const ledges = (x: number, y: number): number[] => (inX(x) && y > 0 && y < 60 ? (y < 30 || y > 32.5 ? [94, 50] : [50]) : []);

  async function walkShifted(dy: number): Promise<{ lines: string[]; api: AgentApi }> {
    const host = new FakeHost();
    host.floors = ledges;
    host.add({ guid: 0x80000069, name: 'Far Ledge Post', x: 80, y: 40, z: 94 });
    // The launch is moved along the jump: the touchdown comes down dy m further than planned.
    host.onLaunch = () => { host.me.y += dy; };
    const api = new AgentApi(host);
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
    const p = api.walkTo('Far Ledge Post', { within: 1.5, timeoutMs: 120_000 });
    run(api, host, 60_000);
    await p;
    log.mockRestore();
    return { lines, api };
  }

  it('a touchdown 2 m further than planned but on the far ledge is on target (rule: surface)', async () => {
    const { lines, api } = await walkShifted(2);
    const first = api.jumpRecords()[0];
    expect(first.touchError!.horizontal).toBeGreaterThan(1.5);
    expect(first.verdict).toEqual({ rule: 'surface', onTarget: true });
    expect(lines.some((l) => /walk landed at .*on the target surface/.test(l))).toBe(true);
    expect(lines.filter((l) => /landed off the plan/.test(l))).toHaveLength(0);
  });

  it('a touchdown that comes down before the ledge, in the gap, is off target', async () => {
    const { lines, api } = await walkShifted(-6);
    expect(api.jumpRecords()[0].verdict?.onTarget).toBe(false);
    expect(lines.some((l) => /landed off the plan .*not on the target surface/.test(l))).toBe(true);
  });
});

describe('through the walker: a planned jump over a gap, judged by contact', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const inX = (x: number): boolean => x > 70 && x < 90;

  /** The planner sees a far ledge at z 94 (navFloor); the body's world has it 30 m lower, so the real flight is a longer fall than planned. */
  class LyingHost extends FakeHost {
    readonly planFloors = (x: number, y: number): number[] => (inX(x) && y > 0 && y < 60 ? (y < 30 || y > 32.5 ? [94, 50] : [50]) : []);
    override get navFloor(): FakeHost['navFloor'] {
      return (x, y, z) => {
        const fs = this.planFloors(x - ((0xa9b40019 >>> 24) & 0xff) * 192, y - ((0xa9b40019 >>> 16) & 0xff) * 192).filter((f) => f <= z + 0.05);
        return fs.length ? Math.max(...fs) : null;
      };
    }
  }

  it('the verdict is read where the body comes to rest, after it has touched down, and the jump leaves one planned-against-actual record', async () => {
    const host = new LyingHost();
    // The body's world: the far ledge (y > 32.5) is at 64, not the 94 the plan counts on.
    host.floors = (x, y) => (inX(x) && y > 0 && y < 60 ? (y < 30 ? [94, 50] : y > 32.5 ? [64, 50] : [50]) : []);
    host.add({ guid: 0x80000068, name: 'Far Ledge Post', x: 80, y: 40, z: 94 });
    const api = new AgentApi(host);
    const lines: string[] = [];
    const airborneAtVerdict: boolean[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((m: unknown) => {
      const line = String(m);
      lines.push(line);
      if (/landed off the plan|walk landed at/.test(line)) airborneAtVerdict.push(host.airborne !== null);
    });
    const p = api.walkTo('Far Ledge Post', { within: 1.5, timeoutMs: 120_000 });
    run(api, host, 60_000);
    await p;
    log.mockRestore();
    const rec = api.jumpRecords()[0];
    expect(rec, 'a jump was driven').toBeDefined();
    // The old drive judged at hold + max(flight + 0.7 s, settle + 0.3 s) from the press: the body was still falling then.
    const oldExpiry = rec.spaceDownAt! + rec.planned!.holdMs + Math.max(rec.planned!.flight! * 1000 + 700, (rec.planned!.settle ?? 0) * 1000 + 300);
    expect(rec.touchdown!.t).toBeGreaterThan(oldExpiry);
    // Judged by contact: every verdict line came with the body on the ground, at the z it came to rest at (64, not 94).
    expect(airborneAtVerdict.length).toBeGreaterThan(0);
    expect(airborneAtVerdict.every((a) => !a)).toBe(true);
    const off = lines.find((l) => /landed off the plan/.test(l))!;
    expect(off).toMatch(/landed off the plan at \([0-9.]+, [0-9.]+, z 64\.0\), not \([0-9.]+, [0-9.]+, z 94\.0\)/);
    // The record: planned and actual, one line each, and the ring buffer holds it.
    expect(rec.outcome).toBe('landed');
    expect(rec.rest!.z).toBeCloseTo(64, 3);
    expect(rec.launch!.standing).toBe(true);
    const jumpLines = lines.filter((l) => /^\[AC:Agent\] jump #\d+ /.test(l));
    expect(jumpLines.length).toBe(api.jumpRecords().length);
    expect(jumpLines[0]).toContain(' planned ');
    expect(jumpLines[0]).toContain(' | actual ');
    // Every jump the walker made was a standing charge released on the power bar: at most one frame over its plan.
    for (const r of api.jumpRecords()) {
      if (r.outcome !== 'landed') continue;
      expect(r.standingAtPress).toBe(true);
      expect(r.powerUsed! - r.planned!.power).toBeGreaterThanOrEqual(-1e-9);
      expect(r.powerUsed! - r.planned!.power).toBeLessThanOrEqual(1 / 30 + 1e-9);
    }
  });
});

describe('the drive reads state from the host at the frame time given', () => {
  it('releases on the first state whose power reaches the target, whatever the state\'s clock', () => {
    // A scripted controller: the state at each call, so the release is decided by the controller's power alone.
    const keys: Array<[string, boolean]> = [];
    let n = 0;
    const script: JumpControllerState[] = [
      { charging: false, standing: false, power: 0, airborne: false, body: { x: 0, y: 0, z: 0 } },
      { charging: false, standing: false, power: 0, airborne: false, body: { x: 0, y: 0, z: 0 } },
      { charging: true, standing: true, power: 0.1, chargeStartMs: 5, airborne: false, body: { x: 0, y: 0, z: 0 } },
      { charging: true, standing: true, power: 0.39, airborne: false, body: { x: 0, y: 0, z: 0 } },
      { charging: true, standing: true, power: 0.41, airborne: false, body: { x: 0, y: 0, z: 0 } },
    ];
    const io: JumpDriveIO = {
      key: (c, d) => { keys.push([c, d]); },
      state: () => script[Math.min(n++, script.length - 1)],
      cancelCharge: () => {},
      releaseAt: () => null,
      paceShift: () => false,
    };
    const d = new JumpDrive(io, { mode: { dir: 'F', pace: 'run' }, power: 0.4, ceilingMs: 10_000 }, 1);
    for (let t = 0; t < 5; t++) d.frame(t * 1000);
    // Space down once, W down in the same frame the standing charge is seen, Space up at the 0.41 frame (not the 0.39 one).
    const spaceUp = keys.findIndex(([c, down], i) => c === 'Space' && !down && keys.slice(0, i).some(([cc, dd]) => cc === 'Space' && dd));
    const wDown = keys.findIndex(([c, down]) => c === 'KeyW' && down);
    expect(wDown).toBeGreaterThan(-1);
    expect(spaceUp).toBeGreaterThan(wDown);
    expect(d.record.powerAtRelease).toBe(0.41);
  });
});

describe('a charge that ends: only a release or a launch is a jump', () => {
  const at = { x: 0, y: 0, z: 0 };
  /** A scripted controller: two idle frames, a standing charge, then `end` forever. */
  function drive(end: Partial<JumpControllerState>, maxAttempts = 1): JumpDrive {
    let n = 0;
    const script: JumpControllerState[] = [
      { charging: false, standing: false, power: 0, airborne: false, body: at },
      { charging: false, standing: false, power: 0, airborne: false, body: at },
      { charging: true, standing: true, power: 0.1, chargeStartMs: 5, airborne: false, body: at },
      { charging: false, standing: false, power: 0.37, airborne: false, body: at, ...end },
    ];
    const io: JumpDriveIO = { key: () => {}, state: () => script[Math.min(n++, script.length - 1)]!, cancelCharge: () => {}, releaseAt: () => null, paceShift: () => false };
    const d = new JumpDrive(io, { mode: { dir: 'F', pace: 'run' }, power: 0.4, ceilingMs: 10_000, maxAttempts }, 1);
    for (let t = 0; t < 4; t++) d.frame(t * 100);
    return d;
  }
  const launch = (power: number): JumpControllerState['launch'] => ({ seq: 1, t: 300, power, standing: true, local: { x: 0, y: 1, z: 3 } });

  it('a cancel while the body is in the air for another reason is a loss, not a launch', () => {
    for (const why of ['attack-request', 'lose-control-to-server', 'release-refused', 'escape']) {
      const d = drive({ airborne: true, chargeEnd: { why, atMs: 290 } });
      expect(d.record.retries.map((x) => x.why)).toEqual(['charge-lost']);
      expect(d.record.retries[0]!.detail).toContain(why);
      expect(d.record.outcome).toBe('charge-lost');
      expect(d.record.powerAtRelease).toBeNull();
    }
  });

  it('a release is the launch even before the launch record shows, and its power is the launch\'s own (the bar reads 0 by then), never the controller\'s', () => {
    const early = drive({ airborne: true, power: 0.37, chargeEnd: { why: 'released', atMs: 290 } });
    expect(early.record.retries.map((x) => x.why)).toEqual(['released-early']);
    expect(early.record.powerAtRelease).toBeNull(); // not the 0.37 the controller's bar happens to read
    const seen = drive({ airborne: true, power: 0, chargeEnd: { why: 'released', atMs: 290 }, launch: launch(0.33) });
    expect(seen.record.retries.map((x) => x.why)).toEqual(['released-early']);
    expect(seen.record.powerAtRelease).toBe(0.33);
  });

  it('a `released` left over from an earlier charge (before this press) does not make a cancel into a launch', () => {
    const stale = drive({ airborne: true, chargeEnd: { why: 'released', atMs: 2 } }); // this charge began at 5 ms
    expect(stale.record.retries.map((x) => x.why)).toEqual(['charge-lost']);
    const fresh = drive({ airborne: true, chargeEnd: { why: 'released', atMs: 5 } });
    expect(fresh.record.retries.map((x) => x.why)).toEqual(['released-early']);
  });

  it('an advanced launch sequence is a launch whatever the recorded end says', () => {
    const d = drive({ airborne: true, chargeEnd: null, launch: launch(0.31) });
    expect(d.record.retries.map((x) => x.why)).toEqual(['released-early']);
    expect(d.record.powerAtRelease).toBe(0.31);
  });

  it('a charge that ended on the ground with no launch and no release is a loss as before', () => {
    const d = drive({ airborne: false, chargeEnd: { why: 'attack-request', atMs: 290 } });
    expect(d.record.retries.map((x) => x.why)).toEqual(['charge-lost']);
  });
});

describe('a charge that drops: why, and a retry', () => {
  /** Frames until `stop`, running `each` before the drive's own frame. */
  function runUntil(r: Rig, d: JumpDrive, each: (frame: number) => void, max = 4000): number {
    let n = 0;
    while (!d.done && n < max) { each(n); r.frame((now) => d.frame(now)); n++; }
    return n;
  }

  it('a charge cancelled once (an attack request) is retried like no-charge, and the second charge launches; the record names the cause', () => {
    const r = rig({ frameMs: 16 });
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.5, ceilingMs: 30_000 }, 1);
    let cancelledOnce = false;
    runUntil(r, d, () => { if (!cancelledOnce && r.cac.jumpCharging && r.cac.jumpPowerAt(r.now() / 1000) > 0.1) { cancelledOnce = true; r.cac.cancelJumpCharge('attack-request'); } });
    expect(cancelledOnce).toBe(true);
    expect(d.record.outcome).toBe('landed');
    expect(r.launches).toHaveLength(1);
    expect(d.record.attempts).toBe(2);
    expect(d.record.retries).toHaveLength(1);
    expect(d.record.retries[0]).toMatchObject({ why: 'charge-lost' });
    expect(d.record.retries[0]!.detail).toMatch(/attack-request at \d+ ms/);
  });

  it('a charge cancelled every time fails charge-lost after the attempts, with every cause on the record', () => {
    const r = rig({ frameMs: 16 });
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.5, ceilingMs: 30_000, maxAttempts: 3 }, 1);
    runUntil(r, d, () => { if (r.cac.jumpCharging && r.cac.jumpPowerAt(r.now() / 1000) > 0.1) r.cac.cancelJumpCharge('lose-control-to-server'); });
    expect(d.record.outcome).toBe('charge-lost');
    expect(d.record.attempts).toBe(3);
    expect(d.record.retries.map((x) => x.why)).toEqual(['charge-lost', 'charge-lost', 'charge-lost']);
    expect(d.record.retries.every((x) => /lose-control-to-server/.test(x.detail ?? ''))).toBe(true);
    expect(r.launches).toHaveLength(0);
  });

  it('a charge the controller released itself (the key read up) is the launch, not a loss', () => {
    const r = rig({ frameMs: 16 });
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.9, ceilingMs: 30_000 }, 1);
    let up = false;
    runUntil(r, d, () => { if (!up && r.cac.jumpCharging && r.cac.jumpPowerAt(r.now() / 1000) > 0.2) { up = true; r.cc.simulateKeyUp('Space', 'agent'); } });
    expect(up).toBe(true);
    expect(d.record.outcome).toBe('landed');
    expect(r.launches).toHaveLength(1);
    expect(d.record.attempts).toBe(1);
    expect(d.record.retries.map((x) => x.why)).toEqual(['released-early']);
    expect(d.record.retries[0]!.detail).toMatch(/released at/);
    expect(d.record.powerUsed).toBe(r.launches[0]!.power);
    expect(d.record.powerUsed!).toBeLessThan(0.9);
  });

  it('the controller records why a charge ended: cancels by name, a release as released', () => {
    const r = rig({ frameMs: 16 });
    expect(r.cac.lastChargeEnd).toBeNull();
    const d = new JumpDrive(r.io, { mode: { dir: 'F', pace: 'run' }, power: 0.3, ceilingMs: 30_000 }, 1);
    runUntil(r, d, () => undefined);
    expect(r.cac.lastChargeEnd).toMatchObject({ why: 'released' });
    r.cc.simulateKeyDown('Space', 'agent');
    for (let i = 0; i < 6; i++) { r.cac.update(0.016, r.cc, (r.now() + 16 * i) / 1000); }
    if (r.cac.jumpCharging) { r.cac.cancelJumpCharge('escape'); expect(r.cac.lastChargeEnd).toMatchObject({ why: 'escape' }); }
  });
});
