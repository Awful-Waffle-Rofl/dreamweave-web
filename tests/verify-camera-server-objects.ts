/**
 * BUG.camera-through-server-objects - the third-person camera boom meets the
 * server's world objects: a closed door or gate, a chest, a statue, a missile
 * in flight. Creatures, players and Ethereal objects never block it.
 *
 * Retail: SmartBox::update_viewer @ 00453ce0 sweeps the 0.3 m viewer sphere
 * (IsViewer mover) and CPhysicsObj::FindObjCollisions @ 0050f050 returns OK
 * for a creature collidee and for an Ethereal one; any other blocks by its
 * part BSPs at the current animation frame (HasPhysicsBSP), else CylSpheres,
 * else Spheres.
 *
 * The last describe (the real door, Setup 0x020019FF) needs the end-of-retail portal.dat: run with
 * ACJS_DAT_DIR=$HOME/ace-dats, or it is skipped (and the run still prints passed).
 *
 * Driven through the real ServerObjectManager (createObject, the door's
 * animation) -> getViewerBlockersNear -> ViewerObjectSweep.clip, the camera
 * step's own path, on the synthetic door (CI) and on the real DAT door.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { ItemType, ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import type { CreatureBlocker } from '../packages/renderer/src/world/CreatureCollision.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { boomDistanceWithObjects, createViewerObjectSweep, type ViewerBlockerSource } from '../packages/renderer/src/scene/ViewerObjectSweep.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import {
  DOOR_CELL, DOOR_STATE, OFF, ON, SYN_SETUP, SYN_TABLE, makeDoor, motionEvent, objectData, synPhysics, synPortal, tick,
  type DoorRig,
} from './_harness/doorFixture.js';

const R = 0.3;
const BOOM = 6;

/** One camera-step call for a boom along (bx, bz) in the AC ground plane, from the door-relative AC point `from`, at pivot height `up` above the floor. */
function clip(rig: DoorRig, sweep: ReturnType<typeof createViewerObjectSweep>, from: { x: number; y: number }, dir: { x: number; y: number }, up = 1.5, base = BOOM): number {
  const pivot = new THREE.Vector3(rig.ox + from.x, rig.floor + up, rig.oy + from.y);
  // THREE (x, y up, z) = AC (x, z up, y)
  return sweep.clip(rig.som, pivot, dir.x, 0, dir.y, BOOM, base);
}

// -- the synthetic door -----------------------------------------------

describe('synthetic door: the boom meets a closed door, not an open leaf out of its line (CI)', () => {
  // The slab is hinged at the origin; closed it spans y in [0, 2] at x in [-0.1, 0.1]; open it lies along -X at y in [-0.1, 0.1].
  const mk = (initial: number, rot?: { w: number; z: number }) => {
    const r = makeDoor({ portal: synPortal(), setupId: SYN_SETUP, motionTableId: SYN_TABLE, physics: synPhysics, numParts: 1, initial, state: DOOR_STATE, rot });
    r.som.objectPhysics = r.physics; // main.ts sets it; the candidate cull reads each model's reach from it
    return r;
  };
  /** Along +X through the doorway at y = 1 (the closed slab's middle). */
  const throughDoorway = (r: DoorRig, s: ReturnType<typeof createViewerObjectSweep>) => clip(r, s, { x: -3, y: 1 }, { x: 1, y: 0 });
  /** Along +Y at x = -1 (the open leaf's line, clear of the closed slab). */
  const acrossOpenLeaf = (r: DoorRig, s: ReturnType<typeof createViewerObjectSweep>) => clip(r, s, { x: -1, y: -3 }, { x: 0, y: 1 });

  it('closed: the boom stops a viewer radius short of the slab face; the open leaf\'s line is clear', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    expect(throughDoorway(r, s)).toBeCloseTo(3 - 0.1 - R, 1);
    expect(acrossOpenLeaf(r, s)).toBe(BOOM);
  });

  it('open (the leaf swung out of the doorway): the doorway no longer clips and the leaf clips its own line', () => {
    const r = mk(ON);
    tick(r.som, 0.1);
    const s = createViewerObjectSweep(r.physics);
    expect(throughDoorway(r, s)).toBe(BOOM);
    expect(acrossOpenLeaf(r, s)).toBeCloseTo(3 - 0.1 - R, 1);
  });

  it('the cached collision follows the door as it swings shut', () => {
    const r = mk(ON);
    tick(r.som, 0.1);
    const s = createViewerObjectSweep(r.physics);
    expect(throughDoorway(r, s)).toBe(BOOM);
    r.som.handleMovementEvent(motionEvent(r.guid, OFF) as never);
    tick(r.som, 2);
    expect(throughDoorway(r, s)).toBeCloseTo(3 - 0.1 - R, 1);
    expect(s.size).toBe(1);
  });

  it('an Ethereal door (a held-open or opening one) does not clip', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    expect(throughDoorway(r, s)).toBeLessThan(BOOM);
    r.som.getObject(r.guid)!.physicsState |= PhysicsState.Ethereal;
    expect(throughDoorway(r, s)).toBe(BOOM);
  });

  it('a creature or a player never clips, whatever its shape', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    const door = r.som.getObject(r.guid)!;
    door.itemType = ItemType.Creature;
    expect(throughDoorway(r, s)).toBe(BOOM);
    door.itemType = 0x80;
    door.objectDescFlags |= ObjectDescriptionFlag.Player;
    expect(throughDoorway(r, s)).toBe(BOOM);
    door.objectDescFlags &= ~ObjectDescriptionFlag.Player;
    expect(throughDoorway(r, s)).toBeLessThan(BOOM);
  });

  it('the boom is only swept as far as the landblock already left it, and has no 0.5 m floor', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    // Already clipped to 2 m by a wall: the door at 2.6 m changes nothing.
    expect(clip(r, s, { x: -3, y: 1 }, { x: 1, y: 0 }, 1.5, 2)).toBe(2);
    // Standing 0.5 m from the slab's centre, 0.4 from its face: the sphere centre reaches 0.1 m (retail has no minimum boom, BUG.camera-wall-clip-surface).
    expect(clip(r, s, { x: -0.5, y: 1 }, { x: 1, y: 0 })).toBeCloseTo(0.1, 1);
  });

  it('a door beyond the boom\'s end does not clip', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    // 3 m to the slab face; a 2.6 m boom leaves the viewer sphere 0.1 m short of it.
    const pivot = new THREE.Vector3(r.ox - 3, r.floor + 1.5, r.oy + 1);
    expect(s.clip(r.som, pivot, 1, 0, 0, 2.6, 2.6)).toBe(2.6);
  });

  it('forgets a deleted object and drops what the camera left behind', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    throughDoorway(r, s);
    expect(s.size).toBe(1);
    s.forget(r.guid);
    expect(s.size).toBe(0);
    throughDoorway(r, s);
    // far from the door for a long time: the entry goes
    for (let i = 0; i < 1600; i++) clip(r, s, { x: -300, y: 1 }, { x: 1, y: 0 });
    expect(s.size).toBe(0);
  });

  it('a static door keeps one collision, and one that moves or turns every frame builds none', () => {
    const r = mk(OFF);
    const spy = vi.spyOn(DungeonCollision.prototype, 'sweepSphereScratch');
    const adds = vi.spyOn(DungeonCollision.prototype, 'addGfxObjCollision');
    try {
      const s = createViewerObjectSweep(r.physics);
      for (let i = 0; i < 50; i++) throughDoorway(r, s);
      expect(adds).toHaveBeenCalledTimes(1);
      expect(new Set(spy.mock.contexts).size).toBe(1);
      // The door slides and turns a little every frame (a moving object, or a pose the server keeps updating).
      const door = r.som.getObject(r.guid)!;
      for (let i = 0; i < 60; i++) {
        door.worldZ += 0.02;
        const rec = door.record!, half = i * 0.01 / 2; // the door's record pose: a turn about the up axis, and its position
        rec.quat[0] = 0; rec.quat[1] = Math.sin(half); rec.quat[2] = 0; rec.quat[3] = Math.cos(half);
        rec.pos[0] = door.worldX; rec.pos[1] = door.worldY; rec.pos[2] = door.worldZ;
        throughDoorway(r, s);
      }
      expect(adds).toHaveBeenCalledTimes(1);
      expect(new Set(spy.mock.contexts).size).toBe(1);
    } finally { spy.mockRestore(); adds.mockRestore(); }
  });

  it('a door turned 90 degrees clips along its turned slab (the boom is carried into the door\'s own frame)', () => {
    const r = mk(OFF, { w: Math.SQRT1_2, z: Math.SQRT1_2 });
    const s = createViewerObjectSweep(r.physics);
    // Turned a quarter about +Z the slab spans x in [-2, 0] at y in [-0.1, 0.1]; along +Y at x = -1 it stops 0.3 m short of y = -0.1.
    expect(clip(r, s, { x: -1, y: -3 }, { x: 0, y: 1 })).toBeCloseTo(3 - 0.1 - R, 1);
    expect(clip(r, s, { x: -3, y: 1 }, { x: 1, y: 0 })).toBe(BOOM);
  });

  it('a pivot already overlapping the door is not pulled in: the boom is kept', () => {
    const r = mk(OFF);
    const s = createViewerObjectSweep(r.physics);
    // 0.2 m from the slab face (inside the 0.3 m viewer sphere), facing it.
    expect(clip(r, s, { x: -0.3, y: 1 }, { x: 1, y: 0 })).toBe(BOOM);
    // 0.4 m from its face is a real contact 0.1 m on (no 0.5 m floor).
    expect(clip(r, s, { x: -0.5, y: 1 }, { x: 1, y: 0 })).toBeCloseTo(0.1, 1);
  });

  it('a model built across a streamed dat miss is not kept: it is cached once the dat is resident', () => {
    const r = mk(OFF);
    let resident = false;
    // The model resolves every time, but while the dat is not resident each lookup notes a streamed miss (a part GfxObj not loaded yet).
    const s = createViewerObjectSweep((id) => { if (!resident) noteDatMiss(); return r.physics(id); });
    const contact = 3 - 0.1 - R;
    expect(throughDoorway(r, s)).toBeCloseTo(contact, 1);
    expect(s.size).toBe(0);
    expect(throughDoorway(r, s)).toBeCloseTo(contact, 1);
    expect(s.size).toBe(0);
    resident = true;
    expect(throughDoorway(r, s)).toBeCloseTo(contact, 1);
    expect(s.size).toBe(1);
  });
});

// -- shapes without a BSP ---------------------------------------------

describe('cylinder and sphere objects block by their shapes', () => {
  const IDQ = { w: 1, x: 0, y: 0, z: 0 };
  const model = (over: Partial<ObjectPhysicsModel>): ObjectPhysicsModel => ({
    parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 }, ...over,
  });
  const cyl = model({ cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 2 }] });
  const sph = model({ spheres: [{ origin: { x: 0, y: 0, z: 1 }, radius: 0.5 }] });
  const physics = (id: number) => (id === 1 ? cyl : id === 2 ? sph : null);
  // THREE (x east, y up, z north) = AC (x, z, y); AC origin (100, 50), floor 10.
  const blocker = (setupId: number, state = 0, dx = 0): CreatureBlocker => ({
    guid: 0x100 + setupId, worldX: 100 + dx, worldY: 10, worldZ: 50, collisionRadius: 1, setupId, quat: IDQ, scale: 1, physicsState: state,
  });
  const source = (...bs: CreatureBlocker[]): ViewerBlockerSource => ({ getViewerBlockersNear: (_x, _z, _r, out = []) => { out.length = 0; out.push(...bs); return out; } });
  const pivot = new THREE.Vector3(97, 11, 50);

  it('a CylSphere object clips at its side', () => {
    const s = createViewerObjectSweep(physics);
    expect(s.clip(source(blocker(1)), pivot, 1, 0, 0, BOOM, BOOM)).toBeCloseTo(3 - 0.5 - R, 1);
  });

  it('a Sphere-only object clips at its surface', () => {
    const s = createViewerObjectSweep(physics);
    expect(s.clip(source(blocker(2)), pivot, 1, 0, 0, BOOM, BOOM)).toBeCloseTo(3 - 0.5 - R, 1);
  });

  it('a CylSphere object passes a boom above it and one off to the side', () => {
    const s = createViewerObjectSweep(physics);
    expect(s.clip(source(blocker(1)), new THREE.Vector3(97, 13, 50), 1, 0, 0, BOOM, BOOM)).toBe(BOOM);
    expect(s.clip(source(blocker(1)), new THREE.Vector3(97, 11, 52), 1, 0, 0, BOOM, BOOM)).toBe(BOOM);
  });

  it('a blocker beyond the boom\'s end (maxDist + the viewer radius) does not clip', () => {
    const s = createViewerObjectSweep(physics);
    // the cylinder's near face is 3 - 0.5 = 2.5 m out; its sphere-centre contact is 2.2 m
    expect(s.clip(source(blocker(1)), pivot, 1, 0, 0, 2.2, 2.2)).toBeCloseTo(2.2, 1);
    expect(s.clip(source(blocker(1)), pivot, 1, 0, 0, 2.1, 2.1)).toBe(2.1);
    // a cylinder 5 m further on is 7.2 m to contact: past a 6 m boom
    expect(s.clip(source(blocker(1, 0, 5)), pivot, 1, 0, 0, BOOM, BOOM)).toBe(BOOM);
  });

  it('the boom rising over the object clears it; one aimed down at it does not', () => {
    const s = createViewerObjectSweep(physics);
    // 3 m out the rising boom is 3 m higher than the cylinder's 2 m top
    expect(s.clip(source(blocker(1)), pivot, 1, 1, 0, BOOM, BOOM)).toBe(BOOM);
    expect(s.clip(source(blocker(1)), new THREE.Vector3(97, 13, 50), 1, -0.5, 0, BOOM, BOOM)).toBeLessThan(BOOM);
  });

  it('a pivot already inside a shape keeps the boom (getCameraDistance\'s cylinder rule), whatever the shape', () => {
    const s = createViewerObjectSweep(physics);
    // Cylinder at x = 100, radius 0.5: the viewer sphere overlaps it within 0.8 m of its axis.
    expect(s.clip(source(blocker(1)), new THREE.Vector3(99.3, 11, 50), 1, 0, 0, BOOM, BOOM)).toBe(BOOM);
    // 0.9 m from the axis is clear of the 0.8 m overlap: a real contact 0.1 m on (no 0.5 m floor).
    expect(s.clip(source(blocker(1)), new THREE.Vector3(99.1, 11, 50), 1, 0, 0, BOOM, BOOM)).toBeCloseTo(0.1, 1);
    // A sphere at the pivot itself (a projectile spawned on the player), and one just behind it.
    expect(s.clip(source(blocker(2)), new THREE.Vector3(100, 11, 50), 1, 0, 0, BOOM, BOOM)).toBe(BOOM);
    expect(s.clip(source(blocker(2)), new THREE.Vector3(100.5, 11, 50), -1, 0, 0, BOOM, BOOM)).toBe(BOOM);
  });

  it('a missile flying every frame constructs no collision: one shared scratch holds each shape for its sweep only', () => {
    const s = createViewerObjectSweep(physics);
    const spy = vi.spyOn(DungeonCollision.prototype, 'sweepSphereScratch');
    try {
      const results: number[] = [];
      for (let i = 0; i < 100; i++) {
        const b = blocker(2, 0, -2 + i * 0.05); // from 1 m ahead of the pivot (x = 98 + ...) on
        results.push(s.clip(source(b), pivot, 1, 0, 0, BOOM, BOOM));
      }
      expect(new Set(spy.mock.contexts).size).toBe(1);
      expect(s.size).toBe(0);
      // blocker(2) sits at x = 100 + dx; the pivot at 97: contact at 3 + dx - 0.5 - 0.3 while it is ahead
      expect(results[60]).toBeCloseTo(3 + (-2 + 60 * 0.05) - 0.5 - R, 1);
    } finally { spy.mockRestore(); }
  });

  it('the nearest of several blockers wins', () => {
    const s = createViewerObjectSweep(physics);
    expect(s.clip(source(blocker(1, 0, 3), blocker(2)), pivot, 1, 0, 0, BOOM, BOOM)).toBeCloseTo(3 - 0.5 - R, 1);
  });
});

// -- who blocks (ServerObjectManager.getViewerBlockersNear) -----------

describe('getViewerBlockersNear: the retail viewer filter', () => {
  const smr = {
    createSetupMeshWithOverrides: () => new THREE.Group(),
    loadSetupModel: () => ({ defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [], spheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.3 }], radius: 0.5, height: 1 }),
  };
  const som = () => {
    const m = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never);
    m.setPlayerGuid(0x50000001);
    return m;
  };
  let nextGuid = 0x7000;
  const add = (m: ServerObjectManager, over: Parameters<typeof objectData>[0]) => m.createObject(objectData({
    guid: nextGuid++, name: 'obj', setupId: 0x02000f77, itemType: 0x80,
    position: { landblock: DOOR_CELL, x: 100, y: 120, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 },
    physicsState: DOOR_STATE, ...over,
  }))!;
  const near = (m: ServerObjectManager) => {
    const o = [...m.getAllObjects().values()][0];
    return m.getViewerBlockersNear(o.worldX, o.worldZ, 30).map((b) => b.guid);
  };

  it('a door, a chest and a statue block; a creature, a player and an Ethereal object do not', () => {
    const m = som();
    const door = add(m, {});
    add(m, { itemType: ItemType.Creature });
    add(m, { objectDescFlags: ObjectDescriptionFlag.Player });
    add(m, { physicsState: DOOR_STATE | PhysicsState.Ethereal });
    const chest = add(m, { physicsState: 0, objectDescFlags: 0 });
    expect(near(m).sort()).toEqual([door.guid, chest.guid].sort());
  });

  it('a creature blocks the player (getBlockersNear) but not the camera', () => {
    const m = som();
    const c = add(m, { itemType: ItemType.Creature, physicsState: 0 });
    m.objectPhysics = () => ({ parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.3 }], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 } });
    c.blockRadius = 0.5;
    expect(m.getBlockersNear(c.worldX, c.worldZ, 30).map((b) => b.guid)).toEqual([c.guid]);
    expect(near(m)).toEqual([]);
  });

  it('a missile in flight blocks the camera (and not the player); an Ethereal one does not', () => {
    const m = som();
    const bolt = add(m, { physicsState: PhysicsState.Missile | PhysicsState.ReportCollisions, velocityX: 0, velocityY: 0, velocityZ: 0 });
    const soft = add(m, { physicsState: PhysicsState.Missile | PhysicsState.Ethereal });
    expect(near(m)).toEqual([bolt.guid]);
    expect(near(m)).not.toContain(soft.guid);
    expect(m.getBlockersNear(bolt.worldX, bolt.worldZ, 30)).toEqual([]);
  });

  it('a wielded or out-of-world object does not block', () => {
    const m = som();
    const held = add(m, {});
    held.wielderId = 0x50000001;
    const gone = add(m, {});
    gone.outOfWorld = true;
    expect(near(m)).toEqual([]);
  });

  it('with the boom\'s end given, only objects near its ground track are returned', () => {
    const m = som();
    const on = add(m, { position: { landblock: DOOR_CELL, x: 105, y: 120, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 } });
    add(m, { position: { landblock: DOOR_CELL, x: 105, y: 130, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 } });
    const out: CreatureBlocker[] = [];
    const wp = (x: number, y: number) => ({ x: m.getObject(on.guid)!.worldX + x, z: m.getObject(on.guid)!.worldZ + y });
    const start = wp(-5, 0), end = wp(5, 0);
    expect(m.getViewerBlockersNear(start.x, start.z, 20, out, end.x, end.z).map((b) => b.guid)).toEqual([on.guid]);
    expect(out).toHaveLength(1);
  });
});

// -- the camera step's composition -------------------------------------

describe('boomDistanceWithObjects: what main.ts runs after the landblock clip', () => {
  const door = () => makeDoor({ portal: synPortal(), setupId: SYN_SETUP, motionTableId: SYN_TABLE, physics: synPhysics, numParts: 1, initial: OFF, state: DOOR_STATE });
  const pivotAt = (r: DoorRig) => new THREE.Vector3(r.ox - 3, r.floor + 1.5, r.oy + 1);

  it('clips the landblock distance by the door', () => {
    const r = door();
    const s = createViewerObjectSweep(r.physics);
    expect(boomDistanceWithObjects(s, r.som, pivotAt(r), 1, 0, 0, BOOM, BOOM)).toBeCloseTo(3 - 0.1 - R, 1);
    // ... and never lengthens what the landblock already clipped
    expect(boomDistanceWithObjects(s, r.som, pivotAt(r), 1, 0, 0, BOOM, 1.5)).toBe(1.5);
  });

  it('no manager (not in the world yet): the landblock distance, unchanged', () => {
    const s = createViewerObjectSweep(() => null);
    expect(boomDistanceWithObjects(s, null, new THREE.Vector3(), 1, 0, 0, BOOM, 4.2)).toBe(4.2);
    expect(boomDistanceWithObjects(s, undefined, new THREE.Vector3(), 1, 0, 0, BOOM, 4.2)).toBe(4.2);
  });

  it('first person / a zero boom: unchanged, and the manager is not asked', () => {
    const r = door();
    const s = createViewerObjectSweep(r.physics);
    const spy = vi.spyOn(r.som, 'getViewerBlockersNear');
    expect(boomDistanceWithObjects(s, r.som, pivotAt(r), 1, 0, 0, 0, 0.7)).toBe(0.7);
    expect(boomDistanceWithObjects(s, r.som, pivotAt(r), 0, 0, 0, BOOM, BOOM)).toBe(BOOM);
    expect(spy).not.toHaveBeenCalled();
  });

  it('no blockers near: unchanged', () => {
    const r = door();
    const s = createViewerObjectSweep(r.physics);
    expect(boomDistanceWithObjects(s, r.som, new THREE.Vector3(r.ox - 300, r.floor + 1.5, r.oy + 300), 1, 0, 0, BOOM, 5.5)).toBe(5.5);
  });
});

// -- an object that reaches further than its Setup radius ---------------

describe('a part BSP far from its origin is still a candidate', () => {
  const IDQ = { w: 1, x: 0, y: 0, z: 0 };
  // The synthetic slab (x in [-0.1, 0.1], y in [0, 2] part-local) placed 4 m up the object's +Y: a wide gate hinged at one end.
  const base = synPhysics(SYN_SETUP)!;
  const far: ObjectPhysicsModel = { ...base, parts: [{ ...base.parts[0], frame: { origin: { x: 0, y: 4, z: 0 }, orientation: IDQ } }] };
  const rig = () => {
    const smr = {
      createSetupMeshWithOverrides: () => new THREE.Group(),
      loadSetupModel: () => ({ defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [], spheres: [], radius: 0.5, height: 1 }),
    };
    const m = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never);
    m.setPlayerGuid(0x50000001);
    m.objectPhysics = () => far;
    const o = m.createObject(objectData({
      guid: 0x7100, name: 'gate', setupId: 0x02000f78, itemType: 0x80, physicsState: DOOR_STATE,
      position: { landblock: DOOR_CELL, x: 100, y: 120, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 },
    }))!;
    return { m, o };
  };

  it('is returned for a boom passing 5 m from the origin, and clips it', () => {
    const { m, o } = rig();
    expect(o.collisionRadius).toBeLessThan(1);
    const pivot = new THREE.Vector3(o.worldX - 3, o.worldY + 1.5, o.worldZ + 5);
    const s = createViewerObjectSweep(() => far);
    expect(m.getViewerBlockersNear(pivot.x, pivot.z, 12, [], pivot.x + 6, pivot.z)).toHaveLength(1);
    expect(s.clip(m, pivot, 1, 0, 0, BOOM, BOOM)).toBeCloseTo(3 - 0.1 - R, 1);
  });

  it('is not returned for a boom beyond its reach', () => {
    const { m, o } = rig();
    expect(m.getViewerBlockersNear(o.worldX - 3, o.worldZ + 14, 20, [], o.worldX + 3, o.worldZ + 14)).toHaveLength(0);
  });
});

// -- the real door ----------------------------------------------------

const SETUP = 0x020019ff;
const TABLE = 0x09000202;

// With ACJS_DAT_DIR set the DATs must be found, or the run reports passed without having tested the real door.
it.skipIf(!process.env.ACJS_DAT_DIR)('ACJS_DAT_DIR names a folder holding client_portal.dat', () => {
  expect(existsSync(DAT_PATHS.portal)).toBe(true);
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('end of retail: door Setup 0x020019FF (MotionTable 0x09000202)', () => {
  let db: DatDatabase;
  let physics: (id: number) => ObjectPhysicsModel | null;
  beforeAll(() => {
    db = openDat(DAT_PATHS.portal);
    const cache = new Map<number, ObjectPhysicsModel | null>();
    const src = {
      loadSetupModel: (id: number) => { const d = db.getFileData(id); return d ? new SetupModel(new DatReader(d)) : null; },
      loadGfxObj: (id: number) => { const d = db.getFileData(id); return d ? new GfxObj(new DatReader(d)) : null; },
    };
    physics = (id) => { if (!cache.has(id)) cache.set(id, resolveObjectPhysics(id, src)); return cache.get(id)!; };
  });
  const rig = (initial: number) => makeDoor({ portal: db, setupId: SETUP, motionTableId: TABLE, physics, numParts: 3, initial, state: DOOR_STATE });
  // Closed, the leaf spans x in [-0.95, 0.97] across the doorway (its normal is Y); open (frame 29) it lies along x ~ -0.95, y in [-1.9, 0].
  const throughDoorway = (r: DoorRig, s: ReturnType<typeof createViewerObjectSweep>) => clip(r, s, { x: 0, y: 4 }, { x: 0, y: -1 });
  const acrossOpenLeaf = (r: DoorRig, s: ReturnType<typeof createViewerObjectSweep>) => clip(r, s, { x: 1.5, y: -1 }, { x: -1, y: 0 });

  it('closed (Off): the doorway clips the boom near the leaf; the open leaf\'s line is clear', () => {
    const r = rig(OFF);
    tick(r.som, 0.1);
    const s = createViewerObjectSweep(physics);
    const d = throughDoorway(r, s);
    expect(d).toBeGreaterThan(3.0);
    expect(d).toBeLessThan(3.9);
    expect(acrossOpenLeaf(r, s)).toBe(BOOM);
  });

  it('open (On): the doorway is clear and the open leaf clips its own line', () => {
    const r = rig(ON);
    tick(r.som, 0.1);
    const s = createViewerObjectSweep(physics);
    expect(throughDoorway(r, s)).toBe(BOOM);
    const d = acrossOpenLeaf(r, s);
    expect(d).toBeGreaterThan(1.8);
    expect(d).toBeLessThan(2.6);
  });
});
