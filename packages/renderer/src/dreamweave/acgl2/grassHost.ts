/**
 * The host half of acgl2's passive grass (packages/acgl2/src/grass/): WHEN it is on and with which tunables. acgl2 owns the how (the field, the pass, the program). NOT retail.
 *
 * Each frame grass is ON iff the ACTIVE preset (a frame-time shed counts) is Medium or High AND (the `?acgl2grass` knob ?? the `grass` effect). Classic and Low get none, even with the knob forced on.
 * The `grass` effect is on in the High preset only (owner ruling 2026-12-21); Medium, Low and Classic have it off unless an override or the `?acgl2grass=1` dev knob asks. The gfx frame hook writes the grass record
 * (packages/world-geom/src/records/grass.ts); `GrassHost.input` combines it with the knob and hands the frame input the one reused `GrassInput`, or null.
 *
 * The clock is the frame input's `timeSec` (the wrapped clock the foliage sway reads, install.ts): the builder stamps it, so the input's `timeSec` is written by `input(timeSec)`.
 * Zero allocation per frame: one `GrassInput`, mutated in place.
 */
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, grassInputForStyle, type GrassInput } from '@ac/acgl2/grass/contract.js';
import { grassRecord, type GrassRecord } from '@ac/world-geom/records/grass.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import type { GfxPreset } from '../gfx/contract.js';

/** `Acgl2Knobs.grass`: true / false force it on / off, a number forces it on at that density, null leaves it to the effect. */
export type GrassKnob = boolean | number | null;

/** How far from the character the shipped look reaches at High, metres (owner, 2026-12-31: twice the look's own 32, which any other preset that is asked for grass keeps). Not for the dev looks: some are 30 times as dense. */
export const GRASS_HIGH_RADIUS_M = 64;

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
    this.record.shadows = ctx.effects.shadows === true;
    this.record.high = active === 'high';
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.eligible = false; this.record.effect = false; this.record.shadows = false; this.record.high = false; }

  /** Whether grass is on in the frame last written, for this knob. */
  on(knob: GrassKnob): boolean {
    if (!this.record.eligible) return false;
    return knob === null ? this.record.effect : knob !== false;
  }

  /**
   * `FrameInput.grass` for this frame: the reused input (density from a numeric knob, `timeSec` the foliage sway's clock), or null. `style` is the DEV look selector (`?acgl2grassstyle`, `knobs.grassStyle`):
   * null (or not a whole number) = the shipped look, GRASS_DEFAULT_STYLE; a number fills the tunables from that style's table entry (`grassInputForStyle`). A numeric grass knob still overrides the density.
   */
  input(knob: GrassKnob, timeSec: number, style: number | null = null, shadowKnob: boolean | null = null, groundKnob: boolean | null = null, bandKnob: number | null = null, radiusKnob: number | null = null): GrassInput | null {
    if (!this.on(knob)) return null;
    const g = this.in;
    const look = style === null || !Number.isInteger(style) ? GRASS_DEFAULT_STYLE : style;
    grassInputForStyle(look, g);
    if (look === GRASS_DEFAULT_STYLE && this.record.high) g.radiusM = GRASS_HIGH_RADIUS_M;
    if (typeof knob === 'number') g.density = knob;
    if (typeof bandKnob === 'number' && bandKnob >= 0) g.fadeBandM = bandKnob; // `knobs.grassBand`, live; the style's own band otherwise
    if (typeof radiusKnob === 'number' && radiusKnob > 0) g.radiusM = radiusKnob; // `knobs.grassRadius`, live; the preset's (above) or the style's own otherwise (GrassPass holds it to what the window covers)
    g.timeSec = timeSec;
    g.ground = groundKnob === false ? false : undefined; // `knobs.grassGround = false`: the placement as it was (the cost A/B's old arm); anything else is the shipped placement
    g.receiveShadow = shadowKnob ?? this.record.shadows; // the sun shadow: on with the `shadows` effect (High), or as the `?acgl2grassshadow` knob forces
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
