/**
 * The Veil's data and the math its draw follows. three.js draws nothing of it any more: acgl2 draws the sphere and the stars (packages/acgl2/src/sky/SkyVeil.ts, shaders/skyVeil.ts).
 * This file holds what the `sky` feature needs to feed it: the REF-to-world matrix of a time of day (`veilMatrixElements`), the JS mirrors of the splat and the tone map (kept
 * for the tests that pin the draw's constants), and `createVeilData`, the three-free state a build produces and `update` writes per frame into the `skyVeil` record.
 *
 * Directions: the star attribute and the cube are indexed by REF direction at T_REF. `veilMatrixElements` is the one matrix that takes a REF direction to world axes at a time of
 * day: celestialMatrix, then refToThree on each column (rotation.ts owns both).
 */
import { SPLAT_CORE_RADIUS_MUL, SPLAT_DISCARD_BELOW, SPLAT_HALO_MUL, SPLAT_MIN_SIGMA_DEV, SPLAT_RADIUS_MUL, TONE_GAIN, TONE_GAMMA, VEIL_STAR_PEAK } from './constants.js';
import { celestialMatrix, refToThree } from './rotation.js';
import type { SkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import type { VeilStars } from './stars.js';

export { prepareStars, splatSigma, starFlux, type VeilStars } from './stars.js';

/** REF direction -> three.js world direction at timeOfDay (row-major 3x3, applied to column vectors). */
export function veilMatrixElements(timeOfDay: number): Float64Array {
  const r = celestialMatrix(timeOfDay);
  const m = new Float64Array(9);
  for (let c = 0; c < 3; c++) {
    const col = refToThree([r[c], r[3 + c], r[6 + c]]);
    for (let row = 0; row < 3; row++) m[row * 3 + c] = col[row];
  }
  return m;
}

/**
 * The GPU splat for one star at a pixel ratio. A JS MIRROR of the points vertex shader below (keep the two in step; the tests
 * exercise this one). sigmaDev = max(SPLAT_MIN_SIGMA_DEV, sigma * pixelRatio); amp = (sigma * pixelRatio / sigmaDev)^2 (1 unless
 * floored); the window reaches SPLAT_RADIUS_MUL halo widths for a halo star and SPLAT_CORE_RADIUS_MUL core sigmas otherwise;
 * size = 2 * radius + 1 device pixels, cut to the GPU's largest point size (the window is cut with it).
 */
export function splatParams(sigmaCss: number, pixelRatio: number, hasHalo = true, maxPointSize = Infinity): { sigmaDev: number; amp: number; halo: number; radius: number; size: number } {
  const ref = sigmaCss * pixelRatio;
  const sigmaDev = Math.max(SPLAT_MIN_SIGMA_DEV, ref);
  const amp = (ref / sigmaDev) * (ref / sigmaDev);
  const halo = SPLAT_HALO_MUL * sigmaDev;
  const radius = hasHalo ? Math.ceil(halo * SPLAT_RADIUS_MUL) : Math.ceil(sigmaDev * SPLAT_CORE_RADIUS_MUL);
  return { sigmaDev, amp, halo, radius, size: Math.min(2 * radius + 1, maxPointSize) };
}

/** The reference tone map T, per channel (JS mirror of dwVeilTone). */
export function veilTone(v: number): number {
  return Math.pow(Math.min(1, 1 - Math.exp(-v * TONE_GAIN)), 1 / TONE_GAMMA);
}

/**
 * What one star fragment adds over the sky beneath it, per channel (JS mirror of the points fragment shader): the TOTAL
 * T(g + s) is capped at VEIL_STAR_PEAK, so sky plus star never passes it (the bloom threshold is above it), and the add is
 * never negative. `g` is the linear sky at the star, `s` the star's linear contribution at this fragment. Returns null where
 * the fragment is discarded (every channel adds under SPLAT_DISCARD_BELOW).
 */
export function veilStarAdd(g: readonly number[], s: readonly number[]): [number, number, number] | null {
  const out: [number, number, number] = [0, 0, 0];
  let keep = false;
  for (let k = 0; k < 3; k++) {
    const base = veilTone(g[k]);
    out[k] = Math.max(Math.min(veilTone(g[k] + s[k]), VEIL_STAR_PEAK) - base, 0);
    if (out[k] >= SPLAT_DISCARD_BELOW) keep = true;
  }
  return keep ? out : null;
}

/** What one build holds: the baked data in the shape the `skyVeil` record takes, and the per-frame update. */
export interface VeilData {
  readonly faces: readonly Uint8Array[];
  readonly size: number;
  readonly stars: VeilStars;
  readonly starCount: number;
}

/** The three-free result of a build (no GPU object: acgl2 uploads from the record). Throws on a face of the wrong size. */
export function createVeilData(stars: VeilStars, faces: readonly Uint8Array[], size: number): VeilData {
  if (faces.length !== 6) throw new Error(`veil: expected 6 cube faces, got ${faces.length}`);
  for (const px of faces) if (px.length !== size * size * 4) throw new Error('veil: cube face size mismatch');
  return { faces, size, stars, starCount: stars.count };
}

/** Write the per-frame Veil state into `record` (in place; `rot` is the REF-to-world matrix of `timeOfDay`). */
export function writeVeilFrame(record: SkyVeilRecord, p: { timeOfDay: number; opacity: number; pixelRatio: number; maxPointSize: number }): void {
  const m = veilMatrixElements(p.timeOfDay);
  for (let i = 0; i < 9; i++) record.rot[i] = m[i];
  record.opacity = p.opacity;
  record.pixelRatio = p.pixelRatio;
  record.maxPointSize = p.maxPointSize;
}
