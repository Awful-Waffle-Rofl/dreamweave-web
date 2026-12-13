/**
 * Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High): the installer, registered LAST in
 * GFX_FEATURES (install.ts) so its frame hook runs after every other phase.
 *
 * One frame hook (`water`), one debug report (`water`) and five debug switches (`waterProbe`; the mirror's render-CPU
 * levers `waterMirrorQuarterRes`, `waterMirrorFullRate`, `waterMirrorTerrainOnly`; and `waterFieldSync`, which makes a
 * (re)created field ingest every loaded block at once instead of FIELD_DRAIN_BUDGET_MS per frame, so a capture never
 * sees a half-built field: gfx-ab turns it on for every variant. Each off is the shipped behaviour, so a reset to off
 * never changes what players see). The hook's `before`:
 * 1. drains the field (track 1F, water/fieldTexture.ts; at most FIELD_DRAIN_BUDGET_MS per frame);
 * 2. patches late materials and writes the shared uniforms (track 1S, water/materials.ts, water/uniforms.ts), reading
 *    the field through setWaterFieldSource;
 * 3. refreshes the real sky reflection's cube (water/skyCapture.ts; Medium and High, by the ACTIVE level) into the
 *    dwWaSkyCube / dwWaSkyOn singletons;
 * 4. renders the High mirror (track 1M, water/mirror.ts) into the patch's dwWaMirror* singletons, inside
 *    rt.shader.retailOnly.
 * Its `after` turns the sky cube's weight to 0 and unbinds the mirror (dwWaMirrorOn 0, the dummy bound), so nothing
 * outside the Enhanced frame samples a stale image.
 *
 * Sky reflection switches: `waterSkyCapture` (ON as shipped; off = the gradient, no capture), `waterSkyProbe` (the cube's
 * faces clear magenta with nothing drawn, proving the cube reaches the frame) and `waterSkyFullRate` (six faces every
 * frame, for cost measurement), plus the gfx-ab harness switch `waterSkyWallClock` (the refresh schedule on the wall
 * clock, because gfx-ab freezes the cloud clock) and `waterSkySyncCompile` (no compile gate: gfx-ab's synchronous capture
 * task, where no compile can finish).
 *
 * Night look values (numeric, GfxRuntime.debugValue): `waterNightBody`, `waterReflCap`, `waterNightReflBoost`
 * (WATER_NIGHT_VALUES; shipped 0.35 / 0.3 / 0.35, uniforms.ts WATER_NIGHT_DEFAULTS: by day, night weight 0, the
 * look is the one before the night look). Uniforms only, tiers 2 and 3 only.
 *
 * Classic costs nothing: the field textures and the mirror are made on the first compiled level above 0 and disposed
 * when it returns to 0 (Classic, and uninstall, which emits NO_EFFECTS). The sky capture is made only while the COMPILED
 * level is 2 or higher (Low never samples it) and disposed below that. The mirror's lever settings and the sky switches
 * outlive both.
 */
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { WATER_DEBUG_INFO, WATER_DEBUG_PROBE, WATER_HOOK_ID } from './contract.js';
import { createWaterFieldTextures, type WaterFieldTextures, type WaterFieldTexturesOptions } from './fieldTexture.js';
import { createWaterPatchFeature, type WaterPatchFeature } from './materials.js';
import { WATER_MIRROR_LEVERS, WATER_MIRROR_QUARTER_SCALE, WaterMirror, type WaterMirrorLevers } from './mirror.js';
import { WATER_MIRROR_SCALE } from './constants.js';
import { setWaterFieldSource, WATER_MIRROR_DUMMY, waterUniforms } from './uniforms.js';
import { WaterSkyCapture, type WaterSkySwitches } from './skyCapture.js';

/** The mirror's lever switches (owner ruling, plan section 8: apply in this order when over budget). */
export const WATER_MIRROR_SWITCHES = Object.freeze({
  quarterRes: 'waterMirrorQuarterRes', fullRate: 'waterMirrorFullRate', terrainOnly: 'waterMirrorTerrainOnly',
} as const);

/** Debug switch: the moon glint (on as shipped; off = no moon glint, gfx-ab's control for the night rows). */
export const WATER_MOON_GLINT_SWITCH = 'waterMoonGlint';

/** Debug switches of the real sky reflection (water/skyCapture.ts). */
export const WATER_SKY_SWITCHES = Object.freeze({
  capture: 'waterSkyCapture', probe: 'waterSkyProbe', fullRate: 'waterSkyFullRate', wallClock: 'waterSkyWallClock',
  syncCompile: 'waterSkySyncCompile',
} as const);

/**
 * Debug values of the night look (water/contract.ts WATER_NIGHT_UNIFORMS), each clamped to [0, 1] and written straight to
 * its singleton (uniforms only: no program changes). Shipped: uniforms.ts WATER_NIGHT_DEFAULTS.
 */
export const WATER_NIGHT_VALUES = Object.freeze({
  body: 'waterNightBody', cap: 'waterReflCap', boost: 'waterNightReflBoost',
} as const);

/** Debug switch: a (re)created water field drains to idle at once (gfx-ab; off = the shipped per-frame budget). */
export const WATER_FIELD_SYNC_SWITCH = 'waterFieldSync';

/** Test seams for the installer: the field's drain budget and clock (water/fieldTexture.ts). */
export interface WaterInstallerOptions {
  readonly field?: WaterFieldTexturesOptions;
}

/** What the installer built, for tests. The field and the mirror exist only while water is compiled, the sky capture only while it is compiled at 2 or higher. */
export interface WaterFeature {
  readonly patch: WaterPatchFeature;
  readonly field: WaterFieldTextures | null;
  readonly mirror: WaterMirror | null;
  readonly sky: WaterSkyCapture | null;
}

/** Build the installer; `onCreated` hands tests the three parts. */
export function createWaterInstaller(onCreated?: (f: WaterFeature) => void, opts: WaterInstallerOptions = {}): GfxFeatureInstaller {
  return (rt) => {
    // ---------------------------------------------------------------- 1S: patch lifecycle and shared uniforms
    const patch = createWaterPatchFeature();

    // ---------------------------------------------------------------- 1F and 1M: made only while water is compiled
    let field: WaterFieldTextures | null = null;
    let mirror: WaterMirror | null = null;
    let fieldMs = 0;
    /** `waterFieldSync`, and the slowest synchronous drain so far (ms, for the debug report). */
    let fieldSync = false;
    let syncMs = 0;
    const drainAll = (f: WaterFieldTextures): void => {
      const t0 = performance.now();
      f.drainAll();
      syncMs = Math.max(syncMs, performance.now() - t0);
    };
    const levers: WaterMirrorLevers = { ...WATER_MIRROR_LEVERS };
    const setLever = (patchLevers: Partial<WaterMirrorLevers>): void => {
      Object.assign(levers, patchLevers);
      if (mirror) Object.assign(mirror.levers, patchLevers);
    };

    // ---------------------------------------------------------------- the real sky reflection
    let sky: WaterSkyCapture | null = null;
    const skySwitches: WaterSkySwitches = { capture: true, probe: false, fullRate: false, wallClock: false, syncCompile: false };
    const setSky = (p: Partial<WaterSkySwitches>): void => { Object.assign(skySwitches, p); sky?.setSwitches(p); };
    /** Whether any loaded block has water, re-read from the field summaries only when the field changes. */
    let presentKey = NaN;
    let present = false;
    const waterPresent = (): boolean => {
      const f = field;
      if (!f) return false;
      const key = f.generation * 0x100000000 + f.field.version;
      if (key !== presentKey) {
        presentKey = key;
        present = f.summaries().some((b) => b.heights.length > 0);
      }
      return present;
    };
    const createSky = (): void => {
      sky = new WaterSkyCapture({ sink: { cube: waterUniforms.dwWaSkyCube, on: waterUniforms.dwWaSkyOn }, waterPresent });
      sky.setSwitches(skySwitches);
    };
    const destroySky = (): void => {
      sky?.dispose(); // the weight to 0 and the cube unbound before its target goes
      sky = null;
    };

    const create = (): void => {
      // The source reads 1F's getters every frame: a load-radius change reallocates the textures.
      const f = createWaterFieldTextures({ terrainBlocks: () => rt.env().terrainBlocks(), terrainLoadRadius: () => rt.env().terrainLoadRadius() }, opts.field);
      field = f;
      // On a preset switch (outside any frame): so the drain lands in no frame, gfx-ab's timed warm render included.
      if (fieldSync) drainAll(f);
      setWaterFieldSource({
        get vertex() { return f.vertexTexture; },
        get cell() { return f.cellTexture; },
        xf: (x: number, z: number) => f.fieldXf(x, z),
      });
      mirror = new WaterMirror({
        uniforms: {
          mirror: waterUniforms.dwWaMirror, mirrorMat: waterUniforms.dwWaMirrorMat,
          mirrorH: waterUniforms.dwWaMirrorH, mirrorOn: waterUniforms.dwWaMirrorOn,
        },
        summaries: () => f.summaries(),
        retailOnly: (fn) => rt.shader.retailOnly(fn),
        dummy: WATER_MIRROR_DUMMY,
        levers,
        // The visibility gate's terrain: the field's own blocks (every loaded block, land included). The version moves on
        // every block change and on a reallocation (a new WaterField restarts its count).
        terrain: { sampler: () => f.field, version: () => f.generation * 0x100000000 + f.field.version },
      });
    };
    const destroy = (): void => {
      destroySky();
      setWaterFieldSource(null);
      mirror?.dispose(); // frees its target and proxies; the shared dummy (not its own) stays
      mirror = null;
      field?.dispose();
      field = null;
      fieldMs = 0;
      presentKey = NaN;
    };

    rt.onEffects((e: Readonly<GfxEffects>, _env, chosen) => {
      patch.onEffects(e, chosen);
      if (patch.lifecycle.compiled !== 0) { if (!field) create(); } else if (field) destroy();
      if (patch.lifecycle.compiled >= 2) { if (!sky) createSky(); } else if (sky) destroySky();
    });

    rt.pipeline.addFrameHook({
      id: WATER_HOOK_ID,
      before: (ctx: GfxFrameContext) => {
        if (field) {
          const t0 = performance.now();
          // With the switch on, a reallocation (a load-radius change) or newly streamed blocks are ingested at once too
          // (the reallocation is found inside the drain's own diff, so the full drain runs every frame; idle, it is the
          // same diff and one empty step as the budgeted one).
          if (fieldSync) drainAll(field); else field.drain();
          fieldMs = performance.now() - t0;
        }
        patch.before(ctx);
        sky?.before(ctx, patch.active);
        mirror?.before(ctx);
      },
      after: () => { sky?.after(); mirror?.after(); },
      // A step with no draw (norender page, hidden tab) still drains the field's queue at the same budget: with no draw
      // the queued block ops (each holding its terrain block) piled up and kept unloaded blocks alive.
      idle: () => { if (field) { if (fieldSync) drainAll(field); else field.drain(); } },
    });

    rt.debugSwitch(WATER_DEBUG_PROBE, (on) => patch.setProbe(on));
    rt.debugSwitch(WATER_MOON_GLINT_SWITCH, (on) => patch.setMoonGlint(on));
    rt.debugSwitch(WATER_MIRROR_SWITCHES.quarterRes, (on) => setLever({ scale: on ? WATER_MIRROR_QUARTER_SCALE : WATER_MIRROR_SCALE }));
    // Shipped High re-renders the mirror every 2nd frame (owner ruling 2026-12-02); the switch measures the full-rate cost.
    rt.debugSwitch(WATER_MIRROR_SWITCHES.fullRate, (on) => setLever({ renderEvery: on ? 1 : WATER_MIRROR_LEVERS.renderEvery }));
    rt.debugSwitch(WATER_MIRROR_SWITCHES.terrainOnly, (on) => setLever({ buildings: !on }));
    rt.debugSwitch(WATER_SKY_SWITCHES.capture, (on) => setSky({ capture: on }));
    rt.debugSwitch(WATER_SKY_SWITCHES.probe, (on) => setSky({ probe: on }));
    rt.debugSwitch(WATER_SKY_SWITCHES.fullRate, (on) => setSky({ fullRate: on }));
    rt.debugSwitch(WATER_SKY_SWITCHES.wallClock, (on) => setSky({ wallClock: on }));
    rt.debugSwitch(WATER_SKY_SWITCHES.syncCompile, (on) => setSky({ syncCompile: on }));
    const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
    rt.debugValue?.(WATER_NIGHT_VALUES.body, (v) => { waterUniforms.dwWaNightBody.value = clamp01(v); });
    rt.debugValue?.(WATER_NIGHT_VALUES.cap, (v) => { waterUniforms.dwWaReflCap.value = clamp01(v); });
    rt.debugValue?.(WATER_NIGHT_VALUES.boost, (v) => { waterUniforms.dwWaNightReflBoost.value = clamp01(v); });
    rt.debugSwitch(WATER_FIELD_SYNC_SWITCH, (on) => { fieldSync = on; if (on && field) drainAll(field); });

    rt.debugInfo(WATER_DEBUG_INFO, () => ({
      ...patch.info(),
      // The waterFieldSync switch, and the terrain blocks the world has loaded (still streaming in while it changes:
      // gfx-ab's warm waits for two equal readings).
      fieldSync,
      terrainBlocks: rt.env().terrainBlocks().size,
      field: field
        ? { blocks: field.field.blockCount(), queue: field.queued, idle: field.idle, size: field.size, generation: field.generation, lastMs: fieldMs, syncMs }
        : null,
      mirror: mirror ? mirror.report() : null,
      sky: sky ? { ...sky.report() } : null,
      night: { body: waterUniforms.dwWaNightBody.value, cap: waterUniforms.dwWaReflCap.value, boost: waterUniforms.dwWaNightReflBoost.value },
    }));
    onCreated?.({ patch, get field() { return field; }, get mirror() { return mirror; }, get sky() { return sky; } });
  };
}

export const installWater: GfxFeatureInstaller = createWaterInstaller();
