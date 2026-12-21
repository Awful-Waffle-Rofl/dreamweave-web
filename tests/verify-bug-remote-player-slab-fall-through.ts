/**
 * BUG.remote-player-slab-fall-through - OTHER players on the Test Your Might Jump course (floating slabs of
 * Setup 0x02000DB3, PhysicsState 0x10018 = ReportCollisions | IgnoreCollisions | HasPhysicsBSP; the summit at
 * DefaultScale 3) fell through the slabs on our screen while our own character stood on them.
 *
 * Our own character's version was BUG.skyward-summit-fall-through (#408): the movement step registers nearby
 * server objects for its own sweep only and takes them out, so the floor follow (outdoorBodyGround) registers the
 * HasPhysicsBSP ones for its query. A remote body had two ground paths and neither did that:
 *  1. a grounded remote walking (RemoteTransition.remoteTransition): the ground search after the step found the
 *     terrain under the slab;
 *  2. an airborne remote (RemotePhysics.update, no contact): it landed at env.terrainHeight(x, y) only, the stand-in
 *     for transition()'s contact test, so a remote jumping onto a slab came down through it.
 * And ServerObjectManager.getFloorBlockersNear filters by blocksLocalPlayer, our character's view of an object: a
 * remote mover's floors are the objects that stop IT (moverBlockedBy), never itself.
 *
 * Covered with the shipped code: the real ServerObjectManager creating the slab and the mover from wire data, its
 * transition world, RemotePhysicsObject's frames (a jump straight up from the slab; a walk across it); the
 * transition and the landing query alone; and, with the DATs, the real Setup at scale 1 and 3.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { makeSom } from './_harness/somFixture.js';
import { objectData } from './_harness/doorFixture.js';
import { makePlane, PhysicsState, ObjectDescriptionFlag, type PhysicsPolygon } from '@ac/shared';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import {
  remoteBodyShape, remoteTransition, remoteLandingFloorZ, type RemoteMove, type RemoteTransitionWorld,
} from '../packages/renderer/src/world/RemoteTransition.js';
import { floorObjectRegistrar } from '../packages/renderer/src/world/outdoorGround.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import type { CreatureBlocker } from '../packages/renderer/src/world/CreatureCollision.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

type V = [number, number, number];

function quad(v0: V, v1: V, v2: V, v3: V): PhysicsPolygon {
  const vertices = [v0, v1, v2, v3].map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}
/** A GfxObj-shaped physics source holding `polys` in one leaf (addGfxObjCollision input). */
function gfx(polys: PhysicsPolygon[]) {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  } as never;
}

const IDENTITY = { w: 1, x: 0, y: 0, z: 0 };
const SLAB_SETUP = 0x02000db3;
const MOVER_SETUP = 0x020007dd;
/** The state the server sends a slab: 24 from the weenie rows, plus HasPhysicsBSP (verify-bug-skyward-summit-outdoor-floor.ts). */
const SLAB_STATE = PhysicsState.HasPhysicsBSP | PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions;
/** The Setup 0x02000DB3 box: x, y -1..1, z 0..0.4 (the top and the bottom are what the ground query reads). */
const boxModel = (): ObjectPhysicsModel => ({
  parts: [{
    gfx: gfx([quad([-1, -1, 0.4], [1, -1, 0.4], [1, 1, 0.4], [-1, 1, 0.4]), quad([-1, 1, 0], [1, 1, 0], [1, -1, 0], [-1, -1, 0])]),
    frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENTITY },
  }],
  hasPhysicsBSP: true, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 0 },
});

/** The Drudge Slinker's Setup (end of retail portal.dat), the remote body: two spheres, step up 0.62 m. */
const MOVER = {
  radius: 0.6165971159934998, height: 1.5295000076293945, stepUpHeight: 0.6218000054359436, stepDownHeight: 1.399999976158142,
  spheres: [{ origin: { x: 0, y: 0, z: 0.4325000047683716 }, radius: 0.4359999895095825 }, { origin: { x: 0, y: 0, z: 1.090000033378601 }, radius: 0.4359999895095825 }],
};
const SHAPE = remoteBodyShape(MOVER)!;

// ── The real ServerObjectManager, a slab and a remote body on a flat landblock ─────────────

const LB = 0xa9b40017;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const GROUND = 10;
/** The slab's origin: landblock-local (x, y) and its bottom face's height (floating 5 m over the terrain). */
const SLAB = { x: 50, y: 50, z: GROUND + 5 };
const MOVER_GUID = 0x80000a1c;
const SLAB_GUID = 0x7a000001;
const EAST = { rw: Math.SQRT1_2, rx: 0, ry: 0, rz: -Math.SQRT1_2 };

interface RigOptions { scale?: number; slabState?: number; moverState?: number; moverFlags?: number }

function rig(physics: (id: number) => ObjectPhysicsModel | null, o: RigOptions = {}) {
  const scale = o.scale ?? 1;
  const t = new TerrainCollision();
  t.setLandblock(0xa9, 0xb4, { heights: new Array(81).fill(GROUND), blockX: 0xa9, blockY: 0xb4 });
  const w = new WaterMap();
  w.setLandblock(0xa9, 0xb4, new Array(256).fill(1));
  const outdoor = new DungeonCollision();
  const { som } = makeSom({
    setup: (id: number) => (id === SLAB_SETUP
      ? { defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [], spheres: [], radius: 0, height: 0 }
      : { defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [], ...MOVER }),
    numParts: 1, appearance: 'palette' });
  som.setPlayerGuid(0x50000001);
  som.setTerrainCollision(t as never);
  // Our own character, well away from the slab.
  som.localPlayerPosition = () => ({ x: OX + 90, z: OY + 90, y: GROUND, radius: 0.68, height: 1.8 });
  som.objectPhysics = (id) => (id === SLAB_SETUP ? physics(id) : {
    parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: MOVER.spheres, sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 },
  });
  som.remoteTransitionWorld = { outdoor, dungeon: null, terrain: t, water: w, waterDepthAt: () => 0 };
  som.createObject(objectData({
    guid: SLAB_GUID, name: 'Skyward Platform', weenieClassId: 1007961, itemType: 0x80,
    position: { landblock: LB, x: SLAB.x, y: SLAB.y, z: SLAB.z, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: SLAB_SETUP, physicsState: o.slabState ?? SLAB_STATE, objectDescFlags: 0, objScale: scale,
  }));
  /** A remote body of ours, `dx` m east of the slab's centre at height `z`: a creature, or a player (PlayerKiller-free). */
  const spawnMover = (dx: number, z: number, walkEast = false) => {
    som.createObject(objectData({
      guid: MOVER_GUID, name: 'Remote player', weenieClassId: 1, itemType: 0x10,
      position: { landblock: LB, x: SLAB.x + dx, y: SLAB.y, z, ...(walkEast ? EAST : { rw: 1, rx: 0, ry: 0, rz: 0 }) },
      setupId: MOVER_SETUP, physicsState: o.moverState ?? (PhysicsState.Gravity | PhysicsState.ReportCollisions),
      objectDescFlags: o.moverFlags ?? ObjectDescriptionFlag.Player,
    }));
    if (walkEast) {
      // A run cycle's root motion: 4 m/s forward.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mm = { activeMotionTable: null, currentStyleId: 0, getPartTransforms: () => null } as any;
      som.registerAnimatedEntity(MOVER_GUID, {
        motionManager: mm,
        update: (dt: number, motion?: { frame: { origin: { x: number; y: number; z: number } } }) => { if (motion) motion.frame.origin = { x: 0, y: 4 * dt, z: 0 }; },
      } as never);
    }
    return som.getObject(MOVER_GUID)!;
  };
  const tick = (secs: number) => { for (let i = 0; i < secs * 60; i++) som.updateAnimations(1 / 60); };
  /** The slab's top (m): its origin is the bottom face. */
  const top = SLAB.z + 0.4 * scale;
  return { som, outdoor, spawnMover, tick, top };
}

/** The suite below, over a Setup 0x02000DB3 physics source (the synthetic box, or the real one from the DATs) at `scale`. */
function slabSuite(physics: (id: number) => ObjectPhysicsModel | null, scale: number) {
  const slabOf = (id: number) => (id === SLAB_SETUP ? physics(id) : null);
  /** Half the slab's width (m). */
  const half = 1 * scale;

  it('a remote body jumping straight up from the slab comes down ON it, not through it to the terrain', () => {
    const { spawnMover, tick, top } = rig(slabOf, { scale });
    const obj = spawnMover(0, top);
    obj.physics!.setVelocity({ x: 0, y: 0, z: 5 });
    tick(4);
    expect(obj.physics!.pos.z).toBeCloseTo(top, 3);
    expect(obj.physics!.contact).toBe(true);
    expect(obj.physics!.onWalkable).toBe(true);
  });

  it('a body dropped over the slab\'s edge region still lands on it; one just past the edge falls on to the terrain', () => {
    const on = rig(slabOf, { scale });
    const a = on.spawnMover(half - 0.1, on.top + 0.01);
    a.physics!.setVelocity({ x: 0, y: 0, z: 3 });
    on.tick(4);
    expect(a.physics!.pos.z).toBeCloseTo(on.top, 3);
    const off = rig(slabOf, { scale });
    const b = off.spawnMover(half + 0.5, off.top + 0.01);
    b.physics!.setVelocity({ x: 0, y: 0, z: 3 });
    off.tick(4);
    expect(b.physics!.pos.z).toBeCloseTo(GROUND, 3);
  });

  it('a fast fall that passes through the slab\'s whole thickness in one frame still lands on it', () => {
    const { spawnMover, tick, top } = rig(slabOf, { scale });
    const obj = spawnMover(0, top + 8);
    // Falling at 40 m/s: 0.67 m a frame, more than the slab is thick (0.4 m at scale 1).
    obj.physics!.contact = false; obj.physics!.onWalkable = false; obj.physics!.calcAcceleration();
    obj.physics!.setVelocity({ x: 0, y: 0, z: -40 });
    tick(2);
    expect(obj.physics!.pos.z).toBeCloseTo(top, 3);
    expect(obj.physics!.contact).toBe(true);
  });

  it('a grounded remote walking across the slab keeps its top frame after frame', () => {
    const { spawnMover, som, top } = rig(slabOf, { scale });
    const obj = spawnMover(-half + 0.4, top, true);
    const x0 = obj.physics!.pos.x;
    const heights: number[] = [];
    for (let i = 0; i < 0.3 * 60; i++) { som.updateAnimations(1 / 60); heights.push(obj.physics!.pos.z); }
    expect(obj.physics!.pos.x - x0).toBeGreaterThan(0.8);
    for (const z of heights) expect(z).toBeCloseTo(top, 3);
  });

  it('no slab: the same jump, the same walk, come down on the terrain (control)', () => {
    const jump = rig(slabOf, { scale, slabState: SLAB_STATE | PhysicsState.Ethereal });
    const a = jump.spawnMover(0, jump.top);
    a.physics!.setVelocity({ x: 0, y: 0, z: 5 });
    jump.tick(4);
    expect(a.physics!.pos.z).toBeCloseTo(GROUND, 3);
    const walk = rig(slabOf, { scale, slabState: SLAB_STATE | PhysicsState.Ethereal });
    const b = walk.spawnMover(-half + 0.4, walk.top, true);
    walk.tick(0.3);
    expect(b.physics!.pos.z).toBeCloseTo(GROUND, 3);
  });

  it('a slab without HasPhysicsBSP is no floor (a creature-like object collides by its cylinders)', () => {
    const state = PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions;
    const jump = rig(slabOf, { scale, slabState: state });
    const a = jump.spawnMover(0, jump.top);
    a.physics!.setVelocity({ x: 0, y: 0, z: 5 });
    jump.tick(4);
    expect(a.physics!.pos.z).toBeCloseTo(GROUND, 3);
    const walk = rig(slabOf, { scale, slabState: state });
    const b = walk.spawnMover(-half + 0.4, walk.top, true);
    walk.tick(0.3);
    expect(b.physics!.pos.z).toBeCloseTo(GROUND, 3);
  });

  it('an Ethereal mover passes the slab (FindObjCollisions: it is not Static): it is no floor to it, though it is to our character', () => {
    const { som, spawnMover, tick, top } = rig(slabOf, { scale, moverState: PhysicsState.Gravity | PhysicsState.Ethereal });
    const obj = spawnMover(0, top);
    // Our character's view of the slab: a floor. The mover's: none.
    expect(som.getFloorBlockersNear(OX + SLAB.x, OY + SLAB.y, 5).map((b) => b.guid)).toEqual([SLAB_GUID]);
    expect(som.floorBlockersFor(obj, OX + SLAB.x, OY + SLAB.y, 5)).toEqual([]);
    obj.physics!.setVelocity({ x: 0, y: 0, z: 5 });
    tick(4);
    expect(obj.physics!.pos.z).toBeCloseTo(GROUND, 3);
  });
}

describe('BUG.remote-player-slab-fall-through - the slab is a floor to a remote body (synthetic box)', () => {
  const physics = (id: number) => (id === SLAB_SETUP ? boxModel() : null);
  describe('scale 1 (a pad: 2 x 2 x 0.4 m)', () => slabSuite(physics, 1));
  describe('scale 3 (the summit: 6 x 6 x 1.2 m)', () => slabSuite(physics, 3));

  it('floorBlockersFor: the objects that stop the mover, never the mover itself', () => {
    const { som } = rig(physics);
    // A second HasPhysicsBSP object, the mover itself (a door-like body with its own part BSPs).
    som.createObject(objectData({
      guid: MOVER_GUID, name: 'Remote door', weenieClassId: 2, itemType: 0x80,
      position: { landblock: LB, x: SLAB.x + 4, y: SLAB.y, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0 },
      setupId: SLAB_SETUP, physicsState: SLAB_STATE, objectDescFlags: 0,
    }));
    const mover = som.getObject(MOVER_GUID)!;
    expect(som.getFloorBlockersNear(OX + SLAB.x, OY + SLAB.y, 10).map((b) => b.guid).sort()).toEqual([SLAB_GUID, MOVER_GUID].sort());
    expect(som.floorBlockersFor(mover, OX + SLAB.x, OY + SLAB.y, 10).map((b) => b.guid)).toEqual([SLAB_GUID]);
  });

  it('a remote body carries its landing hook; a missile and our own character have none', () => {
    const { spawnMover } = rig(physics);
    const obj = spawnMover(0, SLAB.z + 0.4);
    expect(obj.physics!.landingFloor).toBeTypeOf('function');
    expect(obj.physics!.landingFloor!(OX + SLAB.x, OY + SLAB.y, SLAB.z + 1)).toBeCloseTo(SLAB.z + 0.4, 3);
    expect(obj.physics!.landingFloor!(OX + SLAB.x + 5, OY + SLAB.y, SLAB.z + 1)).toBeNull();
    // Below the slab's top the slab is overhead, not under the body.
    expect(obj.physics!.landingFloor!(OX + SLAB.x, OY + SLAB.y, SLAB.z + 0.2)).toBeNull();
  });

  it('the settle of a blip (placementProbe) finds the slab\'s top under the spot as well', () => {
    const { som, spawnMover } = rig(physics);
    const obj = spawnMover(0, SLAB.z + 0.4);
    const at = { cell: obj.physics!.cell, pos: { x: OX + SLAB.x - 0.5, y: OY + SLAB.y, z: SLAB.z + 0.4 }, orient: obj.physics!.orient };
    const probe = som.placementProbe(obj, at, 2)!;
    const settled = probe.settle(OX + SLAB.x + 0.5, OY + SLAB.y);
    probe.done();
    expect(settled?.pos.z).toBeCloseTo(SLAB.z + 0.4, 3);
  });
});

// ── remoteTransition / remoteLandingFloorZ alone, over a synthetic landblock ─────────────

const BX = 10, BY = 10;
const X0 = BX * 192, Y0 = BY * 192;
const CELL = ((BX << 24) | (BY << 16) | 0x0012) >>> 0;

function flatWorld(outdoor = new DungeonCollision(), dungeon: DungeonCollision | null = null): RemoteTransitionWorld {
  const t = new TerrainCollision();
  t.setLandblock(BX, BY, { heights: new Array(81).fill(GROUND), blockX: BX, blockY: BY });
  const w = new WaterMap();
  w.setLandblock(BX, BY, new Array(256).fill(1));
  return { outdoor, dungeon, terrain: t, water: w, waterDepthAt: () => 0 };
}

/** A slab 2 x 2 x 0.4 m whose bottom face is at `z`, centred at AC (x, y). */
function slabBlocker(x: number, y: number, z: number, state = SLAB_STATE): CreatureBlocker {
  return { guid: 1, worldX: x, worldY: z, worldZ: y, collisionRadius: 0, setupId: SLAB_SETUP, quat: IDENTITY, scale: 1, physicsState: state } as unknown as CreatureBlocker;
}
const slabs = (...bs: CreatureBlocker[]) => floorObjectRegistrar(() => bs, (id) => (id === SLAB_SETUP ? boxModel() : null));

describe('BUG.remote-player-slab-fall-through - remoteTransition and remoteLandingFloorZ alone', () => {
  const move = (over: Partial<RemoteMove>): RemoteMove => ({
    shape: SHAPE, cell: CELL, from: { x: X0 + 49, y: Y0 + 50, z: GROUND + 5.4 }, to: { x: X0 + 49.1, y: Y0 + 50 },
    airborne: false, edgeSlide: false, slide: { slidingNormal: null }, obstacles: null, wantGround: true, ...over,
  });

  it('a grounded step on the slab: the ground is its top with the floor objects, the terrain without them', () => {
    const w = flatWorld();
    const floorObjects = slabs(slabBlocker(X0 + 50, Y0 + 50, GROUND + 5));
    expect(remoteTransition(w, move({ floorObjects }))!.groundZ).toBeCloseTo(GROUND + 5.4, 3);
    expect(remoteTransition(w, move({}))!.groundZ).toBeCloseTo(GROUND, 3);
    expect(remoteTransition(w, move({ floorObjects: null }))!.groundZ).toBeCloseTo(GROUND, 3);
  });

  it('the floor objects are registered for the ground query only: the shared collider holds nothing after', () => {
    const outdoor = new DungeonCollision();
    const w = flatWorld(outdoor);
    const r = remoteTransition(w, move({ floorObjects: slabs(slabBlocker(X0 + 50, Y0 + 50, GROUND + 5)) }))!;
    expect(r.onTerrain).toBe(false);
    expect(outdoor.hasCells).toBe(false);
    // And when the registration throws part-way.
    const bad = floorObjectRegistrar(() => [slabBlocker(X0 + 50, Y0 + 50, GROUND + 5)], () => { throw new Error('bad setup'); });
    expect(() => remoteTransition(w, move({ floorObjects: bad }))).toThrow('bad setup');
    expect(outdoor.hasCells).toBe(false);
  });

  it('an airborne move wants no ground, slab or not', () => {
    const w = flatWorld();
    const r = remoteTransition(w, move({ airborne: true, wantGround: false, floorObjects: slabs(slabBlocker(X0 + 50, Y0 + 50, GROUND + 5)) }))!;
    expect(r.groundZ).toBeNull();
  });

  it('remoteLandingFloorZ: the slab\'s top from above it, null beside it, below it, or without objects', () => {
    const outdoor = new DungeonCollision();
    const w = flatWorld(outdoor);
    const floorObjects = slabs(slabBlocker(X0 + 50, Y0 + 50, GROUND + 5));
    expect(remoteLandingFloorZ(w, CELL, X0 + 50.5, Y0 + 49.5, GROUND + 9, floorObjects)).toBeCloseTo(GROUND + 5.4, 3);
    expect(remoteLandingFloorZ(w, CELL, X0 + 52, Y0 + 50, GROUND + 9, floorObjects)).toBeNull();
    expect(remoteLandingFloorZ(w, CELL, X0 + 50, Y0 + 50, GROUND + 5.2, floorObjects)).toBeNull();
    expect(remoteLandingFloorZ(w, CELL, X0 + 50, Y0 + 50, GROUND + 9, null)).toBeNull();
    expect(outdoor.hasCells).toBe(false);
  });

  it('remoteLandingFloorZ also finds a building\'s floor outdoors, and knows no floor in a dungeon or an unknown cell', () => {
    const outdoor = new DungeonCollision();
    outdoor.addGfxObjCollision('floor', gfx([quad([-3, -3, 0], [3, -3, 0], [3, 3, 0], [-3, 3, 0])]), { x: X0 + 70, y: Y0 + 70, z: GROUND + 2 }, IDENTITY, 0, 0);
    const w = flatWorld(outdoor);
    expect(remoteLandingFloorZ(w, CELL, X0 + 71, Y0 + 70, GROUND + 6, null)).toBeCloseTo(GROUND + 2, 3);
    const DCELL = 0x01d90105;
    const dun = new DungeonCollision();
    dun.addGfxObjCollision(DCELL, gfx([quad([-3, -3, 0], [3, -3, 0], [3, 3, 0], [-3, 3, 0])]), { x: X0 + 70, y: Y0 + 70, z: GROUND }, IDENTITY, 0, 0);
    const wd = flatWorld(new DungeonCollision(), dun);
    expect(remoteLandingFloorZ(wd, DCELL, X0 + 70, Y0 + 70, GROUND + 6, slabs(slabBlocker(X0 + 70, Y0 + 70, GROUND + 1)))).toBeNull();
    expect(remoteLandingFloorZ(wd, 0x02aa0105, X0 + 70, Y0 + 70, GROUND + 6, null)).toBeNull();
  });

  it('a dungeon: a floor plate over open cells (the Loom\'s) is the ground of a grounded remote too', () => {
    const DCELL = 0x01d90105;
    const dun = new DungeonCollision();
    // A floor under x 30..50 only; the plate (2 x 2 x 0.4 m, top at 0.1) lies past its edge, over open cells.
    const o = { x: X0 + 40, y: Y0 + 40, z: 0 };
    dun.addGfxObjCollision(DCELL, gfx([quad([-10, -5, 0], [10, -5, 0], [10, 5, 0], [-10, 5, 0])]), o, IDENTITY, 0, 0);
    const wd = flatWorld(new DungeonCollision(), dun);
    const floorObjects = slabs(slabBlocker(X0 + 52, Y0 + 40, -0.3));
    const at = (floor: RemoteMove['floorObjects']) => remoteTransition(wd, {
      shape: SHAPE, cell: DCELL, from: { x: X0 + 51.5, y: Y0 + 40, z: 0.3 }, to: { x: X0 + 51.6, y: Y0 + 40 },
      airborne: false, edgeSlide: false, slide: { slidingNormal: null }, obstacles: null, wantGround: true, floorObjects: floor,
    })!.groundZ;
    // Without the plate there is nothing under the body: it keeps the floor it stood on (0.3); with it, the plate's top.
    expect(at(floorObjects)).toBeCloseTo(0.1, 3);
    expect(at(null)).toBeCloseTo(0.3, 3);
    expect(dun.hasCells).toBe(true);
  });
});

// ── The real Setup 0x02000DB3 ────────────────────────────────────────────────────────────

const PORTAL = DAT_PATHS.portal;
const datPresent = existsSync(PORTAL);

describe.skipIf(!datPresent)('BUG.remote-player-slab-fall-through - the real Setup 0x02000DB3 (needs DAT files)', () => {
  let physics: (id: number) => ObjectPhysicsModel | null = () => null;
  const viaDat = (id: number) => physics(id);

  beforeAll(() => {
    const db = openDat(PORTAL);
    const sources = {
      loadSetupModel: (id: number) => { const b = db.getFileData(id); return b ? new SetupModel(new DatReader(b)) : null; },
      loadGfxObj: (id: number) => { const b = db.getFileData(id); return b ? new GfxObj(new DatReader(b)) : null; },
    };
    physics = (id) => resolveObjectPhysics(id, sources);
  });

  it('the Setup is a physics-BSP box with no cylinders or spheres', () => {
    expect(physics(SLAB_SETUP)!.hasPhysicsBSP).toBe(true);
    expect(physics(SLAB_SETUP)!.cylSpheres).toEqual([]);
  });
  describe('scale 1 (a pad)', () => slabSuite(viaDat, 1));
  describe('scale 3 (the summit)', () => slabSuite(viaDat, 3));
});
