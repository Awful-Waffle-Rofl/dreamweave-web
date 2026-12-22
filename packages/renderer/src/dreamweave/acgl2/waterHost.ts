/**
 * The host half of acgl2's Enhanced water (packages/acgl2/src/water/): WHEN it is on and what it is told. acgl2 owns the field, the program and the draw; this file decides, once per
 * frame before the frame input is built, whether the `water` effect family is in force (the Low tier and up, the Graphics panel is unchanged), and writes the level, the clock, the
 * streamed radius and the sky colours into the water record (packages/world-geom/src/records/water.ts), which the frame input reads.
 *
 * The level rule is the pre-acgl2 build's `waterLevel` (gfx/water/contract.ts:21, 95ea11c5): mirror 3, detail 2, base 1, else 0, but gated on `water` (water off is off whatever the other two keys say). Levels 1 and 2 draw (E11, E12: a level 2
 * frame also gets the sun, the night weight and the moons below); 3 is the seam for E13 and draws as 2. The clock is the host's cloud time wrapped by `waterClock` (the level 1 drift, warp and flow rates all land on a whole period at the wrap; the level 2 ripple and foam terms do not, so they ride the unwrapped `rawTime`).
 */
import { skyGradient as sharedGradient, type SkyGradientRecord } from '@ac/world-geom/records/skyGradient.js';
import { skyFog as sharedFog, type SkyFogRecord } from '@ac/world-geom/records/skyLight.js';
import { SKY_MOON_GFX_IDS, skyDiscDirection } from '@ac/world-geom/records/skyDisc.js';
import {
  WATER_MOON_GLINT_FADE_Y, WATER_MOON_GLINT_SCALE, WATER_NIGHT_SUN_Y, WATER_SUN_GLINT_FADE_Y, waterLevelOf, waterRecord, type WaterRecord,
} from '@ac/world-geom/records/water.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

const NIGHT_LO = WATER_NIGHT_SUN_Y[0], NIGHT_SPAN = WATER_NIGHT_SUN_Y[1] - WATER_NIGHT_SUN_Y[0];

/** The water clock's wrap period in seconds: acgl2's `WATER_TIME_PERIOD_S` (a test pins them equal; the renderer imports the core's types only). */
export const WATER_CLOCK_PERIOD_S = 12000;

export interface WaterHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: WaterRecord;
  /** The sky gradient record the sky colours are read from (tests inject). Default: the shared one. */
  gradient?: SkyGradientRecord;
  /** The fog record the gradient's horizon is checked against (tests inject). Default: the shared one. */
  fog?: SkyFogRecord;
}

export class WaterHost {
  private readonly record: WaterRecord;
  private readonly gradient: SkyGradientRecord;
  private readonly fog: SkyFogRecord;
  /** The level the last frame wrote (0: off). */
  level = 0;
  /** The live foam strength override (`gfxDebug.set('waterFoamStrength', n)`); negative = none, acgl2's default (WATER_LOOK2.foamStrength). */
  foamStrengthOverride = -1;

  constructor(opts: WaterHostOptions = {}) {
    this.record = opts.record ?? waterRecord;
    this.gradient = opts.gradient ?? sharedGradient;
    this.fog = opts.fog ?? sharedFog;
  }

  /** The frame hook's `before`: write this frame's record. */
  frame(ctx: GfxFrameContext): void {
    const r = this.record;
    const level = waterLevelOf(ctx.effects);
    this.level = r.level = level;
    if (level === 0) return;
    const t = ctx.env.cloudTime();
    r.time = ((t % WATER_CLOCK_PERIOD_S) + WATER_CLOCK_PERIOD_S) % WATER_CLOCK_PERIOD_S;
    r.rawTime = t;
    r.loadRadius = ctx.env.terrainLoadRadius();
    const g = this.gradient;
    for (let i = 0; i < 3; i++) { r.skyH[i] = g.bottom[i]; r.skyZ[i] = g.top[i]; }
    r.skyOk = this.skyTicked();
    if (level >= 2) this.writeLevel2(ctx, r);
  }

  /** The live foam strength: 0..1 (clamped), or any negative number to drop the override and use the shipped default. Non-finite is refused. */
  setFoamStrength(v: number): boolean {
    if (!Number.isFinite(v)) return false;
    this.foamStrengthOverride = v < 0 ? -1 : v > 1 ? 1 : v;
    return true;
  }

  private readonly dir = new Float64Array(3);

  /**
   * The level 2 inputs, the pre-acgl2 writer's (95ea11c5 `water/uniforms.ts` `writeWaterFrameUniforms`, `water/moonGlint.ts` `writeWaterMoonUniforms`): the sun's direction, its glint colour (the light's colour times its level,
   * each channel at most 1, faded in over the sun's first 0.2 of elevation), the night weight (never indoors or in a sealed interior), and each moon's direction and glint strength from the sky disc record (a shown moon only;
   * none indoors). Allocation-free.
   */
  private writeLevel2(ctx: GfxFrameContext, r: WaterRecord): void {
    r.foamStrength = this.foamStrengthOverride;
    const env = ctx.env;
    const indoors = env.sealedInterior() || env.indoorView();
    const sun = env.sun();
    if (sun) {
      const len = Math.sqrt(sun.sunDir[0] * sun.sunDir[0] + sun.sunDir[1] * sun.sunDir[1] + sun.sunDir[2] * sun.sunDir[2]);
      if (len > 0) { r.sunDir[0] = sun.sunDir[0] / len; r.sunDir[1] = sun.sunDir[1] / len; r.sunDir[2] = sun.sunDir[2] / len; } else { r.sunDir[0] = 0; r.sunDir[1] = 1; r.sunDir[2] = 0; }
      // inline, not `glintFade` / `waterNightness` (records/water.ts, the tested forms of the same arithmetic): a double passed to or returned from a call V8 does not inline is boxed, a heap number every frame
      const y = r.sunDir[1];
      let fade = y / WATER_SUN_GLINT_FADE_Y; fade = fade > 0 ? (fade < 1 ? fade : 1) : 0;
      const k = sun.sunIntensity * fade;
      for (let i = 0; i < 3; i++) r.sunGlint[i] = Math.min(1, sun.sunColor[i] * k);
      let t = (y - NIGHT_LO) / NIGHT_SPAN; t = t < 0 ? 0 : t > 1 ? 1 : t;
      r.night = indoors ? 0 : 1 - t * t * (3 - 2 * t);
    } else {
      r.sunDir[0] = 0; r.sunDir[1] = 1; r.sunDir[2] = 0; r.sunGlint[0] = 0; r.sunGlint[1] = 0; r.sunGlint[2] = 0; r.night = 0;
    }
    r.moon0 = 0; r.moon1 = 0;
    if (indoors) return;
    const discs = env.skyDiscs().discs;
    for (let i = 0; i < discs.length; i++) {
      const d = discs[i];
      if (d.kind !== 'moon' || !d.shown) continue;
      const slot = d.gfxId === SKY_MOON_GFX_IDS[0] ? 0 : d.gfxId === SKY_MOON_GFX_IDS[1] ? 1 : -1;
      if (slot < 0 || !skyDiscDirection(d, this.dir)) continue;
      let mf = this.dir[1] / WATER_MOON_GLINT_FADE_Y; mf = mf > 0 ? (mf < 1 ? mf : 1) : 0;
      const k = WATER_MOON_GLINT_SCALE * mf;
      if (!(k > 0)) continue;
      const out = slot === 0 ? r.moonDir0 : r.moonDir1;
      out[0] = this.dir[0]; out[1] = this.dir[1]; out[2] = this.dir[2];
      if (slot === 0) r.moon0 = k; else r.moon1 = k;
    }
  }

  /**
   * Whether the gradient record holds a real sky yet. SkyboxRenderer copies the raw display-encoded fog colour into the gradient's horizon (`bottom`) on every fog tick; before the first tick
   * (or while the record was never written) `bottom` is the constructor's linear-encoded constant or zero, which would tint the water toward a too-dark colour. After a tick the horizon IS the
   * fog record's colour, so "equal and not black" says a tick has run. A true black fog just skips the tint.
   */
  private skyTicked(): boolean {
    const b = this.gradient.bottom, c = this.fog.color;
    if (!(b[0] + b[1] + b[2] > 0)) return false;
    return Math.abs(b[0] - c[0]) < 1e-9 && Math.abs(b[1] - c[1]) < 1e-9 && Math.abs(b[2] - c[2]) < 1e-9;
  }

  /** Whether the last frame's sky colours were real (the tint ran): debug info. */
  get skyOk(): boolean { return this.record.skyOk; }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.level = 0; }
}

export const installWater: GfxFeatureInstaller = (rt) => {
  const host = new WaterHost();
  // Not `rendersWithThree`: the level is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'water', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  // The owner's tuning knob for the shore foam (debug pages only): `__ac.gfxDebug.set('waterFoamStrength', 0..1)`; a negative number restores the shipped default. Level 2 water (Medium and High) only.
  rt.debugValue?.('waterFoamStrength', (v) => { host.setFoamStrength(v); });
  rt.debugInfo('water', () => ({ level: host.level, skyOk: host.skyOk, foamStrengthOverride: host.foamStrengthOverride }));
};
