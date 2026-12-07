/**
 * MOVE.observer-strafe-turn - an observer sees the same strafe the mover does.
 *
 * The mover's own heading and sidestep come from its motion table's history (MotionTableState; see
 * verify-strafe-turn-retail.ts): Z, D, X held is a fast strafe in a straight line, and A, C with a tap of X
 * keeps turning with the sidestep counted twice. A retail observer reaches the same table state because every
 * UpdateMotion runs the whole interpreted state through the object's persistent motion table
 * (CMotionInterp::move_to_interpreted_state @ 005289c0 -> apply_interpreted_movement @ 00528600: forward, then
 * the sidestep or a stop of it, then the turn or a stop of it). The web resolved each message on its own, so the
 * observer saw a plain turn and the server's positions snapped the body back.
 *
 * Each scenario presses the keys on the real local controllers (CameraController + CharacterAnimController, as
 * main.ts wires them), sends the observer the interpreted state ACE broadcasts after each key change
 * (MovementData(Creature, MoveToState)), and compares the observer's sequence physics with the mover's.
 *
 * The two are not the same process, so they need not always agree: the mover's keys each send ONE command to its
 * table (CMotionInterp::DoMotion @ 00528d20 -> DoInterpretedMotion), while the observer re-applies the whole state
 * per message. Z, D, X then releasing X is a case where the MotionTableState model splits them (not a retail capture).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { MotionTable } from '@ac/dat-parser';
import { CombatMode, PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { adjustMotion, HoldKey } from '../packages/renderer/src/world/RemoteMotion.js';
import { applySequencePhysics, type SequenceMotion } from '../packages/renderer/src/animation/SequenceFrame.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand, motionCommandFromWireIndex, isActionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { KeybindRegistry } from '../packages/renderer/src/input/KeybindRegistry.js';
import { DEFAULT_KEYBINDS, MOVEMENT_CANONICAL, activeInputMaps } from '../packages/renderer/src/input/KeybindDefaults.js';
import { localSequenceStep, createLocalTurnOmega } from '../packages/renderer/src/player/LocalSequenceStep.js';

const STYLE = 0x8000003d;
const RUN_RATE = 1.635;
const FRAME = 1 / 60;
const ME = 0x50000001;
const LB = 0xA9B40017;
const haveDat = existsSync(DAT_PATHS.portal);
/** A wire index whose full command is action-class (isActionCommand). */
const ACTION_WIRE = (() => {
  for (let w = 1; w < 0x200; w++) { const m = motionCommandFromWireIndex(w); if (m !== undefined && isActionCommand(m)) return w; }
  throw new Error('no action-class wire index');
})();

/** The mover: the shipped local wiring (verify-strafe-turn-retail.ts makeRig). */
function moverRig() {
  const mm = new MotionManager(openDat(DAT_PATHS.portal));
  mm.loadMotionTable(0x09000001);
  mm.setDefaultStance(1);
  const anim = new CharacterAnimController(mm);
  anim.runRate = RUN_RATE;
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.runRate = RUN_RATE;
  cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
  cam.turnOmega = createLocalTurnOmega(mm, anim, () => cam);
  const keys = new KeybindRegistry(DEFAULT_KEYBINDS);
  keys.setActiveInputMaps(activeInputMaps(CombatMode.NonCombat));
  cam.keyTranslator = (code: string) => { const id = keys.resolve(code); return id != null ? MOVEMENT_CANONICAL[id] ?? null : null; };
  const clock = { now: 100 };
  const tick = (n = 1) => { for (let i = 0; i < n; i++) { clock.now += FRAME; cam.update(FRAME); anim.update(FRAME, cam, clock.now); } };
  return { mm, cam, tick };
}

/**
 * The 0xF74C body ACE broadcasts for the mover's held keys (MovementData(Creature, MoveToState): forward WalkForward
 * x -0.65 for a backward step, the sidestep / turn as the Right command at a signed speed), running.
 */
function stateFor(cam: CameraController): Uint8Array {
  // ACE MovementData.cs:106-147, written out (speed = the run rate with HoldKey.Run).
  const sideSpeed = Math.max(-3, Math.min(3, RUN_RATE * 3.12 / 1.25 * 0.5));
  const fwd = cam.isMovingForward ? { motion: MotionCommand.RunForward, speed: RUN_RATE }
    : cam.isMovingBackward ? { motion: MotionCommand.WalkForward, speed: RUN_RATE * -0.65 } : null;
  const side = cam.isStrafingLeft ? { motion: MotionCommand.SideStepRight, speed: -sideSpeed }
    : cam.isStrafingRight ? { motion: MotionCommand.SideStepRight, speed: sideSpeed } : null;
  const turn = cam.isTurningLeft ? { motion: MotionCommand.TurnRight, speed: -1.5 }
    : cam.isTurningRight ? { motion: MotionCommand.TurnRight, speed: 1.5 } : null;
  const flags = 0x1 | (fwd ? 0x2 | 0x4 : 0) | (side ? 0x8 | 0x10 : 0) | (turn ? 0x20 | 0x40 : 0);
  const bytes: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0x3d, 0];
  const push32 = (v: number) => bytes.push(...new Uint8Array(new Uint32Array([v]).buffer));
  const pushF = (v: number) => bytes.push(...new Uint8Array(new Float32Array([v]).buffer));
  const push16 = (v: number) => bytes.push(v & 0xff, (v >> 8) & 0xff);
  push32(flags);
  push16(0x3d);
  if (fwd) push16(fwd.motion & 0xffff);
  if (side) push16(side.motion & 0xffff);
  if (turn) push16(turn.motion & 0xffff);
  if (fwd) pushF(fwd.speed);
  if (side) pushF(side.speed);
  if (turn) pushF(turn.speed);
  return new Uint8Array(bytes);
}

function data(guid: number): CreateObjectData {
  return {
    guid, name: 'Mover', weenieClassId: 1, itemType: 0x10, setupId: 0x02000001, motionTableId: 0,
    position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
    iconId: 0, physicsState: PhysicsState.Gravity, objectDescFlags: 0, radarColor: 0, radarBehavior: 0, basePalette: 0,
    subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0, currentWieldedLocation: 0,
    parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0,
    useRadius: 0.6, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as CreateObjectData;
}

/** The observer: the real ServerObjectManager with the mover as a remote whose motion manager has the human table. */
function observerRig(table: MotionTable) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as any, {} as any, { add: () => {}, remove: () => {} } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = () => new THREE.Group();
  som.setPlayerGuid(ME);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  som.localPlayerPosition = () => ({ x: 0xa9 * 192 + 100, z: 0xb4 * 192 + 110, y: 10, radius: 0.45, height: 1.8 });
  const guid = 0x50000002;
  const obj = som.createObject(data(guid))!;
  const played: number[] = [];
  const last: { physics: { velocity: { x: number; y: number; z: number }; omega: { x: number; y: number; z: number } } | null } = { physics: null };
  const mm = {
    activeMotionTable: table, currentStyleId: STYLE, isPlayingAction: false, isChangingStyle: false, motion: 0,
    setForwardMotion: (k: number) => { played.push(k & 0xffff); return true; },
    setStanceFromId: () => true, changeStyle: () => true, queueAction: () => {}, playDeath: () => true,
    targetSubstate: 0, isDead: false, removeLinkAnimations: () => {},
  };
  const update = (dt: number, motion?: SequenceMotion) => {
    if (!motion) return;
    last.physics = { velocity: { ...motion.velocity }, omega: { ...motion.omega } };
    applySequencePhysics(motion.frame, motion, dt, dt);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  som.registerAnimatedEntity(guid, { motionManager: mm, update } as any);
  const send = (body: Uint8Array) => som.handleMovementEvent({ guid, movementData: body } as never);
  const frames = (n: number) => { for (let i = 0; i < n; i++) som.updateAnimations(FRAME); };
  return { obj, played, last, send, frames };
}

type Step = ['down' | 'up', string];
const SCENARIOS: Record<string, Step[]> = {
  'Z, D, X': [['down', 'KeyZ'], ['down', 'KeyD'], ['down', 'KeyX']],
  'C, A, X': [['down', 'KeyC'], ['down', 'KeyA'], ['down', 'KeyX']],
  'A, C, tap X': [['down', 'KeyA'], ['down', 'KeyC'], ['down', 'KeyX'], ['up', 'KeyX']],
  'D, Z, tap X': [['down', 'KeyD'], ['down', 'KeyZ'], ['down', 'KeyX'], ['up', 'KeyX']],
  'X, Z, D': [['down', 'KeyX'], ['down', 'KeyZ'], ['down', 'KeyD']],
  'A, C': [['down', 'KeyA'], ['down', 'KeyC']],
};

describe.skipIf(!haveDat)('MOVE.observer-strafe-turn: the observer\'s sequence physics follow the mover\'s motion table', () => {
  let table: MotionTable;
  beforeAll(async () => {
    const { MotionTable: MT, DatReader } = await import('@ac/dat-parser');
    table = new MT(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x09000001)!));
  });

  function run(steps: Step[]) {
    const mover = moverRig();
    const obs = observerRig(table);
    for (const [dir, code] of steps) {
      if (dir === 'down') mover.cam.handleKeyDown(code, false, false); else mover.cam.handleKeyUp(code);
      mover.tick(10);
      obs.send(stateFor(mover.cam));
      obs.frames(10);
    }
    return { mover, obs };
  }

  for (const [name, steps] of Object.entries(SCENARIOS)) {
    it(`${name}: velocity and omega match the mover's`, () => {
      const { mover, obs } = run(steps);
      const mine = mover.mm.motionTableState!.physics();
      const seen = obs.last.physics!;
      expect(seen.omega.z).toBeCloseTo(mine.omega.z, 5);
      expect(seen.velocity.x).toBeCloseTo(mine.velocity.x, 5);
      expect(seen.velocity.y).toBeCloseTo(mine.velocity.y, 5);
    });
  }

  it('Z, D, X: the observer sees a straight fast strafe (heading held, sidestep doubled)', () => {
    const { obs } = run(SCENARIOS['Z, D, X']);
    const h0 = obs.obj.physics!.heading;
    obs.frames(120);
    expect(obs.obj.physics!.heading).toBeCloseTo(h0, 6);
    expect(obs.last.physics!.omega.z).toBe(0);
    // The sidestep counted twice: 2 x the SideStepRight modifier's 1.25 m/s x the running sidestep speed (-2.04).
    expect(obs.last.physics!.velocity.x).toBeCloseTo(2 * 1.25 * adjustMotion(MotionCommand.SideStepLeft, 1, HoldKey.Run, HoldKey.Run, RUN_RATE).speed, 4);
  });

  it('A, C, tap X: the observer keeps turning with the sidestep doubled', () => {
    const { obs } = run(SCENARIOS['A, C, tap X']);
    const side = adjustMotion(MotionCommand.SideStepRight, 1, HoldKey.Run, HoldKey.Run, RUN_RATE).speed;
    expect(obs.last.physics!.omega.z).toBeCloseTo(1.5 * 1.5, 5);
    expect(obs.last.physics!.velocity.x).toBeCloseTo(2 * 1.25 * side, 4);
  });

  it('Z, D, X, release X: per the MotionTableState model the mover turns twice and stands, the observer turns once and slides', () => {
    const { mover, obs } = run([...SCENARIOS['Z, D, X'], ['up', 'KeyX']]);
    const mine = mover.mm.motionTableState!.physics();
    expect(mine.omega.z).toBeCloseTo(-2 * 1.5 * 1.5, 5);
    expect(mine.velocity.x).toBeCloseTo(0, 5);
    expect(obs.last.physics!.omega.z).toBeCloseTo(-1.5 * 1.5, 5);
    expect(obs.last.physics!.velocity.x).toBeCloseTo(-2 * 1.25 * Math.min(3, RUN_RATE * 3.12 / 1.25 * 0.5), 4);
  });

  it('the same state sent again changes nothing (each message re-applies the whole state)', () => {
    const { mover, obs } = run(SCENARIOS['A, C, tap X']);
    const before = { ...obs.last.physics! };
    for (let i = 0; i < 3; i++) { obs.send(stateFor(mover.cam)); obs.frames(2); }
    expect(obs.last.physics!.omega.z).toBeCloseTo(before.omega.z, 6);
    expect(obs.last.physics!.velocity.x).toBeCloseTo(before.velocity.x, 6);
  });

  it('an action-class forward still applies the turn it carries', () => {
    const { obs } = run(SCENARIOS['A, C']);
    // Forward = an action command (wire 0x0087 maps to a 0x10000000-class motion), turn dropped: the table stops turning.
    const bytes: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0x3d, 0];
    const push32 = (v: number) => bytes.push(...new Uint8Array(new Uint32Array([v]).buffer));
    const pushF = (v: number) => bytes.push(...new Uint8Array(new Float32Array([v]).buffer));
    push32(0x1 | 0x2 | 0x4);
    bytes.push(0x3d, 0, ACTION_WIRE & 0xff, ACTION_WIRE >> 8);
    pushF(1);
    obs.send(new Uint8Array(bytes));
    obs.frames(2);
    expect(obs.last.physics!.omega.z).toBeCloseTo(0, 6);
  });

  it('A, C: the observer plays the turn cycle with the sidestep as its modifier, as the mover does', () => {
    const { mover, obs } = run(SCENARIOS['A, C']);
    expect(mover.mm.motionTableState!.substate).toBe(MotionCommand.TurnRight);
    expect(obs.played[obs.played.length - 1]).toBe(MotionCommand.TurnRight & 0xffff);
  });
});
