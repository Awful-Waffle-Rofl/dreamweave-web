/**
 * C4-sk layer 2 review F1: the cloud parallax on the REAL cloud dome. acgl2 fits its own geometry (world-geom `buildGfxObjGeometry`, Y up) with `fitSkyPlanarUv`; the three code fitted the
 * three mesh from `createMesh`. This pins, for every real day group's cloud GfxObjs, that the acgl2 fit equals the OLD code's fit (tests/_harness/skyCloudParallaxGolden.ts, from
 * origin/acgl2 at 149b270d) and that `SkyObjectsFrame.scroll` over those fits hands the shader the offset the old `applyCloudParallax` wrote, for real viewers (Holtburg among them).
 * The walking-viewer invariance through the draw is pinned in tests/verify-acgl2-sky-pass.ts.
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { buildGfxObjGeometry, fitSkyPlanarUv } from '@ac/world-geom';
import { SkyObjectsFrame } from '@ac/world-geom/skyFrame.js';
import { SKY_CLOUD_PARALLAX_GOLDEN as G } from './_harness/skyCloudParallaxGolden.js';

describe.skipIf(!existsSync(DAT_PATHS.portal))('the cloud planar fit and parallax on the real portal.dat equal the old three code\'s (golden)', () => {
  it('every real cloud GfxObj: the acgl2 geometry\'s fit equals the old mesh\'s, and the frame\'s offset equals applyCloudParallax\'s over the golden times, viewers and times of day', () => {
    const portal = openDat(DAT_PATHS.portal);
    const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    const groups = region.skyInfo!.dayGroups;
    expect(groups.length).toBe(G.groups.length);
    const fits = new Map<number, ReturnType<typeof fitSkyPlanarUv>>();
    const fitOf = (gfx: number): ReturnType<typeof fitSkyPlanarUv> => {
      if (!fits.has(gfx)) {
        const geo = buildGfxObjGeometry(new GfxObj(new DatReader(portal.getFileData(gfx)!)));
        fits.set(gfx, fitSkyPlanarUv(geo.positions, geo.uvs));
      }
      return fits.get(gfx)!;
    };
    let compared = 0;
    let fitted = 0;
    for (const [g, , clouds, rows] of G.groups) {
      const dg = groups[g];
      const fitArr = dg.skyObjects.map(() => null as ReturnType<typeof fitSkyPlanarUv>);
      for (const [i, gfxHex, , , gold] of clouds) {
        const f = fitOf(parseInt(gfxHex, 16));
        expect(dg.skyObjects[i].defaultGFXObjectId >>> 0).toBe(parseInt(gfxHex, 16));
        if (gold === null) { expect(f).toBeNull(); continue; }
        expect(f).not.toBeNull();
        for (const [k, name] of (['ux', 'uz', 'u0', 'vx', 'vz', 'v0'] as const).entries()) expect(f![name]).toBeCloseTo(gold[k], 6);
        fitArr[i] = f; fitted++;
      }
      const frame = new SkyObjectsFrame(dg.skyObjects, dg.skyTime, undefined, fitArr);
      for (const [tod, T, v, offs] of rows) {
        frame.update(tod, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
        frame.inp[2] = v[0]; frame.inp[3] = v[1]; frame.inp[4] = v[2];
        frame.scroll(T, true);
        for (const [i, gu, gv] of offs) {
          const du = Math.abs(frame.uvX[i] - gu), dv = Math.abs(frame.uvY[i] - gv);
          expect(Math.min(du, 1 - du)).toBeLessThan(1e-6); // the wrapped offsets agree (mod 1)
          expect(Math.min(dv, 1 - dv)).toBeLessThan(1e-6);
          compared++;
        }
      }
    }
    expect(fitted).toBeGreaterThan(15); // the control: the real region has fitted cloud layers, so the comparisons above ran
    expect(compared).toBeGreaterThan(300);
  });
});
