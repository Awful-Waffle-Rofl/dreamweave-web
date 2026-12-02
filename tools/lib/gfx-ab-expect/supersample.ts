/**
 * gfx-ab rows for the supersampling prototype (packages/renderer/src/dreamweave/gfx/supersample.ts). Report only: the
 * owner judges the PNGs by eye. The `+supersample15=1` / `+supersample2=1` captures are High with the setting moved
 * through the debug switches (never persisted). The frame is read from the canvas, which keeps its size, so the
 * captures compare pixel for pixel. The scene is the foliage table's `holtburg-noon-southeast` (trees in view); the
 * foliage table's own scene definition is reused, so `--expect supersample` and `--expect foliage` frame the same view.
 *
 *   npx tsx tools/gfx-ab.ts --expect supersample --scenes holtburg-noon-southeast --png --skip-cost --label ss-ab
 * With the frame cost too (the table's scene exists only under --expect, and --expect needs the A/B, so no --skip-ab):
 *   npx tsx tools/gfx-ab.ts --expect supersample --scenes holtburg-noon-southeast --png --cost-variants high,high+supersample15=1,high+supersample2=1 --label ss-cost
 */
import { HOLTBURG_NOON_SOUTHEAST } from './foliage.ts';
import type { GfxExpectTable } from './types.ts';

export const SUPERSAMPLE_TABLE: GfxExpectTable = {
  id: 'supersample',
  scenes: [HOLTBURG_NOON_SOUTHEAST],
  rows: [
    { scene: 'holtburg-noon-southeast', a: 'high', b: 'high+supersample15=1', expect: 'any', note: 'report only: High against High at 1.5x supersampling (tree edges)' },
    { scene: 'holtburg-noon-southeast', a: 'high', b: 'high+supersample2=1', expect: 'any', note: 'report only: High against High at 2x supersampling (tree edges)' },
    { scene: 'holtburg-noon-southeast', a: 'high+supersample15=1', b: 'high+supersample2=1', expect: 'any', note: 'report only: 1.5x against 2x' },
  ],
};
