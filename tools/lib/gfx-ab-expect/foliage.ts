/**
 * gfx-ab rows owned by the antialiased cut-out edges (effect `foliage`, on from Low; packages/renderer/src/dreamweave/
 * gfx/foliage/a2c.ts). Alpha-to-coverage changes only the edge pixels of alpha-tested surfaces (leaves, fences), so
 * the whole-frame share it moves is small; the floor is provisional, to be set from the first GPU run (it only has to
 * catch an effect that is wired but never reaches the frame).
 *
 * The `+foliageAA*` debug switches and their rows went with the foliage installer (docs/acgl2-dropped-enhanced.md): the effect
 * flag is a no-op under acgl2, so the scene's row is report only and the table is kept for the scene.
 *
 * The scene `holtburg-noon-southeast`: the stock Holtburg noon drop point and clock, looking southeast
 * (owner ruling 2026-12-02: the trees are there). It is its own scene, as `holtburg-midnight-sky` is for the Veil, because
 * a SceneDef's `look` applies to every capture of that scene: putting it on the shared `holtburg-noon` would move the
 * other tables' captures. The view is level (alt 0) with an 80 degree horizontal field of view.
 *
 *   npx tsx tools/gfx-ab.ts --expect foliage --scenes holtburg-noon-southeast,holtburg-noon,dungeon --png --skip-cost
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

/** Holtburg at noon from the stock drop point, looking southeast at the trees (azimuth 135, clockwise from north). */
export const HOLTBURG_NOON_SOUTHEAST: SceneDef = {
  // The stock scenes' HOLTBURG teleport (gfx-ab-lib.ts), restated as sky.ts does: a value import from gfx-ab-lib would be circular.
  name: 'holtburg-noon-southeast', teleport: '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785', timeOfDay: 0.5, look: { az: 135, alt: 0, hfov: 80 },
};

export const FOLIAGE_TABLE: GfxExpectTable = {
  id: 'foliage',
  scenes: [HOLTBURG_NOON_SOUTHEAST],
  rows: [
    { scene: 'holtburg-noon-southeast', b: 'fx:foliage', expect: 'any', note: 'report only: the effect flag is a no-op under acgl2 (no foliage installer)' },
    { scene: 'holtburg-noon', b: 'fx:foliage', expect: 'any', note: 'the stock framing (few trees in view): report only' },
    { scene: 'holtburg-midnight', b: 'fx:foliage', expect: 'any' },
    { scene: 'dungeon', b: 'fx:foliage', expect: 'any', note: 'few cut-out surfaces indoors' },
  ],
};
