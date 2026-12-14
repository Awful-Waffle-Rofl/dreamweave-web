/**
 * @ac/world-geom degrade carve: the LOD level selection, deg_mul derived values and land-cell distance maths moved
 * out of DegradeLod (the renderer wrapper legs went with the three cutover; the golden is committed). Expected values come from tools/wg-carve-golden-gen.ts run on the pre-carve commit
 * (tests/_harness/worldGeomGoldenValues.ts), not from the moved code.
 */
import { describe, it, expect } from 'vitest';
import * as geom from '@ac/world-geom/degrade.js';
import { GOLDEN } from './_harness/worldGeomGoldenValues.js';
import * as G from './_harness/worldGeomGrids.js';
import { canon, Digest } from './_harness/worldGeomGolden.js';

const impl = geom as unknown as G.DegradeImpl;

const plainCells: G.CellImpl = {
  center: (x, z) => ({ ...geom.landCellCenterInto(x, z, { x: 9, y: 9, z: 9 }) }),
  distance: (pos, viewer) => {
    const center = { x: 7, y: 7, z: 7 };
    const dist = geom.landCellViewerDistanceInto(pos, viewer, center);
    return { dist, center };
  },
};
describe('world-geom degrade', () => {
  it('selectDegradeLevel matches the old levels over chains x distance x degradeDistance x bias x force x disabled', () => {
    expect(G.selectGridDigest(impl)).toBe(GOLDEN.selectGridDigest);
  });

  it('selectDegradeLevel picks the documented levels for a tree (readable samples)', () => {
    expect(G.selectSamples(impl)).toEqual(GOLDEN.selectSamples);
    // ideal 25 / 50 / 100 m stays at level 0 to 75 m at the default Degrade Distance 50 (the doc of get_degrade).
    expect(geom.selectDegradeLevel(G.DEGRADE_CHAINS.tree, 74.9, 50, 0)).toBe(0);
  });

  it('chainNeverDraws matches the old answers', () => {
    expect(G.chainNeverDrawsTable(impl)).toEqual(GOLDEN.chainNeverDraws);
  });

  it('degradeLevelDerived matches the old values for every deg_mul incl. NaN and the clamp', () => {
    expect(G.degradeDerivedGrid(impl).map((v) => canon(v))).toEqual(GOLDEN.degradeDerived);
  });

  it('constants, prefs and enums are unchanged', () => {
    expect(canon(G.degradeConstants(impl))).toBe(GOLDEN.degradeConstants);
    expect(Object.isFrozen(geom.RETAIL_DEGRADE_PREFS)).toBe(true);
  });

  it('plain {x,y,z} cell helpers match the old Vector3 results', () => {
    const c = G.cellGrid(plainCells);
    expect(new Digest().add(c.centers).hex()).toBe(GOLDEN.cellDigest.centers);
    expect(new Digest().add(c.distances).hex()).toBe(GOLDEN.cellDigest.distances);
    expect([plainCells.center(100, 50), plainCells.center(-1, -1), plainCells.distance({ x: 30, y: 5, z: 60 }, { x: 0, y: 0, z: 0 })].map((v) => canon(v))).toEqual(GOLDEN.cellSamples);
  });
});
