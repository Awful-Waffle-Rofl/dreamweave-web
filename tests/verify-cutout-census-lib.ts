import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { classifyMesh, newTotals, summarize, tally } from '../tools/lib/cutout-census-lib';
import { CLIP_LIST_RENDER_ORDER } from '../packages/renderer/src/models/MaterialFactory';
import { CLIP_LIST_KEY, CULL_NONE_DEFINE, applyRetailLighting } from '../packages/renderer/src/models/RetailLighting';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership';

function geom(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(9), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2));
  g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));
  return g;
}

/** A shared object-kind clip-list cut-out material, as the factory hands one out (surfaceMaterialState: ONE / INVSRCALPHA, a map). */
function cutoutMaterial(): THREE.MeshLambertMaterial {
  const map = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
  const m = applyRetailLighting(new THREE.MeshLambertMaterial({ map, transparent: true, alphaTest: 0.392, depthWrite: true }), 'object');
  m.blending = THREE.CustomBlending; m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor; m.blendEquation = THREE.AddEquation;
  m.userData[CLIP_LIST_KEY] = true;
  return markSharedMaterial(m);
}

function meshOf(m: THREE.Material): THREE.Mesh {
  const mesh = new THREE.Mesh(geom(), m);
  mesh.renderOrder = CLIP_LIST_RENDER_ORDER;
  return mesh;
}

describe('cutout census classifier', () => {
  it('puts parts sharing one material and geometry signature in one class, a second material in another', () => {
    const a = cutoutMaterial(), b = cutoutMaterial();
    const t = newTotals();
    for (const m of [a, a, a, b]) tally(t, classifyMesh(meshOf(m)));
    expect(t.byCategory['cutout-candidate']).toBe(4);
    const s = summarize(t.candidateClasses);
    expect(s.classes).toBe(2);
    expect(s.instances).toBe(4);
    expect(s.drawsRemoved).toBe(2);
  });

  it('refuses an owned copy, a wrong render order, CULL_NONE and a non-indexed geometry, each with its reason', () => {
    const owned = applyRetailLighting(new THREE.MeshLambertMaterial({ transparent: true, alphaTest: 0.392 }), 'object');
    owned.userData[CLIP_LIST_KEY] = true;
    expect(classifyMesh(meshOf(owned)).reason).toBe('unshared-material');

    const shared = cutoutMaterial();
    const wrongOrder = meshOf(shared);
    wrongOrder.renderOrder = 0;
    expect(classifyMesh(wrongOrder).reason).toBe('clip-render-order');

    const cullNone = cutoutMaterial();
    (cullNone as THREE.Material & { defines?: Record<string, unknown> }).defines = { [CULL_NONE_DEFINE]: '' };
    expect(classifyMesh(meshOf(cullNone)).reason).toBe('cull-none');

    const flat = meshOf(cutoutMaterial());
    flat.geometry.setIndex(null);
    const c = classifyMesh(flat);
    expect(c.category).toBe('cutout-refused');
    expect(c.reason).toBe('geometry-attributes');

    // A Translucent clip-map surface (SRCALPHA / INVSRCALPHA, no alpha test) is order-dependent: never a candidate.
    const translucent = cutoutMaterial();
    translucent.blending = THREE.NormalBlending;
    expect(classifyMesh(meshOf(translucent)).reason).toBe('clip-blend');
  });

  it('files a shared opaque Lambert without a map as opaque-no-map, and a transparent non-clip part apart', () => {
    const plain = markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial(), 'object'));
    const mesh = new THREE.Mesh(geom(), plain);
    expect(classifyMesh(mesh).category).toBe('opaque-no-map');
    const glass = markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ transparent: true }), 'object'));
    expect(classifyMesh(new THREE.Mesh(geom(), glass)).category).toBe('other-transparent');
  });
});
