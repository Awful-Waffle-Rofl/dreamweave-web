/**
 * The two helpers the sun-shadow caster hook (../shadows/casters.ts clipShadowHook) reads to keep a clip-map caster's
 * retail alpha ref. The alpha-to-coverage installer and its per-draw sync were removed with the three.js draw
 * (acgl2 draws the frame; the `foliage` effect is not wired).
 */
import type * as THREE from 'three';

/**
 * The alpha test a shadow depth material should use for `source`. three's caster renderer replaces the ref with a fixed
 * 0.5 for an alpha-to-coverage material (WebGLShadowMap getDepthMaterial); the retail refs are 100/255 and 200/255,
 * so without this the foliage shadow cut-out would move. Returns null when three left the source's own ref.
 */
export function shadowAlphaTestFor(source: THREE.Material | null | undefined): number | null {
  if (!source || source.alphaToCoverage !== true) return null;
  return source.alphaTest;
}

/** The material a mesh draws for `group` (three's shadow hook passes the group, or null for a single material). */
export function groupMaterial(object: THREE.Object3D, group: { materialIndex?: number } | null | undefined): THREE.Material | null {
  const mat = (object as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  if (!mat) return null;
  if (Array.isArray(mat)) return group && group.materialIndex !== undefined ? mat[group.materialIndex] ?? null : null;
  return mat;
}
