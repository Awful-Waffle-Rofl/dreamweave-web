/**
 * DreamWeave perf spike (default OFF, `?objbatch=1`): eligible server-object parts draw through one BatchedMesh per class,
 * the parts themselves staying in the object's tree as logical proxies (dreamweave/perf/objectBatch/).
 *
 * What these pin, each against the real code path:
 *   - a part the batch draws is batched (instance, texture layer, proxy layer) and its texture layer holds the source image
 *     byte for byte; parts that share material parameters share one BatchedMesh, parts that differ do not;
 *   - the draw: a real WebGLRenderer on the stub GL context draws the BatchedMesh and NOT the proxy (renderBufferDirect);
 *   - eject: a material copy (hit flash / fade / script / selection / scroll all go through ownMeshMaterials), the object
 *     entering a clipped cell, and a cell lighting swap each put the part back on the world layer the same frame, and it
 *     rejoins when the cause ends;
 *   - degrade holders: a hidden level is never drawn, the shown level is, and a mesh whose geometry changes is re-pointed;
 *   - sync: the per-frame hook (SceneManager.preDrawHook) classifies, and the instance matrix is the part's matrixWorld of
 *     the frame it is drawn in (written from the BatchedMesh's own onBeforeRender, after three updates the matrices);
 *   - picking and the sun shadow caster pass still see the proxies; a clone of a proxied tree draws on layer 0;
 *   - the flag off: nothing is constructed, nothing moves layers.
 * Every fixture here is hand-built from the shipped constructors (applyRetailLighting, markSharedMaterial, DataTexture).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { applyRetailLighting, cellObjectVariantOf, setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial, ownMeshMaterials, releaseOwnedCopies } from '../packages/renderer/src/models/MaterialOwnership.js';
import { applySamplerBias } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { setObjectClipCell } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { OBJECT_BATCH_DREAMWEAVE_DEFAULT, installObjectBatch, objectBatchOn } from '../packages/renderer/src/dreamweave/perf/objectBatch/index.js';
import { DETACHED_SWEEP_MS, EMPTY_CLASS_FRAMES, ObjectBatchRegistry, RELEASE_AFTER_UNSEEN_FRAMES, trimmedGeometry } from '../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.js';
import { OffscreenObjects, isOffscreenSuppressed, setOffscreenObjectsOverride } from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { installHiddenSubtreeMatrixSkip, refreshSubtree, setVisibleQuiet } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { OBJECT_BATCH_PROXY_LAYER, enableProxyLayer, proxyLayerInUse, restoreProxyLayers } from '../packages/renderer/src/dreamweave/perf/objectBatch/proxyLayer.js';
import { patchBatchFragment, patchBatchVertex } from '../packages/renderer/src/dreamweave/perf/objectBatch/batchShader.js';
import { MAX_GROUP_BYTES, MAX_LAYERS, MAX_REGISTRY_ARRAY_BYTES, TextureArrayGroup, maxLayersFor } from '../packages/renderer/src/dreamweave/perf/objectBatch/textureArrayGroup.js';
import { cloneForExamine } from '../packages/renderer/src/ui/examineFigureBase.js';
import { flagScene, resolveCasters } from '../packages/renderer/src/dreamweave/gfx/shadows/casters.js';
import { textureVerdict } from '../packages/renderer/src/dreamweave/perf/objectBatch/eligibility.js';
import { createStubRenderer } from './_harness/stubGl.js';

/** Registries a test built: disposed after it, so the proxy-layer user count is back to zero for the flag-off tests. */
const made: ObjectBatchRegistry[] = [];
afterEach(() => { while (made.length) made.pop()!.dispose(); });
const track = (r: ObjectBatchRegistry): ObjectBatchRegistry => { made.push(r); return r; };

// ---- fixtures -------------------------------------------------------------------------------------------------------

function image(w: number, h: number, seed: number): Uint8Array {
  const d = new Uint8Array(w * h * 4);
  for (let i = 0; i < d.length; i++) d[i] = (i * 31 + seed * 17 + (i >> 3)) & 0xff;
  return d;
}

function dataTexture(data: Uint8Array, w: number, h: number): THREE.DataTexture {
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/** What MaterialFactory makes for an opaque lit surface: a shared Lambert with the retail `object` patch. */
function sharedLambert(map: THREE.Texture, side: THREE.Side = THREE.FrontSide): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial({ map, side });
  applyRetailLighting(m, 'object');
  return markSharedMaterial(m);
}

/** A shared Basic material (luminous surface) with the sampler bias, as MaterialFactory builds it. */
function sharedBasic(map: THREE.Texture): THREE.MeshBasicMaterial {
  return markSharedMaterial(applySamplerBias(new THREE.MeshBasicMaterial({ map })));
}

/** A GfxObj sub-mesh's shape: position/normal/uv, indexed, no groups (BoxGeometry carries six). */
function box(w = 1): THREE.BufferGeometry { const g = new THREE.BoxGeometry(w, 1, 1); g.clearGroups(); return g; }

interface Rig {
  scene: THREE.Scene;
  roots: Array<{ mesh: THREE.Object3D }>;
  registry: ObjectBatchRegistry;
  active: { on: boolean };
}

function rig(): Rig {
  const scene = new THREE.Scene();
  const roots: Array<{ mesh: THREE.Object3D }> = [];
  const active = { on: true };
  const registry = track(new ObjectBatchRegistry({ scene, roots: () => roots, isActive: () => active.on }));
  return { scene, roots, registry, active };
}

/** A server-object-like root: Group > part Group > meshes. */
function addObject(r: Rig, meshes: THREE.Mesh[], at = new THREE.Vector3()): THREE.Group {
  const root = new THREE.Group();
  root.position.copy(at);
  const part = new THREE.Group();
  for (const m of meshes) part.add(m);
  root.add(part);
  r.scene.add(root);
  r.roots.push({ mesh: root });
  root.updateMatrixWorld(true);
  return root;
}

const frame = (r: Rig): void => { r.registry.beginFrame(); };

// ---- eligibility, classes, layers -----------------------------------------------------------------------------------

describe('object batch: registering parts', () => {
  it('batches an eligible part: instance, proxy layer, and a texture layer equal to the source image byte for byte', () => {
    const r = rig();
    const img = image(16, 16, 1);
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(img, 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
    expect(mesh.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
    const inst = r.registry.instanceOf(mesh)!;
    expect(inst.batch.getVisibleAt(inst.id)).toBe(true);
    const cls = [...r.registry.batchClasses.values()][0];
    expect(Array.from(cls.group!.layerBytes(inst.layer))).toEqual(Array.from(img));
    expect(r.registry.stats().batchedVisible).toBe(1);
  });

  it('one BatchedMesh per class: same material parameters share one, a different side or texture size does not', () => {
    const r = rig();
    const a = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 1), 16, 16)));
    const b = new THREE.Mesh(box(2), sharedLambert(dataTexture(image(16, 16, 2), 16, 16)));
    const c = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 3), 16, 16), THREE.DoubleSide));
    const d = new THREE.Mesh(box(), sharedLambert(dataTexture(image(32, 16, 4), 32, 16)));
    addObject(r, [a, b, c, d]);
    frame(r);
    expect([a, b, c, d].every((m) => r.registry.isBatched(m))).toBe(true);
    expect(r.registry.batchClasses.size).toBe(3);
    expect(r.registry.instanceOf(a)!.batch).toBe(r.registry.instanceOf(b)!.batch);
    expect(r.registry.instanceOf(a)!.layer).not.toBe(r.registry.instanceOf(b)!.layer);
    expect(r.registry.instanceOf(a)!.batch).not.toBe(r.registry.instanceOf(c)!.batch);
    expect(r.registry.instanceOf(a)!.batch).not.toBe(r.registry.instanceOf(d)!.batch);
  });

  it('shares a layer between parts over one image, and a geometry between parts over one mesh data', () => {
    const r = rig();
    const img = image(16, 16, 5);
    const mat = sharedLambert(dataTexture(img, 16, 16));
    const g = box();
    const a = new THREE.Mesh(g, mat);
    // A second BufferGeometry over the same attribute arrays and an equal index (what each createMesh call builds per object).
    const g2 = new THREE.BufferGeometry();
    for (const k of ['position', 'normal', 'uv']) g2.setAttribute(k, new THREE.BufferAttribute((g.attributes[k] as THREE.BufferAttribute).array, (g.attributes[k] as THREE.BufferAttribute).itemSize));
    g2.setIndex(new THREE.BufferAttribute(new Uint16Array(g.index!.array as Uint16Array), 1));
    const b = new THREE.Mesh(g2, mat);
    addObject(r, [a]);
    addObject(r, [b], new THREE.Vector3(5, 0, 0));
    frame(r);
    expect(r.registry.instanceOf(a)!.layer).toBe(r.registry.instanceOf(b)!.layer);
    expect(r.registry.stats().geometries).toBe(1);
    expect(r.registry.stats().textureLayers).toBe(1);
  });

  it('refuses what a batch cannot draw as the part would, each with its reason', () => {
    const r = rig();
    const tex = dataTexture(image(16, 16, 6), 16, 16);
    const shared = sharedLambert(tex);
    const mk = (m: THREE.Material | THREE.Material[]): THREE.Mesh => new THREE.Mesh(box(), m);
    const unshared = new THREE.MeshLambertMaterial({ map: tex }); applyRetailLighting(unshared, 'object');
    const transparent = sharedLambert(tex); transparent.transparent = true;
    const alphaTest = sharedLambert(tex); alphaTest.alphaTest = 0.5;
    const noMap = markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0xff00ff }), 'object'));
    const cellVariant = cellObjectVariantOf(shared, box());
    const cases: Array<[string, THREE.Mesh, string]> = [
      ['unshared', mk(unshared), 'unshared-material'], ['transparent', mk(transparent), 'transparent'], ['alphaTest', mk(alphaTest), 'alpha-test'],
      ['no map', mk(noMap), 'no-map'], ['cellobject', mk(cellVariant), 'cell-lighting'], ['array', mk([shared, shared]), 'material-array'],
    ];
    const ro = mk(shared); ro.renderOrder = 3; cases.push(['renderOrder', ro, 'render-order']);
    const hooked = mk(shared); hooked.onBeforeRender = () => {}; cases.push(['own hook', hooked, 'own-hook']);
    const inst = new THREE.InstancedMesh(box(), shared, 2); cases.push(['instanced', inst, 'instanced']);
    const grouped = mk(shared); grouped.geometry = box(); grouped.geometry.addGroup(0, 6, 0); cases.push(['groups', grouped, 'geometry-groups']);
    const colored = new THREE.BufferGeometry().copy(box()); colored.setAttribute('color', new THREE.BufferAttribute(new Float32Array(24 * 3), 3));
    cases.push(['extra attribute', new THREE.Mesh(colored, shared), 'geometry-attributes']);
    const canvasLike = new THREE.Texture(); cases.push(['non-data texture', mk(sharedLambert(canvasLike)), 'texture-unpackable']);
    const flipped = dataTexture(image(16, 16, 7), 16, 16); flipped.flipY = true; cases.push(['flipY', mk(sharedLambert(flipped)), 'texture-unpackable']);
    const scrolled = dataTexture(image(16, 16, 8), 16, 16); scrolled.offset.set(0.1, 0); cases.push(['uv offset', mk(sharedLambert(scrolled)), 'uv-transform']);
    addObject(r, cases.map((c) => c[1]));
    frame(r);
    for (const [name, mesh, reason] of cases) {
      expect(r.registry.isBatched(mesh), name).toBe(false);
      expect(r.registry.reasonOf(mesh), name).toBe(reason);
      expect(mesh.layers.mask, name).toBe(1);
    }
    expect(r.registry.batchClasses.size).toBe(0);
  });

  it('batches a shared Basic (luminous) material too', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedBasic(dataTexture(image(16, 16, 9), 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
  });

  it('refuses a part under a Group with a render order, and a hidden part is not registered until shown', () => {
    const r = rig();
    const mat = sharedLambert(dataTexture(image(16, 16, 10), 16, 16));
    const a = new THREE.Mesh(box(), mat);
    const root = addObject(r, [a]);
    root.children[0].renderOrder = 2; // the part Group
    const b = new THREE.Mesh(box(), mat);
    const hiddenRoot = addObject(r, [b]);
    hiddenRoot.visible = false;
    frame(r);
    expect(r.registry.reasonOf(a)).toBe('ancestor-render-order');
    expect(r.registry.isBatched(b)).toBe(false);
    expect(r.registry.reasonOf(b)).toBeNull();
    hiddenRoot.visible = true;
    frame(r);
    expect(r.registry.isBatched(b)).toBe(true);
  });
});

// ---- eject and rejoin -----------------------------------------------------------------------------------------------

describe('object batch: eject back to normal drawing', () => {
  it('a material copy (ownMeshMaterials: fade, hit flash, script, selection, scroll) ejects the part that frame; releasing it rejoins', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 11), 16, 16)));
    const other = new THREE.Mesh(box(), mesh.material);
    addObject(r, [mesh, other]);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
    const cls = [...r.registry.batchClasses.values()][0];
    expect(cls.entries.length).toBe(2);
    ownMeshMaterials(mesh);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(false);
    expect(r.registry.reasonOf(mesh)).toBe('unshared-material');
    expect(mesh.layers.mask).toBe(1);
    expect(cls.entries.length).toBe(1);
    expect(r.registry.isBatched(other)).toBe(true);
    expect(releaseOwnedCopies(mesh)).toBe(true);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
    expect(mesh.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
  });

  it('an object standing in a clipped cell is ejected (clip root); leaving the cell rejoins', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 12), 16, 16)));
    const root = addObject(r, [mesh]);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
    setObjectClipCell(root, new THREE.Group());
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(false);
    expect(r.registry.reasonOf(mesh)).toBe('clip-root');
    expect(mesh.layers.mask).toBe(1);
    setObjectClipCell(root, null);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
  });

  it('a cell lighting swap (setCellLighting) ejects the part and the swap back rejoins it', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 13), 16, 16)));
    const root = addObject(r, [mesh]);
    frame(r);
    setCellLighting(root, true);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(false);
    expect(r.registry.reasonOf(mesh)).toBe('cell-lighting');
    setCellLighting(root, false);
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
  });

  it('inactive (the viewer is in an indoor view): every part goes back to the world layer and draws itself', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 14), 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    expect(mesh.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
    r.active.on = false;
    frame(r);
    expect(mesh.layers.mask).toBe(1);
    expect(r.registry.isBatched(mesh)).toBe(false);
    r.active.on = true;
    frame(r);
    expect(r.registry.isBatched(mesh)).toBe(true);
  });

  it('a texture whose image changed (a sampler preference re-targets tex.source) is re-packed into the layer', () => {
    const r = rig();
    const tex = dataTexture(image(16, 16, 15), 16, 16);
    const mesh = new THREE.Mesh(box(), sharedLambert(tex));
    addObject(r, [mesh]);
    frame(r);
    const next = image(16, 16, 99);
    tex.image = { data: next, width: 16, height: 16 } as never;
    tex.needsUpdate = true;
    frame(r);
    const inst = r.registry.instanceOf(mesh)!;
    const cls = [...r.registry.batchClasses.values()][0];
    expect(Array.from(cls.group!.layerBytes(inst.layer))).toEqual(Array.from(next));
  });
});

// ---- degrade holders and geometry -----------------------------------------------------------------------------------

describe('object batch: degrade levels and geometry swaps', () => {
  it('only the shown level is drawn; flipping holders flips the instances, and a hidden level is not registered at all', () => {
    const r = rig();
    const mat = sharedLambert(dataTexture(image(16, 16, 16), 16, 16));
    const hi = new THREE.Mesh(box(1), mat), lo = new THREE.Mesh(box(3), mat);
    const root = new THREE.Group();
    const part = new THREE.Group();
    const h0 = new THREE.Group(), h1 = new THREE.Group();
    h0.add(hi); h1.add(lo); h1.visible = false;
    part.add(h0, h1); root.add(part);
    r.scene.add(root); r.roots.push({ mesh: root }); root.updateMatrixWorld(true);
    frame(r);
    expect(r.registry.isBatched(hi)).toBe(true);
    expect(r.registry.isBatched(lo)).toBe(false);
    const hiInst = r.registry.instanceOf(hi)!;
    expect(hiInst.batch.getVisibleAt(hiInst.id)).toBe(true);
    h0.visible = false; h1.visible = true;
    frame(r);
    const loInst = r.registry.instanceOf(lo)!;
    expect(loInst.batch.getVisibleAt(loInst.id)).toBe(true);
    expect(hiInst.batch.getVisibleAt(hiInst.id)).toBe(false);
    expect(r.registry.stats().batchedVisible).toBe(1);
    // A hidden ancestor hides a batched part too (the doorway cull hides parts this way).
    root.visible = false;
    frame(r);
    expect(loInst.batch.getVisibleAt(loInst.id)).toBe(false);
  });

  it('a mesh given another geometry is re-pointed in its batch (same instance, new geometry range)', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(1), sharedLambert(dataTexture(image(16, 16, 17), 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    const before = r.registry.instanceOf(mesh)!;
    const geomBefore = before.batch.getGeometryIdAt(before.id);
    const bigger = new THREE.SphereGeometry(1, 8, 6);
    mesh.geometry = bigger;
    frame(r);
    const after = r.registry.instanceOf(mesh)!;
    expect(after.id).toBe(before.id);
    expect(after.batch.getGeometryIdAt(after.id)).not.toBe(geomBefore);
    const range = after.batch.getGeometryRangeAt(after.batch.getGeometryIdAt(after.id))!;
    expect(range.indexCount).toBe(bigger.index!.count);
    expect(range.vertexCount).toBe(trimmedGeometry(bigger).attributes.position.count); // the batch holds the referenced vertices
  });

  it('grows past its starting capacity (instances, vertices, texture layers) without losing parts', () => {
    const r = rig();
    const meshes: THREE.Mesh[] = [];
    const imgs: Uint8Array[] = [];
    for (let i = 0; i < 300; i++) {
      imgs.push(image(8, 8, i));
      meshes.push(new THREE.Mesh(new THREE.SphereGeometry(1, 16 + (i % 7), 12), sharedLambert(dataTexture(imgs[i], 8, 8))));
    }
    for (let i = 0; i < meshes.length; i += 50) addObject(r, meshes.slice(i, i + 50));
    frame(r);
    const batched = meshes.filter((m) => r.registry.isBatched(m)).length;
    const full = meshes.filter((m) => r.registry.reasonOf(m) === 'array-full').length;
    expect(batched + full).toBe(300);
    expect(batched).toBe(MAX_LAYERS);
    expect(full).toBe(300 - MAX_LAYERS);
    // Every batched part still draws its own image.
    const cls = [...r.registry.batchClasses.values()][0];
    for (let i = 0; i < 300; i++) {
      const inst = r.registry.instanceOf(meshes[i]);
      if (inst) expect(Array.from(cls.group!.layerBytes(inst.layer))).toEqual(Array.from(imgs[i]));
    }
    expect(r.registry.stats().batchedVisible).toBe(MAX_LAYERS);
  });

  it('releases an object that is gone for good (not met for RELEASE_AFTER_UNSEEN_FRAMES) and restores the part layer', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 18), 16, 16)));
    const root = addObject(r, [mesh]);
    frame(r);
    r.roots.length = 0;
    root.removeFromParent();
    for (let i = 0; i < 125; i++) frame(r);
    expect(r.registry.isBatched(mesh)).toBe(false);
    expect(mesh.layers.mask).toBe(1);
    expect(r.registry.stats().textureLayers).toBe(0);
    for (let i = 0; i < EMPTY_CLASS_FRAMES + 2; i++) frame(r); // the empty class and its array go too
    expect(r.registry.stats()).toMatchObject({ classes: 0, textureArrays: 0, arrayBytes: 0 });
    expect(r.scene.children.some((c) => (c as THREE.BatchedMesh).isBatchedMesh)).toBe(false);
  });
});

// ---- parts of deleted objects, with no draw to age them out -----------------------------------------------------------

describe('object batch: parts of deleted objects are released without a draw (no-draw pages, hidden tabs)', () => {
  /** One draw (the way a norender page draws: a screenshot), then the object is deleted and the page only steps (SceneManager.skipDraw). */
  function drawnOnceThenDeleted() {
    const w = worldRig();
    const gone = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 31), 16, 16)));
    const kept = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 32), 16, 16)));
    const goneRoot = new THREE.Group(); goneRoot.add(gone); w.sm.scene.add(goneRoot);
    const keptRoot = new THREE.Group(); keptRoot.add(kept); w.sm.scene.add(keptRoot);
    const later = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 33), 16, 16)));
    const laterRoot = new THREE.Group(); laterRoot.add(later); w.sm.scene.add(laterRoot);
    const roots = [{ mesh: goneRoot as THREE.Object3D }, { mesh: keptRoot as THREE.Object3D }, { mesh: laterRoot as THREE.Object3D }];
    const registry = track(installObjectBatch(w.sm, () => roots));
    w.sm.render();
    for (const m of [gone, kept, later]) expect(registry.isBatched(m)).toBe(true);
    const frameAfterDraw = registry.stats().frame;
    roots.shift();
    goneRoot.removeFromParent(); // ServerObjectManager.deleteObject: scene.remove(mesh); the part meshes keep their parent group
    return { w, registry, gone, goneRoot, kept, keptRoot, later, laterRoot, roots, frameAfterDraw };
  }

  it('skipDraw alone releases the deleted object\'s parts: layer back, texture layer freed, entry dropped; an attached part is untouched', () => {
    const { w, registry, gone, kept, frameAfterDraw } = drawnOnceThenDeleted();
    expect(registry.stats().textureLayers).toBe(3);
    w.sm.skipDraw();
    expect(registry.stats().frame).toBe(frameAfterDraw); // nothing drew: the frame-count sweep did not run, this is the idle path
    expect(registry.isBatched(gone)).toBe(false);
    expect(gone.layers.mask).toBe(1);
    expect(registry.stats().textureLayers).toBe(2);
    expect(registry.isBatched(kept)).toBe(true);
    expect(kept.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
  });

  it('is throttled: a deletion right after a pass waits for DETACHED_SWEEP_MS, then goes', () => {
    const { registry, gone, later, laterRoot } = drawnOnceThenDeleted();
    const t0 = 1_000_000; // a whole number: a fractional clock makes `(t0 + a) - (t0 + b)` land a hair under the interval
    expect(registry.sweepDetached(t0 + 5_000)).toBe(1);
    expect(registry.isBatched(gone)).toBe(false);
    laterRoot.removeFromParent();
    expect(registry.sweepDetached(t0 + 5_000 + DETACHED_SWEEP_MS - 1)).toBe(0);
    expect(registry.isBatched(later)).toBe(true);
    expect(registry.sweepDetached(t0 + 5_000 + DETACHED_SWEEP_MS)).toBe(1);
    expect(registry.isBatched(later)).toBe(false);
    expect(later.layers.mask).toBe(1);
  });

  it('positive control: with nothing deleted, idle steps over many intervals release nothing and leave every part batched', () => {
    const w = worldRig();
    const meshes = [1, 2, 3].map((k) => new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 40 + k), 16, 16))));
    const roots = meshes.map((m) => { const g = new THREE.Group(); g.add(m); w.sm.scene.add(g); return { mesh: g as THREE.Object3D }; });
    const registry = track(installObjectBatch(w.sm, () => roots));
    w.sm.render();
    const before = registry.stats();
    let released = 0;
    for (let k = 1; k <= 5; k++) released += registry.sweepDetached(2_000_000 + k * DETACHED_SWEEP_MS);
    w.sm.skipDraw();
    expect(released).toBe(0);
    for (const m of meshes) { expect(registry.isBatched(m)).toBe(true); expect(m.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER); }
    expect(registry.stats().textureLayers).toBe(before.textureLayers);
  });

  it('a later drawn frame after an idle release is clean: no throw, the entry stays gone, the rest stay batched, stats agree', () => {
    const { w, registry, gone, kept, later } = drawnOnceThenDeleted();
    w.sm.skipDraw();
    expect(registry.isBatched(gone)).toBe(false);
    const f = registry.stats().frame;
    expect(() => { w.sm.render(); w.sm.render(); }).not.toThrow();
    expect(registry.stats().frame).toBe(f + 2);
    expect(registry.isBatched(gone)).toBe(false);
    expect(gone.layers.mask).toBe(1);
    expect(registry.isBatched(kept)).toBe(true);
    expect(registry.isBatched(later)).toBe(true);
    expect(registry.stats().textureLayers).toBe(2);
  });

  it('a root re-attached before the next idle pass keeps its entry; one re-attached after the release registers again on the next draw', () => {
    const { w, registry, gone, goneRoot, roots } = drawnOnceThenDeleted();
    // Re-attached in time: nothing to release.
    w.sm.scene.add(goneRoot);
    expect(registry.sweepDetached(3_000_000)).toBe(0);
    expect(registry.isBatched(gone)).toBe(true);
    // Detached again, released, then re-attached and listed: the next draw batches it afresh.
    goneRoot.removeFromParent();
    expect(registry.sweepDetached(3_000_000 + DETACHED_SWEEP_MS)).toBe(1);
    expect(registry.isBatched(gone)).toBe(false);
    expect(gone.layers.mask).toBe(1);
    w.sm.scene.add(goneRoot);
    roots.push({ mesh: goneRoot as THREE.Object3D });
    w.sm.render();
    expect(registry.isBatched(gone)).toBe(true);
    expect(gone.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
  });
});

// ---- the real draw --------------------------------------------------------------------------------------------------

function worldRig() {
  const { renderer, stub } = createStubRenderer(64, 64);
  const sm = new SceneManager({ clearColor: 0x87ceeb, fogColor: 0x87ceeb, fogNear: 300, fogFar: 1800 });
  sm.renderer = renderer;
  sm.resize(64, 64);
  sm.scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
  sm.camera.position.set(0, 2, 10);
  sm.camera.lookAt(0, 0, 0);
  sm.camera.updateMatrixWorld(true);
  const drawn: THREE.Object3D[] = [];
  const orig = renderer.renderBufferDirect.bind(renderer);
  renderer.renderBufferDirect = ((...a: Parameters<typeof orig>) => { drawn.push(a[4]); return orig(...a); }) as typeof orig;
  return { renderer, stub, sm, drawn };
}

describe('object batch: the draw', () => {
  it('draws the BatchedMesh and not the proxy; with the batch off the part draws itself', () => {
    const w = worldRig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 20), 16, 16)));
    const root = new THREE.Group(); root.add(mesh); w.sm.scene.add(root);
    const sources = [{ mesh: root as THREE.Object3D }];
    w.sm.render();
    expect(w.drawn.includes(mesh)).toBe(true); // no registry installed: today's draw
    w.drawn.length = 0;
    const registry = track(installObjectBatch(w.sm, () => sources));
    w.sm.render();
    expect(registry.isBatched(mesh)).toBe(true);
    expect(w.drawn.includes(mesh)).toBe(false);
    expect(w.drawn.some((o) => (o as THREE.BatchedMesh).isBatchedMesh)).toBe(true);
    // Inactive (an indoor view): the part draws itself again, the batch draws nothing.
    w.drawn.length = 0;
    (w.sm as unknown as { indoorView: unknown }).indoorView = {};
    w.sm.render();
    expect(w.drawn.includes(mesh)).toBe(true);
    expect(w.drawn.some((o) => (o as THREE.BatchedMesh).isBatchedMesh)).toBe(false);
  });

  it('SYNC: the hook runs before the draw and the instance matrix is the part world matrix of the frame it is drawn in', () => {
    const w = worldRig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 21), 16, 16)));
    const root = new THREE.Group(); root.add(mesh); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    root.position.set(1, 2, 3);
    w.sm.render();
    const inst = registry.instanceOf(mesh)!;
    const read = (): THREE.Matrix4 => inst.batch.getMatrixAt(inst.id, new THREE.Matrix4());
    // The instance matrix is stored as float32.
    const same = (a: THREE.Matrix4, b: THREE.Matrix4): void => { for (let i = 0; i < 16; i++) expect(a.elements[i]).toBeCloseTo(b.elements[i], 5); };
    same(read(), mesh.matrixWorld);
    // The part moves (animation, a walking NPC): the next draw carries the new matrix, not last frame's.
    root.position.set(-4, 0.5, 7);
    root.rotateY(0.7);
    w.sm.render();
    expect(mesh.matrixWorld.elements[12]).toBeCloseTo(-4, 5);
    same(read(), mesh.matrixWorld);
    // Not drawn when the world is hidden (skipDraw): no hook, no sync.
    expect(registry.frameNumber).toBe(2);
  });

  it('the program the batch material compiles carries the retail patches and the array fetch', () => {
    const w = worldRig();
    const sources: string[] = [];
    (w.stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sources.push(src); };
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 22), 16, 16)));
    const root = new THREE.Group(); root.add(mesh); w.sm.scene.add(root);
    track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    w.sm.render();
    const vertex = sources.find((s) => s.includes('USE_BATCHING') && s.includes('acLayerTex') && s.includes('vAcLayer = texelFetch'));
    const fragment = sources.find((s) => s.includes('acMapArray') && s.includes('vec3( vMapUv, vAcLayer )'));
    expect(vertex).toBeTruthy();
    expect(fragment).toBeTruthy();
    // The retail lighting patch (sum in the vertex stage) and the sampler bias are in the same programs.
    expect(vertex).toContain('vAcLight');
    expect(fragment).toContain('acMipBias');
    expect(fragment).not.toContain('texture2D( map, vMapUv');
  });

  it('patches throw when an anchor is gone instead of drawing black', () => {
    expect(() => patchBatchVertex('void main() {}')).toThrow(/anchors/);
    expect(() => patchBatchFragment('void main() {}')).toThrow(/anchor/);
  });
});

// ---- picking, shadows, clones ---------------------------------------------------------------------------------------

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

describe('object batch: proxies stay reachable', () => {
  it('ServerObjectManager.pickAtScreenPos hits a part a batch draws (the layer the camera drops, the ray keeps)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 23), 16, 16)));
    const root = new THREE.Group(); root.add(mesh);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (som as any).buildMesh = () => root;
    som.createObject(createData(0x50000001));
    const scene = new THREE.Scene(); scene.add(root); root.updateMatrixWorld(true);
    const registry = track(new ObjectBatchRegistry({ scene, roots: () => som.getAllObjects().values(), isActive: () => true }));
    registry.beginFrame();
    expect(registry.isBatched(mesh)).toBe(true);
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
    // A stock raycaster (layer 0) cannot see the proxy: that is the exclusion the camera relies on.
    expect(ray.intersectObject(root, true)).toHaveLength(0);
    const pick = som.pickAtScreenPos(ray);
    expect(pick).not.toBeNull();
    expect(pick!.obj.guid).toBe(0x50000001);
    expect(pick!.distance).toBeCloseTo(4.5, 5);
  });

  it('the world camera does not render a proxy and the layer can be enabled on a camera', () => {
    const cam = new THREE.PerspectiveCamera();
    const proxy = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 24), 16, 16)));
    proxy.layers.mask = 1 << OBJECT_BATCH_PROXY_LAYER;
    expect(proxy.layers.test(cam.layers)).toBe(false);
    const mask = cam.layers.mask;
    enableProxyLayer(cam);
    expect(proxy.layers.test(cam.layers)).toBe(true);
    cam.layers.mask = mask;
    expect(proxy.layers.test(cam.layers)).toBe(false);
  });

  it('a clone of a proxied tree (the examine figure) is back on layer 0, the original untouched', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 25), 16, 16)));
    const root = addObject(r, [mesh]);
    frame(r);
    expect(mesh.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
    const copy = cloneForExamine(root, { restoreDormantParts: () => {} } as never);
    const cm = copy.children[0].children[0] as THREE.Mesh;
    expect(cm.layers.mask).toBe(1);
    expect(mesh.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
    const tree = root.clone(true);
    restoreProxyLayers(tree);
    expect((tree.children[0].children[0] as THREE.Mesh).layers.mask).toBe(1);
  });
});

// ---- the flag -------------------------------------------------------------------------------------------------------

describe('object batch: the flag', () => {
  const inputs = { search: '', dreamWeave: true, urlOverrides: true, dreamWeaveDefault: OBJECT_BATCH_DREAMWEAVE_DEFAULT };
  it('is on by default in the DreamWeave edition, off upstream unless ?objbatch=1 where URL overrides are honoured, and ?objbatch=0 turns it off', () => {
    expect(OBJECT_BATCH_DREAMWEAVE_DEFAULT).toBe(true);
    expect(perfSwitchOn('objbatch', inputs)).toBe(true);
    expect(perfSwitchOn('objbatch', { ...inputs, dreamWeave: false })).toBe(false);
    expect(perfSwitchOn('objbatch', { ...inputs, search: '?objbatch=1' })).toBe(true);
    expect(perfSwitchOn('objbatch', { ...inputs, search: '?objbatch=1', urlOverrides: false })).toBe(true);
    expect(perfSwitchOn('objbatch', { ...inputs, search: '?objbatch=0', urlOverrides: false })).toBe(false);
    expect(perfSwitchOn('objbatch', { ...inputs, search: '?objbatch=1', dreamWeave: false, urlOverrides: false })).toBe(false);
    expect(perfSwitchOn('objbatch', { ...inputs, search: '?objbatch=1', dreamWeave: false })).toBe(true);
    expect(perfSwitchOn('objbatch', { ...inputs, search: '?objbatch=0' })).toBe(false);
    expect(objectBatchOn()).toBe(false);
  });

  it('a SceneManager nobody installed it on has no hook, and a draw puts nothing on the proxy layer', () => {
    const w = worldRig();
    expect(w.sm.preDrawHook).toBeNull();
    expect(w.sm.idleHook).toBeNull();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 26), 16, 16)));
    w.sm.scene.add(mesh);
    w.sm.render();
    expect(w.drawn.includes(mesh)).toBe(true);
    expect(mesh.layers.mask).toBe(1);
    expect(w.sm.scene.children.some((c) => (c as THREE.BatchedMesh).isBatchedMesh)).toBe(false);
  });

  it('an inactive registry never touches a part', () => {
    const r = rig();
    r.active.on = false;
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 27), 16, 16)));
    addObject(r, [mesh]);
    for (let i = 0; i < 3; i++) frame(r);
    expect(mesh.layers.mask).toBe(1);
    expect(r.registry.batchClasses.size).toBe(0);
    expect(r.scene.children.some((c) => (c as THREE.BatchedMesh).isBatchedMesh)).toBe(false);
  });
});

describe('object batch: texture arrays', () => {
  it('a layer is exactly the source image, refcounted by image, and freed layers are reused', () => {
    const tex = dataTexture(image(8, 8, 1), 8, 8);
    const g = new TextureArrayGroup('k', tex, 8, 8);
    const a = image(8, 8, 2), b = image(8, 8, 3);
    const la = g.acquire(a)!, la2 = g.acquire(a)!, lb = g.acquire(b)!;
    expect(la2).toBe(la);
    expect(lb.index).not.toBe(la.index);
    expect(Array.from(g.layerBytes(la.index))).toEqual(Array.from(a));
    g.release(la);
    expect(g.layerCount).toBe(2);
    g.release(la);
    expect(g.layerCount).toBe(1);
    const lc = g.acquire(image(8, 8, 4))!;
    expect(lc.index).toBe(la.index);
    expect(g.uniform.value.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(g.uniform.value.minFilter).toBe(tex.minFilter);
    expect(g.uniform.value.generateMipmaps).toBe(true);
    expect(() => g.acquire(new Uint8Array(3))).toThrow(/expected 256/);
  });
});

// ---- review round: F1 shadow adoption, F2 freeing, F3 budgets, F4 suspend, F6 trimming, F7 failure, F8 flag off -----------

describe('object batch: the BatchedMesh is never a shadow caster (F1)', () => {
  const ENV = { playerRoot: () => null, serverObjects: () => [] };
  it('flagScene + resolveCasters over a scene with a live batch: the proxy casts, the BatchedMesh does not, and flagScene counts only the proxy', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 30), 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    const bm = [...r.registry.batchClasses.values()][0].mesh;
    expect(flagScene(r.scene)).toBe(1); // the BatchedMesh is skipped by flagCaster
    resolveCasters(r.scene, ENV);
    expect(mesh.castShadow).toBe(true);
    expect(bm.castShadow).toBe(false);
  });

  it('a stray castShadow write cannot stick, and a shadow-pass call (no scene) never writes this frame\'s matrices', () => {
    // Count what reaches three's own BatchedMesh.onBeforeRender (its per-instance cull and sort): a shadow call must not.
    const proto = THREE.BatchedMesh.prototype as unknown as { onBeforeRender: (...a: unknown[]) => unknown };
    const realBefore = proto.onBeforeRender;
    let reached = 0;
    proto.onBeforeRender = function (this: unknown, ...a: unknown[]) { reached++; return realBefore.apply(this, a); };
    try { shadowCallCases(); } finally { proto.onBeforeRender = realBefore; }
    function shadowCallCases(): void {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 31), 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    const cls = [...r.registry.batchClasses.values()][0];
    cls.mesh.castShadow = true;
    expect(cls.mesh.castShadow).toBe(false);
    const cam = new THREE.PerspectiveCamera();
    const call = (scene: THREE.Scene | null): void => (cls.mesh.onBeforeRender as unknown as (...a: unknown[]) => void)({}, scene, cam, cls.mesh.geometry, cls.material, null);
    call(null); // what BatchedMesh.onBeforeShadow passes
    expect(cls.syncedFrame).toBe(-1);
    reached = 0;
    cls.mesh.onBeforeShadow({} as never, r.scene, cam, cam, cls.mesh.geometry, cls.material, null as never);
    expect(cls.syncedFrame).toBe(-1);
    expect(reached).toBe(0); // the batch's shadow hook does nothing at all
    call(r.scene);
    expect(cls.syncedFrame).toBe(r.registry.frameNumber);
    expect(reached).toBe(1);
    }
  });
});

describe('object batch: classes and arrays are freed (F2)', () => {
  it('three sampler flips (a new group each) leave exactly one live array and one class once the empties age out', () => {
    const r = rig();
    const tex = dataTexture(image(16, 16, 32), 16, 16);
    const mesh = new THREE.Mesh(box(), sharedLambert(tex));
    addObject(r, [mesh]);
    frame(r);
    for (const an of [4, 8, 16]) { tex.anisotropy = an; tex.needsUpdate = true; frame(r); }
    expect(r.registry.stats()).toMatchObject({ classes: 4, textureArrays: 4 }); // the old ones wait for a returning part
    for (let i = 0; i < EMPTY_CLASS_FRAMES + 2; i++) frame(r);
    expect(r.registry.stats()).toMatchObject({ classes: 1, textureArrays: 1, textureLayers: 1, batched: 1 });
    expect(r.scene.children.filter((c) => (c as THREE.BatchedMesh).isBatchedMesh)).toHaveLength(1);
    expect(r.registry.isBatched(mesh)).toBe(true);
  });

  it('a class that is empty only briefly is kept for the part that comes back', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 33), 16, 16)));
    addObject(r, [mesh]);
    frame(r);
    const cls = [...r.registry.batchClasses.values()][0];
    ownMeshMaterials(mesh);
    for (let i = 0; i < 10; i++) frame(r);
    releaseOwnedCopies(mesh);
    frame(r);
    expect([...r.registry.batchClasses.values()][0]).toBe(cls);
  });
});

describe('object batch: byte budget and layer uploads (F3)', () => {
  it('a layer over MAX_GROUP_BYTES is refused with its own reason; layers per array follow the byte budget', () => {
    expect(maxLayersFor(8, 8)).toBe(MAX_LAYERS);
    expect(maxLayersFor(1024, 1024)).toBe(Math.floor(MAX_GROUP_BYTES / (1024 * 1024 * 4)));
    expect(maxLayersFor(4096, 4096)).toBe(0);
    const big = dataTexture(new Uint8Array(4096 * 4096 * 4), 4096, 4096);
    expect(textureVerdict(big).reason).toBe('texture-too-large');
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(big));
    addObject(r, [mesh]);
    frame(r);
    expect(r.registry.reasonOf(mesh)).toBe('texture-too-large');
    expect(mesh.layers.mask).toBe(1);
    expect(r.registry.stats().textureArrays).toBe(0);
  });

  it('the start capacity is sized by bytes: a 1024x1024 array holds exactly its budget of layers and refuses the next image', () => {
    const cap = maxLayersFor(1024, 1024);
    const g = new TextureArrayGroup('k', dataTexture(image(2, 2, 1), 2, 2), 1024, 1024);
    expect(g.capacityLayers).toBe(Math.min(16, cap));
    const one = new Uint8Array(1024 * 1024 * 4);
    const recs = [];
    for (let i = 0; i < cap; i++) { const d = one.slice(); d[0] = i; recs.push(g.acquire(d)); }
    expect(recs.every((x) => x !== null)).toBe(true);
    expect(g.capacityLayers).toBe(cap);
    const over = one.slice(); over[0] = 250;
    expect(g.acquire(over)).toBeNull();
  });

  it('a new layer in an array already on the GPU queues that one layer; a grow uploads whole; the stub GL sees depth-1 texSubImage3D', () => {
    const g = new TextureArrayGroup('k', dataTexture(image(2, 2, 1), 2, 2), 8, 8);
    const a = g.acquire(image(8, 8, 1))!;
    expect(g.uniform.value.layerUpdates.size).toBe(0); // first upload is whole
    g.uniform.value.onUpdate!(g.uniform.value); // three calls this after uploading
    const b = g.acquire(image(8, 8, 2))!;
    expect([...g.uniform.value.layerUpdates]).toEqual([b.index]);
    expect(a.index).not.toBe(b.index);
    for (let i = 0; i < 20; i++) g.acquire(image(8, 8, 10 + i)); // past 16: grows
    expect(g.uniform.value.layerUpdates.size).toBe(0); // the new texture uploads whole
    // On a real renderer: draw, add a second image, draw: the second upload is one layer.
    const w = worldRig();
    const calls: number[][] = [];
    const glx = w.stub.gl as unknown as Record<string, unknown>;
    for (const fn of ['texSubImage3D', 'texImage3D', 'texStorage3D']) glx[fn] = (...a: number[]) => { calls.push([fn === 'texSubImage3D' ? 1 : 0, ...a.slice(0, 8)]); };
    const m1 = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 40), 16, 16)));
    const root = new THREE.Group(); root.add(m1); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    w.sm.render();
    // The stub reports no active uniforms, so the draw binds no texture: upload the array the way a bound draw would.
    const arrayOf = (): THREE.DataArrayTexture => [...registry.batchClasses.values()][0].group!.uniform.value;
    w.renderer.initTexture(arrayOf());
    expect(calls.length).toBeGreaterThan(0);
    calls.length = 0;
    const m2 = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 41), 16, 16)));
    root.add(m2);
    w.sm.render();
    w.renderer.initTexture(arrayOf());
    expect(calls.length).toBe(1);
    expect(calls[0][8]).toBe(1); // depth (index 0 is the call kind)
    expect(calls[0][5]).toBe(1); // z offset: the second layer
  });
});

describe('object batch: indoor view suspends instead of rebuilding (F4)', () => {
  it('off/on keeps registrations and instance ids, restores the world layer meanwhile, and does no rebuild', () => {
    const r = rig();
    const a = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 50), 16, 16)));
    const b = new THREE.Mesh(box(2), sharedLambert(dataTexture(image(16, 16, 51), 16, 16)));
    addObject(r, [a, b]);
    frame(r);
    const before = [r.registry.instanceOf(a)!, r.registry.instanceOf(b)!];
    const statsBefore = r.registry.stats();
    r.active.on = false;
    frame(r);
    expect([a.layers.mask, b.layers.mask]).toEqual([1, 1]);
    expect([...r.registry.batchClasses.values()].every((c) => !c.mesh.visible)).toBe(true);
    expect(r.registry.stats().batched).toBe(statsBefore.batched);
    r.active.on = true;
    frame(r);
    const after = [r.registry.instanceOf(a)!, r.registry.instanceOf(b)!];
    expect(after.map((x) => x.id)).toEqual(before.map((x) => x.id));
    expect(after.map((x) => x.layer)).toEqual(before.map((x) => x.layer));
    expect([a.layers.mask, b.layers.mask]).toEqual([1 << OBJECT_BATCH_PROXY_LAYER, 1 << OBJECT_BATCH_PROXY_LAYER]);
    expect(r.registry.stats()).toMatchObject({ batched: statsBefore.batched, geometries: statsBefore.geometries, textureLayers: statsBefore.textureLayers, classes: statsBefore.classes });
    expect([...r.registry.batchClasses.values()].every((c) => c.mesh.visible)).toBe(true);
  });

  it('a part ejected while suspended stays out when the batch resumes', () => {
    const r = rig();
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 52), 16, 16)));
    addObject(r, [mesh, new THREE.Mesh(box(), mesh.material)]);
    frame(r);
    r.active.on = false; frame(r);
    ownMeshMaterials(mesh);
    r.active.on = true; frame(r);
    expect(r.registry.isBatched(mesh)).toBe(false);
    expect(mesh.layers.mask).toBe(1);
  });

  it('a new batch class is handed to the prewarm hook once (its program compiles before its first draw)', () => {
    const scene = new THREE.Scene();
    const roots: Array<{ mesh: THREE.Object3D }> = [];
    const warmed: THREE.Object3D[] = [];
    const registry = track(new ObjectBatchRegistry({ scene, roots: () => roots, isActive: () => true, prewarm: (o) => { warmed.push(o); } }));
    const root = new THREE.Group();
    root.add(new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 53), 16, 16))), new THREE.Mesh(box(2), sharedLambert(dataTexture(image(16, 16, 54), 16, 16))));
    scene.add(root); roots.push({ mesh: root });
    registry.beginFrame(); registry.beginFrame();
    expect(warmed).toHaveLength(1);
    expect(warmed[0]).toBe([...registry.batchClasses.values()][0].mesh);
  });

  it('installObjectBatch compiles each new class through the renderer (compileAsync with the scene for lights)', () => {
    const w = worldRig();
    const compiled: unknown[][] = [];
    (w.renderer as unknown as { compileAsync: (...a: unknown[]) => Promise<void> }).compileAsync = (...a) => { compiled.push(a); return Promise.resolve(); };
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 55), 16, 16)));
    const root = new THREE.Group(); root.add(mesh); w.sm.scene.add(root);
    const registry = track(installObjectBatch(w.sm, () => [{ mesh: root as THREE.Object3D }]));
    w.sm.render();
    expect(compiled).toHaveLength(1);
    expect(compiled[0][0]).toBe([...registry.batchClasses.values()][0].mesh);
    expect(compiled[0][2]).toBe(w.sm.scene);
  });
});

describe('object batch: geometry trimming (F6)', () => {
  it('each sub-mesh of one GfxObj puts only the vertices its index references in the batch', () => {
    // Two surfaces over one 8-vertex array: surface A uses vertices 0-3, surface B uses 4-7.
    const pos = new Float32Array(8 * 3).map((_, i) => i), nor = new Float32Array(8 * 3).fill(1), uv = new Float32Array(8 * 2).map((_, i) => i / 16);
    const sub = (idx: number[]): THREE.BufferGeometry => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      g.setIndex(new THREE.BufferAttribute(new Uint16Array(idx), 1));
      return g;
    };
    const r = rig();
    const mat = sharedLambert(dataTexture(image(16, 16, 60), 16, 16));
    const a = new THREE.Mesh(sub([0, 1, 2, 0, 2, 3]), mat), b = new THREE.Mesh(sub([4, 5, 6, 4, 6, 7]), mat);
    addObject(r, [a, b]);
    frame(r);
    for (const m of [a, b]) {
      const inst = r.registry.instanceOf(m)!;
      expect(inst.batch.getGeometryRangeAt(inst.batch.getGeometryIdAt(inst.id))!.vertexCount).toBe(4);
    }
    // The trimmed copy holds the same vertices, index remapped.
    const t = trimmedGeometry(b.geometry);
    expect(Array.from(t.index!.array)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(Array.from(t.attributes.position.array.slice(0, 3))).toEqual([12, 13, 14]);
    expect(Array.from(t.attributes.uv.array.slice(0, 2))).toEqual([8 / 16, 9 / 16]);
    // A geometry that already uses every vertex is not copied.
    expect(trimmedGeometry(box())).not.toBe(null);
    const whole = box();
    expect(trimmedGeometry(whole)).toBe(whole);
  });
});

describe('object batch: failure containment (F7)', () => {
  it('a failure whose release also throws marks the registry failed, returns, and puts every part back on the world layer', () => {
    const scene = new THREE.Scene();
    const roots: Array<{ mesh: THREE.Object3D }> = [];
    let boom = false;
    const registry = track(new ObjectBatchRegistry({ scene, roots: () => { if (boom) throw new Error('walk'); return roots; }, isActive: () => true }));
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 61), 16, 16)));
    const root = new THREE.Group(); root.add(mesh); scene.add(root); roots.push({ mesh: root });
    registry.beginFrame();
    expect(mesh.layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
    const cls = [...registry.batchClasses.values()][0];
    const realDelete = cls.mesh.deleteInstance;
    cls.mesh.deleteInstance = () => { throw new Error('release'); };
    const errors = console.error; console.error = () => {};
    try { boom = true; expect(() => registry.beginFrame()).not.toThrow(); } finally { console.error = errors; cls.mesh.deleteInstance = realDelete; }
    expect(registry.isFailed).toBe(true);
    expect(mesh.layers.mask).toBe(1);
    expect(() => registry.beginFrame()).not.toThrow(); // stays off
  });
});

describe('object batch: nothing runs with the flag off (F8)', () => {
  it('with no registry alive the proxy layer is not in use and its three call sites do nothing', () => {
    expect(proxyLayerInUse()).toBe(false);
    const raycaster = new THREE.Raycaster();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
    som.pickAtScreenPos(raycaster);
    expect(raycaster.layers.mask).toBe(1);
    // A clone is not traversed: a mask the tree carries is left as it is.
    const m = new THREE.Mesh(box());
    m.layers.mask = 1 << OBJECT_BATCH_PROXY_LAYER;
    const g = new THREE.Group(); g.add(m);
    const copy = cloneForExamine(g, { restoreDormantParts: () => {} } as never);
    expect((copy.children[0] as THREE.Mesh).layers.mask).toBe(1 << OBJECT_BATCH_PROXY_LAYER);
  });

  it('a registry alive turns them on, and disposing it turns them off again', () => {
    const r = rig();
    expect(proxyLayerInUse()).toBe(true);
    r.registry.dispose();
    r.registry.dispose();
    expect(proxyLayerInUse()).toBe(false);
  });
});

describe('object batch: registry-wide array budget and a safe dispose', () => {
  it('a new array that would take the registry past MAX_REGISTRY_ARRAY_BYTES is refused with its reason; arrays already made keep working', () => {
    const per = 12 * 1024 * 1024 * 4; // a 1024x1024 array's start capacity: 12 layers (the per-array budget)
    expect(MAX_REGISTRY_ARRAY_BYTES).toBe(128 * 1024 * 1024);
    expect(per * 2).toBeLessThanOrEqual(MAX_REGISTRY_ARRAY_BYTES);
    expect(per * 3).toBeGreaterThan(MAX_REGISTRY_ARRAY_BYTES);
    const r = rig();
    const big = (seed: number, wrap: THREE.Wrapping): THREE.Mesh => {
      const t = dataTexture(new Uint8Array(1024 * 1024 * 4).fill(seed), 1024, 1024);
      t.wrapS = t.wrapT = wrap; // a different wrap is a different texture group, so a different array
      return new THREE.Mesh(box(), sharedLambert(t));
    };
    const a = big(1, THREE.RepeatWrapping), b = big(2, THREE.ClampToEdgeWrapping), c = big(3, THREE.MirroredRepeatWrapping);
    addObject(r, [a, b, c]);
    frame(r);
    // Parts are met in tree-stack order, so which one is refused is not the point: two arrays fit, the third group does not.
    const parts = [a, b, c];
    const refused = parts.filter((m) => r.registry.reasonOf(m) === 'array-budget');
    expect(refused).toHaveLength(1);
    expect(parts.filter((m) => r.registry.isBatched(m))).toHaveLength(2);
    expect(refused[0].layers.mask).toBe(1);
    expect(r.registry.stats().textureArrays).toBe(2);
  });

  it('dispose() after a failed registry whose releases throw does not throw, and leaves the proxy layer unused and every part on the world layer', () => {
    const scene = new THREE.Scene();
    const roots: Array<{ mesh: THREE.Object3D }> = [];
    let boom = false;
    const registry = new ObjectBatchRegistry({ scene, roots: () => { if (boom) throw new Error('walk'); return roots; }, isActive: () => true });
    const mesh = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 70), 16, 16)));
    const root = new THREE.Group(); root.add(mesh); scene.add(root); roots.push({ mesh: root });
    registry.beginFrame();
    const cls = [...registry.batchClasses.values()][0];
    cls.mesh.deleteInstance = () => { throw new Error('release'); };
    cls.material.dispose = () => { throw new Error('material'); };
    const errors = console.error; console.error = () => {};
    try { boom = true; registry.beginFrame(); } finally { console.error = errors; }
    expect(registry.isFailed).toBe(true);
    expect(() => registry.dispose()).not.toThrow();
    expect(proxyLayerInUse()).toBe(false);
    expect(mesh.layers.mask).toBe(1);
    expect(registry.batchClasses.size).toBe(0);
  });
});

describe('object batch: a root suppressed off screen (dreamweave/perf/offscreenObjects.ts)', () => {
  /** Camera at 1.5 m looking along `dir` (z sign). */
  const camera = (dir: number): THREE.PerspectiveCamera => {
    const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
    cam.position.set(0, 1.5, 0);
    cam.lookAt(0, 1.5, dir);
    cam.updateMatrixWorld();
    return cam;
  };

  it('a root that was offscreen-suppressed at its last draw and is then deleted is released by the idle sweep (the flag does not keep it)', () => {
    setOffscreenObjectsOverride(true);
    try {
      const r = rig();
      installHiddenSubtreeMatrixSkip(r.scene);
      const a = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 61), 16, 16)));
      const b = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 62), 16, 16)));
      const behind = addObject(r, [a], new THREE.Vector3(0, 0, 10));
      const ahead = addObject(r, [b], new THREE.Vector3(0, 0, -10));
      const list = r.roots.map((x) => ({ mesh: x.mesh, itemType: 0x10 }));
      const off = new OffscreenObjects({ scene: r.scene, objects: () => list, hooks: { setVisibleQuiet, refreshSubtree } });
      const step = (cam: THREE.PerspectiveCamera): void => { off.decide(cam); off.draw(cam, false, () => { r.registry.beginFrame(); }); };
      step(camera(1)); step(camera(-1));
      expect(isOffscreenSuppressed(behind)).toBe(true);
      expect(r.registry.isBatched(a)).toBe(true);
      // Deleted while suppressed (the flag is only cleared by the next drawn frame's decide, which a no-draw page never runs).
      behind.removeFromParent();
      r.roots.splice(r.roots.findIndex((x) => x.mesh === behind), 1);
      expect(isOffscreenSuppressed(behind)).toBe(true);
      expect(r.registry.sweepDetached(4_000_000)).toBe(1);
      expect(r.registry.isBatched(a)).toBe(false);
      expect(a.layers.mask).toBe(1);
      expect(r.registry.isBatched(b)).toBe(true);
      expect(ahead.parent).toBe(r.scene);
    } finally { setOffscreenObjectsOverride(null); }
  });

  it('keeps its parts registered however long it is off screen: turning back re-registers nothing; a real hide still releases', () => {
    setOffscreenObjectsOverride(true);
    try {
      const r = rig();
      installHiddenSubtreeMatrixSkip(r.scene);
      const a = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 1), 16, 16)));
      const b = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 2), 16, 16)));
      const behind = addObject(r, [a], new THREE.Vector3(0, 0, 10));
      const hiddenForGood = addObject(r, [b], new THREE.Vector3(0, 0, -10));
      const list = r.roots.map((x) => ({ mesh: x.mesh, itemType: 0x10 }));
      const off = new OffscreenObjects({ scene: r.scene, objects: () => list, hooks: { setVisibleQuiet, refreshSubtree } });
      const step = (cam: THREE.PerspectiveCamera): void => { off.decide(cam); off.draw(cam, false, () => { r.registry.beginFrame(); }); };
      // Both drawn first (camera toward +z sees `behind`; -z sees the other): both registered.
      step(camera(1)); step(camera(-1));
      expect(r.registry.isBatched(a)).toBe(true);
      expect(r.registry.isBatched(b)).toBe(true);
      const instA = r.registry.instanceOf(a)!;
      const idA = instA.id, batchA = instA.batch;
      // Face -z for well past the release age: `behind` is suppressed every frame; `hiddenForGood` is hidden by the game.
      hiddenForGood.visible = false;
      for (let f = 0; f < RELEASE_AFTER_UNSEEN_FRAMES + 30; f++) {
        step(camera(-1));
        expect(isOffscreenSuppressed(behind)).toBe(true);
        expect(r.registry.isBatched(a), `frame ${f}`).toBe(true);
        expect(batchA.getVisibleAt(idA)).toBe(false); // hidden while off screen, never drawn at a stale pose
      }
      expect(r.registry.isBatched(b)).toBe(false); // the ordinary release still runs
      // Turn back: the same instance shows again, no new registration.
      step(camera(1));
      expect(isOffscreenSuppressed(behind)).toBe(false);
      const back = r.registry.instanceOf(a)!;
      expect(back.id).toBe(idA);
      expect(back.batch).toBe(batchA);
      expect(batchA.getVisibleAt(idA)).toBe(true);
    } finally {
      setOffscreenObjectsOverride(null);
    }
  });
  it('a part detached from a root that stays suppressed is released as usual; the parts still under it stay registered', () => {
    setOffscreenObjectsOverride(true);
    try {
      const r = rig();
      installHiddenSubtreeMatrixSkip(r.scene);
      const a = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 1), 16, 16)));
      const b = new THREE.Mesh(box(), sharedLambert(dataTexture(image(16, 16, 2), 16, 16)));
      const behind = addObject(r, [a, b], new THREE.Vector3(0, 0, 10));
      const list = r.roots.map((x) => ({ mesh: x.mesh, itemType: 0x10 }));
      const off = new OffscreenObjects({ scene: r.scene, objects: () => list, hooks: { setVisibleQuiet, refreshSubtree } });
      const step = (cam: THREE.PerspectiveCamera): void => { off.decide(cam); off.draw(cam, false, () => { r.registry.beginFrame(); }); };
      step(camera(1));
      expect(r.registry.isBatched(a)).toBe(true);
      expect(r.registry.isBatched(b)).toBe(true);
      step(camera(-1));
      expect(isOffscreenSuppressed(behind)).toBe(true);
      // A part node removed from the root while it is off screen (an elided part, a replaced held item).
      b.parent!.remove(b);
      for (let f = 0; f < RELEASE_AFTER_UNSEEN_FRAMES + 30; f++) step(camera(-1));
      expect(isOffscreenSuppressed(behind)).toBe(true);
      expect(r.registry.isBatched(b)).toBe(false);
      expect(r.registry.isBatched(a)).toBe(true);
    } finally {
      setOffscreenObjectsOverride(null);
    }
  });
});
