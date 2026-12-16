/**
 * The host half of acgl2's passive grass (packages/acgl2/src/grass/): WHEN it is on and with which tunables. acgl2 owns the how (the field, the pass, the program). NOT retail.
 *
 * Each frame grass is ON iff the ACTIVE preset (a frame-time shed counts) is Medium or High AND (the `?acgl2grass` knob ?? the `grass` effect). Classic and Low get none, even with the knob forced on.
 * The `grass` effect is in no preset yet (an override, default off, until the owner approves the look). The gfx frame hook writes the grass record
 * (packages/world-geom/src/records/grass.ts); `GrassHost.input` combines it with the knob and hands the frame input the one reused `GrassInput`, or null.
 *
 * The clock is the frame input's `timeSec` (the wrapped clock the foliage sway reads, install.ts): the builder stamps it, so the input's `timeSec` is written by `input(timeSec)`.
 * Zero allocation per frame: one `GrassInput`, mutated in place.
 */
import { GRASS_DEFAULTS, grassInputForStyle, type GrassInput } from '@ac/acgl2/grass/contract.js';
import { grassRecord, type GrassRecord } from '@ac/world-geom/records/grass.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import type { GfxPreset } from '../gfx/contract.js';

/** `Acgl2Knobs.grass`: true / false force it on / off, a number forces it on at that density, null leaves it to the effect. */
export type GrassKnob = boolean | number | null;

/** The presets grass may draw in. */
export function grassPresetEligible(active: GfxPreset): boolean { return active === 'medium' || active === 'high'; }

export interface GrassHostOptions {
  /** The record the hook writes and `input` reads (tests inject their own). Default: the shared one. */
  record?: GrassRecord;
}

export class GrassHost {
  private readonly record: GrassRecord;
  private readonly in: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0 };

  constructor(opts: GrassHostOptions = {}) {
    this.record = opts.record ?? grassRecord;
  }

  /** The frame hook's `before`: write this frame's facts. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>, active: GfxPreset): void {
    this.record.eligible = grassPresetEligible(active);
    this.record.effect = ctx.effects.grass === true;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.eligible = false; this.record.effect = false; }

  /** Whether grass is on in the frame last written, for this knob. */
  on(knob: GrassKnob): boolean {
    if (!this.record.eligible) return false;
    return knob === null ? this.record.effect : knob !== false;
  }

  /**
   * `FrameInput.grass` for this frame: the reused input (density from a numeric knob, `timeSec` the foliage sway's clock), or null. `style` is the DEV look selector (`?acgl2grassstyle`, `knobs.grassStyle`):
   * null = today's input exactly (no `style` key set, nothing styled compiled); a number fills the tunables from that style's table entry (`grassInputForStyle`), the numeric knob still overriding the density.
   */
  input(knob: GrassKnob, timeSec: number, style: number | null = null): GrassInput | null {
    if (!this.on(knob)) return null;
    const g = this.in;
    if (style === null || !Number.isInteger(style)) {
      g.style = undefined;
      g.density = GRASS_DEFAULTS.density; g.radiusM = GRASS_DEFAULTS.radiusM; g.heightM = GRASS_DEFAULTS.heightM; g.widthM = GRASS_DEFAULTS.widthM;
      g.fadeFraction = GRASS_DEFAULTS.fadeFraction; g.farDensity = GRASS_DEFAULTS.farDensity; g.wind = GRASS_DEFAULTS.wind;
    } else grassInputForStyle(style, g);
    if (typeof knob === 'number') g.density = knob;
    g.timeSec = timeSec;
    return g;
  }
}

/** The shipped host: `installGrass` writes its record each frame and `installAcgl2` reads `input` with the knob. */
export const grassHost = new GrassHost();

export const installGrass: GfxFeatureInstaller = (rt) => {
  const host = grassHost;
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'grass', before: (ctx) => host.frame(ctx, rt.state().active), after: () => host.endFrame() });
  rt.debugInfo('grass', () => ({ eligible: grassRecord.eligible, effect: grassRecord.effect }));
};
