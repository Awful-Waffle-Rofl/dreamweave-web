/**
 * gfx-ab rows for the daytime sky's brightness per preset (owner report 2026-12-02: Medium and High turned the noon sky into a
 * near-white glare with faint lavender clouds, where Low kept saturated purple-blue clouds on a blue sky).
 *
 * Two noon scenes at Holtburg: `holtburg-noon-clouds` (clouds.ts, looking up into the cloud layers, the frame nearly all sky) and
 * `holtburg-noon-horizon` (the owner's view: toward the horizon, ground in the lower part of the frame). The judged row is bloom
 * alone against no effect on the cloud scene: with the sky masked out of the bloom's input, a frame that is nearly all sky must not
 * change, and its control (`+bloomSkyMask=0`, the sky back in the bloom's input) must differ, so the judged row cannot pass on a
 * bloom that never drew. The preset rows are report-only, for the look review and the per-effect bisect; `+bloomSkyMask=0` captures
 * show the look before the fix in the same page task.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import { HOLTBURG_NOON_CLOUDS } from './clouds.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at noon, looking toward the horizon (the owner's screenshots were taken at about this view). */
export const HOLTBURG_NOON_HORIZON: SceneDef = {
  name: 'holtburg-noon-horizon', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5,
  look: { az: 140, alt: 8, hfov: 80 },
};

/**
 * The control row's floor (percent of pixels over the tolerance). Measured 2026-12-02 (RTX 4080, run skybright-1): fx:none vs
 * fx:bloom 0.00 with the mask, fx:none vs fx:bloom+bloomSkyMask=0 33.52; Low vs Medium 1.12 with the mask, 38.52 without.
 */
export const SKYBRIGHT_UNMASKED_MIN_PCT = 20;

export const SKYBRIGHT_TABLE: GfxExpectTable = {
  id: 'skybright',
  scenes: [HOLTBURG_NOON_CLOUDS, HOLTBURG_NOON_HORIZON],
  rows: [
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:bloom', expect: 'identical', note: 'bloom never lifts the sky: a frame that is nearly all sky is unchanged by it' },
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:bloom+bloomSkyMask=0', expect: 'differs', minPctOver: SKYBRIGHT_UNMASKED_MIN_PCT, note: 'control: with the sky back in its input, bloom washes the sky (the row above can fail)' },
    { scene: 'holtburg-noon-clouds', a: 'low', b: 'medium', expect: 'any', note: 'Medium against Low on the sky (the owner report)' },
    { scene: 'holtburg-noon-clouds', a: 'low', b: 'high', expect: 'any', note: 'High against Low on the sky' },
    { scene: 'holtburg-noon-clouds', a: 'low', b: 'medium+bloomSkyMask=0', expect: 'any', note: 'Medium as it was before the sky mask' },
    { scene: 'holtburg-noon-clouds', a: 'low', b: 'high+bloomSkyMask=0', expect: 'any', note: 'High as it was before the sky mask' },
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:ao', expect: 'any', note: 'bisect: AO alone' },
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:lights', expect: 'any', note: 'bisect: lights alone' },
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:waterdetail', expect: 'any', note: 'bisect: water detail alone' },
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:grade', expect: 'any', note: 'bisect: grade alone (on in Low too)' },
    { scene: 'holtburg-noon-horizon', a: 'low', b: 'medium', expect: 'any', note: 'Medium against Low toward the horizon' },
    { scene: 'holtburg-noon-horizon', a: 'low', b: 'high', expect: 'any', note: 'High against Low toward the horizon' },
    { scene: 'holtburg-noon-horizon', a: 'low', b: 'medium+bloomSkyMask=0', expect: 'any', note: 'Medium as it was before the sky mask' },
    { scene: 'holtburg-noon-horizon', a: 'low', b: 'high+bloomSkyMask=0', expect: 'any', note: 'High as it was before the sky mask' },
    { scene: 'holtburg-noon-horizon', a: 'fx:none', b: 'fx:bloom', expect: 'any', note: 'bloom alone toward the horizon (lit ground may still bloom)' },
  ],
};
