/**
 * Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High): the installer, registered LAST in
 * GFX_FEATURES (install.ts) so its frame hook runs after every other phase.
 *
 * One frame hook (`water`), one debug report (`water`) and four debug switches (`waterProbe`, plus the mirror's
 * render-CPU levers `waterMirrorQuarterRes`, `waterMirrorHalfRate`, `waterMirrorTerrainOnly`). The hook's `before`:
 * 1. drains the field (track 1F, water/fieldTexture.ts; at most FIELD_DRAIN_BUDGET_MS per frame);
 * 2. patches late materials and writes the shared uniforms (track 1S, water/materials.ts, water/uniforms.ts), reading
 *    the field through setWaterFieldSource;
 * 3. renders the High mirror (track 1M, water/mirror.ts) into the patch's dwWaMirror* singletons, inside
 *    rt.shader.retailOnly.
 * Its `after` unbinds the mirror (dwWaMirrorOn 0, the dummy bound), so nothing outside the Enhanced frame samples a
 * stale image.
 */
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { WATER_DEBUG_INFO, WATER_DEBUG_PROBE, WATER_HOOK_ID } from './contract.js';
import { createWaterFieldTextures, type WaterFieldTextures } from './fieldTexture.js';
import { createWaterPatchFeature, type WaterPatchFeature } from './materials.js';
import { WATER_MIRROR_QUARTER_SCALE, WaterMirror } from './mirror.js';
import { WATER_MIRROR_SCALE } from './constants.js';
import { setWaterFieldSource, WATER_MIRROR_DUMMY, waterUniforms } from './uniforms.js';

/** The mirror's lever switches (owner ruling, plan section 8: apply in this order when over budget). */
export const WATER_MIRROR_SWITCHES = Object.freeze({
  quarterRes: 'waterMirrorQuarterRes', halfRate: 'waterMirrorHalfRate', terrainOnly: 'waterMirrorTerrainOnly',
} as const);

/** What the installer built, for tests. */
export interface WaterFeature {
  readonly patch: WaterPatchFeature;
  readonly field: WaterFieldTextures;
  readonly mirror: WaterMirror;
}

/** Build the installer; `onCreated` hands tests the three parts. */
export function createWaterInstaller(onCreated?: (f: WaterFeature) => void): GfxFeatureInstaller {
  return (rt) => {
    // ---------------------------------------------------------------- 1F: the field
    // The source reads 1F's getters every frame: a load-radius change reallocates the textures.
    const field = createWaterFieldTextures({ terrainBlocks: () => rt.env().terrainBlocks(), terrainLoadRadius: () => rt.env().terrainLoadRadius() });
    let fieldMs = 0;
    let fieldOn = false;
    const fieldSource = {
      get vertex() { return field.vertexTexture; },
      get cell() { return field.cellTexture; },
      xf: (x: number, z: number) => field.fieldXf(x, z),
    };

    // ---------------------------------------------------------------- 1S: patch lifecycle and shared uniforms
    const patch = createWaterPatchFeature();

    // ---------------------------------------------------------------- 1M: the High mirror
    const mirror = new WaterMirror({
      uniforms: {
        mirror: waterUniforms.dwWaMirror, mirrorMat: waterUniforms.dwWaMirrorMat,
        mirrorH: waterUniforms.dwWaMirrorH, mirrorOn: waterUniforms.dwWaMirrorOn,
      },
      summaries: () => field.summaries(),
      retailOnly: (fn) => rt.shader.retailOnly(fn),
      dummy: WATER_MIRROR_DUMMY,
    });

    rt.onEffects((e: Readonly<GfxEffects>, _env, chosen) => {
      patch.onEffects(e, chosen);
      fieldOn = patch.lifecycle.compiled !== 0;
      setWaterFieldSource(fieldOn ? fieldSource : null);
      if (!fieldOn) mirror.free();
    });

    rt.pipeline.addFrameHook({
      id: WATER_HOOK_ID,
      before: (ctx: GfxFrameContext) => {
        if (fieldOn) {
          const t0 = performance.now();
          field.drain();
          fieldMs = performance.now() - t0;
        }
        patch.before(ctx);
        mirror.before(ctx);
      },
      after: () => mirror.after(),
    });

    rt.debugSwitch(WATER_DEBUG_PROBE, (on) => patch.setProbe(on));
    rt.debugSwitch(WATER_MIRROR_SWITCHES.quarterRes, (on) => { mirror.levers.scale = on ? WATER_MIRROR_QUARTER_SCALE : WATER_MIRROR_SCALE; });
    rt.debugSwitch(WATER_MIRROR_SWITCHES.halfRate, (on) => { mirror.levers.renderEvery = on ? 2 : 1; });
    rt.debugSwitch(WATER_MIRROR_SWITCHES.terrainOnly, (on) => { mirror.levers.buildings = !on; });

    rt.debugInfo(WATER_DEBUG_INFO, () => {
      const p = patch.info();
      return {
        ...p,
        field: { blocks: field.field.blockCount(), queue: field.queued, idle: field.idle, size: field.size, generation: field.generation, lastMs: fieldMs },
        mirror: mirror.report(),
      };
    });
    onCreated?.({ patch, field, mirror });
  };
}

export const installWater: GfxFeatureInstaller = createWaterInstaller();
