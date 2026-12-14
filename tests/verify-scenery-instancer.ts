/**
 * CORE.14 / PERF.1 — SceneryInstancer behavioral verification.
 *
 * C3-cl: the instancer's batching (buildInstances, the pool) went with the three scenery and furniture draws; what is left is the
 * placement matrix the landscape scenery builder composes (placementMatrix: the exact transform the old per-object path applied,
 * same quaternion composition, same AC Z-up -> three Y-up swaps, same FAITHFUL.199 ground-origin convention) and `hasModel`.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { SceneryInstancer } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import type { SceneryPlacement } from '../packages/renderer/src/terrain/SceneryGenerator.js';
import type { ObjectDesc } from '@ac/dat-parser';

const GFX_A = 0x01000001;
const MISSING = 0x01ffffff;

/** Minimal ObjectDesc stand-in — the instancer only reads baseLoc.orientation. */
function makeDesc(orientation = { w: 1, x: 0, y: 0, z: 0 }): ObjectDesc {
  return { baseLoc: { origin: { x: 0, y: 0, z: 0 }, orientation } } as unknown as ObjectDesc;
}

function makePlacement(objId: number, over: Partial<SceneryPlacement> = {}): SceneryPlacement {
  return {
    objId,
    x: 10, y: 20, z: 5,
    scale: 1,
    heading: 0,
    desc: makeDesc(),
    ...over,
  };
}

/** Fake ModelRenderer: each createMesh call returns a FRESH group whose
 *  children are per-surface meshes, like the real ModelRenderer. */
function makeModelSource(submeshesPerGfx = 1) {
  const createMesh = vi.fn((gfxObjId: number): THREE.Group | null => {
    if (gfxObjId === MISSING) return null;
    const group = new THREE.Group();
    for (let i = 0; i < submeshesPerGfx; i++) {
      group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial()));
    }
    return group;
  });
  return { createMesh };
}

const NO_SETUPS = { loadSetupModel: () => null };

/** The old un-batched path's transform, reproduced with a real Object3D. */
function oldPathWorldMatrix(p: SceneryPlacement, wx: number, wz: number): THREE.Matrix4 {
  const obj = new THREE.Object3D();
  if (p.scale !== 1) obj.scale.setScalar(p.scale);
  const baseRot = p.desc.baseLoc.orientation;
  const baseQuat = new THREE.Quaternion(-baseRot.x, -baseRot.z, -baseRot.y, baseRot.w);
  const headingQuat = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0), p.heading * Math.PI / 180,
  );
  obj.quaternion.copy(headingQuat).multiply(baseQuat);
  obj.position.set(wx + p.x, p.z, wz + p.y);
  obj.updateMatrixWorld(true);
  return obj.matrixWorld.clone();
}

function expectMatrixClose(actual: THREE.Matrix4, expected: THREE.Matrix4): void {
  for (let i = 0; i < 16; i++) {
    expect(actual.elements[i]).toBeCloseTo(expected.elements[i], 6);
  }
}

describe('SceneryInstancer.hasModel', () => {
  it('reports false for an unloadable model and true for a renderable one', () => {
    const inst = new SceneryInstancer(makeModelSource(), NO_SETUPS);
    expect(inst.hasModel(MISSING)).toBe(false);
    expect(inst.hasModel(GFX_A)).toBe(true);
  });
});

describe('SceneryInstancer.placementMatrix - transform fidelity vs the un-batched path', () => {
  it('plain placement: the matrix equals the old Object3D transform', () => {
    const p = makePlacement(GFX_A, { x: 33.5, y: 71.25, z: 12.125 });
    expectMatrixClose(SceneryInstancer.placementMatrix(p, 960, 1152), oldPathWorldMatrix(p, 960, 1152));
  });

  it('FAITHFUL.199 - placement Y is exact ground z, no baseLift', () => {
    // Tree GfxObjs carry shadow polygons below local Z=0; a bbox.min-based "baseLift" floated trunks ~1m off the ground.
    const p = makePlacement(GFX_A, { z: 41.625 });
    const pos = new THREE.Vector3().setFromMatrixPosition(SceneryInstancer.placementMatrix(p, 0, 0));
    expect(pos.y).toBe(41.625);
  });

  it('scaled + rotated placement (heading x baseLoc orientation) matches', () => {
    // Non-trivial base orientation: 90 degrees about AC Z (yaw)
    const s = Math.SQRT1_2;
    const p = makePlacement(GFX_A, { scale: 1.75, heading: 137, desc: makeDesc({ w: s, x: 0, y: 0, z: s }) });
    expectMatrixClose(SceneryInstancer.placementMatrix(p, 192, 384), oldPathWorldMatrix(p, 192, 384));
  });
});
