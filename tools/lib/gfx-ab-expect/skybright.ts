/**
 * gfx-ab rows for the daytime sky's brightness per preset (owner report 2026-12-02: Medium and High turned the noon sky into a
 * near-white glare with faint lavender clouds, where Low kept saturated purple-blue clouds on a blue sky).
 *
 * Two noon scenes at Holtburg: `holtburg-noon-clouds` (clouds.ts, looking up into the cloud layers, the frame nearly all sky) and
 * `holtburg-noon-horizon` (the owner's view: toward the horizon, ground in the lower part of the frame). The judged rows are bloom
 * alone against no effect on the cloud view: with the sky masked out of the bloom's input, a frame that is nearly all sky must not
 * change, both under the default Sunny group and under one bright enough to bloom by itself (`holtburg-noon-clouds-bright`), and
 * the control there (`+bloomSkyMask=0`, the sky back in the bloom's input) must differ, so the judged rows cannot pass on a bloom
 * that never drew. The preset rows are report-only, for the look review and the per-effect bisect; `+bloomSkyMask=0` captures
 * show the look before the fix in the same page task.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import { HOLTBURG_NOON_CLOUDS } from './clouds.ts';
import type { GfxExpectRow, GfxExpectTable } from './types.ts';

/** Holtburg at noon, looking toward the horizon (the owner's screenshots were taken at about this view). */
export const HOLTBURG_NOON_HORIZON: SceneDef = {
  name: 'holtburg-noon-horizon', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5,
  look: { az: 140, alt: 8, hfov: 80 }, skyEmitters: 'hidden',
};

/**
 * The cloud scene's view under day group 4, one of the EoL region's Sunny groups whose noon sky is bright enough to bloom by itself
 * (the owner's washout: the clouds engineer's sweep, Medium without the mask against Low at the horizon view, measured +25 mean
 * luma and 11 points more pixels over 60 in groups 4 and 5; group 0, the default pin, +1.4 and 0.3). The judged pair lives here: the mask
 * must hold the sky unchanged where unmasked bloom would wash it out.
 */
export const HOLTBURG_NOON_CLOUDS_BRIGHT: SceneDef = { ...HOLTBURG_NOON_CLOUDS, name: 'holtburg-noon-clouds-bright', dayGroup: 4 };

/**
 * The control row's floor (percent of pixels over the tolerance), on holtburg-noon-clouds-bright. The control used to sit on
 * holtburg-noon-clouds (day group 0) and read 33.5 / 2.4 / 19.6 / 16.6 over four runs: that sky never reaches the bloom threshold, and
 * the whole difference came from the sky particle emitters, which spawn on real time (SceneDef.skyEmitters). With them hidden it
 * read 0.0025 and 0.0027 there, under the floor. Measured 2026-12-02 (RTX 4080) on the bright scene, emitters hidden:
 * fx:none vs fx:bloom+bloomSkyMask=0 45.51 (run skybright-explore), 45.51 and 45.51 (runs skybright-ctl-1 and -2); fx:none vs fx:bloom with the mask 0.0025.
 */
export const SKYBRIGHT_UNMASKED_MIN_PCT = 1;

// Light sources seen against the sky (review of b0c6f8a: depth 1.0 alone also matches every draw that does not write depth, so a
// flame or portal against the sky lost its halo). The portal and bonfire stands are portal.ts's: 9 m in front of the Holtburg
// portal (its light beams rise against the sky), 7 m south of a bonfire (against the camp wall: a control where the mask is moot).
// Report-only: measured 2026-12-02 (runs skybright-2 and -3) the ceiling gives back 0.000% in both, because no source texel there
// is brighter than the ceiling (the open question in the review report). `sun-morning` looks into the low sun (Sunny, time 0.3,
// where the brightest sky texel of the ceiling survey was, luminance 2.99 on Medium): its core is the one depth-1.0 source measured
// above the ceiling, so its judged row proves the ceiling reaches the GPU (a ceiling that never applied leaves the captures equal).
const PORTAL_PURPLE = '@teleloc 0xA9B40002 [14.4 46.6 78.4] 1 0 0 0';
const BONFIRE = '@teleloc 0x0B70001D [87.2 101.1 90.5] 1 0 0 0';
const HOLTBURG = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
export const SOURCE_SKY_SCENES: readonly SceneDef[] = [
  { name: 'portal-sky-noon', teleport: PORTAL_PURPLE, timeOfDay: 0.5, look: { az: 0, alt: 10, hfov: 60 }, skyEmitters: 'hidden' },
  { name: 'bonfire-sky-night', teleport: BONFIRE, timeOfDay: 0.02, look: { az: 0, alt: 8, hfov: 60 }, skyEmitters: 'hidden' },
  { name: 'sun-morning', teleport: HOLTBURG, timeOfDay: 0.3, look: { az: 225, alt: 4, hfov: 80 }, skyEmitters: 'hidden' },
];
/**
 * The sun row's floor (percent of pixels over the tolerance). Measured 2026-12-02 (run skybright-3): Medium with the ceiling against
 * without it 1.00; bloom alone 0.000 (without the grade's HDR step the sky never reaches the ceiling, so that row is report-only).
 */
export const SKYBRIGHT_SUN_MIN_PCT = 0.2;

export const SKYBRIGHT_TABLE: GfxExpectTable = {
  id: 'skybright',
  scenes: [HOLTBURG_NOON_CLOUDS, HOLTBURG_NOON_HORIZON, ...SOURCE_SKY_SCENES, HOLTBURG_NOON_CLOUDS_BRIGHT],
  rows: [
    { scene: 'holtburg-noon-clouds', a: 'fx:none', b: 'fx:bloom', expect: 'identical', note: 'bloom never lifts the sky: a frame that is nearly all sky is unchanged by it' },
    { scene: 'holtburg-noon-clouds-bright', a: 'fx:none', b: 'fx:bloom', expect: 'identical', note: 'nor does it lift a sky bright enough to bloom by itself' },
    { scene: 'holtburg-noon-clouds-bright', a: 'fx:none', b: 'fx:bloom+bloomSkyMask=0', expect: 'differs', minPctOver: SKYBRIGHT_UNMASKED_MIN_PCT, note: 'control: with the sky back in its input, bloom washes that sky (the rows above can fail)' },
    { scene: 'holtburg-noon-clouds-bright', a: 'low', b: 'medium+bloomSkyMask=0', expect: 'any', note: 'the owner washout: Medium before the sky mask' },
    { scene: 'holtburg-noon-clouds-bright', a: 'low', b: 'medium', expect: 'any', note: 'Medium with the mask against Low' },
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
    ...SOURCE_SKY_SCENES.flatMap((sc): GfxExpectRow[] => [
      { scene: sc.name, a: 'fx:bloom+bloomSkyCeiling=0', b: 'fx:bloom', expect: 'any', note: 'what the ceiling gives back with bloom alone (no grade: the sky stays darker)' },
      { scene: sc.name, a: 'fx:none', b: 'fx:bloom', expect: 'any', note: 'bloom alone' },
      { scene: sc.name, a: 'fx:none', b: 'fx:bloom+bloomSkyMask=0', expect: 'any', note: 'bloom alone, no sky mask' },
      sc.name === 'sun-morning'
        ? { scene: sc.name, a: 'medium+bloomSkyCeiling=0', b: 'medium', expect: 'differs', minPctOver: SKYBRIGHT_SUN_MIN_PCT, note: 'the sun core, brighter than the ceiling, keeps a halo against the sky: the ceiling reaches the GPU' }
        : { scene: sc.name, a: 'medium+bloomSkyCeiling=0', b: 'medium', expect: 'any', note: 'what the ceiling gives back on Medium: depth-1.0 texels brighter than the sky (a source against the sky)' },
    ]),
  ],
};
