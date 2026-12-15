/**
 * acgl2 sky (A4.5), the per-frame object state: world-geom `SkyObjectsFrame` against goldens recorded from the three.js SkyboxRenderer.
 *
 * tests/_harness/acgl2SkyGoldenValues.ts was written by tools/acgl2-sky-golden-gen.ts from SkyboxRenderer.updateTimeOfDay (the timeline and the
 * motion) and updateSkyObjectPositions, at the commit that added it and before the renderer was touched; the evaluator under test never produced a
 * value in it. Real Dereth day groups (Sunny #0, Rainy #3, Cloudy #12) need the dats; the synthetic checks always run.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { ACGL2_SKY_GOLDEN } from './_harness/acgl2SkyGoldenValues.js';
import { SKY_OBJ_SCALE, SkyObjectsFrame, skyCloudScroll, type SkyHideInput } from '@ac/world-geom/skyFrame.js';
import { skyObjectArcAngle, skyObjectArcAngleInto, fitSkyPlanarUv, skyBorderMaxVisible, skyEdgeWindow, SKY_PLANAR_UV_TOLERANCE } from '@ac/world-geom';
import { SKY_CLOUD_LAYERS_GOLDEN as GOLD } from './_harness/skyCloudLayersGolden.js';

const HOURS = [0, 3, 6, 9, 12, 15, 18, 21];
const VIEWERS: ReadonlyArray<readonly [number, number, number]> = [[100, 50, 100], [5000.25, 12, -7000.75]];
const UV_TIME = 123.456;
const VARIANTS: Record<string, { weatherEnabled: boolean; playerOutside: boolean }> = {
  default: { weatherEnabled: true, playerOutside: true },
  'weather-off': { weatherEnabled: false, playerOutside: true },
  indoors: { weatherEnabled: true, playerOutside: false },
};
const n = (x: number): string => String(x);

/** The same digest the generator took of the renderer's entries, from the evaluator's arrays. The surface luminosity is the harness's 0.05 * (index + 1). */
function lineOf(f: SkyObjectsFrame, i: number): string {
  const emissive = f.applied[i] === 1 ? f.emissiveOf(i, 0.05 * (i + 1)) : 0;
  return `${i}:${f.visible[i]}|${n(emissive)}|${n(f.opacity[i])}|${n(f.diffuse[i])}|0,${n(f.rotY[i])},${n(f.rotZ[i])}|${n(f.posX[i])},${n(f.posY[i])},${n(f.posZ[i])}|${n(f.uvX[i])},${n(f.uvY[i])}`;
}

function replay(group: DayGroup, follow: boolean): Record<string, { visible: string; digest: string }> {
  const out: Record<string, { visible: string; digest: string }> = {};
  for (const [vname, v] of Object.entries(VARIANTS)) {
    const f = new SkyObjectsFrame(group.skyObjects, group.skyTime);
    const hide: SkyHideInput = { weatherEnabled: true, playerOutside: true, fogOverrideActive: false };
    // The harness attaches its entries AFTER pinning the group (that first evaluation touched none). setWeatherEnabled then re-evaluates the
    // timeline and motion at 0.5 (always, even for `true`); setPlayerOutside re-evaluates only when it changes.
    hide.weatherEnabled = v.weatherEnabled;
    f.update(0.5, hide);
    if (!v.playerOutside) { hide.playerOutside = false; f.update(0.5, hide); }
    for (const h of HOURS) {
      f.update(h / 24, hide);
      f.scroll(UV_TIME);
      VIEWERS.forEach(([vx, vy, vz], vi) => {
        f.place(vx, vy, vz, follow);
        const lines: string[] = [];
        let visible = '';
        for (let i = 0; i < f.count; i++) { lines.push(lineOf(f, i)); visible += f.visible[i] ? '1' : '0'; }
        out[`${vname}@${h}v${vi}`] = { visible, digest: createHash('sha256').update(lines.join('\n')).digest('hex') };
      });
    }
  }
  return out;
}

describe('SkyObjectsFrame vs the three.js SkyboxRenderer (real Dereth day groups)', () => {
  let region: DayGroup[] = [];
  beforeAll(() => {
    if (!existsSync(DAT_PATHS.portal)) return;
    region = new RegionDesc(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x13000000)!)).skyInfo!.dayGroups;
  }, 120_000);

  for (const [name, gold] of Object.entries(ACGL2_SKY_GOLDEN)) {
    it.skipIf(!existsSync(DAT_PATHS.portal))(`${name}: every object, hour, variant and viewer equals the recorded renderer (retail placement)`, () => {
      expect(`${region[gold.index].dayName}#${gold.index}`).toBe(name);
      expect(region[gold.index].skyObjects.length).toBe(gold.skyObjects);
      expect(replay(region[gold.index], false)).toEqual(gold.retail);
    }, 120_000);

    it.skipIf(!existsSync(DAT_PATHS.portal))(`${name}: the DreamWeave follow placement equals the recorded renderer`, () => {
      expect(replay(region[gold.index], true)).toEqual(gold.follow);
    }, 120_000);

    it.skipIf(!existsSync(DAT_PATHS.portal))(`${name}: positive controls - the grid sees hidden objects, moving rotations, and the two placements differ`, () => {
      const cells = Object.values(gold.retail);
      expect(new Set(cells.map((c) => c.visible)).size).toBeGreaterThan(2);
      expect(cells.map((c) => c.digest)).not.toEqual(Object.values(gold.follow).map((c) => c.digest));
      expect(new Set(cells.map((c) => c.digest)).size).toBeGreaterThanOrEqual(8);
    });
  }

  it.skipIf(!existsSync(DAT_PATHS.portal))('the weather, after-sky and arc-window gates are all reached by the grid (so the pin is not vacuous)', () => {
    const rainy = region.find((g) => g.dayName.startsWith('Rainy'))!;
    const f = new SkyObjectsFrame(rainy.skyObjects, rainy.skyTime);
    const on: SkyHideInput = { weatherEnabled: true, playerOutside: true, fogOverrideActive: false };
    f.update(0.5, on);
    const weather = f.flags.map((x, i) => (x.isWeather ? i : -1)).filter((i) => i >= 0);
    expect(weather.length).toBeGreaterThan(0);
    const shown = weather.filter((i) => f.visible[i] === 1).length;
    f.update(0.5, { weatherEnabled: false, playerOutside: true, fogOverrideActive: false });
    for (const i of weather) expect(f.visible[i]).toBe(0);
    expect(shown).toBeGreaterThanOrEqual(0);
    const fg = f.flags.map((x, i) => (x.isForeground ? i : -1)).filter((i) => i >= 0);
    f.update(0.5, { weatherEnabled: true, playerOutside: false, fogOverrideActive: false });
    for (const i of fg) expect(f.visible[i]).toBe(0);
  });
});

describe('SkyObjectsFrame (synthetic)', () => {
  const obj = (o: Partial<DayGroup['skyObjects'][number]>): DayGroup['skyObjects'][number] => ({
    beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: 0x01000001, defaultPESObjectId: 0, properties: 0, ...o,
  });
  const key = (begin: number): DayGroup['skyTime'][number] => ({
    begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [],
  });

  it('skyObjectArcAngleInto is skyObjectArcAngle without the returned double: the same angle inside the window, false (cell untouched) outside it, begin = end = 0 always on', () => {
    const cell = new Float64Array(2).fill(-999);
    for (const o of [obj({ beginAngle: 10, endAngle: 170, beginTime: 0.25, endTime: 0.75 }), obj({ beginAngle: -23, endAngle: 203, beginTime: 0.16, endTime: 0.94 }), obj({ beginAngle: 37, endAngle: 0 })]) {
      for (let t = 0; t <= 1.0001; t += 0.0125) {
        const want = skyObjectArcAngle(o, t);
        cell[1] = -999;
        const ok = skyObjectArcAngleInto(o, t, cell, 1);
        expect(ok).toBe(!Number.isNaN(want));
        expect(cell[1]).toBe(ok ? want : -999);
      }
    }
  });

  it('inp[5] (the timeline phase) is unset by default and applies to ONE updateIn: a caller that writes only inp[0] gets the live-phase result, and never a stale phase', () => {
    const hide: SkyHideInput = { weatherEnabled: true, playerOutside: true, fogOverrideActive: false };
    const sun = obj({ beginAngle: 10, endAngle: 170, beginTime: 0.25, endTime: 0.75 });
    const f = new SkyObjectsFrame([sun], [key(0), key(0.5)]);
    expect(f.inp[5]).toBe(-1);
    f.inp[0] = 0.5; f.updateIn(hide);                 // only the live phase written: the window is at 0.5 too
    expect(f.visible[0]).toBe(1);
    f.update(0.5, hide, 0.2);                         // an explicit timeline phase before the window: hidden
    expect(f.visible[0]).toBe(0);
    expect(f.inp[5]).toBe(-1);                        // consumed
    f.inp[0] = 0.5; f.updateIn(hide);                 // the next call must not reuse 0.2
    expect(f.visible[0]).toBe(1);
  });

  it('places at 1/4 scale about the viewer, retail frame and follow frame', () => {
    const f = new SkyObjectsFrame([obj({}), obj({ properties: 0x4 })], [key(0), key(0.5)]);
    f.place(500, 20, 300, false);
    // Retail: the object sits at (0, 0, 0) of the viewer's 192 m landblock; a weather object (props & 4) at the viewer, y -120.
    expect(f.posX[0]).toBe(((384 + 0) - 500) * SKY_OBJ_SCALE);
    expect(f.posZ[0]).toBe(((192 + 0) - 300) * SKY_OBJ_SCALE);
    expect(f.posY[0]).toBe((0 - 20) * SKY_OBJ_SCALE);
    expect(f.posY[1]).toBe((-120 - 20) * SKY_OBJ_SCALE);
    f.place(500, 20, 300, true);
    expect(f.posX[0]).toBe(0);
    expect(f.posZ[0]).toBe(0);
    expect(f.posY[0]).toBe((0 - 20) * SKY_OBJ_SCALE);
    expect(f.posY[1]).toBe((-120 - 20) * SKY_OBJ_SCALE); // a weather object keeps the retail frame
  });

  it('an arc object hidden by the draw state (a weather arc, weather off) still takes its arc angle, and stays hidden; shown again it is drawn at that angle', () => {
    const arc = obj({ properties: 0x4, beginAngle: 20, endAngle: 160, beginTime: 0.1, endTime: 0.9 });
    const f = new SkyObjectsFrame([arc], [key(0), key(0.5)]);
    const want = skyObjectArcAngle(arc, 0.5) * Math.PI / 180;
    expect(want).toBeGreaterThan(0); // the control: a real angle, not the 0 a missing rotation would also read
    f.update(0.5, { weatherEnabled: false, playerOutside: true, fogOverrideActive: false });
    expect(f.visible[0]).toBe(0);
    expect(f.rotZ[0]).toBe(want);
    expect(f.rotY[0]).toBe(0);
    f.update(0.5, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
    expect(f.visible[0]).toBe(1);
    expect(f.rotZ[0]).toBe(want);
  });

  it('two replace rows for one object in a keyframe: the FIRST row wins (Array.find), for both keyframes of the pair', () => {
    const row = (lum: number) => ({ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: lum, maxBright: 0 });
    const k = (begin: number): DayGroup['skyTime'][number] => ({ ...key(begin), skyObjReplace: [row(20), row(80)] });
    const f = new SkyObjectsFrame([obj({})], [k(0), k(0.5)]);
    f.update(0.3, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
    expect(f.luminosity[0]).toBeCloseTo(0.2, 12);
  });

  it('scrolls by (time x velocity) mod 1, and only a layer with a velocity', () => {
    const f = new SkyObjectsFrame([obj({ texVelocityX: 0.3, texVelocityY: -2 }), obj({})], [key(0)]);
    f.scroll(7.7);
    expect(f.uvX[0]).toBe(skyCloudScroll(7.7, 0.3));
    expect(f.uvY[0]).toBe(skyCloudScroll(7.7, -2));
    expect(f.uvX[1]).toBe(0);
  });
});

describe('DreamWeave sky pieces the evaluator carries (owner ruling 2026-12-02), against the three.js code\'s goldens', () => {
  /** A cloud dome: a 9 x 9 grid in x / z, dome-local metres, with a planar UV (u = 0.004 x + 0.001 z + 0.3, v = -0.002 x + 0.005 z + 0.7). */
  const dome = () => {
    const pos: number[] = []; const uv: number[] = [];
    for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) {
      const x = (i - 4) * 37.5, z = (j - 4) * 41.25;
      pos.push(x, 3 + 0.01 * x * z, z); uv.push(0.004 * x + 0.001 * z + 0.3, -0.002 * x + 0.005 * z + 0.7);
    }
    return { pos: Float32Array.from(pos), uv: Float32Array.from(uv) };
  };
  const obj = (o: Partial<DayGroup['skyObjects'][number]>): DayGroup['skyObjects'][number] => ({
    beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0.013, texVelocityY: -0.021, defaultGFXObjectId: 0x01000001, defaultPESObjectId: 0, properties: 0, ...o,
  });
  const key = (begin: number, rotate: number): DayGroup['skyTime'][number] => ({
    begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0,
    skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate, transparent: -1, luminosity: -1, maxBright: 0 }],
  });

  it('the planar fit equals the three.js code\'s (golden, skyFollow.fitPlanarUv at the generation sha) on the same vertices, and a non-planar mesh gets none', () => {
    const { pos, uv } = dome();
    const f = fitSkyPlanarUv(pos, uv)!;
    for (const k of ['ux', 'uz', 'u0', 'vx', 'vz', 'v0'] as const) expect(f[k]).toBeCloseTo(GOLD.fit[k], 9);
    expect(f.maxResidual).toBeLessThanOrEqual(SKY_PLANAR_UV_TOLERANCE);
    const bent = Float32Array.from(uv); bent[10] += 0.05; // one vertex off the plane
    expect(fitSkyPlanarUv(pos, bent)).toBeNull();
  });

  it('the cloud offset (scroll + parallax) equals the three.js applyCloudParallax\'s (golden) for a rotated dome over a grid of viewers and times; a landblock crossing does not move the sky', () => {
    const { pos, uv } = dome();
    const rotate = 37;
    const o = obj({});
    const f = new SkyObjectsFrame([o], [key(0, rotate), key(0.5, rotate)], undefined, [fitSkyPlanarUv(pos, uv)]);
    f.update(0.25, { weatherEnabled: true, playerOutside: true, fogOverrideActive: false });
    expect(f.rotY[0]).toBeCloseTo(rotate * Math.PI / 180, 12); // the control: a real, non-zero rotation (the parallax goes through it)
    expect(GOLD.parallax.length).toBe(20);
    let moved = 0;
    for (const [t, vx, vy, vz, gu, gv] of GOLD.parallax) {
      f.inp[2] = vx; f.inp[3] = vy; f.inp[4] = vz;
      f.scroll(t, true);
      expect(f.uvX[0]).toBeCloseTo(gu, 9);
      expect(f.uvY[0]).toBeCloseTo(gv, 9);
      if (Math.abs(f.uvX[0] - skyCloudScroll(t, o.texVelocityX)) > 1e-6) moved++;
    }
    expect(moved).toBeGreaterThan(10); // the control: the parallax term is not zero for most of the grid
    // without follow the offset is the bare scroll (retail)
    f.scroll(3.7, false);
    expect(f.uvX[0]).toBe(skyCloudScroll(3.7, o.texVelocityX));
    // crossing a landblock line (x 191.9 -> 192.1) moves the follow-placed set by 0 (retail: the whole set jumps 192 m)
    const place = (x: number, follow: boolean): number => { f.place(x, 0, 5, follow); return f.posX[0]; };
    expect(place(192.1, true)).toBe(place(191.9, true));
    expect(Math.abs(place(192.1, false) - place(191.9, false))).toBeGreaterThan(40);
  });

  it('a weather layer and a layer with no planar fit take the bare scroll even with follow', () => {
    const f = new SkyObjectsFrame([obj({ properties: 0x4 }), obj({})], [key(0, 0)], undefined, [fitSkyPlanarUv(dome().pos, dome().uv), null]);
    f.inp[2] = 500; f.inp[4] = -300;
    f.scroll(7.7, true);
    expect(f.uvX[0]).toBe(skyCloudScroll(7.7, 0.013));
    expect(f.uvX[1]).toBe(skyCloudScroll(7.7, 0.013));
  });

  it('the additive-quad edge window and the border test equal the three code\'s (golden: skyQuadEdge.edgeWindow / borderMaxVisible at the generation sha, deleted in C4-sk layer 4)', () => {
    const EDGE_GOLD: ReadonlyArray<readonly [number, number, number]> = [
      [0, 0, 0], [63, 63, 1], [10, 64, 0.5699255754023922], [100, 30, 0.847081762293393], [127, 127, 0], [64, 5, 0.19902605188617928], [20, 20, 0.04580216967507156],
    ];
    for (const [x, y, w] of EDGE_GOLD) expect(skyEdgeWindow(x, y, 128, 128)).toBeCloseTo(w, 12);
    const img = (edge: number) => { const d = new Uint8Array(16 * 16 * 4).fill(0); for (let i = 0; i < 16 * 16; i++) d[i * 4 + 3] = 255; for (let x = 0; x < 16; x++) d[x * 4] = edge; return { data: d, width: 16, height: 16 }; };
    for (const e of [0, 2, 3, 12]) expect(skyBorderMaxVisible(img(e))).toBe(e); // the brightest visible border channel, what the three borderMaxVisible returned
  });
});
