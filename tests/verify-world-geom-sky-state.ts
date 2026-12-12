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
 * Each case is checked twice: through the renderer (the old renderer's recorded fields) and through the pure functions, replaying
 * the renderer's own sequence of hours (the sticky material state, the rotation and the fog persist from hour to hour).
 * The day-group hash, the game-clock day and the solo-mode clock are pinned against grids computed from the old code
 * (tests/_harness/worldGeomSkyDayGoldenValues.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { LSCAPE_LIGHT_MINIMUM } from '../packages/renderer/src/models/RetailLighting.js';
import * as G from './_harness/worldGeomSkyGrids.js';
import { REAL_SKY_GOLDEN, SKY_FRAME_GOLDEN, SYNTH_SKY_GOLDEN } from './_harness/worldGeomSkyGoldenValues.js';
import {
  ABSOLUTE_DAY_GOLDEN, CLOCK_TICKS, CLOCK_TIMES, DAY_GROUP_DAYS, DAY_GROUP_INDEX_GOLDEN, EMU_MS, EMU_TICKS_GOLDEN,
} from './_harness/worldGeomSkyDayGoldenValues.js';
import {
  absoluteDayFromClock, aceEmuTicksNow, applySkyReplace, retailDayGroupIndex, skyDirBrightnessAt, skyFogTick, skyLightTick,
  skyObjectHasArc, skyObjectArcAngle, skyObjectDrawState, stepOverrideTransition, skyTickSchedule, skyObjectFlags, skyObjectFrameRaw, skyObjectHiddenByState, skyObjectStaticRotate, skyReplaceAt, skySunDirection,
  findTimeSlot, type EnvironOverride, type SkyFogExtension, type SkyMaterialState, type SkyObjectFrameRaw,
} from '@ac/world-geom/skyState.js';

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

// ---- the pure path -------------------------------------------------------------------------------------------------------

/** What each recorded variant sets on the renderer, as the pure functions' inputs. */
interface PureOpts {
  weatherEnabled: boolean; playerOutside: boolean; alwaysDaylight: boolean; minAmbient: number; fogEnabled: boolean;
  extension: SkyFogExtension | null; override: EnvironOverride | null;
}
const BASE: PureOpts = { weatherEnabled: true, playerOutside: true, alwaysDaylight: false, minAmbient: LSCAPE_LIGHT_MINIMUM, fogEnabled: true, extension: null, override: null };
const PURE_VARIANTS: Record<string, Partial<PureOpts>> = {
  default: {},
  'weather-off': { weatherEnabled: false },
  indoors: { playerOutside: false },
  'indoors-weather-off': { weatherEnabled: false, playerOutside: false },
  'always-daylight': { alwaysDaylight: true },
  'min-ambient': { minAmbient: 0.7 },
  'fog-extension': { extension: (r) => ({ near: r.near * 0.5 + 3, far: r.far * 2 }) },
  'fog-off': { fogEnabled: false },
  'override-snap': { override: G.RED_OVERRIDE },
  'override-blend3': { override: G.RED_OVERRIDE },
  'override-done': { override: G.RED_OVERRIDE },
  'override-daylight': { override: G.RED_OVERRIDE, alwaysDaylight: true },
  'override-extension': { override: G.RED_OVERRIDE, extension: (r) => ({ near: r.near, far: r.far * 3 }) },
};
/** The variants that run update(0.9) this many times after each updateTimeOfDay (the recorded `ticks`). */
const PURE_TICKS: Record<string, number> = { 'override-blend3': 3, 'override-done': 40, 'override-daylight': 5, 'override-extension': 6 };

/**
 * The renderer evaluates its sky objects once at phase 0.5 when these options are applied (setWeatherEnabled runs a full
 * updateTimeOfDay; setPlayerOutside and the fog-override flag run the object pass only), and the sticky material state carries
 * on from there. Each step is the option state at that moment and whether the motion pass ran too.
 */
const OVERRIDE_PRE = [{ weatherEnabled: true, playerOutside: true, fogOverrideActive: true, motion: false }];
const PRE_STEPS: Record<string, Array<{ weatherEnabled: boolean; playerOutside: boolean; fogOverrideActive: boolean; motion: boolean }>> = {
  'weather-off': [{ weatherEnabled: false, playerOutside: true, fogOverrideActive: false, motion: true }],
  indoors: [{ weatherEnabled: true, playerOutside: false, fogOverrideActive: false, motion: false }],
  'indoors-weather-off': [
    { weatherEnabled: false, playerOutside: true, fogOverrideActive: false, motion: true },
    { weatherEnabled: false, playerOutside: false, fogOverrideActive: false, motion: false },
  ],
  'override-snap': OVERRIDE_PRE, 'override-blend3': OVERRIDE_PRE, 'override-done': OVERRIDE_PRE, 'override-daylight': OVERRIDE_PRE, 'override-extension': OVERRIDE_PRE,
};

const n = (x: number): string => String(x);
const rgbText = (c: { r: number; g: number; b: number }): string => `${n(c.r)},${n(c.g)},${n(c.b)}`;

/** `emi`, `opa` and `dif` are the material values: untouched (0, 1, 1) until the first pass that is not hidden by state. */
interface EntryState { mat: SkyMaterialState; visible: boolean; rot: [number, number, number]; surfaceLuminosity: number; emi: number; opa: number; dif: number }

/**
 * The pure replay of one variant over its hours: the same text the renderer path records. It carries the renderer's state from
 * hour to hour (the sticky material state, the rotations, the fog, the override transition, the tick clock and schedule), using
 * only skyState functions for every decision.
 */
function pureVariant(groups: DayGroup[], index: number, name: string, hours: number[]): Record<string, G.State> {
  const group = groups[index];
  const o: PureOpts = { ...BASE, ...PURE_VARIANTS[name] };
  const flags = group.skyObjects.map((so, i) => skyObjectFlags(so, group.skyTime, i));
  const entries: EntryState[] = group.skyObjects.map((_, i) => ({ mat: { luminosity: null, diffuse: null, translucency: null }, visible: true, rot: [0, 0, 0], surfaceLuminosity: 0.05 * (i + 1), emi: 0, opa: 1, dif: 1 }));
  const fogOverrideActive = o.override !== null;
  const fog = { color: new THREE.Color(0, 0, 0), near: 1, far: 2 };
  // setSceneBackground publishes the renderer's never-written fog colour (a default THREE.Color: white) as the backdrop.
  const bg = new THREE.Color(1, 1, 1);
  let wf = 1;
  // makeSky pins the group before the variant's options apply: that evaluates the sky once at phase 0.5, plain.
  const pinned = skyFogTick(group.skyTime, 0.5, { override: null, overrideTransition: 0, extension: null });
  if (pinned.on) {
    fog.color.setRGB(pinned.color.r, pinned.color.g, pinned.color.b, THREE.SRGBColorSpace);
    fog.near = pinned.near; fog.far = pinned.far;
    bg.setRGB(pinned.color.r, pinned.color.g, pinned.color.b, THREE.SRGBColorSpace);
  } else wf = 0;

  let tod = 0.5;
  let tr = 0;
  let tickClock = 0;
  const sched = { nextTick: 0, nextLightTick: 0 };
  const due = { tick: false, light: false };
  let lightBody = '';
  const draw = { emissive: 0, diffuse: 1, opacity: 1, visible: true };
  const dayLength = (G.GAME_TIME as unknown as { dayLength: number }).dayLength;

  const evalLight = (advance: boolean): void => {
    const lt = skyLightTick(group.skyTime, tod, { minAmbient: o.minAmbient, override: o.override, overrideTransition: tr, alwaysDaylight: o.alwaysDaylight });
    if (lt.overrideBlending && advance) tr = stepOverrideTransition(tr);
    const sun = lt.sun;
    const dir = skySunDirection(sun.dirHeading, sun.dirPitch);
    lightBody = `sun=${n(sun.dirBright)}|${rgbText(sun.dirColor)}|${n(dir.x * 200)},${n(dir.y * 200)},${n(dir.z * 200)} amb=${n(lt.ambLevel)}|${rgbText(lt.ambColor)}`;
  };
  const evalFog = (advance: boolean): void => {
    if (!o.fogEnabled) return;
    const ft = skyFogTick(group.skyTime, tod, { override: o.override, overrideTransition: tr, extension: o.extension });
    wf = ft.on ? 1 : 0;
    if (!ft.on) return;
    if (ft.overrideBlending && advance) tr = stepOverrideTransition(tr);
    fog.color.setRGB(ft.color.r, ft.color.g, ft.color.b, THREE.SRGBColorSpace);
    fog.near = ft.near; fog.far = ft.far;
    bg.setRGB(ft.color.r, ft.color.g, ft.color.b, THREE.SRGBColorSpace);
  };
  const framePass = (t: number, st: { weatherEnabled: boolean; playerOutside: boolean; fogOverrideActive: boolean }): void => {
    const { prev, next, frac } = findTimeSlot(group.skyTime, t);
    group.skyObjects.forEach((so, i) => {
      const e = entries[i];
      const f = flags[i];
      if (skyObjectHiddenByState(f.isWeather, so.properties, f.hideOnFogOverride, st)) { e.visible = false; return; }
      applySkyReplace(e.mat, skyReplaceAt(prev, next, i, frac));
      skyObjectDrawState(e.mat, f.isBaseSky, e.surfaceLuminosity, draw);
      e.emi = draw.emissive; e.dif = draw.diffuse; e.opa = draw.opacity; e.visible = draw.visible;
      if (skyObjectHasArc(so) && Number.isNaN(skyObjectArcAngle(so, t))) { e.visible = false; return; }
      const rotate = skyObjectStaticRotate(so, prev, i);
      if (rotate !== 0) e.rot = [0, rotate * Math.PI / 180, 0];
    });
  };
  const motionPass = (t: number): void => {
    group.skyObjects.forEach((so, i) => {
      if (!skyObjectHasArc(so)) return;
      const angle = skyObjectArcAngle(so, t);
      if (!Number.isNaN(angle)) entries[i].rot = [0, 0, angle * Math.PI / 180];
    });
  };
  const state = { weatherEnabled: o.weatherEnabled, playerOutside: o.playerOutside, fogOverrideActive };
  for (const step of PRE_STEPS[name] ?? []) { framePass(0.5, step); if (step.motion) motionPass(0.5); }

  const out: Record<string, G.State> = {};
  for (const h of hours) {
    // updateTimeOfDay: the light and fog evaluated at once (the transition is not stepped), then the objects and their motion.
    tod = (((h / 24) % 1.0) + 1.0) % 1.0;
    evalLight(false);
    evalFog(false);
    framePass(tod, state);
    motionPass(tod);
    // update(0.9) x ticks: the phase advances, the objects follow every frame, the tick schedule decides the light and fog ticks.
    for (let k = 0; k < (PURE_TICKS[name] ?? 0); k++) {
      tickClock += 0.9;
      const next = tod + 0.9 / dayLength;
      tod = ((next % 1.0) + 1.0) % 1.0;
      framePass(tod, state);
      skyTickSchedule(sched, tickClock, 0.8, 15, due);
      if (due.tick) {
        if (due.light) evalLight(true);
        evalFog(true);
      }
      motionPass(tod);
    }
    const lines = entries.map((e, i) => `${i}:${e.visible ? 1 : 0}|${n(e.emi)}|${n(e.opa)}|${n(e.dif)}|${n(e.rot[0])},${n(e.rot[1])},${n(e.rot[2])}`);
    out[`${name}@${h}`] = {
      light: `${lightBody} sb=${n(skyDirBrightnessAt(group.skyTime, tod))}`,
      fog: `fog=${rgbText(fog.color)}|${n(fog.near)}|${n(fog.far)} bg=${rgbText(bg)} wf=${wf} tr=${n(tr)}`,
      objects: createHash('sha256').update(lines.join('\n')).digest('hex'),
      visible: entries.map((e) => (e.visible ? '1' : '0')).join(''),
    };
  }
  return out;
}

/** Every replayable variant of a group, against the golden entries of the old renderer. */
function expectPureMatchesGolden(groups: DayGroup[], index: number, golden: Record<string, G.State>): number {
  let compared = 0;
  for (const v of G.variants()) {
    if (!(v.name in PURE_VARIANTS)) continue;
    const got = pureVariant(groups, index, v.name, v.hours);
    for (const [k, st] of Object.entries(got)) {
      expect(st, k).toEqual(golden[k]);
      compared++;
    }
  }
  return compared;
}

describe('@ac/world-geom skyState - the pure functions vs the pre-extraction renderer', () => {
  const groups = G.syntheticGroups();

  groups.forEach((g, index) => {
    it(`${g.dayName}: lighting, fog, visibility and rotation from the pure functions equal what the old renderer did`, () => {
      // all 13 variants replayed: 24 + 24 + 11 x 4 hours.
      expect(expectPureMatchesGolden(groups, index, SYNTH_SKY_GOLDEN[g.dayName])).toBe(24 * 2 + 4 * 11);
    });
  });

  it('a finished override (transition 1) takes the override fog distances and colour exactly as the old fog tick did', () => {
    const g = groups[0];
    for (const h of G.OPTION_HOURS) {
      const t = h / 24;
      const gold = SYNTH_SKY_GOLDEN.SynthSunny[`override-done@${h}`];
      const ft = skyFogTick(g.skyTime, t, { override: G.RED_OVERRIDE, overrideTransition: 1, extension: null });
      if (!ft.on) throw new Error('world fog is on in SynthSunny');
      const c = new THREE.Color().setRGB(ft.color.r, ft.color.g, ft.color.b, THREE.SRGBColorSpace);
      expect(gold.fog.startsWith(`fog=${rgbText(c)}|${n(ft.near)}|${n(ft.far)} `)).toBe(true);
    }
  });

  it('skyObjectFlags equals the flags the old initSkyObjects derived, for every object of every hand-built group', () => {
    for (const g of groups) {
      g.skyObjects.forEach((so, i) => expect(skyObjectFlags(so, g.skyTime, i)).toEqual(G.oldFlags(g, i)));
    }
  });

  it('skyObjectFrameRaw reproduces the old placement grid', () => {
    const viewers = [[0, 0, 0], [100, 50, 100], [191.9, 300, 191.9], [192, -5, 192], [-1, 20, -1], [-193, 1000, 385.5], [5000.25, 12, -7000.75]];
    const got: Record<string, string> = {};
    const f: SkyObjectFrameRaw = { cellX: 0, cellY: 0, cellZ: 0, localX: 0, localY: 0, localZ: 0 };
    for (const props of [0, 0x1, 0x2, 0x4, 0x5, 0xc, 0xd, 0x8]) {
      viewers.forEach(([x, y, z], vi) => {
        skyObjectFrameRaw(props, x, y, z, f);
        got[`p${props}v${vi}`] = `${n(f.cellX)},${n(f.cellY)},${n(f.cellZ)}|${n(f.localX)},${n(f.localY)},${n(f.localZ)}`;
      });
    }
    expect(got).toEqual(SKY_FRAME_GOLDEN);
  });

  it('retailDayGroupIndex, absoluteDayFromClock and aceEmuTicksNow equal the old code over the pinned grids', () => {
    for (const [count, want] of Object.entries(DAY_GROUP_INDEX_GOLDEN)) {
      expect(DAY_GROUP_DAYS.map((d) => retailDayGroupIndex(d, Number(count))), `groups=${count}`).toEqual(want);
    }
    CLOCK_TIMES.forEach((gt, i) => expect(CLOCK_TICKS.map((k) => absoluteDayFromClock(k, gt)), `clock t${i}`).toEqual(ABSOLUTE_DAY_GOLDEN[`t${i}`]));
    expect(EMU_MS.map((ms) => aceEmuTicksNow(ms))).toEqual(EMU_TICKS_GOLDEN);
  });

  it('skyTickSchedule keeps the old boundary rules: a tick is due at equality, the light tick only strictly after', () => {
    // The old update(): `nextTick <= tickClock` opens the tick; inside it `nextLightTick < tickClock` opens the light tick.
    const due = { tick: false, light: false };
    const sched = { nextTick: 1.6, nextLightTick: 1.6 };
    expect({ ...skyTickSchedule(sched, 1.6, 0.8, 15, due) }).toEqual({ tick: true, light: false });
    expect(sched).toEqual({ nextTick: 2.4000000000000004, nextLightTick: 1.6 });
    expect({ ...skyTickSchedule(sched, 2.4000000000000004, 0.8, 15, due) }).toEqual({ tick: true, light: true });
    expect(sched.nextLightTick).toBe(15 + 2.4000000000000004);
    expect({ ...skyTickSchedule(sched, 2.5, 0.8, 15, due) }).toEqual({ tick: false, light: false });
  });

  it('skyObjectDrawState: the base sky never takes a translucency and always draws; others fade and stop at 1', () => {
    const out = { emissive: 0, diffuse: 0, opacity: 0, visible: false };
    expect({ ...skyObjectDrawState({ luminosity: 0.5, diffuse: null, translucency: 0.5 }, true, 0.2, out) }).toEqual({ emissive: 0.5, diffuse: 1, opacity: 1, visible: true });
    expect({ ...skyObjectDrawState({ luminosity: 0.5, diffuse: null, translucency: 1 }, true, 0.2, out) }).toEqual({ emissive: 0.5, diffuse: 1, opacity: 1, visible: true });
    expect({ ...skyObjectDrawState({ luminosity: null, diffuse: 0.7, translucency: 0.5 }, false, 0.2, out) }).toEqual({ emissive: 0.2, diffuse: 0.7, opacity: 0.5, visible: true });
    expect({ ...skyObjectDrawState({ luminosity: null, diffuse: null, translucency: 1 }, false, 0.2, out) }).toEqual({ emissive: 0.2, diffuse: 1, opacity: 0, visible: false });
    expect(skyObjectDrawState({ luminosity: null, diffuse: null, translucency: null }, false, 0.2, out)).toEqual({ emissive: 0.2, diffuse: 1, opacity: 1, visible: true });
  });

  it('positive controls: the pinned day grids reach every group and a negative-hash day', () => {
    expect(new Set(DAY_GROUP_INDEX_GOLDEN['20']).size).toBe(20);
    expect(new Set(DAY_GROUP_INDEX_GOLDEN['3']).size).toBe(3);
    expect(CLOCK_TIMES.some((t) => !(t.dayLength > 0))).toBe(true);
    expect(new Set(ABSOLUTE_DAY_GOLDEN.t0).size).toBeGreaterThan(8);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom skyState - the pure functions vs the old renderer, real Dereth day groups', () => {
  let region: DayGroup[] = [];
  beforeAll(() => {
    region = new RegionDesc(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x13000000)!)).skyInfo!.dayGroups;
  }, 120_000);

  for (const [name, gold] of Object.entries(REAL_SKY_GOLDEN)) {
    it(`${name}: lighting, fog, visibility and rotation from the pure functions equal what the old renderer did`, () => {
      expect(expectPureMatchesGolden(region, gold.index, gold.states)).toBe(24 * 2 + 4 * 11);
      region[gold.index].skyObjects.forEach((so, i) => expect(skyObjectFlags(so, region[gold.index].skyTime, i)).toEqual(G.oldFlags(region[gold.index], i)));
    }, 120_000);
  }
});
