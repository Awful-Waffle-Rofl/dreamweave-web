/**
 * The three.js object pick tests only what is DRAWN.
 *
 * three's Raycaster never reads `visible`. DegradeLod keeps each part's base GfxObj mesh hidden next to the `lod_<n>` mesh it
 * draws, and a Hidden holder's held copies are hidden, so the stock raycast hit meshes nothing draws. Retail's select pass tests
 * only the drawn mesh (RenderDeviceD3D::DrawMesh @ 005a0860 -> Render::GfxObjUnderSelectionRay @ 0054c740).
 *
 * Everything here goes through real THREE objects, the real ServerObjectManager.pickAtScreenPos (with the root pre-filter on AND
 * off: both are the pick the live client runs) and the real PickOcclusion functions. The DAT case at the end casts rays at the
 * hidden meshes of the real recorded objects of Holtburg (tests/fixtures/draw-census/a9b4-objects.json.gz) and compares the pick
 * with an oracle that traverses the scene itself.
 */
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { beforeAll, afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { intersectDrawn } from '../packages/renderer/src/world/DrawnPick.js';
import { setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { attachHeldChild } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { findsSelf, occluderIsNearer, selfHitUnderRay } from '../packages/renderer/src/world/PickOcclusion.js';
import { isOffscreenSuppressed } from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { setPickPrefilterOverride } from '../packages/renderer/src/dreamweave/perf/pickRootPrefilter.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { buildSyntheticScene, raycasterOf, raysFor } from './_harness/worldGeomPickScene.js';

afterEach(() => setPickPrefilterOverride(null));

const OBJ = 0x50000001;
const SWORD = 0x80000010;

function createData(guid: number, physicsState = 0): CreateObjectData {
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

const mat = (): THREE.Material => new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
const boxAt = (size: number, z: number): THREE.Mesh => { const m = new THREE.Mesh(new THREE.BoxGeometry(size, size, size), mat()); m.position.set(0, 0, z); return m; };

/**
 * The shape DegradeLod builds under one part: `part_0` holds the part's base mesh (hidden: the level the holder draws instead)
 * and `lod_0` / `lod_1` holder groups, one drawn. `baseZ` / `lodZ` place the two meshes on the ray so the nearer one is known.
 */
function degradedPart(baseSize: number, baseZ: number, lodSize: number, lodZ: number): { part: THREE.Group; base: THREE.Mesh; lod: THREE.Mesh; holder: THREE.Group; otherHolder: THREE.Group } {
  const part = new THREE.Group(); part.name = 'part_0';
  const base = boxAt(baseSize, baseZ); base.name = 'base'; base.visible = false;
  const holder = new THREE.Group(); holder.name = 'lod_0';
  const lod = boxAt(lodSize, lodZ);
  holder.add(lod);
  const otherHolder = new THREE.Group(); otherHolder.name = 'lod_1'; otherHolder.visible = false;
  otherHolder.add(boxAt(lodSize, lodZ));
  part.add(base, holder, otherHolder);
  return { part, base, lod, holder, otherHolder };
}

function somWith(roots: THREE.Object3D[], states: number[] = []): ServerObjectManager {
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  let next = 0;
  (som as unknown as { buildMesh: () => THREE.Object3D }).buildMesh = () => roots[next++] ?? new THREE.Group();
  roots.forEach((_, i) => som.createObject(createData(OBJ + i, states[i] ?? 0)));
  for (const r of roots) r.updateMatrixWorld(true);
  return som;
}

/** A ray down -z at x, off the box diagonals (a ray through a triangle edge would count two hits per face). */
const rayAt = (x: number): THREE.Raycaster => new THREE.Raycaster(new THREE.Vector3(x + 0.13, 0.07, 20), new THREE.Vector3(0, 0, -1));
const rayDown = (): THREE.Raycaster => rayAt(0);

/** Both pick paths the live client can run. */
const bothPaths = (f: () => void): void => { for (const on of [false, true]) { setPickPrefilterOverride(on); f(); } };

describe('intersectDrawn - three\'s intersectObject minus hidden subtrees', () => {
  it('a hidden base mesh beside the visible lod mesh is not hit; the drawn mesh is, at its own distance', () => {
    // the hidden base is nearer and larger (as the real head part: base 35 vertices, drawn level 49): stock hits it first
    const { part } = degradedPart(2, 3, 1, 0);
    const root = new THREE.Group(); root.add(part); root.updateMatrixWorld(true);
    const stock = rayDown().intersectObject(root, true)[0];
    expect(stock.object.name).toBe('base');
    const hits = intersectDrawn(rayDown(), root);
    expect(hits.length).toBe(2); // the lod mesh's front and back face (DoubleSide); no hit from the hidden base or lod_1
    expect(hits.every((h) => h.object.parent?.name === 'lod_0')).toBe(true);
    expect(hits[0].distance).toBeCloseTo(19.5);
  });

  it('a hidden ancestor hides the whole subtree, even a visible mesh deep in it', () => {
    const root = new THREE.Group();
    const a = new THREE.Group(); const b = new THREE.Group(); const deep = boxAt(1, 0);
    root.add(a); a.add(b); b.add(deep);
    root.updateMatrixWorld(true);
    expect(intersectDrawn(rayDown(), root).length).toBe(2);
    a.visible = false;
    expect(deep.visible).toBe(true);
    expect(intersectDrawn(rayDown(), root)).toEqual([]);
    a.visible = true; b.visible = false;
    expect(intersectDrawn(rayDown(), root)).toEqual([]);
    b.visible = true;
    expect(intersectDrawn(rayDown(), root).length).toBe(2);
  });

  it('a hidden root finds nothing, and an ancestor ABOVE the root is not read', () => {
    const above = new THREE.Group(); const root = new THREE.Group(); root.add(boxAt(1, 0)); above.add(root);
    above.updateMatrixWorld(true);
    above.visible = false;
    expect(intersectDrawn(rayDown(), root).length).toBe(2);
    root.visible = false;
    expect(intersectDrawn(rayDown(), root)).toEqual([]);
  });

  it('with everything visible it is three\'s intersectObject: same hits, same order, same objects', () => {
    const root = new THREE.Group();
    for (let i = 0; i < 6; i++) { const g = new THREE.Group(); g.add(boxAt(1 + i * 0.1, -i * 0.5)); g.add(boxAt(0.5, 3 - i)); root.add(g); }
    root.updateMatrixWorld(true);
    const stock = rayDown().intersectObject(root, true);
    const drawn = intersectDrawn(rayDown(), root);
    expect(drawn.length).toBe(stock.length);
    expect(stock.length).toBeGreaterThan(10);
    drawn.forEach((h, i) => { expect(h.object).toBe(stock[i].object); expect(Object.is(h.distance, stock[i].distance)).toBe(true); });
  });

  it('honours the raycaster layers and a raycast that stops the descent, as three does', () => {
    const root = new THREE.Group();
    const onLayer2 = boxAt(1, 0); onLayer2.layers.set(2);
    const stopper = new THREE.Group(); stopper.raycast = () => false as unknown as void;
    const below = boxAt(1, -2); stopper.add(below);
    root.add(onLayer2, stopper); root.updateMatrixWorld(true);
    expect(intersectDrawn(rayDown(), root)).toEqual([]);
    const rc = rayDown(); rc.layers.enable(2);
    expect(intersectDrawn(rc, root).map((h) => h.object)).toEqual([onLayer2, onLayer2]);
  });

  it('reuses the given array (cleared first) and returns it', () => {
    const root = new THREE.Group(); root.add(boxAt(1, 0)); root.updateMatrixWorld(true);
    const out: THREE.Intersection[] = [];
    expect(intersectDrawn(rayDown(), root, out)).toBe(out);
    expect(out.length).toBe(2);
    expect(intersectDrawn(rayDown(), root, out).length).toBe(2); // not 4
  });
});

describe('ServerObjectManager.pickAtScreenPos - only drawn meshes are found', () => {
  it('a ray that crosses only the hidden base mesh of a degraded part finds nothing', () => {
    // the drawn level is off to the side (x = 4); the hidden base sits on the ray
    const { part, lod } = degradedPart(1, 0, 1, 0);
    lod.position.x = 4;
    const root = new THREE.Group(); root.add(part);
    const som = somWith([root]);
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())).toBeNull());
    // control: the same ray at the drawn mesh finds the object
    bothPaths(() => expect(som.pickAtScreenPos(rayAt(4))?.obj.guid).toBe(OBJ));
  });

  it('the distance is the drawn level\'s, not the nearer hidden base\'s', () => {
    const { part } = degradedPart(2, 3, 1, 0);
    const root = new THREE.Group(); root.add(part);
    const som = somWith([root]);
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())?.distance).toBeCloseTo(19.5));
  });

  it('a hidden holder (a lod level not drawn) hides its visible mesh: the object behind is found, not this one', () => {
    const near = new THREE.Group(); const level = new THREE.Group(); level.visible = false; level.add(boxAt(1, 5)); near.add(level);
    const far = new THREE.Group(); far.add(boxAt(1, -5));
    const som = somWith([near, far]);
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(OBJ + 1));
  });

  it('a Hidden-only root (drawn since #495) is still picked; its hidden base mesh is not', () => {
    const { part, lod } = degradedPart(1, 0, 1, 0);
    lod.position.x = 4;
    const root = new THREE.Group(); root.add(part);
    const som = somWith([root], [PhysicsState.Hidden]);
    expect(root.visible).toBe(true);
    bothPaths(() => {
      expect(som.pickAtScreenPos(rayAt(4))?.obj.guid).toBe(OBJ);
      expect(som.pickAtScreenPos(rayDown())).toBeNull();
    });
  });

  it('a NoDraw root is not picked', () => {
    const root = new THREE.Group(); root.add(boxAt(1, 0));
    const som = somWith([root], [PhysicsState.NoDraw]);
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())).toBeNull());
  });

  it('a held copy a Hidden holder hid is not picked; a drawn holder\'s copy is, as the held item', () => {
    // the holder's own part sits at x = 4 and the copy hangs on it 4 m back (x = 0): a ray at x = 0 meets only the copy, one at x = 4 only the part
    const root = new THREE.Group(); const part = boxAt(1, 0); part.name = 'part_0'; part.position.x = 4; root.add(part);
    const som = somWith([root]);
    som.createObject(createData(SWORD, 0));
    som.getObject(SWORD)!.mesh!.visible = false; // the item's own record stays out of the rays
    const copy = new THREE.Group(); const copyMesh = boxAt(1, 5); copyMesh.position.x = -4; copy.add(copyMesh);
    attachHeldChild(root, part, copy, 1, SWORD);
    root.updateMatrixWorld(true);
    const atX = rayAt;
    bothPaths(() => { expect(som.pickAtScreenPos(atX(0))?.obj.guid).toBe(SWORD); expect(som.pickAtScreenPos(atX(4))?.obj.guid).toBe(OBJ); });
    som.setPhysicsState(OBJ, PhysicsState.Hidden, 1);
    root.updateMatrixWorld(true);
    expect(copy.visible).toBe(false);
    expect(root.visible).toBe(true); // Hidden-only: the holder itself is drawn
    bothPaths(() => { expect(som.pickAtScreenPos(atX(0))).toBeNull(); expect(som.pickAtScreenPos(atX(4))?.obj.guid).toBe(OBJ); });
    som.setPhysicsState(OBJ, 0, 2);
    root.updateMatrixWorld(true);
    bothPaths(() => expect(som.pickAtScreenPos(atX(0))?.obj.guid).toBe(SWORD));
  });

  it('a part faded to full translucency by the real writer (setPartTranslucency 1) is not pickable, as retail: draw_state bit 1 skips CPhysicsPart::Draw @ 0050d7a0', () => {
    // a setup-shaped root: `part_0` holds a drawn mesh on the ray and a hidden base mesh DegradeLod swapped out
    const root = new THREE.Group();
    const part = new THREE.Group(); part.name = 'part_0';
    const drawnMesh = boxAt(1, 0); const baseMesh = boxAt(1, 3); baseMesh.visible = false;
    part.add(drawnMesh, baseMesh); root.add(part);
    const behind = new THREE.Group(); behind.add(boxAt(1, -5));
    const som = somWith([root, behind]);
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(OBJ));
    setPartTranslucency(part, 1);
    expect(drawnMesh.visible).toBe(false); // the writer, not the test, hid it
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(OBJ + 1)); // the ray goes through to the object behind
    setPartTranslucency(part, 0.5); // partly translucent is still drawn: pickable
    expect(drawnMesh.visible).toBe(true);
    expect(baseMesh.visible).toBe(false); // a mesh hidden by someone else stays hidden, so it is still not hit
    bothPaths(() => { const f = som.pickAtScreenPos(rayDown()); expect(f?.obj.guid).toBe(OBJ); expect(f!.distance).toBeCloseTo(19.5); });
    setPartTranslucency(part, 1);
    setPartTranslucency(part, 0); // back to opaque: found again
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())?.obj.guid).toBe(OBJ));
  });

  it('a UI-hidden object is still no find', () => {
    const root = new THREE.Group(); root.add(boxAt(1, 0));
    const som = somWith([root]);
    som.getObject(OBJ)!.uiHidden = true;
    bothPaths(() => expect(som.pickAtScreenPos(rayDown())).toBeNull());
  });
});

describe('PickOcclusion - the player\'s own model is found by its drawn meshes only', () => {
  const ray = (): THREE.Raycaster => rayDown();

  it('selfHitUnderRay ignores a hidden base mesh and a hidden ancestor of the model\'s parts', () => {
    const { part, lod } = degradedPart(2, 3, 1, 0);
    lod.position.x = 4; // the drawn level is off the ray; only the hidden base is on it
    const model = new THREE.Group(); model.add(part); model.updateMatrixWorld(true);
    expect(selfHitUnderRay(ray(), model, undefined)).toBeNull();
    expect(findsSelf(ray(), model, null)).toBe(false);
    const drawnOnRay = new THREE.Group(); const d = degradedPart(2, 3, 1, 0); drawnOnRay.add(d.part); drawnOnRay.updateMatrixWorld(true);
    expect(selfHitUnderRay(ray(), drawnOnRay, undefined)?.distance).toBeCloseTo(19.5);
    d.part.visible = false;
    expect(selfHitUnderRay(ray(), drawnOnRay, undefined)).toBeNull();
  });

  it('occluderIsNearer and findsSelf judge the target by its drawn meshes too', () => {
    const self = new THREE.Group(); self.add(boxAt(1, 2)); self.updateMatrixWorld(true);
    // the target's hidden base mesh is nearer than the player, its drawn mesh is behind: the player still occludes
    const t = degradedPart(1, 5, 1, -4);
    const target = new THREE.Group(); target.add(t.part); target.updateMatrixWorld(true);
    expect(occluderIsNearer(ray(), self, target)).toBe(true);
    expect(findsSelf(ray(), self, target)).toBe(true);
    // a target of hidden meshes only is not hit at all: occluderIsNearer needs the target hit too, and the player is alone under the ray
    t.lod.visible = false;
    expect(occluderIsNearer(ray(), self, target)).toBe(false);
    expect(findsSelf(ray(), self, target)).toBe(true);
  });
});

describe('the world-geom synthetic scene: the drawn pick is three\'s raycast minus the undrawn meshes, nothing else', () => {
  it('per root and ray, intersectDrawn equals the stock hits that lie on drawn meshes, in order; roots differ only where a mesh is undrawn', () => {
    const scene = buildSyntheticScene();
    const drawn = (n: THREE.Object3D, root: THREE.Object3D): boolean => { for (let o: THREE.Object3D | null = n; o; o = o === root ? null : o.parent) if (!o.visible) return false; return true; };
    const undrawnOwners = new Set<number>();
    for (const o of scene.objects) o.root.traverse((n) => { if (!drawn(n, o.root)) undrawnOwners.add(o.guid); });
    expect(undrawnOwners.size).toBeGreaterThan(3); // the scene's hidden degrade levels
    const differing = new Set<number>();
    let rootsTested = 0, mismatches = 0;
    for (const c of raysFor(scene)) {
      const rc = raycasterOf(c);
      for (const o of scene.objects) {
        if (!o.root.visible) continue;
        rootsTested++;
        const stock = rc.intersectObject(o.root, true);
        const got = intersectDrawn(rc, o.root).slice();
        const want = stock.filter((h) => drawn(h.object, o.root));
        if (got.length !== want.length || got.some((h, i) => h.object !== want[i].object || !Object.is(h.distance, want[i].distance))) mismatches++;
        if (want.length !== stock.length) differing.add(o.guid);
      }
    }
    expect(rootsTested).toBeGreaterThan(30000);
    expect(mismatches).toBe(0);
    expect(differing.size).toBeGreaterThan(3); // stock three really did hit undrawn meshes here
    for (const g of differing) expect(undrawnOwners.has(g)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// DAT case: the real recorded objects of Holtburg (the draw census fixture), built by the real appearance pipeline.

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const PARK = { x: 32532, z: 34567 };

describe.skipIf(!HAS_DATS)('pick of the recorded Holtburg objects (DATs)', () => {
  let som: ServerObjectManager;
  let roots: THREE.Object3D[];
  let teardown: () => void = () => {};

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
    const { tierConfigRows } = await import('../tools/lib/draw-census-lib.js');
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('../tools/lib/draw-census/frame.js');
    const { createVirtualClock, headingYaw } = await import('../tools/lib/draw-census-lib.js');
    const clock = createVirtualClock();
    clock.install();
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const config = tierConfigRows(TIER_ROWS.classic as Record<string, unknown>);
    const world = assembleCensusWorld({ portalDb, cellDb, regionDesc }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: config.degradeDistance, adaptiveDegrade: config.adaptiveDegrade, adaptiveDegradeBias: config.adaptiveDegradeBias },
      buildingDetailTextures: config.buildingDetailTextures,
    });
    streamSettled(world, PARK.x, PARK.z, 0);
    const feetY = terrainHeightAt(world, PARK.x, PARK.z);
    const fixture = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/draw-census/a9b4-objects.json.gz', import.meta.url))).toString('utf8')) as { objects: unknown[] };
    som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(world.dats.portalDb);
    for (const o of fixture.objects) som.createObject(o as never);
    const st = { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: som };
    placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(7, 12) }, feetY);
    for (let i = 0; i < 40; i++) { clock.advance(1000 / 60); frameStep(world, st, 1 / 60); world.sceneManager.render(); }
    world.sceneManager.scene.updateMatrixWorld(true);
    roots = [...som.getAllObjects().values()].map((o) => o.mesh).filter((m) => !!m && m.visible && !isOffscreenSuppressed(m)) as THREE.Object3D[];
    teardown = () => clock.uninstall();
  }, 240000);

  const drawnNode = (n: THREE.Object3D, root: THREE.Object3D): boolean => { for (let o: THREE.Object3D | null = n; o; o = o === root ? null : o.parent) if (!o.visible) return false; return true; };

  it('across rays aimed at hidden meshes of real objects, the pick equals an oracle built from the drawn meshes, and stock three differs', () => {
    // the oracle: every mesh whose chain up to its object root is visible, raycast one by one (no traversal of three's)
    const drawnMeshes = new Map<THREE.Object3D, THREE.Mesh[]>();
    const hiddenMeshes: { mesh: THREE.Mesh; root: THREE.Object3D }[] = [];
    for (const root of roots) {
      const ms: THREE.Mesh[] = [];
      root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        if (drawnNode(m, root)) ms.push(m); else hiddenMeshes.push({ mesh: m, root });
      });
      drawnMeshes.set(root, ms);
    }
    expect(hiddenMeshes.length).toBeGreaterThan(50); // real objects do carry hidden degrade levels and base meshes
    const oracle = (rc: THREE.Raycaster): { root: THREE.Object3D; distance: number } | null => {
      let best: { root: THREE.Object3D; distance: number } | null = null;
      for (const root of roots) {
        for (const m of drawnMeshes.get(root)!) {
          const h = rc.intersectObject(m, false)[0];
          if (h && (!best || h.distance < best.distance)) best = { root, distance: h.distance };
        }
      }
      return best;
    };
    const objByRoot = new Map<THREE.Object3D, { uiHidden?: boolean }>();
    for (const o of som.getAllObjects().values()) if (o.mesh) objByRoot.set(o.mesh, o);
    let rays = 0, stockDiffers = 0, pickDiffers = 0, drawnFinds = 0;
    const centre = new THREE.Vector3(), eye = new THREE.Vector3(), dir = new THREE.Vector3();
    const step = Math.max(1, Math.floor(hiddenMeshes.length / 400));
    for (let i = 0; i < hiddenMeshes.length; i += step) {
      const { mesh } = hiddenMeshes[i];
      mesh.geometry.computeBoundingSphere();
      centre.copy(mesh.geometry.boundingSphere!.center).applyMatrix4(mesh.matrixWorld);
      for (const off of [[0, 0, 3], [3, 1, 0], [0, 4, 1], [-2, 0, -3]]) {
        eye.copy(centre).add(new THREE.Vector3(off[0], off[1], off[2]));
        dir.copy(centre).sub(eye).normalize();
        const rc = new THREE.Raycaster(eye.clone(), dir.clone());
        rays++;
        const want = oracle(rc);
        let stockBest = Infinity;
        for (const root of roots) { const h = rc.intersectObject(root, true)[0]; if (h && h.distance < stockBest) stockBest = h.distance; }
        if (stockBest !== (want?.distance ?? Infinity)) stockDiffers++;
        // a UI-hidden nearest object is no find at all (pickAtScreenPos returns null)
        const expectNone = !want || objByRoot.get(want.root)?.uiHidden === true;
        if (!expectNone) drawnFinds++;
        for (const on of [false, true]) {
          setPickPrefilterOverride(on);
          const got = som.pickAtScreenPos(rc);
          if (expectNone ? got !== null : !got || !Object.is(got.distance, want!.distance)) pickDiffers++;
        }
      }
    }
    expect(rays).toBeGreaterThan(300);
    expect(pickDiffers).toBe(0);
    // non-vacuous: stock three's raycast answered differently for a real share of these rays (hidden meshes were hit)
    expect(stockDiffers).toBeGreaterThan(10);
    expect(drawnFinds).toBeGreaterThan(50); // and the rays are not all misses: the pick found drawn meshes
    teardown();
  });
});
