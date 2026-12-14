/**
 * BUG.chargen-preview-after-sweep: `DegradeLod.updateParts(viewer, worldScene)` degrades only the parts in the WORLD scene by their distance to the world camera. A part in any
 * other THREE.Scene (the front-door preview's viewport scenes, a portal-space scene) is held at level 0: before the filter, such a figure dropped to its last (INVALID) level once the
 * world camera had moved tens of kilometres away from the origin, and everything but the head vanished. Live code: main.ts passes `sceneManager.scene`. No DAT.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Meshes drawn: visible themselves and up every ancestor to `root`. */
function drawnMeshes(root: THREE.Object3D): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  root.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh); });
  return out;
}

describe('DegradeLod and a viewport scene (no DAT)', () => {
  it('a part in another scene is held at level 0 when the world scene is named; a world part still degrades', () => {
    // A two-level chain: level 0 to 10 m, then INVALID.
    const lod = new DegradeLod(null);
    const chain = {
      infoId: 0x11000001, levelIds: [0x01000001, 0], sortCenter: new THREE.Vector3(),
      degrades: [{ gfxobjId: 0x01000001, degradeMode: 1, minDist: 0, idealDist: 10, maxDist: 10 }, { gfxobjId: 0, degradeMode: 1, minDist: 0, idealDist: 3.4e38, maxDist: 3.4e38 }],
    } as any;
    lod.setChain(0x01000001, chain);
    const mk = (): THREE.Object3D => {
      const setup = new THREE.Group();
      const part = new THREE.Group();
      part.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
      setup.add(part);
      lod.attachPart(part, 0x01000001, () => null);
      return setup;
    };
    const world = new THREE.Scene();
    const view = new THREE.Scene();
    const inWorld = mk(); world.add(inWorld);
    const inView = mk(); view.add(inView);
    const far = new THREE.Vector3(40000, 0, 40000);
    lod.updateParts(far, world);
    expect(drawnMeshes(inWorld)).toHaveLength(0); // the world object past its last level: nothing
    expect(drawnMeshes(inView)).toHaveLength(1); // the viewport's: level 0
  });
});
