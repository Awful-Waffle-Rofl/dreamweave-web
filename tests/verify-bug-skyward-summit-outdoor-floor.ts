/**
 * BUG.skyward-summit-fall-through - the Test Your Might Jump contest (ACE
 * Content, weenies 1007961 "Skyward Platform" and 1008951 "Skyward Summit"):
 * floating slabs of Setup 0x02000DB3 (one part, a 2 x 2 x 0.4 m box, origin at
 * its bottom face, physics BSP) over open ground in Holtburg. The pad is
 * PhysicsState 24 (ReportCollisions | IgnoreCollisions) at DefaultScale 1.0,
 * the summit the same at 3.0 (6 x 6 x 1.2 m). ACE adds HasPhysicsBSP to the
 * state it sends when the Setup carries one (WorldObject_Networking.cs:697,
 * Setup flags 13 = HasParent | AllowFreeHeading | HasPhysicsBSP), so the wire
 * state is 0x10018.
 *
 * Retail collides with and walks on such a slab: CPhysicsObj::FindObjCollisions
 * @ 0050f050 skips an object only when it is Ethereal (state 0x4) - IGNORE_
 * COLLISIONS (0x10) matters there only together with 0x4 - and a HasPhysicsBSP
 * object collides by its part BSPs (CPartArray::FindObjCollisions @ 00518180),
 * scaled by m_scale. The web client's movement step registers the slab for its
 * own sweep (OutdoorMovement withCreatures) and takes it out again, and the
 * floor follow outdoors (main.ts bodyGroundY) searched only the terrain and the
 * outdoor collision world, so a body that jumped onto a slab landed on the
 * terrain below it: it fell through. outdoorBodyGround (the outdoor branch of bodyGroundY) registers the objects
 * that can supply a floor for the query, as the dungeon branch already did for
 * the Loom's plates (BUG.loom-invisible-floor).
 *
 * The first block drives a slab created by the real ServerObjectManager with a
 * synthetic box; the second builds the real Setup from the DAT files.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { makePlane, PhysicsState } from '@ac/shared';
import type { PhysicsPolygon } from '@ac/shared';
import { DungeonCollision } from '@ac/renderer/world/DungeonCollision.js';
import { outdoorBodyGround, floorObjectRegistrar, type OutdoorGroundSources, type OutdoorBodyGroundServices } from '@ac/renderer/world/outdoorGround.js';
import { ServerObjectManager } from '@ac/renderer/world/ServerObjectManager.js';
import type { ObjectPhysicsModel } from '@ac/renderer/world/ObjectCollision.js';
import { resolveObjectPhysics } from '@ac/renderer/world/ObjectCollision.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { objectData } from './_harness/doorFixture.js';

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
const PAD_SETUP = 0x02000db3;
const CREATURE_SETUP = 0x02000001;
/** The state the server sends a pad: 24 from the weenie rows, plus HasPhysicsBSP (see the header). */
const PAD_STATE = PhysicsState.HasPhysicsBSP | PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions;
/** The Setup 0x02000DB3 box: x, y -1..1, z 0..0.4 (the top and the bottom are what the floor follow reads). */
const boxModel = (): ObjectPhysicsModel => ({
  parts: [{
    gfx: gfx([quad([-1, -1, 0.4], [1, -1, 0.4], [1, 1, 0.4], [-1, 1, 0.4]), quad([-1, 1, 0], [1, 1, 0], [1, -1, 0], [-1, -1, 0])]),
    frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENTITY },
  }],
  hasPhysicsBSP: true, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 0 },
});

const STEP_DOWN = 0.6;
const TERRAIN = 0;

/** The player's outdoor ground sources as main.ts builds them (playerGroundSources), over flat terrain at height 0. */
function sourcesOf(oc: DungeonCollision): OutdoorGroundSources {
  return {
    terrainHeight: () => TERRAIN,
    get floorHeight() {
      return oc.hasCells
        ? (x: number, z: number, fromY: number, maxDrop?: number, bodyFeetY?: number) => oc.getBodyFloorHeight(x, z, fromY, STEP_DOWN, maxDrop, bodyFeetY)
        : null;
    },
    cellAt: (x, z, footY) => oc.findCellContaining(x, z, footY + oc.lowerSphereHeight),
    landReachable: (x, z, footY) => oc.reachesLandCells(x, z, footY),
  };
}

/** The services main.ts's bodyGroundY outdoor branch passes outdoorBodyGround (outdoorBodyGroundServices), over flat terrain. */
function servicesOf(oc: DungeonCollision, objects: OutdoorBodyGroundServices['objects'], waterDepth = 0): OutdoorBodyGroundServices {
  return { ground: sourcesOf(oc), objects, collider: oc, sphereRadius: oc.transitionSphereRadius, waterDepthAt: () => waterDepth };
}

/**
 * A pad created the way the server sends it, through the real ServerObjectManager: scale `s`, origin at height
 * `height`, PhysicsState `state`. `floors` is the registrar main.ts hands the floor follow
 * (getFloorBlockersNear); `creatures` extra creatures stand around it.
 */
function rig(physics: (id: number) => ObjectPhysicsModel | null, s: number, height = 5, state = PAD_STATE, creatures = 0) {
  const smr = {
    createSetupMeshWithOverrides: () => { const g = new THREE.Group(); const p = new THREE.Group(); p.name = 'part_0'; g.add(p); return g; },
    loadSetupModel: (id: number) => (id === CREATURE_SETUP
      ? { defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 1.8 }], spheres: [], radius: 0.5, height: 1.8 }
      : { defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [], spheres: [], radius: 0, height: 0 }),
  };
  const som = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never, new THREE.Scene());
  som.setPlayerGuid(0x50000001);
  const obj = som.createObject(objectData({
    guid: 0x7a000001, name: 'Skyward Platform', weenieClassId: 1007961, itemType: 0x80,
    position: { landblock: 0xa9b40001, x: 50, y: 50, z: height, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: PAD_SETUP, physicsState: state, objectDescFlags: 0, objScale: s,
  }));
  if (!obj) throw new Error('pad not created');
  for (let i = 0; i < creatures; i++) {
    som.createObject(objectData({
      guid: 0x7b000000 + i, name: 'Drudge', weenieClassId: 1, itemType: 0x10,
      position: { landblock: 0xa9b40001, x: 40 + (i % 20), y: 45 + Math.floor(i / 20), z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
      setupId: CREATURE_SETUP, physicsState: PhysicsState.ReportCollisions | PhysicsState.Gravity, objectDescFlags: 0,
    }));
  }
  const oc = new DungeonCollision();
  const objects = floorObjectRegistrar((x, z, range) => som.getFloorBlockersNear(x, z, range), physics);
  /** The ground a body dropping onto (dx, dz) from the pad's origin, from `fromY`, finds (lastGroundY = the terrain: no fallback to `fromY`). */
  const groundAt = (dx: number, dz: number, fromY: number, withObjects = true, waterDepth = 0) => outdoorBodyGround(
    servicesOf(oc, withObjects ? objects : null, waterDepth),
    obj.worldX + dx, obj.worldZ + dz, obj.worldX + dx, obj.worldZ + dz, fromY, TERRAIN);
  return { som, obj, oc, objects, groundAt };
}

describe('BUG.skyward-summit-fall-through - a pad is a floor outdoors (synthetic box)', () => {
  const physics = (id: number) => (id === PAD_SETUP ? boxModel() : null);

  it('the pad is a blocker the player can meet: HasPhysicsBSP, not Ethereal (IgnoreCollisions is not Ethereal)', () => {
    const { som, obj } = rig(physics, 1);
    expect(som.getBlockersNear(obj.worldX, obj.worldZ, 5).map((b) => b.guid)).toEqual([0x7a000001]);
  });

  it('scale 1: a body dropping onto the pad lands on its 0.4 m top, over the terrain at 0 (the live failure without it)', () => {
    const { groundAt } = rig(physics, 1);
    expect(groundAt(0, 0, 5.9, false)).toBe(TERRAIN);
    expect(groundAt(0, 0, 5.9)).toBeCloseTo(5.4, 3);
    expect(groundAt(0.9, -0.9, 5.9)).toBeCloseTo(5.4, 3);
  });

  it('scale 1: beside the 2 m slab the ground is the terrain', () => {
    const { groundAt } = rig(physics, 1);
    expect(groundAt(2.5, 0, 5.9)).toBe(TERRAIN);
  });

  it('scale 3 (the summit): the slab is 6 x 6 x 1.2 m, so 2.5 m from its centre is still on it and the top is 1.2 m up', () => {
    const { groundAt } = rig(physics, 3);
    expect(groundAt(0, 0, 7)).toBeCloseTo(6.2, 3);
    expect(groundAt(2.5, 0, 7)).toBeCloseTo(6.2, 3);
    expect(groundAt(-2.5, 2.5, 7)).toBeCloseTo(6.2, 3);
    expect(groundAt(3.5, 0, 7)).toBe(TERRAIN);
  });

  it('a body standing on the top keeps it frame after frame, and past the edge the ground is the terrain again', () => {
    const { obj, oc, objects } = rig(physics, 1);
    const step = (dx: number, y: number) => outdoorBodyGround(servicesOf(oc, objects),
      obj.worldX + dx, obj.worldZ, obj.worldX + dx + 0.1, obj.worldZ, y, TERRAIN) as number;
    let y = 5.4;
    for (let dx = -0.9; dx < 0.85; dx += 0.1) {
      y = step(dx, y);
      expect(y).toBeCloseTo(5.4, 3);
    }
    expect(step(1.4, y)).toBe(TERRAIN);
    // The pad is registered only for the query.
    expect(oc.hasCells).toBe(false);
  });

  it('an Ethereal slab is not a floor: a ghost platform (or an open door) is walked through', () => {
    const { som, obj, groundAt } = rig(physics, 1, 5, PAD_STATE | PhysicsState.Ethereal);
    expect(som.getFloorBlockersNear(obj.worldX, obj.worldZ, 5)).toEqual([]);
    expect(groundAt(0, 0, 5.9)).toBe(TERRAIN);
  });

  it('an object without HasPhysicsBSP is not a floor, whatever its shape (a creature collides by its cylinders)', () => {
    const { som, obj, groundAt } = rig(physics, 1, 5, PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions);
    expect(som.getBlockersNear(obj.worldX, obj.worldZ, 5).map((b) => b.guid)).toEqual([0x7a000001]);
    expect(som.getFloorBlockersNear(obj.worldX, obj.worldZ, 5)).toEqual([]);
    expect(groundAt(0, 0, 5.9)).toBe(TERRAIN);
  });

  it('the wade belongs to the terrain only: on the slab the ground is the slab\'s top, off it the terrain sinks by the depth', () => {
    const { groundAt } = rig(physics, 1);
    expect(groundAt(0, 0, 5.9, true, 0.3)).toBeCloseTo(5.4, 3);
    expect(groundAt(3, 0, 5.9, true, 0.3)).toBeCloseTo(TERRAIN - 0.3, 3);
  });

  it('the floor follow builds a blocker only for the objects that can be a floor: 200 creatures and one pad, one blocker', () => {
    const { som, obj, objects, oc } = rig(physics, 1, 5, PAD_STATE, 200);
    const built = vi.spyOn(som as unknown as { blockerOf(o: unknown): unknown }, 'blockerOf');
    const found = som.getFloorBlockersNear(obj.worldX, obj.worldZ, 15);
    expect(found.map((b) => b.guid)).toEqual([0x7a000001]);
    expect(built).toHaveBeenCalledTimes(1);
    built.mockClear();
    // The movement step's own set is every blocker in range: the reason the floor follow has its own.
    expect(som.getBlockersNear(obj.worldX, obj.worldZ, 15).length).toBe(201);
    expect(built).toHaveBeenCalledTimes(201);
    built.mockClear();
    outdoorBodyGround(servicesOf(oc, objects), obj.worldX, obj.worldZ, obj.worldX, obj.worldZ, 5.9, TERRAIN);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it('a registration that throws part-way leaves nothing in the shared world', () => {
    // Two slabs; the second one's model throws when its collision is built.
    const { obj, oc } = rig(physics, 1);
    const blockers = [
      { guid: 1, worldX: obj.worldX, worldY: obj.worldY, worldZ: obj.worldZ, collisionRadius: 0, setupId: PAD_SETUP, quat: IDENTITY, scale: 1, physicsState: PAD_STATE },
      { guid: 2, worldX: obj.worldX + 10, worldY: obj.worldY, worldZ: obj.worldZ, collisionRadius: 0, setupId: 0x02000bad, quat: IDENTITY, scale: 1, physicsState: PAD_STATE },
    ];
    const throwing = (id: number): ObjectPhysicsModel | null => {
      if (id === PAD_SETUP) return boxModel();
      const good = boxModel();
      // Two parts: the first registers, the second throws inside addGfxObjCollision.
      return { ...good, parts: [good.parts[0], { gfx: { physicsBSP: {}, vertexArray: {}, get physicsPolygons(): never { throw new Error('bad gfx'); } } as never, frame: good.parts[0].frame }] };
    };
    const registrar = floorObjectRegistrar(() => blockers, throwing);
    expect(() => registrar(oc, obj.worldX, obj.worldZ, 15)).toThrow('bad gfx');
    expect(oc.hasCells).toBe(false);
  });
});

const PORTAL = DAT_PATHS.portal;
const datPresent = existsSync(PORTAL);

describe.skipIf(!datPresent)('BUG.skyward-summit-fall-through - the real Setup 0x02000DB3 (needs DAT files)', () => {
  let physics: (id: number) => ObjectPhysicsModel | null;

  beforeAll(() => {
    const db = openDat(PORTAL);
    const sources = {
      loadSetupModel: (id: number) => { const b = db.getFileData(id); return b ? new SetupModel(new DatReader(b)) : null; },
      loadGfxObj: (id: number) => { const b = db.getFileData(id); return b ? new GfxObj(new DatReader(b)) : null; },
    };
    physics = (id) => resolveObjectPhysics(id, sources);
  });

  it('the Setup is a 2 x 2 x 0.4 m physics-BSP box: the pad state the server sends carries HasPhysicsBSP', () => {
    const m = physics(PAD_SETUP)!;
    expect(m.hasPhysicsBSP).toBe(true);
    expect(m.cylSpheres).toEqual([]);
    expect(m.spheres).toEqual([]);
  });

  it('scale 1: a body dropping onto the pad lands on its top, not the terrain under it', () => {
    const { groundAt } = rig((id) => physics(id), 1);
    expect(groundAt(0, 0, 5.9, false)).toBe(TERRAIN);
    expect(groundAt(0, 0, 5.9)).toBeCloseTo(5.4, 2);
  });

  it('scale 3 (the summit): the 6 x 6 x 1.2 m slab holds a body 2.5 m from its centre at 1.2 m', () => {
    const { groundAt } = rig((id) => physics(id), 3);
    expect(groundAt(0, 0, 7)).toBeCloseTo(6.2, 2);
    expect(groundAt(2.5, 2.5, 7)).toBeCloseTo(6.2, 2);
    expect(groundAt(3.5, 0, 7)).toBe(TERRAIN);
  });
});
