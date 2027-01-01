/**
 * BUG.remote-stays-dead-after-respawn (World Event video of 2027-01-01, 10:20-10:30): players who had died kept fighting
 * from the ground. Each cast or swing stood them up, and the moment it ended they were lying dead again.
 *
 * A player's respawn keeps the same object: ACE broadcasts Dead (Player_Death.cs), teleports the player to the
 * lifestone and sends their stand-up motion. Anyone with the lifestone in view never gets a DeleteObject or a new
 * CreateObject, so the next movement is the only thing that ends the death. Only our own character left the Dead state
 * on it; every other object kept MotionManager.isDead, and a finished action then returns to the Dead cycle.
 *
 * Retail has no dead latch: Dead is a substate like any other (the only special case in CMotionInterp::
 * DoInterpretedMotion @ 00528360 drops the playing links when Dead is asked for), and the next movement's forward
 * command replaces it (move_to_interpreted_state @ 005289c0). That is also how an NPC that plays dead gets up (ACE
 * EmoteManager: Dead, then Ready once the animation has run).
 *
 * Drives the real ServerObjectManager and MotionManager on a small synthetic human table (no DATs, so CI runs it).
 */
import { describe, it, expect } from 'vitest';
import type { Animation, MotionData, MotionTable } from '@ac/dat-parser';
import type { CreateObjectData } from '@ac/network';
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { makeSom } from './_harness/somFixture.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { MotionCommand, MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';

const NC = MotionStance.NonCombat;
const MAGIC = MotionStance.Magic;
const { Ready: READY, RunForward: RUN, Dead: DEAD, Wave: WAVE, TurnRight: TURN, Reload: RELOAD } = MotionCommand;
const key = MotionManager.compositeKey;
const wire = (m: number): number => m & 0xffff;
const GUID = 0x50000099;
const LB = 0xA9B40017;

/** One synthetic animation per node, told apart by id. */
const A = {
  READY: 0x03001001, RUN: 0x03001002, FALL: 0x03001003, DEAD: 0x03001004, WAVE: 0x03001005,
  DRAW: 0x03001006, MAGIC_READY: 0x03001007, MAGIC_WAVE: 0x03001008, READY_TO_RUN: 0x03001009, TURN: 0x0300100a, RELOAD: 0x0300100b,
};
const anim = (id: number, frames = 10): Animation => ({
  id, flags: 0, numParts: 1, numFrames: frames, posFrames: [],
  partFrames: Array.from({ length: frames }, (_, i) => ({ frames: [{ origin: { x: i, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }], hooks: [] })),
}) as unknown as Animation;
const md = (animId: number, framerate = 30, lowFrame = 0): MotionData =>
  ({ numAnims: 1, bitfield: 0, flags: 0, anims: [{ animId, lowFrame, highFrame: -1, framerate }] }) as unknown as MotionData;

/** As the human table: a link into Dead and none out of it, and no Dead cycle outside NonCombat. */
const table = (): MotionTable => ({
  defaultStyle: NC,
  styleDefaults: new Map<number, number>([[NC, READY], [MAGIC, READY]]),
  cycles: new Map<number, MotionData>([
    [key(NC, READY), md(A.READY)], [key(NC, RUN), md(A.RUN)], [key(NC, DEAD), md(A.DEAD, 0, 9)], [key(MAGIC, READY), md(A.MAGIC_READY)],
    [key(NC, RELOAD), md(A.RELOAD)],
    // Flag 0x2, as in the human table: a turn is a cycle of its own only from the style's default substate.
    [key(NC, TURN), { ...md(A.TURN), bitfield: 2, omega: { x: 0, y: 0, z: -1.5 } } as MotionData],
  ]),
  // ... and from any other substate (Dead, a run) it only adds its spin to what is playing.
  modifiers: new Map<number, MotionData>([[TURN & 0xfffff, { ...md(A.TURN), anims: [], omega: { x: 0, y: 0, z: -1.5 } } as MotionData]]),
  links: new Map<number, Map<number, MotionData>>([
    [key(NC, READY), new Map<number, MotionData>([[RUN, md(A.READY_TO_RUN)], [DEAD, md(A.FALL)], [WAVE, md(A.WAVE)], [MAGIC, md(A.DRAW)]])],
    [key(MAGIC, READY), new Map<number, MotionData>([[WAVE, md(A.MAGIC_WAVE)]])],
  ]),
}) as unknown as MotionTable;

/** An 0xF74C body: header, style, then the InterpretedMotionState flags, forward command and one-shot actions. */
function motion(o: { style?: number; fwd?: number; action?: number; stamp?: number } = {}): Uint8Array {
  const style = o.style ?? NC;
  const bytes: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  const push16 = (v: number) => bytes.push(v & 0xff, (v >> 8) & 0xff);
  push16(style);
  const flags = 0x1 | (o.fwd !== undefined ? 0x2 : 0) | (o.action !== undefined ? 1 << 7 : 0);
  bytes.push(...new Uint8Array(new Uint32Array([flags]).buffer));
  push16(style);
  if (o.fwd !== undefined) push16(o.fwd);
  if (o.action !== undefined) { push16(o.action); push16(o.stamp ?? 1); bytes.push(...new Uint8Array(new Float32Array([1]).buffer)); }
  while (bytes.length % 4 !== 0) bytes.push(0);
  return new Uint8Array(bytes);
}

/** An 0xF74C body of a TurnToHeading (type 9): header, style, then the turn's flags, speed and heading. */
function turnToHeading(heading: number, flags: number): Uint8Array {
  const b = new Uint8Array(6 + 4 + 12);
  const v = new DataView(b.buffer);
  v.setUint8(6, 9); v.setUint16(8, wire(NC), true);
  v.setUint32(10, flags, true); v.setFloat32(14, 1, true); v.setFloat32(18, heading, true);
  return b;
}

const PLAYER_FLAGS = ObjectDescriptionFlag.Player | ObjectDescriptionFlag.Attackable;

function createData(initialMotion?: unknown, objectDescFlags: number = PLAYER_FLAGS): CreateObjectData {
  return {
    guid: GUID, name: 'Another Player', weenieClassId: 1, itemType: 0x10, setupId: 0x02000001, motionTableId: 0,
    position: { landblock: LB, x: 100, y: 100, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, objectDescFlags, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6, initialMotion,
  } as unknown as CreateObjectData;
}

function rig(objectDescFlags: number = PLAYER_FLAGS) {
  const { som } = makeSom({ smr: { loadSetupModel: () => ({ radius: 0.5, height: 1.8, cylSpheres: [], spheres: [] }) }, numParts: 1 });
  som.setPlayerGuid(0x50000001);
  som.setTerrainCollision({ getHeightAt: () => 10 } as never);
  som.localPlayerPosition = () => ({ x: 0xa9 * 192 + 100, z: 0xb4 * 192 + 110, y: 10, radius: 0.45, height: 1.8 });
  som.createObject(createData(undefined, objectDescFlags));
  const entity = new AnimatedEntity({ getFileData: () => null } as never);
  const mm = entity.motionManager;
  mm.setMotionTable(table());
  const cache = (mm as unknown as { animationCache: Map<number, Animation> }).animationCache;
  for (const id of Object.values(A)) cache.set(id, anim(id));
  expect(mm.setStanceFromId(NC)).toBe(true);
  som.registerAnimatedEntity(GUID, entity);
  const send = (body: Uint8Array) => som.handleMovementEvent({ guid: GUID, movementData: body } as never);
  /** Run for `seconds` and give back the animations drawn, in order. */
  const play = (seconds: number): number[] => {
    const out: number[] = [];
    for (let t = 0; t < seconds; t += 1 / 60) {
      som.updateAnimations(1 / 60);
      const id = mm.animationPlayer.currentAnimation?.id ?? 0;
      if (out.at(-1) !== id) out.push(id);
    }
    return out;
  };
  const die = () => {
    send(motion({ fwd: DEAD }));
    expect(play(2)).toEqual([A.FALL, A.DEAD]);
    expect(som.isDying(GUID)).toBe(true);
  };
  return { som, mm, send, play, die };
}

describe('BUG.remote-stays-dead-after-respawn: another object leaves Dead on its next movement', () => {
  it('the server stand-up (peace stance, no forward command) puts a respawned player on their feet', () => {
    const { som, mm, send, play, die } = rig();
    die();
    send(motion());
    expect(play(1)).toEqual([A.READY]);
    expect(mm.isDead).toBe(false);
    expect(som.isDying(GUID)).toBe(false);
  });

  it('the report: after the respawn a one-shot action ends standing, not lying dead', () => {
    const { send, play, die } = rig();
    die();
    send(motion());
    send(motion({ action: WAVE }));
    expect(play(2)).toEqual([A.WAVE, A.READY]);
  });

  it('an action sent as the forward command ends standing too', () => {
    const { send, play, die } = rig();
    die();
    send(motion());
    send(motion({ fwd: WAVE }));
    expect(play(2)).toEqual([A.WAVE, A.READY]);
  });

  it('the stand-up was not seen (out of range then): the first action on its own is enough', () => {
    const forward = rig();
    forward.die();
    forward.send(motion({ fwd: WAVE }));
    expect(forward.play(2)).toEqual([A.WAVE, A.READY]);
    // What a later re-apply of the state (a landing) plays.
    expect(forward.som.getObject(GUID)!.motionState!.forward).toBe(READY);

    const listed = rig();
    listed.die();
    listed.send(motion({ action: WAVE }));
    expect(listed.play(2)).toEqual([A.WAVE, A.READY]);
  });

  it('a weapon drawn and used after the respawn ends in the combat idle', () => {
    const { send, play, die } = rig();
    die();
    send(motion({ style: MAGIC }));
    expect(play(1).at(-1)).toBe(A.MAGIC_READY);
    send(motion({ style: MAGIC, action: WAVE }));
    expect(play(2)).toEqual([A.MAGIC_WAVE, A.MAGIC_READY]);
  });

  it('a run after the respawn plays the run', () => {
    const { send, play, die } = rig();
    die();
    send(motion({ fwd: RUN }));
    expect(play(2)).toEqual([A.READY_TO_RUN, A.RUN]);
  });

  it('a CreateObject for the object we still hold, standing, puts it on its feet', () => {
    const { som, mm, play, die } = rig();
    die();
    som.createObject(createData({
      movementType: 0, styleIndex: wire(NC), forwardCommand: 0, sidestepCommand: 0, turnCommand: 0,
      forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [], autonomous: false,
    }));
    expect(play(1)).toEqual([A.READY]);
    expect(mm.isDead).toBe(false);
  });

  // With and without StopCompletely (0x10000), which by itself puts the object back on Ready before the turn.
  it.each([0x1ee0f, 0x0ee0f])('a server turn (flags %i, no interpreted state of its own) ends the death too', (flags) => {
    const { som, mm, send, play, die } = rig();
    die();
    send(turnToHeading(90, flags));
    expect(play(3)).toEqual([A.TURN, A.READY]);
    expect(mm.isDead).toBe(false);
    expect(som.isDying(GUID)).toBe(false);
  });

  it('a movement that arrives during the fall lets the fall finish, then stands', () => {
    const { send, play } = rig();
    send(motion({ fwd: DEAD }));
    expect(play(0.1)).toEqual([A.FALL]);
    send(motion());
    expect(play(2)).toEqual([A.FALL, A.READY]);
  });

  it('dying again after a respawn falls again and stays down', () => {
    const { som, send, play, die } = rig();
    die();
    send(motion());
    play(0.5);
    expect(som.isDying(GUID)).toBe(false);
    die();
    expect(play(3)).toEqual([A.DEAD]);
    expect(som.isDying(GUID)).toBe(true);
  });

  it('a re-sent Dead is no stand-up: the body stays down and does not fall twice', () => {
    const { som, send, play, die } = rig();
    die();
    send(motion({ fwd: DEAD }));
    expect(play(2)).toEqual([A.DEAD]);
    expect(som.isDying(GUID)).toBe(true);
  });

  it('a killed monster stays down: an archer shot while aiming still gets its queued Reload and Ready', () => {
    const { som, mm, send, play, die } = rig(ObjectDescriptionFlag.Attackable);
    die();
    send(motion({ fwd: RELOAD }));
    expect(play(0.5)).toEqual([A.DEAD]);
    send(motion({ fwd: READY }));
    expect(play(2)).toEqual([A.DEAD]);
    send(motion({ action: WAVE }));
    send(turnToHeading(90, 0x1ee0f));
    expect(play(2)).toEqual([A.DEAD]);
    expect(mm.isDead).toBe(true);
    expect(som.isDying(GUID)).toBe(true);
  });

  it('an NPC that plays dead (not attackable) gets up on the Ready that follows', () => {
    const { mm, send, play, die } = rig(0);
    die();
    send(motion({ fwd: READY }));
    expect(play(1)).toEqual([A.READY]);
    expect(mm.isDead).toBe(false);
  });
});
