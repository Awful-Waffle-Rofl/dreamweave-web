/**
 * H2 (acgl2 M5): the object batch leaves out the roots acgl2 draws (`skipRoot`) and puts back the ones acgl2 then did not draw (`revealSkipped`).
 * Pinned against the real registry on a real scene: an instance of a skipped root is hidden, an un-skipped one shown, a revealed one shown in the SAME frame,
 * a root kept stays hidden, and a skipped root's parts stay registered past RELEASE_AFTER_UNSEEN_FRAMES (re-registering a crowd is the cost the skip must not pay).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.ts';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.ts';
import { ObjectBatchRegistry, RELEASE_AFTER_UNSEEN_FRAMES } from '../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.ts';
import { ARM_SPECS, armSpec, chunkTaskJs } from './../tools/lib/acgl2-ab-lib.ts';

const made: ObjectBatchRegistry[] = [];
afterEach(() => { while (made.length) made.pop()!.dispose(); });

function material(): THREE.MeshLambertMaterial {
  const tex = new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(200), 16, 16, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace; tex.needsUpdate = true;
  const m = new THREE.MeshLambertMaterial({ map: tex });
  applyRetailLighting(m, 'object');
  return markSharedMaterial(m);
}

function rig(skip: (root: THREE.Object3D) => boolean, active: () => boolean = () => true) {
  const scene = new THREE.Scene();
  const roots: Array<{ mesh: THREE.Object3D }> = [];
  const registry = new ObjectBatchRegistry({ scene, roots: () => roots, isActive: active, skipRoot: skip });
  made.push(registry);
  const mat = material();
  const add = (): { root: THREE.Group; mesh: THREE.Mesh } => {
    const g = new THREE.BoxGeometry(1, 1, 1); g.clearGroups();
    const mesh = new THREE.Mesh(g, mat);
    const root = new THREE.Group(); const part = new THREE.Group(); part.add(mesh); root.add(part); scene.add(root);
    roots.push({ mesh: root }); root.updateMatrixWorld(true);
    return { root, mesh };
  };
  const shown = (m: THREE.Mesh): boolean => { const i = registry.instanceOf(m)!; return i.batch.getVisibleAt(i.id); };
  return { registry, add, shown };
}

describe('object batch: skipRoot / revealSkipped (acgl2detach)', () => {
  it('a skipped root is left out of the walk; revealing it puts its parts back the same frame; a kept root stays out', () => {
    const skipSet = new Set<THREE.Object3D>();
    const r = rig((root) => skipSet.has(root));
    const a = r.add(), b = r.add(), c = r.add();
    r.registry.beginFrame();
    expect([r.shown(a.mesh), r.shown(b.mesh), r.shown(c.mesh)]).toEqual([true, true, true]); // nothing skipped yet: the walk registers all
    skipSet.add(a.root); skipSet.add(b.root);
    r.registry.beginFrame();
    expect([r.shown(a.mesh), r.shown(b.mesh), r.shown(c.mesh)]).toEqual([false, false, true]);
    r.registry.revealSkipped((root) => root === a.root); // acgl2 kept a, did not draw b
    expect([r.shown(a.mesh), r.shown(b.mesh), r.shown(c.mesh)]).toEqual([false, true, true]);
    r.registry.revealSkipped(() => false); // a second reveal reveals what is left
    expect(r.shown(a.mesh)).toBe(true);
    r.registry.revealSkipped(() => false); // and a third has nothing to do
    expect(r.shown(c.mesh)).toBe(true);
  });
  it('a skipped root keeps its parts registered past the release age, and shows them again the frame it is no longer skipped', () => {
    let skip = true;
    const r = rig(() => skip);
    const a = r.add();
    r.registry.beginFrame();
    expect(r.registry.isBatched(a.mesh)).toBe(false); // skipped from the first frame: never registered, nothing to show
    skip = false;
    r.registry.beginFrame();
    expect(r.registry.isBatched(a.mesh)).toBe(true);
    skip = true;
    for (let i = 0; i < RELEASE_AFTER_UNSEEN_FRAMES + 20; i++) r.registry.beginFrame();
    expect(r.registry.isBatched(a.mesh)).toBe(true); // still registered (hidden), not released
    expect(r.shown(a.mesh)).toBe(false);
    skip = false;
    r.registry.beginFrame();
    expect(r.shown(a.mesh)).toBe(true);
  });
  it('while the batch is suspended (indoor view) a reveal puts nothing back: parts keep the mask they drew with and nothing gets registered', () => {
    let on = true;
    const r = rig(() => true, () => on);
    const a = r.add();
    const original = a.mesh.layers.mask;
    r.registry.beginFrame(); // outdoors: A is skipped (never registered)
    expect(r.registry.isBatched(a.mesh)).toBe(false);
    on = false;
    r.registry.beginFrame(); // indoors: the walk does not run, the skipped list is last frame's
    r.registry.revealSkipped(() => false);
    expect(a.mesh.layers.mask).toBe(original);
    expect(r.registry.isBatched(a.mesh)).toBe(false);
    on = true;
    r.registry.beginFrame(); // back outdoors: the walk is normal again
    r.registry.revealSkipped(() => false);
    expect(r.registry.isBatched(a.mesh)).toBe(true);
    expect(r.shown(a.mesh)).toBe(true);
  });
  it('skipOpen false leaves skipRoot unasked (nothing skipped); true asks it per root', () => {
    let open = false, asked = 0;
    const scene = new THREE.Scene();
    const mat = material();
    const g = new THREE.BoxGeometry(1, 1, 1); g.clearGroups();
    const mesh = new THREE.Mesh(g, mat); const root = new THREE.Group(); const part = new THREE.Group(); part.add(mesh); root.add(part); scene.add(root); root.updateMatrixWorld(true);
    const registry = new ObjectBatchRegistry({ scene, roots: () => [{ mesh: root }], isActive: () => true, skipRoot: () => { asked++; return true; }, skipOpen: () => open });
    made.push(registry);
    registry.beginFrame();
    expect(asked).toBe(0);
    expect(registry.isBatched(mesh)).toBe(true);
    open = true;
    registry.beginFrame();
    expect(asked).toBe(1);
  });
  it('with no skipRoot the walk is the old one (every root walked)', () => {
    const scene = new THREE.Scene();
    const roots: Array<{ mesh: THREE.Object3D }> = [];
    const registry = new ObjectBatchRegistry({ scene, roots: () => roots, isActive: () => true });
    made.push(registry);
    registry.revealSkipped(() => false); // nothing skipped: a no-op
    expect(registry.stats().batched).toBe(0);
  });
});

describe('acgl2-ab arm acgl2-detach', () => {
  it('is the only arm that sets knobs.objects.detach, and every other arm restores it false', () => {
    expect(ARM_SPECS.filter((a) => a.detach === true).map((a) => a.name)).toEqual(['acgl2-detach']);
    expect(armSpec('acgl2-detach')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false });
    expect(chunkTaskJs('acgl2-detach', 2, 3)).toContain('detach = true');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('detach = false');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('objects.detach = false');
    expect(ARM_SPECS.filter((a) => a.batchSkip === true).map((a) => a.name)).toEqual(['acgl2-batchskip']);
    expect(ARM_SPECS.filter((a) => a.batchSkip === false).map((a) => a.name)).toEqual(['acgl2-nobatchskip']);
    expect(chunkTaskJs('acgl2-batchskip', 2, 3)).toContain('batchSkip = true');
    expect(chunkTaskJs('acgl2-nobatchskip', 2, 3)).toContain('batchSkip = false');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('batchSkip = null'); // every other arm leaves the host's default alone
  });
});
