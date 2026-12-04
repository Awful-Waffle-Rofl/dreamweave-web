/**
 * Retail CMotionInterp::jump @ 00528780 calls CPhysicsObj::cancel_moveto BEFORE jump_is_allowed, so the jump
 * release ends an active MoveTo (a use-walk, a door / portal approach, a melee charge) whether or not the jump is
 * then allowed (ClientCombatSystem::DoJump @ 0056b110 calls it only with a charge pending: the release).
 *
 * The real MoveToManager and the controller main.ts builds: createLocalPlayerAnimController, whose required
 * cancelMoveTo hook main.ts gives stopPlayerMoveTo('jump') (MoveToManager.cancelMoveTo). The MoveTo pauses
 * while airborne and resumes on landing (MoveToManager.useTime's contact gate), so an uncancelled MoveTo walks on
 * toward a target the server has already stopped pursuing: the control test below shows that failure is reachable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { CharacterAnimController, JumpError, createLocalPlayerAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import {
  MoveToManager, MoveFlag, defaultMovementParams, type MoveToHost, type MovementParams,
} from '../packages/renderer/src/controllers/MoveToManager.js';
import {
  adjustMotion, applyInterpretedMotion, removeInterpretedMotion, readyMotion, HoldKey,
} from '../packages/renderer/src/world/RemoteMotion.js';

const g = globalThis as unknown as { document?: unknown };
let savedDocument: unknown;
beforeAll(() => { savedDocument = g.document; g.document = { activeElement: null }; });
afterAll(() => { g.document = savedDocument; });

const STYLE = 0x3d;
const ck = (m: number): number => MotionManager.compositeKey(STYLE, m & 0xFFFFF);

/** A player walking a MoveToPosition 30 m north, with a jump controller wired to cancel it as main.ts does. */
function rig(opts: { wired?: boolean; playing?: number } = {}) {
  const mm = {
    queueAction: () => {}, setStanceFromId: () => {}, changeStyle: () => true,
    requestMotion: (): boolean => true, setForwardMotion: (): boolean => true, removeLinkAnimations: (): void => {},
    isPlayingAction: opts.playing !== undefined,
    motion: opts.playing !== undefined ? opts.playing : ck(MotionCommand.Ready),
    stance: ck(MotionCommand.Ready), styleKey: STYLE,
  };
  const refused: number[] = [];
  let cancel: () => void = () => {};
  const s = { pos: { x: 0, y: 0, z: 0 }, heading: 0, st: readyMotion(), t: 0, air: false, ended: 0 };
  const host: MoveToHost = {
    position: () => s.pos, heading: () => s.heading, setHeading: (h) => { s.heading = h; },
    radius: () => 0.5, height: () => 1.8,
    doMotion: (cmd, speed, hk) => { const a = adjustMotion(cmd, speed, hk, HoldKey.None, 1); applyInterpretedMotion(s.st, a.motion, a.speed); return 0; },
    stopMotion: (cmd, speed, hk) => { removeInterpretedMotion(s.st, adjustMotion(cmd, speed, hk, HoldKey.None, 1).motion); return 0; },
    stopCompletely: () => { Object.assign(s.st, readyMotion()); },
    motionsPending: () => false,
    hasContact: () => !s.air,
    target: () => null,
    onComplete: () => { s.ended++; },
    now: () => s.t,
  };
  const mgr = new MoveToManager(host);
  cancel = () => mgr.cancelMoveTo(); // main.ts: stopPlayerMoveTo('jump')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mmAny = mm as any;
  // The unwired control is the bare controller (what main.ts built before the cancel existed).
  const cac = opts.wired === false
    ? Object.assign(new CharacterAnimController(mmAny), { onJumpRefused: (code: number) => { refused.push(code); } })
    : createLocalPlayerAnimController(mmAny, { cancelMoveTo: () => cancel(), jumpRefused: (code) => refused.push(code) });
  const params: MovementParams = { ...defaultMovementParams(), flags: 0x1ee0f | MoveFlag.CanCharge, distanceToObject: 0.6 };
  mgr.moveToPosition({ x: 0, y: 30, z: 0 }, params);
  /** One 20 ms frame: the MoveTo drives the body while it has contact. */
  const frame = (): void => {
    if (mgr.isMovingTo()) mgr.useTime();
    const v = s.st.forward === MotionCommand.RunForward ? 4 * s.st.forwardSpeed : s.st.forward === MotionCommand.WalkForward ? 3.12 * s.st.forwardSpeed : 0;
    if (!s.air) s.pos = { ...s.pos, y: s.pos.y + v * 0.02 };
    s.t += 0.02;
  };
  const walk = (seconds: number): void => { for (let i = 0; i < seconds / 0.02; i++) frame(); };
  const land = (): void => { s.air = false; cac.onLanded(); mgr.hitGround(); };
  const cc = new CameraController(new THREE.PerspectiveCamera(60, 1.6, 0.1, 1000));
  /** Press and hold jump 0.5 s, then release into triggerJump (the frame loop's release branch). */
  const jump = (): number | null => {
    cc.simulateKeyDown('Space');
    cac.update(0, cc);
    cac.update(0.5, cc);
    cc.simulateKeyUp('Space');
    return cac.triggerJump(cc, 1000);
  };
  return { cac, mgr, s, refused, walk, land, jump, cc };
}

describe('CMotionInterp::jump @ 00528780 - the jump release cancels the local MoveTo', () => {
  it('a jump during a use-walk ends the MoveTo at once, and it does not resume on landing', () => {
    const r = rig();
    r.walk(1);
    expect(r.mgr.isMovingTo()).toBe(true);
    const before = r.s.pos.y;
    expect(before).toBeGreaterThan(3);
    const extent = r.jump();
    expect(extent).not.toBeNull(); // the jump itself was allowed
    expect(r.mgr.isMovingTo()).toBe(false);
    expect(r.s.ended).toBe(1);
    r.s.air = true;
    r.walk(1);
    r.land();
    r.walk(3);
    expect(r.mgr.isMovingTo()).toBe(false);
    expect(r.s.pos.y).toBe(before); // never walked on toward the target
  });

  it('a REFUSED jump (in the air) still cancels the MoveTo: cancel_moveto runs before jump_is_allowed', () => {
    const r = rig();
    r.walk(1);
    r.s.air = true;
    r.cac.leaveGround();
    const extent = r.jump();
    expect(extent).toBeNull();
    expect(r.refused).toEqual([JumpError.YouCantJumpWhileInTheAir]);
    expect(r.mgr.isMovingTo()).toBe(false);
    const y = r.s.pos.y;
    r.land();
    r.walk(3);
    expect(r.s.pos.y).toBe(y);
  });

  it('a refused jump from a no-jump motion (Sitting) cancels it too', () => {
    const r = rig({ playing: ck(MotionCommand.Sitting) });
    r.walk(1);
    expect(r.jump()).toBeNull();
    expect(r.refused.length).toBe(1);
    expect(r.mgr.isMovingTo()).toBe(false);
  });

  it('the cancel runs BEFORE the allowed-check (retail order)', () => {
    const r = rig();
    r.s.air = true;
    r.cac.leaveGround();
    const order: string[] = [];
    r.cac.onCancelMoveTo = () => order.push('cancel');
    r.cac.onJumpRefused = () => order.push('refused');
    r.jump();
    expect(order).toEqual(['cancel', 'refused']);
  });

  it('only the release cancels: pressing jump (CommenceJump) leaves the MoveTo running', () => {
    const r = rig();
    r.walk(0.5);
    r.cc.simulateKeyDown('Space');
    r.cac.update(0, r.cc);
    r.cac.update(0.3, r.cc);
    expect(r.cac.jumpCharging).toBe(true);
    expect(r.mgr.isMovingTo()).toBe(true);
  });

  it('control (unwired, the old behaviour): the MoveTo pauses in the air and walks on after landing', () => {
    const r = rig({ wired: false });
    r.walk(1);
    const y = r.s.pos.y;
    expect(r.jump()).not.toBeNull();
    expect(r.mgr.isMovingTo()).toBe(true);
    r.s.air = true;
    r.walk(1);
    expect(r.s.pos.y).toBe(y); // paused in the air
    r.land();
    r.walk(3);
    expect(r.s.pos.y).toBeGreaterThan(y + 3); // resumed toward the target
  });
});
