/**
 * BUG.chargen-preview-after-sweep: `DegradeLod.updateParts(viewer, worldScene)` degrades only the parts in the WORLD scene by their distance to the world camera. A part in any
 * other THREE.Scene (the front-door preview's viewport scenes, a portal-space scene) is held at level 0: before the filter, such a figure dropped to its last (INVALID) level once the
 * world camera had moved tens of kilometres away from the origin, and everything but the head vanished. Live code: main.ts passes `sceneManager.scene`. No DAT.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { DAT_ARRIVAL_COALESCE_MS, noteDatMiss, noteDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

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

describe('DegradeLod fallbacks (moved here from the select doll test: the doll no longer uses a degrade system)', () => {
  const BASE = 0x010004b9;
  const DETAIL = 0x01001797;
  const chain: DegradeChain = {
    infoId: 0x110007a0,
    degrades: [
      { gfxObjId: DETAIL, degradeMode: 1, minDist: 0, idealDist: 8, maxDist: 8 },
      { gfxObjId: BASE, degradeMode: 1, minDist: 2, idealDist: 10, maxDist: 10 },
    ],
    levelIds: [DETAIL, BASE],
    sortCenter: new THREE.Vector3(),
  };
  const basePart = () => {
    const part = new THREE.Group();
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    m.name = 'base';
    part.add(m);
    return part;
  };
  const detail = () => {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    return g;
  };

  it('a part whose level-0 GfxObj missed falls back to its own base instead of drawing nothing', () => {
    const lod = new DegradeLod(null);
    lod.setChain(BASE, chain);
    const part = basePart();
    lod.attachPart(part, BASE, () => { noteDatMiss(); return null; });
    expect(part.getObjectByName('base')!.visible).toBe(false);
    lod.fallBackToBase();
    expect(part.getObjectByName('base')!.visible).toBe(true);
    expect(lod.partCount).toBe(0);
    lod.dispose();
  });

  it('a disposed degrade system no longer hears DAT arrivals', async () => {
    const lod = new DegradeLod(null);
    lod.setChain(BASE, chain);
    lod.attachPart(basePart(), BASE, () => { noteDatMiss(); return null; });
    lod.dispose();
    noteDatMissResolved();
    await new Promise((r) => setTimeout(r, DAT_ARRIVAL_COALESCE_MS * 3));
    expect((lod as unknown as { retryUnresolved: boolean }).retryUnresolved).toBe(false);
  });
});
