/**
 * Fixtures for the @ac/world-geom skyState golden test (tests/verify-world-geom-sky-state.ts).
 *
 * The question the carved functions answer: for a day group, an hour, and the options the player can change (weather on or
 * off, indoors, Always Daylight, an environs override, a fog extension, distance fog off), what do the sun, the ambient, the
 * fog and every sky object end up as? The old answer is whatever the three.js SkyboxRenderer wrote onto its lights, its fog, the
 * scene background and its sky object entries; the goldens (worldGeomSkyGoldenValues.ts) are the text of those fields, recorded
 * by driving that renderer before the three cutover. This file no longer imports it.
 *
 * Numbers are written with String(n) (shortest round-trip text), so an equal string means a bit-equal double.
 */
import type { DayGroup, SkyDesc, SkyObject, SkyTimeOfDay, GameTime } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import type { EnvironOverride } from '@ac/world-geom/skyState.js';

/** The hours every default-option grid walks (hour h is the day phase h / 24). */
export const HOURS = Array.from({ length: 24 }, (_, h) => h);
/** The hours the option variants walk. */
export const OPTION_HOURS = [0, 6, 12, 18];

/** A long day, so update(dt) leaves the phase effectively where updateTimeOfDay put it. */
export const GAME_TIME = { dayLength: 1e9, zeroTimeOfYear: 0, zeroYear: 10, daysPerYear: 360 } as unknown as GameTime;

const rep = (objectIndex: number, luminosity: number, maxBright: number, transparent: number, rotate = 0): SkyTimeOfDay['skyObjReplace'][number] =>
  ({ objectIndex, gfxObjId: 0, rotate, transparent, luminosity, maxBright });

const key = (
  begin: number, dirBright: number, dirHeading: number, dirPitch: number, dirColor: number, ambBright: number, ambColor: number,
  minFog: number, maxFog: number, fogColor: number, worldFog: number, skyObjReplace: SkyTimeOfDay['skyObjReplace'],
): SkyTimeOfDay => ({
  begin, dirBright, dirHeading, dirPitch, dirColor, ambBright, ambColor, minWorldFog: minFog, maxWorldFog: maxFog, worldFogColor: fogColor, worldFog, skyObjReplace,
});

const obj = (o: Partial<SkyObject>): SkyObject => ({
  beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: 0x01000001, defaultPESObjectId: 0, properties: 0, ...o,
});

/**
 * Three hand-built day groups (always run in CI). They cover: a base sky (transparent -1 in a replace), an arc sun with a
 * begin/end window, an arc object with no window, a cloud layer (texture velocity), a weather object (0x4), an after-sky weather
 * object (0x1 | 0x4), a before-sky cloud bank hidden under a fog override (0x2), a static overlay with a rotate replace, and a
 * Setup-style window object; keyframes that wrap midnight, an unsorted-looking close pair, and a world_fog = 0 keyframe.
 */
export function syntheticGroups(): DayGroup[] {
  const sunny: DayGroup = {
    chanceOfOccur: 5, dayName: 'SynthSunny',
    skyObjects: [
      obj({ properties: 0 }),                                                       // 0 base sky (replace transparent -1)
      obj({ beginTime: 0.25, endTime: 0.75, beginAngle: 10, endAngle: 170 }),       // 1 sun, windowed arc
      obj({ beginAngle: 5, endAngle: 95 }),                                         // 2 moon, arc without a window
      obj({ texVelocityX: 0.01, texVelocityY: -0.02, properties: 0x2 }),           // 3 cloud bank, hidden under a fog override
      obj({ properties: 0x4 }),                                                     // 4 weather
      obj({ properties: 0x5 }),                                                     // 5 after-sky weather
      obj({ properties: 0 }),                                                       // 6 star overlay with a rotate replace
      obj({ beginTime: 0.3, endTime: 0.3, properties: 0x8 }),                       // 7 begin == end, props 0x8
    ],
    skyTime: [
      key(0.0, 0.25, 90, 0.9, 0xffdcdcdc, 0.40, 0xffc864ff, 0, 400, 0xff171728, 1,
        [rep(0, 100, -1, -1), rep(1, 50, 80, 0), rep(2, 30, 60, 10), rep(3, 40, 90, 20), rep(4, 10, 20, 0), rep(5, 10, 20, 0), rep(6, 80, 100, 0, 15), rep(7, 0, 0, -1)]),
      key(0.25, 0.55, 80, 30, 0xfffad797, 0.38, 0xffe6c8ff, 100, 1200, 0xff808aa0, 1,
        [rep(0, 100, -1, -1), rep(1, 90, 100, 5), rep(2, 20, 50, 40), rep(3, 60, 100, 30), rep(4, 20, 30, 50), rep(6, 0, 0, 100, 40)]),
      key(0.5, 0.80, 90, 90, 0xfffad797, 0.35, 0xffe6e6ff, 150, 2400, 0xffc3c8dc, 1,
        [rep(0, 100, -1, -1), rep(1, 100, 100, 0), rep(3, 70, 100, 40), rep(4, 30, 40, 60), rep(5, -1, -1, -1), rep(6, 0, 0, 100)]),
      key(0.75, 0.50, 260, 25, 0xffe8a070, 0.37, 0xffd0b4e0, 120, 1500, 0xffa07860, 1,
        [rep(0, 100, -1, -1), rep(1, 70, 90, 10), rep(2, 50, 70, 5), rep(6, 60, 100, 20, 200)]),
      key(0.999, 0.25, 90, 0.9, 0xffdcdcdc, 0.40, 0xffc864ff, 0, 400, 0xff171728, 1, [rep(0, 100, -1, -1)]),
    ],
  };
  const rainy: DayGroup = {
    chanceOfOccur: 3, dayName: 'SynthRainy',
    skyObjects: [
      obj({ properties: 0 }),
      obj({ properties: 0x5, texVelocityY: -2 }),                                   // after-sky rain sheet
      obj({ properties: 0x4, texVelocityX: 0.05 }),                                 // weather cloud layer
      obj({ beginAngle: 20, endAngle: 160, beginTime: 0.2, endTime: 0.8 }),
    ],
    skyTime: [
      key(0.1, 0.20, 100, 5, 0xff909090, 0.45, 0xffa0a0b0, 0, 300, 0xff303840, 1, [rep(0, 100, -1, -1), rep(1, 100, 100, 0), rep(2, 80, 90, 10), rep(3, 20, 30, 70)]),
      key(0.4, 0.35, 90, 45, 0xffb0b0b0, 0.42, 0xffc0c0d0, 20, 700, 0xff687078, 1, [rep(0, 100, -1, -1), rep(1, 100, 100, 20), rep(2, 90, 90, 30), rep(3, 40, 60, 40)]),
      key(0.7, 0.30, 270, 20, 0xffa09090, 0.43, 0xffb0a0b0, 10, 500, 0xff504850, 1, [rep(0, 100, -1, -1), rep(1, 90, 100, 40)]),
    ],
  };
  const noFog: DayGroup = {
    chanceOfOccur: 1, dayName: 'SynthNoFog',
    skyObjects: [obj({ properties: 0 }), obj({ beginAngle: 0, endAngle: 180, beginTime: 0.1, endTime: 0.9 })],
    skyTime: [
      key(0.0, 0.30, 0, 10, 0xffffffff, 0.30, 0xff808080, 0, 100, 0xff000000, 1, [rep(0, 100, -1, -1)]),
      key(0.5, 0.90, 180, 80, 0xffffffff, 0.50, 0xffffffff, 50, 900, 0xffffffff, 0, [rep(0, 100, -1, -1), rep(1, 100, 100, 0)]),
      key(0.8, 0.40, 270, 15, 0xff00ff00, 0.20, 0xff0000ff, 5, 50, 0xff123456, 0, [rep(0, 100, -1, -1)]),
    ],
  };
  return [sunny, rainy, noFog];
}

export function descOf(groups: DayGroup[]): SkyDesc {
  return { tickSize: 0.8, lightTickSize: 15, dayGroups: groups };
}

/** The variants a case is driven through: a name, the hours it walks and its extra ticks (the options each sets are in the test's PURE_VARIANTS). */
export interface Variant {
  name: string;
  hours: number[];
  /** After updateTimeOfDay(hour): extra ticks (update(dt) calls) before the state is read. */
  ticks?: number;
}

export const RED_OVERRIDE: EnvironOverride = { fogColor: 0xc01010, fogMin: 5, fogMax: 150, ambientColor: 0x601010, ambientLevel: 0.9 };

export function variants(): Variant[] {
  return [
    { name: 'default', hours: HOURS },
    { name: 'weather-off', hours: HOURS },
    { name: 'indoors', hours: OPTION_HOURS },
    { name: 'indoors-weather-off', hours: OPTION_HOURS },
    { name: 'always-daylight', hours: OPTION_HOURS },
    { name: 'min-ambient', hours: OPTION_HOURS },
    { name: 'fog-extension', hours: OPTION_HOURS },
    { name: 'fog-off', hours: OPTION_HOURS },
    { name: 'override-snap', hours: OPTION_HOURS },
    // Mid-transition: three ticks of 0.8 s each step the shared transition by 0.04 per light/fog tick.
    { name: 'override-blend3', hours: OPTION_HOURS, ticks: 3 },
    { name: 'override-done', hours: OPTION_HOURS, ticks: 40 },
    { name: 'override-daylight', hours: OPTION_HOURS, ticks: 5 },
    { name: 'override-extension', hours: OPTION_HOURS, ticks: 6 },
  ];
}

/**
 * The flags the ORIGINAL initSkyObjects derived for each sky object (SkyboxRenderer.ts, the block after createMesh), copied
 * here as the reference, so the pure classifier is checked against them rather than against itself.
 */
export function oldFlags(group: DayGroup, i: number): { isBaseSky: boolean; isStaticOverlay: boolean; isWeather: boolean; hideOnFogOverride: boolean; isArc: boolean; isCloud: boolean; isForeground: boolean } {
  const skyObj = group.skyObjects[i];
  let isBaseSky = false;
  for (const st of group.skyTime) {
    const r = st.skyObjReplace.find((x) => x.objectIndex === i);
    if (r && r.transparent === -1) { isBaseSky = true; break; }
  }
  const isArc = skyObj.beginAngle !== 0 || skyObj.endAngle !== 0;
  const isCloud = skyObj.texVelocityX !== 0 || skyObj.texVelocityY !== 0;
  const props = (skyObj.properties ?? 0) >>> 0;
  const isWeather = (props & 0x4) !== 0;
  const isForeground = (props & 0x1) !== 0;
  const isStaticOverlay = !isBaseSky && !isArc && !isCloud && !isWeather;
  return { isBaseSky, isStaticOverlay, isWeather, hideOnFogOverride: (props & 0x2) !== 0 && !isForeground, isArc, isCloud, isForeground };
}

export interface State { light: string; fog: string; objects: string; visible: string }
