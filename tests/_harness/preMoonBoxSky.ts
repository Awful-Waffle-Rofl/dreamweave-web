/**
 * The sky fragment with the moon-box edits of PR #861 undone (shared by the tests that pin the sky shader text to its pre-moon-box value, so a
 * later intentional edit is named once, here, instead of re-hashing every pin).
 *
 * The moon box's one intentional deviation: the sky fragment's output alpha is `skyOutAlpha` (GLSL_SKY_OUT_ALPHA, keyed on the `u_skyBlendAdd` uniform) in every key state.
 * Undoing exactly those three edits (the function text, the uniform line, the new `o_color` line) must give the earlier fragment text back, so any OTHER change to the sky source still fails
 * the comparison the caller makes.
 */
import { expect } from 'vitest';
import { GLSL_SKY_OUT_ALPHA } from '../../packages/acgl2/src/shaders/sky.js';

export const preMoonBoxSky = (fragment: string): string => {
  const cut = (src: string, piece: string, by: string): string => { expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 40))}`).toBe(1); return src.replace(piece, by); };
  let f = cut(fragment, GLSL_SKY_OUT_ALPHA, '');
  f = cut(f, 'uniform float u_skyBlendAdd;\n', '');
  return cut(f, 'o_color = vec4(outc, skyOutAlpha(texel, u_skyBlendAdd, u_skyParams.z, u_skyBase));', 'o_color = vec4(outc, u_skyBase > 0.5 ? 1.0 : texel.a * u_skyParams.z);');
};
