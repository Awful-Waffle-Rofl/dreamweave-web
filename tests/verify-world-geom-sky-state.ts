/**
 * @ac/world-geom skyState - the three.js-free sky STATE evaluator (day-group selection, keyframe lighting and fog, sky object
 * visibility and placement), extracted from SkyboxRenderer (acgl2 M4 prep: the retail sky for both renderers from ONE copy).
 *
 * The pinned values in tests/_harness/worldGeomSkyGoldenValues.ts were recorded from the ORIGINAL SkyboxRenderer by
 * tools/wg-sky-golden-gen.ts at the pre-extraction commit, never by the code under test, over:
 *  - 3 hand-built day groups (always run): 13 variants (default hours 0-23, weather off, indoors, Always Daylight, a minimum
 *    ambient, a fog extension, distance fog off, an environs override snapped, mid-blend, finished, with Always Daylight and with
 *    a fog extension) x their hours;
 *  - 4 real day groups of the Dereth region (need the dats): Sunny #0, Rainy #3, Clear #8, Cloudy #12, same grid;
 *  - the skyObjectFrame placement grid.
 * Each case is checked through the renderer.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import * as G from './_harness/worldGeomSkyGrids.js';
import { REAL_SKY_GOLDEN, SKY_FRAME_GOLDEN, SYNTH_SKY_GOLDEN } from './_harness/worldGeomSkyGoldenValues.js';

const quiet = <T>(f: () => T): T => {
  const log = console.log;
  console.log = () => {};
  try { return f(); } finally { console.log = log; }
};

describe('@ac/world-geom skyState - hand-built day groups vs the pre-extraction renderer', () => {
  const groups = G.syntheticGroups();

  it('pins every hand-built group, variant and hour (the golden table is complete)', () => {
    expect(groups.map((g) => g.dayName).sort()).toEqual(Object.keys(SYNTH_SKY_GOLDEN).sort());
    const want = G.variants().flatMap((v) => v.hours.map((h) => `${v.name}@${h}`)).sort();
    for (const g of groups) expect(Object.keys(SYNTH_SKY_GOLDEN[g.dayName]).sort()).toEqual(want);
  });

  groups.forEach((g, index) => {
    it(`${g.dayName}: the renderer lights, fogs and places exactly what the old renderer did`, () => {
      const got = quiet(() => G.recordGroup(groups, index));
      expect(got).toEqual(SYNTH_SKY_GOLDEN[g.dayName]);
    });
  });

  it('positive controls: the grid reaches hidden weather, the after-sky gate, a fog-off keyframe and a finished override', () => {
    const all = Object.entries(SYNTH_SKY_GOLDEN.SynthSunny);
    const vis = (k: string): string => SYNTH_SKY_GOLDEN.SynthSunny[k].visible;
    expect(vis('default@12')[4]).toBe('1');
    expect(vis('weather-off@12')[4]).toBe('0');
    expect(vis('indoors@12')[5]).toBe('0');
    expect(vis('override-snap@12')[3]).toBe('0');
    expect(all.some(([, s]) => s.fog.includes('wf=0'))).toBe(false);
    expect(Object.values(SYNTH_SKY_GOLDEN.SynthNoFog).some((s) => s.fog.includes('wf=0'))).toBe(true);
    expect(SYNTH_SKY_GOLDEN.SynthSunny['override-done@12'].fog).toContain('tr=1');
    expect(new Set(all.map(([, s]) => s.light)).size).toBeGreaterThan(40);
  });

  it('the placement grid (skyObjectFrame) matches the old placement', () => {
    expect(G.frameGrid()).toEqual(SKY_FRAME_GOLDEN);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom skyState - real Dereth day groups vs the pre-extraction renderer', () => {
  let region: DayGroup[] = [];
  beforeAll(() => {
    region = new RegionDesc(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x13000000)!)).skyInfo!.dayGroups;
  }, 120_000);

  for (const [name, gold] of Object.entries(REAL_SKY_GOLDEN)) {
    it(`${name}: the renderer lights, fogs and places exactly what the old renderer did`, () => {
      expect(region[gold.index].skyTime.length).toBe(gold.keyframes);
      expect(region[gold.index].skyObjects.length).toBe(gold.skyObjects);
      expect(`${region[gold.index].dayName}#${gold.index}`).toBe(name);
      const got = quiet(() => G.recordGroup(region, gold.index));
      expect(got).toEqual(gold.states);
    }, 120_000);
  }
});
