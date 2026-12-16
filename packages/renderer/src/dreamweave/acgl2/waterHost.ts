/**
 * The host half of acgl2's Enhanced water (packages/acgl2/src/water/): WHEN it is on and what it is told. acgl2 owns the field, the program and the draw; this file decides, once per
 * frame before the frame input is built, whether the `water` effect family is in force (the Low tier and up, the Graphics panel is unchanged), and writes the level, the clock, the
 * streamed radius and the sky colours into the water record (packages/world-geom/src/records/water.ts), which the frame input reads.
 *
 * The level rule is the pre-acgl2 build's `waterLevel` (gfx/water/contract.ts:21, 95ea11c5): mirror 3, detail 2, base 1, else 0, but gated on `water` (water off is off whatever the other two keys say). Only level 1 draws today (E11); 2 and 3 are the
 * seams for E12 and E13. The clock is the host's cloud time wrapped by `waterClock` (the field's drift, warp and flow rates all land on a whole period at the wrap).
 */
import { skyGradient as sharedGradient, type SkyGradientRecord } from '@ac/world-geom/records/skyGradient.js';
import { skyFog as sharedFog, type SkyFogRecord } from '@ac/world-geom/records/skyLight.js';
import { waterLevelOf, waterRecord, type WaterRecord } from '@ac/world-geom/records/water.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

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
    r.loadRadius = ctx.env.terrainLoadRadius();
    const g = this.gradient;
    for (let i = 0; i < 3; i++) { r.skyH[i] = g.bottom[i]; r.skyZ[i] = g.top[i]; }
    r.skyOk = this.skyTicked();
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
  rt.debugInfo('water', () => ({ level: host.level, skyOk: host.skyOk }));
};
