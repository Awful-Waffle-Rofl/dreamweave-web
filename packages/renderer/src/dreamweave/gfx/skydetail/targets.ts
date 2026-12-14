/**
 * The sky objects skydetail acts on that are still three's: the day dome's materials, found by scanning the sky group (a structural read: nothing here builds or changes a three object).
 * The sun and the moons are not here any more (C4-sk layer 1): they are not three meshes, and skydetail reads them from the sky disc record (`@ac/world-geom/records/skyDisc`). The rest of the
 * sky objects are still three's until the later layers of the sky port; this is the one place that knows the dome's tag.
 */
import type * as THREE from 'three';
import { SKY_SUN_GFX_ID } from '@ac/world-geom/records/skyDisc.js';

/** The sun's GfxObj: rebuilt ("S3 Rebuilt + crisp", sunBake.ts), size unchanged. */
export const SUN_GFX_ID = SKY_SUN_GFX_ID;
/** Apparent size of the moons relative to retail. */
export const MOON_SCALE = 1.5;

export type MapMaterial = THREE.Material & { map: THREE.Texture | null };

export interface SkyTargets { domes: MapMaterial[] }

const EMPTY: SkyTargets = Object.freeze({ domes: Object.freeze([]) as unknown as MapMaterial[] });
const scanCache = new WeakMap<THREE.Object3D, { children: THREE.Object3D[]; targets: SkyTargets }>();

function sameChildren(a: readonly THREE.Object3D[], b: readonly THREE.Object3D[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function materialsOf(o: THREE.Object3D): THREE.Material[] {
  const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  if (!mat || !(o as THREE.Mesh).isMesh) return [];
  return Array.isArray(mat) ? mat : [mat];
}

/**
 * The dome materials (meshes under pivots tagged skyBase, with a map). Scanned once per sky build; every other call returns the cached result without allocating.
 */
export function skyDetailTargets(group: THREE.Object3D | null | undefined): SkyTargets {
  if (!group) return EMPTY;
  const hit = scanCache.get(group);
  if (hit && sameChildren(hit.children, group.children)) return hit.targets;
  const domes: MapMaterial[] = [];
  for (const pivot of group.children) {
    if (pivot.userData.skyBase !== true) continue;
    pivot.traverse((o) => {
      for (const m of materialsOf(o)) if ((m as MapMaterial).map && !domes.includes(m as MapMaterial)) domes.push(m as MapMaterial);
    });
  }
  const targets: SkyTargets = { domes };
  scanCache.set(group, { children: [...group.children], targets });
  return targets;
}
