/**
 * DreamWeave: remote position corrections follow retail (dreamweave/world/remoteCorrection.ts,
 * BUG.remote-correction-walks-through-bodies). Owner report (2026-12-03): "Enemies running towards you seem to
 * rubberband, and occasionally walk through each other or the character. This allowed me to attack from
 * visually being inside the enemy."
 *
 * Pinned here: an interpolated step goes through the transition like any other offset (UpdateObjectInternal
 * @ 005156b0), so a correction never drags a creature into us or another creature; a blip lands on the server's
 * spot when it is free - through us if that is where the server put it - else on the first free ring spot
 * around it (find_placement_pos @ 0050ba50); a blip with nowhere to land is tried again next frame
 * (InterpolationManager::UseTime @ 00555f20). Whom it collides with is FindObjCollisions @ 0050f050.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { landCellAt, RemotePhysicsObject, type PhysPosition, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { moverBlockedBy } from '../packages/renderer/src/world/RemoteTransition.js';
import { blocksLocalPlayer } from '../packages/renderer/src/world/CreatureCollision.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { MoveFlag, MoveType } from '../packages/renderer/src/controllers/MoveToManager.js';
import { identityFrame, type SequenceFrame } from '../packages/renderer/src/animation/SequenceFrame.js';
import { placeCorrection, placementOffsets, wireRemoteCorrection } from '../packages/renderer/src/dreamweave/world/remoteCorrection.js';


// -- The placement search (find_placement_pos @ 0050ba50) --

describe('placementOffsets: retail\'s rings around the server\'s spot', () => {
  it('a 0.436 m sphere searches as 0.48: 9 rings 4/9 m apart, 6 headings on the first from heading 0 (+y), 270 in all', () => {
    const o = placementOffsets(0.436);
    const spacing = 4 / 9;
    expect(o.length).toBe(6 + 12 + 18 + 24 + 30 + 36 + 42 + 48 + 54);
    expect(o[0].dx).toBeCloseTo(0, 9);
    expect(o[0].dy).toBeCloseTo(spacing, 9);
    expect(o[1].dx).toBeCloseTo(spacing * Math.sin(Math.PI / 3), 9);
    expect(o[1].dy).toBeCloseTo(spacing * Math.cos(Math.PI / 3), 9);
    expect(Math.hypot(o[6].dx, o[6].dy)).toBeCloseTo(2 * spacing, 9);
    expect(Math.hypot(o[o.length - 1].dx, o[o.length - 1].dy)).toBeCloseTo(4, 9);
  });

  it('a sphere under 0.125 m keeps its radius and reaches 2 m', () => {
    const o = placementOffsets(0.1);
    // 4 / 0.1 / 2 = 20 rings, 0.1 m apart; the first holds 2 * ceil(0.1 / 0.1 * 3.1416) = 8 headings.
    expect(Math.hypot(o[0].dx, o[0].dy)).toBeCloseTo(0.1, 9);
    expect(o.slice(0, 9).filter((v) => Math.abs(Math.hypot(v.dx, v.dy) - 0.1) < 1e-9).length).toBe(8);
    expect(Math.hypot(o[o.length - 1].dx, o[o.length - 1].dy)).toBeCloseTo(2, 9);
  });
});

// -- RemotePhysicsObject: where the hooks are taken --

describe('RemotePhysicsObject: an interpolated step goes through the transition, and a blip through `place`', () => {
  const CELL = 0xa9b40017;
  const flat: RemotePhysicsEnv = { terrainHeight: () => 0 };
  /** A wall at y = 1 for the transition; `place` answers as `placeAt` says (null = no valid position). */
  const make = (opts: { corrections: boolean; placeAt?: (at: PhysPosition, call: number) => PhysPosition | null }) => {
    const body = new RemotePhysicsObject({ position: { cell: CELL, pos: { x: 50, y: 0, z: 0 }, orient: { w: 1, x: 0, y: 0, z: 0 } }, state: PhysicsState.Gravity });
    body.motion = { ...body.motion, adjustedMaxSpeed: () => 6, maxSpeed: () => 6 };
    const calls = { transition: 0, place: 0 };
    body.transition = (to) => {
      calls.transition++;
      return to.y > 1 ? { x: to.x, y: 1, groundZ: null, onTerrain: false, blocked: true } : { x: to.x, y: to.y, groundZ: null, onTerrain: false, blocked: false };
    };
    if (opts.corrections) body.corrections = { place: (at) => (opts.placeAt ? opts.placeAt(at, calls.place++) : (calls.place++, at)) };
    return { body, calls };
  };
  const run = (body: RemotePhysicsObject, frames: number, t0 = 0) => {
    for (let i = 0; i < frames; i++) body.update(1 / 60, identityFrame(), flat, t0 + i / 60);
  };

  it('with the rule an interpolated step is collided: held at the wall', () => {
    const { body, calls } = make({ corrections: true });
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 3, z: 0 }, orient: body.orient, contact: true, positionTs: 2 }, 10);
    // (Its node fails from the 5th frame on and it blips on the 10th: look before that.)
    run(body, 8);
    expect(calls.transition).toBeGreaterThan(0);
    expect(body.pos.y).toBeLessThanOrEqual(1);
  });

  it('without it (upstream) the interpolated step is not collided', () => {
    const { body, calls } = make({ corrections: false });
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 3, z: 0 }, orient: body.orient, contact: true, positionTs: 2 }, 10);
    run(body, 8);
    expect(calls.transition).toBe(0);
    expect(body.pos.y).toBeGreaterThan(1);
  });

  it('a blip with no valid position stays put and is tried again each frame until one is found', () => {
    // No valid position for the first 3 tries, then the server's spot. (Its one node failed and left the queue,
    // so the blip is to blipto_position: UseTime @ 00555f20 returns on a failed SetPositionSimple either way,
    // fail count kept, and only a placed blip StopInterpolating.)
    const { body, calls } = make({ corrections: true, placeAt: (at, n) => (n < 3 ? null : at) });
    body.receivePosition({ cell: CELL, pos: { x: 50, y: 3, z: 0 }, orient: body.orient, contact: true, positionTs: 2 }, 10);
    let t = 0;
    const frame = () => { t += 1 / 60; body.update(1 / 60, identityFrame(), flat, t); };
    for (let i = 0; i < 120 && calls.place === 0; i++) frame();
    expect(calls.place).toBe(1);
    expect(body.pos.y).toBeLessThanOrEqual(1);
    frame(); frame();
    expect(calls.place).toBe(3);
    expect(body.pos.y).toBeLessThanOrEqual(1);
    frame();
    expect(calls.place).toBe(4);
    expect(body.pos.y).toBe(3);
    frame(); frame();
    expect(calls.place).toBe(4);
  });

  it('a snap (far from us) and a teleport are not sliding placements', () => {
    const { body, calls } = make({ corrections: true, placeAt: () => null });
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
  wireRemoteCorrection(c.rule, client);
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

/**
 * Frames whose move jumped (over 0.3 m) along a segment passing more than 5 cm inside our body. With
 * `fromOutside`, only jumps that start outside that depth count (see the capped sweep).
 */
function jumpsThroughUs(path: { x: number; y: number }[], player: (t: number) => { x: number; y: number }, fromOutside = false): number {
  let through = 0;
  for (let i = 1; i < path.length; i++) {
    const me = player((i + 1) / 60), a = path[i - 1], b = path[i];
    if (fromOutside && Math.hypot(a.x - me.x, a.y - me.y) < CONTACT - 0.05) continue;
    const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
    if (len2 <= 0.09) continue;
    const u = Math.max(0, Math.min(1, ((me.x - a.x) * dx + (me.y - a.y) * dy) / len2));
    if (Math.hypot(a.x + u * dx - me.x, a.y + u * dy - me.y) < CONTACT - 0.05) through++;
  }
  return through;
}

/** Frames where a chaser more than 5 cm inside us moved more than 1 mm deeper (measured from where we now are). */
function pressesIntoUs(path: { x: number; y: number }[], player: (t: number) => { x: number; y: number }): number {
  let n = 0;
  for (let i = 1; i < path.length; i++) {
    const me = player((i + 1) / 60);
    const before = Math.hypot(path[i - 1].x - me.x, path[i - 1].y - me.y), after = Math.hypot(path[i].x - me.x, path[i].y - me.y);
    if (after < CONTACT - 0.05 && after < before - 1e-3) n++;
  }
  return n;
}


const P0 = { x: OX + 50, y: OY + 50 };
/**
 * We run 4 m/s at the creature for 2.5 s and stop (10 m on); the server's view of us trails by up to 1.1 s.
 * (A runner of this harness is never collided: at 8 m/s and up a 2.5 s run carries us onto or past the chaser's
 * spawn, so the capped sweep below stops short of it instead.)
 */
const runAtAndStop = (t: number) => ({ x: P0.x, y: P0.y - 4 * Math.min(t, 2.5) });
const PACK = [{ x: 50, y: 30 }, { x: 51.5, y: 29 }, { x: 48.5, y: 29.5 }];

describe('the chase replay: a correction never drags a chaser into us; a blip may land through us', () => {
  it('pre-fix (rule off): the correction drags it into our body and it stays there', () => {
    const r = chase({ player: runAtAndStop, attacks: true, rule: false });
    // Measured: -0.913 m (its centre 3 mm from ours) for 296 of the last frames.
    expect(r.minGap).toBeLessThan(-0.8);
    expect(r.overlapFrames).toBeGreaterThan(200);
  });

  for (const coarse of [false, true]) {
    it(`rule on${coarse ? ', ACE-stepped server' : ''}: never inside us; held, it blips to the server's clear spot past us`, () => {
      const on = chase({ player: runAtAndStop, attacks: true, coarse, rule: true });
      expect(on.minGap).toBeGreaterThan(-0.01);
      expect(on.overlapFrames).toBe(0);
      expect(pressesIntoUs(on.path[0], runAtAndStop)).toBe(0);
      // Retail: the server's copy ran on past us, its spot there is clear, and the blip lands on it - through us.
      expect(jumpsThroughUs(on.path[0], runAtAndStop)).toBeGreaterThan(0);
    });
  }

  it('a pack of three: none is dragged into us, and they do not overlap each other', () => {
    const off = chase({ player: runAtAndStop, attacks: true, chasers: PACK, rule: false });
    expect(off.overlapFrames).toBeGreaterThan(200);
    const on = chase({ player: runAtAndStop, attacks: true, chasers: PACK, rule: true });
    expect(on.minGap).toBeGreaterThan(-0.01);
    expect(on.overlapFrames).toBe(0);
    expect(on.minPairGap).toBeGreaterThan(-0.01);
    for (const path of on.path) expect(pressesIntoUs(path, runAtAndStop)).toBe(0);
  });

  it('6 m/s (the round-2 replay): the chaser held at us blips to where the server\'s copy stands, past us', () => {
    const player = (t: number) => ({ x: P0.x, y: P0.y - 6 * Math.min(t, 2.5) });
    const on = chase({ player, attacks: true, rule: true });
    expect(on.overlapFrames).toBe(0);
    expect(jumpsThroughUs(on.path[0], player)).toBeGreaterThan(0);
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

// -- Placement through ServerObjectManager (find_placement_pos @ 0050ba50) --

describe('placeCorrection: the server\'s spot if free, else the first free ring spot, else none', () => {
  const at = (x: number, y: number): PhysPosition => ({ cell: landCellAt(OX + x, OY + y), pos: { x: OX + x, y: OY + y, z: GROUND }, orient: { w: 1, x: 0, y: 0, z: 0 } });

  it('a clear server spot stands, even on our far side', () => {
    const som = rig(() => ({ x: OX + 50, y: OY + 50 }));
    const obj = spawn(som, 0x80000c01, 50, 49);
    const target = at(50, 51.2);
    expect(placeCorrection(som, obj, target)).toBe(target);
  });

  it('a spot inside us lands on the first ring spot clear of us, in heading order from +y, wherever the mover was', () => {
    const me = { x: OX + 50, y: OY + 50 };
    const som = rig(() => me);
    const offsets = placementOffsets(DRUDGE_SETUP.spheres[0].radius);
    for (const from of [{ x: 50, y: 48 }, { x: 50, y: 52 }]) {
      const obj = spawn(som, 0x80000c02 + from.y, from.x, from.y);
      const target = at(50.1, 50.2);
      const got = placeCorrection(som, obj, target)!;
      expect(got).not.toBeNull();
      const i = offsets.findIndex((o) => Math.abs(target.pos.x + o.dx - got.pos.x) < 1e-9 && Math.abs(target.pos.y + o.dy - got.pos.y) < 1e-9);
      expect(i).toBeGreaterThanOrEqual(0);
      // Every earlier spot is in us; this one is not.
      for (let j = 0; j < i; j++) expect(Math.hypot(target.pos.x + offsets[j].dx - me.x, target.pos.y + offsets[j].dy - me.y)).toBeLessThan(CONTACT);
      expect(Math.hypot(got.pos.x - me.x, got.pos.y - me.y)).toBeGreaterThan(CONTACT - 0.01);
      expect(got.cell).toBe(landCellAt(got.pos.x, got.pos.y));
      expect(got.pos.z).toBeCloseTo(GROUND, 6);
    }
  });

  it('no free spot within the rings: no valid position (the blip waits)', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    let g = 0x80000d00;
    for (let x = 44; x <= 56.01; x += 0.8) for (let y = 44; y <= 56.01; y += 0.8) spawn(som, g++, x, y);
    const obj = spawn(som, 0x80000cff, 30, 30);
    expect(placeCorrection(som, obj, at(50, 50))).toBeNull();
  });

  it('a dying creature still blocks (nothing in FindObjCollisions tests death)', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    const dying = spawn(som, 0x80000c11, 50, 50);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (som as any).dyingObjects.add(dying.guid);
    const obj = spawn(som, 0x80000c12, 50, 45);
    const got = placeCorrection(som, obj, at(50, 50.2));
    expect(got).not.toBeNull();
    expect(got!.pos.y - OY).not.toBeCloseTo(50.2, 6);
  });
});

/** objectsNear's candidates around AC (x, y) out to `reach`, as a list. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const nearOf = (som: ServerObjectManager, x: number, y: number, reach = 1): ServerObject[] => [...((som as any).objectsNear(OX + x, OY + y, reach) as Iterable<ServerObject>)];
/** A seeded stream in [0, 1) (an LCG): the same field every run. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

describe('the object grid transitions read (ServerObjectManager.objectsNear)', () => {
  it('a body placed mid-frame is found at its new spot in the same frame', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    som.objectGridMinObjects = 0;
    wireRemoteCorrection(true, som);
    const jumper = spawn(som, 0x80000e01, 20, 20);
    som.updateAnimations(1 / 60);
    const near = (x: number, y: number) => nearOf(som, x, y);
    expect(near(40, 40)).not.toContain(jumper);
    // Its blip (a sliding placement) to (40, 40), 28 m on, after this frame's grid was taken.
    expect(jumper.physics!.setPositionSimple({ cell: landCellAt(OX + 40, OY + 40), pos: { x: OX + 40, y: OY + 40, z: GROUND }, orient: jumper.physics!.orient }, true)).toBe(true);
    expect(near(40, 40)).toContain(jumper);
    expect(near(40, 40).filter((o) => o === jumper).length).toBe(1);
  });

  it('upstream (no correction rule), a blip or a snap mid-frame is found at its new spot in the same frame too', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    som.objectGridMinObjects = 0;
    wireRemoteCorrection(false, som);
    const jumper = spawn(som, 0x80000e11, 20, 20);
    som.updateAnimations(1 / 60);
    expect(nearOf(som, 48, 20)).not.toContain(jumper);
    // A blip 28 m on: upstream it lands on the server's spot.
    expect(jumper.physics!.setPositionSimple({ cell: landCellAt(OX + 48, OY + 20), pos: { x: OX + 48, y: OY + 20, z: GROUND }, orient: jumper.physics!.orient }, true)).toBe(true);
    expect(nearOf(som, 48, 20)).toContain(jumper);
    // A snap (not a sliding placement) 28 m on again.
    jumper.physics!.setPositionSimple({ cell: landCellAt(OX + 48, OY + 48), pos: { x: OX + 48, y: OY + 48, z: GROUND }, orient: jumper.physics!.orient });
    expect(nearOf(som, 48, 48)).toContain(jumper);
  });

  it('a body that moved up to 30 m/s since the grid was taken (dt 0.2 s) is still found: grid = brute-force scan', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    som.objectGridMinObjects = 0;
    const rnd = seeded(7);
    const objs: ServerObject[] = [];
    for (let i = 0; i < 300; i++) objs.push(spawn(som, 0x80001000 + i, 20 + rnd() * 60, 20 + rnd() * 60));
    som.updateAnimations(0.2);
    nearOf(som, 50, 50); // the frame's grid is taken
    // Each runs 24 - 30 m/s for the 0.2 s frame in its own direction (render x = AC x, render z = AC y).
    for (const o of objs) {
      const v = 24 + rnd() * 6, a = rnd() * 2 * Math.PI;
      o.worldX += Math.cos(a) * v * 0.2;
      o.worldZ += Math.sin(a) * v * 0.2;
    }
    let missed = 0, tested = 0;
    for (let q = 0; q < 200; q++) {
      const x = 20 + rnd() * 60, y = 20 + rnd() * 60, reach = 0.5 + rnd() * 3;
      const got = new Set(nearOf(som, x, y, reach));
      for (const o of objs) {
        const d = Math.hypot(o.worldX - (OX + x), o.worldZ - (OY + y));
        if (d > reach + Math.max(o.blockRadius, o.collisionRadius)) continue;
        tested++;
        if (!got.has(o)) missed++;
      }
    }
    expect(tested).toBeGreaterThan(100);
    expect(missed).toBe(0);
  });

  it('one very wide object does not widen every query, and is returned from every query', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    som.objectGridMinObjects = 0;
    const rnd = seeded(11);
    for (let i = 0; i < 400; i++) spawn(som, 0x80002000 + i, 20 + rnd() * 60, 20 + rnd() * 60);
    const wide = spawn(som, 0x80002fff, 100, 50);
    wide.blockRadius = 12;
    som.updateAnimations(1 / 60);
    const here = nearOf(som, 50, 50, 1);
    expect(here).toContain(wide);
    // 1 m reach + a drudge's 0.62 m + slack: a handful of cells, not a 27 m square of them.
    expect(here.length).toBeLessThan(25);
    // At its edge, 12.5 m from its centre, it is a candidate.
    expect(nearOf(som, 87.5, 50, 1)).toContain(wide);
  });

  it('with few objects every object is a candidate (a scan, no grid)', () => {
    const som = rig(() => ({ x: OX + 150, y: OY + 150 }));
    const a = spawn(som, 0x80003001, 20, 20), b = spawn(som, 0x80003002, 80, 80);
    som.updateAnimations(1 / 60);
    expect(nearOf(som, 20, 20)).toEqual(expect.arrayContaining([a, b]));
  });
});

describe('a blip boxed in: a miss stands until the world around it changes', () => {
  const at = (x: number, y: number): PhysPosition => ({ cell: landCellAt(OX + x, OY + y), pos: { x: OX + x, y: OY + y, z: GROUND }, orient: { w: 1, x: 0, y: 0, z: 0 } });
  const boxed = (me: { x: number; y: number }) => {
    const som = rig(() => me);
    wireRemoteCorrection(true, som);
    let g = 0x80004000;
    const box: ServerObject[] = [];
    for (let x = 44; x <= 56.01; x += 0.8) for (let y = 44; y <= 56.01; y += 0.8) box.push(spawn(som, g++, x, y));
    const obj = spawn(som, 0x80004fff, 30, 30);
    let probes = 0;
    const probe = som.placementProbe.bind(som);
    som.placementProbe = (...args: Parameters<typeof probe>) => { probes++; return probe(...args); };
    return { som, obj, box, probes: () => probes };
  };

  it('retried every frame for 12 frames, the boxed search runs once or twice, not 12 times', () => {
    const t = boxed({ x: OX + 50, y: OY + 90 });
    for (let i = 0; i < 12; i++) {
      t.som.updateAnimations(1 / 60);
      expect(t.obj.physics!.setPositionSimple(at(50, 50), true)).toBe(false);
    }
    expect(t.probes()).toBeGreaterThanOrEqual(1);
    expect(t.probes()).toBeLessThanOrEqual(2);
  });

  it('a far object created or snapped leaves the miss standing; a creature deleted near us searches again at once', () => {
    const t = boxed({ x: OX + 50, y: OY + 90 });
    t.som.updateAnimations(1 / 60);
    expect(t.obj.physics!.setPositionSimple(at(50, 50), true)).toBe(false);
    expect(t.probes()).toBe(1);
    // Beyond MAX_PHYSICS_DISTANCE of us nothing blips, so nothing there touches a blip search.
    const far = spawn(t.som, 0x80004ffe, 185, 185);
    far.physics!.setPositionSimple({ cell: landCellAt(OX + 186, OY + 186), pos: { x: OX + 186, y: OY + 186, z: GROUND }, orient: far.physics!.orient });
    expect(t.obj.physics!.setPositionSimple(at(50, 50), true)).toBe(false);
    expect(t.probes()).toBe(1);
    t.som.deleteObject(t.box[0].guid);
    t.obj.physics!.setPositionSimple(at(50, 50), true);
    expect(t.probes()).toBe(2);
    // A box creature teleported away to beyond our range: the spot it left counts.
    const gone = t.box[100];
    t.som.updateAnimations(1 / 60);
    gone.physics!.setPositionSimple({ cell: landCellAt(OX + 186, OY + 186), pos: { x: OX + 186, y: OY + 186, z: GROUND }, orient: gone.physics!.orient });
    t.obj.physics!.setPositionSimple(at(50, 50), true);
    expect(t.probes()).toBe(3);
  });

  it('a creature near the spot moved by a Location update to beyond 104 m of us: the next retry searches again', () => {
    const t = boxed({ x: OX + 50, y: OY + 90 });
    t.som.updateAnimations(1 / 60);
    expect(t.obj.physics!.setPositionSimple(at(50, 50), true)).toBe(false);
    expect(t.probes()).toBe(1);
    // PublicUpdatePosition (Location) moves it to (186, 186), about 160 m from us.
    const moved = t.box[150];
    t.som.applyPublicLocationUpdate(moved.guid, LB, 186, 186, GROUND, 1, 0, 0, 0);
    t.obj.physics!.setPositionSimple(at(50, 50), true);
    expect(t.probes()).toBe(2);
  });
});

// -- Whom a correction collides with (FindObjCollisions @ 0050f050) --

describe('scope: whom a correction collides with', () => {
  /**
   * Another body interpolating toward a spot behind an obstacle at (50, 50) - us, or with `creatureInTheWay` a
   * standing creature (we stand well clear) - its node arriving while it stands 3 m off. Returns the farthest it
   * got before its first blip (or in all, with no blip).
   */
  const pushThrough = (opts: { player?: boolean; ethereal?: boolean; creatureInTheWay?: boolean; dying?: boolean; rule?: boolean }) => {
    const me = opts.creatureInTheWay || opts.dying ? { x: OX + 80, y: OY + 50 } : { x: OX + 50, y: OY + 50 };
    const som = rig(() => me);
    wireRemoteCorrection(opts.rule ?? true, som);
    if (opts.creatureInTheWay || opts.dying) {
      const wall = spawn(som, 0x80000b0f, 50, 50);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (opts.dying) (som as any).dyingObjects.add(wall.guid);
    }
    const obj = spawn(som, 0x80000b01, 50, 47, { player: opts.player });
    if (opts.ethereal) obj.physics!.setState(obj.physics!.state | PhysicsState.Ethereal);
    som.updatePosition({ guid: obj.guid, landblock: LB, x: 50, y: 51.5, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0, flags: 0x4, positionSequence: 5, teleportSequence: 1 } as never);
    let far = -Infinity, prev = obj.physics!.pos.y;
    for (let i = 0; i < 60; i++) {
      som.updateAnimations(1 / 60);
      const y = obj.physics!.pos.y;
      if (y - prev > 0.5) break; // its blip
      far = Math.max(far, y - OY);
      prev = y;
    }
    return far;
  };
  const HELD_AT_US = 50 - CONTACT + 0.02;
  const HELD_AT_CREATURE = 50 - 2 * DRUDGE_SETUP.spheres[0].radius + 0.02;

  it('a creature is held at our body, and at another creature', () => {
    expect(pushThrough({})).toBeLessThan(HELD_AT_US);
    expect(pushThrough({ creatureInTheWay: true })).toBeLessThan(HELD_AT_CREATURE);
  });

  it('another player\'s correction collides with a creature too', () => {
    expect(pushThrough({ player: true, creatureInTheWay: true })).toBeLessThan(HELD_AT_CREATURE);
  });

  it('a dying creature still holds a correction off', () => {
    expect(pushThrough({ dying: true })).toBeLessThan(HELD_AT_CREATURE);
  });

  it('an Ethereal creature passes (FindObjCollisions: an Ethereal mover passes every non-Static object)', () => {
    expect(pushThrough({ ethereal: true })).toBeCloseTo(51.5, 2);
  });

  it('the upstream edition (rule not wired) is unchanged', () => {
    expect(pushThrough({ rule: false })).toBeCloseTo(51.5, 2);
  });

  it('our own step and a remote correction agree on which players block (impenetrable, PK, PK-Lite)', () => {
    const P = ObjectDescriptionFlag.Player, F = ObjectDescriptionFlag.FreePkStatus;
    const PK = ObjectDescriptionFlag.PlayerKiller, PKL = ObjectDescriptionFlag.PkLiteStatus;
    const kinds = [P, P | F, P | PK, P | PKL, P | F | PK];
    for (const ours of kinds) {
      for (const theirs of kinds) {
        // Does the other player stop us (our step)? Do we stop the other player (its correction)?
        const stopsUs = blocksLocalPlayer({ physicsState: 0, objectDescFlags: theirs }, ours);
        const stopsThem = moverBlockedBy({ physicsState: 0, objectDescFlags: theirs }, { physicsState: 0, objectDescFlags: ours });
        const expected = ((ours | theirs) & F) !== 0 || ((ours & theirs & PK) !== 0) || ((ours & theirs & PKL) !== 0);
        expect([ours, theirs, stopsUs]).toEqual([ours, theirs, expected]);
        expect([ours, theirs, stopsThem]).toEqual([ours, theirs, expected]);
      }
    }
  });

  it('a Free-PK character: another player blocks our step and its correction is held at us', () => {
    const me = { x: OX + 50, y: OY + 50 };
    const som = rig(() => me);
    wireRemoteCorrection(true, som);
    som.setPlayerDescFlags(ObjectDescriptionFlag.Player | ObjectDescriptionFlag.FreePkStatus);
    const other = spawn(som, 0x80000b21, 50, 47, { player: true });
    expect(som.getBlockersNear(OX + 50, OY + 50, 5).map((b) => b.guid)).toContain(other.guid);
    som.updatePosition({ guid: other.guid, landblock: LB, x: 50, y: 51.5, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0, flags: 0x4, positionSequence: 5, teleportSequence: 1 } as never);
    let far = -Infinity, prev = other.physics!.pos.y;
    for (let i = 0; i < 60; i++) {
      som.updateAnimations(1 / 60);
      const y = other.physics!.pos.y;
      if (y - prev > 0.5) break;
      far = Math.max(far, y - OY);
      prev = y;
    }
    expect(far).toBeLessThan(50 - CONTACT + 0.02);
  });

  it('players pass players unless either is impenetrable (IsImpenetrable @ 0058c8c0) or both PK / PK-Lite', () => {
    const P = ObjectDescriptionFlag.Player;
    expect(moverBlockedBy({ physicsState: 0, objectDescFlags: P }, { physicsState: 0, objectDescFlags: P })).toBe(false);
    expect(moverBlockedBy({ physicsState: 0, objectDescFlags: P | ObjectDescriptionFlag.FreePkStatus }, { physicsState: 0, objectDescFlags: P })).toBe(true);
    expect(moverBlockedBy({ physicsState: 0, objectDescFlags: P }, { physicsState: 0, objectDescFlags: P | ObjectDescriptionFlag.FreePkStatus })).toBe(true);
    expect(moverBlockedBy({ physicsState: 0, objectDescFlags: P | ObjectDescriptionFlag.PlayerKiller }, { physicsState: 0, objectDescFlags: P | ObjectDescriptionFlag.PlayerKiller })).toBe(true);
  });
});

// -- Hardening --

describe('hardening: a pack chasing a runner who stops 8 m short of their spawn, 3 - 20 m/s', () => {
  for (const v of [3, 5, 8, 12, 16, 20]) {
    for (const coarse of [false, true]) {
      it(`${v} m/s${coarse ? ', ACE-stepped server' : ''}: no correction carries one into us`, () => {
        // From y 50 to y 38 (the pack spawns about y 29 - 30), at v m/s.
        const player = (t: number) => ({ x: P0.x, y: P0.y - v * Math.min(t, 12 / v) });
        const on = chase({ player, attacks: true, coarse, chasers: PACK, rule: true });
        // This harness's runner is never collided (at 3 m/s it runs into a chaser standing at it, by its own
        // move). What the rule owns is the chaser's move: it never goes deeper into us, and once we stand
        // still none is left inside us.
        const stop = 12 / v;
        for (const path of on.path) {
          expect(pressesIntoUs(path, player)).toBe(0);
          path.forEach((p, i) => {
            const t = (i + 1) / 60;
            if (t > stop + 1) expect(Math.hypot(p.x - P0.x, p.y - player(t).y) - CONTACT).toBeGreaterThan(-0.01);
          });
        }
      });
    }
  }
});
