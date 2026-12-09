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
  CLIP_BATCH_RENDER_ORDER, CLIP_LATCH_FRAMES, CLIP_LATCH_MAX_DOUBLINGS, ObjectBatchRegistry, clipLatchFrames, type MaterialBatchGate,
} from '../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.js';
import { OBJECT_BATCH_PROXY_LAYER } from '../packages/renderer/src/dreamweave/perf/objectBatch/proxyLayer.js';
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
