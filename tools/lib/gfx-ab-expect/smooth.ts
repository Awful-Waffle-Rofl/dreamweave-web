/**
 * gfx-ab rows owned by Phase 5 (per-pixel lighting; the owner's gate verdict: per-pixel only, dungeon pool lights
 * per pixel (P-b), no crease smoothing). Floors are set from the Track P GPU run (see the notes); the gate
 * spike measured 30.75% of dungeon pixels over 8/255 between Medium and High with the pool per pixel.
 */
import type { GfxExpectTable } from './types.ts';

export const SMOOTH_TABLE: GfxExpectTable = {
  id: 'smooth',
  rows: [
    {
      scene: 'holtburg-noon', b: 'fx:smoothing', expect: 'differs', minPctOver: 0.5,
      note: 'the sun term per pixel on models and terrain (floor provisional: set it from the first GPU run)',
    },
    {
      scene: 'holtburg-midnight', b: 'fx:smoothing', expect: 'any',
      note: 'at night the sun term is small; whatever moves is reported only',
    },
    {
      scene: 'dungeon', b: 'fx:smoothing', expect: 'differs', minPctOver: 10,
      note: 'the dungeon pool lights per pixel (P-b): the gate spike measured 30.75% over 8/255 against Medium (floor provisional: set it from the first GPU run)',
    },
    {
      scene: 'dungeon', a: 'medium', b: 'high', expect: 'differs', minPctOver: 10,
      note: 'High adds the per-pixel pool over Medium in a sealed dungeon (shadows never draw there)',
    },
  ],
};
