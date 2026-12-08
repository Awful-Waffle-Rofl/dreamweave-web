/**
 * DreamWeave perf (offscreen objects, `?offscreenobjects=`, dreamweave/perf/offscreenObjects.ts): a server object outside the
 * frustum skips the draw-only work, and nothing drawn changes.
 *
 * Twin worlds: the same ring of creatures (the four ml-fight-replay Setups, built through ServerObjectManager.createObject) in two
 * scenes, both with the hidden-subtree skip and DegradeLod. A is stock; B runs the per-frame decide / beforeDraw / afterDraw. The
 * camera orbits the ring 9.4 m behind a turning viewer, so creatures cross the frustum edge in both directions. Every frame:
 *   - right after decide (before the draw, where DegradeLod and the shadow pass read matrices), every root B did not suppress holds
 *     either A's matrices (last frame's walk) or a fresh recompute (a root woken this frame): never an older pose;
 *   - the draw list (three's projectObject: visible chain, layers, per-mesh frustum test) is the same set in both, and every drawn
 *     mesh's world matrix agrees at 1e-6, on the frames a creature enters the view included;
 *   - DegradeLod left the suppressed parts alone.
 * Then, on plain graphs (no dats): the shadow exemptions (near-cascade creature, every non-creature), the light-carrier exemption, the
 * shadow pass's safety net, the indoor view and a moved camera hiding nothing, and the live switch.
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
import {
  installHiddenSubtreeMatrixSkip, refreshSubtree, setVisibleQuiet, skippedSubtreeCount,
} from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { sliceSphere } from '../packages/renderer/src/dreamweave/gfx/shadows/cascade.js';
import { SH_NEAR_SPLIT_M, SH_PULLBACK_M } from '../packages/renderer/src/dreamweave/gfx/shadows/constants.js';
import {
  OffscreenObjects, isOffscreenSuppressed, offscreenObjectsOn, setOffscreenObjectsOverride, type NearCasterVolume,
} from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const HOOKS = { setVisibleQuiet, refreshSubtree };

/** The four Setups of the ml-fight-replay pack with one wcid's ObjDesc each (as tests/verify-dreamweave-perf-creature-walk.ts). */
const CREATURES = [
  { setup: 0x02000a43, mtable: 150995131, palette: 67113247, sub: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]], scale: 1.1, state: 1032 },
  { setup: 0x02000a95, mtable: 150995133, palette: 67113270, sub: [[67115279, 72, 128], [67115279, 200, 56]], scale: 7, state: 1032 },
  { setup: 0x020008f9, mtable: 150995096, palette: 67111919, sub: [[67111922, 96, 16]], scale: 1.65, state: 3080 },
  { setup: 0x02000037, mtable: 150994971, palette: 67109307, sub: [[67116470, 0, 8], [67114021, 8, 0], [67116470, 8, 128], [67116470, 136, 112]], scale: 1.1, state: 1032 },
] as const;

interface World { som: ServerObjectManager; scene: THREE.Scene; lod: DegradeLod }

function world(portal: DatDatabase): World {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const smr = new SetupModelRenderer(portal, new ModelRenderer(portal, mf));
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  const scene = new THREE.Scene();
  installHiddenSubtreeMatrixSkip(scene);
  const som = new ServerObjectManager(smr, new AppearanceManager(portal), scene);
  som.setPortalDb(portal);
  return { som, scene, lod };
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

/** Every node under `root` in traversal order. */
function nodes(root: THREE.Object3D): THREE.Object3D[] { const out: THREE.Object3D[] = []; root.traverse((o) => out.push(o)); return out; }

const _frustum = new THREE.Frustum();
const _pm = new THREE.Matrix4();
/** three's projectObject for meshes: the visible chain, the camera's layers, the per-mesh frustum test. Keyed by root index + node index. */
function drawList(roots: THREE.Object3D[], camera: THREE.Camera): Map<string, THREE.Matrix4> {
  camera.updateMatrixWorld();
  _pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _frustum.setFromProjectionMatrix(_pm);
  const out = new Map<string, THREE.Matrix4>();
  roots.forEach((root, ri) => {
    const all = nodes(root);
    const index = new Map(all.map((o, i) => [o, i]));
    const visit = (o: THREE.Object3D): void => {
      if (!o.visible) return;
      const m = o as THREE.Mesh;
      if (m.isMesh && o.layers.test(camera.layers) && (!o.frustumCulled || _frustum.intersectsObject(o))) out.set(`${ri}/${index.get(o)}`, o.matrixWorld.clone());
      for (const c of o.children) visit(c);
    };
    visit(root);
  });
  return out;
}

/** Each node's world matrix recomputed from its locals (three's arithmetic), without touching the graph. */
function freshWorld(root: THREE.Object3D): THREE.Matrix4[] {
  const out: THREE.Matrix4[] = [];
  const at = new Map<THREE.Object3D, THREE.Matrix4>();
  root.traverse((o) => {
    const local = o.matrixAutoUpdate ? new THREE.Matrix4().compose(o.position, o.quaternion, o.scale) : o.matrix.clone();
    const parent = o === root ? (o.parent ? o.parent.matrixWorld : new THREE.Matrix4()) : at.get(o.parent!)!;
    const w = new THREE.Matrix4().multiplyMatrices(parent, local);
    at.set(o, w);
    out.push(w);
  });
  return out;
}

function diff(a: readonly THREE.Matrix4[], b: readonly THREE.Matrix4[]): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) for (let k = 0; k < 16; k++) d = Math.max(d, Math.abs(a[i].elements[k] - b[i].elements[k]));
  return d;
}

/** The scenario camera: 9.4 m behind the viewer at the ring's centre, 2.5 m up, looking at it. */
function placeCamera(cam: THREE.PerspectiveCamera, yaw: number): void {
  cam.position.set(Math.sin(yaw) * 9.4, 2.5, Math.cos(yaw) * 9.4);
  cam.lookAt(0, 1, 0);
  cam.updateMatrixWorld();
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('offscreen objects on the real dat', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); setElidePartsOverride(true); });
  afterEach(() => { setOffscreenObjectsOverride(null); });

  it('twin worlds under an orbiting camera: same draw list and matrices every frame (entries included), no stale pose before the draw', () => {
    setOffscreenObjectsOverride(true);
    const A = world(portal), B = world(portal);
    const RADII = [3.5, 6, 9, 13, 18, 24, 31, 38, 46, 55, 5, 11, 21, 35, 50, 8];
    const rootsA: THREE.Object3D[] = [], rootsB: THREE.Object3D[] = [];
    const spot: THREE.Vector3[] = [];
    RADII.forEach((r, i) => {
      const c = CREATURES[i % CREATURES.length];
      rootsA.push(create(A.som, c, 0x80001000 + i));
      rootsB.push(create(B.som, c, 0x80001000 + i));
      const a = (i * 2.399963) % (Math.PI * 2); // golden angle: spread all around
      spot.push(new THREE.Vector3(Math.sin(a) * r, 0, Math.cos(a) * r));
    });
    const off = new OffscreenObjects({ scene: B.scene, objects: () => B.som.getAllObjects().values(), hooks: HOOKS });
    const camA = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500), camB = camA.clone();
    const dt = 1 / 30;
    let worstDraw = 0, worstPre = 0, skipped = 0, entries = 0, lodSkipped = 0, framesWithSkip = 0, walkSkipped = 0;
    let suppressedBefore = new Set<number>();
    for (let f = 0; f < 320; f++) {
      A.som.updateAnimations(dt);
      B.som.updateAnimations(dt);
      for (let i = 0; i < spot.length; i++) {
        rootsA[i].position.copy(spot[i]);
        rootsB[i].position.copy(spot[i]);
      }
      const yaw = f * (2.5 * Math.PI / 180);
      placeCamera(camA, yaw);
      placeCamera(camB, yaw);
      off.decide(camB);
      skipped += off.lastSkipped;
      if (off.lastSkipped > 0) framesWithSkip++;
      // Before the draw: a kept root holds A's matrices (last frame's walk) or a fresh recompute (woken this frame).
      for (let i = 0; i < rootsB.length; i++) {
        if (isOffscreenSuppressed(rootsB[i])) continue;
        const b = nodes(rootsB[i]).map((o) => o.matrixWorld);
        const a = nodes(rootsA[i]).map((o) => o.matrixWorld);
        worstPre = Math.max(worstPre, Math.min(diff(b, a), diff(b, freshWorld(rootsB[i]))));
      }
      A.lod.updateParts(camA.position, A.scene);
      B.lod.updateParts(camB.position, B.scene);
      lodSkipped += B.lod.lastUpdate.skippedHidden;
      off.beforeDraw(camB, false);
      A.scene.updateMatrixWorld();
      B.scene.updateMatrixWorld();
      walkSkipped += skippedSubtreeCount(B.scene);
      const da = drawList(rootsA, camA), db = drawList(rootsB, camB);
      off.afterDraw();
      expect([...db.keys()].sort(), `frame ${f}: draw list`).toEqual([...da.keys()].sort());
      for (const [k, m] of da) worstDraw = Math.max(worstDraw, diff([db.get(k)!], [m]));
      const now = new Set<number>();
      rootsB.forEach((r, i) => { if (isOffscreenSuppressed(r)) now.add(i); else if (suppressedBefore.has(i)) entries++; });
      suppressedBefore = now;
    }
    expect(worstDraw).toBeLessThanOrEqual(1e-6);
    expect(worstPre).toBeLessThanOrEqual(1e-6);
    // Not vacuous: objects were skipped (DegradeLod and the walk too), and objects came back into view.
    expect(framesWithSkip).toBeGreaterThan(200);
    expect(skipped).toBeGreaterThan(320);
    expect(lodSkipped).toBeGreaterThan(0);
    expect(walkSkipped).toBeGreaterThanOrEqual(skipped);
    expect(entries).toBeGreaterThan(10);
    const stats = off.readStats();
    expect(stats.skipped).toBe(skipped);
    expect(stats.kept.inView).toBeGreaterThan(0);
    // The pose moved over the run (a frozen pose would make the pre-draw check vacuous).
    const parts = rootsB[0].children.filter((p) => /^part_/.test(p.name));
    const before = parts.map((p) => p.matrixWorld.clone());
    B.som.updateAnimations(0.4);
    B.scene.updateMatrixWorld();
    expect(parts.some((p, i) => !p.matrixWorld.equals(before[i]))).toBe(true);
  });
});

/** A stand-in creature: a root with two part groups, each holding a box mesh. */
function standIn(scene: THREE.Scene, x: number, z: number): THREE.Group {
  const root = new THREE.Group();
  root.position.set(x, 0, z);
  for (let i = 0; i < 2; i++) {
    const part = new THREE.Group();
    part.name = `part_${i}`;
    part.position.set(0, 0.5 + i * 0.8, 0);
    part.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.8, 0.4), new THREE.MeshBasicMaterial()));
    root.add(part);
  }
  scene.add(root);
  return root;
}

/** Camera at the origin, 1.5 m up, looking down -Z. */
function frontCamera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
  cam.position.set(0, 1.5, 0);
  cam.lookAt(0, 1.5, -1);
  cam.updateMatrixWorld();
  return cam;
}

/** The near cascade for `cam`, the sun along `sun` (unit, toward the sun). */
function nearVolume(cam: THREE.PerspectiveCamera, sun: THREE.Vector3): NearCasterVolume {
  const s = sliceSphere(cam.fov, cam.aspect, cam.near, SH_NEAR_SPLIT_M);
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
  return { center: cam.position.clone().addScaledVector(fwd, s.centerDepth), sun: sun.clone().normalize(), radius: s.radius, pullback: SH_PULLBACK_M, centerDepth: s.centerDepth };
}

describe('offscreen objects (plain graphs)', () => {
  afterEach(() => { setOffscreenObjectsOverride(null); });

  function setup(): { scene: THREE.Scene; cam: THREE.PerspectiveCamera; list: { mesh: THREE.Object3D; itemType: number }[]; add: (x: number, z: number, itemType?: number) => THREE.Group } {
    setOffscreenObjectsOverride(true);
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const cam = frontCamera();
    const list: { mesh: THREE.Object3D; itemType: number }[] = [];
    const add = (x: number, z: number, itemType = 0x10): THREE.Group => { const r = standIn(scene, x, z); list.push({ mesh: r, itemType }); return r; };
    scene.updateMatrixWorld();
    return { scene, cam, list, add };
  }

  it('in front is kept, behind is suppressed, hidden only for the draw, and the walk skips it', () => {
    const { scene, cam, list, add } = setup();
    const front = add(0, -10), behind = add(0, 20);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    expect(isOffscreenSuppressed(front)).toBe(false);
    expect(isOffscreenSuppressed(behind)).toBe(true);
    const stale = behind.children[0].matrixWorld.clone();
    behind.children[0].position.y += 1;
    off.beforeDraw(cam, false);
    expect(behind.visible).toBe(false);
    scene.updateMatrixWorld();
    expect(skippedSubtreeCount(scene)).toBe(1);
    expect(behind.children[0].matrixWorld.equals(stale)).toBe(true); // not walked
    off.afterDraw();
    expect(behind.visible).toBe(true);
    expect(behind.children[0].matrixWorld.equals(stale)).toBe(true); // the quiet show forced nothing
    // It comes into view: woken in decide, before anything reads it.
    cam.lookAt(0, 1.5, 1);
    cam.updateMatrixWorld();
    off.decide(cam);
    expect(isOffscreenSuppressed(behind)).toBe(false);
    expect(behind.children[0].matrixWorld.elements[13]).toBeCloseTo(1.5, 9);
  });

  it('sun shadows live: a creature inside the near caster volume (toward a low sun) is kept, one outside it is suppressed, every non-creature is kept', () => {
    const { scene, cam, list, add } = setup();
    const sun = new THREE.Vector3(0, 0.25, 1); // low, behind the camera
    const towardSun = add(0, 40); // behind the camera, toward the sun: casts into the near slice
    const aside = add(-60, 30); // behind and far to the side: outside the volume
    const item = add(-60, 32, 0x80); // a non-creature: may cast in the far cascade
    scene.updateMatrixWorld();
    let live = true;
    const vol = nearVolume(cam, sun);
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS, sunShadows: () => live, casterVolume: () => vol });
    off.decide(cam);
    expect(isOffscreenSuppressed(towardSun)).toBe(false);
    expect(isOffscreenSuppressed(aside)).toBe(true);
    expect(isOffscreenSuppressed(item)).toBe(false);
    expect(off.readStats().kept.shadow).toBe(2);
    live = false;
    off.decide(cam);
    expect(isOffscreenSuppressed(towardSun)).toBe(true);
    expect(isOffscreenSuppressed(item)).toBe(true);
  });

  it('the shadow pass wakes a suppressed creature inside the volume it actually fitted (shown, matrices current)', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 40);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    off.beforeDraw(cam, false);
    expect(r.visible).toBe(false);
    r.children[1].position.y += 2;
    const vol = nearVolume(cam, new THREE.Vector3(0, 0.25, 1));
    expect(off.wakeInCasterVolume(vol, 0.5)).toBe(1);
    expect(isOffscreenSuppressed(r)).toBe(false);
    expect(r.visible).toBe(true);
    expect(r.children[1].matrixWorld.elements[13]).toBeCloseTo(3.3, 9);
    off.afterDraw();
    expect(r.visible).toBe(true);
    // A volume elsewhere wakes nothing.
    off.decide(cam);
    expect(off.wakeInCasterVolume(nearVolume(cam, new THREE.Vector3(0, 0.25, -1)), 0.5)).toBe(0);
  });

  it('a light carrier is never suppressed (three gathers lights while walking the draw), and is once the light is gone', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 20);
    const light = new THREE.PointLight(0xffffff, 1, 10);
    r.children[0].add(light);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(false);
    expect(off.readStats().kept.light).toBe(1);
    r.children[0].remove(light);
    off.decide(cam); // the subtree changed size: measured again first
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
  });

  it('nothing is hidden while the indoor view is up or once the camera moved after decide; everything is woken', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 20);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
    off.beforeDraw(cam, true);
    expect(r.visible).toBe(true);
    expect(isOffscreenSuppressed(r)).toBe(false);
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
    cam.position.x += 0.01;
    cam.updateMatrixWorld();
    off.beforeDraw(cam, false);
    expect(r.visible).toBe(true);
    expect(isOffscreenSuppressed(r)).toBe(false);
    const s = off.readStats();
    expect(s.kept.indoor).toBe(1);
    expect(s.kept.camera).toBe(1);
  });

  it('the switch is read live: off suppresses nothing and wakes what was suppressed', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 20);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
    setOffscreenObjectsOverride(false);
    expect(offscreenObjectsOn()).toBe(false);
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(false);
    expect(off.lastSkipped).toBe(0);
  });
});
