/**
 * (bench-creature-walk deleted in acgl2 T2; see git history)
 * DreamWeave perf (creature walk, `?creaturewalk=`, dreamweave/perf/creatureWalk.ts): a server object's owned matrix walk produces
 * three's own matrices.
 *
 * Twin graphs: the same creature is built twice through the client's real path (ServerObjectManager.createObject with the weenie's
 * palette ObjDesc, SetupModelRenderer, DegradeLod, ElidedParts, the motion table's idle), one root with three's stock walk and one with
 * the owned walk. Both are driven identically (a long idle run, root moves, turns and scale changes, an item hung under a holding-location
 * part with an off-identity frame and a nested child, a frozen node, a node with matrixWorldAutoUpdate off) and every node's local and
 * world matrix is compared after every frame. Plus: the walk is skipped under a hidden top-level root exactly as before
 * (HiddenSubtreeMatrixSkip), MatrixInvariant still checks an owned root, a live flip changes nothing, and the census pins
 * (tools/bench-creature-walk.ts --census) for the four ml-fight-replay Setups. Skipped without the dats (ACJS_DAT_DIR).
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { installHiddenSubtreeMatrixSkip } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { MatrixInvariant } from '../packages/renderer/src/scene/MatrixInvariant.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import {
  creatureWalkOn, creatureWalkStats, isOwnedWalkRoot, ownObjectWalk, setCreatureWalkOverride, walkOwned,
} from '../packages/renderer/src/dreamweave/perf/creatureWalk.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

/** The four Setups of the ml-fight-replay pack, with one of their wcids' ObjDesc (local ace_world rows; tools/bench-creature-walk.ts). */
const CREATURES = [
  { setup: 0x02000a43, mtable: 150995131, palette: 67113247, sub: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]], scale: 1.1, state: 1032 },
  { setup: 0x02000a95, mtable: 150995133, palette: 67113270, sub: [[67115279, 72, 128], [67115279, 200, 56]], scale: 7, state: 1032 },
  { setup: 0x020008f9, mtable: 150995096, palette: 67111919, sub: [[67111922, 96, 16]], scale: 1.65, state: 3080 },
  { setup: 0x02000037, mtable: 150994971, palette: 67109307, sub: [[67116470, 0, 8], [67114021, 8, 0], [67116470, 8, 128], [67116470, 136, 112]], scale: 1.1, state: 1032 },
] as const;

/** Census pins (tools/bench-creature-walk.ts --census, high tier, ml-fight-replay camera): nodes, meshes, `part_N` children, identity leaves. */
const PINS: Record<number, { nodes: number; meshes: number; parts: number; identityLeaves: number }> = {
  0x02000a43: { nodes: 49, meshes: 27, parts: 21, identityLeaves: 27 },
  0x02000a95: { nodes: 49, meshes: 25, parts: 23, identityLeaves: 25 },
  0x020008f9: { nodes: 4, meshes: 1, parts: 1, identityLeaves: 2 },
  0x02000037: { nodes: 47, meshes: 25, parts: 21, identityLeaves: 25 },
};

function world(portal: DatDatabase): { som: ServerObjectManager; scene: THREE.Scene; smr: SetupModelRenderer } {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const model = new ModelRenderer(portal, mf);
  const smr = new SetupModelRenderer(portal, model);
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  const scene = new THREE.Scene();
  const som = new ServerObjectManager(smr, new AppearanceManager(portal), scene);
  som.setPortalDb(portal);
  return { som, scene, smr };
}

function create(som: ServerObjectManager, c: (typeof CREATURES)[number], guid: number): THREE.Object3D {
  const o = som.createObject({
    guid, name: `creature_${guid}`, pluralName: '', weenieClassId: 1, itemType: 16,
    position: { landblock: 0x15b3002e, x: 131.68, y: 128.4, z: 20.6, rw: 0.86, rx: 0, ry: 0, rz: 0.51 },
    setupId: c.setup, peTableId: 0, motionTableId: c.mtable, iconId: 0, physicsState: c.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, basePalette: c.palette,
    subPalettes: c.sub.map(([paletteId, offset, length]) => ({ paletteId, offset, length })), textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, physicsParentId: 0, validLocations: 0,
    stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 1, useRadius: 0.6, combatUse: 0,
    velocityX: 0, velocityY: 0, velocityZ: 0, omegaX: 0, omegaY: 0, omegaZ: 0, soundTableId: 0, objScale: c.scale, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 61, forwardCommand: 3, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [] },
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as never);
  expect(o?.mesh, `setup 0x${c.setup.toString(16)} built`).toBeTruthy();
  return o!.mesh!;
}

/** An item hung under the Setup's first holding-location part (or part 0): an off-identity frame, a nested child, a frozen leaf. */
function hangItem(root: THREE.Object3D, smr: SetupModelRenderer, setupId: number): void {
  const setup = smr.loadSetupModel(setupId)!;
  const loc = [...setup.holdingLocations.values()][0];
  const part = root.getObjectByName(`part_${loc?.partId ?? 0}`) ?? root.children[0];
  const item = new THREE.Group();
  item.name = 'held_item';
  item.position.set(0.12, -0.3, 0.05);
  item.quaternion.setFromEuler(new THREE.Euler(0.3, -1.1, 0.7));
  item.scale.set(0.9, 0.9, 0.9);
  const blade = new THREE.Mesh(new THREE.BoxGeometry(0.05, 1, 0.1), new THREE.MeshBasicMaterial());
  blade.position.set(0, 0.5, 0);
  item.add(blade);
  const gem = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, 0.02), new THREE.MeshBasicMaterial());
  item.add(gem); // identity leaf under a non-identity parent
  const frozen = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, 0.02), new THREE.MeshBasicMaterial());
  frozen.position.set(0, 0.1, 0);
  frozen.updateMatrix();
  frozen.matrixAutoUpdate = false;
  item.add(frozen);
  const pinned = new THREE.Object3D();
  pinned.matrixWorldAutoUpdate = false;
  item.add(pinned);
  part.add(item);
}

function nodes(root: THREE.Object3D): THREE.Object3D[] { const out: THREE.Object3D[] = []; root.traverse((o) => out.push(o)); return out; }

/** Largest absolute difference between the twin subtrees' local and world matrices (same structure required). */
function maxDiff(a: THREE.Object3D, b: THREE.Object3D): number {
  const na = nodes(a), nb = nodes(b);
  expect(nb.length).toBe(na.length);
  let d = 0;
  for (let i = 0; i < na.length; i++) {
    expect(nb[i].name).toBe(na[i].name);
    const ea = na[i].matrixWorld.elements, eb = nb[i].matrixWorld.elements, la = na[i].matrix.elements, lb = nb[i].matrix.elements;
    for (let k = 0; k < 16; k++) { d = Math.max(d, Math.abs(ea[k] - eb[k]), Math.abs(la[k] - lb[k])); if (Number.isNaN(eb[k])) d = Infinity; }
  }
  return d;
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('creature walk on the real dat', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); setElidePartsOverride(true); });
  afterEach(() => { setCreatureWalkOverride(null); });

  for (const c of CREATURES) {
    it(`setup 0x${c.setup.toString(16)}: the owned walk gives three's matrices over a long idle run, root moves, turns, scale and a held item`, () => {
      // A: built with no override in the upstream edition, so the stock walk; B: built with the owned walk installed.
      setCreatureWalkOverride(null);
      const A = world(portal);
      const ra = create(A.som, c, 0x80000001);
      expect(isOwnedWalkRoot(ra)).toBe(false);
      setCreatureWalkOverride(true);
      const B = world(portal);
      const rb = create(B.som, c, 0x80000001);
      expect(isOwnedWalkRoot(rb)).toBe(true);
      hangItem(ra, A.smr, c.setup);
      hangItem(rb, B.smr, c.setup);
      let worst = 0;
      const dt = 1 / 30;
      for (let f = 0; f < 600; f++) {
        A.som.updateAnimations(dt);
        B.som.updateAnimations(dt);
        if (f % 7 === 3) for (const r of [ra, rb]) { r.position.x += 0.37; r.position.z -= 0.11; r.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.21)); }
        if (f === 200) for (const r of [ra, rb]) r.scale.setScalar(c.scale * 1.5);
        if (f === 400) for (const r of [ra, rb]) r.scale.setScalar(c.scale);
        A.scene.updateMatrixWorld();
        B.scene.updateMatrixWorld();
        worst = Math.max(worst, maxDiff(ra, rb));
      }
      expect(worst).toBeLessThanOrEqual(1e-6);
      // The pose did move: a twin comparison of two frozen graphs would pass on anything.
      const parts = rb.children.filter((p) => /^part_/.test(p.name));
      const before = parts.map((p) => p.matrixWorld.clone());
      B.som.updateAnimations(0.4);
      B.scene.updateMatrixWorld();
      expect(parts.some((p, i) => !p.matrixWorld.equals(before[i])), 'some part moved').toBe(true);
    });
  }

  it('census pins: node counts, meshes, parts and identity leaves of the four Setups (a regression in the graph is loud)', () => {
    setCreatureWalkOverride(true);
    const W = world(portal);
    for (const [i, c] of CREATURES.entries()) {
      const root = create(W.som, c, 0x80000100 + i);
      W.som.updateAnimations(1 / 30);
      const all = nodes(root);
      const pin = PINS[c.setup];
      const got = {
        nodes: all.length,
        meshes: all.filter((o) => (o as THREE.Mesh).isMesh).length,
        parts: root.children.filter((o) => /^part_\d+$/.test(o.name)).length,
        identityLeaves: all.filter((o) => o.children.length === 0 && o.position.lengthSq() === 0 && o.quaternion.w === 1 && o.scale.x === 1 && o.scale.y === 1 && o.scale.z === 1).length,
      };
      expect(got, `setup 0x${c.setup.toString(16)}`).toEqual(pin);
    }
  });

  it('a hidden top-level owned root is skipped by the scene walk and brought up to date when shown, as a plain root is', () => {
    setCreatureWalkOverride(true);
    const W = world(portal);
    installHiddenSubtreeMatrixSkip(W.scene);
    const root = create(W.som, CREATURES[3], 0x80000200);
    W.scene.updateMatrixWorld();
    const part = root.children.find((p) => /^part_/.test(p.name))!;
    root.visible = false;
    W.scene.updateMatrixWorld();
    const stale = part.matrixWorld.clone();
    root.position.x += 5;
    creatureWalkStats.walks = 0;
    W.scene.updateMatrixWorld();
    expect(creatureWalkStats.walks).toBe(0);
    expect(part.matrixWorld.equals(stale)).toBe(true);
    expect(root.matrixWorld.elements[12]).toBeCloseTo(root.position.x, 6);
    root.visible = true; // the skip's setter forces the subtree
    expect(part.matrixWorld.elements[12]).not.toBeCloseTo(stale.elements[12], 3);
  });

  it('MatrixInvariant checks an owned ROOT like a plain one (not trusted as an override): a wrong root matrix with a consistent subtree is reported', () => {
    setCreatureWalkOverride(true);
    const W = world(portal);
    const root = create(W.som, CREATURES[0], 0x80000300);
    W.scene.updateMatrixWorld();
    const inv = new MatrixInvariant(1e-5, () => {});
    expect(inv.check(W.scene)).toBe(0);
    // Only the root is wrong: its children are re-derived from the wrong root, so a trusted root would hide the error.
    root.matrixWorld.elements[13] += 0.5;
    for (const c of root.children) THREE.Object3D.prototype.updateMatrixWorld.call(c, true);
    expect(inv.check(W.scene)).toBeGreaterThan(0);
  });

  it('the switch is read live: off forwards to three and counts no owned walk, on again gives the same matrices', () => {
    setCreatureWalkOverride(true);
    const W = world(portal);
    const root = create(W.som, CREATURES[1], 0x80000400);
    W.scene.updateMatrixWorld();
    creatureWalkStats.walks = 0;
    setCreatureWalkOverride(false);
    expect(creatureWalkOn()).toBe(false);
    W.som.updateAnimations(1 / 30);
    W.scene.updateMatrixWorld();
    expect(creatureWalkStats.walks).toBe(0);
    const stock = nodes(root).map((o) => o.matrixWorld.clone());
    // Re-run the same frame through the owned walk from a disturbed state: identical results.
    for (const o of nodes(root)) o.matrixWorld.identity();
    setCreatureWalkOverride(true);
    root.updateMatrixWorld(true);
    expect(creatureWalkStats.walks).toBe(1);
    nodes(root).forEach((o, i) => { for (let k = 0; k < 16; k++) expect(Math.abs(o.matrixWorld.elements[k] - stock[i].elements[k])).toBeLessThanOrEqual(1e-9); });
  });
});

describe('creature walk without dats', () => {
  afterEach(() => { setCreatureWalkOverride(null); });

  it('installs once, never on a node with its own walk, and nothing when no tool forced it outside DreamWeave', () => {
    const a = new THREE.Group();
    ownObjectWalk(a);
    expect(isOwnedWalkRoot(a)).toBe(false); // the test page is not the DreamWeave edition
    setCreatureWalkOverride(true);
    ownObjectWalk(a);
    const fn = a.updateMatrixWorld;
    ownObjectWalk(a);
    expect(a.updateMatrixWorld).toBe(fn);
    const cam = new THREE.PerspectiveCamera();
    ownObjectWalk(cam);
    expect(isOwnedWalkRoot(cam)).toBe(false);
    // A clone (the examine figure) walks the stock way.
    expect(isOwnedWalkRoot(a.clone())).toBe(false);
  });

  it('a delegating child (a camera) gets three\'s force, and a parentless root copies its own matrix', () => {
    const root = new THREE.Group();
    root.position.set(1, 2, 3);
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 1, 0);
    root.add(cam);
    walkOwned(root, false);
    expect(root.matrixWorld.elements[12]).toBe(1);
    expect(cam.matrixWorld.elements[13]).toBe(3);
    expect(cam.matrixWorldInverse.elements[13]).toBeCloseTo(-3, 9); // Camera.updateMatrixWorld ran
  });
});
