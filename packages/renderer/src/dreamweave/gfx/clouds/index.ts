/**
 * Enhanced Graphics: cloud detail (effect `clouds`, on from Low). Registers through the GfxRuntime only: one frame
 * hook, one debug switch (`cloudsProbe`, for gfx-ab) and one debug report (`clouds`).
 *
 * The retail cloud layers (sky objects that scroll their texture and are not weather; SkyboxRenderer tags their pivots
 * `userData.skyCloud`) keep their retail material, colour, coverage and lighting. While `clouds` is on, each of their
 * materials gets a second onBeforeCompile on top of its own (shader.ts: smooth B-spline sampling, noise-eroded edges,
 * a faint forward scatter toward the sun) and its cloned map gets the device's maximum anisotropy. Nothing else in the
 * sky is touched: the aniso effect's boost reaches only the textures registered with TextureSamplerPrefs, and these
 * per-layer clones are not.
 *
 * - before: finds the cloud materials in the sky group every frame. A material it has not seen is patched (the day
 *   group rebuild in SkyboxRenderer makes new ones; they are patched on their first frame), and one that left the
 *   group is restored and forgotten. Per material, `dwCloudOn` is 0 (the retail sampling line) while the viewer is in a
 *   sealed interior or the server fog override fogs the material (retail hides those layers under the override; the
 *   Veil stands down the same way), so neither rule needs a recompile.
 * - Effects without `clouds` (NO_EFFECTS on the way back to Classic, and an override turning it off): every patched
 *   material gets its own onBeforeCompile, customProgramCacheKey and map anisotropy back exactly, recompiles, and the
 *   noise texture is disposed.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { createCloudNoiseTexture } from './noise.js';
import { patchCloudFragment } from './shader.js';

export const CLOUDS_HOOK_ID = 'clouds';
/** gfx-ab `fx:clouds-probe`: every fragment of a patched cloud layer draws flat magenta (alpha kept). */
export const CLOUDS_DEBUG_PROBE = 'cloudsProbe';
export const CLOUDS_DEBUG_INFO = 'clouds';
/** Program cache key suffix of a patched material. */
export const CLOUDS_CACHE_KEY = '|dwClouds';
/** Noise drift, noise-texture units per second (the noise is sampled at 8x the cloud uv). */
export const CLOUD_NOISE_DRIFT: readonly [number, number] = [0.011, 0.007];

type CompileHook = THREE.Material['onBeforeCompile'];
type KeyFn = THREE.Material['customProgramCacheKey'];

/** What a patched material had before, restored exactly when the effect goes off. */
interface Patched {
  material: THREE.Material & { map?: THREE.Texture | null; fog?: boolean };
  onBeforeCompile: CompileHook;
  ownCompile: boolean;
  customProgramCacheKey: KeyFn;
  ownKey: boolean;
  map: THREE.Texture | null;
  anisotropy: number;
  on: { value: number };
  texel: { value: THREE.Vector4 };
  seen: number;
}

export interface CloudsFeature {
  /** Patched materials now. */
  readonly patched: ReadonlyArray<THREE.Material>;
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
}

export interface CloudsInstallerDeps {
  /** Seconds, for the noise drift (default performance.now). */
  now(): number;
}

const DEFAULT_DEPS: CloudsInstallerDeps = {
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000,
};

/** The cloud-layer materials under the sky group: meshes under pivots tagged skyCloud, with a map. */
export function cloudMaterials(group: THREE.Object3D | null | undefined): Array<THREE.Material & { map: THREE.Texture }> {
  const out: Array<THREE.Material & { map: THREE.Texture }> = [];
  if (!group) return out;
  for (const pivot of group.children) {
    if (pivot.userData.skyCloud !== true) continue;
    pivot.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat || !(o as THREE.Mesh).isMesh) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        const map = (m as { map?: THREE.Texture | null }).map;
        if (map && !out.includes(m as THREE.Material & { map: THREE.Texture })) out.push(m as THREE.Material & { map: THREE.Texture });
      }
    });
  }
  return out;
}

export function createCloudsInstaller(partial: Partial<CloudsInstallerDeps> = {}, onCreated?: (f: CloudsFeature) => void): GfxFeatureInstaller {
  const deps: CloudsInstallerDeps = { ...DEFAULT_DEPS, ...partial };
  return (rt) => {
    let wanted = false;
    let frame = 0;
    let lastError: string | null = null;
    let lastReason = 'off';
    let maxAniso = 1;
    const patched = new Map<THREE.Material, Patched>();
    let noise: THREE.DataTexture | null = null;
    // Shared by every patched program (the per-material ones live in Patched).
    const shared = {
      dwCloudProbe: { value: 0 },
      dwCloudNoise: { value: null as THREE.Texture | null },
      dwCloudDrift: { value: new THREE.Vector2() },
      dwCloudSunDir: { value: new THREE.Vector3(0, 1, 0) },
      dwCloudSun: { value: 0 },
    };
    const tmpDir = new THREE.Vector3();
    const tmpInv = new THREE.Matrix4();

    const restore = (p: Patched): void => {
      const m = p.material;
      if (p.ownCompile) m.onBeforeCompile = p.onBeforeCompile;
      else delete (m as { onBeforeCompile?: CompileHook }).onBeforeCompile;
      if (p.ownKey) m.customProgramCacheKey = p.customProgramCacheKey;
      else delete (m as { customProgramCacheKey?: KeyFn }).customProgramCacheKey;
      if (p.map && p.map.anisotropy !== p.anisotropy) { p.map.anisotropy = p.anisotropy; p.map.needsUpdate = true; }
      m.needsUpdate = true;
    };

    const restoreAll = (): void => {
      for (const p of patched.values()) restore(p);
      patched.clear();
      if (noise) { noise.dispose(); noise = null; }
      shared.dwCloudNoise.value = null;
    };

    const patch = (m: THREE.Material & { map: THREE.Texture }): void => {
      const own = (k: string): boolean => Object.prototype.hasOwnProperty.call(m, k);
      const map = m.map;
      const img = map.image as { width?: number; height?: number } | null;
      const w = img?.width || 256, h = img?.height || 256;
      const p: Patched = {
        material: m, onBeforeCompile: m.onBeforeCompile, ownCompile: own('onBeforeCompile'),
        customProgramCacheKey: m.customProgramCacheKey, ownKey: own('customProgramCacheKey'),
        map, anisotropy: map.anisotropy,
        on: { value: 0 }, texel: { value: new THREE.Vector4(1 / w, 1 / h, w, h) }, seen: frame,
      };
      const prevCompile = p.onBeforeCompile;
      const prevKey = p.customProgramCacheKey;
      m.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
        prevCompile.call(this, shader, renderer);
        try {
          shader.fragmentShader = patchCloudFragment(shader.fragmentShader);
          Object.assign(shader.uniforms, shared, { dwCloudOn: p.on, dwCloudTexel: p.texel });
        } catch (err) {
          // Unpatched means retail: record why and draw the retail program.
          lastError = err instanceof Error ? err.message : String(err);
        }
      };
      m.customProgramCacheKey = function (this: THREE.Material) { return prevKey.call(this) + CLOUDS_CACHE_KEY; };
      m.needsUpdate = true;
      if (maxAniso > map.anisotropy) { map.anisotropy = maxAniso; map.needsUpdate = true; }
      patched.set(m, p);
    };

    const before = (ctx: GfxFrameContext): void => {
      frame++;
      if (!wanted || !ctx.effects.clouds) { lastReason = 'off'; return; }
      const group = ctx.env.skyObjects();
      const mats = cloudMaterials(group);
      if (!noise) { noise = createCloudNoiseTexture(); shared.dwCloudNoise.value = noise; }
      try { maxAniso = Math.max(1, ctx.renderer.capabilities?.getMaxAnisotropy?.() ?? 1); } catch { maxAniso = 1; }
      const sealed = ctx.env.sealedInterior();
      for (const m of mats) {
        let p = patched.get(m);
        if (!p) { patch(m); p = patched.get(m)!; }
        p.seen = frame;
        p.on.value = sealed || (m as { fog?: boolean }).fog === true ? 0 : 1;
      }
      for (const [m, p] of [...patched]) if (p.seen !== frame) { restore(p); patched.delete(m); }
      // Shared uniforms: drift, and the sun in view space (the fragment's vViewPosition frame).
      const t = deps.now();
      shared.dwCloudDrift.value.set((t * CLOUD_NOISE_DRIFT[0]) % 1, (t * CLOUD_NOISE_DRIFT[1]) % 1);
      const sun = ctx.env.sun();
      if (sun) {
        tmpDir.copy(sun.position).sub(sun.target.position);
        if (tmpDir.lengthSq() > 0) tmpDir.normalize();
        shared.dwCloudSun.value = Math.min(1, Math.max(0, tmpDir.y * 5));
        ctx.camera.updateMatrixWorld();
        tmpInv.copy(ctx.camera.matrixWorld).invert();
        shared.dwCloudSunDir.value.copy(tmpDir).transformDirection(tmpInv);
      } else {
        shared.dwCloudSun.value = 0;
      }
      lastReason = mats.length === 0 ? (group ? 'no-clouds' : 'no-sky') : sealed ? 'sealed' : 'drawn';
    };

    rt.pipeline.addFrameHook({ id: CLOUDS_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.clouds;
      if (!e.clouds) restoreAll();
    });
    rt.debugSwitch(CLOUDS_DEBUG_PROBE, (on) => { shared.dwCloudProbe.value = on ? 1 : 0; });
    rt.debugInfo(CLOUDS_DEBUG_INFO, () => ({
      wanted, lastReason, patched: patched.size, error: lastError, maxAnisotropy: maxAniso, probe: shared.dwCloudProbe.value === 1,
    }));

    onCreated?.({
      get patched() { return [...patched.keys()]; },
      get wanted() { return wanted; },
    });
  };
}

export const installClouds: GfxFeatureInstaller = createCloudsInstaller();
