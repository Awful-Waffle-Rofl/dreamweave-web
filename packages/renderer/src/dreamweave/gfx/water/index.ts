/**
 * Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High): the installer, registered LAST in
 * GFX_FEATURES (install.ts) so its frame hook runs after every other phase.
 *
 * One frame hook (`water`), one debug switch (`waterProbe`) and one debug report (`water`). Track 1S (below, delimited)
 * installs the patch: it patches the recorded water materials by the CHOSEN effects and writes the shared uniforms by
 * the effects in force (water/materials.ts, water/uniforms.ts). Track 1M adds the mirror after the patch's `before`
 * (it reads the uniforms the patch has just written), against water/contract.ts and the seam
 * (GfxRuntime.shader.retailOnly, GfxWorldEnv's reflectable sources, water/registry.ts).
 *
 * The field (track 1F) reaches the patch through water/uniforms.ts setWaterFieldSource; without one the patch samples
 * dummies (no depth tint, no flow, no foam).
 */
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { WATER_DEBUG_INFO, WATER_DEBUG_PROBE, WATER_HOOK_ID } from './contract.js';
import { createWaterPatchFeature, type WaterPatchFeature } from './materials.js';

/** Build the installer; `onCreated` hands tests the patch feature. */
export function createWaterInstaller(onCreated?: (f: { patch: WaterPatchFeature }) => void): GfxFeatureInstaller {
  return (rt) => {
    // ---------------------------------------------------------------- 1S: patch lifecycle and shared uniforms
    const patch = createWaterPatchFeature();
    rt.onEffects((e: Readonly<GfxEffects>, _env, chosen) => patch.onEffects(e, chosen));
    rt.debugSwitch(WATER_DEBUG_PROBE, (on) => patch.setProbe(on));
    const patchBefore = (ctx: GfxFrameContext): void => patch.before(ctx);
    const patchInfo = (): Record<string, unknown> => patch.info();
    // ---------------------------------------------------------------- end 1S

    rt.pipeline.addFrameHook({
      id: WATER_HOOK_ID,
      before: (ctx) => {
        patchBefore(ctx);
      },
    });
    rt.debugInfo(WATER_DEBUG_INFO, () => ({ ...patchInfo() }));
    onCreated?.({ patch });
  };
}

export const installWater: GfxFeatureInstaller = createWaterInstaller();
