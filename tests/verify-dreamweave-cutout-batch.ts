/**
 * DreamWeave perf candidate "cut-out batch" (dreamweave/perf/cutoutBatch.ts, `?cutoutbatch=`): server-object parts in retail's clip
 * list, and opaque map-less parts, drawn by one BatchedMesh per SHARED material (ObjectBatchRegistry material-keyed classes).
 *
 * What these pin, each against the real code path:
 *   - admission: each refusal reason of materialClassVerdict / meshReason (clip order) / the gate, on factory-shaped fixtures
 *     (surfaceMaterialState + applySurfaceMaterialState + applyRetailLighting + markSharedMaterial);
 *   - the batch material: a clone holding the SAME map Texture; under the real Material.prototype hook and the real foliage sync
 *     (CUTOUT_A2C_HOOK) a draw gives it the paletted alpha ref 100/255 and alpha-to-coverage with ONE / ZERO, and it follows a2c and
 *     the retail-blend flip back to ONE / INVSRCALPHA;
 *   - the gate: closed suspends the clip classes in the same frame (parts back on the world layer, batch hidden, registrations and
 *     instance ids kept), open resumes them in the same frame; a faded copy (setPartTranslucency) or a Translucent clip-map part
 *     shown in the walk, or a foreign order-dependent clip-band mesh in the frustum (ClipOrderGuard), suspends them for that frame;
 *   - the draw: a real WebGLRenderer on the stub GL draws the clip batch (renderOrder CLIP_BATCH_RENDER_ORDER, unsorted) and not the
 *     proxies, ahead of a clip part drawing itself; an inexact draw latches the clip classes off;
 *   - interactions: picking (pickAtScreenPos), LOD geometry swap, the shadow caster rule, offscreen suppression, the indoor view;
 *   - the switch off at install constructs nothing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { CULL_NONE_DEFINE, SCRIPT_MATERIAL_KEY, applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import {
  CLIP_LIST_RENDER_ORDER, alphaTestRefFor, applySurfaceMaterialState, clipBandMeshHooks, prepareSurfaceMesh, surfaceMaterialHooks, surfaceMaterialState,
} from '../packages/renderer/src/models/MaterialFactory.js';
import { setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { setObjectClipCell } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import {
  CUTOUT_BATCH_DREAMWEAVE_DEFAULT, canvasMultisampled, cutoutBatchExact, cutoutBatchStats, setCutoutBatchOverride, takeCutoutBatchStats,
} from '../packages/renderer/src/dreamweave/perf/cutoutBatch.js';
import { installObjectBatch } from '../packages/renderer/src/dreamweave/perf/objectBatch/index.js';
import {
  CLIP_AFTER_BATCH_RENDER_ORDER, CLIP_BATCH_RENDER_ORDER, CLIP_LATCH_FRAMES, DETACHED_SWEEP_MS, CLIP_LATCH_MAX_DOUBLINGS, ObjectBatchRegistry, cloneLiveCharacter, clipLatchFrames, type CharacterRule, type MaterialBatchGate,
} from '../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.js';
import { OBJECT_BATCH_PROXY_LAYER } from '../packages/renderer/src/dreamweave/perf/objectBatch/proxyLayer.js';
import { cloneForExamine } from '../packages/renderer/src/ui/examineFigureBase.js';
import { clipBandOrderFree, materialClassVerdict, meshReason } from '../packages/renderer/src/dreamweave/perf/objectBatch/eligibility.js';
import { ClipOrderGuard, installClipOrderGuard } from '../packages/renderer/src/dreamweave/perf/objectBatch/clipOrderGuard.js';
import { CUTOUT_A2C_HOOK } from '../packages/renderer/src/dreamweave/gfx/foliage/index.js';
import { cutoutA2cState, resetCutoutA2cState } from '../packages/renderer/src/dreamweave/gfx/foliage/a2c.js';
import { flagScene, resolveCasters } from '../packages/renderer/src/dreamweave/gfx/shadows/casters.js';
import { createStubRenderer } from './_harness/stubGl.js';

const made: ObjectBatchRegistry[] = [];
const savedSync = surfaceMaterialHooks.sync;
afterEach(() => {
  while (made.length) made.pop()!.dispose();
  setCutoutBatchOverride(null);
  resetCutoutA2cState();
  surfaceMaterialHooks.sync = savedSync;
  clipBandMeshHooks.noted = null;
});
const track = (r: ObjectBatchRegistry): ObjectBatchRegistry => { made.push(r); return r; };

// ---- fixtures (factory-shaped) --------------------------------------------------------------------------------------

const PROXY = 1 << OBJECT_BATCH_PROXY_LAYER;
const CLIPMAP = 0x4 | 0x2; // Base1Image | Base1ClipMap
const TRANSLUCENT_CLIPMAP = 0x4 | 0x10; // Base1ClipMap | Translucent: SRCALPHA / INVSRCALPHA, no alpha test, clip list

function paletted(seed = 1): THREE.DataTexture {
  const d = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < d.length; i++) d[i] = (i * 13 + seed * 7) & 0xff;
  const t = new THREE.DataTexture(d, 8, 8, THREE.RGBAFormat);
  t.userData.acPaletted = true;
  t.needsUpdate = true;
  return t;
}

/** A shared clip-list surface material as MaterialFactory builds it (surfaceMaterialState for a clip-map surface, retail lighting). */
function clipMaterial(type = CLIPMAP, map: THREE.Texture | null = paletted()): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial({ map });
  applySurfaceMaterialState(m, surfaceMaterialState(type, type & 0x10 ? 0.5 : 0, map));
  applyRetailLighting(m, 'object');
  return markSharedMaterial(m);
}

function plainMaterial(): THREE.MeshLambertMaterial {
  return markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0x405060 }), 'object'));
}

function box(w = 1): THREE.BufferGeometry { const g = new THREE.BoxGeometry(w, 1, 1); g.clearGroups(); return g; }

/** A part mesh as ModelRenderer makes it (prepareSurfaceMesh puts a clip material in the clip band). */
function part(m: THREE.Material, g: THREE.BufferGeometry = box()): THREE.Mesh {
  const mesh = new THREE.Mesh(g, m);
  prepareSurfaceMesh(mesh, 0);
  return mesh;
}

interface Rig { scene: THREE.Scene; roots: Array<{ mesh: THREE.Object3D }>; registry: ObjectBatchRegistry; gate: { on: boolean; exact: boolean; foreign: boolean } }

function rig(): Rig {
  const scene = new THREE.Scene();
  const roots: Array<{ mesh: THREE.Object3D }> = [];
  const gate = { on: true, exact: true, foreign: false };
  const materialBatch: MaterialBatchGate = { switchOn: () => gate.on, clipExact: () => gate.exact, foreignClipConflict: () => gate.foreign };
  const registry = track(new ObjectBatchRegistry({ scene, roots: () => roots, isActive: () => true, materialBatch }));
  return { scene, roots, registry, gate };
}

function addObject(r: Rig, meshes: THREE.Mesh[], at = new THREE.Vector3()): { root: THREE.Group; part: THREE.Group } {
  const root = new THREE.Group();
  root.position.copy(at);
  const p = new THREE.Group();
  for (const m of meshes) p.add(m);
  root.add(p);
  r.scene.add(root);
  r.roots.push({ mesh: root });
  root.updateMatrixWorld(true);
  return { root, part: p };
}

const batches = (r: Rig): THREE.BatchedMesh[] => r.scene.children.filter((o) => (o as THREE.BatchedMesh).isBatchedMesh) as THREE.BatchedMesh[];

// ---- admission ------------------------------------------------------------------------------------------------------

describe('cut-out batch: admission', () => {
  it('batches clip parts sharing one material into one class, a second material into another, and plain map-less parts too', () => {
    const r = rig();
    const a = clipMaterial(), b = clipMaterial(), p = plainMaterial();
    const parts = [part(a), part(a), part(a), part(b), part(p), part(p)];
    addObject(r, parts);
    r.registry.beginFrame();
    for (const m of parts) { expect(r.registry.isBatched(m), r.registry.reasonOf(m) ?? '').toBe(true); expect(m.layers.mask).toBe(PROXY); }
    const s = r.registry.stats();
    expect(s).toMatchObject({ clipClasses: 2, clipBatched: 4, clipBatchedVisible: 4, plainClasses: 1, plainBatchedVisible: 2, clipDrawing: true, textureArrays: 0 });
    const clip = batches(r).filter((bm) => bm.renderOrder === CLIP_BATCH_RENDER_ORDER);
    expect(clip).toHaveLength(2);
    for (const bm of clip) expect(bm.sortObjects).toBe(false);
    expect(CLIP_BATCH_RENDER_ORDER).toBeLessThan(CLIP_LIST_RENDER_ORDER);
    expect(CLIP_BATCH_RENDER_ORDER).toBeGreaterThan(-0.8); // after every terrain overlay rank (OverlayMergePool overlayRenderOrder < -0.8)
  });

  it('refuses each material the batch cannot draw as the part would, with its reason', () => {
    const v = (m: THREE.Material | THREE.Material[]): string | null => materialClassVerdict(m).reason;
    const owned = new THREE.MeshLambertMaterial({ map: paletted() });
    applySurfaceMaterialState(owned, surfaceMaterialState(CLIPMAP, 0, owned.map));
    applyRetailLighting(owned, 'object');
    expect(v(owned)).toBe('unshared-material'); // a fade / hit flash / selection copy
    const basic = markSharedMaterial(new THREE.MeshBasicMaterial({ map: paletted() }));
    basic.userData.acClipList = true;
    expect(v(basic)).toBe('material-type');
    const landscape = new THREE.MeshLambertMaterial({ map: paletted() });
    applySurfaceMaterialState(landscape, surfaceMaterialState(CLIPMAP, 0, landscape.map));
    expect(v(markSharedMaterial(applyRetailLighting(landscape, 'landscape')))).toBe('lighting-kind');
    const script = clipMaterial(); script.userData[SCRIPT_MATERIAL_KEY] = true;
    expect(v(script)).toBe('script-material');
    const noDepth = clipMaterial(); noDepth.depthWrite = false;
    expect(v(noDepth)).toBe('depth-state');
    const stencil = clipMaterial(); stencil.stencilWrite = true;
    expect(v(stencil)).toBe('stencil');
    const cullNone = clipMaterial(); (cullNone as THREE.Material & { defines?: Record<string, unknown> }).defines = { [CULL_NONE_DEFINE]: '' };
    expect(v(cullNone)).toBe('cull-none');
    // A Translucent clip-map surface: SRCALPHA / INVSRCALPHA, alpha test and depth write off.
    expect(v(clipMaterial(TRANSLUCENT_CLIPMAP))).toBe('depth-state');
    const normal = clipMaterial(); normal.blending = THREE.NormalBlending;
    expect(v(normal)).toBe('clip-blend');
    const sepAlpha = clipMaterial(); sepAlpha.blendDstAlpha = THREE.OneFactor;
    expect(v(sepAlpha)).toBe('clip-blend');
    expect(v(clipMaterial(CLIPMAP, null))).toBe('alpha-test'); // no texture: retail turns the test off (alphaTestRefFor needs one)
    const extra = clipMaterial(); extra.emissiveMap = paletted(2);
    expect(v(extra)).toBe('extra-maps');
    const vc = clipMaterial(); vc.vertexColors = true;
    expect(v(vc)).toBe('vertex-colors');
    expect(v([clipMaterial(), clipMaterial()])).toBe('material-array');
    const glass = plainMaterial(); glass.transparent = true;
    expect(v(glass)).toBe('transparent');
  });

  it('refuses the mesh-level cases: a batch-ordered clip part, a Group with a render order above it, a clipped cell, an own hook, bad geometry, an instanced mesh', () => {
    const r = rig();
    const m = clipMaterial();
    const batchOrdered = part(m); batchOrdered.renderOrder = CLIP_LIST_RENDER_ORDER + 1e-4; // ModelRenderer BATCH_ORDER_STEP, k = 1
    const hooked = part(m); hooked.onBeforeRender = () => {};
    const flat = part(m, box()); flat.geometry = flat.geometry.toNonIndexed();
    const inst = new THREE.InstancedMesh(box(), m, 2); inst.renderOrder = CLIP_LIST_RENDER_ORDER;
    addObject(r, [batchOrdered, hooked, flat, inst]);
    const ordered = part(m);
    const { part: grp } = addObject(r, [ordered]);
    grp.renderOrder = 3;
    const clippedPart = part(m);
    const { root: clippedRoot } = addObject(r, [clippedPart]);
    setObjectClipCell(clippedRoot, new THREE.Object3D());
    r.registry.beginFrame();
    expect(r.registry.reasonOf(batchOrdered)).toBe('clip-render-order');
    expect(r.registry.reasonOf(hooked)).toBe('own-hook');
    expect(r.registry.reasonOf(flat)).toBe('geometry-attributes');
    expect(r.registry.reasonOf(inst)).toBe('instanced');
    expect(r.registry.reasonOf(ordered)).toBe('ancestor-render-order');
    expect(r.registry.reasonOf(clippedPart)).toBe('clip-root');
    for (const x of [batchOrdered, hooked, flat, inst, ordered, clippedPart]) { expect(r.registry.isBatched(x)).toBe(false); expect(x.layers.mask).toBe(1); }
    expect(meshReason(part(m), { clipped: false, groupOrderOk: true }, CLIP_LIST_RENDER_ORDER)).toBeNull();
    setObjectClipCell(clippedRoot, null);
  });

  it('a part met while the gate is closed (Classic) is refused, clip and plain alike, and joins the frame the gate opens', () => {
    const r = rig();
    r.gate.exact = false; // Classic, or the foliage debug switch off
    const c = part(clipMaterial()), p = part(plainMaterial());
    addObject(r, [c, p]);
    r.registry.beginFrame();
    expect(r.registry.reasonOf(c)).toBe('clip-gate');
    expect(r.registry.reasonOf(p)).toBe('plain-gate');
    expect(c.layers.mask).toBe(1);
    expect(p.layers.mask).toBe(1);
    expect(r.registry.stats()).toMatchObject({ clipClasses: 0, plainClasses: 0 }); // nothing built on Classic
    r.gate.exact = true;
    r.registry.beginFrame();
    expect(r.registry.isBatched(c)).toBe(true);
    expect(r.registry.isBatched(p)).toBe(true);
    expect(c.layers.mask).toBe(PROXY);
    r.gate.on = false;
    r.registry.beginFrame();
    expect(r.registry.isBatched(p)).toBe(false);
    expect(p.layers.mask).toBe(1);
  });
});

// ---- the gate and the order guards ----------------------------------------------------------------------------------

describe('cut-out batch: the gate suspends and resumes in the same frame', () => {
  it('closed: parts back on the world layer and batches hidden, registrations and instance ids kept; open: back the same frame', () => {
    const r = rig();
    const c = part(clipMaterial()), p = part(plainMaterial());
    addObject(r, [c, p]);
    r.registry.beginFrame();
    const id = r.registry.instanceOf(c)!.id;
    const clipBatch = r.registry.instanceOf(c)!.batch;
    expect(clipBatch.visible).toBe(true);
    r.gate.exact = false;
    r.registry.beginFrame();
    expect(c.layers.mask).toBe(1);
    expect(clipBatch.visible).toBe(false);
    expect(r.registry.isBatched(c)).toBe(false);
    expect(r.registry.instanceOf(c)!.id).toBe(id);
    expect(r.registry.isBatched(p)).toBe(false); // the plain class takes the same gate: Classic keeps today's draw path
    expect(p.layers.mask).toBe(1);
    expect(r.registry.stats().clipDrawing).toBe(false);
    r.gate.exact = true;
    r.registry.beginFrame();
    expect(c.layers.mask).toBe(PROXY);
    expect(p.layers.mask).toBe(PROXY);
    expect(clipBatch.visible).toBe(true);
    expect(r.registry.instanceOf(c)!.id).toBe(id);
  });

  it('a faded copy (setPartTranslucency) in the clip band suspends the clip classes for exactly the frames it is shown', () => {
    const r = rig();
    const shared = clipMaterial();
    const a = part(shared), b = part(shared);
    addObject(r, [a]);
    const { part: fading } = addObject(r, [b], new THREE.Vector3(3, 0, 0));
    r.registry.beginFrame();
    expect(r.registry.isBatched(a) && r.registry.isBatched(b)).toBe(true);
    setPartTranslucency(fading, 0.5);
    expect(b.material).not.toBe(shared);
    expect(clipBandOrderFree(b.material as THREE.Material)).toBe(false);
    r.registry.beginFrame();
    expect(r.registry.reasonOf(b)).toBe('unshared-material');
    expect(r.registry.isBatched(a)).toBe(false); // a shares the band with an order-dependent draw: it draws itself this frame
    expect(a.layers.mask).toBe(1);
    expect(r.registry.stats().clipConflictFrames).toBe(1);
    fading.visible = false; // the faded object out of the draw: the batch is exact again
    r.registry.beginFrame();
    expect(r.registry.isBatched(a)).toBe(true);
    fading.visible = true;
    setPartTranslucency(fading, 0); // restored: the shared material again, b rejoins
    r.registry.beginFrame();
    expect(b.material).toBe(shared);
    expect(r.registry.isBatched(a) && r.registry.isBatched(b)).toBe(true);
  });

  it('a Translucent clip-map server-object part shown in the walk suspends the clip classes; a foreign conflict does too', () => {
    const r = rig();
    const a = part(clipMaterial());
    const t = part(clipMaterial(TRANSLUCENT_CLIPMAP));
    expect(t.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    addObject(r, [a]);
    const { root: tRoot } = addObject(r, [t]);
    r.registry.beginFrame();
    expect(r.registry.isBatched(a)).toBe(false);
    tRoot.visible = false;
    r.registry.beginFrame();
    expect(r.registry.isBatched(a)).toBe(true);
    r.gate.foreign = true;
    r.registry.beginFrame();
    expect(r.registry.isBatched(a)).toBe(false);
    expect(r.registry.stats().clipForeignConflictFrames).toBe(1);
  });

  it('Guard B backfill: a Translucent clip-map static prepared BEFORE the install, in the frustum, still suspends the clip classes', () => {
    setCutoutBatchOverride(true);
    foliageOn();
    const w = worldRig();
    expect(clipBandMeshHooks.noted).toBeNull();
    const early = part(clipMaterial(TRANSLUCENT_CLIPMAP)); // a pool / landblock built before installObjectBatch: the hook was not there
    w.sm.scene.add(early);
    const c = part(clipMaterial());
    const root = new THREE.Group(); root.add(c); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    expect(registry.stats().clipForeignTracked).toBe(1);
    w.sm.render();
    expect(registry.isBatched(c)).toBe(false);
    expect(registry.stats().clipForeignConflictFrames).toBeGreaterThan(0);
    early.visible = false;
    w.sm.render();
    expect(registry.isBatched(c)).toBe(true);
  });

  it('ClipOrderGuard: notes order-dependent clip-band meshes from prepareSurfaceMesh and reports one only when three would draw it', () => {
    const guard = new ClipOrderGuard();
    const uninstall = installClipOrderGuard(guard);
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    cam.position.set(0, 0, 10); cam.lookAt(0, 0, 0); scene.add(cam);
    part(clipMaterial()); // order-free: not kept
    expect(guard.tracked).toBe(0);
    const t = part(clipMaterial(TRANSLUCENT_CLIPMAP));
    expect(guard.tracked).toBe(1);
    expect(guard.conflict(scene, cam)).toBe(false); // not in the scene
    scene.add(t);
    t.updateMatrixWorld(true);
    expect(guard.conflict(scene, cam)).toBe(true);
    t.position.set(0, 0, 50); t.updateMatrixWorld(true); // behind the camera
    expect(guard.conflict(scene, cam)).toBe(false);
    t.position.set(0, 0, 0); t.updateMatrixWorld(true);
    t.visible = false;
    expect(guard.conflict(scene, cam)).toBe(false);
    t.visible = true;
    t.layers.set(OBJECT_BATCH_PROXY_LAYER);
    expect(guard.conflict(scene, cam)).toBe(false);
    t.layers.set(0);
    expect(guard.conflict(scene, cam)).toBe(true);
    const t2 = part(clipMaterial(TRANSLUCENT_CLIPMAP)); scene.add(t2); t2.updateMatrixWorld(true);
    const out: THREE.Mesh[] = [];
    expect(guard.conflicting(scene, cam, out)).toBe(2); // the diagnostic form counts and collects every one (tools/cutout-census.ts)
    expect(out).toEqual([t, t2]);
    expect(guard.conflicting(scene, cam, null)).toBe(1); // the per-frame form stops at the first
    uninstall();
    expect(clipBandMeshHooks.noted).toBeNull();
  });
});

// ---- the batch material and the draw --------------------------------------------------------------------------------

function worldRig() {
  const { renderer, stub } = createStubRenderer(64, 64);
  // A multisampled canvas (drawTargetMultisampled reads the context's antialias attribute once per renderer).
  const attrs = stub.gl.getContextAttributes();
  (stub.gl as unknown as { getContextAttributes: () => unknown }).getContextAttributes = () => ({ ...attrs, antialias: true });
  const sm = new SceneManager({ clearColor: 0x87ceeb, fogColor: 0x87ceeb, fogNear: 300, fogFar: 1800 });
  sm.renderer = renderer;
  sm.resize(64, 64);
  sm.scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
  sm.camera.position.set(0, 2, 10);
  sm.camera.lookAt(0, 0, 0);
  sm.camera.updateMatrixWorld(true);
  const drawn: Array<{ obj: THREE.Object3D; mat: THREE.Material; a2c: boolean; dst: number; ref: number }> = [];
  const orig = renderer.renderBufferDirect.bind(renderer);
  renderer.renderBufferDirect = ((...a: Parameters<typeof orig>) => {
    const mat = a[3] as THREE.Material;
    drawn.push({ obj: a[4], mat, a2c: mat.alphaToCoverage, dst: mat.blendDst, ref: mat.alphaTest });
    return orig(...a);
  }) as typeof orig;
  return { renderer, stub, sm, drawn };
}

/** The Enhanced cut-out edges in force: the foliage sync installed and its effect on. */
function foliageOn(): void {
  surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
  cutoutA2cState.effect = true;
}

describe('cut-out batch: the batch material and the draw', () => {
  it('the clone holds the same map; a draw syncs it to the paletted ref 100/255 with alpha-to-coverage and ONE / ZERO, and it follows the flips', () => {
    setCutoutBatchOverride(true);
    foliageOn();
    const w = worldRig();
    const shared = clipMaterial();
    const c1 = part(shared), c2 = part(shared);
    c2.position.x = 2;
    const root = new THREE.Group(); root.add(c1, c2); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    expect(registry.materialBatchWired).toBe(true);
    w.sm.render();
    expect(registry.isBatched(c1) && registry.isBatched(c2)).toBe(true);
    const batch = registry.instanceOf(c1)!.batch;
    const clone = batch.material as THREE.MeshLambertMaterial;
    expect(clone).not.toBe(shared);
    expect(clone.map).toBe(shared.map);
    const d = w.drawn.find((x) => x.obj === batch)!;
    expect(d).toBeTruthy();
    expect(d.ref).toBeCloseTo(100 / 255, 9);
    expect(d.a2c).toBe(true);
    expect(d.dst).toBe(THREE.ZeroFactor);
    expect(w.drawn.some((x) => x.obj === c1 || x.obj === c2)).toBe(false);
    expect(registry.stats().clipInexactDraws).toBe(0);
    // The retail-blend debug switch: the gate closes, the parts draw themselves with ONE / INVSRCALPHA, the batch does not draw.
    cutoutA2cState.keepRetailBlend = true;
    expect(cutoutBatchExact()).toBe(false);
    w.drawn.length = 0;
    w.sm.render();
    expect(w.drawn.some((x) => x.obj === batch)).toBe(false);
    const own = w.drawn.filter((x) => x.obj === c1 || x.obj === c2);
    expect(own).toHaveLength(2);
    for (const x of own) { expect(x.a2c).toBe(true); expect(x.dst).toBe(THREE.OneMinusSrcAlphaFactor); }
    // Back on, then the effect off (Classic): the clone was last synced with a2c; the gate keeps it from drawing at all.
    cutoutA2cState.keepRetailBlend = false;
    w.drawn.length = 0;
    w.sm.render();
    expect(w.drawn.find((x) => x.obj === batch)).toMatchObject({ a2c: true, dst: THREE.ZeroFactor });
    cutoutA2cState.effect = false;
    w.drawn.length = 0;
    w.sm.render();
    expect(w.drawn.some((x) => x.obj === batch)).toBe(false);
    for (const x of w.drawn.filter((y) => y.obj === c1 || y.obj === c2)) { expect(x.a2c).toBe(false); expect(x.dst).toBe(THREE.OneMinusSrcAlphaFactor); }
  });

  it('the clip batch draws at the head of the clip band, before a clip part that draws itself', () => {
    setCutoutBatchOverride(true);
    foliageOn();
    const w = worldRig();
    const shared = clipMaterial();
    const near = part(shared);
    near.position.z = 4; // nearer than the refused part: today's back-to-front sort would draw it later
    const refused = part(clipMaterial());
    refused.onBeforeRender = () => {}; // own-hook: draws itself
    const root = new THREE.Group(); root.add(near, refused); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    w.sm.render();
    const batch = registry.instanceOf(near)!.batch;
    const iBatch = w.drawn.findIndex((x) => x.obj === batch), iRefused = w.drawn.findIndex((x) => x.obj === refused);
    expect(iBatch).toBeGreaterThanOrEqual(0);
    expect(iRefused).toBeGreaterThan(iBatch);
  });

  it('a single-sampled canvas closes the gate before any batch draws: the parts draw themselves from the first frame', () => {
    setCutoutBatchOverride(true);
    foliageOn();
    const { renderer } = createStubRenderer(64, 64); // antialias false
    const sm = new SceneManager({ clearColor: 0, fogColor: 0, fogNear: 300, fogFar: 1800 });
    sm.renderer = renderer; sm.resize(64, 64);
    sm.camera.position.set(0, 2, 10); sm.camera.lookAt(0, 0, 0);
    const c = part(clipMaterial());
    const root = new THREE.Group(); root.add(c); sm.scene.add(root);
    const registry = track(installObjectBatch(sm, () => [{ mesh: root as THREE.Object3D }]));
    expect(cutoutA2cState.canvasMultisampled).toBe(true); // what the foliage state assumes before its first canvas draw
    expect(cutoutBatchExact(cutoutA2cState, renderer)).toBe(false);
    sm.render();
    expect(registry.isBatched(c)).toBe(false);
    expect(registry.reasonOf(c)).toBe('clip-gate');
    expect(registry.stats()).toMatchObject({ clipClasses: 0, clipInexactDraws: 0 });
  });

  it('a clip batch draw that goes out without alpha-to-coverage (the foliage sync missing) latches the clip classes off until the gate re-arms', () => {
    setCutoutBatchOverride(true);
    surfaceMaterialHooks.sync = null; // nothing gives the material alpha-to-coverage
    cutoutA2cState.effect = true; // while the gate state claims it is in force
    const w = worldRig();
    const c = part(clipMaterial());
    const root = new THREE.Group(); root.add(c); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    const warn = console.warn; let warned = 0; console.warn = () => { warned++; };
    try {
      w.sm.render();
      expect(registry.stats()).toMatchObject({ clipInexactDraws: 1, clipLatched: true });
      expect(warned).toBe(1);
      w.drawn.length = 0;
      w.sm.render();
      expect(registry.isBatched(c)).toBe(false);
      expect(w.drawn.some((x) => x.obj === c)).toBe(true);
      expect(registry.stats().clipInexactDraws).toBe(1);
      // The gate closes (Classic) and opens again: re-armed, the batch tries again (and latches again here, the sync still missing).
      cutoutA2cState.effect = false; w.sm.render();
      cutoutA2cState.effect = true; w.sm.render();
      expect(registry.stats().clipInexactDraws).toBe(2);
      expect(warned).toBe(1); // logged once per registry
    } finally { console.warn = warn; }
  });

  it('the latch re-arms by itself after CLIP_LATCH_FRAMES, and judges the material the draw actually used', () => {
    const r = rig();
    const c = part(clipMaterial());
    addObject(r, [c]);
    r.registry.beginFrame();
    const batch = r.registry.instanceOf(c)!.batch;
    const exactMat = new THREE.MeshLambertMaterial(); exactMat.alphaToCoverage = true; exactMat.blendDst = THREE.ZeroFactor;
    const inexactMat = new THREE.MeshLambertMaterial(); inexactMat.alphaToCoverage = false;
    const drew = (m: THREE.Material) => batch.onAfterRender({} as THREE.WebGLRenderer, r.scene, new THREE.Camera(), batch.geometry, m, null as never);
    // The class's own clone has no a2c here (no foliage sync ran): judged by the draw's material, an exact draw passes.
    drew(exactMat);
    expect(r.registry.stats()).toMatchObject({ clipInexactDraws: 0, clipLatched: false });
    // A shadow-style call (no scene) is never judged.
    batch.onAfterRender({} as THREE.WebGLRenderer, null as never, new THREE.Camera(), batch.geometry, inexactMat, null as never);
    expect(r.registry.stats().clipInexactDraws).toBe(0);
    const warn = console.warn; console.warn = () => {};
    try {
      drew(inexactMat);
      expect(r.registry.stats()).toMatchObject({ clipInexactDraws: 1, clipLatched: true });
      for (let i = 0; i < CLIP_LATCH_FRAMES - 1; i++) r.registry.beginFrame();
      expect(r.registry.isBatched(c)).toBe(false);
      r.registry.beginFrame();
      expect(r.registry.isBatched(c)).toBe(true);
      expect(r.registry.stats().clipLatched).toBe(false);
    } finally { console.warn = warn; }
  });

  it('a repeated latch backs off (120, 240, ... frames) while the gate stays open; the gate closing resets the back-off', () => {
    expect([1, 2, 3, 7, 8, 50].map(clipLatchFrames)).toEqual([120, 240, 480, 7680, 7680, 7680]);
    expect(clipLatchFrames(1 + CLIP_LATCH_MAX_DOUBLINGS)).toBe(CLIP_LATCH_FRAMES * 2 ** CLIP_LATCH_MAX_DOUBLINGS);
    const r = rig();
    const c = part(clipMaterial());
    addObject(r, [c]);
    r.registry.beginFrame();
    const batch = r.registry.instanceOf(c)!.batch;
    const inexactMat = new THREE.MeshLambertMaterial(); inexactMat.alphaToCoverage = false;
    const drew = () => batch.onAfterRender({} as THREE.WebGLRenderer, r.scene, new THREE.Camera(), batch.geometry, inexactMat, null as never);
    /** Frames until the clip classes are batched again after a latch. */
    const heldFor = (): number => { let n = 0; do { r.registry.beginFrame(); n++; } while (!r.registry.isBatched(c) && n < 100_000); return n; };
    const warn = console.warn; console.warn = () => {};
    try {
      drew(); expect(heldFor()).toBe(CLIP_LATCH_FRAMES);
      drew(); expect(heldFor()).toBe(2 * CLIP_LATCH_FRAMES); // the cause persists: twice as long
      drew(); expect(heldFor()).toBe(4 * CLIP_LATCH_FRAMES);
      // A 10k-frame persistent cause, one inexact draw each time the classes come back: a handful, not one per 120 frames.
      let frames = 0, draws = 0;
      while (frames < 10_000) { drew(); draws++; frames += heldFor(); }
      expect(draws).toBeLessThanOrEqual(6);
      // The gate closes and opens: the back-off starts over.
      r.gate.exact = false; r.registry.beginFrame();
      r.gate.exact = true; r.registry.beginFrame();
      expect(r.registry.isBatched(c)).toBe(true);
      drew(); expect(heldFor()).toBe(CLIP_LATCH_FRAMES);
    } finally { console.warn = warn; }
  });

  it('a lost context (null attributes) closes the gate for now and is asked again, never cached', () => {
    let attrs: { antialias: boolean } | null = null;
    const renderer = { getContext: () => ({ getContextAttributes: () => attrs }) };
    expect(canvasMultisampled(renderer)).toBe(false);
    attrs = { antialias: true };
    expect(canvasMultisampled(renderer)).toBe(true);
    attrs = { antialias: false };
    expect(canvasMultisampled(renderer)).toBe(true); // cached once read
  });

  it('the batched shared original keeps its alpha ref current (the shadow caster copies it), across a paletted -> DXT swap', () => {
    const r = rig();
    const shared = clipMaterial();
    addObject(r, [part(shared), part(shared)]);
    r.registry.beginFrame();
    shared.alphaTest = 0.123; // stale
    r.registry.beginFrame();
    expect(shared.alphaTest).toBeCloseTo(100 / 255, 9);
    shared.map!.userData.acPaletted = false; // the same Texture now a DXT image
    r.registry.beginFrame();
    expect(shared.alphaTest).toBe(alphaTestRefFor(shared.map));
    expect(shared.alphaTest).not.toBeCloseTo(100 / 255, 9);
  });

  it('the cut-out batch counters: clip and plain parts shown per frame while drawing, the clip-drawing frames, nothing while suspended', () => {
    const r = rig();
    addObject(r, [part(clipMaterial()), part(clipMaterial()), part(plainMaterial())]);
    takeCutoutBatchStats();
    r.registry.beginFrame(); r.registry.beginFrame();
    expect(cutoutBatchStats).toEqual({ clipInstances: 4, plainInstances: 2, clipDrawingFrames: 2, frames: 2 });
    r.gate.foreign = true; // clip suspended, plain draws
    r.registry.beginFrame();
    expect(cutoutBatchStats).toEqual({ clipInstances: 4, plainInstances: 3, clipDrawingFrames: 2, frames: 3 });
    r.gate.foreign = false;
    r.gate.exact = false; // Classic: neither
    r.registry.beginFrame();
    expect(takeCutoutBatchStats()).toEqual({ clipInstances: 4, plainInstances: 3, clipDrawingFrames: 2, frames: 4 });
    expect(cutoutBatchStats).toEqual({ clipInstances: 0, plainInstances: 0, clipDrawingFrames: 0, frames: 0 });
  });
});

// ---- interactions ---------------------------------------------------------------------------------------------------

function createData(guid: number): CreateObjectData {
  return {
    guid, name: `obj${guid.toString(16)}`, weenieClassId: 1, itemType: 0x10,
    position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 }, setupId: 0x02000001, motionTableId: 0, iconId: 0,
    physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1.0, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 1.0, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
  } as unknown as CreateObjectData;
}

describe('cut-out batch: interactions', () => {
  it('picking: pickAtScreenPos hits a clip part a batch draws', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
    const mesh = part(clipMaterial());
    const root = new THREE.Group(); root.add(mesh);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (som as any).buildMesh = () => root;
    som.createObject(createData(0x50000011));
    const scene = new THREE.Scene(); scene.add(root); root.updateMatrixWorld(true);
    const registry = track(new ObjectBatchRegistry({ scene, roots: () => som.getAllObjects().values(), isActive: () => true,
      materialBatch: { switchOn: () => true, clipExact: () => true } }));
    registry.beginFrame();
    expect(registry.isBatched(mesh)).toBe(true);
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
    expect(ray.intersectObject(root, true)).toHaveLength(0);
    const pick = som.pickAtScreenPos(ray);
    expect(pick?.obj.guid).toBe(0x50000011);
  });

  it('a degrade-level geometry swap re-points the instance; a level holder hidden is not drawn; a fresh unshared LOD material is refused', () => {
    const r = rig();
    const shared = clipMaterial();
    const c = part(shared, box(1));
    const { part: holder } = addObject(r, [c]);
    r.registry.beginFrame();
    const before = r.registry.instanceOf(c)!;
    const g0 = before.batch.getGeometryIdAt(before.id);
    c.geometry = box(0.5);
    r.registry.beginFrame();
    const after = r.registry.instanceOf(c)!;
    expect(after.id).toBe(before.id);
    expect(after.batch.getGeometryIdAt(after.id)).not.toBe(g0);
    holder.visible = false;
    r.registry.beginFrame();
    expect(r.registry.stats().clipBatchedVisible).toBe(0);
    holder.visible = true;
    const fresh = new THREE.MeshLambertMaterial({ map: shared.map });
    applySurfaceMaterialState(fresh, surfaceMaterialState(CLIPMAP, 0, shared.map));
    applyRetailLighting(fresh, 'object');
    c.material = fresh; // not markSharedMaterial: a level built later with its own material
    r.registry.beginFrame();
    expect(r.registry.reasonOf(c)).toBe('unshared-material');
    expect(c.layers.mask).toBe(1);
  });

  it('shadows: the clip proxy is the caster, the clip BatchedMesh never casts', () => {
    const r = rig();
    const c = part(clipMaterial());
    addObject(r, [c]);
    r.registry.beginFrame();
    const batch = r.registry.instanceOf(c)!.batch;
    expect(flagScene(r.scene)).toBe(1); // the BatchedMesh is skipped by flagCaster
    resolveCasters(r.scene, { playerRoot: () => null, serverObjects: () => [] });
    expect(c.castShadow).toBe(true);
    expect(batch.castShadow).toBe(false);
    batch.castShadow = true;
    expect(batch.castShadow).toBe(false);
    // The caster hook (onBeforeShadow) is not a draw hook: the part stays batched, on the proxy layer the caster pass enables (shadows/pass.ts).
    r.registry.beginFrame();
    expect(r.registry.isBatched(c)).toBe(true);
    expect(c.layers.mask).toBe(PROXY);
  });

  it('the indoor view (registry inactive) suspends the clip classes like the rest and resumes them with the same instances', () => {
    const scene = new THREE.Scene();
    const roots: Array<{ mesh: THREE.Object3D }> = [];
    const active = { on: true };
    const registry = track(new ObjectBatchRegistry({ scene, roots: () => roots, isActive: () => active.on,
      materialBatch: { switchOn: () => true, clipExact: () => true } }));
    const c = part(clipMaterial());
    const root = new THREE.Group(); root.add(c); scene.add(root); roots.push({ mesh: root });
    registry.beginFrame();
    const id = registry.instanceOf(c)!.id;
    active.on = false;
    registry.beginFrame();
    expect(c.layers.mask).toBe(1);
    expect(registry.instanceOf(c)!.batch.visible).toBe(false);
    active.on = true;
    registry.beginFrame();
    expect(c.layers.mask).toBe(PROXY);
    expect(registry.instanceOf(c)!.id).toBe(id);
  });
});

// ---- the switch -----------------------------------------------------------------------------------------------------

describe('cut-out batch: the switch', () => {
  const base = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: CUTOUT_BATCH_DREAMWEAVE_DEFAULT };
  it('is on by default in the DreamWeave edition and ?cutoutbatch=0 turns it off', () => {
    expect(perfSwitchOn('cutoutbatch', base)).toBe(true);
    expect(perfSwitchOn('cutoutbatch', { ...base, search: '?cutoutbatch=0' })).toBe(false);
    expect(perfSwitchOn('cutoutbatch', { ...base, dreamWeave: false })).toBe(false);
  });

  it('off at install constructs nothing: no gate, no guard hook, no clip class, the part draws itself', () => {
    setCutoutBatchOverride(false);
    const w = worldRig();
    foliageOn();
    const c = part(clipMaterial());
    const root = new THREE.Group(); root.add(c); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    expect(registry.materialBatchWired).toBe(false);
    expect(clipBandMeshHooks.noted).toBeNull();
    setCutoutBatchOverride(true); // the live override cannot wire it afterwards
    w.sm.render();
    expect(registry.isBatched(c)).toBe(false);
    expect(registry.stats().clipClasses).toBe(0);
    expect(w.sm.scene.children.some((o) => (o as THREE.BatchedMesh).isBatchedMesh)).toBe(false);
    expect(w.drawn.some((x) => x.obj === c)).toBe(true);
  });

  it('the live override flips a wired registry on the next frame, and dispose unhooks the guard', () => {
    setCutoutBatchOverride(true);
    const w = worldRig();
    foliageOn();
    const c = part(clipMaterial());
    const root = new THREE.Group(); root.add(c); w.sm.scene.add(root);
    const registry = installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]);
    expect(clipBandMeshHooks.noted).not.toBeNull();
    w.sm.render();
    expect(registry.isBatched(c)).toBe(true);
    setCutoutBatchOverride(false);
    w.drawn.length = 0;
    w.sm.render();
    expect(registry.isBatched(c)).toBe(false);
    expect(w.drawn.some((x) => x.obj === c)).toBe(true);
    setCutoutBatchOverride(true);
    w.sm.render();
    expect(registry.isBatched(c)).toBe(true);
    registry.dispose();
    expect(clipBandMeshHooks.noted).toBeNull();
    expect(c.layers.mask).toBe(1);
  });
});

// ---- the local foreign guard (clipOrderGuard.ts: an order-dependent static conflicts only where it could share a pixel) ----------

describe('cut-out batch: the foreign guard is local', () => {
  /** A world with a perspective camera at (0, 0, 10) looking down -z, a real guard wired as installObjectBatch wires it, and one clip batch member at `memberAt`. */
  function localRig(memberAt: THREE.Vector3 | null = new THREE.Vector3(-4, 0, 0), characters?: CharacterRule, isActive: () => boolean = () => true) {
    const r = rig();
    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    cam.position.set(0, 0, 10);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    const guard = new ClipOrderGuard();
    const uninstall = installClipOrderGuard(guard);
    afterGuard.push(uninstall);
    const gate = r.gate;
    const materialBatch: MaterialBatchGate = {
      switchOn: () => gate.on, clipExact: () => gate.exact,
      foreignClipConflict: (members, exclude) => guard.conflict(r.scene, cam, members, exclude), foreignDiagnostics: () => guard.diagnostics(),
      foreignTracked: () => guard.tracked,
    };
    const registry = track(new ObjectBatchRegistry({ scene: r.scene, roots: () => r.roots, isActive, materialBatch, characters }));
    const member = part(clipMaterial());
    if (memberAt) addObject({ ...r, registry }, [member], memberAt);
    /** A Translucent clip-map static (order-dependent), added to the scene at `at`. */
    const foreign = (at: THREE.Vector3, g: THREE.BufferGeometry = box()): THREE.Mesh => {
      const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), g);
      f.position.copy(at);
      r.scene.add(f);
      f.updateMatrixWorld(true);
      return f;
    };
    return { r, cam, guard, registry, member, foreign };
  }
  const afterGuard: Array<() => void> = [];
  afterEach(() => { while (afterGuard.length) afterGuard.pop()!(); });

  it('a far order-dependent static in the frustum, clear of every shown member on screen, no longer suspends the clip kind', () => {
    const L = localRig();
    const f = L.foreign(new THREE.Vector3(4, 0, -20));
    expect(L.guard.conflicting(L.r.scene, L.cam, null)).toBe(1); // in the frustum: the old frame-wide test suspended every clip class for it
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member), L.registry.reasonOf(L.member) ?? '').toBe(true);
    expect(L.registry.stats()).toMatchObject({ clipDrawing: true, clipForeignConflictFrames: 0 });
    expect(L.registry.stats().clipForeign).toMatchObject({ mode: 'local', inFrustum: 1, overlapping: 0, members: 1, suspends: 0, clears: 1 });
    expect(f.visible).toBe(true);
  });

  it('a static whose bounds can share a pixel with a shown member still suspends, and the report names it', () => {
    const L = localRig();
    const f = L.foreign(new THREE.Vector3(-4, 0, 3)); // between the camera and the member, overlapping it on screen
    f.name = 'near-statue';
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeignConflictFrames).toBe(1);
    const d = L.registry.stats().clipForeign!;
    expect(d).toMatchObject({ mode: 'local', inFrustum: 1, overlapping: 1, suspends: 1 });
    expect(d.culprit).toContain('near-statue');
    expect(d.culprit).toContain('[overlap]');
    // The static leaves the frustum: the batch draws again the next frame.
    f.position.set(4, 0, 3); f.updateMatrixWorld(true);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
  });

  it('a static BEHIND every member on its pixels is cleared only while it depth-tests LESS / LEQUAL; in front, or without a depth test, it conflicts', () => {
    const L = localRig();
    const back = L.foreign(new THREE.Vector3(-20, 0, -40)); // on the member's view ray (x / depth = -0.4), 40 units farther than the member
    expect(depthOk(back)).toBe(true);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
    expect(L.registry.stats().clipForeign).toMatchObject({ inFrustum: 1, overlapping: 0 });
    (back.material as THREE.Material).depthTest = false;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.overlapping).toBe(1);
    (back.material as THREE.Material).depthTest = true;
    const func = (back.material as THREE.Material).depthFunc; // what the factory gave it
    (back.material as THREE.Material).depthFunc = THREE.AlwaysDepth;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    (back.material as THREE.Material).depthFunc = func;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
    function depthOk(m: THREE.Mesh): boolean { const x = m.material as THREE.Material; return x.depthTest && (x.depthFunc === THREE.LessEqualDepth || x.depthFunc === THREE.LessDepth); }
  });

  it('an InstancedMesh pool: no instance on a member suspends nothing; moving one onto it suspends; a pool past the instance budget over a member suspends', () => {
    const L = localRig();
    const pool = new THREE.InstancedMesh(box(), clipMaterial(TRANSLUCENT_CLIPMAP), 5000);
    prepareSurfaceMesh(pool, 0);
    expect(pool.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    pool.frustumCulled = false;
    const m4 = new THREE.Matrix4();
    // 200 instances at x 1.5 .. 5, all clear of the member at x = -4 (their pool-level bounding sphere never touches its rectangle either).
    pool.count = 200;
    for (let i = 0; i < 200; i++) pool.setMatrixAt(i, m4.makeTranslation(1.5 + (i % 20) * 0.18, 0, -(i % 7) * 2));
    pool.instanceMatrix.needsUpdate = true;
    L.r.scene.add(pool); pool.updateMatrixWorld(true);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member), L.registry.reasonOf(L.member) ?? '').toBe(true);
    expect(L.registry.stats().clipForeign).toMatchObject({ inFrustum: 1, overlapping: 0 });
    // One instance onto the member's view ray, nearer the camera: the pool's version moves, its bounds are rebuilt, and it suspends.
    pool.setMatrixAt(137, m4.makeTranslation(-4, 0, 4));
    pool.instanceMatrix.needsUpdate = true;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.culprit).toContain('overlap instance 137/200');
    expect(L.registry.stats().clipForeign!.instanceTestsTotal).toBeGreaterThan(0);
    // Back out of the way: it clears again.
    pool.setMatrixAt(137, m4.makeTranslation(3, 0, 0));
    pool.instanceMatrix.needsUpdate = true;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
    // A pool bigger than the per-frame instance budget whose aggregate bounds cover the member cannot be cleared per instance: it conflicts.
    pool.count = 5000;
    for (let i = 200; i < 5000; i++) pool.setMatrixAt(i, m4.makeTranslation(8 + (i % 50) * 0.1, 0, -30));
    pool.setMatrixAt(4999, m4.makeTranslation(-9, 0, -60));
    pool.instanceMatrix.needsUpdate = true;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.culprit).toContain('instance-budget 5000');
  });

  it('with no shown members to test against, or no perspective camera, the old frame-wide rule holds', () => {
    const L = localRig();
    L.foreign(new THREE.Vector3(4, 0, -20));
    expect(L.guard.conflict(L.r.scene, L.cam)).toBe(true); // no members given: any one in the frustum
    const ortho = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
    ortho.position.set(0, 0, 10); ortho.updateMatrixWorld(true);
    expect(L.guard.conflict(L.r.scene, ortho, { forEachShown: (fn) => fn(L.member) })).toBe(true);
    expect(L.guard.diagnostics()).toMatchObject({ mode: 'fallback', inFrustum: 1, overlapping: 1 });
    expect(L.guard.diagnostics().culprit).toContain('fallback');
  });

  it('Classic is unchanged: with the gate closed no clip class is made whatever the guard says, and the guard still answers frame-wide without members', () => {
    const L = localRig();
    L.r.gate.exact = false;
    L.foreign(new THREE.Vector3(4, 0, -20));
    L.registry.beginFrame();
    expect(L.registry.reasonOf(L.member)).toBe('clip-gate');
    expect(L.registry.stats()).toMatchObject({ clipClasses: 0, clipDrawing: false, clipForeignConflictFrames: 0 });
    expect(L.guard.diagnostics().calls).toBe(0); // the local test is not even reached
  });

  it('the cost is reported: calls, wall time and instance projections accumulate, and a frame with nothing in the frustum costs no test', () => {
    const L = localRig();
    L.registry.beginFrame();
    expect(L.registry.stats().clipForeign).toMatchObject({ calls: 1, inFrustum: 0, workMs: 0, mode: 'none' });
    L.foreign(new THREE.Vector3(4, 0, -20));
    L.registry.beginFrame();
    const d = L.registry.stats().clipForeign!;
    expect(d.calls).toBe(2);
    expect(d.workMsTotal).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(d.workMsMax)).toBe(true);
  });

  // ---- characters: an order-dependent part of a player draws AFTER the clip batch instead of suspending it ----------------

  const PLAYER_BIT = 0x8; // ObjectDescriptionFlag.Player
  const isPlayerRoot = (r: { mesh: THREE.Object3D | null }): boolean => (((r as { objectDescFlags?: number }).objectDescFlags ?? 0) & PLAYER_BIT) !== 0;

  /** The local player's model as the world has it: a Group named player_* under the scene, NOT a server object, with one translucent clip-map part over `at`. */
  function localPlayer(L: ReturnType<typeof localRig>, at: THREE.Vector3): { model: THREE.Group; part: THREE.Mesh } {
    const model = new THREE.Group();
    model.name = 'player_Tester';
    const t = part(clipMaterial(TRANSLUCENT_CLIPMAP), box());
    t.name = 'part_17';
    model.add(t);
    model.position.copy(at);
    L.r.scene.add(model);
    model.updateMatrixWorld(true);
    return { model, part: t };
  }

  it('the local player\'s translucent part overlapping a member no longer suspends the clip batch, and draws after it while the batch is active', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3)); // between the camera and the member, overlapping it on screen
    model = P.model;
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member), L.registry.reasonOf(L.member) ?? '').toBe(true);
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    expect(CLIP_AFTER_BATCH_RENDER_ORDER).toBeGreaterThan(CLIP_LIST_RENDER_ORDER);
    expect(CLIP_AFTER_BATCH_RENDER_ORDER).toBeLessThan(0); // still ahead of the order-0 transparent draws
    expect(L.registry.stats()).toMatchObject({ clipDrawing: true, clipForeignConflictFrames: 0, clipCharacterParts: 1, clipCharacterAfter: true });
    expect(L.registry.stats().clipForeign).toMatchObject({ inFrustum: 0, overlapping: 0 }); // not a candidate
    // Control: the same scene without the rule suspends (the part overlaps the member).
    const C = localRig(new THREE.Vector3(-4, 0, 0));
    const P2 = localPlayer(C, new THREE.Vector3(-4, 0, 3));
    C.registry.beginFrame();
    expect(C.registry.isBatched(C.member)).toBe(false);
    expect(P2.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
  });

  it('a character part whose model is detached is dropped by the idle sweep and gets its own render order back', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    expect(L.registry.stats().clipCharacterParts).toBe(1);
    // Control: attached, so an idle pass leaves it (and its order) alone.
    expect(L.registry.sweepDetached(5_000_000)).toBe(0);
    expect(L.registry.stats().clipCharacterParts).toBe(1);
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    P.model.removeFromParent();
    L.registry.sweepDetached(5_000_000 + DETACHED_SWEEP_MS);
    expect(L.registry.stats().clipCharacterParts).toBe(0);
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
  });

  it('the part keeps its original order whenever the batch is not drawing: Classic, the switch off, another conflict; it follows the batch back on', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    L.r.gate.exact = false; // Classic: the clip gate never opens
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    expect(L.registry.stats()).toMatchObject({ clipCharacterAfter: false });
    L.r.gate.exact = true;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    L.r.gate.on = false; // the switch off
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    L.r.gate.on = true;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    // A non-character static overlapping a member still suspends the batch, and the character part is back on its own order that frame.
    const wall = L.foreign(new THREE.Vector3(-2, 0, 5)); // on the member's view ray (x / depth = -0.4), nearer the camera
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.culprit).not.toContain('part_17');
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    wall.visible = false;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    // Dispose gives the part its own order back.
    L.registry.dispose();
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
  });

  it('a remote player (a server object with the Player bit) is covered: its translucent part does not suspend the batch and draws after it; an NPC\'s still suspends', () => {
    const run = (flags: number): { batched: boolean; order: number; conflictFrames: number } => {
      const r = { scene: new THREE.Scene(), roots: [] as Array<{ mesh: THREE.Object3D }> } as unknown as Rig;
      const registry = track(new ObjectBatchRegistry({ scene: r.scene, roots: () => r.roots, isActive: () => true,
        materialBatch: { switchOn: () => true, clipExact: () => true }, characters: { isCharacterRoot: isPlayerRoot } }));
      const member = part(clipMaterial());
      addObject(r, [member], new THREE.Vector3(-4, 0, 0));
      const t = part(clipMaterial(TRANSLUCENT_CLIPMAP), box());
      addObject(r, [t], new THREE.Vector3(-4, 0, 3));
      (r.roots[r.roots.length - 1] as { objectDescFlags?: number }).objectDescFlags = flags;
      registry.beginFrame();
      return { batched: registry.isBatched(member), order: t.renderOrder, conflictFrames: registry.stats().clipConflictFrames };
    };
    expect(run(PLAYER_BIT)).toEqual({ batched: true, order: CLIP_AFTER_BATCH_RENDER_ORDER, conflictFrames: 0 });
    expect(run(0)).toEqual({ batched: false, order: CLIP_LIST_RENDER_ORDER, conflictFrames: 1 });
  });

  it('a character part whose material turns order-free (a fade ends) gets its own order back and is no longer managed', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    P.part.material = clipMaterial(); // an order-free shared clip surface
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    expect(L.registry.stats().clipCharacterParts).toBe(0);
  });

  it('suspension (the viewer indoors) gives a character part its own order back, and the batch resuming moves it after the band again', () => {
    let model: THREE.Group | null = null;
    let active = true;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) }, () => active);
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    active = false; // an indoor view: every part draws itself, the batches are hidden
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    expect(L.registry.stats().clipCharacterParts).toBe(0);
    active = true;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
  });

  it('a hidden local model is not managed: hidden itself or under a hidden parent, its part is on its own order and uncounted', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    const holder = new THREE.Group();
    L.r.scene.add(holder);
    holder.add(P.model);
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    expect(L.registry.stats().clipCharacterParts).toBe(1);
    holder.visible = false; // an ancestor hides it (traverseVisible alone does not look above the root)
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    expect(L.registry.stats().clipCharacterParts).toBe(0);
    holder.visible = true;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    P.model.visible = false; // the viewer fade hides the model itself
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    expect(L.registry.stats().clipCharacterParts).toBe(0);
  });

  it('only a part at exactly the clip list order is a character part: a batch-ordered sub-mesh (a fixed intra-band order) is left where it is', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    const sub = part(clipMaterial(TRANSLUCENT_CLIPMAP), box());
    sub.renderOrder = CLIP_LIST_RENDER_ORDER + 1e-4;
    P.model.add(sub);
    P.model.updateMatrixWorld(true);
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    expect(sub.renderOrder).toBe(CLIP_LIST_RENDER_ORDER + 1e-4);
    expect(L.registry.stats().clipCharacterParts).toBe(1); // the exact-order part only
    L.registry.beginFrame();
    expect(sub.renderOrder).toBe(CLIP_LIST_RENDER_ORDER + 1e-4);
  });

  it('a copy of a live character (the examine figure, the paperdoll) never keeps the batch\'s after-band order', () => {
    let model: THREE.Group | null = null;
    const L = localRig(new THREE.Vector3(-4, 0, 0), { localRoots: () => (model ? [model] : []) });
    const P = localPlayer(L, new THREE.Vector3(-4, 0, 3));
    model = P.model;
    L.registry.beginFrame();
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
    const stubRenderer = { restoreDormantParts: () => undefined } as unknown as Parameters<typeof cloneForExamine>[1];
    const copy = cloneForExamine(P.model, stubRenderer);
    const copied: THREE.Mesh[] = [];
    copy.traverse((o) => { if ((o as THREE.Mesh).isMesh) copied.push(o as THREE.Mesh); });
    expect(copied).toHaveLength(1);
    expect(copied[0].renderOrder).toBe(CLIP_LIST_RENDER_ORDER);
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER); // the live part is untouched
    // The paperdoll's copy (GameUI calls cloneLiveCharacter) is normalised the same way, and the live model is untouched.
    const doll = cloneLiveCharacter(P.model);
    const dollParts: THREE.Mesh[] = [];
    doll.traverse((o) => { if ((o as THREE.Mesh).isMesh) dollParts.push(o as THREE.Mesh); });
    expect(dollParts.map((m) => m.renderOrder)).toEqual([CLIP_LIST_RENDER_ORDER]);
    expect(P.part.renderOrder).toBe(CLIP_AFTER_BATCH_RENDER_ORDER);
  });

  // ---- review fixes: matrices, camera, depth ordering, default slack, depth resolution, work budgets ----

  /** A foreign static in FRONT of a view ray that a member at (-10, 0, -10) sits on, seen from the rig camera at (0, 0, 10): x / depth = -0.5 for both. */
  const ON_RAY = new THREE.Vector3(-5, 0, 0);

  it('a member never rendered (identity matrixWorld) is bounded where it draws, not at the origin', () => {
    const L = localRig(null);
    const root = new THREE.Group();
    root.position.set(-10, 0, -10);
    root.add(L.member);
    L.r.scene.add(root);
    L.r.roots.push({ mesh: root });
    // No updateMatrixWorld anywhere on the member: its matrices are still identity, as for a part built this frame.
    expect(L.member.matrixWorld.elements[12]).toBe(0);
    L.foreign(ON_RAY);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign).toMatchObject({ mode: 'local', overlapping: 1 });
    expect(L.registry.stats().clipForeign!.culprit).toContain('[overlap]');
  });

  it('a member that jumped far since its last rendered matrix (a position correction, a teleport) is bounded where it is now', () => {
    const L = localRig(new THREE.Vector3(10, 0, -10)); // rendered here last frame (clear of the static's ray)
    L.foreign(ON_RAY);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
    L.member.parent!.parent!.position.set(-10, 0, -10); // corrected onto the ray; no matrix update yet
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.culprit).toContain('[overlap]');
  });

  it('a static never rendered (identity matrixWorld), or one that moved since its last rendered matrix, is bounded where it draws', () => {
    // Member on the ray x / depth = -0.5 at (-10, 0, -10); the static belongs at (-5, 0, 0) in front of it.
    const never = localRig(new THREE.Vector3(-10, 0, -10));
    const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), box());
    f.position.copy(ON_RAY);
    never.r.scene.add(f); // no updateMatrixWorld: identity, i.e. at the origin, which is in the frustum and clear of the member
    expect(f.matrixWorld.elements[12]).toBe(0);
    never.registry.beginFrame();
    expect(never.registry.isBatched(never.member)).toBe(false);
    expect(never.registry.stats().clipForeign!.culprit).toContain('[overlap]');
    const jumped = localRig(new THREE.Vector3(-10, 0, -10));
    const g = jumped.foreign(new THREE.Vector3(5, 0, 0)); // rendered here, clear of the member
    jumped.registry.beginFrame();
    expect(jumped.registry.isBatched(jumped.member)).toBe(true);
    g.position.copy(ON_RAY); // moved onto the ray, no matrix update yet
    jumped.registry.beginFrame();
    expect(jumped.registry.isBatched(jumped.member)).toBe(false);
  });

  it('a static never rendered, or moved, whose OLD place is outside the frustum is still a candidate where it draws', () => {
    // The camera looks along -x from (0, 0, 10): the origin (where an unrendered static sits) is 90 degrees off axis, outside the frustum.
    const setup = () => {
      const L = localRig(new THREE.Vector3(-30, 0, 10)); // the member, on the view axis at depth 30
      L.cam.lookAt(-20, 0, 10); L.cam.updateMatrixWorld(true);
      return L;
    };
    const IN_FRONT = new THREE.Vector3(-15, 0, 10); // on the axis at depth 15, between the camera and the member
    const never = setup();
    const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), box());
    f.position.copy(IN_FRONT);
    never.r.scene.add(f); // identity matrixWorld: at the origin, outside the frustum
    expect(never.guard.conflicting(never.r.scene, never.cam, null)).toBe(0); // the lagging matrix alone would drop it from the frustum pass
    never.registry.beginFrame();
    expect(never.registry.isBatched(never.member)).toBe(false);
    expect(never.registry.stats().clipForeign).toMatchObject({ mode: 'local', inFrustum: 1, overlapping: 1 });
    const moved = setup();
    const g = moved.foreign(new THREE.Vector3(30, 0, 10)); // rendered behind the camera
    moved.registry.beginFrame();
    expect(moved.registry.isBatched(moved.member)).toBe(true);
    g.position.copy(IN_FRONT); // moved into view; no matrix update yet
    moved.registry.beginFrame();
    expect(moved.registry.isBatched(moved.member)).toBe(false);
  });

  it('refreshing the tracked meshes is budgeted: past trackBudget shown tracked meshes the call falls back to the frame-wide suspension and says so', () => {
    const run = (budget: number): { verdict: boolean; culprit: string | null } => {
      const guard = new ClipOrderGuard({ trackBudget: budget });
      const un = installClipOrderGuard(guard);
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.5, 500);
      cam.position.set(0, 0, 10); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
      const member = new THREE.Mesh(new THREE.SphereGeometry(1, 6, 4));
      member.position.set(-4, 0, 0); scene.add(member);
      for (let i = 0; i < 3; i++) { const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), box()); f.position.set(4, 0, -20 - i); scene.add(f); }
      const verdict = guard.conflict(scene, cam, { forEachShown: (fn) => fn(member) });
      un();
      return { verdict, culprit: guard.diagnostics().culprit };
    };
    const over = run(2);
    expect(over.verdict).toBe(true);
    expect(over.culprit).toContain('[budget: 3 tracked meshes to refresh]');
    expect(run(3).verdict).toBe(false); // the same scene within the budget clears: the budget, not the geometry, suspended it
  });

  it('an instanced pool whose own matrix lags (never rendered, or moved) is bounded where it draws', () => {
    const L = localRig(new THREE.Vector3(-10, 0, -10));
    const pool = new THREE.InstancedMesh(box(), clipMaterial(TRANSLUCENT_CLIPMAP), 3);
    prepareSurfaceMesh(pool, 0);
    pool.frustumCulled = false;
    const m4 = new THREE.Matrix4();
    for (let i = 0; i < 3; i++) pool.setMatrixAt(i, m4.makeTranslation(i * 0.3, 0, 0));
    pool.instanceMatrix.needsUpdate = true;
    pool.position.set(6, 0, 0); // clear of the member
    L.r.scene.add(pool); pool.updateMatrixWorld(true);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
    pool.position.copy(ON_RAY); // the pool moved onto the member's ray; its matrixWorld is last frame's
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.culprit).toContain('overlap instance');
  });

  it('the camera matrices are current even when every candidate has frustumCulled = false', () => {
    const L = localRig();
    const f = L.foreign(new THREE.Vector3(0.6, 0, 1.9)); // on the member's view ray from (20, 0, 10), in front of it
    f.frustumCulled = false;
    L.cam.position.set(20, 0, 10);
    L.cam.lookAt(0, 0, 0); // moved and turned, no updateMatrixWorld: matrixWorldInverse is still last frame's
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign).toMatchObject({ mode: 'local', overlapping: 1 });
  });

  it('a static between two members on one ray is NOT behind them: the cell keeps the FARTHEST member depth', () => {
    const verdict = (foreignAt: THREE.Vector3): boolean => {
      const L = localRig();
      const near = part(clipMaterial()), far = part(clipMaterial());
      near.position.set(-4, 0, 0); far.position.set(-12, 0, -20); // depth 10 and 30 on the ray x / depth = -0.4
      for (const m of [near, far]) { L.r.scene.add(m); m.updateMatrixWorld(true); }
      L.foreign(foreignAt);
      return L.guard.conflict(L.r.scene, L.cam, { forEachShown: (fn) => { fn(near); fn(far); } });
    };
    expect(verdict(new THREE.Vector3(-8, 0, -10))).toBe(true); // depth 20 on the ray: behind the near member, in front of the far one
    expect(verdict(new THREE.Vector3(-20, 0, -40))).toBe(false); // depth 50, ON the same ray (x / depth = -0.4): behind both
  });

  it('the default member slack is in force: a static just outside a member\'s raw sphere still conflicts, and does not with the slack off', () => {
    const run = (memberSlack: number | undefined): boolean => {
      const guard = new ClipOrderGuard({ grid: 256, foreignSlack: 0, ...(memberSlack === undefined ? {} : { memberSlack }) });
      const un = installClipOrderGuard(guard);
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.5, 500);
      cam.position.set(0, 0, 10); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
      const member = new THREE.Mesh(new THREE.SphereGeometry(1, 6, 4));
      scene.add(member); member.updateMatrixWorld(true);
      const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), new THREE.SphereGeometry(1e-4, 3, 2));
      f.position.set(1.5, 0, 0); scene.add(f); f.updateMatrixWorld(true); // 0.5 outside the member's sphere, at its depth
      const v = guard.conflict(scene, cam, { forEachShown: (fn) => fn(member) });
      un();
      return v;
    };
    expect(run(undefined)).toBe(true);
    expect(run(0)).toBe(false);
  });

  it('behind means behind by more than the depth buffer resolves: at depth 1500 a gap of 3 units conflicts, 30 clears, and close up 3 clears', () => {
    const verdict = (memberZ: number, foreignZ: number): boolean => {
      const guard = new ClipOrderGuard({ memberSlack: 0, foreignSlack: 0 });
      const un = installClipOrderGuard(guard);
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 5000);
      cam.updateMatrixWorld(true); // at the origin looking down -z
      const member = new THREE.Mesh(new THREE.SphereGeometry(1, 6, 4));
      member.position.set(0, 0, memberZ); scene.add(member); member.updateMatrixWorld(true);
      const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), new THREE.SphereGeometry(1e-4, 3, 2));
      f.position.set(0, 0, foreignZ); scene.add(f); f.updateMatrixWorld(true);
      const v = guard.conflict(scene, cam, { forEachShown: (fn) => fn(member) });
      un();
      return v;
    };
    expect(verdict(-1500, -1504)).toBe(true); // 3 units past the member's far side: inside 4 depth steps (about 5.4 units there)
    expect(verdict(-1500, -1531)).toBe(false);
    expect(verdict(-10, -14)).toBe(false); // the same 3 units at close range is many steps
  });

  it('a call past its cell budget falls back to the frame-wide suspension and says so, whether members or candidates run it out', () => {
    // Members: one sphere's rectangle alone covers more cells than the budget.
    const mk = (budget: number, memberR: number): { guard: ClipOrderGuard; scene: THREE.Scene; cam: THREE.PerspectiveCamera; member: THREE.Mesh } => {
      const guard = new ClipOrderGuard({ cellBudget: budget, memberSlack: 0, foreignSlack: 0 });
      afterGuard.push(installClipOrderGuard(guard));
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.5, 500);
      cam.position.set(0, 0, 10); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
      const member = new THREE.Mesh(new THREE.SphereGeometry(memberR, 6, 4));
      member.position.set(-4, 0, 0); scene.add(member); member.updateMatrixWorld(true);
      return { guard, scene, cam, member };
    };
    const big = mk(20, 1);
    const f1 = part(clipMaterial(TRANSLUCENT_CLIPMAP), box()); f1.position.set(4, 0, -20); big.scene.add(f1); f1.updateMatrixWorld(true);
    expect(big.guard.conflict(big.scene, big.cam, { forEachShown: (fn) => fn(big.member) })).toBe(true);
    expect(big.guard.diagnostics()).toMatchObject({ mode: 'fallback' });
    expect(big.guard.diagnostics().culprit).toContain('[budget: cells]');
    // Candidates: a small member (a few cells), then large far-away statics whose rectangles run the budget out although each would clear.
    const small = mk(30, 0.05);
    for (let i = 0; i < 4; i++) { const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), new THREE.SphereGeometry(3, 6, 4)); f.position.set(6, 0, -20); small.scene.add(f); f.updateMatrixWorld(true); }
    expect(small.guard.conflict(small.scene, small.cam, { forEachShown: (fn) => fn(small.member) })).toBe(true);
    expect(small.guard.diagnostics().culprit).toContain('[budget: cells]');
    expect(small.guard.diagnostics().cells).toBeLessThanOrEqual(30);
    // The same scene with the default budget clears (the control: the budget, not the geometry, suspended it).
    const ok = mk(65536, 0.05);
    for (let i = 0; i < 4; i++) { const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), new THREE.SphereGeometry(3, 6, 4)); f.position.set(6, 0, -20); ok.scene.add(f); f.updateMatrixWorld(true); }
    expect(ok.guard.conflict(ok.scene, ok.cam, { forEachShown: (fn) => fn(ok.member) })).toBe(false);
    expect(ok.guard.diagnostics().cells).toBeGreaterThan(30);
  });

  it('pool bounds rebuilds are budgeted: a huge pool conflicts, a second pool that would pass the per-call budget waits one call', () => {
    const L = localRig();
    const m4 = new THREE.Matrix4();
    const pool = (n: number): THREE.InstancedMesh => {
      const p = new THREE.InstancedMesh(box(), clipMaterial(TRANSLUCENT_CLIPMAP), n);
      prepareSurfaceMesh(p, 0);
      p.frustumCulled = false;
      for (let i = 0; i < n; i++) p.setMatrixAt(i, m4.makeTranslation(8 + (i % 50) * 0.1, 0, -30));
      p.instanceMatrix.needsUpdate = true;
      L.r.scene.add(p); p.updateMatrixWorld(true);
      return p;
    };
    const a = pool(10000), b = pool(10000);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false); // b's rebuild did not fit beside a's
    expect(L.registry.stats().clipForeign!.culprit).toContain('[budget: pool 10000 instances]');
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member), L.registry.stats().clipForeign!.culprit ?? '').toBe(true); // both cached now: cleared
    a.visible = false; b.visible = false;
    const huge = pool(20000);
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(false);
    expect(L.registry.stats().clipForeign!.culprit).toContain('[budget: pool 20000 instances]');
    huge.visible = false;
    L.registry.beginFrame();
    expect(L.registry.isBatched(L.member)).toBe(true);
  });

  it('the culprit is formatted when read (the frame stores no string): it names the mesh as it is at the read', () => {
    const L = localRig();
    const f = L.foreign(new THREE.Vector3(-4, 0, 3));
    L.registry.beginFrame();
    expect(L.registry.stats().clipForeign!.culprit).not.toContain('late-name');
    f.name = 'late-name';
    expect(L.guard.diagnostics().culprit).toContain('late-name');
  });

  /**
   * Soundness of the projection and the grid, against brute force: for random member and foreign spheres, whenever sampled points of the
   * two land on the same pixel and the foreign point is NOT behind the member's (so the ordering could change that pixel), the guard
   * must report an overlap. Both a centred and an off-axis (setViewOffset) projection.
   */
  it('never clears a pair that shares a pixel in front of or level with a member (random spheres, centred and off-axis projections)', () => {
    let seed = 0x9e3779b9;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const W = 128;
    for (const offAxis of [false, true]) {
      const cam = new THREE.PerspectiveCamera(60, 1.5, 0.5, 500);
      if (offAxis) cam.setViewOffset(1000, 1000, 100, 100, 500, 600);
      cam.position.set(rnd() * 4, rnd() * 4, 12);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();
      let sharedPairs = 0, cleared = 0;
      for (let t = 0; t < 1000; t++) {
        // No slack and a grid as fine as the brute-force pixels: the projection and the cell fill are what is under test.
        const guard = new ClipOrderGuard({ grid: W, memberSlack: 0, foreignSlack: 0 });
        const un = installClipOrderGuard(guard);
        const scene = new THREE.Scene();
        const sphere = (r: number): THREE.Mesh => { const m = part(clipMaterial(TRANSLUCENT_CLIPMAP), new THREE.SphereGeometry(r, 6, 4)); return m; };
        const place = (m: THREE.Mesh, spread: number): void => {
          m.position.set((rnd() - 0.5) * spread, (rnd() - 0.5) * spread, -rnd() * spread * 2 + 9.5);
          m.scale.setScalar(0.4 + rnd() * 2.4);
          m.updateMatrixWorld(true);
        };
        const f = sphere(0.5 + rnd());
        place(f, 14);
        scene.add(f);
        const mem = [sphere(0.3 + rnd() * 0.5), sphere(0.3 + rnd() * 0.5)];
        for (const m of mem) place(m, 14);
        const members = { forEachShown: (fn: (m: THREE.Mesh) => void) => { for (const m of mem) fn(m); } };
        const verdict = guard.conflict(scene, cam, members);
        un();
        // Brute force: sample points of each (the geometry sphere under the world matrix), bucket the members' by pixel with their depth.
        const view = cam.matrixWorldInverse, proj = cam.projectionMatrix;
        const pix = (p: THREE.Vector3): { x: number; y: number; d: number } | null => {
          const v = p.clone().applyMatrix4(view); const d = -v.z; if (d < cam.near) return null;
          const n = v.applyMatrix4(proj);
          if (Math.abs(n.x) > 1 || Math.abs(n.y) > 1) return null;
          return { x: Math.floor((n.x + 1) * 0.5 * W), y: Math.floor((n.y + 1) * 0.5 * W), d };
        };
        const pts = (m: THREE.Mesh): Array<{ x: number; y: number; d: number }> => {
          const out: Array<{ x: number; y: number; d: number }> = [];
          const gs = (m.geometry as THREE.SphereGeometry).parameters.radius;
          for (let i = 0; i < 300; i++) {
            const u = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1);
            if (u.lengthSq() > 1) { i--; continue; }
            const p = pix(u.multiplyScalar(gs).applyMatrix4(m.matrixWorld));
            if (p) out.push(p);
          }
          return out;
        };
        const fp = pts(f), mp = mem.flatMap(pts);
        const byPixel = new Map<number, number>();
        for (const p of mp) byPixel.set(p.y * W + p.x, Math.max(byPixel.get(p.y * W + p.x) ?? -1, p.d));
        const shared = fp.some((p) => { const md = byPixel.get(p.y * W + p.x); return md !== undefined && p.d <= md; });
        if (shared) { sharedPairs++; expect(verdict, `trial ${t} offAxis=${offAxis}: shares a pixel at or in front of a member`).toBe(true); }
        if (!verdict) cleared++;
      }
      // The property is vacuous if nothing shared a pixel or nothing was ever cleared.
      expect(sharedPairs).toBeGreaterThan(20);
      expect(cleared).toBeGreaterThan(20);
    }
  });

  /**
   * The projection is conservative to the pixel: a point-sized order-dependent mesh at ANY point of a member's sphere that lands on the
   * viewport (a point inside a sphere projects inside the sphere's footprint, and is not behind it) must conflict. Spheres reach the near
   * plane and the viewport edges here, centred and off-axis.
   */
  it('a point inside a member sphere that is on screen always conflicts (no slack, pixel grid)', () => {
    let seed = 0x1234567;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const W = 96;
    for (const offAxis of [false, true]) {
      const cam = new THREE.PerspectiveCamera(70, 1.3, 0.5, 500);
      if (offAxis) cam.setViewOffset(1000, 1000, 100, 50, 400, 700);
      cam.position.set(1, 0.5, 8);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();
      let checked = 0;
      for (let t = 0; t < 1500; t++) {
        const guard = new ClipOrderGuard({ grid: W, memberSlack: 0, foreignSlack: 0 });
        const un = installClipOrderGuard(guard);
        const scene = new THREE.Scene();
        const member = new THREE.Mesh(new THREE.SphereGeometry(1, 6, 4));
        member.position.set((rnd() - 0.5) * 8, (rnd() - 0.5) * 8, 7 - rnd() * 9);
        member.scale.setScalar(0.5 + rnd() * 4);
        member.updateMatrixWorld(true);
        const p = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1);
        if (p.lengthSq() > 1) continue;
        p.applyMatrix4(member.matrixWorld);
        const v = p.clone().applyMatrix4(cam.matrixWorldInverse);
        const n = v.clone().applyMatrix4(cam.projectionMatrix);
        if (-v.z < cam.near || Math.abs(n.x) > 0.999 || Math.abs(n.y) > 0.999) continue; // not on the viewport
        const f = part(clipMaterial(TRANSLUCENT_CLIPMAP), new THREE.SphereGeometry(1e-4, 3, 2));
        f.position.copy(p); scene.add(f); f.updateMatrixWorld(true);
        const verdict = guard.conflict(scene, cam, { forEachShown: (fn) => fn(member) });
        un();
        checked++;
        expect(verdict, `trial ${t} offAxis=${offAxis} p=${p.toArray().map((x) => x.toFixed(2))}`).toBe(true);
      }
      expect(checked).toBeGreaterThan(100);
    }
  });
});
