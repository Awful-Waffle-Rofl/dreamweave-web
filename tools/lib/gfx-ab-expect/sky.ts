/**
 * gfx-ab rows owned by the Veil night sky (effect `sky`, on from Low). The Veil stands in for the retail star
 * dome only while the dome is visible: at midnight it replaces the whole night sky, at noon the dome is hidden
 * (translucency 1) and in a sealed dungeon there is no sky, so both of those must stay Classic. The midnight floor
 * is provisional (the sky fills most of the midnight frame), to be tightened after the first GPU run.
 */
import type { GfxExpectTable } from './types.ts';

export const SKY_TABLE: GfxExpectTable = {
  id: 'sky',
  rows: [
    { scene: 'holtburg-midnight', b: 'fx:sky', expect: 'differs', minPctOver: 5, note: 'the Veil replaces the retail star dome at night' },
    { scene: 'holtburg-noon', b: 'fx:sky', expect: 'identical', note: 'the dome is hidden by day, so the Veil never draws' },
    { scene: 'dungeon', b: 'fx:sky', expect: 'identical', note: 'a sealed interior has no sky' },
  ],
};
