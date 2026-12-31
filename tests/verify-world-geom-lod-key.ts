/**
 * `blockLodKey` (the mesh-cache key of acgl2's World and the equality behind TerrainRenderer.sameLod) is equal for two block LODs exactly when they draw the
 * same block. The oracle below is the body of `TerrainRenderer.sameLod` as it was before the key replaced it (golden: copied from origin/acgl2's code, not
 * derived from the key), checked over every pair of offsets within 9 blocks of the viewer under all three schemes.
 */
import { describe, expect, it } from 'vitest';
import { BlockDirection, blockLodKey, farLodBlock, sameStitch, type BlockLod, type FarLodScheme } from '../packages/world-geom/src/index.js';

const retailSeamActive = (l: BlockLod): boolean => !l.stitch && l.dir !== BlockDirection.IN_VIEWER_BLOCK && l.sideCells > 1 && l.sideCells < 8;
function oracleSameLod(a: BlockLod, b: BlockLod): boolean {
  if (a.sideCells !== b.sideCells) return false;
  if (a.stitch || b.stitch) return sameStitch(a.stitch, b.stitch) && !retailSeamActive(a) && !retailSeamActive(b);
  const seams = a.sideCells > 1 && a.sideCells < 8;
  return !seams || a.dir === b.dir;
}

describe('blockLodKey', () => {
  for (const scheme of ['retail', 'medium', 'high'] as FarLodScheme[]) {
    it(`${scheme}: two offsets share a key exactly when the pre-key sameLod rule says they draw the same block`, () => {
      const lods: BlockLod[] = [];
      for (let dx = -9; dx <= 9; dx++) for (let dy = -9; dy <= 9; dy++) lods.push(farLodBlock(scheme, dx, dy));
      let same = 0, different = 0;
      for (let i = 0; i < lods.length; i++) {
        for (let j = i; j < lods.length; j++) {
          const want = oracleSameLod(lods[i], lods[j]);
          if (want !== (blockLodKey(lods[i]) === blockLodKey(lods[j]))) expect.fail(`${scheme} lods ${i} and ${j}: rule says ${want}, keys ${blockLodKey(lods[i])} / ${blockLodKey(lods[j])}`);
          if (want) same++; else different++;
        }
      }
      expect(same).toBeGreaterThan(lods.length); // both classes are exercised: the check is not vacuous
      if (scheme === 'high') expect(different).toBe(0); // full cells everywhere: one key
      else expect(different).toBeGreaterThan(lods.length);
    });
  }

  it('Medium carries seam plans that the old (side count, direction) key could not tell apart', () => {
    for (const scheme of ['medium'] as FarLodScheme[]) {
      const oldKey = (l: BlockLod): number => l.sideCells * 16 + (l.dir as number);
      let collisions = 0;
      for (let dx = -9; dx <= 9; dx++) for (let dy = -9; dy <= 9; dy++) {
        const a = farLodBlock(scheme, dx, dy), b = farLodBlock(scheme, dx, dy + 1);
        if (oldKey(a) === oldKey(b) && !sameStitch(a.stitch, b.stitch)) { collisions++; expect(blockLodKey(a), `${scheme} ${dx},${dy}`).not.toBe(blockLodKey(b)); }
      }
      expect(collisions, scheme).toBeGreaterThan(0);
    }
  });
});
