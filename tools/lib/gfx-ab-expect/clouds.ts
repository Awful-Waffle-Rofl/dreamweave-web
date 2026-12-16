/**
 * gfx-ab rows owned by cloud detail (effect `clouds`, on from Low): smooth sampling, noise-eroded edges and a faint
 * forward scatter on the retail cloud layers only.
 *
 * The judged scene, `holtburg-noon-clouds`, is Holtburg at noon (gfx-ab pins the Sunny day group) looking up into the
 * cloud layers, where most of the frame is sky. The change itself is deliberately subtle (coverage and colour stay
 * retail), so the rows against Classic are report-only. The detail is acgl2's now (the `skyClouds` record), so the
 * three-patch probe row (`fx:clouds-probe`) is gone with the patch; a sealed dungeon has no sky. Cost is the per-effect cost mode: `--effects clouds` (tools/lib/gfx-ab-cost.ts).
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at noon (the stock scene's place and clock), looking up into the cloud layers. */
export const HOLTBURG_NOON_CLOUDS: SceneDef = {
  name: 'holtburg-noon-clouds', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5,
  look: { az: 140, alt: 35, hfov: 80 },
  // The sky particle spawner made the frozen sky differ between runs (a control row of a since-removed table read 33.5 / 2.4 / 19.6 / 16.6 percent
  // over four runs of the same table): hidden for the captures, see SceneDef.skyEmitters.
  skyEmitters: 'hidden',
};

export const CLOUDS_TABLE: GfxExpectTable = {
  id: 'clouds',
  scenes: [HOLTBURG_NOON_CLOUDS],
  rows: [
    { scene: 'holtburg-noon-clouds', b: 'fx:clouds', expect: 'any', note: 'the look change itself: subtle by design, report only' },
    { scene: 'holtburg-noon-clouds', b: 'low', expect: 'any', note: 'Low with clouds, for the look review' },
    { scene: 'holtburg-noon-clouds', b: 'high', expect: 'any', note: 'High with clouds, for the look review' },
    { scene: 'holtburg-noon', b: 'fx:clouds', expect: 'any', note: 'the stock noon frame: mostly ground, report only' },
    { scene: 'dungeon', b: 'fx:clouds', expect: 'identical', note: 'a sealed interior has no sky' },
  ],
};
