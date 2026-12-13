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
 * B's roots carry the owned matrix walk (dreamweave/perf/creatureWalk.ts), as in the page. Mid-run, on both worlds alike, an identity
 * leaf mesh is scaled (a hit-flash pulse), a child is hung under a leaf mesh and a part-level node is added, on suppressed roots and
 * on a drawn one.
 * Then, on plain graphs (no dats): the shadow exemptions (near-cascade creature, every non-creature), the light-carrier exemption, the
 * shadow pass's safety net, the indoor view and a moved camera hiding nothing, and the live switch; and the review fixes: the
 * scene-level object-light carrier and a glowing wielded weapon (kept, and lit even when forced off screen), indoor frames doing no
 * work, the measure budget, the shadow pass correcting a wrong expectation on every cascade schedule, a despawn while suppressed,
 * a throwing draw, and a mirrored projection. Round 2: a suppressed root's reach measured again while it stays suppressed (a pose
 * that grows off screen is drawn again once it reaches the view), a held torch (its carrier owned by the held item, the second
 * guard alone keeps it lit), the glow holders forgotten on reset, and the page wiring (offscreenWiring.ts): the published near
 * cascade's field mapping, the shadow expectation, and a failing or removed safety net turning the feature off.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { setLodFastOverride } from '../packages/renderer/src/dreamweave/perf/lodFast.js';
import { sliceSphere } from '../packages/renderer/src/dreamweave/gfx/shadows/cascade.js';
import { SH_NEAR_SPLIT_M, SH_PULLBACK_M } from '../packages/renderer/src/dreamweave/gfx/shadows/constants.js';
import {
  MEASURE_BUDGET, OffscreenObjects, REMEASURE_FRAMES, SUPPRESSED_MEASURE_BUDGET, isOffscreenSuppressed, offscreenObjectsOn, setOffscreenObjectsOverride,
  type NearCasterVolume, type OffscreenHooks,
} from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { offscreenHoldsLight } from '../packages/renderer/src/dreamweave/perf/offscreenLightKeep.js';
import { createOffscreenWiring, readNearCasterVolume } from '../packages/renderer/src/dreamweave/perf/offscreenWiring.js';
import {
  callNearCasterHook, nearCasterHook, nearCasterRecord, publishNearCaster, shadowPassGate, sunShadowsLive,
} from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { isOwnedWalkRoot, setCreatureWalkOverride } from '../packages/renderer/src/dreamweave/perf/creatureWalk.js';
import { ObjectLightCarrier, initObjectLights, objectLightCarrierOf } from '../packages/renderer/src/effects/ObjectLights.js';
import { WeaponLightTracker, isWeaponGlowHolder, UI_EFFECTS_FIRE } from '../packages/renderer/src/dreamweave/gfx/lights/weaponLights.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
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
  afterEach(() => { setOffscreenObjectsOverride(null); setCreatureWalkOverride(null); setLodFastOverride(null); });

  // Second pass: B's DegradeLod on the grouped path (lod fast) while A keeps the per-part loop, so suppression and the grouped
  // ranges are exercised together (a suppressed root's group goes invalid and is evaluated again the frame it is woken).
  for (const lodFastB of [false, true]) it(`twin worlds under an orbiting camera: same draw list and matrices every frame (entries included), no stale pose before the draw${lodFastB ? '; B with lod fast' : ''}`, () => {
    setOffscreenObjectsOverride(true);
    const A = world(portal), B = world(portal);
    const RADII = [3.5, 6, 9, 13, 18, 24, 31, 38, 46, 55, 5, 11, 21, 35, 50, 8];
    const rootsA: THREE.Object3D[] = [], rootsB: THREE.Object3D[] = [];
    const spot: THREE.Vector3[] = [];
    RADII.forEach((r, i) => {
      rootsA.push(create(A.som, CREATURES[i % CREATURES.length], 0x80001000 + i));
      const a = (i * 2.399963) % (Math.PI * 2); // golden angle: spread all around
      spot.push(new THREE.Vector3(Math.sin(a) * r, 0, Math.cos(a) * r));
    });
    // B is the page's combination: the owned walk installed at scene.add (ServerObjectManager), the switch on.
    setCreatureWalkOverride(true);
    RADII.forEach((_, i) => { rootsB.push(create(B.som, CREATURES[i % CREATURES.length], 0x80001000 + i)); });
    expect(rootsB.every(isOwnedWalkRoot)).toBe(true);
    expect(rootsA.some(isOwnedWalkRoot)).toBe(false);
    const off = new OffscreenObjects({ scene: B.scene, objects: () => B.som.getAllObjects(), hooks: HOOKS });
    /** The same graph edit on both worlds (index-keyed draw lists stay comparable). */
    const both = (i: number, edit: (root: THREE.Object3D, w: 'A' | 'B') => void): void => { edit(rootsA[i], 'A'); edit(rootsB[i], 'B'); };
    const leafMesh = (root: THREE.Object3D): THREE.Mesh => nodes(root).find((o) => (o as THREE.Mesh).isMesh && o.children.length === 0) as THREE.Mesh;
    const edited = { suppressed: 0, drawn: 0 };
    const camA = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500), camB = camA.clone();
    const dt = 1 / 30;
    let worstDraw = 0, worstPre = 0, skipped = 0, entries = 0, lodSkipped = 0, framesWithSkip = 0, walkSkipped = 0, fastSkipped = 0;
    let suppressedBefore = new Set<number>();
    for (let f = 0; f < 320; f++) {
      if (f === 100 || f === 180) {
        // Graph edits after frames have run, on two roots suppressed last frame and one drawn: an identity leaf made non-identity
        // (a hit-flash scale), a child under a leaf mesh, a part-level node with a mesh.
        const sup = [...suppressedBefore].slice(0, 2);
        const drawn = rootsB.findIndex((r) => !isOffscreenSuppressed(r));
        expect(sup.length).toBe(2);
        for (const i of [...sup, drawn]) {
          both(i, (root) => { leafMesh(root).scale.setScalar(1.3); });
          both(i, (root) => {
            const leaf = leafMesh(root);
            const extra = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), new THREE.MeshBasicMaterial());
            extra.position.set(0.2, 0.4, 0);
            leaf.add(extra);
          });
          both(i, (root) => {
            const node = new THREE.Group();
            node.name = 'part_extra';
            node.position.set(0, 1.2, 0.3);
            node.add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicMaterial()));
            root.add(node);
          });
          if (isOffscreenSuppressed(rootsB[i])) edited.suppressed++; else edited.drawn++;
        }
      }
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
      if (lodFastB) setLodFastOverride(false);
      A.lod.updateParts(camA.position, A.scene);
      if (lodFastB) setLodFastOverride(true);
      B.lod.updateParts(camB.position, B.scene);
      lodSkipped += B.lod.lastUpdate.skippedHidden;
      fastSkipped += B.lod.lastUpdate.fastSkipped;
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
    if (lodFastB) expect(fastSkipped).toBeGreaterThan(0); else expect(fastSkipped).toBe(0);
    expect(walkSkipped).toBeGreaterThanOrEqual(skipped);
    expect(entries).toBeGreaterThan(10);
    expect(edited.suppressed).toBeGreaterThanOrEqual(4);
    expect(edited.drawn).toBeGreaterThanOrEqual(2);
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
    off.decide(cam); // the indoor view was up at the last draw: no suppression
    expect(isOffscreenSuppressed(r)).toBe(false);
    off.beforeDraw(cam, false); // a draw without it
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

/** A Setup light 1 m above the origin (LightInfo as the dat reader gives it). */
function lightInfo(): never {
  return { viewerSpaceLocation: { origin: { x: 0, y: 0, z: 1 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, color: 0xffffaa44, intensity: 1, falloff: 6, coneAngle: 0 } as never;
}

/** three's light gather: every light whose whole ancestor chain is visible (projectObject stops at an invisible node). */
function gatheredLights(scene: THREE.Scene): THREE.Light[] {
  const out: THREE.Light[] = [];
  const visit = (o: THREE.Object3D): void => {
    if (!o.visible) return;
    if ((o as THREE.Light).isLight) out.push(o as THREE.Light);
    for (const c of o.children) visit(c);
  };
  visit(scene);
  return out;
}

/** Hooks that count refreshSubtree (forced walks). */
function countingHooks(): OffscreenHooks & { refreshes: number } {
  const h = { refreshes: 0, setVisibleQuiet, refreshSubtree: (o: THREE.Object3D) => { h.refreshes++; refreshSubtree(o); } };
  return h;
}

describe('offscreen objects: review fixes (plain graphs)', () => {
  afterEach(() => { setOffscreenObjectsOverride(null); });

  function setup(): { scene: THREE.Scene; cam: THREE.PerspectiveCamera; list: { mesh: THREE.Object3D; itemType: number; guid: number }[]; add: (x: number, z: number, itemType?: number) => THREE.Group } {
    setOffscreenObjectsOverride(true);
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const cam = frontCamera();
    const list: { mesh: THREE.Object3D; itemType: number; guid: number }[] = [];
    const add = (x: number, z: number, itemType = 0x10): THREE.Group => { const r = standIn(scene, x, z); list.push({ mesh: r, itemType, guid: 0x5000 + list.length }); return r; };
    return { scene, cam, list, add };
  }

  it('a LightingOn object (its lights on a SCENE-level carrier) is kept; forced off screen, its carrier stays lit and three gathers the same lights', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 6); // behind the camera, its light 6 m from the on-screen ground in front
    const sink = { track: () => {}, untrack: () => {}, lightParent: scene };
    const made = initObjectLights(r, [lightInfo()], false, sink as never);
    expect(made.length).toBe(1);
    const carrier = objectLightCarrierOf(r)!;
    expect(carrier).toBeInstanceOf(ObjectLightCarrier);
    expect(carrier.parent).toBe(scene); // the production topology: outside the root's subtree
    made[0].visible = true; // the pool enabled it
    scene.updateMatrixWorld();
    const before = gatheredLights(scene).length;
    expect(before).toBe(1);
    // The keep (production wiring): never suppressed.
    const kept = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS, holdsLight: offscreenHoldsLight });
    kept.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(false);
    expect(kept.readStats().kept.light).toBe(1);
    // The second guard: suppressed anyway (no keep), the carrier treats the off-screen hide as drawn.
    const forced = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    forced.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
    forced.draw(cam, false, () => {
      expect(r.visible).toBe(false);
      scene.updateMatrixWorld(); // the draw's walk: the carrier syncs in it
      expect(carrier.visible).toBe(true);
      expect(gatheredLights(scene).length).toBe(before);
    });
    // A real hide (not drawn, not merely off screen) still puts the carrier out.
    r.visible = false;
    scene.updateMatrixWorld();
    expect(carrier.visible).toBe(false);
  });

  it('a holder of a glowing wielded weapon is kept; forced off screen, the weapon still offers its light (and a glowing missile too)', () => {
    const { scene, cam, list, add } = setup();
    const holder = add(0, 6);
    const sword = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1, 0.1), new THREE.MeshBasicMaterial());
    sword.name = 'wielded_sword';
    sword.userData.wieldedGuid = 0x7777;
    holder.children[0].add(sword);
    const missile = add(3, 8, 0x0);
    const objects = [
      { guid: list[0].guid, mesh: holder },
      { guid: 0x7777, mesh: sword, uiEffects: UI_EFFECTS_FIRE },
      { guid: 0x8888, mesh: missile, uiEffects: UI_EFFECTS_FIRE },
    ];
    const env = { ...NULL_ENV, serverObjects: () => objects, liveProjectiles: () => [objects[2]] } as unknown as GfxWorldEnv;
    const tracker = new WeaponLightTracker();
    const lit = (): number => { const out: unknown[] = []; tracker.collect(env, frameNo++, { push: (l) => out.push(l) }); return out.length; };
    let frameNo = 0;
    scene.updateMatrixWorld();
    expect(lit()).toBe(2); // the scan found the sword; the missile is in flight
    expect(isWeaponGlowHolder(holder)).toBe(true);
    expect(offscreenHoldsLight(holder)).toBe(true);
    expect(offscreenHoldsLight(missile)).toBe(false);
    const kept = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS, holdsLight: offscreenHoldsLight });
    kept.decide(cam);
    expect(isOffscreenSuppressed(holder)).toBe(false);
    expect(isOffscreenSuppressed(missile)).toBe(true);
    kept.wakeAll(); // the marks live on the roots: hand them to the second instance clean
    const forced = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    forced.decide(cam);
    expect(isOffscreenSuppressed(holder)).toBe(true);
    forced.draw(cam, false, () => {
      expect(holder.visible).toBe(false);
      expect(missile.visible).toBe(false);
      expect(lit()).toBe(2); // the lights phase runs inside the draw
    });
    // A real hide still drops them.
    holder.visible = false; missile.visible = false;
    expect(lit()).toBe(0);
  });

  it('indoor frames do no suppression work: nothing suppressed, no forced walk after the first, and it resumes outdoors', () => {
    const { scene, cam, list, add } = setup();
    for (let i = 0; i < 6; i++) add(i - 3, 20);
    scene.updateMatrixWorld();
    const hooks = countingHooks();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks });
    off.decide(cam);
    expect(off.lastSkipped).toBe(6);
    off.draw(cam, true, () => {}); // the indoor view came up this frame: the safety net wakes all six
    expect(list.every((c) => !isOffscreenSuppressed(c.mesh))).toBe(true);
    const after = hooks.refreshes;
    for (let f = 0; f < 10; f++) {
      off.decide(cam);
      expect(off.lastTested).toBe(0);
      expect(off.suppressedCount).toBe(0);
      off.draw(cam, true, () => {});
    }
    expect(hooks.refreshes).toBe(after);
    off.draw(cam, false, () => {}); // back outdoors
    off.decide(cam);
    expect(off.lastSkipped).toBe(6);
  });

  it('measuring is capped per frame: 100 roots made together are measured MEASURE_BUDGET at a time, then spread over REMEASURE_FRAMES', () => {
    const { scene, cam, list, add } = setup();
    for (let i = 0; i < 100; i++) add((i % 10) - 5, -8 - Math.floor(i / 10)); // all in front
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    let max = 0, total = 0, unmeasuredKept = 0;
    for (let f = 0; f < 3 * REMEASURE_FRAMES; f++) {
      off.decide(cam);
      max = Math.max(max, off.lastMeasured);
      total += off.lastMeasured;
      unmeasuredKept += off.readStats().kept.unmeasured;
    }
    expect(max).toBeLessThanOrEqual(MEASURE_BUDGET);
    // Every root measured about once per REMEASURE_FRAMES (none starved, none measured every frame).
    expect(total).toBeGreaterThanOrEqual(250);
    expect(total).toBeLessThanOrEqual(320);
    expect(unmeasuredKept).toBeGreaterThan(0); // the burst waited, drawn
    // Not yet measured means drawn: a root behind the camera is kept until its turn.
    const late = add(0, 20);
    scene.updateMatrixWorld();
    const solo = new OffscreenObjects({ scene, objects: () => [list[list.length - 1]], hooks: HOOKS });
    void late;
    solo.decide(cam);
    expect(isOffscreenSuppressed(list[list.length - 1].mesh)).toBe(true); // budget free: measured and suppressed at once
  });

  it('the shadow pass corrects a wrong "no pass" expectation before any cascade draws, on every far-cascade schedule', () => {
    const { scene, cam, list, add } = setup();
    const creatureAside = add(-60, 30);
    const creatureInVolume = add(0, 40);
    const item = add(-60, 32, 0x80);
    const itemFar = add(80, 60, 0x80);
    scene.updateMatrixWorld();
    const sun = new THREE.Vector3(0, 0.25, 1);
    const vol = nearVolume(cam, sun);
    for (const farEvery of [1, 2, 4]) {
      for (const openAt of [0, 1, 3, 5]) {
        // The gate opens at frame openAt; decide's expectation is last frame's gate (main.ts).
        let lastGate = false;
        const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS, sunShadows: () => lastGate, casterVolume: () => vol });
        for (let f = 0; f < 12; f++) {
          off.decide(cam);
          const gate = f >= openAt;
          off.draw(cam, false, () => {
            if (!gate) return;
            off.shadowPass(vol, 0.5); // recordNear: before either cascade draws
            const casters = (cascade: 'near' | 'far'): void => {
              for (const r of [item, itemFar]) expect(isOffscreenSuppressed(r) || !r.visible, `${cascade} f${f} farEvery ${farEvery} open ${openAt}`).toBe(false);
              expect(isOffscreenSuppressed(creatureInVolume) || !creatureInVolume.visible).toBe(false);
            };
            casters('near');
            if (f % farEvery === 0) casters('far');
          });
          lastGate = gate;
        }
        // Once the expectation is right, the non-creatures are simply kept, and the far-aside creature is still skipped.
        expect(isOffscreenSuppressed(creatureAside)).toBe(true);
      }
    }
  });

  it('a root despawned while suppressed: the mark is cleared, nothing stays hidden or listed', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 20);
    add(1, 20);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    expect(off.suppressedCount).toBe(2);
    off.beforeDraw(cam, false);
    expect(r.visible).toBe(false);
    off.afterDraw();
    scene.remove(r);
    list.splice(0, 1);
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(false);
    expect(r.visible).toBe(true);
    expect(off.suppressedCount).toBe(1);
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(false);
  });

  it('a draw that throws leaves every root visible (draw), and a draw that never reached afterDraw is undone by the next decide', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 20);
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    off.decide(cam);
    expect(() => off.draw(cam, false, () => { expect(r.visible).toBe(false); throw new Error('render'); })).toThrow('render');
    expect(r.visible).toBe(true);
    off.decide(cam);
    off.beforeDraw(cam, false);
    expect(r.visible).toBe(false);
    off.decide(cam); // no afterDraw came
    expect(r.visible).toBe(true);
  });

  it('a mirrored projection (scene/WorldMirror negates clip x): same draw list as stock under an orbit', () => {
    setOffscreenObjectsOverride(true);
    const mk = (): { scene: THREE.Scene; roots: THREE.Group[] } => {
      const scene = new THREE.Scene();
      installHiddenSubtreeMatrixSkip(scene);
      const roots: THREE.Group[] = [];
      for (let i = 0; i < 24; i++) {
        const a = (i * 2.399963) % (Math.PI * 2), d = 3 + (i % 8) * 4;
        roots.push(standIn(scene, Math.sin(a) * d, Math.cos(a) * d));
      }
      return { scene, roots };
    };
    const A = mk(), B = mk();
    const list = B.roots.map((mesh) => ({ mesh, itemType: 0x10 }));
    const off = new OffscreenObjects({ scene: B.scene, objects: () => list, hooks: HOOKS });
    const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
    const mirror = new THREE.Matrix4().makeScale(-1, 1, 1);
    let skipped = 0;
    for (let f = 0; f < 144; f++) {
      const yaw = f * (2.5 * Math.PI / 180);
      cam.position.set(Math.sin(yaw) * 6, 1.5, Math.cos(yaw) * 6);
      cam.lookAt(Math.sin(yaw + 0.7) * 20, 1, Math.cos(yaw + 0.7) * 20);
      cam.updateProjectionMatrix();
      cam.projectionMatrix.premultiply(mirror);
      cam.updateMatrixWorld();
      for (const r of B.roots) r.children[0].rotation.y = f * 0.05;
      for (const r of A.roots) r.children[0].rotation.y = f * 0.05;
      off.decide(cam);
      skipped += off.lastSkipped;
      off.draw(cam, false, () => {
        A.scene.updateMatrixWorld();
        B.scene.updateMatrixWorld();
        const da = drawList(A.roots, cam), db = drawList(B.roots, cam);
        expect([...db.keys()].sort(), `frame ${f}`).toEqual([...da.keys()].sort());
        for (const [k, m] of da) expect(diff([db.get(k)!], [m])).toBeLessThanOrEqual(1e-9);
      });
    }
    expect(skipped).toBeGreaterThan(144);
  });
});

describe('offscreen objects: review round 2 (plain graphs)', () => {
  afterEach(() => {
    setOffscreenObjectsOverride(null);
    nearCasterHook.fn = null;
    nearCasterRecord.valid = false;
    sunShadowsLive.on = false;
    shadowPassGate.on = false;
  });

  function setup(): { scene: THREE.Scene; cam: THREE.PerspectiveCamera; list: { mesh: THREE.Object3D; itemType: number }[]; add: (x: number, z: number, itemType?: number) => THREE.Group } {
    setOffscreenObjectsOverride(true);
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const cam = frontCamera();
    const list: { mesh: THREE.Object3D; itemType: number }[] = [];
    const add = (x: number, z: number, itemType = 0x10): THREE.Group => { const r = standIn(scene, x, z); list.push({ mesh: r, itemType }); return r; };
    return { scene, cam, list, add };
  }

  it('a suppressed root is measured again without waking it: a reach that grows off screen is drawn once it meets the view', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 6); // behind the camera
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    const step = (): void => { off.decide(cam); off.draw(cam, false, () => { scene.updateMatrixWorld(); }); };
    step();
    expect(isOffscreenSuppressed(r)).toBe(true);
    // A pose that reaches into the view while the object stays off screen: the upper part swings 9 m forward (world z -3).
    const limb = r.children[1];
    limb.position.set(0, 1.5, -9);
    let wokeAt = -1;
    for (let f = 1; f <= 2 * REMEASURE_FRAMES; f++) {
      off.decide(cam);
      if (!isOffscreenSuppressed(r)) { wokeAt = f; break; }
      off.draw(cam, false, () => { scene.updateMatrixWorld(); });
    }
    expect(wokeAt).toBeGreaterThan(0);
    expect(wokeAt).toBeLessThanOrEqual(REMEASURE_FRAMES);
    off.draw(cam, false, () => {
      expect(r.visible).toBe(true);
      scene.updateMatrixWorld();
      const mesh = limb.children[0];
      const want = new THREE.Matrix4().compose(new THREE.Vector3(0, 1.5, -3), new THREE.Quaternion(), new THREE.Vector3(1, 1, 1));
      expect(diff([mesh.matrixWorld], [want])).toBeLessThanOrEqual(1e-9);
    });
  });

  it('suppressed roots are measured from their own small share of the budget, and stay suppressed while measured', () => {
    const { scene, cam, list, add } = setup();
    for (let i = 0; i < 40; i++) add((i % 8) - 4, 8 + Math.floor(i / 8)); // all behind the camera
    scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS });
    for (let f = 0; f < 8; f++) off.decide(cam); // the burst: every root measured and suppressed
    expect(off.suppressedCount).toBe(40);
    let total = 0;
    for (let f = 0; f < 3 * REMEASURE_FRAMES; f++) {
      off.decide(cam);
      off.draw(cam, false, () => { scene.updateMatrixWorld(); });
      expect(off.lastMeasured, `frame ${f}`).toBeLessThanOrEqual(SUPPRESSED_MEASURE_BUDGET);
      expect(off.suppressedCount).toBe(40);
      total += off.lastMeasured;
    }
    // Each root's turn comes every REMEASURE_FRAMES, two at a time: over three periods every one of the 40 is measured at least twice.
    expect(total).toBeGreaterThanOrEqual(2 * 40);
  });

  it('a held torch: its carrier is owned by the held item, so the holder can be suppressed; the carrier stays lit through the off-screen hide', () => {
    const { scene, cam, list, add } = setup();
    const holder = add(0, 6);
    const torch = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.6, 0.1), new THREE.MeshBasicMaterial());
    torch.name = 'wielded_torch';
    torch.userData.wieldedGuid = 0x9999;
    holder.children[0].add(torch);
    const sink = { track: () => {}, untrack: () => {}, lightParent: scene };
    const made = initObjectLights(torch, [lightInfo()], false, sink as never);
    expect(made.length).toBe(1);
    const carrier = objectLightCarrierOf(torch)!;
    expect(carrier.parent).toBe(scene);
    expect(objectLightCarrierOf(holder)).toBeUndefined();
    made[0].visible = true;
    scene.updateMatrixWorld();
    const before = gatheredLights(scene).length;
    expect(before).toBe(1);
    // The production keep does not see it (the carrier is the torch's, not the holder's): the holder is suppressed.
    const off = new OffscreenObjects({ scene, objects: () => list, hooks: HOOKS, holdsLight: offscreenHoldsLight });
    off.decide(cam);
    expect(isOffscreenSuppressed(holder)).toBe(true);
    off.draw(cam, false, () => {
      expect(holder.visible).toBe(false);
      scene.updateMatrixWorld(); // the carrier syncs in the draw's walk
      expect(carrier.visible).toBe(true);
      expect(gatheredLights(scene).length).toBe(before);
    });
    holder.visible = false; // a real hide puts it out
    scene.updateMatrixWorld();
    expect(carrier.visible).toBe(false);
  });

  it('the glow holders are forgotten on reset and when a scan finds none', () => {
    const { scene, add } = setup();
    const holder = add(0, 6);
    const sword = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1, 0.1), new THREE.MeshBasicMaterial());
    sword.name = 'wielded_sword';
    sword.userData.wieldedGuid = 0x7777;
    holder.children[0].add(sword);
    const objects = [{ guid: 0x5000, mesh: holder }, { guid: 0x7777, mesh: sword, uiEffects: UI_EFFECTS_FIRE }];
    const env = { ...NULL_ENV, serverObjects: () => objects, liveProjectiles: () => [] } as unknown as GfxWorldEnv;
    const tracker = new WeaponLightTracker();
    scene.updateMatrixWorld();
    tracker.collect(env, 0, { push: () => 0 });
    expect(isWeaponGlowHolder(holder)).toBe(true);
    tracker.reset();
    expect(isWeaponGlowHolder(holder)).toBe(false);
    tracker.collect(env, 1, { push: () => 0 });
    expect(isWeaponGlowHolder(holder)).toBe(true);
    holder.children[0].remove(sword);
    tracker.collect(env, 1 + 15, { push: () => 0 });
    expect(isWeaponGlowHolder(holder)).toBe(false);
  });

  it('page wiring: the published near cascade reaches shadowPass field for field, with two texels of slack', () => {
    const { scene, list } = setup();
    const off = createOffscreenWiring({ scene, objects: () => list, hooks: HOOKS, sunShadowsLive, shadowPassGate, nearCasterRecord, nearCasterHook });
    const fit = { center: new THREE.Vector3(1.5, 2.5, -3.5), radius: 17.25, texel: 0.0625 };
    const sunZ = new THREE.Vector3(0.36, 0.48, 0.8);
    publishNearCaster(fit, sunZ, 11.5, 42.75);
    expect(nearCasterRecord.valid).toBe(true);
    const seen: { center: number[]; sun: number[]; radius: number; pullback: number; centerDepth: number; slack: number }[] = [];
    const spy = vi.spyOn(off, 'shadowPass').mockImplementation((v, slack) => {
      seen.push({ center: v.center.toArray(), sun: v.sun.toArray(), radius: v.radius, pullback: v.pullback, centerDepth: v.centerDepth, slack });
      return 0;
    });
    callNearCasterHook();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(seen[0]).toEqual({ center: [1.5, 2.5, -3.5], sun: [0.36, 0.48, 0.8], radius: 17.25, pullback: 42.75, centerDepth: 11.5, slack: 0.125 });
    // readNearCasterVolume alone, into a caller's object.
    const out: NearCasterVolume = { center: new THREE.Vector3(), sun: new THREE.Vector3(), radius: 0, pullback: 0, centerDepth: 0 };
    expect(readNearCasterVolume(nearCasterRecord, out)).toBe(out);
    expect([out.center.toArray(), out.sun.toArray(), out.radius, out.pullback, out.centerDepth]).toEqual([[1.5, 2.5, -3.5], [0.36, 0.48, 0.8], 17.25, 42.75, 11.5]);
  });

  it('page wiring: a non-creature is kept for the shadow pass only while the effect is on AND the gate was open', () => {
    const { scene, cam, list, add } = setup();
    const stone = add(0, 6, 0x0); // a non-creature behind the camera
    scene.updateMatrixWorld();
    const off = createOffscreenWiring({ scene, objects: () => list, hooks: HOOKS, sunShadowsLive, shadowPassGate, nearCasterRecord, nearCasterHook });
    const at = (effect: boolean, gate: boolean): boolean => {
      sunShadowsLive.on = effect; shadowPassGate.on = gate;
      off.decide(cam);
      return isOffscreenSuppressed(stone);
    };
    expect(at(true, true)).toBe(false);
    expect(at(true, false)).toBe(true);
    expect(at(false, true)).toBe(true);
    expect(at(true, true)).toBe(false);
  });

  it('page wiring under threeOff: a non-creature is kept while acgl2 drew its casters last frame, whatever three\'s own (stale) gates say; with three drawing, acgl2\'s flag is ignored', () => {
    const { scene, cam, list, add } = setup();
    const stone = add(0, 6, 0x0); // a non-creature behind the camera
    scene.updateMatrixWorld();
    let threeOff = true;
    const acgl2 = { drawn: false };
    const off = createOffscreenWiring({ scene, objects: () => list, hooks: HOOKS, sunShadowsLive, shadowPassGate, threeOff: () => threeOff, acgl2Shadow: acgl2, nearCasterRecord, nearCasterHook });
    const at = (drawn: boolean, effect: boolean, gate: boolean): boolean => {
      acgl2.drawn = drawn; sunShadowsLive.on = effect; shadowPassGate.on = gate;
      off.decide(cam);
      return isOffscreenSuppressed(stone);
    };
    expect(at(true, false, false)).toBe(false); // acgl2 draws casters: kept, three's gates closed
    expect(at(false, true, true)).toBe(true); // acgl2 draws none: suppressed, three's gates open but three's pass does not run
    threeOff = false;
    expect(at(true, false, false)).toBe(true); // three draws: acgl2's flag does not count
    expect(at(false, true, true)).toBe(false);
  });

  it('page wiring: a throwing safety net turns the feature off (everything woken, nothing suppressed again) and the hook stays installed', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 6);
    scene.updateMatrixWorld();
    const off = createOffscreenWiring({ scene, objects: () => list, hooks: HOOKS, sunShadowsLive, shadowPassGate, nearCasterRecord, nearCasterHook });
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
    publishNearCaster({ center: new THREE.Vector3(), radius: 10, texel: 0.05 }, new THREE.Vector3(0, 1, 0), 5, 30);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(off, 'shadowPass').mockImplementation(() => { throw new Error('boom'); });
    const hook = nearCasterHook.fn;
    callNearCasterHook();
    expect(nearCasterHook.fn).toBe(hook); // the wiring caught it: the pass did not drop the hook
    expect(off.hasFailed).toBe(true);
    expect(isOffscreenSuppressed(r)).toBe(false);
    for (let f = 0; f < 5; f++) { off.decide(cam); expect(isOffscreenSuppressed(r)).toBe(false); }
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('page wiring: a safety net removed from the hook turns the feature off at the next decide', () => {
    const { scene, cam, list, add } = setup();
    const r = add(0, 6);
    scene.updateMatrixWorld();
    const off = createOffscreenWiring({ scene, objects: () => list, hooks: HOOKS, sunShadowsLive, shadowPassGate, nearCasterRecord, nearCasterHook });
    off.decide(cam);
    expect(isOffscreenSuppressed(r)).toBe(true);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    nearCasterHook.fn = null; // what pass.ts callNearCasterHook does to a listener that threw
    off.decide(cam);
    expect(off.hasFailed).toBe(true);
    expect(isOffscreenSuppressed(r)).toBe(false);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});
