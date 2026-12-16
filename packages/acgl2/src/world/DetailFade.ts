/**
 * Detail-level dither fade (V4, Enhanced only): when a part switches degrade level it cross-fades from the old level's mesh to the new one over `DETAIL_FADE_S`, instead of
 * retail's one-frame pop. Classic never fades (the host's `FrameInput.detailFade` is off), so the Classic frame is retail's.
 *
 * ---- How it reaches the shader ------------------------------------------------------------------------------------------------
 * A fading part draws BOTH level meshes for the fade's frames, and nothing draws twice outside them. Each record of such a part carries a fade code in the high bits of its
 * surface slot (`REC_SURFACE`, `slot | code << DETAIL_FADE_SHIFT`; real slots are below 2^24): only the fade program variants of `mesh` and `cell` (`ShaderParams.fade`, shaders/index.ts `fadeProgramSources`; the Executor binds them for a coded record) mask the slot and read the
 * code from `v_slot`, so no new varying, uniform or texture exists, and every other record runs today's program. The code is
 *   bit 0 (1)   the record is part of a fade,
 *   bit 1 (2)   it is the OLD level's record (clear: the NEW level's),
 *   bits 2..6   the fade step 0..31 (`DETAIL_FADE_STEPS` of them, one per 1/32 of the fade).
 * The fragment stage keeps a pixel of the new level where `bayer8(pixel) < (step + 0.5) / 32` and a pixel of the old level everywhere else: the two masks are complementary
 * by construction, so every covered pixel is drawn by exactly one level and the fade needs no blending. (Alpha-to-coverage is not used for it: the coverage masks of two
 * alphas are not guaranteed complementary, so the two levels could overlap or leave holes; a per-pixel screen door is exact on a multisampled or a plain target alike.)
 *
 * The functions below are the CPU twins of the GLSL (`GLSL_DETAIL_FADE` in shaders/common.ts), which the tests pin to each other.
 */

/** Fade length (s). */
export const DETAIL_FADE_S = 0.25;
/** Steps the fade is quantised to (the code carries 5 bits). */
export const DETAIL_FADE_STEPS = 32;
/** Bit position of the fade code inside the surface slot of a record. */
export const DETAIL_FADE_SHIFT = 24;
/** Mask of the real slot inside a record's surface field. */
export const DETAIL_FADE_SLOT_MASK = (1 << DETAIL_FADE_SHIFT) - 1;
/** Code bits (see the header). */
export const FADE_ACTIVE = 1;
export const FADE_OLD = 2;
/**
 * A part last drawn longer ago than this (s) has been out of view (frustum, hidden level) and comes back at whatever level it comes back at: no fade, as today. A frame
 * longer than this (under 4 fps) also pops instead of fading.
 */
export const DETAIL_FADE_SEEN_S = 0.25;

/** The fade step (0..31) of a fade `elapsed` seconds old, or -1 when the fade is over (or the clock ran backwards, a host wrap). */
export function detailFadeStep(elapsed: number): number {
  if (!(elapsed >= 0) || elapsed >= DETAIL_FADE_S) return -1;
  const s = Math.floor((elapsed / DETAIL_FADE_S) * DETAIL_FADE_STEPS);
  return s > DETAIL_FADE_STEPS - 1 ? DETAIL_FADE_STEPS - 1 : s;
}

/** The record code (`slot | code << DETAIL_FADE_SHIFT`) of a fade record at `step`; `old` is the old level's record. */
export function detailFadeCode(step: number, old: boolean): number {
  return FADE_ACTIVE | (old ? FADE_OLD : 0) | (step << 2);
}

/** An 8 x 8 ordered-dither threshold in (0, 1) of pixel (x, y): a permutation of (k + 0.5) / 64. The GLSL `bayer8` is the same expression. */
export function bayer8(x: number, y: number): number {
  const a = (x ^ y) & 7, b = y & 7;
  const v = ((b & 1) << 5) | ((a & 1) << 4) | ((b & 2) << 2) | ((a & 2) << 1) | ((b & 4) >> 1) | ((a & 4) >> 2);
  return (v + 0.5) / 64;
}

/** Does the fragment at (x, y) survive for a record with `code`? The GLSL `detailFadeDiscard` negated. */
export function detailFadeKeeps(code: number, x: number, y: number): boolean {
  if (code === 0) return true;
  const keepNew = bayer8(x, y) < (((code >> 2) & 31) + 0.5) / DETAIL_FADE_STEPS;
  return ((code & FADE_OLD) === 0) === keepNew;
}
