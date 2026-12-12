/**
 * DreamWeave PERF.hover-pick-prefilter (2026-12-03) - ServerObjectManager.pickAtScreenPos skips every server
 * object root three's recursive raycast cannot hit (dreamweave/perf/pickRootPrefilter.ts), without walking the
 * root's tree. The per-frame hover find runs that pick.
 *
 * Same result: randomized worlds of server-object-like roots (nested groups, parts, hidden degrade-level meshes,
 * held copies, multi-material meshes, a mesh with no bounding sphere yet, InstancedMesh, Points, Line, Sprite,
 * meshes on another layer, a mesh with no material, scaled and rotated parents) are cast with random rays at
 * random near / far and raycaster layers. For every ray:
 *   - a root the pre-filter rejects gets [] from intersectDrawn (three's intersectObject minus hidden subtrees);
 *   - intersectDrawn over the kept roots equals it over all roots, hit for hit and in order;
 *   - the real ServerObjectManager.pickAtScreenPos returns the same object and the same distance (Object.is)
 *     with the pre-filter on and off.
 * Structure: the flat lists follow childadded / childremoved anywhere in a root's tree.
 * Less work: three's recursive raycast runs only on the kept roots, and each root's list is built once.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { attachHeldChild } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  CHURN_CLEAN_RESET, CHURN_COOLDOWN, CHURN_STREAK, flatTree, PICK_PREFILTER_DREAMWEAVE_DEFAULT, pickPrefilterStats, rootListBuilds, rootMayBeHit, setPickPrefilterOverride,
} from '../packages/renderer/src/dreamweave/perf/pickRootPrefilter.js';
import { intersectDrawn, drawnPickStats } from '../packages/renderer/src/world/DrawnPick.js';
import { restoreHeldAttachments, takeHeldAttachments } from '../packages/renderer/src/world/ServerObjectManager.js';
import { formatRatchet } from '../tools/lib/draw-census-lib.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

const perfSwitchOnForPickPrefilter = (i: { search: string; dreamWeave: boolean; urlOverrides: boolean }): boolean =>
  perfSwitchOn('pickprefilter', { ...i, dreamWeaveDefault: PICK_PREFILTER_DREAMWEAVE_DEFAULT });

/** intersectDrawn over several roots, nearest first (what three's intersectObjects does for intersectObject). */
function drawnAll(raycaster: THREE.Raycaster, roots: readonly THREE.Object3D[]): THREE.Intersection[] {
  const all: THREE.Intersection[] = [];
  for (const r of roots) all.push(...intersectDrawn(raycaster, r));
  return all.sort((a, b) => a.distance - b.distance);
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; };
}

function createData(guid: number): CreateObjectData {
  return {
    guid, name: `obj${guid.toString(16)}`, weenieClassId: 1, itemType: 0x1,
    position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 }, setupId: 0x02000001, motionTableId: 0, iconId: 0,
    physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6,
    velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
    iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
  } as unknown as CreateObjectData;
}

/** A real ServerObjectManager whose objects' meshes are `roots` (guid 0x50000001 + index). */
function somWith(roots: THREE.Object3D[]): ServerObjectManager {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
  const byGuid = new Map<number, THREE.Object3D>();
  roots.forEach((r, i) => byGuid.set(0x50000001 + i, r));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = (d: CreateObjectData) => byGuid.get(d.guid) ?? new THREE.Group();
  for (const guid of byGuid.keys()) som.createObject(createData(guid));
  return som;
}

const GEOS = [
  () => new THREE.BoxGeometry(1, 2, 1),
  () => new THREE.SphereGeometry(0.6, 6, 4),
  () => new THREE.PlaneGeometry(1.5, 1.5),
  () => new THREE.BoxGeometry(0.3, 0.3, 1.2).toNonIndexed(),
];

/** One server-object-like root: groups of parts with degrade levels (some hidden), held copies, odd kinds. */
function buildRoot(r: () => number, i: number, place: THREE.Vector3, plain = false): THREE.Object3D {
  const mats = [THREE.FrontSide, THREE.BackSide, THREE.DoubleSide].map((side) => new THREE.MeshBasicMaterial({ side }));
  const root = new THREE.Group();
  root.position.copy(place);
  root.quaternion.setFromAxisAngle(new THREE.Vector3(r(), r(), r()).normalize(), r() * 6.28);
  if (i % 5 === 0) root.scale.setScalar(0.4 + r() * 2);
  const parts = 1 + Math.floor(r() * 5);
  for (let p = 0; p < parts; p++) {
    const part = new THREE.Group(); part.name = `part_${p}`;
    part.position.set(r() * 2 - 1, r() * 2, r() * 2 - 1);
    if (r() < 0.3) part.scale.set(0.5 + r(), 0.5 + r(), 0.5 + r());
    root.add(part);
    const levels = 1 + Math.floor(r() * 3);
    for (let l = 0; l < levels; l++) {
      const g = GEOS[Math.floor(r() * GEOS.length)]();
      const multi = r() < 0.15 && g.index !== null && g.groups.length > 1;
      const mesh = new THREE.Mesh(g, multi ? g.groups.map((_, k) => mats[k % 3]) : mats[Math.floor(r() * 3)]);
      mesh.visible = l === 0; // degrade levels: only the first is drawn, three still raycasts the rest
      if (r() < 0.5) g.computeBoundingSphere(); // the rest have no sphere yet (three computes it on the first raycast)
      if (r() < 0.3) g.computeBoundingBox();
      if (r() < 0.06) mesh.layers.set(1);
      if (r() < 0.03) (mesh as { material: unknown }).material = undefined;
      part.add(mesh);
    }
  }
  const roll = plain ? 1 : r();
  if (roll < 0.15) {
    // a held copy (WieldedItemVisual.attachHeldChild): its hit resolves to the held item's guid
    const copy = new THREE.Group();
    const blade = new THREE.Mesh(GEOS[3](), mats[0]); blade.position.set(0, 0, 1);
    copy.add(blade);
    attachHeldChild(root, root.children[0], copy, 1, 0x80000000 + i);
  } else if (roll < 0.22) {
    const im = new THREE.InstancedMesh(GEOS[0](), mats[0], 3);
    const m = new THREE.Matrix4();
    for (let k = 0; k < 3; k++) im.setMatrixAt(k, m.makeTranslation(r() * 3, 0, r() * 3));
    if (r() < 0.5) im.computeBoundingSphere();
    root.children[0].add(im);
  } else if (roll < 0.27) {
    const pts = new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 1, 0), new THREE.Vector3(0.5, 1.5, 0)]), new THREE.PointsMaterial());
    root.children[0].add(pts);
  } else if (roll < 0.31) {
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-1, 1, 0), new THREE.Vector3(1, 1, 0)]), new THREE.LineBasicMaterial());
    root.children[0].add(line);
  } else if (roll < 0.35) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial()); sprite.position.set(0, 2, 0);
    root.add(sprite);
  }
  return root;
}

function buildWorld(seed: number, count: number, plain = false): { roots: THREE.Object3D[]; r: () => number } {
  const r = rng(seed);
  const roots: THREE.Object3D[] = [];
  for (let i = 0; i < count; i++) roots.push(buildRoot(r, i, new THREE.Vector3(r() * 60 - 30, r() * 4, r() * 60 - 30), plain));
  for (const root of roots) root.updateMatrixWorld(true);
  return { roots, r };
}

/** A ray: from around the world, either at a random root (often a hit) or in a random direction (usually a miss). */
function randomRay(r: () => number, roots: THREE.Object3D[], raycaster: THREE.Raycaster): void {
  const origin = new THREE.Vector3(r() * 80 - 40, 1 + r() * 10, r() * 80 - 40);
  const dir = new THREE.Vector3();
  if (r() < 0.6) {
    const t = roots[Math.floor(r() * roots.length)];
    dir.copy(new THREE.Vector3(r() * 2 - 1, r() * 2, r() * 2 - 1).applyMatrix4(t.matrixWorld).sub(origin)).normalize();
  } else {
    dir.set(r() * 2 - 1, r() * 2 - 1, r() * 2 - 1).normalize();
  }
  raycaster.set(origin, dir);
  raycaster.near = r() < 0.2 ? r() * 20 : 0;
  raycaster.far = r() < 0.2 ? 10 + r() * 40 : Infinity;
  raycaster.layers.set(0);
  if (r() < 0.1) raycaster.layers.enable(1);
}

/** Sprite.raycast reads the raycaster's camera. */
const CAMERA = new THREE.PerspectiveCamera();
CAMERA.updateMatrixWorld();

const hitKey = (h: THREE.Intersection): string => [h.distance, h.point.x, h.point.y, h.point.z, h.object.uuid, h.faceIndex, h.instanceId, h.index].join('|');

afterEach(() => setPickPrefilterOverride(null));

describe('PERF.hover-pick-prefilter - same hits as three', () => {
  it('a rejected root has no hits, the kept roots give the stock hit list, and the pick is identical', () => {
    let rays = 0, rejected = 0, kept = 0, picksFound = 0, rejectedNonEmpty = 0;
    for (const seed of [1, 7, 42, 1234]) {
      const { roots, r } = buildWorld(seed, 60);
      const som = somWith(roots);
      const raycaster = new THREE.Raycaster();
      raycaster.camera = CAMERA;
      for (let n = 0; n < 300; n++) {
        randomRay(r, roots, raycaster);
        rays++;
        const keptRoots: THREE.Object3D[] = [];
        for (const root of roots) {
          if (rootMayBeHit(root, raycaster)) { keptRoots.push(root); kept++; continue; }
          rejected++;
          if (intersectDrawn(raycaster, root).length !== 0) rejectedNonEmpty++;
        }
        const all = drawnAll(raycaster, roots).map(hitKey);
        const fromKept = drawnAll(raycaster, keptRoots).map(hitKey);
        expect(fromKept).toEqual(all);

        setPickPrefilterOverride(false);
        const stock = som.pickAtScreenPos(raycaster);
        setPickPrefilterOverride(true);
        const pre = som.pickAtScreenPos(raycaster);
        expect(pre?.obj).toBe(stock?.obj);
        expect(Object.is(pre?.distance, stock?.distance)).toBe(true);
        if (stock) picksFound++;
      }
    }
    expect(rejectedNonEmpty).toBe(0);
    // not vacuous: most roots are rejected, some are kept, and many rays find something
    expect(rays).toBe(1200);
    expect(rejected).toBeGreaterThan(kept * 5);
    expect(kept).toBeGreaterThan(300);
    expect(picksFound).toBeGreaterThan(300);
  });

  it('drops a root whose only mesh is hidden, and keeps one holding a Points, a Line or a Sprite', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 1, 10), new THREE.Vector3(0, 0, -1));
    raycaster.camera = CAMERA;
    const hiddenOnly = new THREE.Group();
    const hidden = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    hidden.visible = false; hidden.position.set(0, 1, 0);
    hiddenOnly.add(new THREE.Group().add(hidden));
    const kinds: THREE.Object3D[] = [
      new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 1, 0)]), new THREE.PointsMaterial()),
      new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-1, 1, 0), new THREE.Vector3(1, 1, 0)]), new THREE.LineBasicMaterial()),
      Object.assign(new THREE.Sprite(new THREE.SpriteMaterial()), {}),
    ];
    (kinds[2] as THREE.Sprite).position.set(0, 1, 0);
    // a hidden mesh is not drawn, so it is no pick candidate: the pick finds nothing in the root and the pre-filter drops it
    hiddenOnly.updateMatrixWorld(true);
    expect(intersectDrawn(raycaster, hiddenOnly)).toEqual([]);
    expect(rootMayBeHit(hiddenOnly, raycaster)).toBe(false);
    for (const root of kinds.map((k) => new THREE.Group().add(k))) {
      root.updateMatrixWorld(true);
      expect(intersectDrawn(raycaster, root).length).toBeGreaterThan(0);
      expect(rootMayBeHit(root, raycaster)).toBe(true);
    }
  });

  it('a hidden subtree is skipped as a whole, and the walk resumes after it (subtree ends)', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 1, 10), new THREE.Vector3(0, 0, -1));
    const box = (): THREE.Mesh => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); m.position.set(0, 1, 0); m.geometry.computeBoundingSphere(); return m; };
    // root > [ a > [ a1 > [deepVisibleMesh], a2 ], b ]: a is hidden, so deepVisibleMesh (itself visible) is not drawn
    const root = new THREE.Group();
    const a = new THREE.Group(); const a1 = new THREE.Group(); const a2 = new THREE.Group(); const b = new THREE.Group();
    root.add(a, b); a.add(a1, a2);
    const deep = box(); a1.add(deep);
    a.visible = false;
    root.updateMatrixWorld(true);
    expect(intersectDrawn(raycaster, root)).toEqual([]);
    expect(rootMayBeHit(root, raycaster)).toBe(false);
    // a visible mesh in the sibling AFTER the hidden subtree is still found: the walk resumes at the subtree's end
    const sib = box(); b.add(sib);
    root.updateMatrixWorld(true);
    for (let k = 0; k < CHURN_CLEAN_RESET + 1; k++) expect(rootMayBeHit(root, raycaster)).toBe(true);
    expect(intersectDrawn(raycaster, root)[0]?.object).toBe(sib);
    // and a mesh in the hidden branch's own later child (a2) is skipped; un-hiding the branch brings back both
    a2.add(box());
    root.updateMatrixWorld(true);
    expect(intersectDrawn(raycaster, root).map((h) => h.object)).not.toContain(deep);
    a.visible = true; // a flip needs no rebuild: visible is read live
    expect(intersectDrawn(raycaster, root).map((h) => h.object)).toContain(deep);
    expect(rootMayBeHit(root, raycaster)).toBe(true);
  });

  it('rejects a root whose meshes are only on a layer the raycaster does not test', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    mesh.layers.set(2);
    const root = new THREE.Group().add(mesh);
    root.updateMatrixWorld(true);
    expect(intersectDrawn(raycaster, root)).toEqual([]);
    expect(rootMayBeHit(root, raycaster)).toBe(false);
    raycaster.layers.enable(2);
    expect(intersectDrawn(raycaster, root).length).toBeGreaterThan(0);
    expect(rootMayBeHit(root, raycaster)).toBe(true);
  });
});

describe('PERF.hover-pick-prefilter - the flat lists follow structure changes', () => {
  // bounding sphere computed, as after three's first raycast of it (a mesh with none yet is always a candidate)
  const onRay = (): THREE.Mesh => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); m.geometry.computeBoundingSphere(); return m; };
  const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));

  it('a mesh added deep in a cached tree is found; removed, it is not', () => {
    // CHURN_CLEAN_RESET clean calls after each change keep the churn guard out of it (a change per step is not churn)
    const settled = (r: THREE.Object3D): boolean => {
      const a = rootMayBeHit(r, raycaster);
      for (let k = 0; k < CHURN_CLEAN_RESET; k++) expect(rootMayBeHit(r, raycaster)).toBe(a);
      return a;
    };
    const root = new THREE.Group(); root.position.set(5, 0, 0);
    const a = new THREE.Group(); const b = new THREE.Group();
    root.add(a); a.add(b);
    const off = onRay(); root.add(off);
    root.updateMatrixWorld(true);
    expect(settled(root)).toBe(false);
    const m = onRay(); m.position.set(-5, 0, 0);
    b.add(m);
    root.updateMatrixWorld(true);
    expect(settled(root)).toBe(true);
    expect(flatTree(root)).toContain(m);
    b.remove(m);
    expect(settled(root)).toBe(false);
    b.add(m); // a removed-then-readded node
    expect(settled(root)).toBe(true);
    m.removeFromParent();
    expect(settled(root)).toBe(false);
  });

  it('a subtree added under a cached tree brings its own descendants; a node moved between roots follows', () => {
    const r1 = new THREE.Group(); r1.position.set(0, 0, 0);
    const r2 = new THREE.Group(); r2.position.set(0, 50, 0);
    r1.add(new THREE.Group()); r2.add(new THREE.Group());
    for (const r of [r1, r2]) r.updateMatrixWorld(true);
    expect(rootMayBeHit(r1, raycaster)).toBe(false);
    expect(rootMayBeHit(r2, raycaster)).toBe(false);
    const sub = new THREE.Group(); const inner = new THREE.Group(); const m = onRay();
    sub.add(inner); inner.add(m);
    r2.children[0].add(sub); // the subtree first hangs under r2 (off the ray: r2 is at y = 50)
    r2.updateMatrixWorld(true);
    expect(rootMayBeHit(r2, raycaster)).toBe(false);
    expect(flatTree(r2)).toContain(m);
    r1.children[0].attach(sub); // moved to r1 (attach keeps its world place: still off the ray)
    sub.position.set(0, 0, 0); r1.updateMatrixWorld(true);
    expect(flatTree(r2)).not.toContain(m);
    expect(rootMayBeHit(r1, raycaster)).toBe(true);
    expect(intersectDrawn(raycaster, r1)[0]?.object).toBe(m);
  });

  it('a server root nested inside another root stays current in both lists', () => {
    const outer = new THREE.Group(); const nested = new THREE.Group();
    outer.add(nested);
    outer.updateMatrixWorld(true);
    expect(rootMayBeHit(outer, raycaster)).toBe(false);
    expect(rootMayBeHit(nested, raycaster)).toBe(false);
    nested.add(onRay());
    outer.updateMatrixWorld(true);
    expect(rootMayBeHit(nested, raycaster)).toBe(true);
    expect(rootMayBeHit(outer, raycaster)).toBe(true);
    // later events on the shared node must still reach BOTH roots; settle runs past any churn cooldown and
    // returns the filtered answer
    const settle = (r: THREE.Object3D): boolean => {
      let v = false;
      for (let k = 0; k < CHURN_COOLDOWN + CHURN_CLEAN_RESET + 2; k++) v = rootMayBeHit(r, raycaster);
      return v;
    };
    const check = (want: boolean): void => {
      outer.updateMatrixWorld(true);
      for (const r of [outer, nested]) {
        expect(intersectDrawn(raycaster, r).length > 0).toBe(want);
        expect(settle(r)).toBe(want);
      }
    };
    nested.clear();
    const a = onRay(); nested.add(a); check(true);
    nested.remove(a); check(false);
    const b = onRay(); nested.add(b); check(true);
  });
});

describe('PERF.hover-pick-prefilter - less work', () => {
  it("three's recursive raycast runs only on the kept roots, and each root's list is built once", () => {
    // meshes and groups only (Points, Line and Sprite roots are always handed to three); the stock pick below
    // computes every bounding sphere, as the first hover frames do
    const { roots } = buildWorld(99, 40, true);
    const som = somWith(roots);
    // a ray straight up from far below everything: no root is hit
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, -1000, 0), new THREE.Vector3(1, 0, 0));
    raycaster.camera = CAMERA;
    // a pick's raycast of one root is one intersectDrawn call (drawnPickStats)
    const measured = <T>(pick: () => T): { calls: number; value: T } => { const c0 = drawnPickStats.calls; const value = pick(); return { calls: drawnPickStats.calls - c0, value }; };
    const callsOf = (pick: () => unknown): number => measured(pick).calls;

    setPickPrefilterOverride(false);
    expect(callsOf(() => expect(som.pickAtScreenPos(raycaster)).toBeNull())).toBe(40);

    setPickPrefilterOverride(true);
    const builds0 = pickPrefilterStats.builds;
    expect(callsOf(() => { for (let f = 0; f < 10; f++) expect(som.pickAtScreenPos(raycaster)).toBeNull(); })).toBe(0);
    expect(pickPrefilterStats.builds - builds0).toBeLessThanOrEqual(40); // every root at most once (lists built earlier are reused)
    const builds1 = pickPrefilterStats.builds;
    for (let f = 0; f < 10; f++) som.pickAtScreenPos(raycaster);
    expect(pickPrefilterStats.builds).toBe(builds1);

    // aimed at one root: exactly that root is handed to three
    const target = roots[3];
    const at = new THREE.Vector3().setFromMatrixPosition(target.children[0].children[0].matrixWorld);
    raycaster.set(new THREE.Vector3(at.x, 500, at.z), new THREE.Vector3(0, -1, 0));
    const { calls: preCalls, value: pre } = measured(() => som.pickAtScreenPos(raycaster));
    setPickPrefilterOverride(false);
    const { calls: stockCalls, value: stock } = measured(() => som.pickAtScreenPos(raycaster));
    expect(stockCalls).toBe(40);
    expect(preCalls).toBeLessThan(40);
    expect(preCalls).toBeGreaterThan(0);
    expect(pre?.obj).toBe(stock?.obj);
    expect(Object.is(pre?.distance, stock?.distance)).toBe(true);
  });
});

describe('PERF.hover-pick-prefilter - the switch', () => {
  it('is on by default in DreamWeave, off upstream, and ?pickprefilter=0 turns it off', () => {
    expect(PICK_PREFILTER_DREAMWEAVE_DEFAULT).toBe(true);
    expect(perfSwitchOnForPickPrefilter({ search: '', dreamWeave: true, urlOverrides: false })).toBe(true);
    expect(perfSwitchOnForPickPrefilter({ search: '', dreamWeave: false, urlOverrides: false })).toBe(false);
    expect(perfSwitchOnForPickPrefilter({ search: '?pickprefilter=0', dreamWeave: true, urlOverrides: false })).toBe(false);
  });
});

describe('PERF.hover-pick-prefilter - review fixes', () => {
  const box = (): THREE.Mesh => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); m.geometry.computeBoundingSphere(); return m; };

  it('a held item carried across appearance rebuilds does not keep the replaced roots alive', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));
    // the held copy (WieldedItemVisual: a `wielded_*` child of a part) that outlives every rebuild
    const held = new THREE.Group(); held.name = 'wielded_1'; held.add(box());
    const makeRoot = (): THREE.Group => {
      const root = new THREE.Group(); const part = new THREE.Group(); part.name = 'part_0';
      part.add(box()); root.add(part); root.position.set(0, 50, 0); return root;
    };
    let current = makeRoot();
    current.children[0].add(held);
    const refs: WeakRef<THREE.Object3D>[] = [];
    const N = 50;
    for (let i = 0; i < N; i++) {
      current.updateMatrixWorld(true);
      rootMayBeHit(current, raycaster); // lists the held copy under this root
      refs.push(new WeakRef(current));
      const next = makeRoot();
      restoreHeldAttachments(next, takeHeldAttachments(current)); // the appearance rebuild (ServerObjectManager ~:1950-2030)
      current = next;
    }
    rootMayBeHit(current, raycaster);
    for (let k = 0; k < 5; k++) { gc(); await new Promise((r) => setTimeout(r, 0)); }
    const alive = refs.filter((r) => r.deref() !== undefined).length;
    expect(held.parent?.parent).toBe(current);
    expect(alive).toBe(0);
  });

  it('a churning root goes to three for a cooldown instead of rebuilding every pick, with the same hits', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));
    const root = new THREE.Group(); const part = new THREE.Group(); root.add(part); part.add(box());
    root.updateMatrixWorld(true);
    let kept = 0;
    const PICKS = 300;
    for (let f = 0; f < PICKS; f++) {
      const fx = box(); fx.position.set(0, 40, 0); part.add(fx); // an effect added and removed every frame
      root.updateMatrixWorld(true);
      if (rootMayBeHit(root, raycaster)) kept++;
      if (f % 2 === 0) expect(rootMayBeHit(root, raycaster)).toBe(true); // a second pick in the same frame (a click): clean
      expect(intersectDrawn(raycaster, root).length).toBeGreaterThan(0); // the box on the ray: never skippable
      part.remove(fx);
    }
    expect(kept).toBe(PICKS);
    // about CHURN_STREAK - 1 builds per cooldown cycle, not one per pick
    expect(CHURN_STREAK).toBeLessThan(CHURN_COOLDOWN);
    expect(rootListBuilds(root)).toBeLessThan(PICKS / 10); // not a build per pick, whatever the constants say
    expect(rootListBuilds(root)).toBeGreaterThan(0);
    // churn stops: back to the filtered path after the cooldown, one build, then skipped while off the ray
    root.position.set(0, 80, 0); root.updateMatrixWorld(true);
    for (let f = 0; f < CHURN_COOLDOWN + 5; f++) rootMayBeHit(root, raycaster);
    const b = rootListBuilds(root);
    for (let f = 0; f < 10; f++) expect(rootMayBeHit(root, raycaster)).toBe(false);
    expect(rootListBuilds(root)).toBe(b);
  });

  it('a raycast override assigned to a node after its list was built is honoured', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));
    const root = new THREE.Group(); const marker = new THREE.Group(); root.add(marker);
    root.updateMatrixWorld(true);
    expect(rootMayBeHit(root, raycaster)).toBe(false);
    marker.raycast = (_r: THREE.Raycaster, out: THREE.Intersection[]) => { out.push({ distance: 3, point: new THREE.Vector3(), object: marker } as THREE.Intersection); };
    expect(intersectDrawn(raycaster, root).length).toBe(1);
    expect(rootMayBeHit(root, raycaster)).toBe(true);
  });

  it('a SkinnedMesh is always a candidate (its raycast is not filtered)', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 10), new THREE.Vector3(0, 0, -1));
    raycaster.camera = CAMERA;
    const g = new THREE.BoxGeometry(1, 1, 1);
    const n = g.attributes.position.count;
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Array(n * 4).fill(0), 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Array(n * 4).fill(0).map((_, i) => (i % 4 === 0 ? 1 : 0)), 4));
    const sm = new THREE.SkinnedMesh(g, new THREE.MeshBasicMaterial());
    const bone = new THREE.Bone(); sm.add(bone); sm.bind(new THREE.Skeleton([bone]));
    const root = new THREE.Group().add(sm);
    root.updateMatrixWorld(true);
    expect(rootMayBeHit(root, raycaster)).toBe(true);
    expect(intersectDrawn(raycaster, root).length).toBeGreaterThan(0);
    root.position.set(0, 90, 0); root.updateMatrixWorld(true);
    expect(rootMayBeHit(root, raycaster)).toBe(true); // off the ray, still handed to three
    expect(intersectDrawn(raycaster, root)).toEqual([]);
  });

  it('the census ratchet labels matrixWalk visits as a count, not time, and nothing else', () => {
    const text = formatRatchet({
      verdict: 'mixed', mismatch: [],
      rises: [{ path: 'classic/h6/matrixWalk/visits', baseline: 1, current: 2 }, { path: 'classic/h6/draws', baseline: 1, current: 2 }],
      falls: [{ path: 'classic/h7/matrixWalk/visits', baseline: 3, current: 2 }],
    } as never);
    expect(text.split('\n')).toEqual([
      'RISE  classic/h6/matrixWalk/visits: 1 -> 2 (nodes visited: a count, not time)',
      'RISE  classic/h6/draws: 1 -> 2',
      'FALL  classic/h7/matrixWalk/visits: 3 -> 2 (nodes visited: a count, not time)',
    ]);
  });
});
