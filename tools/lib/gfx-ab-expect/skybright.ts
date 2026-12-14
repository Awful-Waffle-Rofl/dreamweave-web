/**
 * gfx-ab rows for the daytime sky's brightness per preset (owner report 2026-12-02: Medium and High turned the noon sky into a
 * near-white glare). The bloom rows and their control went with bloom under acgl2 (docs/acgl2-dropped-enhanced.md); what is left
 * is the report-only preset comparison on the cloud and horizon views, plus the scenes other tables reuse.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import { HOLTBURG_NOON_CLOUDS } from './clouds.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at noon, looking toward the horizon (the owner's screenshots were taken at about this view). */
export const HOLTBURG_NOON_HORIZON: SceneDef = {
  name: 'holtburg-noon-horizon', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5,
  look: { az: 140, alt: 8, hfov: 80 }, skyEmitters: 'hidden',
};

/** The cloud scene's view under day group 4, one of the EoL region's Sunny groups whose noon sky is the brightest. */
export const HOLTBURG_NOON_CLOUDS_BRIGHT: SceneDef = { ...HOLTBURG_NOON_CLOUDS, name: 'holtburg-noon-clouds-bright', dayGroup: 4 };

// Light sources seen against the sky: the Holtburg portal (its beams rise against the sky), a bonfire at night and the low sun.
const PORTAL_PURPLE = '@teleloc 0xA9B40002 [14.4 46.6 78.4] 1 0 0 0';
const BONFIRE = '@teleloc 0x0B70001D [87.2 101.1 90.5] 1 0 0 0';
const HOLTBURG = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
export const SOURCE_SKY_SCENES: readonly SceneDef[] = [
  { name: 'portal-sky-noon', teleport: PORTAL_PURPLE, timeOfDay: 0.5, look: { az: 0, alt: 10, hfov: 60 }, skyEmitters: 'hidden' },
  { name: 'bonfire-sky-night', teleport: BONFIRE, timeOfDay: 0.02, look: { az: 0, alt: 8, hfov: 60 }, skyEmitters: 'hidden' },
  { name: 'sun-morning', teleport: HOLTBURG, timeOfDay: 0.3, look: { az: 225, alt: 4, hfov: 80 }, skyEmitters: 'hidden' },
];
export const SKYBRIGHT_TABLE: GfxExpectTable = {
  id: 'skybright',
  scenes: [HOLTBURG_NOON_CLOUDS, HOLTBURG_NOON_HORIZON, ...SOURCE_SKY_SCENES, HOLTBURG_NOON_CLOUDS_BRIGHT],
  rows: [
    { scene: 'holtburg-noon-clouds-bright', a: 'low', b: 'medium', expect: 'any', note: 'Medium against Low' },
    { scene: 'holtburg-noon-clouds', a: 'low', b: 'medium', expect: 'any', note: 'Medium against Low on the sky (the owner report)' },
    { scene: 'holtburg-noon-clouds', a: 'low', b: 'high', expect: 'any', note: 'High against Low on the sky' },
    { scene: 'holtburg-noon-horizon', a: 'low', b: 'medium', expect: 'any', note: 'Medium against Low toward the horizon' },
    { scene: 'holtburg-noon-horizon', a: 'low', b: 'high', expect: 'any', note: 'High against Low toward the horizon' },
  ],
};
