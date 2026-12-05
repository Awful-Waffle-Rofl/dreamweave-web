/**
 * MOVE.moveto-walk-retail - a server MoveTo (walking to a door, NPC or item you
 * used) moves the local player's body by its sequence, at the walk cycle's own
 * root speed for the stance, not by a 3.12 m/s constant.
 *
 * Retail: MoveToManager only issues motion commands (MoveToManager::_DoMotion
 * @ 00529010, BeginTurnToHeading @ 00529b90, HandleTurnToHeading @ 0052a0c0); the
 * body moves by the sequence like any other motion (CPhysicsObj::
 * UpdatePositionInternal @ 00512c30 over CSequence::apply_physics @ 00524ab0).
 * The human motion table's WalkForward cycle (0x09000001) carries 2.60 m/s in
 * peace, 1.215 magic, 1.364 melee (sword), 1.154 bow; the old client moved a
 * MoveTo at WALK_ANIM_SPEED x speed (3.12) in every stance and discarded the
 * sequence's offset.
 *
 * The rig runs main.ts's frame order on the real controllers: CameraController
 * (its sequenceStep is createLocalSequenceStep, as main wires it; the sequence moves
 * the body), MoveToManager.useTime, serverMoveBodyStep (the shipped MoveTo
 * body step), then CharacterAnimController with the drive's approachAnimInput.
 * Position is the camera's: main applies the camera's per-substep delta through
 * stepPlayerMovement's collision, which the keyboard walk already tests.
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { CombatMode } from '@ac/shared';
import { KeybindRegistry } from '../packages/renderer/src/input/KeybindRegistry.js';
import { DEFAULT_KEYBINDS, MOVEMENT_CANONICAL, activeInputMaps } from '../packages/renderer/src/input/KeybindDefaults.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionCommand, MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { StepSmoother, updateLocalStepLag, localStepSequenceDriven } from '../packages/renderer/src/animation/StepSmoother.js';
import { createLocalSequenceStep, createLocalTurnOmega } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { serverMoveBodyStep, type MoveToDrive } from '../packages/renderer/src/player/ServerMoveBody.js';
import {
  MoveToManager, MoveFlag, defaultMovementParams, approachAnimInput, type MoveToHost,
} from '../packages/renderer/src/controllers/MoveToManager.js';
import {
  adjustMotion, applyInterpretedMotion, removeInterpretedMotion, readyMotion, HoldKey,
} from '../packages/renderer/src/world/RemoteMotion.js';
import { headingForYaw, yawForHeading } from '../packages/renderer/src/world/Heading.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';

const haveDat = existsSync(DAT_PATHS.portal);
const RUN_RATE = 1.635;
const FRAME = 1 / 60;

/** Walk cycle root speed at speed 1, human table 0x09000001, by stance (audit: client_portal.dat pos-frames). */
const WALK_SPEED: Array<[string, number, number]> = [
  ['peace', MotionStance.NonCombat, 2.6],
  ['magic', MotionStance.Magic, 1.215],
  ['melee (sword)', MotionStance.SwordCombat, 1.364],
  ['bow', MotionStance.BowCombat, 1.154],
];

function makeRig(stance: number) {
  const mm = new MotionManager(openDat(DAT_PATHS.portal));
  mm.loadMotionTable(0x09000001);
  mm.setDefaultStance(1);
  const anim = new CharacterAnimController(mm);
  anim.runRate = RUN_RATE;
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.runRate = RUN_RATE;
  const keys = new KeybindRegistry(DEFAULT_KEYBINDS);
  keys.setActiveInputMaps(activeInputMaps(CombatMode.NonCombat));
  cam.keyTranslator = (code: string) => { const id = keys.resolve(code); return id != null ? MOVEMENT_CANONICAL[id] ?? null : null; };
  // main.ts: the sequence moves the body; the drive is the MoveTo's (approachAnimInput) while one is active.
  cam.sequenceStep = createLocalSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) });
  let drive: MoveToDrive | null = null;
  const animInput = () => (drive ? approachAnimInput(cam, drive) : cam);
  cam.turnOmega = createLocalTurnOmega(mm, anim, animInput, () => drive !== null);
  const st = readyMotion();
  const clock = { now: 100 };
  // The MoveToManager's host is our character, as main.ts builds it.
  const host: MoveToHost = {
    position: () => ({ x: cam.camera.position.x, y: cam.camera.position.z, z: 0 }),
    heading: () => headingForYaw(cam.playerYaw),
    setHeading: (h) => { cam.playerYaw = yawForHeading(h); },
    radius: () => 0.5,
    height: () => 1.8,
    doMotion: (cmd, speed, hk) => {
      const a = adjustMotion(cmd, speed, hk, HoldKey.None, RUN_RATE);
      applyInterpretedMotion(st, a.motion, a.speed);
      return 0;
    },
    stopMotion: (cmd, speed, hk) => { removeInterpretedMotion(st, adjustMotion(cmd, speed, hk, HoldKey.None, RUN_RATE).motion); return 0; },
    stopCompletely: () => { Object.assign(st, readyMotion()); },
    motionsPending: () => anim.motionsPending,
    hasContact: () => true,
    target: () => null,
    now: () => clock.now,
  };
  const mgr = new MoveToManager(host);
  let sequenced = true;
  const frame = (dt = FRAME) => {
    clock.now += dt;
    cam.update(dt);
    if (mgr.isMovingTo()) mgr.useTime();
    drive = null;
    if (mgr.isMovingTo()) {
      const body = serverMoveBodyStep({
        st, sequenced, yaw: cam.playerYaw, physDt: dt,
        state: { x: cam.camera.position.x, z: cam.camera.position.z, floorY: 10, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 },
        steps: [dt], services: fallbackServices(),
      });
      cam.playerYaw = body.yaw;
      if (body.moved) { cam.camera.position.x = body.moved.x; cam.camera.position.z = body.moved.z; }
      drive = body.drive;
    }
    anim.update(dt, animInput(), clock.now);
  };
  const run = (seconds: number) => { for (let i = 0; i < Math.round(seconds / FRAME); i++) frame(); };
  anim.setStance(stance);
  run(3); // the style transition's link settles
  return { mm, anim, cam, st, mgr, frame, frameAt: frame, run, clock, setSequenced: (v: boolean) => { sequenced = v; } };
}

function fallbackServices(): MovementServices {
  const terrain = new TerrainCollision();
  terrain.setLandblock(10, 10, { heights: new Array(81).fill(10), blockX: 10, blockY: 10 });
  return {
    dungeonCollision: null, outdoorCollision: new DungeonCollision(), terrain, water: new WaterMap(),
    creatureObstacles: null, defaultPlayerRadius: DungeonCollision.PLAYER_RADIUS, edgeSlide: true, stepDownHeight: 1.5,
  };
}

/** A MoveToPosition `dist` metres ahead along the current heading, walk (inside walkRunThreshold, no CanCharge). */
function moveAhead(rig: ReturnType<typeof makeRig>, dist: number, over: Partial<ReturnType<typeof defaultMovementParams>> = {}) {
  const p = rig.cam.camera.position;
  const yaw = rig.cam.playerYaw;
  const target = { x: p.x - Math.sin(yaw) * dist, y: p.z - Math.cos(yaw) * dist, z: 0 };
  rig.mgr.moveToPosition(target, { ...defaultMovementParams(), ...over });
  return target;
}

/** MoveToManager's cylinder distance to a point target: centre distance less our 0.5 m radius. */
/** A far target that still walks (walkRunThreshold past it), so a longer window covers whole cycles. */
const FAR_WALK = { walkRunThreshold: 200 };
const dist2 = (a: THREE.Vector3, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.z - b.y) - 0.5;

describe.skipIf(!haveDat)('a server MoveTo walk moves the body by the walk cycle for the stance (MoveToManager only issues commands)', () => {
  for (const [name, stance, expected] of WALK_SPEED) {
    // Within 5% of the cycle's root velocity (the magic cycle measures 1.175 here against 1.215 averaged over the
    // cycle's own pos-frames); the 3.12 constant is 20% to 2.7x off.
    it(`${name}: ${expected} m/s, not the 3.12 constant`, () => {
      const rig = makeRig(stance);
      moveAhead(rig, 60, FAR_WALK);
      rig.run(1.5); // past the start link
      expect(rig.st.forward).toBe(MotionCommand.WalkForward); // it walks: inside walkRunThreshold, no CanCharge
      const a = rig.cam.camera.position.clone();
      rig.run(6);
      const speed = rig.cam.camera.position.distanceTo(a) / 6;
      expect(speed).toBeGreaterThan(expected * 0.95);
      expect(speed).toBeLessThan(expected * 1.05);
    });
  }

  it('the MoveTo walk equals the keyboard walk in the same stance (one sequence moves both)', () => {
    for (const [, stance] of WALK_SPEED) {
      const rig = makeRig(stance);
      moveAhead(rig, 60, FAR_WALK);
      rig.run(1.5);
      const a = rig.cam.camera.position.clone();
      rig.run(2);
      const viaMoveTo = rig.cam.camera.position.distanceTo(a) / 2;
      expect(viaMoveTo).toBeGreaterThan(0);
      // The keyboard control: the same stance, W with the Shift walk modifier off.
      const key = makeRig(stance);
      key.cam.runIsDefault = false;
      key.cam.handleKeyDown('KeyW', false, false);
      for (let i = 0; i < Math.round(1.5 / FRAME); i++) { key.clock.now += FRAME; key.cam.update(FRAME); key.anim.update(FRAME, key.cam, key.clock.now); }
      const b = key.cam.camera.position.clone();
      for (let i = 0; i < Math.round(2 / FRAME); i++) { key.clock.now += FRAME; key.cam.update(FRAME); key.anim.update(FRAME, key.cam, key.clock.now); }
      const viaKeys = key.cam.camera.position.distanceTo(b) / 2;
      expect(viaMoveTo).toBeCloseTo(viaKeys, 2);
    }
  });

  it('a run approach (CanCharge) is unchanged: 4.0 m/s x run rate on the run cycle', () => {
    const rig = makeRig(MotionStance.NonCombat);
    moveAhead(rig, 80, { flags: defaultMovementParams().flags | MoveFlag.CanCharge });
    rig.run(1.5);
    expect(rig.st.forward).toBe(MotionCommand.RunForward);
    const a = rig.cam.camera.position.clone();
    rig.run(2);
    const speed = rig.cam.camera.position.distanceTo(a) / 2;
    expect(speed).toBeGreaterThan(4 * RUN_RATE * 0.97);
    expect(speed).toBeLessThan(4 * RUN_RATE * 1.03);
  });

  // ACE sends Speed 1.0 for a use (MoveToParameters.SetDefaults) and 1.5 for a melee charge (Player_Move.cs MoveTo /
  // GetChargeParameters, CanCharge): retail's _DoMotion hands the speed to the interpreted state, so the charge runs
  // at 1.5 x the run rate, as the old constant path moved it.
  it('a melee charge (MoveTo speed 1.5, CanCharge) runs at 1.5 x the run speed', () => {
    const rig = makeRig(MotionStance.NonCombat);
    moveAhead(rig, 80, { flags: defaultMovementParams().flags | MoveFlag.CanCharge, speed: 1.5 });
    rig.run(1.5);
    expect(rig.st.forward).toBe(MotionCommand.RunForward);
    expect(rig.st.forwardSpeed).toBeCloseTo(1.5 * RUN_RATE, 5);
    const a = rig.cam.camera.position.clone();
    rig.run(2);
    const speed = rig.cam.camera.position.distanceTo(a) / 2;
    expect(speed).toBeGreaterThan(4 * RUN_RATE * 1.5 * 0.97);
    expect(speed).toBeLessThan(4 * RUN_RATE * 1.5 * 1.03);
  });

  it('a charge turns its body and its turn animation at the same speed (its turn leg carries the MoveTo speed 1.5)', () => {
    const rig = makeRig(MotionStance.NonCombat);
    const p = rig.cam.camera.position;
    const yaw = rig.cam.playerYaw;
    // A target 70 degrees off the heading, far: the manager turns in place first, at the charge's speed.
    const a = yaw + (70 * Math.PI) / 180;
    rig.mgr.moveToPosition({ x: p.x - Math.sin(a) * 80, y: p.z - Math.cos(a) * 80, z: 0 }, { ...defaultMovementParams(), flags: defaultMovementParams().flags | MoveFlag.CanCharge, speed: 1.5 });
    let seen = 0;
    for (let i = 0; i < Math.round(4 / FRAME); i++) {
      rig.frame();
      if (rig.st.turn) {
        seen++;
        const omega = rig.mm.motionTableState!.omega.z;
        // The body turns by 1.5 rad/s x turnSpeed; the table's TurnRight carries -1.5 x the same speed.
        expect(Math.abs(omega)).toBeCloseTo(1.5 * Math.abs(rig.st.turnSpeed), 5);
        expect(Math.sign(omega)).toBe(-Math.sign(rig.st.turnSpeed));
        expect(Math.abs(rig.st.turnSpeed)).toBeCloseTo(1.5, 5); // the charge's speed, not the keys' 1.0
      }
    }
    expect(seen).toBeGreaterThan(10);
    expect(Math.abs(rig.mm.motionTableState!.omega.z)).toBeLessThan(1e-9); // the turn ended, the table's turn with it
  });

  for (const [name, stance] of WALK_SPEED.slice(1)) {
    it(`${name}: a slow walk still arrives inside the use radius, with no fail-to-progress`, () => {
      const rig = makeRig(stance);
      const target = moveAhead(rig, 6, { distanceToObject: 0.6 });
      let failed = 0;
      for (let i = 0; i < Math.round(15 / FRAME) && rig.mgr.isMovingTo(); i++) { rig.frame(); failed = Math.max(failed, rig.mgr.failProgressCount); }
      expect(rig.mgr.isMovingTo()).toBe(false);
      expect(failed).toBe(0);
      rig.run(2); // the stop link's coast
      // Stops within the use radius, the coast included (the arrival check fires at 0.6 m; a short coast carries on).
      expect(dist2(rig.cam.camera.position, target)).toBeLessThan(0.6);
      expect(dist2(rig.cam.camera.position, target)).toBeGreaterThan(0);
    });
  }

  it('peace: the walk arrives inside the use radius and the stop link coasts a little past the arrival tick', () => {
    const rig = makeRig(MotionStance.NonCombat);
    const target = moveAhead(rig, 6);
    for (let i = 0; i < Math.round(15 / FRAME) && rig.mgr.isMovingTo(); i++) rig.frame();
    expect(rig.mgr.isMovingTo()).toBe(false);
    const atArrival = dist2(rig.cam.camera.position, target);
    expect(atArrival).toBeLessThanOrEqual(0.6);
    rig.run(2);
    expect(dist2(rig.cam.camera.position, target)).toBeLessThan(atArrival); // the coast: retail keeps the stop link
    expect(dist2(rig.cam.camera.position, target)).toBeGreaterThan(0.1);
  });

  it('a turn leg still turns at PLAYER_TURN_OMEGA x speed and never moves the body', () => {
    const rig = makeRig(MotionStance.NonCombat);
    const a = rig.cam.camera.position.clone();
    const yaw0 = rig.cam.playerYaw;
    const p = rig.cam.camera.position;
    // A target well off to the side: the manager turns in place first.
    rig.mgr.moveToPosition({ x: p.x + 30, y: p.z, z: 0 }, defaultMovementParams());
    rig.run(0.5);
    expect(Math.abs(rig.cam.playerYaw - yaw0)).toBeGreaterThan(0.3);
    expect(Math.abs(rig.cam.playerYaw - yaw0)).toBeLessThan(1.5 * 0.5 * 1.5 + 0.1);
    expect(rig.cam.camera.position.distanceTo(a)).toBeLessThan(0.05);
  });
});

describe('the constant-speed walk is only the fallback with no motion table', () => {
  const call = (sequenced: boolean) => serverMoveBodyStep({
    st: { ...readyMotion(), forward: MotionCommand.WalkForward, forwardSpeed: 1 },
    sequenced, yaw: 0, physDt: 1 / 60,
    state: { x: 10 * 192 + 40, z: 10 * 192 + 40, floorY: 10, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 },
    steps: [1 / 60], services: fallbackServices(),
  });
  it('without a table the body walks 3.12 m/s along the heading', () => {
    const r = call(false);
    expect(r.moved).not.toBeNull();
    expect(Math.hypot(r.moved!.x - (10 * 192 + 40), r.moved!.z - (10 * 192 + 40)) * 60).toBeCloseTo(3.12, 1);
    expect(r.drive).toEqual({ forward: true, forwardSpeed: 1, running: false, turn: null });
  });
  it('with a table the step moves nothing itself (the sequence moved the body in the substeps)', () => {
    const r = call(true);
    expect(r.moved).toBeNull();
    expect(r.drive).toEqual({ forward: true, forwardSpeed: 1, running: false, turn: null });
  });
});

describe.skipIf(!haveDat)('a MoveTo walk is drawn smoothed, like keyboard movement (the sequence moves it in whole animation-frame steps)', () => {
  /** Per-frame drawn movement of a MoveTo walk at `hz`, with the smoother gated by the shipped predicate. */
  function drawnSteps(hz: number, smooth: boolean) {
    const rig = makeRig(MotionStance.NonCombat);
    moveAhead(rig, 60, FAR_WALK);
    rig.run(1.5);
    const player = rig.mm.animationPlayer!;
    const smoother = new StepSmoother();
    const dt = 1 / hz;
    const steps: number[] = [];
    let prevDraw = rig.cam.camera.position.clone();
    for (let i = 0; i < Math.round(3 * hz); i++) {
      const before = rig.cam.camera.position.clone();
      rig.frameAt(dt);
      const after = rig.cam.camera.position;
      const driven = smooth && localStepSequenceDriven({
        hasSequencePlayer: true, airborneAtStart: false, airborneAtEnd: false, slidingAtStart: false, sliding: false,
      });
      const lag = updateLocalStepLag(smoother, {
        steps: player.takeSteps(), phase: player.stepPhase, epoch: player.nodeEpoch, sequenceDriven: driven,
        before: { x: before.x, y: 0, z: before.z }, after: { x: after.x, y: 0, z: after.z }, dt,
      });
      const draw = new THREE.Vector3(after.x - lag.x, 0, after.z - lag.z);
      steps.push(draw.distanceTo(prevDraw));
      prevDraw = draw;
    }
    return steps;
  }
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;

  for (const hz of [60, 144]) {
    it(`at ${hz} Hz the drawn walk moves evenly (the unsmoothed staircase is the control)`, () => {
      const raw = drawnSteps(hz, false);
      const smooth = drawnSteps(hz, true);
      // Control: unsmoothed, the whole-frame steps leave some frames still and others far above the mean.
      expect(Math.max(...raw)).toBeGreaterThan(1.6 * mean(raw));
      // Smoothed (the predicate a MoveTo drive no longer clears): no frame beyond 1.35x the mean, none still.
      expect(Math.max(...smooth.slice(2))).toBeLessThan(1.35 * mean(smooth.slice(2)));
      expect(smooth.slice(2).filter((d) => d < 1e-6).length).toBe(0);
    });
  }
});
