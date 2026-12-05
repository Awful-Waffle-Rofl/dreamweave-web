/**
 * Retail-lit sky materials and the day-dome pivot as SkyboxRenderer builds them, shared by the sunset tests.
 * Copied from tests/verify-dreamweave-gfx-skydetail.ts (which keeps its own copy and must stay unedited).
 */
import * as THREE from 'three';
import { applyRetailLighting } from '../../packages/renderer/src/models/RetailLighting.js';

export type SkyMat = THREE.MeshLambertMaterial & { map: THREE.DataTexture };

/** A retail-lit sky material as SkyboxRenderer builds one (CustomBlending SRC_ALPHA / ONE for an arc; NormalBlending for the base dome). */
export function skyMaterial(map: THREE.DataTexture, opts: { base?: boolean; additive?: boolean } = {}): SkyMat {
  const m = new THREE.MeshLambertMaterial({
    map, transparent: false, depthWrite: false, depthTest: false,
    ...(opts.base ? { blending: THREE.NormalBlending } : {
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor,
    }),
  });
  applyRetailLighting(m, 'sky');
  m.userData.skyDatAdditive = opts.additive === true;
  return m as SkyMat;
}

export function dataTex(w: number, h: number, data = new Uint8Array(w * h * 4)): THREE.DataTexture {
  const t = new THREE.DataTexture(data, w, h);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** The base-dome pivot (userData.skyBase) holding two dome meshes with their own materials. */
export function domePivot(gfxId: number): { pivot: THREE.Group; mats: SkyMat[] } {
  const pivot = new THREE.Group();
  pivot.userData.skyBase = true;
  pivot.userData.skyGfxId = gfxId;
  const gfx = new THREE.Group();
  const mats = [skyMaterial(dataTex(64, 128), { base: true }), skyMaterial(dataTex(128, 128), { base: true })];
  for (const m of mats) gfx.add(new THREE.Mesh(new THREE.BufferGeometry(), m));
  pivot.add(gfx);
  return { pivot, mats };
}
