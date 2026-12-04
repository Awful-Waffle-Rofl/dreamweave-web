/**
 * DreamWeave: BUG.remote-correction-walks-through-bodies (owner report 2026-12-03, "Enemies running towards you
 * seem to rubberband, and occasionally walk through each other or the character. This allowed me to attack from
 * visually being inside the enemy").
 *
 * A position correction's InterpolationManager step was never collided, so a creature unstuck by its attack
 * (any MovementEvent unsticks) was dragged to the server's spot for it: the server places a chaser against its
 * stale view of our character (our last AutonomousPosition, at most one a second while we move, plus the
 * network delay), which after we run at it and stop is where we now stand. The chase replay below runs the real
 * ServerObjectManager twice: as the "server" (its local player is the server's view of us) and as our client
 * (its local player is where we truly are), with positions every 0.2 s and an attack MovementEvent every 1.5 s
 * once the server's copy is sticky, as ACE's Monster_Navigation / Monster_Tick send them.
 *
 * Measured on the replay, wire off (the pre-fix client) vs on: the chaser ended 0.91 m deep in our body sphere
 * pair (its centre 3 mm from ours) for the rest of the run; with the rule it stops at contact, never jumps, and
 * every chase that never pressed into us moves frame for frame as before.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { MoveFlag, MoveType } from '../packages/renderer/src/controllers/MoveToManager.js';
import { identityFrame, type SequenceFrame } from '../packages/renderer/src/animation/SequenceFrame.js';
import {
  clampMoveToBodies, placeBesideBodies, wireRemoteBodyContact, type ContactBody, type ContactMover,
} from '../packages/renderer/src/dreamweave/world/remoteBodyContact.js';

// -- The geometry --

const MOVER: ContactMover = { radius: 0.436, z: 0, height: 1.5 };
const BODY: ContactBody = { x: 0, y: 0, z: 0, radius: 0.48, height: 1.8 };
const R = MOVER.radius + BODY.radius;

describe('clampMoveToBodies: a move does not go into a body', () => {
  it('a head-on move stops at contact', () => {
    const r = clampMoveToBodies({ x: 0, y: -2 }, { x: 0, y: 0.5 }, MOVER, [BODY]);
    expect(r.blocked).toBe(true);
    expect(r.x).toBeCloseTo(0, 9);
    expect(r.y).toBeCloseTo(-R, 9);
  });

  it('a glancing move slides along the body and keeps its tangential part', () => {
    const r = clampMoveToBodies({ x: -0.5, y: -1.5 }, { x: 0.5, y: 0 }, MOVER, [BODY]);
    expect(r.blocked).toBe(true);
    expect(Math.hypot(r.x, r.y)).toBeGreaterThanOrEqual(R - 1e-9);
    expect(r.x).toBeGreaterThan(-0.5);
  });

  it('a move that misses the body, or passes above it, is unchanged', () => {
    expect(clampMoveToBodies({ x: 2, y: -2 }, { x: 2, y: 2 }, MOVER, [BODY])).toEqual({ x: 2, y: 2, blocked: false });
    const above: ContactMover = { ...MOVER, z: 2 };
    expect(clampMoveToBodies({ x: 0, y: -2 }, { x: 0, y: 2 }, above, [BODY])).toEqual({ x: 0, y: 2, blocked: false });
  });

  it('a body it already overlaps: it may not go deeper or across, but may move along or out', () => {
    const deeper = clampMoveToBodies({ x: 0, y: -0.5 }, { x: 0, y: -0.2 }, MOVER, [BODY]);
    expect(deeper.blocked).toBe(true);
    expect(Math.hypot(deeper.x, deeper.y)).toBeCloseTo(0.5, 9);
    const across = clampMoveToBodies({ x: 0, y: -0.1 }, { x: 0, y: 0.1 }, MOVER, [BODY]);
    expect(across.y).toBeLessThan(0);
    const along = clampMoveToBodies({ x: 0, y: -0.5 }, { x: 0.1, y: -0.45 }, MOVER, [BODY]);
    expect(along.x).toBeGreaterThan(0.05);
    expect(Math.hypot(along.x, along.y)).toBeGreaterThanOrEqual(0.5 - 1e-9);
    expect(clampMoveToBodies({ x: 0, y: -0.5 }, { x: 0, y: -0.8 }, MOVER, [BODY])).toEqual({ x: 0, y: -0.8, blocked: false });
  });

  it('a long step cannot tunnel through a body', () => {
    const r = clampMoveToBodies({ x: 0, y: -2 }, { x: 0, y: 2 }, MOVER, [BODY]);
    expect(r.y).toBeCloseTo(-R, 9);
  });
});

describe('placeBesideBodies: a blip lands beside a body, on the mover\'s side', () => {
  it('a target inside the body lands on the surface facing the mover, even past the body\'s centre', () => {
    const r = placeBesideBodies({ x: 0, y: 0.3 }, { x: 0, y: -1 }, MOVER, [BODY]);
    expect(r.moved).toBe(true);
    expect(r.x).toBeCloseTo(0, 9);
    expect(r.y).toBeLessThan(-R + 1e-9);
    expect(r.y).toBeGreaterThan(-R - 0.05);
  });

  it('from inside the body, a target past its centre lands on the mover\'s side', () => {
    const r = placeBesideBodies({ x: 0, y: 0.3 }, { x: 0, y: -0.5 }, MOVER, [BODY]);
    expect(r.moved).toBe(true);
    expect(r.y).toBeLessThan(-R + 1e-9);
  });

  it('a target beyond the body is not reached through it', () => {
    const r = placeBesideBodies({ x: 0, y: 2.3 }, { x: 0, y: -1 }, MOVER, [BODY]);
    expect(r.moved).toBe(true);
    expect(r.y).toBeLessThan(-R + 1e-9);
  });

  it('a clear target with a clear path is unchanged', () => {
    expect(placeBesideBodies({ x: 3, y: 1 }, { x: 3, y: -1 }, MOVER, [BODY])).toEqual({ x: 3, y: 1, moved: false });
  });
});

// -- RemotePhysicsObject: where the hooks are taken --

describe('RemotePhysicsObject: an interpolated step and its blip go through `bodies`', () => {
  const CELL = 0xa9b40017;
  const flat: RemotePhysicsEnv = { terrainHeight: () => 0 };
  const make = () => {
    const body = new RemotePhysicsObject({ position: { cell: CELL, pos: { x: 50, y: 0, z: 0 }, orient: { w: 1, x: 0, y: 0, z: 0 } }, state: PhysicsState.Gravity });
    body.motion = { ...body.motion, adjustedMaxSpeed: () => 6, maxSpeed: () => 6 };
    // A wall of a body at y = 1 (centre y 1 + R): nothing passes y = 1.
    const calls = { clamp: 0, place: 0 };
    body.bodies = {
      clampMove: (_from, to) => { calls.clamp++; return to.y > 1 ? { x: to.x, y: 1 } : null; },
      place: (at) => { calls.place++; return at.y > 1 ? { x: at.x, y: 1 } : null; },
    };
    return { body, calls };
  };

  it('an interpolated step is clamped', () => {
    const { body, calls } = make();
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 3, z: 0 }, orient: body.orient, contact: true, positionTs: 2 }, 10);
    for (let i = 0; i < 4; i++) body.update(1 / 60, identityFrame(), flat, i / 60);
    expect(calls.clamp).toBeGreaterThan(0);
    expect(body.pos.y).toBeLessThanOrEqual(1);
  });

  it('a node it cannot reach fails and blips with a sliding placement (InterpolationManager::UseTime)', () => {
    const { body, calls } = make();
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 3, z: 0 }, orient: body.orient, contact: true, positionTs: 2 }, 10);
    let t = 0;
    for (let i = 0; i < 30 && body.interp.isInterpolating(); i++) { t += 1 / 60; body.update(1 / 60, identityFrame(), flat, t); }
    expect(body.interp.isInterpolating()).toBe(false);
    expect(calls.place).toBe(1);
    expect(body.pos.y).toBe(1);
  });

  it('a snap (far from us) and a teleport are not placements: the server\'s spot stands', () => {
    const { body, calls } = make();
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 3, z: 0 }, orient: body.orient, contact: true, positionTs: 2 }, 500);
    expect(body.pos.y).toBe(3);
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 5, z: 0 }, orient: body.orient, contact: true, positionTs: 3, teleportTs: 2 }, 10);
    body.stamps.teleport = 2;
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 6, z: 0 }, orient: body.orient, contact: true, positionTs: 4, teleportTs: 3 }, 10);
    expect(body.pos.y).toBe(6);
    expect(calls.place).toBe(0);
  });
});

// -- The chase replay through ServerObjectManager --

const GROUND = 10;
const LB = 0xa9b40017;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const ME = 0x50000001;
/** The Drudge Slinker's Setup 0x020007DD (end of retail portal.dat), as tests/verify-remote-creature-obstacle-collision.ts. */
const DRUDGE_SETUP = {
  radius: 0.6165971159934998, height: 1.5295000076293945, stepUpHeight: 0.6218000054359436, stepDownHeight: 1.399999976158142,
  spheres: [{ origin: { x: 0, y: 0, z: 0.4325000047683716 }, radius: 0.4359999895095825 }, { origin: { x: 0, y: 0, z: 1.090000033378601 }, radius: 0.4359999895095825 }],
};
/** Our character's body spheres (the human Setup 0x02000001: r 0.48 at z 0.475 and 1.35). */
const ME_R = 0.48;
const CONTACT = DRUDGE_SETUP.spheres[0].radius + ME_R;

function rig(player: () => { x: number; y: number }): ServerObjectManager {
  const t = new TerrainCollision();
  t.setLandblock(0xa9, 0xb4, { heights: new Array(81).fill(GROUND), blockX: 0xa9, blockY: 0xb4 });
  const w = new WaterMap();
  w.setLandblock(0xa9, 0xb4, new Array(256).fill(1));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager({ loadSetupModel: () => ({ ...DRUDGE_SETUP, cylSpheres: [] }) } as any, {} as any, { add: () => {}, remove: () => {} } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = () => new THREE.Group();
  som.setPlayerGuid(ME);
  som.setTerrainCollision(t as never);
  som.localPlayerPosition = () => {
    const p = player();
    return { x: p.x, z: p.y, y: GROUND, radius: ME_R, height: 1.8, bodySpheres: { radius: ME_R, heights: [0.475, 1.35] } };
  };
  som.objectPhysics = () => ({
    parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: DRUDGE_SETUP.spheres, sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 },
  });
  som.remoteTransitionWorld = { outdoor: new DungeonCollision(), dungeon: null, terrain: t, water: w, waterDepthAt: () => 0 };
  return som;
}

/** A creature (or with `player`, another player's character) whose sequence runs / turns as its motion state says. */
function spawn(som: ServerObjectManager, guid: number, x: number, y: number, opts: { player?: boolean } = {}): ServerObject {
  som.createObject({
    guid, name: opts.player ? 'Someone' : 'Drudge Slinker', weenieClassId: opts.player ? 1 : 193, itemType: 0x10,
    setupId: 0x020007dd, motionTableId: 0, objectDescriptionFlags: opts.player ? ObjectDescriptionFlag.Player : 0,
    position: { landblock: LB, x, y, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
    subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
  } as unknown as CreateObjectData);
  const obj = som.getObject(guid)!;
  if (opts.player) obj.objectDescFlags |= ObjectDescriptionFlag.Player;
  const mm = {
    activeMotionTable: null, currentStyleId: 0x8000003c, isPlayingAction: false, isChangingStyle: false, isDead: false,
    setForwardMotion: () => {}, removeLinkAnimations: () => {}, getPartTransforms: () => null,
  };
  som.registerAnimatedEntity(guid, {
    motionManager: mm,
    update: (dt: number, motion?: { frame: SequenceFrame }) => {
      if (!motion) return;
      const st = obj.motionState!;
      // RunForward's root motion: run_anim_speed 4 m/s x speed (adjust_motion's run rate).
      const v = st.forward === MotionCommand.RunForward ? 4 * st.forwardSpeed : st.forward === MotionCommand.WalkForward ? 3.12 * st.forwardSpeed : 0;
      motion.frame.origin = { x: 0, y: v * dt, z: 0 };
      if (st.turn === MotionCommand.TurnRight) {
        const a = -1.5 * st.turnSpeed * dt;
        motion.frame.orientation = { w: Math.cos(a / 2), x: 0, y: 0, z: Math.sin(a / 2) };
      }
    },
  } as never);
  return obj;
}

/** ACE's monster chase MoveToObject (Creature_Navigation.GetMoveToMotion: CanCharge | FailWalk | UseFinalHeading | Sticky | MoveAway). */
function moveToObject(som: ServerObjectManager, guid: number) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = som as any;
  s.applyParsedMotion(guid, s.animatedObjects.get(guid), {
    movementType: MoveType.MoveToObject, styleIndex: 0, autonomous: false,
    forwardCommand: 0, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [],
    moveTo: {
      target: ME, cellId: LB, origin: { x: 0, y: 0, z: GROUND },
      flags: 0x1ee0f | MoveFlag.CanCharge | MoveFlag.FailWalk | MoveFlag.UseFinalHeading | MoveFlag.Sticky | MoveFlag.MoveAway,
      distanceToObject: 0.6, minDistance: 0, failDistance: 3.4028235e38, speed: 1, walkRunThreshold: 1, desiredHeading: 0, runRate: 1.5,
    },
  }, true);
}

interface Chase {
  /** Where we truly are at time t (AC global x / y). */
  player: (t: number) => { x: number; y: number };
  /** The server's copy attacks once sticky (each attack is a MovementEvent: the client cancels the MoveTo and unsticks). */
  attacks: boolean;
  /** The server steps its monsters as ACE does: one Monster_Tick each 0.2 s (two 0.1 s quanta). */
  coarse?: boolean;
  chasers?: { x: number; y: number }[];
  secs?: number;
  rule: boolean;
}

interface ChaseResult {
  /** Least gap between a chaser's sphere and ours over the run (negative = inside). */
  minGap: number;
  /** Frames a chaser's sphere was more than 5 cm inside ours. */
  overlapFrames: number;
  /** Largest single-frame move of a chaser (a blip shows as a jump). */
  maxFrameMove: number;
  /** Least gap between two chasers' spheres. */
  minPairGap: number;
  /** Every chaser's position each frame. */
  path: { x: number; y: number }[][];
}

const LATENCY = 0.12;

function chase(c: Chase): ChaseResult {
  const dt = 1 / 60;
  let now = 0;
  // The server learns where we are from our AutonomousPosition: one a second while we move
  // (MovementSync TIME_BETWEEN_POSITION_EVENTS_MS), arriving LATENCY later.
  let reported = c.player(0), lastReport = 0, serverView = c.player(0);
  const reports: { at: number; p: { x: number; y: number } }[] = [];
  const client = rig(() => c.player(now));
  const server = rig(() => serverView);
  wireRemoteBodyContact(c.rule, client);
  const starts = c.chasers ?? [{ x: 50, y: 30 }];
  const ids = starts.map((_, i) => 0x80000a1c + i);
  const sObjs = starts.map((s, i) => spawn(server, ids[i], s.x, s.y));
  const cObjs = starts.map((s, i) => spawn(client, ids[i], s.x, s.y));
  ids.forEach((id) => moveToObject(server, id));
  const queue: { at: number; fn: () => void }[] = ids.map((id) => ({ at: LATENCY, fn: () => moveToObject(client, id) }));
  const nextAttack = ids.map(() => Infinity);
  let nextSend = 0.2, nextTick = 0.2, seq = 2;
  const res: ChaseResult = { minGap: Infinity, overlapFrames: 0, maxFrameMove: 0, minPairGap: Infinity, path: ids.map(() => []) };
  const prev = cObjs.map((o) => ({ ...o.physics!.pos }));
  for (let i = 0; i < (c.secs ?? 8) * 60; i++) {
    now += dt;
    const truth = c.player(now);
    if (now - lastReport >= 1 && Math.hypot(truth.x - reported.x, truth.y - reported.y) > 1e-3) {
      reported = truth; lastReport = now; reports.push({ at: now + LATENCY, p: { ...truth } });
    }
    while (reports.length && reports[0].at <= now) serverView = reports.shift()!.p;
    for (let k = 0; k < queue.length;) {
      if (queue[k].at <= now) { const f = queue[k].fn; queue.splice(k, 1); f(); } else k++;
    }
    if (!c.coarse) server.updateAnimations(dt);
    else if (now + 1e-9 >= nextTick) { nextTick += 0.2; server.updateAnimations(0.1); server.updateAnimations(0.1); }
    sObjs.forEach((sObj, j) => {
      if (c.attacks && sObj.physics!.sticky.targetId !== 0 && nextAttack[j] === Infinity) nextAttack[j] = now + 0.3;
      if (now >= nextAttack[j]) {
        nextAttack[j] = now + 1.5;
        queue.push({ at: now + LATENCY, fn: () => { cObjs[j].moveTo?.cancelMoveTo(); cObjs[j].physics?.sticky.unStick(); } });
      }
    });
    if (now >= nextSend) {
      nextSend += 0.2;
      sObjs.forEach((sObj, j) => {
        const p = { ...sObj.physics!.pos }, o = { ...sObj.physics!.orient }, s = ++seq;
        queue.push({ at: now + LATENCY, fn: () => client.updatePosition({
          guid: ids[j], landblock: LB, x: p.x - OX, y: p.y - OY, z: p.z, rw: o.w, rx: o.x, ry: o.y, rz: o.z,
          flags: 0x4, positionSequence: s, teleportSequence: 1,
        } as never) });
      });
    }
    client.updateAnimations(dt);
    cObjs.forEach((o, j) => {
      const p = o.physics!.pos;
      res.path[j].push({ x: p.x, y: p.y });
      res.maxFrameMove = Math.max(res.maxFrameMove, Math.hypot(p.x - prev[j].x, p.y - prev[j].y));
      prev[j] = { ...p };
      const gap = Math.hypot(truth.x - p.x, truth.y - p.y) - CONTACT;
      res.minGap = Math.min(res.minGap, gap);
      if (gap < -0.05) res.overlapFrames++;
    });
    for (let a = 0; a < cObjs.length; a++) {
      for (let b = a + 1; b < cObjs.length; b++) {
        const pa = cObjs[a].physics!.pos, pb = cObjs[b].physics!.pos;
        res.minPairGap = Math.min(res.minPairGap, Math.hypot(pa.x - pb.x, pa.y - pb.y) - 2 * DRUDGE_SETUP.spheres[0].radius);
      }
    }
  }
  return res;
}

const P0 = { x: OX + 50, y: OY + 50 };
/** We run 4 m/s at the creature for 2.5 s and stop (10 m on); the server's view of us trails by up to 1.1 s. */
const runAtAndStop = (t: number) => ({ x: P0.x, y: P0.y - 4 * Math.min(t, 2.5) });
const PACK = [{ x: 50, y: 30 }, { x: 51.5, y: 29 }, { x: 48.5, y: 29.5 }];

describe('the chase replay: a chaser unstuck by its attack is not dragged into us', () => {
  it('pre-fix (rule off): the correction drags it into our body and it stays there', () => {
    const r = chase({ player: runAtAndStop, attacks: true, rule: false });
    // Measured: -0.913 m (its centre 3 mm from ours) for 296 of the last frames.
    expect(r.minGap).toBeLessThan(-0.8);
    expect(r.overlapFrames).toBeGreaterThan(200);
  });

  for (const coarse of [false, true]) {
    it(`rule on${coarse ? ', ACE-stepped server' : ''}: it stops at our body, never inside, and never jumps`, () => {
      const off = chase({ player: runAtAndStop, attacks: true, coarse, rule: false });
      expect(off.minGap).toBeLessThan(-0.8);
      const on = chase({ player: runAtAndStop, attacks: true, coarse, rule: true });
      expect(on.minGap).toBeGreaterThan(-0.01);
      expect(on.overlapFrames).toBe(0);
      // No frame moves farther than the pre-fix run's own largest (a sticky step, 0.20 / 0.27 m): a blip through
      // us (1.8 - 2.3 m before placeBesideBodies kept it on our side) would.
      expect(on.maxFrameMove).toBeLessThanOrEqual(off.maxFrameMove + 1e-9);
    });
  }

  it('a pack of three: none is dragged into us, and they do not overlap each other', () => {
    const off = chase({ player: runAtAndStop, attacks: true, chasers: PACK, rule: false });
    expect(off.overlapFrames).toBeGreaterThan(200);
    const on = chase({ player: runAtAndStop, attacks: true, chasers: PACK, rule: true });
    expect(on.minGap).toBeGreaterThan(-0.01);
    expect(on.overlapFrames).toBe(0);
    expect(on.minPairGap).toBeGreaterThan(0);
    expect(on.maxFrameMove).toBeLessThanOrEqual(off.maxFrameMove + 1e-9);
  });
});

describe('the chase replay: chases that never press into us move exactly as before', () => {
  const cases: [string, Chase['player'], boolean][] = [
    ['we stand', () => P0, true],
    ['we run at it and stop, no attacks', runAtAndStop, false],
    ['we backpedal at 2 m/s', (t) => ({ x: P0.x, y: P0.y + 2 * Math.min(t, 6) }), true],
    ['we strafe at 3 m/s', (t) => ({ x: P0.x + 3 * Math.min(t, 6), y: P0.y }), true],
    ['we kite in a 6 m circle', (t) => ({ x: P0.x + 6 * Math.sin(t * 0.6), y: P0.y - 12 + 6 * Math.cos(t * 0.6) }), true],
  ];
  for (const [name, player, attacks] of cases) {
    it(name, () => {
      const off = chase({ player, attacks, rule: false });
      const on = chase({ player, attacks, rule: true });
      expect(on.path).toEqual(off.path);
    });
  }
});

describe('scope: what the rule leaves alone', () => {
  /**
   * Another body interpolating toward a spot behind an obstacle at (50, 50) - us, or with `creatureInTheWay` a
   * standing creature (we stand well clear) - its node arriving while it stands 3 m off.
   */
  const pushThrough = (opts: { player?: boolean; ethereal?: boolean; creatureInTheWay?: boolean }) => {
    const me = opts.creatureInTheWay ? { x: OX + 80, y: OY + 50 } : { x: OX + 50, y: OY + 50 };
    const som = rig(() => me);
    wireRemoteBodyContact(true, som);
    if (opts.creatureInTheWay) spawn(som, 0x80000b0f, 50, 50);
    const obj = spawn(som, 0x80000b01, 50, 47, { player: opts.player });
    if (opts.ethereal) obj.physics!.setState(obj.physics!.state | PhysicsState.Ethereal);
    som.updatePosition({ guid: obj.guid, landblock: LB, x: 50, y: 51.5, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0, flags: 0x4, positionSequence: 5, teleportSequence: 1 } as never);
    for (let i = 0; i < 60; i++) som.updateAnimations(1 / 60);
    return obj.physics!.pos.y - OY;
  };

  it('a creature is held at our body, and at another creature', () => {
    expect(pushThrough({})).toBeLessThan(50 - CONTACT + 0.02);
    expect(pushThrough({ creatureInTheWay: true })).toBeLessThan(50 - 2 * DRUDGE_SETUP.spheres[0].radius + 0.02);
  });

  it('another player\'s correction is unchanged (its own client moves it), even through a creature', () => {
    expect(pushThrough({ player: true, creatureInTheWay: true })).toBeCloseTo(51.5, 2);
  });

  it('an Ethereal creature passes (FindObjCollisions: an Ethereal mover passes every non-Static object)', () => {
    expect(pushThrough({ ethereal: true })).toBeCloseTo(51.5, 2);
  });

  it('the upstream edition (rule not wired) is unchanged', () => {
    const me = { x: OX + 50, y: OY + 50 };
    const som = rig(() => me);
    const obj = spawn(som, 0x80000b02, 50, 47);
    som.updatePosition({ guid: obj.guid, landblock: LB, x: 50, y: 51.5, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0, flags: 0x4, positionSequence: 5, teleportSequence: 1 } as never);
    for (let i = 0; i < 60; i++) som.updateAnimations(1 / 60);
    expect(obj.physics!.pos.y - OY).toBeCloseTo(51.5, 2);
  });
});
