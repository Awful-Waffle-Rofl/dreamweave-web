/**
 * MOVE.strafe-turn-backward - Z (SideStepLeft), D (TurnRight), X (WalkBackwards)
 * pressed in that order and held is a fast strafe in a STRAIGHT LINE in retail:
 * the heading does not change. So is C, A, X.
 *
 * Why: CMotionTable::GetObjectSequence @ 00522860 pushes the sidestep substate
 * a backward step displaces onto the modifier list (MotionState::
 * add_modifier_no_check @ 00525ff0, at the head), and re_modify @ 005222e0 then
 * takes the state's CURRENT head on each pass, which is the sidestep again. The
 * sidestep's velocity is combined twice and the turn modifier is never
 * re-combined: the sequence's omega is 0 while TurnRight is still held.
 * CSequence::apply_physics @ 00524ab0 turns the body by that omega, so the
 * heading holds. MotionTableState models the table; CameraController's keyboard
 * turn takes its rate from the table state's omega (createLocalTurnOmega).
 *
 * X, Z, D (the backward step first) keeps the turn: retail's own capture of it
 * (sweep-triple-XZD-run) ends at heading 311.71.
 *
 * The dat block runs against the human motion table from the portal DAT; the
 * fallback block (no motion table) needs no dats.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { MotionTable } from '@ac/dat-parser';
import { CombatMode } from '@ac/shared';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { MotionTableState } from '../packages/renderer/src/animation/MotionTableState.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { KeybindRegistry } from '../packages/renderer/src/input/KeybindRegistry.js';
import { DEFAULT_KEYBINDS, MOVEMENT_CANONICAL, activeInputMaps } from '../packages/renderer/src/input/KeybindDefaults.js';
import { localSequenceStep, createLocalTurnOmega } from '../packages/renderer/src/player/LocalSequenceStep.js';

const PEACE = 0x8000003d;
const RUN_RATE = 1.635;
const FRAME = 1 / 60;
const haveDat = existsSync(DAT_PATHS.portal);

/** The dat's turn omega at speed 1: TurnRight is -1.5 rad/s about the vertical axis. */
const TURN_OMEGA = 1.5;

describe.skipIf(!haveDat)('MotionTableState: Z, D, X drops the turn and doubles the sidestep (GetObjectSequence / re_modify)', () => {
  let table: MotionTable;
  beforeAll(async () => {
    const { MotionTable: MT, DatReader } = await import('@ac/dat-parser');
    table = new MT(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x09000001)!));
  });
  const make = () => {
    const st = new MotionTableState(table, () => PEACE, () => undefined);
    st.reset(MotionCommand.Ready);
    return st;
  };
  const adj = (motion: number, running: boolean) => MotionManager.adjustMotion(motion, 1, running, RUN_RATE);
  const press = (st: MotionTableState, motion: number, running: boolean) => { const a = adj(motion, running); st.doMotion(a.motion, a.speed); };

  for (const running of [true, false]) {
    const label = running ? 'run' : 'walk';
    for (const [name, side, turn] of [['Z, D, X', MotionCommand.SideStepLeft, MotionCommand.TurnRight], ['C, A, X', MotionCommand.SideStepRight, MotionCommand.TurnLeft]] as const) {
      it(`${name} (${label}): omega 0, the sidestep velocity counted twice, the turn still in the modifier list`, () => {
        // The sidestep as ONE modifier of a backward step (X first, then the sidestep): its velocity once.
        const ref = make();
        press(ref, MotionCommand.WalkBackwards, running);
        press(ref, side, running);
        const once = ref.velocity.x;
        expect(Math.abs(once)).toBeGreaterThan(0.5);

        const st = make();
        press(st, side, running);
        expect(st.velocity.x).toBeCloseTo(0, 6); // the sidestep substate's cycle carries no velocity: it moves by its frames
        press(st, turn, running);
        expect(Math.abs(st.omega.z)).toBeCloseTo(TURN_OMEGA * (running ? 1.5 : 1), 5); // both held: the turn turns
        press(st, MotionCommand.WalkBackwards, running);
        expect(st.substate).toBe(MotionCommand.WalkForward);
        // The turn is still HELD (in the list) but contributes nothing.
        expect(st.modifiers.map((m) => m.motion)).toEqual([MotionCommand.SideStepRight, MotionCommand.TurnRight]);
        expect(st.omega.z).toBe(0);
        expect(st.velocity.x).toBeCloseTo(2 * once, 5);
      });
    }

    it(`X, Z, D (${label}): the turn keeps its omega (retail's sweep-triple-XZD turns)`, () => {
      const st = make();
      press(st, MotionCommand.WalkBackwards, running);
      press(st, MotionCommand.SideStepLeft, running);
      press(st, MotionCommand.TurnRight, running);
      expect(st.omega.z).toBeCloseTo(-TURN_OMEGA * (running ? 1.5 : 1), 5);
    });

    it(`plain D (${label}): omega ${(-TURN_OMEGA * (running ? 1.5 : 1)).toFixed(2)} rad/s, plain A the mirror`, () => {
      const d = make();
      press(d, MotionCommand.TurnRight, running);
      expect(d.omega.z).toBeCloseTo(-TURN_OMEGA * (running ? 1.5 : 1), 5);
      const a = make();
      press(a, MotionCommand.TurnLeft, running);
      expect(a.omega.z).toBeCloseTo(TURN_OMEGA * (running ? 1.5 : 1), 5);
    });
  }
});

/**
 * The shipped wiring on the real controllers: CameraController.turnOmega is createLocalTurnOmega (what main.ts sets),
 * and the main loop's order runs each frame (CameraController.update, then CharacterAnimController.update with
 * the frame's clock as nowSeconds, as main.ts passes it).
 */
function makeRig(wired = true) {
  const mm = new MotionManager(openDat(DAT_PATHS.portal));
  mm.loadMotionTable(0x09000001);
  mm.setDefaultStance(1);
  const anim = new CharacterAnimController(mm);
  anim.runRate = RUN_RATE;
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.runRate = RUN_RATE;
  cam.sequenceStep = (dt, st) => localSequenceStep({ motionManager: mm, update: (d, m) => mm.update(d, m) }, dt, st);
  if (wired) cam.turnOmega = createLocalTurnOmega(mm, anim, () => cam);
  const keys = new KeybindRegistry(DEFAULT_KEYBINDS);
  keys.setActiveInputMaps(activeInputMaps(CombatMode.NonCombat));
  cam.keyTranslator = (code: string) => { const id = keys.resolve(code); return id != null ? MOVEMENT_CANONICAL[id] ?? null : null; };
  const clock = { now: 100 };
  const tick = (n = 1, dt = FRAME) => { for (let i = 0; i < n; i++) { clock.now += dt; cam.update(dt); anim.update(dt, cam, clock.now); } };
  return { mm, anim, cam, tick, clock };
}

describe.skipIf(!haveDat)('the local player\'s heading follows the motion table\'s omega (CameraController.turnOmega <- createLocalTurnOmega)', () => {
  const rig = makeRig;
  const deg = (rad: number) => (rad * 180) / Math.PI;

  it('Z, D, X held: a fast strafe at a constant heading (the turn is held but dropped by the table)', () => {
    const { cam, tick, mm } = rig();
    cam.handleKeyDown('KeyZ', false, false); tick(10);
    cam.handleKeyDown('KeyD', false, false); tick(10);
    cam.handleKeyDown('KeyX', false, false); tick(3);
    // Past the key-presses' own few frames of D turning, the heading stops.
    const settled = cam.playerYaw;
    tick(120);
    expect(cam.isTurningRight).toBe(true); // the key is still down
    expect(cam.playerYaw).toBeCloseTo(settled, 9);
    expect(mm.motionTableState!.omega.z).toBe(0);
    expect(Math.abs(mm.motionTableState!.velocity.x)).toBeGreaterThan(2); // and it is strafing fast
  });

  it('C, A, X held: likewise a constant heading', () => {
    const { cam, tick } = rig();
    cam.handleKeyDown('KeyC', false, false); tick(10);
    cam.handleKeyDown('KeyA', false, false); tick(10);
    cam.handleKeyDown('KeyX', false, false); tick(3);
    const settled = cam.playerYaw;
    tick(120);
    expect(cam.isTurningLeft).toBe(true);
    expect(cam.playerYaw).toBeCloseTo(settled, 9);
  });

  it('X, Z, D held (the backward step first): the turn keeps turning, at the run turn rate', () => {
    const { cam, tick } = rig();
    cam.handleKeyDown('KeyX', false, false); tick(10);
    cam.handleKeyDown('KeyZ', false, false); tick(10);
    cam.handleKeyDown('KeyD', false, false); tick(5);
    const before = cam.playerYaw;
    tick(60);
    expect(deg(cam.playerYaw - before)).toBeCloseTo(deg(TURN_OMEGA * 1.5), 1); // 1 s of turning, 128.9 deg
  });

  it('plain D then A: the same rate as the constant (1.5 rad/s walking, x1.5 running), both directions', () => {
    for (const [shift, rate] of [[false, TURN_OMEGA * 1.5], [true, TURN_OMEGA]] as const) {
      const { cam, tick } = rig();
      if (shift) cam.handleKeyDown('ShiftLeft', false, false);
      cam.handleKeyDown('KeyD', false, false); tick(3);
      const d0 = cam.playerYaw; tick(60);
      expect(cam.playerYaw - d0).toBeCloseTo(rate, 6);
      cam.handleKeyUp('KeyD'); tick(3);
      cam.handleKeyDown('KeyA', false, false); tick(3);
      const a0 = cam.playerYaw; tick(60);
      expect(cam.playerYaw - a0).toBeCloseTo(-rate, 6);
    }
  });

  it('no frame of lag: a turn tap turns exactly its held frames, and the frame X goes down already turns nothing', () => {
    const { cam, tick } = rig();
    tick(2); // the controller builds the table state on its first update
    const y0 = cam.playerYaw;
    cam.handleKeyDown('KeyD', false, false);
    tick(30);
    cam.handleKeyUp('KeyD');
    tick(10);
    // Retail's key handler puts the command into the motion table before the same frame's update; createLocalTurnOmega's
    // syncCommands does the same for our controller, which updates after the camera.
    expect(cam.playerYaw - y0).toBeCloseTo(TURN_OMEGA * 1.5 * 30 * FRAME, 6);

    const z = rig();
    z.cam.handleKeyDown('KeyZ', false, false); z.tick(10);
    z.cam.handleKeyDown('KeyD', false, false); z.tick(10);
    const before = z.cam.playerYaw;
    z.cam.handleKeyDown('KeyX', false, false); z.tick(1);
    expect(z.cam.playerYaw).toBeCloseTo(before, 9);
  });

  it('without a motion table state (nothing wired) the constant rate stays: Z, D, X still turns', () => {
    const { cam, tick } = rig(false);
    cam.handleKeyDown('KeyZ', false, false); tick(10);
    cam.handleKeyDown('KeyD', false, false); tick(10);
    cam.handleKeyDown('KeyX', false, false); tick(3);
    const settled = cam.playerYaw;
    tick(60);
    expect(cam.playerYaw - settled).toBeCloseTo(TURN_OMEGA * 1.5, 6);
  });
});

describe.skipIf(!haveDat)('every press order of W, Z, D: the table\'s omega, and the heading that reads it only while a turn key is held (MODEL pins, not retail captures)', () => {
  // Over 30 frames after each key goes down and after each goes up (in press order), run. R = one held run turn, 2.25 rad/s.
  //  - TABLE: the motion table's own turn rate (-omega.z, + = right), what MotionTableState (GetObjectSequence @ 00522860 /
  //    re_modify @ 005222e0 / StopSequenceMotion @ 00522fc0 as written) gives. Retail's own capture holds only the order
  //    W, Z, D (sweep-triple-W?? and X?? orders); a row that disagrees with a future retail capture of that order means
  //    the model has a gap: change the row with the model, not the other way round.
  //  - HEAD: the heading rate. Owner ruling 2026-12-04: the table steers only WHILE a turn key is held, so a turn the
  //    table keeps after D went up (a ghost) turns nothing. HEAD = TABLE while D is down, 0 after D is released.
  const R = TURN_OMEGA * 1.5;
  type Row = { order: string[]; tableDown: number[]; tableUp: number[]; headUp: number[] };
  const ORDERS: Row[] = [
    { order: ['KeyW', 'KeyZ', 'KeyD'], tableDown: [0, 0, R], tableUp: [R, R, 0], headUp: [R, R, 0] },
    // W up: the table doubles the turn (D still down: heading doubles); D up: the table keeps a turn (heading: none)
    { order: ['KeyW', 'KeyD', 'KeyZ'], tableDown: [0, R, R], tableUp: [2 * R, R, 0], headUp: [2 * R, 0, 0] },
    { order: ['KeyD', 'KeyW', 'KeyZ'], tableDown: [R, R, R], tableUp: [0, 0, 0], headUp: [0, 0, 0] },
    // W down: the table doubles the turn (heading doubles with D down); D and Z up: the table keeps a turn (heading: none)
    { order: ['KeyD', 'KeyZ', 'KeyW'], tableDown: [R, R, 2 * R], tableUp: [R, R, 0], headUp: [0, 0, 0] },
    // W down: the table drops the turn (the reported case: heading frozen); D up: the table turns LEFT (heading: none)
    { order: ['KeyZ', 'KeyD', 'KeyW'], tableDown: [0, R, 0], tableUp: [0, -R, 0], headUp: [0, 0, 0] },
    { order: ['KeyZ', 'KeyW', 'KeyD'], tableDown: [0, 0, R], tableUp: [R, R, 0], headUp: [R, R, 0] },
  ];
  for (const { order, tableDown, tableUp, headUp } of ORDERS) {
    const name = order.map((k) => k[3]).join(', ');
    const run = () => {
      const { mm, cam, tick } = makeRig();
      const phase = () => { const y = cam.playerYaw; tick(30); return { head: (cam.playerYaw - y) / (30 * FRAME), table: -mm.motionTableState!.omega.z }; };
      tick(2);
      const down: Array<{ head: number; table: number }> = [];
      const up: Array<{ head: number; table: number }> = [];
      for (const k of order) { cam.handleKeyDown(k, false, false); tick(3); down.push(phase()); }
      for (const k of order) { cam.handleKeyUp(k); tick(3); up.push(phase()); }
      return { down, up };
    };
    it(`${name}: the table's rate after each press ${tableDown.join(' / ')}, after each release ${tableUp.join(' / ')}`, () => {
      const { down, up } = run();
      tableDown.forEach((v, i) => expect(down[i].table, `press ${i + 1}`).toBeCloseTo(v, 3));
      tableUp.forEach((v, i) => expect(up[i].table, `release ${i + 1}`).toBeCloseTo(v, 3));
    });
    it(`${name}: the heading rate after each press ${tableDown.join(' / ')}, after each release ${headUp.join(' / ')}`, () => {
      const { down, up } = run();
      tableDown.forEach((v, i) => expect(down[i].head, `press ${i + 1}`).toBeCloseTo(v, 3)); // D is down from its press on, and 0 before it
      headUp.forEach((v, i) => expect(up[i].head, `release ${i + 1}`).toBeCloseTo(v, 3));
    });
  }

  for (const order of [['KeyZ', 'KeyD', 'KeyW'], ['KeyW', 'KeyD', 'KeyZ']]) {
    it(`${order.map((k) => k[3]).join(', ')}: after D is released the heading is constant for 120 frames, though the table still turns`, () => {
      const { mm, cam, tick } = makeRig();
      tick(2);
      for (const k of order) { cam.handleKeyDown(k, false, false); tick(3); }
      // Release in an order that leaves the table's ghost: W first for W, D, Z; just D for Z, D, W.
      if (order[0] === 'KeyW') cam.handleKeyUp('KeyW');
      tick(3);
      cam.handleKeyUp('KeyD');
      tick(3);
      expect(Math.abs(mm.motionTableState!.omega.z), 'the table keeps a turn').toBeCloseTo(R, 3);
      const y = cam.playerYaw;
      tick(120);
      expect(cam.isTurningLeft || cam.isTurningRight).toBe(false);
      expect(cam.playerYaw).toBe(y);
    });
  }

  it('Z, D, W, D released, then a jump and a landing: no ghost turn in the air or after the landing', () => {
    const { mm, anim, cam, tick } = makeRig();
    tick(2);
    for (const k of ['KeyZ', 'KeyD', 'KeyW']) { cam.handleKeyDown(k, false, false); tick(3); }
    cam.handleKeyUp('KeyD');
    tick(3);
    const y = cam.playerYaw;
    anim.leaveGround();
    tick(30);
    anim.onLanded();
    tick(60);
    expect(cam.playerYaw).toBe(y);
    expect(mm.motionTableState).not.toBeNull();
  });

  it('a turn key pressed later picks up the table\'s real omega, not a constant (Z, D, W, D up, D down again)', () => {
    const { mm, cam, tick } = makeRig();
    tick(2);
    for (const k of ['KeyZ', 'KeyD', 'KeyW']) { cam.handleKeyDown(k, false, false); tick(3); }
    cam.handleKeyUp('KeyD'); tick(3); // the table keeps a left turn, the heading does not read it
    cam.handleKeyDown('KeyD', false, false); tick(3);
    const table = -mm.motionTableState!.omega.z;
    const y = cam.playerYaw;
    tick(30);
    const head = (cam.playerYaw - y) / (30 * FRAME);
    expect(head).toBeCloseTo(table, 3);
    expect(Math.abs(table), 'the model gives no turn here; a constant rate would give 2.25').toBeLessThan(1e-9);
  });
});

describe.skipIf(!haveDat)('a posture or state emote refuses the turn (GetObjectSequence @ 00522860: the substate cycle has bitfield & 1)', () => {
  for (const [name, motion] of [['Crouch', MotionCommand.Crouch], ['Sitting', MotionCommand.Sitting], ['Sleeping', MotionCommand.Sleeping], ['a state emote (ShakeFistState)', MotionCommand.ShakeFistState]] as const) {
    it(`${name} + D / A: the heading does not change`, () => {
      const { mm, cam, tick } = makeRig();
      tick();
      expect(mm.motionTableState!.doMotion(motion >>> 0, 1)).toBe(true);
      const y0 = cam.playerYaw;
      for (const key of ['KeyD', 'KeyA']) {
        cam.handleKeyDown(key, false, false);
        tick(60);
        cam.handleKeyUp(key);
      }
      expect(mm.motionTableState!.substate >>> 0).toBe(motion >>> 0);
      expect(mm.motionTableState!.omega.z).toBe(0);
      expect(cam.playerYaw).toBe(y0);
    });
  }
});

describe('createLocalTurnOmega', () => {
  const omega = (z: number) => ({ physics: () => ({ velocity: { x: 0, y: 0, z: 0 }, omega: { x: 0, y: 0, z } }), omega: { x: 0, y: 0, z } });
  it('is null with no table state, and in the air or dead; otherwise the table omega, after syncing the keys the update would read when a turn is at stake', () => {
    const seen: unknown[] = [];
    const fake = (airborne: boolean, dead: boolean) => ({ airborne, suspended: dead, syncCommands: (i: unknown) => { seen.push(i); } });
    const turning = { isTurningLeft: false, isTurningRight: true };
    const idle = { isTurningLeft: false, isTurningRight: false };
    expect(createLocalTurnOmega({ motionTableState: null } as never, fake(false, false), () => turning)()).toBeNull();
    expect(createLocalTurnOmega({ motionTableState: omega(-2.25) } as never, fake(false, false), () => turning)()).toBe(-2.25);
    expect(seen).toEqual([turning, turning]);
    seen.length = 0;
    // No turn key, but the table still turns: synced (the turn it holds may be a key-up away from ending).
    expect(createLocalTurnOmega({ motionTableState: omega(-2.25) } as never, fake(false, false), () => idle)()).toBe(-2.25);
    expect(seen).toEqual([idle]);
    seen.length = 0;
    // No turn key and no turn in the table: nothing to sync.
    expect(createLocalTurnOmega({ motionTableState: omega(0) } as never, fake(false, false), () => idle)()).toBe(0);
    expect(seen).toEqual([]);
    expect(createLocalTurnOmega({ motionTableState: omega(-2.25) } as never, fake(true, false), () => turning)()).toBeNull();
    expect(createLocalTurnOmega({ motionTableState: omega(-2.25) } as never, fake(false, true), () => turning)()).toBeNull();
    expect(seen).toEqual([]); // not following the keys: nothing synced
  });
});

describe.skipIf(!haveDat)('the mouse turn keeps its own rate (the table turns with it, its omega must not be added)', () => {
  const setMouseTurn = (cam: CameraController, t: { left: boolean; speed: number } | null) => (cam as unknown as { setMouseTurn(t: unknown): void }).setMouseTurn(t);
  for (const [left, speed] of [[false, 1], [true, 1], [false, 2]] as const) {
    it(`mouse turn ${left ? 'left' : 'right'} at speed ${speed}: ${(TURN_OMEGA * 1.5 * speed).toFixed(2)} rad/s wired or not, and none after the release`, () => {
      const rates: number[] = [];
      for (const wired of [true, false]) {
        const { cam, tick } = makeRig(wired);
        tick(2);
        setMouseTurn(cam, { left, speed });
        tick(3);
        const y0 = cam.playerYaw;
        tick(60);
        rates.push((cam.playerYaw - y0) / 1);
        setMouseTurn(cam, null);
        tick(3);
        const y1 = cam.playerYaw;
        tick(60);
        expect(cam.playerYaw, 'no drift after the release').toBeCloseTo(y1, 9);
      }
      const want = (left ? -1 : 1) * TURN_OMEGA * 1.5 * speed;
      expect(rates[0]).toBeCloseTo(want, 6);
      expect(rates[1]).toBeCloseTo(want, 6);
    });
  }
});

describe.skipIf(!haveDat)('the early table sync takes no part in the jump charge (CharacterAnimController.syncCommands)', () => {
  it('Space pressed with D held in a 100 ms frame: the charge starts at the frame\'s own time, power 0', () => {
    const { cam, anim, tick, clock } = makeRig();
    cam.handleKeyDown('KeyD', false, false);
    tick(10);
    cam.handleKeyDown('Space', false, false);
    // One 100 ms frame, as main.ts runs it: the camera (and its early sync) first, then update() with the frame's clock.
    tick(1, 0.1);
    expect(anim.jumpCharging).toBe(true);
    expect(anim.jumpPowerAt(clock.now)).toBe(0);
  });
});

describe.skipIf(!haveDat)('the table does not steer while the controller ignores the keys or a server move drives', () => {
  it('the server\'s Dead motion (mm.isDead, not our Health): D held, the factory returns null and the camera falls back to the key rate', () => {
    const { mm, anim, cam, tick } = makeRig();
    tick(2);
    cam.handleKeyDown('KeyD', false, false);
    tick(5);
    const factory = createLocalTurnOmega(mm, anim, () => cam);
    expect(factory()).not.toBeNull(); // alive: the table's omega
    expect(mm.playDeath(0x11)).toBe(true);
    expect(mm.isDead).toBe(true);
    expect(anim.dead).toBe(false); // our own flag is not set: only the server's Dead motion
    expect(anim.suspended).toBe(true);
    expect(factory()).toBeNull();
  });

  it('a server move drives: the table is not read (main.ts turns the body itself), then the keys steer again', () => {
    const { mm, anim, cam } = makeRig();
    let driven = true;
    cam.turnOmega = createLocalTurnOmega(mm, anim, () => cam, () => driven);
    const seen: number[] = [];
    const tick = () => { cam.update(FRAME); anim.update(FRAME, cam, 100 + seen.length * FRAME); };
    tick(); tick();
    cam.handleKeyDown('KeyD', false, false);
    // Driven: no table omega, so the held key falls back to its constant rate (what it was before the table steered).
    const y0 = cam.playerYaw;
    for (let i = 0; i < 6; i++) { seen.push(i); tick(); }
    expect(cam.playerYaw - y0).toBeCloseTo(TURN_OMEGA * 1.5 * 6 * FRAME, 9);
    expect(createLocalTurnOmega(mm, anim, () => cam, () => true)()).toBeNull();
    driven = false;
    expect(createLocalTurnOmega(mm, anim, () => cam, () => false)()).not.toBeNull();
  });
});
