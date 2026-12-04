/**
 * The retail sticky a melee swing carries, for every object and our own character (PR #166).
 *
 * Owner report (2026-12-03): "Melee attacking an enemy allows you to attack despite not facing the enemy. Retail
 * will always face directly at the target, and follow it if it moves." ACE marks every swing StickToObject with
 * the swing's target (Player_Melee / Monster_Melee DoSwingMotion), and a charge MoveTo carries Sticky (0x80).
 * Retail reads the guid in MovementManager::unpack_movement @ 00524440 case 0 and sticks the object
 * (CPhysicsObj::stick_to_object @ 005127e0); MoveToManager::BeginNextNode @ 00529cb0 sticks a Sticky MoveTo on
 * arrival. StickyManager::adjust_offset @ 00555430 then snaps the heading onto the target and closes to a 0.3 m
 * gap each frame, until StickyManager::UseTime @ 00555610's 1 s timeout (set once, StickTo @ 00555710) or an
 * Action-class motion finishing (CMotionInterp::MotionDone @ 00527ec0). The web client read none of it.
 *
 * Drives the real parser, the real ServerObjectManager / RemotePhysics for a remote creature, the real
 * MoveToManager for the charge, and player/LocalSticky.ts for our own character.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as THREE from 'three';
import { parseMovementData } from '@ac/network';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { headingFromTo, headingOfQuat } from '../packages/renderer/src/world/Heading.js';
import { LocalPlayerSticky, applyStickStep, type LocalStickyHost } from '../packages/renderer/src/player/LocalSticky.js';
import { clearTargetOnTeleport } from '../packages/renderer/src/player/teleportTargetClear.js';
import { headingForYaw, yawForHeading } from '../packages/renderer/src/world/Heading.js';
import {
  MoveToManager, MoveFlag, defaultMovementParams, type MoveToHost,
} from '../packages/renderer/src/controllers/MoveToManager.js';
import {
  adjustMotion, applyInterpretedMotion, removeInterpretedMotion, readyMotion, HoldKey,
} from '../packages/renderer/src/world/RemoteMotion.js';
import type { SeqV3 } from '../packages/renderer/src/animation/SequenceFrame.js';

const STYLE = 0x8000003d;
const ME = 0x50000001;
const DRUDGE = 0x80000101;
const LB = 0xA9B40017; // outdoor
const BASE_X = 0xa9 * 192, BASE_Y = 0xb4 * 192;
const SWING = MotionCommand.SlashHigh; // Action class (0x10000000)

/**
 * A MovementType 0 MovementData, written the way ACE writes it (MovementData.cs / InterpretedMotionState.cs /
 * MovementInvalid.cs): [header: u16 u16 u8 + Align], type, flags, style, the state (bitfield, style, forward,
 * forward speed) + Align, then the sticky guid when flags has StickToObject. `base` is the blob's offset in the
 * message: ACE's Align pads to the message stream (an 0xF74C body starts at 10, after opcode, guid, instance).
 */
function swingMovement(opts: { sticky?: number; header?: boolean; base?: number; autonomous?: boolean; forward?: number } = {}): Uint8Array {
  const header = opts.header ?? true;
  const base = opts.base ?? 10;
  const bytes: number[] = [];
  const align = () => { while ((base + bytes.length) % 4 !== 0) bytes.push(0); };
  const u8 = (v: number) => bytes.push(v & 0xff);
  const u16 = (v: number) => bytes.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (v: number) => { const b = new Uint8Array(new Uint32Array([v >>> 0]).buffer); bytes.push(...b); };
  const f32 = (v: number) => { const b = new Uint8Array(new Float32Array([v]).buffer); bytes.push(...b); };
  if (header) { u16(1); u16(1); u8(opts.autonomous ? 1 : 0); align(); }
  u8(0); // MovementType.Invalid: an InterpretedMotionState
  u8(opts.sticky ? 1 : 0);
  u16(STYLE & 0xffff);
  u32(0x1 | 0x2 | 0x4); // CurrentStyle, ForwardCommand, ForwardSpeed; no commands list
  u16(STYLE & 0xffff);
  u16((opts.forward ?? SWING) & 0xffff);
  f32(1.25);
  align();
  if (opts.sticky) u32(opts.sticky);
  return new Uint8Array(bytes);
}

describe('MovementDataParser: the sticky guid of a swing (unpack_movement @ 00524440 case 0)', () => {
  it('an 0xF74C swing with StickToObject carries its target', () => {
    const p = parseMovementData(swingMovement({ sticky: DRUDGE }), true)!;
    expect(p.movementType).toBe(0);
    expect(p.forwardCommand).toBe(SWING & 0xffff);
    expect(p.stickyObject).toBe(DRUDGE);
  });
  it('the headerless CreateObject form, aligned to another base, carries it too', () => {
    for (const base of [0, 1, 2, 3]) {
      const p = parseMovementData(swingMovement({ sticky: DRUDGE, header: false, base }), false)!;
      expect(p.stickyObject).toBe(DRUDGE);
    }
  });
  it('without StickToObject there is no sticky object', () => {
    const p = parseMovementData(swingMovement(), true)!;
    expect(p.stickyObject ?? 0).toBe(0);
  });
  it('the flag with a tail outside 4-7 bytes reads nothing (0, never the bytes of something else)', () => {
    const whole = swingMovement({ sticky: DRUDGE });
    // 3 bytes left: a truncated guid.
    expect(parseMovementData(whole.subarray(0, whole.length - 1), true)!.stickyObject ?? 0).toBe(0);
    // 8 bytes left: more than a pad and a guid.
    const long = new Uint8Array(whole.length + 4); long.set(whole); long.set([0xde, 0xad, 0xbe, 0xef], whole.length);
    expect(parseMovementData(long, true)!.stickyObject ?? 0).toBe(0);
  });
  it('the flag on a non-type-0 movement (a TurnToObject) reads no sticky object', () => {
    const b = new Uint8Array(6 + 4 + 8 + 12 + 4);
    const v = new DataView(b.buffer);
    v.setUint8(6, 8); v.setUint8(7, 1); v.setUint16(8, 0x3d, true);
    v.setUint32(10, DRUDGE, true); v.setFloat32(14, 0, true);
    v.setUint32(18, 0x1ee0f, true); v.setFloat32(22, 1, true); v.setFloat32(26, 0, true);
    v.setUint32(30, ME, true);
    const p = parseMovementData(b, true)!;
    expect(p.movementType).toBe(8);
    expect(p.stickyObject ?? 0).toBe(0);
  });
});

// ─── The world: a creature and our character, through the real ServerObjectManager ───

function data(guid: number, x: number, y: number, headingRw = 1, headingRz = 0): CreateObjectData {
  return {
    guid, name: 'Drudge', weenieClassId: 7, itemType: 0x10, setupId: 0x02000001, motionTableId: 0,
    position: { landblock: LB, x, y, z: 10, rw: headingRw, rx: 0, ry: 0, rz: headingRz },
    iconId: 0, physicsState: PhysicsState.Gravity, objectDescFlags: 0, radarColor: 0, radarBehavior: 0, basePalette: 0,
    subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0, currentWieldedLocation: 0,
    parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0,
    useRadius: 0.6, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as CreateObjectData;
}

/** An animated entity whose motion manager records the actions it is given (and their MotionDone callbacks). */
function fakeAnimated() {
  const done: (() => void)[] = [];
  const mm = {
    activeMotionTable: null, currentStyleId: STYLE, isPlayingAction: false, isChangingStyle: false, motion: 0,
    setForwardMotion: (_k: number, _sp: number, onDone?: () => void) => { if (onDone) done.push(onDone); return true; },
    setStanceFromId: () => true, changeStyle: () => true,
    queueAction: (_k: number, _sp: number, onDone?: () => void) => { if (onDone) done.push(onDone); },
    playDeath: () => true, targetSubstate: 0, isDead: false, removeLinkAnimations: () => {},
  };
  return { entity: { motionManager: mm, update: () => {} }, done };
}

function rig(stickySwings = true) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager({ loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) } as any, {} as any, { add: () => {}, remove: () => {} } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = () => new THREE.Group();
  som.setPlayerGuid(ME);
  som.stickySwings = stickySwings; // main.ts: isDreamWeave()
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  const player = { x: BASE_X + 100, y: BASE_Y + 110 };
  som.localPlayerPosition = () => ({ x: player.x, z: player.y, y: 10, radius: 0.45, height: 1.8 });
  return { som, player };
}

/** The world's clock (performance.now, which the sticky's StickTo / UseTime read), advanced by `frames`. */
let clockMs = 1_000_000;
beforeEach(() => { clockMs = 1_000_000; vi.spyOn(performance, 'now').mockImplementation(() => clockMs); });
afterEach(() => { vi.restoreAllMocks(); });
const frames = (som: ServerObjectManager, seconds: number, dt = 1 / 60) => {
  for (let i = 0; i < Math.round(seconds / dt); i++) { clockMs += dt * 1000; som.updateAnimations(dt); }
};

describe('a remote creature sticks to the target of its own swing', () => {
  function drudgeSwinging() {
    const { som, player } = rig();
    // The drudge stands 2 m south of the player, facing north-east (45 deg off the player).
    const obj = som.createObject(data(DRUDGE, 100, 108, Math.cos(-Math.PI / 8), Math.sin(-Math.PI / 8)))!;
    const anim = fakeAnimated();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    som.registerAnimatedEntity(DRUDGE, anim.entity as any);
    frames(som, 0.1);
    const body = obj.physics!;
    expect(Math.abs(headingFromTo(body.pos, { x: player.x, y: player.y, z: 10 }) - headingOfQuat(body.orient))).toBeGreaterThan(30);
    som.handleMovementEvent({ guid: DRUDGE, movementData: swingMovement({ sticky: ME }) } as never);
    return { som, player, body, anim };
  }
  const bearing = (body: { pos: SeqV3 }, p: { x: number; y: number }) => headingFromTo(body.pos, { x: p.x, y: p.y, z: 10 });
  const off = (a: number, b: number) => Math.abs((((a - b) % 360) + 540) % 360 - 180);

  it('it snaps to face the player and closes to the 0.3 m gap', () => {
    const { som, player, body } = drudgeSwinging();
    expect(body.sticky.targetId).toBe(ME);
    frames(som, 0.2);
    expect(off(headingOfQuat(body.orient), bearing(body, player))).toBeLessThan(0.5);
    const gap = Math.hypot(body.pos.x - player.x, body.pos.y - player.y) - 0.5 - 0.45;
    expect(gap).toBeCloseTo(0.3, 2);
  });

  it('it follows the player for the swing, and lets go after 1 s (the timeout is set once)', () => {
    const { som, player, body } = drudgeSwinging();
    frames(som, 0.3);
    player.x += 1; // the player steps east
    frames(som, 0.3);
    expect(off(headingOfQuat(body.orient), bearing(body, player))).toBeLessThan(0.5);
    frames(som, 0.5); // past 1 s since the swing arrived
    expect(body.sticky.targetId).toBe(0);
    const h = headingOfQuat(body.orient);
    player.x -= 3;
    frames(som, 0.3);
    expect(headingOfQuat(body.orient)).toBeCloseTo(h, 4);
  });

  it("the swing finishing (CMotionInterp::MotionDone, an Action-class motion) unsticks it", () => {
    const { body, anim } = drudgeSwinging();
    expect(anim.done.length).toBeGreaterThan(0);
    expect(body.sticky.targetId).toBe(ME);
    for (const d of anim.done) d();
    expect(body.sticky.targetId).toBe(0);
  });

  it('outside DreamWeave (stickySwings off, the default) a creature does not stick', () => {
    const { som } = rig(false);
    const obj = som.createObject(data(DRUDGE, 100, 108))!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    som.registerAnimatedEntity(DRUDGE, fakeAnimated().entity as any);
    som.handleMovementEvent({ guid: DRUDGE, movementData: swingMovement({ sticky: ME }) } as never);
    expect(obj.physics!.sticky.targetId).toBe(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any).stickySwings).toBe(false);
  });

  it('a swing without the sticky flag does not stick', () => {
    const { som } = rig();
    const obj = som.createObject(data(DRUDGE, 100, 108))!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    som.registerAnimatedEntity(DRUDGE, fakeAnimated().entity as any);
    som.handleMovementEvent({ guid: DRUDGE, movementData: swingMovement() } as never);
    expect(obj.physics!.sticky.targetId).toBe(0);
  });
});

describe('our own character: the swing sticks it to its target (unpack_movement for the player)', () => {
  function local() {
    const { som } = rig();
    som.createObject(data(DRUDGE, 100, 112));
    const anim = fakeAnimated();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    som.registerAnimatedEntity(ME, anim.entity as any, true);
    const calls: string[] = [];
    som.onLocalPlayerUnstick = () => calls.push('unstick');
    som.onLocalPlayerStick = (id) => calls.push(`stick ${id.toString(16)}`);
    return { som, calls, anim };
  }

  it('a server swing first unsticks, then sticks the player to the swing target', () => {
    const { som, calls } = local();
    som.handleMovementEvent({ guid: ME, movementData: swingMovement({ sticky: DRUDGE }) } as never);
    expect(calls).toEqual(['unstick', `stick ${DRUDGE.toString(16)}`]);
  });

  it("an autonomous echo of the player's own movement neither unsticks nor sticks (SetObjectMovement @ 00509690)", () => {
    const { som, calls } = local();
    som.handleMovementEvent({ guid: ME, movementData: swingMovement({ sticky: DRUDGE, autonomous: true }) } as never);
    expect(calls).toEqual([]);
  });

  it('the swing finishing unsticks the player (MotionDone)', () => {
    const { som, calls, anim } = local();
    som.handleMovementEvent({ guid: ME, movementData: swingMovement({ sticky: DRUDGE }) } as never);
    expect(anim.done.length).toBeGreaterThan(0);
    calls.length = 0;
    for (const d of anim.done) d();
    expect(calls).toContain('unstick');
  });
});

// ─── player/LocalSticky.ts: the player's StickyManager ───

function player(opts: { heading?: number; maxSpeed?: number } = {}) {
  const w = {
    now: 0,
    pos: { x: 100, y: 100, z: 0 } as SeqV3,
    heading: opts.heading ?? 0,
    target: { pos: { x: 102, y: 100, z: 0 }, radius: 0.5 } as { pos: SeqV3; radius: number } | null,
    cancelled: 0,
  };
  const host: LocalStickyHost = {
    position: () => w.pos,
    heading: () => w.heading,
    radius: () => 0.5,
    maxSpeed: () => opts.maxSpeed ?? 10,
    target: (id) => (id === DRUDGE ? w.target : null),
    cancelMoveTo: () => { w.cancelled++; },
    now: () => w.now,
  };
  const ls = new LocalPlayerSticky(host);
  /**
   * One frame as main.ts runs it: applyStickStep turns the yaw and gives the slide (direction + speed), which an
   * uncollided stepMoveToMotion stand-in carries (yaw -> heading -> AC axes), then the timeout.
   */
  const frame = (dt = 1 / 60) => {
    w.now += dt;
    const s = ls.step(dt);
    if (s) {
      const m = applyStickStep(s, yawForHeading(w.heading), dt);
      w.heading = headingForYaw(m.yaw);
      const h = (headingForYaw(m.moveYaw) * Math.PI) / 180;
      w.pos = { x: w.pos.x + Math.sin(h) * m.speed * dt, y: w.pos.y + Math.cos(h) * m.speed * dt, z: w.pos.z };
    }
    ls.useTime();
    return s;
  };
  return { w, ls, frame };
}

describe('LocalPlayerSticky (StickyManager over our character)', () => {
  it('snaps the heading onto the target in one frame and closes to the 0.3 m gap', () => {
    const { w, ls, frame } = player({ heading: 0 }); // facing north, the target due east
    ls.stickToObject(DRUDGE);
    const s = frame()!;
    expect(s.turn).toBeCloseTo(90, 4);
    expect(w.heading).toBeCloseTo(90, 4);
    // 2 m apart, radii 0.5 + 0.5: the gap is 1 m; the step (5 x 10 m/s x 1/60 = 0.83 m) reaches 0.3 m at once.
    expect(w.pos.x - 100).toBeCloseTo(0.7, 4);
    expect(w.pos.y).toBeCloseTo(100, 4);
  });

  it('the slide is capped at 5 x max speed x dt', () => {
    const { w, ls, frame } = player({ maxSpeed: 1 });
    ls.stickToObject(DRUDGE);
    frame();
    expect(w.pos.x - 100).toBeCloseTo(5 / 60, 4);
  });

  it('follows a moving target for 1 s from the stick, then lets go (StickTo sets the timeout once)', () => {
    const { w, ls, frame } = player({ heading: 180 });
    ls.stickToObject(DRUDGE);
    for (let i = 0; i < 30; i++) frame();
    expect(w.heading).toBeCloseTo(90, 3);
    w.target!.pos = { x: w.pos.x, y: w.pos.y + 3, z: 0 }; // steps north of the player
    for (let i = 0; i < 6; i++) frame();
    expect(w.heading).toBeCloseTo(0, 3);
    for (let i = 0; i < 30; i++) frame(); // 1.1 s since the stick
    expect(ls.targetId).toBe(0);
    expect(w.cancelled).toBe(1); // UnStick cancels the MoveTo
    w.target!.pos = { x: w.pos.x + 3, y: w.pos.y, z: 0 };
    expect(frame()).toBeNull();
    expect(w.heading).toBeCloseTo(0, 3);
  });

  it('a new swing re-sticks for another second', () => {
    const { ls, frame } = player();
    ls.stickToObject(DRUDGE);
    for (let i = 0; i < 50; i++) frame();
    ls.stickToObject(DRUDGE);
    for (let i = 0; i < 30; i++) frame();
    expect(ls.targetId).toBe(DRUDGE);
  });

  it('an unknown target is ignored (stick_to_object @ 005127e0); unstick ends it', () => {
    const { w, ls, frame } = player();
    w.target = null;
    ls.stickToObject(DRUDGE);
    expect(ls.targetId).toBe(0);
    w.target = { pos: { x: 102, y: 100, z: 0 }, radius: 0.5 };
    ls.stickToObject(DRUDGE);
    ls.unstick();
    expect(ls.targetId).toBe(0);
    expect(frame()).toBeNull();
  });
});

describe('applyStickStep: one sticky step as the player yaw and a collided slide (main.ts)', () => {
  it('a clockwise turn grows the yaw by the same angle (yaw grows with the heading)', () => {
    const yaw = yawForHeading(10);
    const m = applyStickStep({ turn: 80, dx: 0, dy: 0 }, yaw, 1 / 60);
    expect(headingForYaw(m.yaw)).toBeCloseTo(90, 6);
    expect(m.speed).toBe(0);
  });
  it('the slide goes along the step: east step -> heading 90, speed = length / dt', () => {
    const m = applyStickStep({ turn: 0, dx: 0.5, dy: 0 }, yawForHeading(0), 0.05);
    expect(headingForYaw(m.moveYaw)).toBeCloseTo(90, 6);
    expect(m.speed).toBeCloseTo(10, 6);
    expect(headingForYaw(m.yaw)).toBeCloseTo(0, 6); // the slide does not turn the body
  });
  it('a target inside the 0.3 m gap pushes the player back, facing it', () => {
    const { w, ls } = player({ heading: 0 });
    w.target = { pos: { x: 101.1, y: 100, z: 0 }, radius: 0.5 }; // 1.1 m apart: a 0.1 m gap
    ls.stickToObject(DRUDGE);
    w.now += 1 / 60;
    const s = ls.step(1 / 60)!;
    const m = applyStickStep(s, yawForHeading(w.heading), 1 / 60);
    expect(headingForYaw(m.yaw)).toBeCloseTo(90, 4); // faces the target, east
    expect(headingForYaw(m.moveYaw)).toBeCloseTo(270, 4); // slides west, away from it
    expect(m.speed * (1 / 60)).toBeCloseTo(0.2, 4); // back to the 0.3 m gap
  });
  it('no dt, no slide', () => {
    expect(applyStickStep({ turn: 5, dx: 1, dy: 0 }, 0, 0).speed).toBe(0);
  });
});

describe('leaving the world ends the sticky (CMotionInterp::HandleExitWorld @ 00527f30)', () => {
  it('a server teleport unsticks the player (clearTargetOnTeleport)', () => {
    const { ls } = player();
    ls.stickToObject(DRUDGE);
    expect(ls.targetId).toBe(DRUDGE);
    clearTargetOnTeleport({
      clearCurrentTarget: () => {}, selectionLighting: { clear: () => {} }, hudState: { target: null },
      clearAutoAttackChain: () => {}, cancelMoveTo: () => {}, unstick: () => ls.unstick(),
    });
    expect(ls.targetId).toBe(0);
  });
});

describe('the charge: a Sticky MoveTo ends stuck to its target (MoveToManager::BeginNextNode @ 00529cb0)', () => {
  it('our MoveToManager hands the arrived charge to the player sticky, which then holds the facing', () => {
    const { w, ls, frame } = player({ heading: 180 });
    w.target = { pos: { x: 100, y: 104, z: 0 }, radius: 0.5 }; // 4 m north, the player faces south
    const st = readyMotion();
    let t = 0;
    const host: MoveToHost = {
      position: () => w.pos,
      heading: () => w.heading,
      setHeading: (h) => { w.heading = h; },
      radius: () => 0.5,
      height: () => 1.8,
      doMotion: (cmd, speed, hk) => { const a = adjustMotion(cmd, speed, hk, HoldKey.Run, 2); applyInterpretedMotion(st, a.motion, a.speed); return 0; },
      stopMotion: (cmd, speed, hk) => { removeInterpretedMotion(st, adjustMotion(cmd, speed, hk, HoldKey.Run, 2).motion); return 0; },
      stopCompletely: () => { Object.assign(st, readyMotion()); },
      motionsPending: () => false,
      hasContact: () => true,
      target: (id) => (id === DRUDGE && w.target ? { ...w.target, height: 1.8 } : null),
      stickTo: (id, radius) => ls.stickTo(id, radius),
      unstick: () => ls.unstick(),
      now: () => t,
    };
    const mgr = new MoveToManager(host);
    const flags = MoveFlag.CanWalk | MoveFlag.CanRun | MoveFlag.CanCharge | MoveFlag.MoveTowards | MoveFlag.UseSpheres
      | MoveFlag.UseFinalHeading | MoveFlag.Sticky;
    mgr.moveToObject(DRUDGE, { ...defaultMovementParams(), flags, distanceToObject: 0.6, failDistance: 15, speed: 1 });
    const dt = 1 / 60;
    for (let i = 0; i < 600 && mgr.isMovingTo(); i++) {
      mgr.useTime();
      if (st.turn) w.heading = (((w.heading + 1.5 * st.turnSpeed * dt * 180 / Math.PI) % 360) + 360) % 360;
      const v = st.forward === MotionCommand.RunForward ? 4 * st.forwardSpeed : st.forward === MotionCommand.WalkForward ? 3.12 * st.forwardSpeed : 0;
      const h = (w.heading * Math.PI) / 180;
      w.pos = { x: w.pos.x + Math.sin(h) * v * dt, y: w.pos.y + Math.cos(h) * v * dt, z: 0 };
      t += dt;
    }
    expect(mgr.isMovingTo()).toBe(false);
    expect(ls.targetId).toBe(DRUDGE);
    // The target sidesteps east after the arrival: the sticky turns the player onto it.
    w.target = { pos: { x: w.pos.x + 1.4, y: w.pos.y + 0.2, z: 0 }, radius: 0.5 };
    frame();
    expect(Math.abs(w.heading - headingFromTo(w.pos, w.target.pos))).toBeLessThan(0.5);
  });
});
