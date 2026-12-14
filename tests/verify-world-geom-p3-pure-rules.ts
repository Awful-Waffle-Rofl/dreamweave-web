/**
 * P3 (acgl2 three removal): the pure retail rules that moved out of the three material stack into @ac/world-geom
 * (lightingMath: retailLightRange, retailStaticLightDecay, lightColourRule / eraLightColor, the object-ambient scale,
 * retailLightingKindOf; degrade: landCellViewerDistanceInto, RETAIL_DEGRADE_PREFS, MAX_CELL_2D_DEGRADE_DISTANCE;
 * detailSurfaces: regionDetailSurfaces; TextureDecoder: isPalettedImage / markPalettedImage, HiResSource).
 *
 * The expected values (tests/_harness/p3PureRulesGolden.ts) were recorded from the code as it stood in origin/acgl2
 * (b740b03e) BEFORE the move, through the old renderer modules, never from the new code. A move proven by a function
 * compared with itself cannot fail; these literals can.
 */
import { describe, it, expect } from 'vitest';
import {
  retailLightRange, retailStaticLightDecay, eraLightColor, lightColourRule, currentObjectAmbientScale, setRetailLightLevels,
  setObjectAmbientScale, retailLightingKindOf, retailLightingKinds, isCellLightingKind, retailLightingCacheKey,
  type RetailLightingKind, type LightColourRule,
} from '@ac/world-geom/lightingMath.js';
import { landCellViewerDistanceInto, RETAIL_DEGRADE_PREFS, MAX_CELL_2D_DEGRADE_DISTANCE } from '@ac/world-geom/degrade.js';
import { regionDetailSurfaces } from '@ac/world-geom/detailSurfaces.js';
import { isPalettedImage, markPalettedImage } from '@ac/world-geom/TextureDecoder.js';
import { P3_GOLDEN as GOLDEN } from './_harness/p3PureRulesGolden.js';

describe('P3 pure retail rules: golden values recorded from the pre-move code', () => {
  it('retailLightRange and retailStaticLightDecay', () => {
    expect(GOLDEN.retailLightRange.map(([f]) => [f, retailLightRange(f)])).toEqual(GOLDEN.retailLightRange);
    // The recording went through JSON, which writes -0 as 0 (retailStaticLightDecay(0) is -0): `+ 0` folds the sign of zero.
    expect(GOLDEN.retailStaticLightDecay.map(([v]) => [v, retailStaticLightDecay(v) + 0])).toEqual(GOLDEN.retailStaticLightDecay);
  });

  it('eraLightColor under each rule and under the default rule', () => {
    const got = GOLDEN.eraLightColor.map(([a, r]) => [a, r, eraLightColor(a, r as LightColourRule)]);
    expect(got).toEqual(GOLDEN.eraLightColor);
    expect(lightColourRule.value).toBe(GOLDEN.defaultRule);
    expect(eraLightColor(0xffc89664)).toEqual(GOLDEN.eraLightColorDefault);
  });

  it('the object-ambient scale after each light tick, and when set directly', () => {
    const got = GOLDEN.ambientScale.map(([d, a]) => { setRetailLightLevels(d, a); return [d, a, currentObjectAmbientScale()]; });
    expect(got).toEqual(GOLDEN.ambientScale);
    setObjectAmbientScale(1.125);
    expect(currentObjectAmbientScale()).toBe(GOLDEN.setScale);
    setObjectAmbientScale(1);
  });

  it('lighting kinds: the registry lookup, the cell-kind test and the cache key', () => {
    for (const [kind, expected, isCell, key] of GOLDEN.kinds) {
      const owner = {};
      retailLightingKinds.set(owner, kind as RetailLightingKind);
      expect([kind, retailLightingKindOf(owner), isCellLightingKind(kind as RetailLightingKind), retailLightingCacheKey(kind as RetailLightingKind)])
        .toEqual([kind, expected, isCell, key]);
    }
    expect(retailLightingKindOf({}) ?? null).toBe(GOLDEN.kindUnpatched);
  });

  it('landCellViewerDistanceInto: horizontal distance to the cell centre, centre left at the viewer height', () => {
    const got = GOLDEN.landCell.map(([p, v]) => {
      const c = { x: 0, y: 0, z: 0 };
      const d = landCellViewerDistanceInto({ x: p[0], y: p[1], z: p[2] }, { x: v[0], y: v[1], z: v[2] }, c);
      return [p, v, d, [c.x, c.y, c.z]];
    });
    expect(got).toEqual(GOLDEN.landCell);
  });

  it('RETAIL_DEGRADE_PREFS and MAX_CELL_2D_DEGRADE_DISTANCE', () => {
    expect([RETAIL_DEGRADE_PREFS, MAX_CELL_2D_DEGRADE_DISTANCE, Object.isFrozen(RETAIL_DEGRADE_PREFS)]).toEqual(GOLDEN.prefs);
  });

  it('regionDetailSurfaces over empty, partial, invalid and out-of-range terrain_desc lists', () => {
    const td = (g: number, t: number) => ({ terrainTex: { detailTexGID: g, detailTexTiling: t } });
    const lists = [
      { terrainDesc: [] },
      { terrainDesc: [td(0x5001787, 4), td(0x5001787, 4), td(0xffffffff, 7), td(0, 3)] },
      { terrainDesc: [td(0x05000123, 8), td(0, 0), td(0x05000124, 2), td(0x05000125, 1), td(0x05000126, 9)] },
      { terrainDesc: [td(0x85001787 | 0, 4), td(-1, 5)] },
    ];
    expect(lists.map((l) => regionDetailSurfaces(l))).toEqual(GOLDEN.detail);
  });

  it('isPalettedImage: only marked images, never null or undefined', () => {
    const a = {};
    const b = {};
    markPalettedImage(a);
    expect([isPalettedImage(a), isPalettedImage(b), isPalettedImage(null), isPalettedImage(undefined)]).toEqual(GOLDEN.paletted);
  });
});
