/**
 * FAITHFUL.596 + FAITHFUL.597 — movement-physics constants vs ACE
 * (faithfulness sweep 2026-06-03 findings #9, #10; hardcoded-vs-dat shape).
 *
 * 596: the airborne integration used GRAVITY = -19.6 ("ACE gravity constant"
 *      — false; that's 2g from the LAUNCH formula sqrt(height·19.6) in
 *      WeenieObject.cs:95). ACE PhysicsGlobals.cs:13 integrates g = -9.8
 *      (PhysicsObj.cs:2080, :1858). Launch with sqrt(2·g·h) but integrate
 *      with 2g and the peak is v0²/(2·2g) = h/2 — every jump reached half
 *      its intended height.
 *
 * 597: the running-strafe branch multiplied by a hardcoded 2.0 in BOTH
 *      MotionManager.applyStanceToMotion and CameraController. ACE
 *      MotionInterp.cs:550-560 multiplies SideStepRight by speedMod — the
 *      character's run rate, the same scalar the forward branch uses —
 *      then clamps to MaxSidestepAnimRate (3.0).
 */

import { describe, it, expect } from 'vitest';
import { getJumpVelocity, getJumpHeight } from '@ac/shared';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand, MotionSpeed } from '../packages/renderer/src/animation/MotionCommands.js';
import { AIR_STEP_S, AirFlight } from '../packages/renderer/src/player/AirborneFrame.js';
import { airPose, flySteps, openAir } from './_harness/openAir.js';

describe('FAITHFUL.596: jump gravity matches ACE PhysicsGlobals.Gravity', () => {
  it('the shipped airborne flight falls with g = -9.8 (PhysicsGlobals.cs:13), not 2g', () => {
    // One second of free fall with no vertical speed: -½·g·1² = -4.9m under ACE gravity, -9.8m under the pre-fix 2g
    // constant. (With a run's 1 m/s: a body at complete rest does not move in its first step.)
    const r = new AirFlight().step(airPose(0, 1), 1.0, openAir(-100));
    expect(r.feetY).toBeCloseTo(-4.9, 10);
    expect(r.vy).toBeCloseTo(-9.8, 10);
  });

  it('launch velocity stays sqrt(height * 19.6) = sqrt(2·g·h) (WeenieObject.cs:95)', () => {
    const height = getJumpHeight(0, 200, 1.0);
    expect(getJumpVelocity(0, 200, 1.0)).toBeCloseTo(Math.sqrt(height * 19.6), 10);
  });

  it('uses the ACE-exact kinematic step (PhysicsObj.cs:1854-1858), not Euler', () => {
    // y += v·dt + ½g·dt² THEN v += g·dt. Semi-implicit Euler (v first) would put each step at v·dt + g·dt², a further
    // ½g·dt² lower every time.
    const v0 = 7.0, dt = AIR_STEP_S, g = -9.8, n = 8, t = n * dt;
    const r = flySteps(new AirFlight(), openAir(-100), airPose(0, 0, v0), new Array<number>(n).fill(dt));
    expect(r.pose.feetY).toBeCloseTo(v0 * t + g * 0.5 * t * t, 12);
    expect(r.pose.feetY).not.toBeCloseTo(v0 * t + g * dt * dt * n * (n + 1) / 2, 6); // Euler
  });

  /** The highest a standing jump of `height` gets, drawn every `dt` seconds. */
  const peakOf = (height: number, dt: number): number => {
    const env = openAir(0);
    const flight = new AirFlight();
    const from = airPose(0, 0, Math.sqrt(height * 19.6));
    flight.takeOff(from, { x: 0, y: 1, z: 0 }, env);
    return flySteps(flight, env, from, new Array<number>(Math.ceil(5 / dt)).fill(dt)).peak;
  };

  // How far under the apex the highest frame can be. The air step is h = 1/30 s whatever the frame rate. The steps' ends
  // lie on the arc, and the nearest one to the apex is at most h/2 from it in time: g·h²/8 under it (1.4 mm). Between two
  // ends the body moves on a straight line, which by that highest end climbs or falls at most g·h (0.33 m/s), and a
  // frame of dt seconds samples within dt/2 of it: g·h·dt/2 more (2.7 mm at 60 fps, 1.1 mm at 144).
  // At 12 fps a frame is longer than a step, and that frame can be further along than the two lines by the highest end.
  // The bound still holds: the frame nearest the apex is at most g·dt²/8 under it on the arc and the line at most g·h²/8
  // under the arc, which together are less than the bound while dt <= 4h.
  const h = 1 / 30;
  const missAtMost = (dt: number): number => (9.8 * h * h) / 8 + (9.8 * h * dt) / 2;
  /** 0.35 m to 5 m, every centimetre. */
  const heights = Array.from({ length: 466 }, (_, i) => (35 + i) / 100);

  it('launch + integration are consistent: peak == jump height even at 12fps', () => {
    // Drives the SHIPPED AirFlight (what main.ts's airborne branch calls): exact for constant g at every step, where
    // the old Euler step lost ~33% of peak at 12fps. The pre-fix errors were 1.25m (2g constant) and ~0.1-0.3m (Euler
    // undershoot at low fps).
    const off: string[] = [];
    for (const dt of [1 / 12, 1 / 60, 1 / 144]) { // heavily loaded, healthy and fast frame rates
      for (const height of heights) {
        const peak = peakOf(height, dt);
        if (!(peak >= height - missAtMost(dt) - 1e-9 && peak <= height + 1e-9)) off.push(`${height} m at ${1 / dt} fps: ${peak}`);
      }
    }
    expect(off).toEqual([]);
  });
});

describe('FAITHFUL.597: running strafe scales by run rate (MotionInterp.cs:550-560)', () => {
  /** Real MotionManager.adjustMotion output for a running sidestep. */
  const strafeAnimSpeed = (runRate: number): number =>
    MotionManager.adjustMotion(MotionCommand.SideStepRight, 1.0, true, runRate).speed;

  /** Metres actually travelled sideways in 1s by the real CameraController. */
  function strafeSpeed(runRate: number): number {
    const cc = new CameraController();
    cc.runRate = runRate;
    cc.runIsDefault = true; // running without synthesizing a Shift state
    cc.simulateKeyDown('KeyC'); // strafe right
    const start = cc.camera.position.clone();
    for (let i = 0; i < 100; i++) cc.update(0.01);
    return Math.hypot(cc.camera.position.x - start.x, cc.camera.position.z - start.z);
  }

  it('MotionManager strafe anim rate tracks runRate, not a hardcoded 2.0', () => {
    // Pre-fix every running sidestep produced the same 2.0-scaled speed
    // regardless of the character's Run skill.
    expect(strafeAnimSpeed(2.0) / strafeAnimSpeed(1.0)).toBeCloseTo(2.0, 10);
    expect(strafeAnimSpeed(1.0)).not.toBeCloseTo(strafeAnimSpeed(2.0), 6);
  });

  it('MotionManager clamps the running sidestep at MaxSidestepAnimRate (3.0)', () => {
    expect(strafeAnimSpeed(4.5)).toBeCloseTo(MotionSpeed.MaxSidestepAnimRate, 10);
    expect(strafeAnimSpeed(9.0)).toBeCloseTo(MotionSpeed.MaxSidestepAnimRate, 10);
  });

  it('CameraController strafe velocity tracks runRate and clamps identically', () => {
    // 0-Run character strafes at ~1x its base rate (retail), not 2x.
    expect(strafeSpeed(2.0) / strafeSpeed(1.0)).toBeCloseTo(2.0, 6);
    // High Run: clamped, so raising runRate further changes nothing.
    expect(strafeSpeed(9.0)).toBeCloseTo(strafeSpeed(4.5), 6);
    expect(strafeSpeed(4.5)).toBeGreaterThan(strafeSpeed(1.0));
  });
});
