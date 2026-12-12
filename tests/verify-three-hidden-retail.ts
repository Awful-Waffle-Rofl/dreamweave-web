/**
 * three draws a Hidden-only object the way retail does (decomp build 11.4186):
 *  - CPhysicsObj::set_hidden @ 00514c60 sets 0x4000 and no-draws only the CHILDREN (held items); nothing in the draw
 *    path reads 0x4000, so a Hidden-only object is DRAWN. set_nodraw @ 0050fca0 -> CPartArray::SetNoDrawInternal
 *    @ 00518300 no-draws the object's own parts.
 *  - CPhysicsObj::UpdatePositionInternal @ 00512c30 skips CPartArray::Update (the sequence step) while 0x4000 is set.
 *  - CPhysicsPart::Draw @ 0050d7a0 skips a no-draw part, so the select pass cannot find it.
 * Everything here goes through the real ServerObjectManager and real THREE objects: what the runtime receives is the
 * mesh visibility, the held copies' visibility, the AnimatedEntity.update calls and the pick result.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { attachHeldChild } from '../packages/renderer/src/models/WieldedItemVisual.js';

const HOLDER = 0x50000001;
const SWORD = 0x80000010;
const ARROW = 0x80000011;

function createData(guid: number, physicsState: number): CreateObjectData {
  return {
    guid, name: 'x', weenieClassId: 1, itemType: 0x10,
    position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: 0x02000001, motionTableId: 0, iconId: 0,
    physicsState, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6,
    velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
    iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
  } as CreateObjectData;
}

const BOX = new THREE.BoxGeometry(1, 1, 1);
const MAT = new THREE.MeshBasicMaterial();

/** A setup-shaped mesh: a root group with one part mesh, `part_0`. */
function setupMesh(): THREE.Group {
  const g = new THREE.Group();
  const p = new THREE.Mesh(BOX, MAT);
  p.name = 'part_0';
  g.add(p);
  return g;
}

function rig(physicsState = 0) {
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = setupMesh;
  const holder = som.createObject(createData(HOLDER, physicsState))!;
  holder.mesh!.position.set(0, 0, 0);
  holder.mesh!.updateMatrixWorld(true);
  /** Hang a held copy (a box `dz` above its parent part) on `part` of `root`, as main.ts attachWieldedToCreature does. */
  const hold = (root: THREE.Object3D, part: THREE.Object3D, guid: number, dz: number): THREE.Group => {
    const copy = setupMesh();
    copy.position.set(0, 0, dz);
    attachHeldChild(root, part, copy, 1, guid);
    return copy;
  };
  return { som, holder, hold };
}

/** True when every node from `n` up to the scene root is visible: what three would draw. */
function drawn(n: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = n; o; o = o.parent) if (!o.visible) return false;
  return true;
}

describe('a Hidden-only root is drawn', () => {
  it('the mesh stays visible under Hidden alone; NoDraw (alone or with Hidden) still hides it', () => {
    const { som, holder } = rig();
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    expect(holder.mesh!.visible).toBe(true);
    som.setPhysicsState(HOLDER, PhysicsState.NoDraw, 2);
    expect(holder.mesh!.visible).toBe(false);
    som.setPhysicsState(HOLDER, PhysicsState.Hidden | PhysicsState.NoDraw, 3);
    expect(holder.mesh!.visible).toBe(false);
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 4);
    expect(holder.mesh!.visible).toBe(true);
  });

  it('is created visible, and a frame pass keeps it so', () => {
    const { som, holder } = rig(PhysicsState.Hidden);
    expect(holder.mesh!.visible).toBe(true);
    som.updateInteriorVisibility(() => undefined);
    expect(holder.mesh!.visible).toBe(true);
  });

  it('is still subject to the cell, out-of-world and lost-cell culls', () => {
    const { som, holder } = rig(PhysicsState.Hidden);
    holder.lostCell = true;
    som.updateInteriorVisibility(() => undefined);
    expect(holder.mesh!.visible).toBe(false);
    holder.lostCell = false;
    holder.outOfWorld = true;
    som.updateInteriorVisibility(() => undefined);
    expect(holder.mesh!.visible).toBe(false);
    holder.outOfWorld = false;
    som.updateInteriorVisibility(() => undefined);
    expect(holder.mesh!.visible).toBe(true);
  });
});

describe('a Hidden holder no-draws only its direct held copies (set_hidden @ 00514c60)', () => {
  it('hides the held copy, keeps the holder\'s own part, and the copy returns when the bit clears', () => {
    const { som, holder, hold } = rig();
    const part = holder.mesh!.getObjectByName('part_0')!;
    const sword = hold(holder.mesh!, part, SWORD, 5);
    som.updateInteriorVisibility(() => undefined);
    expect(drawn(sword)).toBe(true);

    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    expect(drawn(part)).toBe(true);
    expect(drawn(sword)).toBe(false);

    som.setPhysicsState(HOLDER, 0, 2);
    expect(drawn(sword)).toBe(true);
  });

  it('a copy attached while the holder is Hidden is hidden by the next frame pass (set_parent @ 00515a90)', () => {
    const { som, holder, hold } = rig(PhysicsState.Hidden);
    const sword = hold(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, SWORD, 5);
    expect(sword.visible).toBe(true);
    som.updateInteriorVisibility(() => undefined);
    expect(drawn(sword)).toBe(false);
  });

  it('a copy hidden for another reason is left alone by a holder that was never Hidden', () => {
    const { som, holder, hold } = rig();
    const sword = hold(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, SWORD, 5);
    som.updateInteriorVisibility(() => undefined);
    sword.visible = false; // e.g. a script's NoDraw hook
    som.updateInteriorVisibility(() => undefined);
    som.updateInteriorVisibility(() => undefined);
    expect(sword.visible).toBe(false);
  });

  it('retail clears every child\'s no-draw when Hidden clears, whatever hid it (set_hidden(0) @ 00514c60)', () => {
    const { som, holder, hold } = rig();
    const sword = hold(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, SWORD, 5);
    sword.visible = false; // hidden by something else first
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    expect(sword.visible).toBe(false);
    som.setPhysicsState(HOLDER, 0, 2);
    expect(sword.visible).toBe(true);
  });
});

describe('picking a Hidden object', () => {
  const rayDown = (): THREE.Raycaster => new THREE.Raycaster(new THREE.Vector3(0, 0, 20), new THREE.Vector3(0, 0, -1));

  it('a Hidden-only object can be picked (retail draws it, so the select pass finds it)', () => {
    const { som } = rig(PhysicsState.Hidden);
    expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(HOLDER);
  });

  it('the held item of a drawn holder is picked as the item; under a Hidden holder the ray goes to the holder', () => {
    const { som, holder, hold } = rig();
    // The item's own record (a held item is its own object); its own mesh stays out of the ray.
    const item = som.createObject(createData(SWORD, 0))!;
    item.mesh!.visible = false;
    const sword = hold(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, SWORD, 5);
    holder.mesh!.updateMatrixWorld(true);
    expect(sword.parent).toBeTruthy();
    expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(SWORD);

    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    holder.mesh!.updateMatrixWorld(true);
    expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(HOLDER);

    som.setPhysicsState(HOLDER, 0, 2);
    holder.mesh!.updateMatrixWorld(true);
    expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(SWORD);
  });

  it('a NoDraw object is still not pickable', () => {
    const { som } = rig(PhysicsState.NoDraw);
    expect(som.pickAtScreenPos(rayDown())).toBeNull();
  });
});

describe('a Hidden object is frozen (UpdatePositionInternal @ 00512c30 skips CPartArray::Update)', () => {
  function animatedRig(physicsState: number) {
    const r = rig(physicsState);
    const update = vi.fn();
    const mm = {
      activeMotionTable: null, currentStyleId: 0, animationPlayer: undefined, isDead: false, motionsPending: false,
      isHoldingForAnimation: false, animationMissed: false, getKeyframeTransforms: () => null, removeAllLinkAnimations: () => {},
    };
    r.som.registerAnimatedEntity(HOLDER, { motionManager: mm, update, group: new THREE.Group() } as never);
    return { ...r, update };
  }

  it('does not step the sequence while Hidden, steps it again when the bit clears', () => {
    const { som, update } = animatedRig(0);
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);

    update.mockClear();
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    som.updateAnimations(1 / 30);
    som.updateAnimations(1 / 30);
    expect(update).not.toHaveBeenCalled();

    som.setPhysicsState(HOLDER, 0, 2);
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('a Setup DefaultAnimation loop is frozen too, and resumes when the bit clears', () => {
    const { som, holder } = rig(0);
    const update = vi.fn();
    (som as unknown as { defaultAnims: Map<number, unknown> }).defaultAnims.set(HOLDER, {
      player: { update, getPartTransforms: () => [] }, mesh: holder.mesh, parts: [],
    });
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);
    update.mockClear();
    som.setPhysicsState(HOLDER, PhysicsState.Hidden, 1);
    som.updateAnimations(1 / 30);
    expect(update).not.toHaveBeenCalled();
    som.setPhysicsState(HOLDER, 0, 2);
    som.updateAnimations(1 / 30);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('an object created Hidden is never stepped', () => {
    const { som, update } = animatedRig(PhysicsState.Hidden);
    som.updateAnimations(1 / 30);
    expect(update).not.toHaveBeenCalled();
  });
});
