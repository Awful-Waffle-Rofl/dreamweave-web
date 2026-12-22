/**
 * A program text (any stage of any acgl2 program, plain or vivid twin) with the edit of the Multiple Pass Alpha depth-cut PR undone, for the tests that pin a program's text to its value from before that
 * PR (shared so a later intentional edit is named once, here, instead of re-hashing the pins).
 *
 * The PR's one deviation: the `mesh` and `cell` fragment stages gained a second clip-test line, right after the surface-reference test, that also discards a texel below `u_look.w` (the Frame block's
 * Multiple Pass Alpha depth cut, 0 = off). The Frame block's own text did not change (look.w was a free lane). Undone by one guarded removal (a stage that has the line has exactly one), and the result
 * must not name `u_look.w`.
 */
import { expect } from 'vitest';

export const preMpaDepthCut = (text: string): string => {
  const re = /  if \(u_pass == 1 && texel\.a < u_look\.w\) discard;[^\n]*\n/g;
  const n = (text.match(re) ?? []).length;
  expect(n, 'at most one depth-cut clip test per stage').toBeLessThanOrEqual(1);
  const t = text.replace(re, '');
  expect(t, 'no token of the depth-cut edit is left').not.toContain('u_look.w');
  return t;
};
