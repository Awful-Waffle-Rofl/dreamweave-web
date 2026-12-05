/**
 * Sunset model (Enhanced graphics effect): the strength curve S(sun elevation), the weather and override factors, and the colour
 * derivation from the live retail sun, fog and ambient. Pure CPU maths; allocation-free per call. Look constants live in tuning.ts.
 */
import * as THREE from 'three';
import { BLOOM_LUMA } from '../post/bloom.js';
import {
  SUNSET_BELT_AMBIENT, SUNSET_E_END_DEG, SUNSET_E_HOLD_DEG, SUNSET_E_HORIZON_DEG, SUNSET_E_PEAK_DEG, SUNSET_E_START_DEG,
  SUNSET_FOG_PULL, SUNSET_GLOW_SATURATION, SUNSET_MAX_LUMA, SUNSET_S_AT_HORIZON, SUNSET_UPPER_AMBIENT, SUNSET_WEATHER,
} from './tuning.js';

const ss = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Sunset strength S in [0, 1] for a sun elevation in degrees; 0 for a non-finite elevation. */
export function sunsetStrength(elevationDeg: number): number {
  const e = elevationDeg;
  if (!Number.isFinite(e) || e >= SUNSET_E_START_DEG) return 0;
  if (e >= SUNSET_E_HORIZON_DEG) return SUNSET_S_AT_HORIZON * ss(SUNSET_E_START_DEG, SUNSET_E_HORIZON_DEG, e);
  if (e >= SUNSET_E_PEAK_DEG) return SUNSET_S_AT_HORIZON + (1 - SUNSET_S_AT_HORIZON) * ss(SUNSET_E_HORIZON_DEG, SUNSET_E_PEAK_DEG, e);
  if (e >= SUNSET_E_HOLD_DEG) return 1;
  return 1 - ss(SUNSET_E_HOLD_DEG, SUNSET_E_END_DEG, e);
}

/** Weather factor W for a day-group name (Sunny/Clear 1, Cloudy/Rainy 0.35, anything else 1). */
export function weatherFactor(dayGroupName: string): number {
  return Object.prototype.hasOwnProperty.call(SUNSET_WEATHER, dayGroupName) ? SUNSET_WEATHER[dayGroupName] : 1;
}

/** Factor for an environs override: 1 without one, otherwise 1 - transition (0 at and past full transition). */
export function overrideFactor(active: boolean, transition: number): number {
  if (!active) return 1;
  return Math.min(1, Math.max(0, 1 - transition));
}

export interface SunsetColourInputs { readonly sun: THREE.Color; readonly fog: THREE.Color; readonly ambient: THREE.Color }
export interface SunsetColours {
  readonly glow: THREE.Color;
  readonly upper: THREE.Color;
  readonly belt: THREE.Color;
  readonly tint: THREE.Color;
  readonly upperTint: THREE.Color;
}

export function createSunsetColours(): SunsetColours {
  return { glow: new THREE.Color(0, 0, 0), upper: new THREE.Color(0, 0, 0), belt: new THREE.Color(0, 0, 0), tint: new THREE.Color(0, 0, 0), upperTint: new THREE.Color(0, 0, 0) };
}

/** Rec. 709 luma of a colour's raw channels. */
export function sunsetLuma(c: THREE.Color): number {
  return BLOOM_LUMA[0] * c.r + BLOOM_LUMA[1] * c.g + BLOOM_LUMA[2] * c.b;
}

const g0 = new THREE.Color();

const finite3 = (c: THREE.Color): boolean => Number.isFinite(c.r) && Number.isFinite(c.g) && Number.isFinite(c.b);

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Scale `c` so its luma is at most the cap; keeps the channel ratios (the hue). */
function capLuma(c: THREE.Color): void {
  const l = sunsetLuma(c);
  if (l > SUNSET_MAX_LUMA) c.multiplyScalar(SUNSET_MAX_LUMA / l);
}

/** `c` divided by its largest channel (white for a black `c`), written to `out`. */
function tintOf(c: THREE.Color, out: THREE.Color): void {
  const m = Math.max(c.r, c.g, c.b);
  if (m > 0) out.setRGB(c.r / m, c.g / m, c.b / m);
  else out.setRGB(1, 1, 1);
}

function zero(out: SunsetColours): void {
  out.glow.setRGB(0, 0, 0); out.upper.setRGB(0, 0, 0); out.belt.setRGB(0, 0, 0); out.tint.setRGB(0, 0, 0); out.upperTint.setRGB(0, 0, 0);
}

/**
 * Derives the sunset colours from the live sun, fog and ambient (display-space raw bytes in and out, SkyboxRenderer's convention).
 * `fogPull` replaces SUNSET_FOG_PULL (a debug value passes through it). False, with every output 0, on a non-finite input.
 * Allocates nothing.
 */
export function deriveSunsetColours(inp: SunsetColourInputs, s: number, out: SunsetColours, fogPull: number = SUNSET_FOG_PULL): boolean {
  const { sun, fog, ambient } = inp;
  if (!(finite3(sun) && finite3(fog) && finite3(ambient) && Number.isFinite(s) && Number.isFinite(fogPull))) {
    zero(out);
    return false;
  }
  const l = sunsetLuma(sun);
  g0.setRGB(
    clamp01(l + (sun.r - l) * SUNSET_GLOW_SATURATION),
    clamp01(l + (sun.g - l) * SUNSET_GLOW_SATURATION),
    clamp01(l + (sun.b - l) * SUNSET_GLOW_SATURATION),
  );
  out.glow.copy(g0).lerp(fog, fogPull * clamp01(s));
  out.upper.copy(g0).lerp(ambient, SUNSET_UPPER_AMBIENT);
  out.belt.copy(g0).lerp(ambient, SUNSET_BELT_AMBIENT);
  capLuma(out.glow); capLuma(out.upper); capLuma(out.belt);
  tintOf(out.glow, out.tint);
  tintOf(out.upper, out.upperTint);
  return true;
}
