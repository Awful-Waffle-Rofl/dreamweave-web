/**
 * A mesh- or cell-family fragment with the `smoothAlphaTest` edits undone (shared by the tests that pin the plain mesh and cell program text to its earlier value, so the one intentional edit is
 * named once, here, instead of re-hashing the pins).
 *
 * The effect added three things to the text of those fragments, and nothing else: the `u_pass == 4` clip line after the pass 3 line, the `a2cSmoothMean` / `a2cSmoothCoverage` functions at the end of
 * GLSL_A2C_COVERAGE (shaders/common.ts), and `&& pass != 4` in the detail path's alpha-test condition. Undoing exactly those, each a removal that must match once, must give the earlier fragment text
 * back, so any OTHER change to the program still fails the comparison the caller makes. The helper throws on a fragment that has no pass 4 line (it is for the mesh and cell families only).
 */
import { expect } from 'vitest';
import { GLSL_A2C_COVERAGE } from '../../packages/acgl2/src/shaders/common.js';

export const preSmoothAlpha = (fragment: string): string => {
  const once = (src: string, piece: string, label: string): void => { expect(piece.length, `${label} is not empty`).toBeGreaterThan(0); expect(src.split(piece).length - 1, `exactly one ${label}`).toBe(1); };
  const at = GLSL_A2C_COVERAGE.indexOf('float a2cSmoothMean');
  expect(at, 'the smooth coverage functions are in GLSL_A2C_COVERAGE').toBeGreaterThan(0);
  const smoothFns = GLSL_A2C_COVERAGE.slice(at);
  once(fragment, smoothFns, 'the a2cSmooth functions');
  const lines = fragment.match(/ {2}if \(u_pass == 4 && s0\.z > 0\.0\) \{[^\n]*\n/g) ?? [];
  expect(lines.length, 'exactly one u_pass == 4 line').toBe(1);
  let f = fragment.replace(smoothFns, '').replace(lines[0]!, '');
  const withFour = '( pass != 1 && pass != 3 && pass != 4 )';
  expect(f.split(withFour).length - 1, 'the detail path tests pass 4 once').toBeLessThanOrEqual(1);
  f = f.replace(withFour, '( pass != 1 && pass != 3 )');
  expect(f, 'nothing of pass 4 is left').not.toMatch(/a2cSmooth|u_pass == 4|pass != 4/);
  return f;
};
