/**
 * gfx-ab rows owned by Phase 3 (lights).
 *
 * holtburg-midnight (gfx-ab-lib SCENES) already uses the spike's Holtburg teleloc, which frames the lamp
 * post 0x020005D8 at the right of the view, so the phase adds no scene of its own.
 */
import type { GfxExpectTable } from './types.ts';

export const LIGHTS_TABLE: GfxExpectTable = {
  id: 'lights',
  rows: [
    {
      scene: 'holtburg-midnight', b: 'fx:lights', expect: 'differs', minPctOver: 0.2,
      note: 'the lamp post at the right of the view casts a pool at night (minPctOver is a first guess: set it from the first GPU run)',
    },
    {
      scene: 'dungeon', b: 'fx:lights', expect: 'identical',
      note: 'sealed: no outdoor static light, and the perf character is unarmed, so no light is uploaded and the retail line runs',
    },
    {
      scene: 'holtburg-noon', b: 'fx:lights', expect: 'any',
      note: 'lamps fade to 15% of the night gain in daylight; any visible change is the owner\'s call',
    },
  ],
};
