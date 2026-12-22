/**
 * A level 2 water fragment (the `landWater2` program, and its grade twin) with the edits of the distance-rule PR (P9) undone, for the tests that pin the water text to its value from before that PR
 * (tests/verify-acgl2-vivid-grade.ts). Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * That PR's deviations in this fragment, each undone by one guarded replacement (it must match exactly the expected number of times, so any OTHER change to the source still fails the caller's comparison):
 *   1. the Water block gained a `vec4 u_waAnchor;` (the character minus the camera);
 *   2. `retailColorWater2` measures the ripple's and the foam's fade distance from the character (`distC`) instead of from the camera (`dist`).
 * A fragment without the block (every other program) is returned as it is.
 */
import { expect } from 'vitest';

export const preAnchorWater = (fragment: string): string => {
  if (!fragment.includes('u_waAnchor')) { expect(fragment, 'a fragment without the anchor lane has no distC either').not.toContain('distC'); return fragment; }
  const cut = (src: string, piece: string, by: string): string => {
    expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 70))}`).toBe(1);
    return src.split(piece).join(by);
  };
  let f = fragment;
  f = cut(f, '  vec4 u_waAnchor;\n', '');
  f = cut(f, '  float distC = length( rel - u_waAnchor.xyz ); // the distance from the CHARACTER (the camera with no anchor): the ripple and foam fades use it, so turning the camera on its boom changes neither\n', '');
  f = cut(f, 'dwWaRipple( np, distC )', 'dwWaRipple( np, dist )');
  f = cut(f, 'dwWaFoamWeight( weight, np, distC )', 'dwWaFoamWeight( weight, np, dist )');
  expect(f).not.toContain('u_waAnchor'); expect(f).not.toContain('distC');
  return f;
};
