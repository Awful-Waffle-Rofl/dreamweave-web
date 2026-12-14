/**
 * The sky objects skydetail acts on, found by scanning the sky group (a structural read: nothing here builds or changes a three object). The sky objects themselves are still three's
 * until the rest of the sky port; this is the one place that knows their tags.
 */
import type * as THREE from 'three';
import { MOON_BAKE_PARAMS, type MoonBakeParams } from './moonBake.js';

/** The sun's GfxObj: rebuilt ("S3 Rebuilt + crisp", sunBake.ts), size unchanged. */
export const SUN_GFX_ID = 0x01001348;
/** Apparent size of the moons relative to retail. */
export const MOON_SCALE = 1.5;

export type MapMaterial = THREE.Material & { map: THREE.Texture | null };

/** A moon found under the sky group: its disc sub-mesh (the one whose surface is not DAT-additive). */
export interface SkyMoon { gfxId: number; params: MoonBakeParams; disc: THREE.Mesh }
/** The sun found under the sky group: its textured sub-mesh. */
export interface SkySun { gfxId: number; mesh: THREE.Mesh }
export interface SkyTargets { domes: MapMaterial[]; moons: SkyMoon[]; suns: SkySun[] }

const EMPTY: SkyTargets = Object.freeze({
  domes: Object.freeze([]) as unknown as MapMaterial[], moons: Object.freeze([]) as unknown as SkyMoon[], suns: Object.freeze([]) as unknown as SkySun[],
});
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
 * The dome materials (meshes under pivots tagged skyBase, with a map) and the moons (pivots whose skyGfxId has bake
 * parameters; the disc is the sub-mesh whose surface is not DAT-additive, `skyDatAdditive`) and the sun (the pivot
 * whose skyGfxId is SUN_GFX_ID; its textured sub-mesh). Scanned once per sky build; every other call returns the
 * cached result without allocating.
 */
export function materialOf(m: THREE.Mesh): MapMaterial | undefined {
  if (!m.isMesh) return undefined;
  const mat = m.material as THREE.Material | THREE.Material[] | undefined;
  return (Array.isArray(mat) ? mat[0] : mat) as MapMaterial | undefined; // no array built: this runs every frame
}

export function skyDetailTargets(group: THREE.Object3D | null | undefined): SkyTargets {
  if (!group) return EMPTY;
  const hit = scanCache.get(group);
  if (hit && sameChildren(hit.children, group.children)) return hit.targets;
  const domes: MapMaterial[] = [];
  const moons: SkyMoon[] = [];
  const suns: SkySun[] = [];
  for (const pivot of group.children) {
    if (pivot.userData.skyBase === true) {
      pivot.traverse((o) => {
        for (const m of materialsOf(o)) if ((m as MapMaterial).map && !domes.includes(m as MapMaterial)) domes.push(m as MapMaterial);
      });
      continue;
    }
    const gfxId = pivot.userData.skyGfxId;
    if (gfxId === SUN_GFX_ID) {
      let mesh: THREE.Mesh | null = null;
      pivot.traverse((o) => { if (!mesh && (o as THREE.Mesh).isMesh && (materialsOf(o)[0] as MapMaterial | undefined)?.map) mesh = o as THREE.Mesh; });
      if (mesh) suns.push({ gfxId, mesh });
      continue;
    }
    const params = typeof gfxId === 'number' ? MOON_BAKE_PARAMS[gfxId] : undefined;
    if (!params) continue;
    const meshes: THREE.Mesh[] = [];
    pivot.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
    const disc = meshes.find((me) => {
      const m = materialsOf(me)[0] as MapMaterial | undefined;
      return !!m && !!m.map && m.userData.skyDatAdditive !== true;
    });
    if (!disc) continue;
    moons.push({ gfxId, params, disc });
  }
  const targets: SkyTargets = { domes, moons, suns };
  scanCache.set(group, { children: [...group.children], targets });
  return targets;
}

