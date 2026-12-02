/**
 * gfx-ab rows owned by Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High; plan
 * docs/superpowers/plans/2026-12-02-enhanced-water.md, section 5).
 *
 * Step 0 (the seam): empty. `--expect water` is the base rows alone, so it proves only that Classic and every
 * stubbed-out water preset still match. Track 2T adds the scenes (`holtburg-river-noon`, `coast-noon`, `coast-dusk`),
 * the variants `fx:water-probe` and `fx:high-shed`, and the rows of section 5.
 */
import type { GfxExpectTable } from './types.ts';

export const WATER_TABLE: GfxExpectTable = {
  id: 'water',
  rows: [],
  scenes: [],
};
