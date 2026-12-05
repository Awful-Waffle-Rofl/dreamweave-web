/**
 * Sunset glow on the cloud layers (effect `sunset`, with `clouds` on). The cloud patch (clouds/shader.ts) carries the glow
 * branch; this file only writes its four uniforms into the per-material objects `cloudUniformsOf` hands out for a material's
 * whole life, so the values reach the program whatever the order of the two frame hooks.
 *
 * `s` is S x the override factor WITHOUT the weather factor: an overcast day keeps its colour in the clouds while the dome
 * takes the weather-dimmed S. Noon, a sealed viewer and a finished environs override give exactly 0 (the branch is skipped).
 */
import type * as THREE from 'three';
import { cloudMaterials, cloudUniformsOf } from '../clouds/index.js';
import type { SunsetColours } from './model.js';

// Hoisted callbacks (no closure per call); the state they read is set by the call that uses them.
let liveMats: readonly THREE.Material[] = [];
const zeroGlow = (m: THREE.Material): void => { cloudUniformsOf(m).dwCloudGlowS.value = 0; };
const stale: THREE.Material[] = [];
const dropIfGone = (m: THREE.Material): void => { if (!liveMats.includes(m)) stale.push(m); };

/**
 * Writes the glow into every cloud material of the sky group and remembers it in `touched`; returns how many were written.
 * The tints are display-space bytes (the dome and disc apply them after the encode); the cloud term multiplies the
 * linear diffuse colour BEFORE colorspace_fragment, so they are written converted to linear.
 */
export function writeCloudGlow(group: THREE.Object3D | null, s: number, az: THREE.Vector3, cols: SunsetColours, touched: Set<THREE.Material>): number {
  const mats = cloudMaterials(group);
  for (let i = 0; i < mats.length; i++) {
    const u = cloudUniformsOf(mats[i]);
    u.dwCloudGlowS.value = s;
    if (s > 0) {
      u.dwCloudGlowAz.value.copy(az);
      u.dwCloudGlow.value.copy(cols.tint).convertSRGBToLinear();
      u.dwCloudUpper.value.copy(cols.upperTint).convertSRGBToLinear();
    }
    touched.add(mats[i]);
  }
  // A day-group rebuild leaves the old materials behind: zero and forget those no longer in the group.
  if (touched.size > mats.length) {
    liveMats = mats;
    stale.length = 0;
    touched.forEach(dropIfGone);
    for (let i = 0; i < stale.length; i++) { zeroGlow(stale[i]); touched.delete(stale[i]); }
    stale.length = 0;
    liveMats = [];
  }
  return mats.length;
}

/** Zeroes the glow on every material written so far (retail cloud detail exactly) and forgets them. */
export function clearCloudGlow(touched: Set<THREE.Material>): void {
  if (touched.size === 0) return;
  touched.forEach(zeroGlow);
  touched.clear();
}
