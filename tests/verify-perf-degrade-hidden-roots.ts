/**
 * PERF.degrade-visible-cells (2026-12-05) - DegradeLod.updateParts skips the parts of server objects that are not
 * drawn this frame, and works out the object-level distances once per object instead of once per part.
 *
 * Retail: RenderDeviceD3D::UpdateObjCell @ 005a0690 runs only for the cells DrawBlock @ 005a17c0 draws, so an
 * object nobody draws keeps its stale degrade level and costs no viewer-distance work. When it is drawn again its
 * cell is updated before it draws.
 *
 * "Work removed, output identical": the golden levels below were captured by running this same scene through
 * origin/main's updateParts (every part evaluated, no skip, per-part object distances) BEFORE the change.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { DegradeMode } from '@ac/world-geom/degrade.js';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

const GFX = 0x01000001;
const LEVELS = [
  { gfxObjId: GFX, degradeMode: DegradeMode.Normal, minDist: 10, idealDist: 25, maxDist: 50 },
  { gfxObjId: 0x01000002, degradeMode: DegradeMode.Normal, minDist: 25, idealDist: 50, maxDist: 100 },
  { gfxObjId: 0x01000003, degradeMode: DegradeMode.Normal, minDist: 50, idealDist: 100, maxDist: 200 },
  { gfxObjId: 0, degradeMode: DegradeMode.Normal, minDist: 3e38, idealDist: 3e38, maxDist: 3e38 },
];
const CHAIN: DegradeChain = { infoId: 0x11000000, degrades: LEVELS, levelIds: LEVELS.map(l => l.gfxObjId), sortCenter: new THREE.Vector3(0.3, 1.2, -0.4) };

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; };
}

const OBJECTS = 60;
const PARTS_PER_OBJECT = 3;
const VIEWER_A = new THREE.Vector3(10, 2, -20);
const VIEWER_B = new THREE.Vector3(-140, 4, 90);
/** The objects that go hidden between the two updates. */
const isHiddenAtB = (i: number): boolean => i % 4 === 1;

interface Scene { scene: THREE.Scene; lod: DegradeLod; roots: THREE.Group[]; parts: THREE.Object3D[][]; }

/**
 * Server-object-shaped roots: top-level scene groups, three part groups each, a spread of distances and scales so the
 * part / object / cell distance modes all occur. A third of the roots are tagged LAND_CELL (outdoor); the rest are
 * indoor (per-object distance only).
 */
function buildScene(): Scene {
  const lod = new DegradeLod(null);
  lod.setChain(GFX, CHAIN);
  const scene = new THREE.Scene();
  const r = rng(2026);
  const roots: THREE.Group[] = [];
  const parts: THREE.Object3D[][] = [];
  for (let i = 0; i < OBJECTS; i++) {
    const root = new THREE.Group();
    const reach = i % 5 === 0 ? 20 : i % 5 === 1 ? 60 : 320;
    root.position.set((r() - 0.5) * 2 * reach, r() * 5, (r() - 0.5) * 2 * reach);
    root.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), r() * 6);
    const sc = 0.6 + r() * 1.8;
    root.scale.set(sc, 0.6 + r() * 1.8, sc);
    if (i % 7 === 0) { // beside viewer A: inside the startup object_distance_2dsq (25 = 5 m squared), so every part measures its own distance
      root.position.set(VIEWER_A.x + r() * 2.5, 0, VIEWER_A.z + r() * 2.5);
      root.quaternion.identity();
      root.scale.set(1, 1, 1);
    }
    if (i % 3 === 0) root.userData[DegradeLod.LAND_CELL_KEY] = true;
    const ps: THREE.Object3D[] = [];
    for (let p = 0; p < PARTS_PER_OBJECT; p++) {
      const part = new THREE.Group();
      part.name = `part_${p}`;
      part.position.set((r() - 0.5) * 6, r() * 3, (r() - 0.5) * 6);
      if (i % 7 === 0) part.position.x += p * 60; // far-flung parts: their own distances differ inside one object
      part.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
      root.add(part);
      expect(lod.attachPart(part, GFX, () => new THREE.Group(), root)).toBe(true);
      ps.push(part);
    }
    scene.add(root);
    roots.push(root);
    parts.push(ps);
  }
  scene.updateMatrixWorld(true);
  return { scene, lod, roots, parts };
}

const levelsOf = (s: Scene): number[] => s.parts.flat().map(p => p.userData.acDegrade.level as number);

// Captured from origin/main f1a50845's updateParts (all roots visible, every part evaluated), viewer A then viewer B.
const GOLDEN_A: number[] = [0,0,2,0,0,0,3,3,3,3,3,3,3,3,3,0,0,0,0,0,0,0,0,2,0,0,0,3,3,3,0,0,0,0,0,0,1,1,1,2,2,2,0,0,2,0,0,0,0,0,0,0,0,0,2,2,2,0,0,0,0,0,0,0,0,2,3,3,3,3,3,3,3,3,3,0,0,0,0,0,0,3,3,3,0,0,2,3,3,3,0,0,0,0,0,0,3,3,3,3,3,3,2,2,2,0,0,2,0,0,0,3,3,3,3,3,3,3,3,3,0,0,0,0,0,0,0,0,2,3,3,3,3,3,3,0,0,0,0,0,0,2,2,2,3,3,3,0,0,2,0,0,0,0,0,0,2,2,2,3,3,3,3,3,3,0,0,0,0,0,2,3,3,3,2,2,2,3,3,3];
const GOLDEN_B: number[] = [3,3,3,2,2,2,3,3,3,3,3,3,3,3,3,3,3,3,1,1,1,3,3,3,3,3,3,2,2,2,3,3,3,0,0,0,2,2,2,1,1,1,3,3,3,0,0,0,2,2,2,1,1,1,3,3,3,2,2,2,1,1,1,3,3,3,3,3,3,3,3,3,3,3,3,1,1,1,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,1,1,1,2,2,2,3,3,3,3,3,3,3,3,3,2,2,2,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,0,0,0,0,0,0,3,3,3,3,3,3,3,3,3,2,2,2,0,0,0,3,3,3,3,3,3,3,3,3,2,2,2,3,3,3,3,3,3,3,3,3,3,3,3];

const flat = <T,>(per: T[][]): T[] => per.flat();

describe('DegradeLod.updateParts - hidden roots are skipped, visible output identical', () => {
  afterEach(() => vi.restoreAllMocks());

  it('control: with every root visible it evaluates every part and picks the origin/main levels', () => {
    const s = buildScene();
    const levelFor = vi.spyOn(s.lod, 'levelFor');
    s.lod.updateParts(VIEWER_A, s.scene);
    expect(levelsOf(s)).toEqual(GOLDEN_A);
    expect(levelFor).toHaveBeenCalledTimes(OBJECTS * PARTS_PER_OBJECT);
    expect(s.lod.lastUpdate).toEqual({ evaluated: OBJECTS * PARTS_PER_OBJECT, skippedHidden: 0, objects: OBJECTS, fastSkipped: 0, groupsEvaluated: 0, paramChanges: 0 }); // the per-part path (lodfast off here): the grouped path's counters stay 0
    s.lod.updateParts(VIEWER_B, s.scene);
    expect(levelsOf(s)).toEqual(GOLDEN_B);
    // the goldens exercise every level and differ, so the comparison means something
    expect(new Set(GOLDEN_A)).toEqual(new Set([0, 1, 2, 3]));
    expect(GOLDEN_A).not.toEqual(GOLDEN_B);
  });

  it('hidden gated roots: no level work for their parts, they keep the stale level, visible parts match origin/main', () => {
    const s = buildScene();
    s.lod.updateParts(VIEWER_A, s.scene);
    s.roots.forEach((root, i) => {
      root.userData[DegradeLod.DRAW_GATE_KEY] = true;
      if (isHiddenAtB(i)) root.visible = false;
    });
    const hiddenRoots = s.roots.filter((_, i) => isHiddenAtB(i)).length;
    const levelFor = vi.spyOn(s.lod, 'levelFor');
    s.lod.updateParts(VIEWER_B, s.scene);

    const visibleParts = (OBJECTS - hiddenRoots) * PARTS_PER_OBJECT;
    expect(hiddenRoots).toBeGreaterThan(10);
    expect(levelFor).toHaveBeenCalledTimes(visibleParts);
    expect(s.lod.lastUpdate).toEqual({ evaluated: visibleParts, skippedHidden: hiddenRoots * PARTS_PER_OBJECT, objects: OBJECTS - hiddenRoots, fastSkipped: 0, groupsEvaluated: 0, paramChanges: 0 }); // the per-part path (lodfast off here): the grouped path's counters stay 0
    const got = levelsOf(s);
    const rootOf = flat(s.parts.map((ps, i) => ps.map(() => i)));
    got.forEach((level, k) => {
      expect(level, `part ${k} of object ${rootOf[k]}`).toBe(isHiddenAtB(rootOf[k]) ? GOLDEN_A[k] : GOLDEN_B[k]);
    });
    // some hidden parts would have moved, so "stale" is observable
    expect(rootOf.some((r, k) => isHiddenAtB(r) && GOLDEN_A[k] !== GOLDEN_B[k])).toBe(true);
  });

  it('a hidden root that is not gated is still evaluated (only roots with a pre-updateParts visibility pass qualify)', () => {
    const s = buildScene();
    s.roots.forEach((root, i) => { if (isHiddenAtB(i)) root.visible = false; });
    s.lod.updateParts(VIEWER_B, s.scene);
    expect(s.lod.lastUpdate.skippedHidden).toBe(0);
    expect(levelsOf(s).length).toBe(GOLDEN_B.length);
    // levels from a fresh scene at viewer B alone: nothing was skipped, so every part took origin/main's level
    const fresh = buildScene();
    fresh.lod.updateParts(VIEWER_B, fresh.scene);
    expect(levelsOf(s)).toEqual(levelsOf(fresh));
    expect(levelsOf(fresh)).toEqual(GOLDEN_B);
  });

  it('the player\'s own parts (NO_DEGRADE) stay at level 0 even under a gated hidden root', () => {
    const s = buildScene();
    s.lod.updateParts(VIEWER_A, s.scene);
    const root = s.roots[2];
    expect(s.parts[2].some(p => p.userData.acDegrade.level !== 0)).toBe(true);
    root.userData[DegradeLod.DRAW_GATE_KEY] = true;
    root.userData[DegradeLod.NO_DEGRADE_KEY] = true;
    root.visible = false;
    s.lod.updateParts(VIEWER_B, s.scene);
    expect(s.parts[2].map(p => p.userData.acDegrade.level)).toEqual([0, 0, 0]);
  });

  it('object-level distances are worked out once per object, not once per part', () => {
    const s = buildScene();
    const distanceTo = vi.spyOn(THREE.Vector3.prototype, 'distanceTo');
    s.lod.updateParts(VIEWER_B, s.scene);
    expect(s.lod.lastUpdate.objects).toBe(OBJECTS);
    // Every distanceTo is a part sort-centre distance (one per part in 'part' mode) or an object-origin distance
    // (one per object, shared): never more than one object-origin call per object, plus one per near part.
    const nearParts = s.roots.filter(r => {
      const dx = r.position.x - VIEWER_B.x, dz = r.position.z - VIEWER_B.z;
      return dx * dx + dz * dz < s.lod.objectDistance2dSq;
    }).length * PARTS_PER_OBJECT;
    const farObjects = s.roots.filter(r => {
      const dx = r.position.x - VIEWER_B.x, dz = r.position.z - VIEWER_B.z;
      return dx * dx + dz * dz >= s.lod.objectDistance2dSq && !(r.userData[DegradeLod.LAND_CELL_KEY]
        && Math.hypot((Math.floor(r.position.x / 24) + 0.5) * 24 - VIEWER_B.x, (Math.floor(r.position.z / 24) + 0.5) * 24 - VIEWER_B.z) > 50);
    }).length;
    expect(distanceTo.mock.calls.length).toBeLessThanOrEqual(nearParts + farObjects);
    expect(distanceTo.mock.calls.length).toBeGreaterThan(0);
  });
});

// -- the real visibility pass -------------------------------------------------------------------------------------

function makeSOM(): ServerObjectManager {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new ServerObjectManager({} as any, {} as any);
}

function serverObject(guid: number, objCellId: number): ServerObject {
  return {
    guid, name: '', weenieClassId: 0, setupId: 0, iconId: 0, itemType: 0,
    physicsState: 0, position: null, worldX: 0, worldY: 0, worldZ: 0,
    radarColor: 0, radarBehavior: 0, usable: 0, targetType: 0, useRadius: 0.6, stackSize: 0,
    record: Object.assign(new ObjectRecord(), { geometry: true, drawn: true }), basePalette: 0,
    subPalettes: [], textureChanges: [], animPartChanges: [], motionTableId: 0,
    soundTableId: 0, objectDescFlags: 0, wielderId: 0, wieldedLocation: 0,
    parentLocation: 0,
    collisionRadius: 0, blockRadius: 0, collisionHeight: 0,
    cellId: objCellId & 0xffff, objCellId, healthCurrent: 0, healthMax: 0, staminaCurrent: 0,
    staminaMax: 0, manaCurrent: 0, manaMax: 0, lastStateSequence: -1, lastVisualDescSeq: -1,
  } as unknown as ServerObject;
}

// The server object has no scene root any more (C1b-3f-5): the visibility pass writes the object's record (`drawn`), which acgl2's degrade pick and object feed read. The three DegradeLod
// pass above keeps its own gate for roots that still carry one; nothing in the server-object path sets it.
describe('hidden -> visible through the real ServerObjectManager visibility pass (the record)', () => {
  it('the object pass marks the record, and an object whose cell is drawn again is drawn again', () => {
    const som = makeSOM();
    // indoor objects: objCellId 0xA9B40101 is culled while the cell is not drawn
    const CELL = 0xA9B40101;
    const picked = [500, 501, 502];
    for (const g of picked) som.getAllObjects().set(g, serverObject(g, CELL));
    const rec = (g: number) => som.getObject(g)!.record!;

    som.updateInteriorVisibility(() => false);
    for (const g of picked) { expect(rec(g).drawn).toBe(false); expect(som.getObject(g)!._culledByCell).toBe(true); }

    som.updateInteriorVisibility(() => true);
    for (const g of picked) { expect(rec(g).drawn).toBe(true); expect(som.getObject(g)!._culledByCell).toBe(false); }
  });

  it('a NoDraw physics state also hides: set_state clears the record\'s drawn and clearing it draws again', () => {
    const som = makeSOM();
    som.getAllObjects().set(900, serverObject(900, 0));
    som.setPhysicsState(900, 0x20); // PhysicsState.NoDraw (a Hidden-only object is drawn)
    expect(som.getObject(900)!.record!.drawn).toBe(false);
    som.setPhysicsState(900, 0);
    expect(som.getObject(900)!.record!.drawn).toBe(true);
  });
});
