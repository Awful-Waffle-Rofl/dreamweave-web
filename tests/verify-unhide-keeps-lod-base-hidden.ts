/**
 * A part whose degrades[0] names another GfxObj draws that level, never its
 * base meshes (DegradeLod.attachPart hides them). Hiding the part
 * (translucency 1, a player's login Hidden state) and showing it again must
 * give back only what was drawn: the base meshes used to be marked undrawn
 * with everything else and came back visible on top of the detailed level,
 * so web characters drew the boxy low-poly body over the retail mesh.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';

const BASE = 0x010004b9; // Aluvian female chest (Smock), base GfxObj
const DETAIL = 0x01001797; // its degrades[0]: what retail draws up close
const chain: DegradeChain = {
  infoId: 0x110007a0,
  degrades: [
    { gfxObjId: DETAIL, degradeMode: 1, minDist: 0, idealDist: 8, maxDist: 8 },
    { gfxObjId: BASE, degradeMode: 1, minDist: 2, idealDist: 10, maxDist: 10 },
  ],
  levelIds: [DETAIL, BASE],
  sortCenter: new THREE.Vector3(),
};

function setup() {
  const lod = new DegradeLod(null);
  lod.setChain(BASE, chain);
  const scene = new THREE.Scene();
  const obj = new THREE.Group();
  obj.userData[DegradeLod.NO_DEGRADE_KEY] = true; // the player's own model
  const part = new THREE.Group();
  part.name = 'part_9';
  const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
  baseMesh.name = 'base';
  part.add(baseMesh);
  obj.add(part);
  scene.add(obj);
  const build = () => {
    const g = new THREE.Group();
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial());
    m.name = 'detail';
    g.add(m);
    return g;
  };
  expect(lod.attachPart(part, BASE, build, obj)).toBe(true);
  return { lod, scene, obj, part };
}

/** Names of the meshes that actually draw (every ancestor up to the part visible). */
function drawn(part: THREE.Object3D): string[] {
  const out: string[] = [];
  part.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh) return;
    for (let n: THREE.Object3D | null = o; n && n !== part; n = n.parent) if (!n.visible) return;
    out.push(o.name);
  });
  return out.sort();
}

describe('un-hiding a part keeps the base meshes DegradeLod swapped out', () => {
  it('draws only the detailed level before, during and after a hide', () => {
    const { lod, scene, obj, part } = setup();
    const tick = () => { scene.updateMatrixWorld(true); lod.updateParts(new THREE.Vector3(0, 0, 3), scene); };
    tick();
    expect(drawn(part)).toEqual(['detail']);

    setObjectTranslucency(obj, 1);
    tick();
    expect(drawn(part)).toEqual([]);

    setObjectTranslucency(obj, 0);
    tick();
    expect(drawn(part)).toEqual(['detail']);
  });

  it('a second hide while hidden still restores only the detailed level', () => {
    const { lod, scene, obj, part } = setup();
    setObjectTranslucency(obj, 1);
    setObjectTranslucency(obj, 1);
    setObjectTranslucency(obj, 0);
    scene.updateMatrixWorld(true);
    lod.updateParts(new THREE.Vector3(0, 0, 3), scene);
    expect(drawn(part)).toEqual(['detail']);
  });
});
