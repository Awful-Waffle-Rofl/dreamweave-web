/**
 * AUTO-PLAY.jump-calc (phase 1) - the calculation agrees with the code the client actually runs.
 *
 * jumpCalc.ts's `modeVelocity` is a pure restatement of CMotionInterp::get_state_velocity @ 00527d50 for the keys
 * a mode holds. The live implementations are CameraController.stateVelocity() (the local player's leave-ground
 * velocity, read by JumpLaunch.jumpLaunchVelocity) and RemoteMotion.stateVelocity (the same function for a peer's
 * interpreted motion). Here every mode, run and walk, at four run rates, is held on the REAL CameraController and
 * the two are compared; then each mode is flown on flat ground through the movement simulator
 * (tests/_harness/movement-sim.ts: the real CameraController, CharacterAnimController, motion table and
 * stepPlayerMovement's airborne step) and must land within one frame's travel of jumpTrajectory's prediction.
 *
 * The last block is the no-change proof for main.ts's `jumpLaunch` callback: it now returns jumpCalc's jumpLaunchFor (jumpStatsFrom +
 * modeVelocity + launchUp), and must return exactly what its former inline body returned (written out below as the
 * expected values' source).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import {
  getJumpVelocity, getPlayerRunRate, jumpSkillWithStamina, RUN_ANIM_SPEED, WALK_ANIM_SPEED,
} from '@ac/shared';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { jumpLaunchVelocity } from '../packages/renderer/src/player/JumpLaunch.js';
import { stateVelocity as remoteStateVelocity } from '../packages/renderer/src/world/RemoteMotion.js';
import { jumpChargeSeconds } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';
import {
  JUMP_MODES, jumpLaunchFor, jumpStatsFrom, jumpTrajectory, modeAngle, modeVelocity, type JumpDir, type JumpMode,
} from '../packages/renderer/src/agent/jumpCalc.js';
import type { MovementCollider, MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { FRAME, simulateKeys } from './_harness/movement-sim.js';
import type { Ev } from '../tools/lib/movement-scenarios.ts';
import type { DatDatabase } from '@ac/dat-parser';

const RUN_RATES = [1, 1.635, 2.65, 4.5];
const MOVING = JUMP_MODES.filter((m) => m.dir !== 'none');

/**
 * The canonical keys a direction holds, as CameraController takes them (MOVEMENT_CANONICAL: W forward, S backward, Z strafe left,
 * C strafe right). The physical keys the retail default keymap binds to them differ for backward (X): SIM_KEYS.
 */
const KEYS: Record<Exclude<JumpDir, 'none'>, string[]> = {
  F: ['KeyW'], B: ['KeyS'], L: ['KeyZ'], R: ['KeyC'],
  FL: ['KeyW', 'KeyZ'], FR: ['KeyW', 'KeyC'], BL: ['KeyS', 'KeyZ'], BR: ['KeyS', 'KeyC'],
};
/** The physical keys of the retail default keymap (KeyMap 0x14000000), which the movement simulator translates as main.ts does. */
const SIM_KEYS: Record<Exclude<JumpDir, 'none'>, string[]> = {
  F: ['KeyW'], B: ['KeyX'], L: ['KeyZ'], R: ['KeyC'],
  FL: ['KeyW', 'KeyZ'], FR: ['KeyW', 'KeyC'], BL: ['KeyX', 'KeyZ'], BR: ['KeyX', 'KeyC'],
};

/** A real CameraController holding `mode`'s keys (run: the default, walk: Shift inverts it). */
function held(mode: JumpMode, runRate: number): CameraController {
  const cam = new CameraController();
  cam.runRate = runRate;
  cam.runIsDefault = true;
  if (mode.pace === 'walk') cam.simulateKeyDown('ShiftLeft');
  if (mode.dir !== 'none') for (const k of KEYS[mode.dir]) cam.simulateKeyDown(k);
  return cam;
}

describe('modeVelocity is CameraController.stateVelocity() for the keys the mode holds', () => {
  it.each(JUMP_MODES.map((m) => [`${m.pace} ${m.dir}`, m] as const))('%s at run rates 1, 1.635, 2.65 and 4.5', (_label, mode) => {
    for (const rr of RUN_RATES) {
      const live = held(mode, rr).stateVelocity();
      const calc = modeVelocity(mode, rr);
      expect(calc.side, `${mode.pace} ${mode.dir} @${rr} side`).toBeCloseTo(live.side, 12);
      expect(calc.forward, `${mode.pace} ${mode.dir} @${rr} forward`).toBeCloseTo(live.forward, 12);
    }
  });

  it('the controller really holds the mode: the keys make the movement the mode names', () => {
    const rr = 2.65;
    const c = held({ dir: 'FR', pace: 'run' }, rr);
    expect(c.isMovingForward && c.isStrafingRight && !c.isMovingBackward && !c.isStrafingLeft && c.isRunning).toBe(true);
    const w = held({ dir: 'BL', pace: 'walk' }, rr);
    expect(w.isMovingBackward && w.isStrafingLeft && !w.isRunning).toBe(true);
    // A run's forward key is not capped by the walk speed, a walk's is.
    expect(held({ dir: 'F', pace: 'run' }, rr).stateVelocity().forward).toBeCloseTo(RUN_ANIM_SPEED * rr, 12);
    expect(held({ dir: 'F', pace: 'walk' }, rr).stateVelocity().forward).toBeCloseTo(WALK_ANIM_SPEED, 12);
  });

  it('is the vector the JumpPack carries: jumpLaunchVelocity\'s local x / y', () => {
    for (const mode of JUMP_MODES) for (const rr of RUN_RATES) {
      const launch = jumpLaunchVelocity(held(mode, rr), 4.2);
      const calc = modeVelocity(mode, rr);
      expect(launch.local.x).toBeCloseTo(calc.side, 12);
      expect(launch.local.y).toBeCloseTo(calc.forward, 12);
      expect(launch.local.z).toBe(4.2);
    }
  });
});

describe('modeVelocity is RemoteMotion.stateVelocity of the interpreted motion the same keys give', () => {
  it.each(JUMP_MODES.map((m) => [`${m.pace} ${m.dir}`, m] as const))('%s at run rates 1, 1.635, 2.65 and 4.5', (_label, mode) => {
    for (const rr of RUN_RATES) {
      const cam = held(mode, rr);
      const remote = remoteStateVelocity(cam.interpretedMotion(), rr);
      const calc = modeVelocity(mode, rr);
      expect(calc.side, `${mode.pace} ${mode.dir} @${rr} side`).toBeCloseTo(remote.x, 12);
      expect(calc.forward, `${mode.pace} ${mode.dir} @${rr} forward`).toBeCloseTo(remote.y, 12);
    }
  });
});

describe('modeAngle is the direction of the live launch vector', () => {
  it('every mode: the angle from ahead, + to the right', () => {
    for (const mode of MOVING) for (const rr of RUN_RATES) {
      const live = held(mode, rr).stateVelocity();
      expect(modeAngle(mode, rr)).toBeCloseTo(Math.atan2(live.side, live.forward), 12);
    }
  });
});

describe('the character state: the stance\'s charge time and the stamina rule are the client\'s', () => {
  it('chargeSeconds is jumpChargeSeconds for every stance the animation controller knows', () => {
    const stances = [...new Set([...Object.values(MotionStance), 0x80000046, 0x8000003e, 0x8000003c, 0x80000049, 0x8000004a])];
    expect(stances.length).toBeGreaterThan(8);
    for (const stanceId of stances) {
      const s = jumpStatsFrom({ jumpSkillCurrent: 100, staminaCurrent: 10, burden: 0, runRate: 1, stanceId });
      expect(s.chargeSeconds, `stance 0x${stanceId.toString(16)}`).toBe(jumpChargeSeconds(stanceId));
    }
    expect(jumpChargeSeconds(MotionStance.DualWieldCombat)).toBe(0.8);
  });

  it('jumpSkill is jumpSkillWithStamina', () => {
    for (const stamina of [0, 1, 250]) for (const skill of [0, 22, 300, 15000]) {
      expect(jumpStatsFrom({ jumpSkillCurrent: skill, staminaCurrent: stamina, burden: 0, runRate: 1, stanceId: 0 }).jumpSkill).toBe(jumpSkillWithStamina(skill, stamina));
    }
  });
});

describe('main.ts jumpLaunch: the same numbers as before it delegated to jumpCalc', () => {
  /** The callback's former inline body, as the expected values' source (main.ts, before AUTO-PLAY.jump-calc phase 1). */
  function former(skillCurrent: number, stamina: number, burden: number, runRate: number, stanceId: number, power: number, walk: boolean) {
    const jumpSkill = jumpSkillWithStamina(skillCurrent, stamina);
    const running = !walk;
    return {
      forward: running ? RUN_ANIM_SPEED * runRate : WALK_ANIM_SPEED,
      up: getJumpVelocity(burden, jumpSkill, power),
      chargeSeconds: jumpChargeSeconds(stanceId),
    };
  }
  /** The callback's body now: main.ts returns jumpLaunchFor(state, power, walk), the function called here. */
  function now(skillCurrent: number, stamina: number, burden: number, runRate: number, stanceId: number, power: number, walk: boolean) {
    // The former body had no `side` (a forward jump has none): the pace form of jumpLaunchFor adds it as 0, and the rest is compared as it was.
    const { side, ...rest } = jumpLaunchFor({ jumpSkillCurrent: skillCurrent, staminaCurrent: stamina, burden, runRate, stanceId }, power, walk);
    expect(side).toBe(0);
    return rest;
  }

  it('over skills, stamina, loads (including 2+ and the exhausted), run rates, stances, powers and both paces: identical, bit for bit', () => {
    let n = 0;
    for (const skill of [0, 22, 110, 200, 300, 800, 15000]) for (const stamina of [0, 40]) for (const burden of [0, 0.5, 1, 1.5, 1.99, 2, 3]) {
      for (const rr of [1, 1.635, 2.65, 3.71, 4.5]) for (const stance of [MotionStance.NonCombat, MotionStance.DualWieldCombat, MotionStance.Magic]) {
        for (const power of [0, 0.0001, 0.001, 0.1, 0.5, 0.908, 1, 1.5]) for (const walk of [false, true]) {
          n++;
          expect(now(skill, stamina, burden, rr, stance, power, walk)).toEqual(former(skill, stamina, burden, rr, stance, power, walk));
        }
      }
    }
    expect(n).toBeGreaterThan(10000);
  });

  it('the walking forward speed (3.12) is never capped: the run rate is never under 1, so 4 x run rate never drops below it', () => {
    // modeVelocity caps a state velocity at 4 x run rate, as get_state_velocity does; the former body did not cap the walk. The two
    // agree whenever 4 x run rate >= 3.12, i.e. run rate >= 0.78, and the run rate formula is (loadMod x skill term + 4) / 4 >= 1.
    for (const burden of [0, 0.5, 1, 1.5, 1.99, 2, 5]) for (const run of [0, 1, 50, 300, 800, 15000]) for (const exhausted of [false, true]) {
      const rr = getPlayerRunRate(burden, run, exhausted);
      expect(rr).toBeGreaterThanOrEqual(1);
      expect(jumpLaunchFor({ jumpSkillCurrent: 100, staminaCurrent: 10, burden, runRate: rr, stanceId: 0 }, 0.5, true).forward).toBe(WALK_ANIM_SPEED);
    }
  });

  it('the run rate the host reads when out of stamina (getPlayerRunRate) flows through unchanged', () => {
    const rr = getPlayerRunRate(0, 300, true);
    expect(rr).toBe(1);
    expect(now(300, 0, 0, rr, MotionStance.NonCombat, 1, false)).toEqual(former(300, 0, 0, rr, MotionStance.NonCombat, 1, false));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Flat-ground flights through the movement simulator
// ---------------------------------------------------------------------------------------------------------------

const haveDat = existsSync(DAT_PATHS.portal);

/** Level open ground at the lane's height (A9B4.Z = 94), nothing to hit: the flight is the jump alone. */
function flatGround(): MovementServices {
  const collider: MovementCollider = {
    getAdjustedMovement: (_pos, dx, dz) => [dx, dz],
    playerRadius: 0.48,
    collisionNormal: null,
    lastStepUp: 0,
  };
  return {
    dungeonCollision: null,
    outdoorCollision: collider,
    terrain: { getHeightAt: () => 94, getTriangleNormalAt: () => ({ x: 0, y: 1, z: 0 }), isWalkable: () => true },
    water: { blockWaterTypeAt: () => 0 },
    creatureObstacles: null,
    defaultPlayerRadius: 0.48,
    edgeSlide: false,
    stepDownHeight: 0.4,
    groundAt: () => 94,
    landReachable: () => true,
  } as unknown as MovementServices;
}

describe.skipIf(!haveDat)('a flat-ground flight of every mode through the movement simulator lands where jumpTrajectory says', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  const stats = jumpStatsFrom({ jumpSkillCurrent: 300, staminaCurrent: 100, burden: 0, runRate: getPlayerRunRate(0, 300, false), stanceId: MotionStance.NonCombat });

  /** The keys of `mode` held from 0 (walk: Shift around them), the jump key held `holdMs` from 1000 ms, then everything released. */
  function events(mode: JumpMode, holdMs: number, endHold: number): Ev[] {
    const keys = SIM_KEYS[mode.dir as Exclude<JumpDir, 'none'>];
    const t0 = mode.pace === 'walk' ? 60 : 0;
    const ev: Ev[] = [];
    if (mode.pace === 'walk') ev.push([0, 'down', 'ShiftLeft']);
    keys.forEach((k, i) => ev.push([t0 + i * 40, 'down', k]));
    ev.push([1000, 'down', 'Space'], [1000 + holdMs, 'up', 'Space']);
    [...keys].reverse().forEach((k, i) => ev.push([endHold + i * 40, 'up', k]));
    if (mode.pace === 'walk') ev.push([endHold + 100, 'up', 'ShiftLeft']);
    return ev.sort((a, b) => a[0] - b[0]);
  }

  const cases = MOVING.flatMap((mode) => [0.3, 1.0].map((extent) => [`${mode.pace} ${mode.dir} @ extent ${extent}`, mode, extent] as const));
  it.each(cases)('%s', (_label, mode, extent) => {
    const holdMs = extent * stats.chargeSeconds * 1000;
    const pred = jumpTrajectory(stats, mode, extent, 0, () => 0);
    const ev = events(mode, holdMs, 1000 + holdMs + pred.landing!.t * 1000 + 1500);
    const endMs = (ev[ev.length - 1][0]) + 600;
    const sim = simulateKeys({
      portal, events: ev, keyTimes: ev.map((e) => e[0]), endMs, style: MotionStance.NonCombat, runRate: stats.runRate,
      world: () => flatGround(), jumpVz: pred.v.up,
    });
    expect(sim.jumps, 'the jump launched').toHaveLength(1);
    expect(sim.landings, 'the jump landed').toHaveLength(1);

    // What the controller launched is the mode's velocity.
    const launch = sim.jumps[0].local;
    expect(launch.x).toBeCloseTo(pred.v.side, 9);
    expect(launch.y).toBeCloseTo(pred.v.forward, 9);
    // (The launch's z is the sim's own input, jumpVz: pred.v.up, so it is not asserted; the flight below checks it through the landing.)

    // The body's flight: the frame the jump left in to the frame it landed in.
    const iLaunch = sim.frames.findIndex((f) => f.t > sim.jumps[0].t + 1e-9);
    const iLand = sim.frames.findIndex((f) => f.t === sim.landings[0]);
    expect(iLaunch).toBeGreaterThanOrEqual(0);
    expect(iLand).toBeGreaterThan(iLaunch);
    const a = sim.frames[iLaunch], b = sim.frames[iLand];
    const dRight = b.right - a.right, dFwd = b.fwd - a.fwd;
    const flown = Math.hypot(dRight, dFwd);
    const oneFrame = pred.speed * FRAME;
    expect(Math.abs(flown - pred.landing!.distance), `flew ${flown.toFixed(3)} m, predicted ${pred.landing!.distance.toFixed(3)} m`).toBeLessThanOrEqual(oneFrame + 1e-6);
    // Flight time: the landing is the first frame at or past the true touch-down.
    const seconds = (sim.landings[0] - sim.jumps[0].t) / 1000;
    expect(Math.abs(seconds - pred.landing!.t), `flight ${seconds.toFixed(4)} s, predicted ${pred.landing!.t.toFixed(4)} s`).toBeLessThanOrEqual(FRAME + 1e-6);
    // The direction flown is the mode's.
    const angle = Math.atan2(dRight, dFwd);
    expect(Math.cos(angle - modeAngle(mode, stats.runRate))).toBeGreaterThan(1 - 1e-6);
  });
});
