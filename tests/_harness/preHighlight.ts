/**
 * A program text (any stage of any acgl2 program, plain or twin) with the edits of the hover highlight PR undone, for the tests that pin a program's text to its value from before
 * that PR (shared so a later intentional edit is named once, here, instead of re-hashing the pins). Apply it FIRST, then `preDistanceFog` and the other helpers: the highlight's
 * colour lines name `fragFog(v_fog, v_fogRel)`, which the fog helper rewrites.
 *
 * The PR's deviations, each undone by one guarded replacement (any OTHER change to the source still fails the comparison the caller makes), only in the `mesh` and `cell` families
 * (a program with no `v_hl` is returned as it was, and must hold no highlight token):
 *   1. both stages declare the `Highlight` block (GLSL_HIGHLIGHT_BLOCK), the vertex stage adds `hlHit` (GLSL_HIGHLIGHT_VERTEX), the fragment stage `hlPulse` and `hlTint`;
 *   2. the flat varying `v_hl` is declared (out in the vertex stage, in in the fragment stage) and written `v_hl = hlHit(g_part);` after the part's meta is read;
 *   3. the fragment's lit term passes through `hlTint`: in `mesh` a line of its own after the glow-light term, in `cell` a `litHl` local the two colour calls read in place of `v_light`;
 */
import { expect } from 'vitest';
import { GLSL_HIGHLIGHT_BLOCK, GLSL_HIGHLIGHT_FRAGMENT, GLSL_HIGHLIGHT_VERTEX } from '../../packages/acgl2/src/shaders/common.js';

export const preHighlight = (text: string): string => {
  if (!text.includes('v_hl')) {
    expect(text, 'a program without the highlight varying holds no highlight token').not.toMatch(/\bhl[A-Z]|\bv_hl\b|Highlight|u_hl|Hl\b/);
    return text;
  }
  const once = (src: string, piece: string, by: string): string => { expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 60))}`).toBe(1); return src.replace(piece, by); };
  const lineOnce = (src: string, re: RegExp): string => { expect((src.match(re) ?? []).length, `exactly one line matching ${re}`).toBe(1); return src.replace(re, ''); };
  const isVertex = text.includes('flat out int v_hl;');
  let t = text;
  t = once(t, GLSL_HIGHLIGHT_BLOCK, '');
  if (isVertex) {
    t = once(t, GLSL_HIGHLIGHT_VERTEX, '');
    t = once(t, 'flat out int v_hl;\n', '');
    t = lineOnce(t, /^  v_hl = hlHit\(g_part\);[^\n]*\n/m);
  } else {
    t = once(t, GLSL_HIGHLIGHT_FRAGMENT, '');
    t = once(t, 'flat in int v_hl;\n', '');
    // mesh tints its `lit` local in a line of its own; cell tints into `litHl`, which its colour calls read in place of `v_light`: exactly one of the two forms is present
    const meshTint = /^  lit = hlTint\(lit, float\(v_hl\), u_fogParams\.w\);[^\n]*\n/m, cellTint = /^  vec3 litHl = hlTint\(v_light, float\(v_hl\), u_fogParams\.w\);[^\n]*\n/m;
    expect(meshTint.test(t) !== cellTint.test(t), 'one tint form').toBe(true);
    t = meshTint.test(t) ? lineOnce(t, meshTint) : lineOnce(t, cellTint).split('litHl').join('v_light');
  }
  expect(t, 'no token of the highlight edits is left').not.toMatch(/\bhl[A-Z]|\bv_hl\b|Highlight|u_hl|Hl\b/);
  return t;
};
