/**
 * Enhanced Graphics: clear nights (part of the `sky` effect, on from Low with the Veil night sky; Classic stays retail).
 *
 * Owner ruling 2026-12-02: "Favor clear nights. Days can keep retail density." The EoL day groups give an overcast night on
 * most days (8 of the 20 groups are Rainy, 3 Cloudy and 2 of the Sunny ones use a dense cloud map), so the new stars were
 * rarely visible. At night the retail cloud layers are thinned by scaling their material opacity, per night:
 *
 * - Each night gets one cover, chosen deterministically from the server's absolute game day (nightOf: the evening's day, so
 *   a night keeps its cover across midnight, where the day number steps), so every player sees the same night: about half
 *   the nights clear, 30 percent partly cloudy, 20 percent at the day group's retail density (nightCover).
 * - A day group that carries weather objects (the Rainy groups: rain domes and storm Setups) keeps retail cover, so rain
 *   never falls from a clear sky. SkyboxRenderer tags those pivots and Setup anchors `userData.skyWeather`. A player who
 *   turned weather off sees none of it drawn, so for them a Rainy night thins like any other. The switch is the signal,
 *   not each weather object's visibility, which follows its own time window and would pop the cover mid-night.
 * - The thinning follows the retail star dome's own opacity (1 - its translucency, the same night window the Veil uses), so
 *   it fades in at dusk and out at dawn with the stars and never pops. By day that opacity is 0 and the clouds are retail.
 * - Only opacity changes: shapes, colour, lighting and scroll stay retail. The factor is written into the three-free sky record (`@ac/world-geom/records/skyVeil.js`, `cloudScale`) in the
 *   frame hook's `before`; acgl2's sky pass multiplies each cloud layer's opacity by it (packages/acgl2/src/sky/SkyPass.ts), so the retail value is never touched and turning the effect off
 *   is immediate (the factor is 1 again).
 * - A layer the server fog override fogs (the sky pass skips the scale while its fog is on), a sealed interior and Classic are left alone.
 */
import type * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { skyVeil, type SkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import { readDome } from './dome.js';

export const CLEAR_NIGHTS_HOOK_ID = 'clearnights';
/** Debug switch (gfx-ab, night shots): off leaves every night at retail cover. */
export const CLEAR_NIGHTS_DEBUG_SWITCH = 'clearNights';
export const CLEAR_NIGHTS_DEBUG_INFO = 'clearNights';

export type NightCover = 'clear' | 'partly' | 'dense';

/** Cumulative shares of the night covers: [clear, clear + partly]; the rest is dense (retail). */
export const NIGHT_COVER_SHARES = [0.5, 0.8] as const;

/** The cloud-layer opacity factor at full night, per cover. Dense is retail. */
export const NIGHT_COVER_SCALE: Readonly<Record<NightCover, number>> = Object.freeze({ clear: 0.05, partly: 0.45, dense: 1 });

/**
 * The night a moment belongs to: the absolute day of its evening. The day number steps at midnight (time of day 0; both come
 * from the same server ticks in SkyboxRenderer), so after midnight the night is the previous day's.
 */
export function nightOf(absoluteDay: number, timeOfDay: number): number {
  return timeOfDay >= 0.5 ? absoluteDay | 0 : (absoluteDay - 1) | 0;
}

/** A 32-bit integer mix (murmur3's finalizer) of the night number, as a fraction in [0, 1). */
export function nightHash(night: number): number {
  let h = (night ^ 0x5bd1e995) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** The cover of one night (NIGHT_COVER_SHARES). */
export function nightCover(night: number): NightCover {
  const u = nightHash(night);
  return u < NIGHT_COVER_SHARES[0] ? 'clear' : u < NIGHT_COVER_SHARES[1] ? 'partly' : 'dense';
}

/** The opacity factor for a cover at a night weight `night` in [0, 1] (0 by day, 1 at full night): a linear blend from retail. */
export function cloudOpacityScale(cover: NightCover, night: number): number {
  const n = Math.min(1, Math.max(0, night));
  return 1 - n * (1 - NIGHT_COVER_SCALE[cover]);
}

/** Whether the sky group carries a weather object (SkyboxRenderer tags its pivot or Setup anchor `userData.skyWeather`). */
export function hasWeather(group: THREE.Object3D): boolean {
  for (const pivot of group.children) if (pivot.userData.skyWeather === true) return true;
  return false;
}

export interface ClearNightsState {
  /** Why the last frame did or did not thin: 'thinned' | 'off' | 'switch' | 'no-sky' | 'sealed' | 'weather' | 'day' | 'dense'. */
  readonly lastReason: string;
  readonly lastNight: number | null;
  readonly lastCover: NightCover | null;
  readonly lastScale: number;
}

export function createClearNightsInstaller(onCreated?: (s: ClearNightsState) => void, record: SkyVeilRecord = skyVeil): GfxFeatureInstaller {
  return (rt) => {
    let switchOn = true;
    let lastReason = 'off';
    let lastNight: number | null = null;
    let lastCover: NightCover | null = null;
    let lastScale = 1;

    const before = (ctx: GfxFrameContext): void => {
      record.cloudScale = 1;
      lastScale = 1;
      if (!ctx.effects.sky) { lastReason = 'off'; return; }
      if (!switchOn) { lastReason = 'switch'; return; }
      const env = ctx.env;
      const group = env.skyObjects();
      if (!group || !group.visible) { lastReason = 'no-sky'; return; }
      if (env.sealedInterior()) { lastReason = 'sealed'; return; }
      if (env.weatherEnabled() && hasWeather(group)) { lastReason = 'weather'; return; }
      const dome = readDome(group);
      const weight = dome ? dome.opacity : 0;
      lastNight = nightOf(env.absoluteDay(), env.timeOfDay());
      lastCover = nightCover(lastNight);
      const s = cloudOpacityScale(lastCover, weight);
      if (s >= 1) { lastReason = weight > 0 ? 'dense' : 'day'; return; }
      record.cloudScale = s;
      lastScale = s;
      lastReason = 'thinned';
    };

    rt.pipeline.addFrameHook({ id: CLEAR_NIGHTS_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => { if (!e.sky) record.cloudScale = 1; });
    rt.debugSwitch(CLEAR_NIGHTS_DEBUG_SWITCH, (on) => { switchOn = on; });
    rt.debugInfo(CLEAR_NIGHTS_DEBUG_INFO, () => ({ switch: switchOn, lastReason, night: lastNight, cover: lastCover, scale: lastScale }));
    onCreated?.({
      get lastReason() { return lastReason; },
      get lastNight() { return lastNight; },
      get lastCover() { return lastCover; },
      get lastScale() { return lastScale; },
    });
  };
}

export const installClearNights: GfxFeatureInstaller = createClearNightsInstaller();
