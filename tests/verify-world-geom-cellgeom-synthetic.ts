/**
 * @ac/world-geom cellGeometry - the HERMETIC half of tests/verify-world-geom-cellgeom.ts: the 10 synthetic cells vs the pre-extraction build.
 * They need no dats, so they stay in the per-batch wide set while the real-dat half (verify-world-geom-cellgeom.ts, a milestone file) runs
 * once per milestone. Same golden table, same assertions, moved here unchanged.
 */
import { describe, it, expect } from 'vitest';
import { buildCellGeometryData } from '@ac/world-geom/cellGeometry.js';
import { surfaceIsTextured } from '@ac/world-geom/surfaceState.js';
import * as G from './_harness/worldGeomCellGrids.js';
import { SYNTH_GOLDEN } from './_harness/worldGeomCellGoldenValues.js';

/** The pure path: the three-free function, with the same textured test the renderer gives it. */
function viaPure(c: G.CellCase, source: G.CellMaterialSource): string {
  const data = buildCellGeometryData(c.cellStruct as never, c.surfaces, (id) => surfaceIsTextured(source.getSurface(id) as never), c.portalPolygonIds);
  return G.pureDigest(data);
}

describe('@ac/world-geom cellGeometry - synthetic cells vs the pre-extraction build', () => {
  const source = G.syntheticSource();
  const cases = G.syntheticCases();

  it('pins every synthetic case (the golden table is complete)', () => {
    expect(cases.map((c) => c.name).sort()).toEqual(Object.keys(SYNTH_GOLDEN).sort());
  });

  for (const c of cases) {
    it(`${c.name}: the pure function returns exactly the old build's batches, arrays and hole boxes`, () => {
      expect(viaPure(c, source)).toBe(SYNTH_GOLDEN[c.name].pure);
    });
  }

  it('positive controls: the fixtures reach the paths they exist for', () => {
    const byName = new Map(cases.map((c) => [c.name, c]));
    const data = (n: string) => { const c = byName.get(n)!; return buildCellGeometryData(c.cellStruct as never, c.surfaces, (id) => surfaceIsTextured(source.getSurface(id) as never), c.portalPolygonIds); };
    const box = data('synth-box');
    expect(new Set(box.batches.map((b) => b.bothFaces))).toEqual(new Set([true, false]));
    expect(new Set(box.batches.map((b) => b.clampUV))).toEqual(new Set([true, false]));
    const holes = (n: string) => data(n).holeBoxes ?? undefined;
    expect(holes('synth-holes-24-no-portal-ids')).toBeUndefined();
    expect(holes('synth-holes-24-two-portals')).toHaveLength(6); // 22 boxes, past the cap: one union
    expect(holes('synth-holes-10')).toHaveLength(9 * 6); // 9 boxes, kept
    expect(holes('synth-holes-all-portals')).toBeUndefined();
    // Edge paths of addHoleBox: boxes for polygons 10 (ids above 0xFFFF masked), 12 (one missing vertex) and 14 (masked ids); none for 11
    // (every vertex missing), 13 (two vertices, below the 3-vertex minimum). Naming polygon 10 a portal leaves two.
    expect(holes('synth-holes-edge')).toHaveLength(3 * 6);
    expect(holes('synth-holes-edge-portal-10')).toHaveLength(2 * 6);
    expect(data('synth-nothing-drawable').batches).toHaveLength(0);
    expect(data('synth-empty').batches).toHaveLength(0);
  });
});
