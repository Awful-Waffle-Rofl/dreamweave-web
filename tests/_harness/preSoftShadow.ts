/**
 * A `land`- or `mesh`-family fragment with the soft shadow filter undone (shared by the tests that pin a receiver program's text to a value from before it, so a later intentional edit is named once,
 * here, instead of re-hashing the pins).
 *
 * The soft filter added GLSL_SHADOW_SOFT (the `u_shB` uniform and the filter's helpers) to the fragment receiver took the receiver plane's derivatives before the per-pixel returns, returns early where there is no sun share, and turned its one hardware tap into "the filter when `u_shB.x` is above 0, else that
 * tap". Both are undone by replacements that must match exactly once in a text that carries the receiver (and not at all in one that does not), so any OTHER change to the receiver still fails the
 * comparison the caller makes.
 */
import { expect } from 'vitest';
import { GLSL_SHADOW_SOFT } from '../../packages/acgl2/src/shaders/shadow.js';

const NEW_HEAD = '  // The receiver plane\'s derivatives, taken while the control flow is still uniform (the returns below depend on the pixel).\n  vec3 dx = dFdx(v_sh);\n  vec3 dy = dFdy(v_sh);\n  if (all(equal(v_sunShare, vec3(0.0)))) return light; // no sun on this surface: nothing to take away, no taps\n';
const NEW_TAP = '  float t = u_shB.x > 0.0 ? shSoft(c, shPlane(dx, dy)) : texture(u_shMap, c);\n  float f = mix(1.0, t, u_shA.y);';
const OLD_TAP = '  float f = mix(1.0, texture(u_shMap, c), u_shA.y);';

export const preSoftShadow = (text: string): string => {
  const has = text.includes('vec3 shadedLight(vec3 light)') ? 1 : 0;
  let t = text;
  for (const [piece, by] of [[GLSL_SHADOW_SOFT, ''], [NEW_HEAD, ''], [NEW_TAP, OLD_TAP]] as const) {
    expect(t.split(piece).length - 1, `${JSON.stringify(piece.slice(0, 50))} in a ${has ? 'receiver' : 'non-receiver'} stage`).toBe(has);
    t = t.replace(piece, by);
  }
  expect(t, 'no token of the soft filter is left').not.toContain('u_shB');
  return t;
};
