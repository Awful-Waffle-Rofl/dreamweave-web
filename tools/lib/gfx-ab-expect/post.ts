/**
 * gfx-ab rows owned by Phase 2 (ao, bloom). The minPctOver floors are provisional: they get calibrated on the GPU.
 * Bloom is outdoors only (orchestrator decision), so it must leave the dungeon untouched.
 */
import type { GfxExpectTable } from './types.ts';

export const POST_TABLE: GfxExpectTable = {
  id: 'post',
  rows: [
    { scene: 'holtburg-noon', b: 'fx:ao', expect: 'differs', minPctOver: 1, note: 'AO darkens creases and building bases in daylight' },
    { scene: 'dungeon', b: 'fx:ao', expect: 'differs', minPctOver: 1, note: 'AO is not gated on sealed interiors' },
    { scene: 'holtburg-midnight', b: 'fx:bloom', expect: 'differs', minPctOver: 0.1, note: 'lamp and torch glow outdoors at night' },
    { scene: 'dungeon', b: 'fx:bloom', expect: 'identical', note: 'bloom is outdoors only: off while the viewer is in a sealed interior' },
    { scene: '*', b: 'medium', expect: 'differs', minPctOver: 10, note: 'Medium (the Low look, AO, bloom and lights) differs from Classic in every scene' },
  ],
};
