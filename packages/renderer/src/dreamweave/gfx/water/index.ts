/**
 * Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High): the installer, registered LAST in
 * GFX_FEATURES (install.ts) so its frame hook runs after every other phase.
 *
 * Step 0 (the seam): a stub that registers nothing and does nothing, so every preset draws exactly as before. Track 1S
 * replaces the body (patch lifecycle, uniforms, the `water` frame hook and debug report, the `waterProbe` switch) and
 * track 1M adds the mirror, against water/contract.ts and the seam (GfxRuntime.onEffects's `chosen`,
 * GfxRuntime.shader.retailOnly, GfxWorldEnv's terrain, sky and reflectable sources, water/registry.ts).
 */
import type { GfxFeatureInstaller } from '../runtime.js';

export const installWater: GfxFeatureInstaller = () => {
  // Step 0: nothing yet.
};
