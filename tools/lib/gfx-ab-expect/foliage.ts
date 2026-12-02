/**
 * gfx-ab rows owned by the antialiased cut-out edges (effect `foliage`, on from Low; packages/renderer/src/dreamweave/
 * gfx/foliage/a2c.ts). Alpha-to-coverage changes only the edge pixels of alpha-tested surfaces (leaves, fences), so
 * the whole-frame share it moves is small; the floor is provisional, to be set from the first GPU run (it only has to
 * catch an effect that is wired but never reaches the frame).
 *
 * The `+foliageAA=0` captures are the same variant with the effect's debug switch off: they must be exactly Classic,
 * which proves that the difference in the row above them is the effect and nothing else the variant turns on.
 * `+foliageAABlend=1` keeps the retail ONE / INVSRCALPHA blend under alpha-to-coverage (report only, with `--png`:
 * it shows the edge fringe the shipped ZERO destination factor avoids).
 *
 *   npx tsx tools/gfx-ab.ts --expect foliage --scenes holtburg-noon,dungeon --png --skip-cost
 */
import type { GfxExpectTable } from './types.ts';

/** Provisional floor (percent of pixels over the tolerance) for a frame with trees in view. */
export const FOLIAGE_MIN_PCT = 0.02;

export const FOLIAGE_TABLE: GfxExpectTable = {
  id: 'foliage',
  rows: [
    { scene: 'holtburg-noon', b: 'fx:foliage', expect: 'differs', minPctOver: FOLIAGE_MIN_PCT, note: 'leaf and fence edges antialiased' },
    { scene: '*', b: 'fx:foliage+foliageAA=0', expect: 'identical', note: 'the switch off is the plain alpha test: Classic exactly' },
    { scene: 'holtburg-noon', a: 'high+foliageAA=0', b: 'high', expect: 'differs', minPctOver: FOLIAGE_MIN_PCT, note: 'the effect on top of every other High effect' },
    { scene: '*', a: 'fx:foliage', b: 'fx:foliage+foliageAABlend=1', expect: 'any', note: 'report only: the retail blend under alpha-to-coverage (edge fringe)' },
    { scene: 'holtburg-midnight', b: 'fx:foliage', expect: 'any' },
    { scene: 'dungeon', b: 'fx:foliage', expect: 'any', note: 'few cut-out surfaces indoors' },
  ],
};
