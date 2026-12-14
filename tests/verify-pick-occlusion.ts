/**
 * VISUAL.stray-chest-name-label — the player's own model blocks the 3D find:
 * an object behind it is not under the mouse (no hover tooltip naming a chest
 * the player stands in front of). Real THREE meshes and raycaster.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { selfHitUnderRay } from '../packages/renderer/src/world/PickOcclusion.js';
import { ownBodyParts, pickRayOf } from '../packages/renderer/src/world/OwnBodyPick.js';
import { nearestPartHit, occluderNearer } from '@ac/world-geom/pickGeom.js';
import { applyPlayerModelLighting, type LightingCopies } from '../packages/renderer/src/world/SelectionLighting.js';

const box = (z: number): THREE.Mesh => {
  const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  m.position.set(0, 0, z);
  m.updateMatrixWorld(true);
  return m;
};
const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));

/** The own-body parts of a model the host would hand the find: none while the model is not drawn (first person). */
const selfParts = (model: THREE.Object3D | null) => (model && model.visible ? ownBodyParts(model, () => 0) : null);
/** The nearest hit distance on a target object's mesh (the pick's own distance in the host), undefined when missed. */
const targetDistance = (target: THREE.Object3D | null): number | undefined => (target ? ray.intersectObject(target, true)[0]?.distance : undefined);
const findsSelf = (model: THREE.Object3D | null, target: THREE.Object3D | null): boolean => !!selfHitUnderRay(pickRayOf(ray), selfParts(model), targetDistance(target));
const occluderIsNearer = (model: THREE.Object3D | null, target: THREE.Object3D | null): boolean => {
  const parts = selfParts(model);
  return !!parts && occluderNearer(nearestPartHit(pickRayOf(ray), parts)?.distance, targetDistance(target));
};

describe('the player in front of an object', () => {
  it('the player in front of the chest occludes it; behind it does not', () => {
    expect(occluderIsNearer(box(2), box(-2))).toBe(true);
    expect(occluderIsNearer(box(-4), box(-2))).toBe(false);
  });
  it('an invisible or missing player, or a ray that misses the player, never occludes', () => {
    const hidden = box(2); hidden.visible = false;
    expect(occluderIsNearer(hidden, box(-2))).toBe(false);
    expect(occluderIsNearer(null, box(-2))).toBe(false);
    const aside = box(2); aside.position.x = 5; aside.updateMatrixWorld(true);
    expect(occluderIsNearer(aside, box(-2))).toBe(false);
  });
});

describe('selfHitUnderRay — SWEEP1006B.player-input.player-own-body-can-t', () => {
  it('the player model is found when it is nearer than the nearest object, or when no object is hit', () => {
    expect(findsSelf(box(2), box(-2))).toBe(true);
    expect(findsSelf(box(2), null)).toBe(true);
    const aside = box(-2); aside.position.x = 5; aside.updateMatrixWorld(true);
    expect(findsSelf(box(2), aside)).toBe(true); // the object's mesh is not on the ray
  });
  it('an object in front of the player wins; a ray past the player finds no self', () => {
    expect(findsSelf(box(-4), box(-2))).toBe(false);
    const aside = box(2); aside.position.x = 5; aside.updateMatrixWorld(true);
    expect(findsSelf(aside, null)).toBe(false);
  });
  it('first person (model not drawn) never finds the player', () => {
    const hidden = box(2); hidden.visible = false;
    expect(findsSelf(hidden, null)).toBe(false);
    expect(findsSelf(null, box(-2))).toBe(false);
  });
  it('a tie goes to the object: the player must be strictly nearer', () => {
    expect(findsSelf(box(2), box(2))).toBe(false);
  });
});

describe('applyPlayerModelLighting — the found player blinks like any object', () => {
  it('lights the model with copies and restores the originals', () => {
    const model = new THREE.Group();
    const mat = new THREE.MeshLambertMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    model.add(mesh);
    const copies: LightingCopies = new Map();
    applyPlayerModelLighting(model, 'high', copies);
    expect(mesh.material).not.toBe(mat);
    expect(copies.size).toBe(1);
    applyPlayerModelLighting(model, 'restore', copies);
    expect(mesh.material).toBe(mat);
    expect(copies.size).toBe(0);
  });
});
