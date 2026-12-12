/**
 * @ac/world-geom surfaceState carve: the retail surface draw state, delay list, alpha-test ref and textured test
 * moved out of MaterialFactory / ModelRenderer. Expected values come from tools/wg-carve-golden-gen.ts run on the
 * pre-carve commit (tests/_harness/worldGeomGoldenValues.ts), not from the moved code.
 */
import { describe, it, expect } from 'vitest';
import * as geom from '@ac/world-geom/surfaceState.js';
import * as factory from '../packages/renderer/src/models/MaterialFactory.js';
import * as modelRenderer from '../packages/renderer/src/models/ModelRenderer.js';
import { GOLDEN } from './_harness/worldGeomGoldenValues.js';
import * as G from './_harness/worldGeomGrids.js';

const impl: G.SurfaceImpl = {
  surfaceDrawState: geom.surfaceDrawState, surfaceDelayList: geom.surfaceDelayList,
  surfaceIsTextured: geom.surfaceIsTextured, surfaceBlendsAdditive: geom.surfaceBlendsAdditive,
};

describe('world-geom surfaceState', () => {
  it('matches the old output for all 64 combinations of the bits it reads', () => {
    expect(G.surfaceTable(impl)).toEqual(GOLDEN.surfaceTable);
  });

  it('matches the old output over every type 0..0x1ffff under four high-bit patterns', () => {
    expect(G.surfaceFullDigest(impl)).toBe(GOLDEN.surfaceFullDigest);
  });

  it('alphaTestRef is the retail 0-255 ref: 100 palettized, 200 otherwise', () => {
    expect(geom.alphaTestRef(true)).toBe(GOLDEN.alphaTestConstants.ref256);
    expect(geom.alphaTestRef(false)).toBe(GOLDEN.alphaTestConstants.refDds);
    expect(geom.ALPHA_TEST_REF_256).toBe(100);
    expect(geom.ALPHA_TEST_REF_DDS).toBe(200);
    expect({ ...geom.D3DBlend }).toEqual(GOLDEN.alphaTestConstants.d3d);
  });

  it('the three.js alphaTestRefFor keeps its old values for every texture shape', () => {
    for (const { name, tex } of G.ALPHA_TEXTURES) {
      expect(factory.alphaTestRefFor(tex as never), name).toBe(GOLDEN.alphaTestRefFor[name as keyof typeof GOLDEN.alphaTestRefFor]);
    }
  });

  it('an unreadable surface counts as textured; type & 6 decides otherwise', () => {
    expect(geom.surfaceIsTextured(null)).toBe(true);
    expect(geom.surfaceIsTextured({ type: 0 })).toBe(false);
    expect(geom.surfaceIsTextured({ type: 0x2 })).toBe(true);
    expect(geom.surfaceIsTextured({ type: 0x4 })).toBe(true);
    expect(geom.surfaceIsTextured({ type: 0x1 | 0x10 })).toBe(false);
  });

  it('MaterialFactory and ModelRenderer re-export the very same functions', () => {
    for (const k of ['ALPHA_TEST_REF_256', 'ALPHA_TEST_REF_DDS', 'D3DBlend', 'alphaTestRef', 'surfaceBlendsAdditive', 'surfaceDelayList', 'surfaceDrawState'] as const) {
      expect(factory[k], k).toBe(geom[k]);
    }
    expect(modelRenderer.surfaceIsTextured).toBe(geom.surfaceIsTextured);
  });
});
