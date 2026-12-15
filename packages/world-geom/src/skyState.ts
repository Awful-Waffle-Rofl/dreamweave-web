/**
 * The retail sky's STATE evaluator, three.js-free: which day group a day hashes to, the keyframe pair bracketing a day phase,
 * the sun / ambient / fog values it interpolates to (with the server's environs override, Always Daylight and the ambient
 * floor), and whether and where each sky object is drawn (weather and after-sky flags, the arc window, the static rotation, the
 * placement frame). Raw DAT values in, raw numbers out (colours are 0..1 channel triples of the DAT byte / 255; no three.js
 * type anywhere), so the three.js renderer (SkyboxRenderer) and acgl2 evaluate the sky from ONE copy.
 *
 * Extracted without a behaviour change from effects/SkyboxRenderer.ts; tests/verify-world-geom-sky-state.ts pins every value
 * against goldens recorded from the old renderer. Every formula keeps its original float order, because the renderer's
 * outputs are compared as exact text.
 *
 * Retail references: SkyDesc::GetLighting @ 00500a80, SkyDesc::GetWorldFog @ 00500ce0, SkyDesc::CalcPresentDayGroup @ 00500e10,
 * SkyDesc::GetSky @ 00501ec0, GameSky::UseTime @ 005075b0, GameSky::UpdatePosition @ 00506dd0, GameSky::Draw @ 00506ff0,
 * LScape::UseTime @ 00505880, set_landscape_lighting @ 005054d0.
 */
import type { SkyObject, SkyTimeOfDay } from '@ac/dat-parser/file-types/RegionDesc.js';

/** A colour as raw 0..1 channels (the DAT byte / 255, no colour-space conversion). */
export interface SkyRgb { r: number; g: number; b: number }

/**
 * DECOMP.environs-ambient-additive - the server EnvironChange override as retail stores it (`LScape::m_override_fog_color /
 * _fog_min / _fog_max / _ambient_color / _ambient_level`, set by CPlayerSystem::Handle_Admin__Environs @ 0055de20). Colours
 * are 0xRRGGBB.
 */
export interface EnvironOverride {
  fogColor: number;
  fogMin: number;
  fogMax: number;
  ambientColor: number;
  ambientLevel: number;
}

/** LScape::UseTime's `m_override_transition += ___real_3d23d70a` (0.04f) per tick. */
export const ENVIRON_OVERRIDE_TRANSITION_STEP = Math.fround(0.04);

/**
 * The sun before any landscape is loaded: `PrimD3DRender::InitializeLights` @ 0059abf0 writes `Render::world_lights.sunlight` =
 * (0, 0, 0xbf800000 = -1) in AC axes and `sunlight_color` = 1.0 white; its length is the brightness.
 */
export const RETAIL_INITIAL_SUNLIGHT = { x: 0, y: 0, z: -1 } as const;
export const RETAIL_INITIAL_SUNLIGHT_BRIGHTNESS = Math.hypot(RETAIL_INITIAL_SUNLIGHT.x, RETAIL_INITIAL_SUNLIGHT.y, RETAIL_INITIAL_SUNLIGHT.z);

/**
 * The fog before any landscape is loaded (VISUAL.sylsfear-canopy-bright-cards.a): `RenderDeviceD3D::SetDefaultDeviceStates`
 * @ 0059ffe0 sets `SetFFFogProperties(RGBAColor_White, 0.0, 1000.0)`, and only the `LScape::UseTime` @ 00505880 fog tick (gated
 * by `loaded_cell_id != 0`) sets it again. Fog is ON for every mesh draw: `RenderDeviceD3D::SetupState` @ 005a0c70 sets
 * `MGStates.WantFFDistanceFog = true` and `SetFFFogEnable(true)`, linear vertex fog (render state 0x8c = 3).
 */
export const RETAIL_DEFAULT_DEVICE_FOG = { color: 0xffffffff, near: 0, far: 1000 } as const;

// ---- the day group -------------------------------------------------------------------------------------------------

/**
 * CORE.17.r - retail SkyDesc::CalcPresentDayGroup @ 00500e10 (called every sky tick through CRegionDesc::CalcDayGroup @ 004fe9a0
 * from GameSky::UseTime @ 005075b0). The day group is NOT a random roll: it is a hash of the absolute Derethian day,
 *
 *   h   = (current_year * days_per_year + current_day) * 0x6a42fdb2 - 0x7541e9ae   (int32)
 *   u   = (float)h, + 2^32 when negative                                          (float32)
 *   idx = floor((float)num_groups * u * 2^-32);  idx >= num_groups -> 0
 *
 * so every client in the world saw the same sky on the same server day, and the group changes exactly at the day boundary.
 * DayGroup.chance_of_occur is only ever read by UnPack / Pack / the ctor - the pick never consults it (GAP.3's "ChanceOfOccur-
 * weighted roll" was a wrong premise; the EoL region's 20 equal weights made the two indistinguishable in the DAT). The float32
 * steps are kept: for a negative h the float add of 2^32 can round u up to 2^32 itself, which is what the idx >= num_groups
 * guard catches.
 */
export function retailDayGroupIndex(absoluteDay: number, numGroups: number): number {
  if (!(numGroups > 0)) return 0;
  const h = (Math.imul(absoluteDay | 0, 0x6a42fdb2) - 0x7541e9ae) | 0;
  let u = Math.fround(h);
  if (h < 0) u = Math.fround(u + 4294967296);
  const idx = Math.floor(Math.fround(numGroups) * u * 2 ** -32);
  return idx >= numGroups || idx < 0 ? 0 : idx;
}

/**
 * CORE.17.r - retail GameTime::CalcDayBegin @ 005a6400: the absolute day the hash above is keyed on. t = ticks +
 * zero_time_of_year; current_year = floor(t / year_length) + zero_year (year_length = day_length * days_per_year,
 * GameTime::UnPack); current_day = floor((t mod year_length) / day_length); absolute day = current_year * days_per_year +
 * current_day (int32 arithmetic in the client).
 */
export function absoluteDayFromClock(
  ticks: number,
  gameTime: { zeroTimeOfYear: number; zeroYear: number; dayLength: number; daysPerYear: number },
): number {
  const { zeroTimeOfYear, zeroYear, dayLength, daysPerYear } = gameTime;
  if (!(dayLength > 0) || !(daysPerYear > 0)) return 0;
  const t = ticks + zeroTimeOfYear;
  const yearLength = dayLength * daysPerYear;
  const yearIdx = Math.floor(t / yearLength);
  const currentYear = yearIdx + zeroYear;
  const currentDay = Math.floor((t - yearIdx * yearLength) / dayLength);
  return (Math.imul(currentYear | 0, daysPerYear | 0) + currentDay) | 0;
}

/**
 * CORE.17.r - the server clock ACE would report right now, for solo mode: Timers.PortalYearTicks starts at
 * DerethDateTime.UtcNowToEMUTime.Ticks = seconds since 2017-01-31 12:00 Eastern (17:00 UTC, the retail sunset) and advances with
 * wall time (ACE.Common/DerethDateTime.cs:1062, Timers.cs:47, WorldManager.cs:391). Solo mode seeds its day from this so a solo
 * sky matches what a local ACE server would hand a client today.
 */
export const ACE_EMU_EPOCH_MS = Date.UTC(2017, 0, 31, 17, 0, 0);
export function aceEmuTicksNow(nowMs: number = Date.now()): number {
  return Math.max(0, (nowMs - ACE_EMU_EPOCH_MS) / 1000);
}

// ---- keyframe lighting and fog -------------------------------------------------------------------------------------

/** AC ARGB uint32 (0xAARRGGBB, or 0x00RRGGBB) to raw channels. The bytes stay RAW (no sRGB-to-linear decode): see SkyboxRenderer. */
export function skyArgbToRgb(argb: number): SkyRgb {
  return { r: ((argb >> 16) & 0xff) / 255, g: ((argb >> 8) & 0xff) / 255, b: (argb & 0xff) / 255 };
}

/** A 0xRRGGBB byte colour as raw channels (bytes / 255). */
export function skyRawBytesToRgb(rgb: number): SkyRgb {
  return { r: ((rgb >> 16) & 0xff) / 255, g: ((rgb >> 8) & 0xff) / 255, b: (rgb & 0xff) / 255 };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(a: SkyRgb, b: SkyRgb, t: number): SkyRgb {
  return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
}

/**
 * DECOMP.environs-fog-snap - LScape::UseTime's per-byte override blend (00505880): each channel is day - (day - override) x
 * transition, the product truncated to an integer byte (_ftol2). Returns the blended colour; `day` is left alone.
 */
export function blendTowardOverride(day: SkyRgb, overrideRgb: number, transition: number): SkyRgb {
  const ch = (d0: number, ovr: number): number => {
    const d = d0 * 255;
    return (d - Math.trunc((d - ovr) * transition)) / 255;
  };
  return { r: ch(day.r, (overrideRgb >> 16) & 0xff), g: ch(day.g, (overrideRgb >> 8) & 0xff), b: ch(day.b, overrideRgb & 0xff) };
}

/**
 * Find the two SkyTimeOfDay entries that bracket the given time, plus the interpolation factor between them. Time is 0-1 and the
 * entries are sorted by `begin`; the pair wraps through midnight.
 */
export function findTimeSlot(skyTime: readonly SkyTimeOfDay[], t: number): { prev: SkyTimeOfDay; next: SkyTimeOfDay; frac: number } {
  let prevIdx = 0;
  for (let i = 1; i < skyTime.length; i++) {
    if (skyTime[i].begin <= t) {
      prevIdx = i;
    } else {
      break;
    }
  }

  const nextIdx = (prevIdx + 1) % skyTime.length;
  const prev = skyTime[prevIdx];
  const next = skyTime[nextIdx];

  let range: number;
  if (nextIdx > prevIdx) {
    range = next.begin - prev.begin;
  } else {
    // Wrapping around midnight
    range = (1.0 - prev.begin) + next.begin;
  }

  const frac = range > 0.0001
    ? ((t - prev.begin + 1.0) % 1.0) / range
    : 0;

  return { prev, next, frac: Math.max(0, Math.min(1, frac)) };
}

/** `SkyDesc::GetLighting`'s result: sun brightness / heading (deg) / pitch (deg) / colour, ambient level / colour. */
export interface SkyLighting {
  dirBright: number;
  dirHeading: number;
  dirPitch: number;
  ambBright: number;
  dirColor: SkyRgb;
  ambColor: SkyRgb;
}

/** `SkyDesc::GetLighting` @ 00500a80 for a day phase: the bracketing SkyTimeOfDay pair interpolated. */
export function skyLightingAt(skyTime: readonly SkyTimeOfDay[], time: number): SkyLighting {
  const { prev, next, frac } = findTimeSlot(skyTime, time);
  return {
    dirBright: lerp(prev.dirBright, next.dirBright, frac),
    dirHeading: lerp(prev.dirHeading, next.dirHeading, frac),
    dirPitch: lerp(prev.dirPitch, next.dirPitch, frac),
    ambBright: lerp(prev.ambBright, next.ambBright, frac),
    dirColor: lerpRgb(skyArgbToRgb(prev.dirColor), skyArgbToRgb(next.dirColor), frac),
    ambColor: lerpRgb(skyArgbToRgb(prev.ambColor), skyArgbToRgb(next.ambColor), frac),
  };
}

/** The sun's brightness at a day phase (GetLighting's dir_bright). */
export function skyDirBrightnessAt(skyTime: readonly SkyTimeOfDay[], time: number): number {
  const { prev, next, frac } = findTimeSlot(skyTime, time);
  return lerp(prev.dirBright, next.dirBright, frac);
}

/** What the light half of a sky tick reads besides the keyframes. */
export interface SkyLightTickInput {
  /** LScape::min_ambient, the floor on the DAT ambient. */
  minAmbient: number;
  /** The server's EnvironChange override (null = none) and LScape::m_override_transition. */
  override: EnvironOverride | null;
  overrideTransition: number;
  /** LScape::m_fAlwaysDaylight. */
  alwaysDaylight: boolean;
}

export interface SkyLightTick {
  /** The sun (brightness, heading, pitch, colour) the tick applies; ambBright is the keyframe value it was derived with. */
  sun: SkyLighting;
  /** The landscape ambient level and colour the tick applies. */
  ambLevel: number;
  ambColor: SkyRgb;
  /** True when an override is blending in (transition < 1): a ticking caller steps the transition by ENVIRON_OVERRIDE_TRANSITION_STEP. */
  overrideBlending: boolean;
}

/**
 * The light half of `LScape::UseTime` @ 00505880 + `set_landscape_lighting` @ 005054d0.
 *
 * GetLighting(present_time_of_day), ambient floored at `min_ambient`. An environs override then REPLACES the ambient
 * (DECOMP.environs-ambient-additive): at transition >= 1 it is the override level / colour; below, level - (level - override) x
 * transition per value (each colour byte truncated, _ftol2). The sun is never overridden.
 *
 * set_landscape_lighting: with m_fAlwaysDaylight the ambient AND the sun are re-read from GetLighting(0.5) (ambient floored
 * again), replacing both the clock's values and any override - the only thing the option touches (DECOMP.always-daylight-scope).
 */
export function skyLightTick(skyTime: readonly SkyTimeOfDay[], time: number, input: SkyLightTickInput): SkyLightTick {
  const lit = skyLightingAt(skyTime, time);
  let ambLevel = Math.max(lit.ambBright, input.minAmbient);
  let ambColor = lit.ambColor;
  let overrideBlending = false;
  const ovr = input.override;
  if (ovr) {
    if (input.overrideTransition >= 1) {
      ambLevel = ovr.ambientLevel;
      ambColor = skyRawBytesToRgb(ovr.ambientColor);
    } else {
      ambColor = blendTowardOverride(ambColor, ovr.ambientColor, input.overrideTransition);
      ambLevel = ambLevel - (ambLevel - ovr.ambientLevel) * input.overrideTransition;
      overrideBlending = true;
    }
  }

  let sun = lit;
  if (input.alwaysDaylight) {
    // set_landscape_lighting's m_fAlwaysDaylight arm: GetLighting(0.5).
    sun = skyLightingAt(skyTime, 0.5);
    ambLevel = Math.max(sun.ambBright, input.minAmbient);
    ambColor = sun.ambColor;
  }
  return { sun, ambLevel, ambColor, overrideBlending };
}

/**
 * The sun's direction for a heading / pitch in degrees (AC: heading 0 = north, 90 = east; pitch 0 = horizon, 90 = overhead) as a
 * unit vector in the renderer's axes (x east, y up, z north). Normalised the way three.js's Vector3.normalize does (one reciprocal
 * of the length, then a multiply), so a three.js caller gets the same bits.
 */
export function skySunDirection(heading: number, pitch: number): { x: number; y: number; z: number } {
  const headRad = (heading * Math.PI) / 180;
  const pitchRad = (pitch * Math.PI) / 180;

  const cosP = Math.cos(pitchRad);
  const x = Math.sin(headRad) * cosP;
  const y = Math.sin(pitchRad);
  const z = Math.cos(headRad) * cosP;

  const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
  return { x: x * inv, y: y * inv, z: z * inv };
}

/** The distances an extension may rewrite (the Enhanced Graphics haze): receives the keyframe near/far. */
export type SkyFogExtension = (retail: { near: number; far: number }) => { near: number; far: number };

export interface SkyFogTickInput {
  override: EnvironOverride | null;
  overrideTransition: number;
  extension: SkyFogExtension | null;
}

/** The fog half of a sky tick, `on: false` when either bracketing keyframe has world_fog = 0 (the tick then changes nothing). */
export type SkyFogTick =
  | { on: false }
  | {
    on: true;
    /** The colour the fog takes, raw channels. */
    color: SkyRgb;
    /** The distances to show (extended, then blended toward the override). */
    near: number;
    far: number;
    /** The same keyframe and blend without the extension. */
    retailNear: number;
    retailFar: number;
    /** An extension was applied. */
    extended: boolean;
    /** True when an override is blending in (transition < 1): a ticking caller steps the transition. */
    overrideBlending: boolean;
  };

/**
 * The fog half of `LScape::UseTime` @ 00505880: `SkyDesc::GetWorldFog` @ 00500ce0 at present_time_of_day (the real clock, even
 * under Always Daylight) - it yields nothing when either bracketing SkyTimeOfDay has world_fog = 0. An environs override blends
 * min / max / colour toward the override the same way as the ambient (DECOMP.environs-fog-snap: 25 fog ticks of 0.8 s = 20 s to
 * full), stepping the SAME transition +0.04. The caller skips the whole call while m_fFogEnabled is off.
 */
export function skyFogTick(skyTime: readonly SkyTimeOfDay[], time: number, input: SkyFogTickInput): SkyFogTick {
  const { prev, next, frac } = findTimeSlot(skyTime, time);
  if (!(!!prev.worldFog && !!next.worldFog)) return { on: false };
  let color = lerpRgb(skyArgbToRgb(prev.worldFogColor), skyArgbToRgb(next.worldFogColor), frac);
  let fogNear = lerp(prev.minWorldFog, next.minWorldFog, frac);
  let fogFar = lerp(prev.maxWorldFog, next.maxWorldFog, frac);
  // The retail result, kept alongside the extended one for the caller's restore.
  let retailNear = fogNear;
  let retailFar = fogFar;
  const extended = input.extension !== null;
  if (input.extension) {
    const ext = input.extension({ near: fogNear, far: fogFar });
    fogNear = ext.near;
    fogFar = ext.far;
  }
  let overrideBlending = false;
  const ovr = input.override;
  if (ovr) {
    if (input.overrideTransition >= 1) {
      fogNear = retailNear = ovr.fogMin;
      fogFar = retailFar = ovr.fogMax;
      color = skyRawBytesToRgb(ovr.fogColor);
    } else {
      const tr = input.overrideTransition;
      color = blendTowardOverride(color, ovr.fogColor, tr);
      fogNear = fogNear - (fogNear - ovr.fogMin) * tr;
      fogFar = fogFar - (fogFar - ovr.fogMax) * tr;
      retailNear = retailNear - (retailNear - ovr.fogMin) * tr;
      retailFar = retailFar - (retailFar - ovr.fogMax) * tr;
      overrideBlending = true;
    }
  }
  return { on: true, color, near: fogNear, far: fogFar, retailNear, retailFar, extended, overrideBlending };
}

// ---- sky objects ---------------------------------------------------------------------------------------------------

/**
 * VISUAL.night-sky-vs-retail - `SkyDesc::GetSky` @ 00501ec0 for one sky object: every CelestialPosition starts luminosity /
 * max_bright / transparent at -1 (0xbf800000 - "leave as is"). Only when the CURRENT keyframe has a replace for the object with
 * luminosity > 0, max_bright > 0 or transparent >= 0, AND the next keyframe has a replace for the same object, is each value
 * interpolated - and each only when BOTH ends are > 0 (>= 0 for transparent). Everything else stays -1. Values are the DAT 0..100
 * scale.
 */
export function skyReplaceAt(
  prev: SkyTimeOfDay, next: SkyTimeOfDay, objectIndex: number, frac: number,
): { luminosity: number; maxBright: number; transparent: number } {
  const out = { luminosity: -1, maxBright: -1, transparent: -1 };
  const a = prev.skyObjReplace.find(r => r.objectIndex === objectIndex);
  if (!a || !(a.luminosity > 0 || a.maxBright > 0 || a.transparent >= 0)) return out;
  const b = next.skyObjReplace.find(r => r.objectIndex === objectIndex);
  if (!b) return out;
  if (a.luminosity > 0 && b.luminosity > 0) out.luminosity = (b.luminosity - a.luminosity) * frac + a.luminosity;
  if (a.maxBright > 0 && b.maxBright > 0) out.maxBright = (b.maxBright - a.maxBright) * frac + a.maxBright;
  if (a.transparent >= 0 && b.transparent >= 0) out.transparent = (b.transparent - a.transparent) * frac + a.transparent;
  return out;
}

/**
 * VISUAL.night-sky-vs-retail - a sky object's D3D material state. `GameSky::UseTime` @ 005075b0 applies GetSky's values with
 * `SetLuminosity(lum * 0.01)` only when lum > 0, `SetDiffusion(max_bright * 0.01)` only when > 0 and `SetTranslucency(transparent
 * * 0.01)` only when >= 0: a -1 leaves the object's previous value (the material keeps it). A fresh object starts from its
 * Surface: Emissive = Surface.luminosity (the `RenderMeshSubset` path), Diffuse 1 (`CMaterial::CMaterial`), translucency 0.
 * `SetTranslucency(1.0)` stops the part drawing (`CPhysicsPart::SetTranslucency` @ 0050e670 sets draw_state bit 1).
 */
export interface SkyMaterialState {
  /** Emissive set by SetLuminosity (null = never set: the Surface's own). */
  luminosity: number | null;
  /** Material Diffuse set by SetDiffusion (null = 1). */
  diffuse: number | null;
  /** Translucency set by SetTranslucency (null = 0). */
  translucency: number | null;
}

export function applySkyReplace(state: SkyMaterialState, r: { luminosity: number; maxBright: number; transparent: number }): void {
  if (r.luminosity > 0) state.luminosity = r.luminosity * 0.01;
  if (r.maxBright > 0) state.diffuse = r.maxBright * 0.01;
  if (r.transparent >= 0) state.translucency = r.transparent * 0.01;
}

/** The flags a sky object carries from its SkyObject.properties and the day group's replaces (what initSkyObjects derived). */
export interface SkyObjectFlags {
  /** CORE.9.d - a transparent = -1 replace marks the base sky object (the day group's sky box): opaque, always visible. */
  isBaseSky: boolean;
  /** CORE.9.d - static replace-driven overlay (the star dome: no arc, no scroll). */
  isStaticOverlay: boolean;
  /** properties bit 0x4: weather object, drawn only while LScape::weather_enabled. */
  isWeather: boolean;
  /** properties bit 0x1: after-sky object, drawn after the landscape and only while the player is outside. */
  isForeground: boolean;
  /** properties bit 0x2 on a before-sky object: hidden while the server's fog override is active. */
  hideOnFogOverride: boolean;
  isArc: boolean;
  isCloud: boolean;
}

/**
 * CORE.9 - the SkyObject.properties bits (decomp GameSky::MakeObject / Draw): 0x1 after-sky, 0x2 hidden under the fog override
 * (before-sky only), 0x4 weather. The base sky is the object whose replace has transparent = -1 in any keyframe.
 */
export function skyObjectFlags(skyObj: SkyObject, skyTime: readonly SkyTimeOfDay[], index: number): SkyObjectFlags {
  let isBaseSky = false;
  for (const st of skyTime) {
    const rep = st.skyObjReplace.find(r => r.objectIndex === index);
    if (rep && rep.transparent === -1) { isBaseSky = true; break; }
  }
  const isArc = skyObj.beginAngle !== 0 || skyObj.endAngle !== 0;
  const isCloud = skyObj.texVelocityX !== 0 || skyObj.texVelocityY !== 0;
  const props = (skyObj.properties ?? 0) >>> 0;
  const isWeather = (props & 0x4) !== 0;
  const isForeground = (props & 0x1) !== 0;
  return {
    isBaseSky,
    isStaticOverlay: !isBaseSky && !isArc && !isCloud && !isWeather,
    isWeather,
    isForeground,
    hideOnFogOverride: (props & 0x2) !== 0 && !isForeground,
    isArc,
    isCloud,
  };
}

/** GameSky::Draw(sky, 1) runs: the player is outside AND weather is enabled (the after-sky pass). */
export function skyAfterPassDrawn(playerOutside: boolean, weatherEnabled: boolean): boolean {
  return playerOutside && weatherEnabled;
}

/**
 * Whether the draw state hides a sky object whatever its timeline says: a weather object while weather is disabled
 * (LScape::weather_enabled in GameSky::Draw), an after-sky object (properties&0x1) while the after-sky pass is skipped, and a
 * before-sky cloud bank while a server EnvironChange fog override is active.
 */
export function skyObjectHiddenByState(
  isWeather: boolean, properties: number, hideOnFogOverride: boolean,
  state: { weatherEnabled: boolean; playerOutside: boolean; fogOverrideActive: boolean },
): boolean {
  if (isWeather && !state.weatherEnabled) return true;
  if (((properties ?? 0) & 0x1) !== 0 && !skyAfterPassDrawn(state.playerOutside, state.weatherEnabled)) return true;
  if (hideOnFogOverride && state.fogOverrideActive) return true;
  return false;
}

/** Whether a sky object travels an arc (sun, moon): beginAngle or endAngle is non-zero. */
export function skyObjectHasArc(skyObj: SkyObject): boolean {
  return skyObj.beginAngle !== 0 || skyObj.endAngle !== 0;
}

/**
 * An arc object's (sun, moon) angle in degrees at a day phase, or NaN while it is outside its window. It is only drawn inside its
 * begin/end time (begin = end = 0 means always); an object past its window holds its last angle until the window hides it. Call
 * only for an object with skyObjectHasArc (no allocation: this runs per object per frame).
 */
export function skyObjectArcAngle(skyObj: SkyObject, t: number): number {
  const bt = skyObj.beginTime;
  const et = skyObj.endTime;
  if (bt !== 0 || et !== 0) {
    if (t < bt || t > et) return NaN;
    return lerp(skyObj.beginAngle, skyObj.endAngle, (t - bt) / (et - bt));
  }
  return skyObj.beginAngle;
}

/**
 * `skyObjectArcAngle` without the returned double: writes the angle into `out[k]` and answers whether the object is inside its window (false = the NaN case, `out[k]` untouched). The same
 * arithmetic, for the per-frame loop (a double returned from a call V8 does not inline is a heap number per call; `SkyObjectsFrame.updateIn` calls it once or twice per arc object per frame).
 */
export function skyObjectArcAngleInto(skyObj: SkyObject, t: number, out: Float64Array, k: number): boolean {
  const bt = skyObj.beginTime;
  const et = skyObj.endTime;
  if (bt !== 0 || et !== 0) {
    if (t < bt || t > et) return false;
    out[k] = lerp(skyObj.beginAngle, skyObj.endAngle, (t - bt) / (et - bt));
    return true;
  }
  out[k] = skyObj.beginAngle;
  return true;
}

/**
 * SkyDesc::GetSky @ 00501ec0: a static object's (no arc) heading in degrees = the PREVIOUS keyframe's replace `rotate` when
 * non-zero - never interpolated (luminosity / max_bright / transparent are; rotate is not). 0 = leave the rotation alone.
 */
export function skyObjectStaticRotate(skyObj: SkyObject, prev: SkyTimeOfDay, index: number): number {
  if (skyObj.beginAngle !== 0 || skyObj.endAngle !== 0) return 0;
  const prevReplace = prev.skyObjReplace.find(r => r.objectIndex === index);
  return prevReplace?.rotate ?? 0;
}

/**
 * CORE.9.a - a SETUP sky object's window, mirroring retail SkyDesc::GetSky: begin == end is always on, otherwise strictly
 * begin < t < end.
 */
export function skySetupWindowOpen(skyObj: SkyObject, t: number): boolean {
  const bt = skyObj.beginTime;
  const et = skyObj.endTime;
  return bt === et || (bt < t && t < et);
}

/** What a lit sky material and its mesh take from a sky object's sticky material state (skyObjectDrawState). */
export interface SkyObjectDrawState {
  emissive: number;
  diffuse: number;
  opacity: number;
  /** Whether the part is drawn (before the arc window and the draw-state gates). */
  visible: boolean;
}

/**
 * The material values GameSky::UseTime leaves on a sky object: Emissive = the last SetLuminosity, else the Surface's own; Diffuse =
 * the last SetDiffusion, else 1; opacity = 1 - translucency (the base sky never takes a translucency); and
 * `CPhysicsPart::SetTranslucency(1.0)` stops the part drawing (the base sky always draws). Writes into `out`.
 */
export function skyObjectDrawState(state: SkyMaterialState, isBaseSky: boolean, surfaceLuminosity: number, out: SkyObjectDrawState): SkyObjectDrawState {
  const translucency = state.translucency ?? 0;
  out.emissive = state.luminosity ?? surfaceLuminosity;
  out.diffuse = state.diffuse ?? 1;
  out.opacity = isBaseSky ? 1 : 1 - translucency;
  out.visible = isBaseSky || translucency < 1;
  return out;
}

/** One environs-override transition step, as LScape::UseTime does on a tick: `m_override_transition += 0.04f` in float32. */
export function stepOverrideTransition(transition: number): number {
  return Math.fround(transition + ENVIRON_OVERRIDE_TRANSITION_STEP);
}

/** LScape's static next_tick / next_light_tick (DECOMP.lighting-tick-cadence); SetDay resets both to 0. */
export interface SkyTickSchedule {
  nextTick: number;
  nextLightTick: number;
}

/** Which ticks LScape::UseTime runs this frame. */
export interface SkyTickDue {
  /** The fog tick (every sky_info.tick_size; also the sky-object tick for the 1999 cadence). */
  tick: boolean;
  /** The light tick (every light_tick_size, inside a fog tick). */
  light: boolean;
}

/**
 * LScape::UseTime's cadence: a tick runs when `next_tick <= cur_time` (and sets next_tick = tick_size + cur_time); inside it the
 * light tick runs when `next_light_tick < cur_time` (and sets next_light_tick = light_tick_size + cur_time). Updates the schedule
 * and writes which ticks are due into `out`.
 */
export function skyTickSchedule(sched: SkyTickSchedule, curTime: number, tickSize: number, lightTickSize: number, out: SkyTickDue): SkyTickDue {
  out.tick = false;
  out.light = false;
  if (sched.nextTick <= curTime) {
    out.tick = true;
    sched.nextTick = tickSize + curTime;
    if (sched.nextLightTick < curTime) {
      out.light = true;
      sched.nextLightTick = lightTickSize + curTime;
    }
  }
  return out;
}

/** Outdoor landblock edge (m): LandDefs block_length. */
const LANDBLOCK_LENGTH = 192;

/** A sky object's physics frame as raw numbers (see skyObjectFrameRaw): the landblock origin and the origin inside it. */
export interface SkyObjectFrameRaw {
  cellX: number; cellY: number; cellZ: number;
  localX: number; localY: number; localZ: number;
}

/**
 * VISUAL.night-sky-vs-retail.a - `GameSky::UpdatePosition` @ 00506dd0 for one sky object, set on every `SmartBox::set_viewer`
 * (via LScape::set_sky_position): the object takes the VIEWER's cell id, but its origin stays where GameSky::UseTime put it - (0,
 * 0, 0) of that cell's landblock (`Frame::interpolate_origin(..., 0.0)`). Only a weather object (props&0x4) takes the viewer's
 * origin, at z -120 unless props&0x8. Renderer axes: `cell` is the viewer landblock's world origin, `local` the frame origin
 * inside it.
 */
export function skyObjectFrameRaw(properties: number, viewerX: number, viewerY: number, viewerZ: number, out: SkyObjectFrameRaw): SkyObjectFrameRaw {
  const cx = Math.floor(viewerX / LANDBLOCK_LENGTH) * LANDBLOCK_LENGTH;
  const cz = Math.floor(viewerZ / LANDBLOCK_LENGTH) * LANDBLOCK_LENGTH;
  out.cellX = cx; out.cellY = 0; out.cellZ = cz;
  if ((properties & 0x4) === 0) {
    out.localX = 0; out.localY = 0; out.localZ = 0;
  } else {
    out.localX = viewerX - cx;
    out.localY = (properties & 0x8) === 0 ? -120 : viewerY;
    out.localZ = viewerZ - cz;
  }
  return out;
}
