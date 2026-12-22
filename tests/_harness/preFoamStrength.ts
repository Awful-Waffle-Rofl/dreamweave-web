/**
 * A level 2 water fragment (the `landWater2` program, and its grade twin) with the foam-strength edit (the "Water edge could be toned down" request) undone, for the tests that pin the water text to its value
 * from before it (tests/verify-acgl2-vivid-grade.ts). Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * The edit: `dwWaFoamWeight` returns its weight times `u_waFoam.z` (the strength lane of the Water block). Undone by one guarded replacement (it must match exactly once, so any OTHER change to the source still
 * fails the caller's comparison). A fragment without the foam function (level 1 water, every other program) is returned as it is.
 */
import { expect } from 'vitest';

export const preFoamStrength = (fragment: string): string => {
  if (!fragment.includes('dwWaFoamWeight')) { expect(fragment, 'a fragment without the foam function has no strength lane either').not.toContain('u_waFoam.z'); return fragment; }
  const piece = ' ) * u_waFoam.z;';
  expect(fragment.split(piece).length - 1, 'exactly one foam strength factor').toBe(1);
  const f = fragment.split(piece).join(' );');
  expect(f).not.toContain('u_waFoam.z');
  return f;
};
