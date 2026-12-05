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

/** Writes the glow into every cloud material of the sky group and remembers it in `touched`; returns how many were written. */
export function writeCloudGlow(group: THREE.Object3D | null, s: number, az: THREE.Vector3, cols: SunsetColours, touched: Set<THREE.Material>): number {
  const mats = cloudMaterials(group);
  for (let i = 0; i < mats.length; i++) {
    const u = cloudUniformsOf(mats[i]);
    u.dwCloudGlowS.value = s;
    if (s > 0) {
      u.dwCloudGlowAz.value.copy(az);
      u.dwCloudGlow.value.copy(cols.tint);
      u.dwCloudUpper.value.copy(cols.upperTint);
    }
    touched.add(mats[i]);
  }
  return mats.length;
}

/** Zeroes the glow on every material written so far (retail cloud detail exactly) and forgets them. */
export function clearCloudGlow(touched: Set<THREE.Material>): void {
  touched.forEach((m) => { cloudUniformsOf(m).dwCloudGlowS.value = 0; });
  touched.clear();
}
