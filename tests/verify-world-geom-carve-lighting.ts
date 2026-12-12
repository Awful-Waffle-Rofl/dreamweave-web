/**
 * @ac/world-geom lightingMath carve: the retail lighting constants and per-vertex equations moved out of
 * RetailLighting. Expected values come from tools/wg-carve-golden-gen.ts run on the pre-carve commit
 * (tests/_harness/worldGeomGoldenValues.ts), not from the moved code.
 */
import { describe, it, expect } from 'vitest';
import * as geom from '@ac/world-geom/lightingMath.js';
import * as retail from '../packages/renderer/src/models/RetailLighting.js';
import { GOLDEN } from './_harness/worldGeomGoldenValues.js';
import * as G from './_harness/worldGeomGrids.js';
import { canon } from './_harness/worldGeomGolden.js';

describe('world-geom lightingMath', () => {
  it('every constant keeps its old value', () => {
    expect(G.lightingConstants(geom as never)).toEqual(GOLDEN.lightingConstants);
  });

  it('every pure function matches the old output over its grid', () => {
    expect(G.lightingDigests(geom as never)).toEqual(GOLDEN.lightingDigests);
  });

  it('readable samples match the old output', () => {
    expect(G.lightingSamples(geom as never).map((v) => canon(v))).toEqual(GOLDEN.lightingSamples);
  });

  it('RetailLighting still exports every lightingMath name, as the same binding', () => {
    const names = Object.keys(geom);
    expect(names.length).toBeGreaterThanOrEqual(25);
    for (const k of names) expect((retail as Record<string, unknown>)[k], k).toBe((geom as Record<string, unknown>)[k]);
    // and the names the GLSL half of RetailLighting keeps are still its own
    expect(typeof retail.patchLambertVertex).toBe('function');
    expect(retail.pointLightRule.value).toBe('d3d');
  });

  it('the three.js half still reads the carved constants (object ambient scale follows retailObjectAmbientScale)', () => {
    retail.setRetailLightLevels(0.6, 0.3);
    try {
      expect(retail.currentObjectAmbientScale()).toBe(geom.retailObjectAmbientScale(0.6, 0.3));
    } finally {
      retail.setObjectAmbientScale(1);
    }
  });
});
