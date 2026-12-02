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
// ---- BEGIN track 1M (High mirror) imports ----
import { WATER_DEBUG_INFO } from './contract.js';
import { createMirrorUniforms, installWaterMirror } from './mirror.js';
// ---- END track 1M imports ----

export const installWater: GfxFeatureInstaller = (rt) => {
  // Step 0: nothing yet.

  // ---- BEGIN track 1M: the High mirror (plan 3.4) ----
  // Merge notes for the orchestrator: bind `uniforms` to the patch's dwWaMirror / dwWaMirrorMat / dwWaMirrorH /
  // dwWaMirrorOn singletons (MirrorUniformSink), `summaries` to the field's per-block WaterBlockSummary list, and fold
  // the report below into the patch's `water` debug report as its `mirror` key (two `water` reports would throw).
  // The mirror's frame hook `waterMirror` registers here, after the patch's `water` hook, so its before runs after
  // the field drain and uniform writes, and its after runs first.
  const mirror = installWaterMirror(rt, { uniforms: createMirrorUniforms(), summaries: () => [] }).mirror;
  rt.debugInfo(WATER_DEBUG_INFO, () => ({ mirror: mirror.report() }));
  // ---- END track 1M ----
};
