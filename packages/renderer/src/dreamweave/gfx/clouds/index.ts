/**
 * Enhanced Graphics: cloud detail (effect `clouds`, on from Low). Registers through the GfxRuntime only: one frame hook and one debug report (`clouds`).
 *
 * The retail cloud layers (sky objects that scroll their texture and are not weather; SkyboxRenderer tags their pivots `userData.skyCloud`) keep their retail material, colour, coverage
 * and lighting: nothing here patches a material any more. acgl2 draws the sky, and draws the detail (smooth B-spline sampling, noise-eroded edges, a faint forward scatter toward the sun)
 * itself; this feature only decides, per frame, WHETHER and with what, and writes that into the three-free record `@ac/world-geom/records/skyClouds.js` for the acgl2 host adapter
 * (dreamweave/acgl2/skyCloudAdopter.ts) to read.
 *
 * - before (the frame hook's before phase): reads the cloud materials of the sky group (scanned once per sky build). The detail is ON (`record.on`) while the effect is wanted, at least
 *   one cloud material exists whose layer is not fogged (the server fog override fogs the material: retail hides those layers under the override, the Veil stands down the same way),
 *   and the viewer is not in a sealed interior. Then it writes the noise drift (by the sky's own cloud clock, so freezeTimeOfDay pins it), the sun as a WORLD direction and its strength
 *   (the sun's height times 5, clamped to 0..1), and, once, the noise bytes. Otherwise it clears the record (the layers draw plain).
 * - Effects without `clouds` (NO_EFFECTS on the way back to Classic, and an override turning it off): the record is cleared.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import type * as THREE from 'three';
import { clearSkyCloudsRecord, setSkyCloudsNoise, skyClouds, type SkyCloudsRecord } from '@ac/world-geom/records/skyClouds.js';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { buildCloudNoise, CLOUD_NOISE_SIZE } from './noise.js';

export const CLOUDS_HOOK_ID = 'clouds';
export const CLOUDS_DEBUG_INFO = 'clouds';
/** Noise drift, noise-texture units per second of the sky's cloud clock (the noise is sampled at 8x the cloud uv). */
export const CLOUD_NOISE_DRIFT: readonly [number, number] = [0.011, 0.007];

export interface CloudsFeature {
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
}

type CloudMaterial = THREE.Material & { map: THREE.Texture };

/** The last scan of a sky group: its children then, and the cloud materials found under them. */
const scanCache = new WeakMap<THREE.Object3D, { children: THREE.Object3D[]; mats: CloudMaterial[] }>();

function sameChildren(a: readonly THREE.Object3D[], b: readonly THREE.Object3D[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const EMPTY: readonly CloudMaterial[] = Object.freeze([]);

/**
 * The cloud-layer materials under the sky group: meshes under pivots tagged skyCloud, with a map. Scanned once per
 * sky build (SkyboxRenderer makes a new group, or new children, on a day-group change); every other call returns the
 * cached list without allocating.
 */
export function cloudMaterials(group: THREE.Object3D | null | undefined): readonly CloudMaterial[] {
  if (!group) return EMPTY;
  const hit = scanCache.get(group);
  if (hit && sameChildren(hit.children, group.children)) return hit.mats;
  const mats: CloudMaterial[] = [];
  for (const pivot of group.children) {
    if (pivot.userData.skyCloud !== true) continue;
    pivot.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat || !(o as THREE.Mesh).isMesh) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        const map = (m as { map?: THREE.Texture | null }).map;
        if (map && !mats.includes(m as CloudMaterial)) mats.push(m as CloudMaterial);
      }
    });
  }
  scanCache.set(group, { children: [...group.children], mats });
  return mats;
}

export function createCloudsInstaller(onCreated?: (f: CloudsFeature) => void, record: SkyCloudsRecord = skyClouds): GfxFeatureInstaller {
  return (rt) => {
    let wanted = false;
    let lastReason = 'off';

    const before = (ctx: GfxFrameContext): void => {
      if (!wanted || !ctx.effects.clouds) { lastReason = 'off'; clearSkyCloudsRecord(record); return; }
      const group = ctx.env.skyObjects();
      const mats = cloudMaterials(group);
      const sealed = ctx.env.sealedInterior();
      // One state for every layer, as the retail sampling flag is per material but the rest is shared: the detail is on while ANY cloud material is not fogged.
      let on = false;
      if (!sealed) for (let i = 0; i < mats.length; i++) if ((mats[i] as { fog?: boolean }).fog !== true) { on = true; break; }
      lastReason = mats.length === 0 ? (group ? 'no-clouds' : 'no-sky') : sealed ? 'sealed' : on ? 'drawn' : 'fogged';
      if (!on) { clearSkyCloudsRecord(record); return; }
      if (record.noise === null) setSkyCloudsNoise(record, CLOUD_NOISE_SIZE, buildCloudNoise());
      // The noise drift by the sky's own cloud clock, and the sun as a WORLD direction: the sky pass turns it into the camera's view space itself.
      const t = ctx.env.cloudTime();
      record.drift[0] = (t * CLOUD_NOISE_DRIFT[0]) % 1;
      record.drift[1] = (t * CLOUD_NOISE_DRIFT[1]) % 1;
      const sun = ctx.env.sun();
      let sx = 0, sy = 1, sz = 0, strength = 0;
      if (sun) {
        sx = sun.position.x - sun.target.position.x; sy = sun.position.y - sun.target.position.y; sz = sun.position.z - sun.target.position.z;
        const len = Math.sqrt(sx * sx + sy * sy + sz * sz);
        if (len > 0) { sx /= len; sy /= len; sz /= len; }
        strength = Math.min(1, Math.max(0, sy * 5));
      }
      record.sunDir[0] = sx; record.sunDir[1] = sy; record.sunDir[2] = sz;
      record.strength = strength;
      record.on = true;
    };

    rt.pipeline.addFrameHook({ id: CLOUDS_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.clouds;
      if (!e.clouds) clearSkyCloudsRecord(record);
    });
    rt.debugInfo(CLOUDS_DEBUG_INFO, () => ({ wanted, lastReason, on: record.on, noiseVersion: record.noiseVersion }));

    onCreated?.({
      get wanted() { return wanted; },
    });
  };
}

export const installClouds: GfxFeatureInstaller = createCloudsInstaller();
