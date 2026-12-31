/**
 * A program text (any stage of any acgl2 program, plain or vivid twin) with the edits of the distance-rule fog PR (fog measured per pixel from the character) undone, for the tests that pin a program's
 * text to its value from before that PR (shared so a later intentional edit is named once, here, instead of re-hashing the pins).
 *
 * The PR's deviations, each undone by one guarded replacement (any OTHER change to the source still fails the comparison the caller makes), and the result must name none of the new tokens:
 *   1. the Frame block gained `vec4 u_fogOrigin;` (plain and vivid declarations);
 *   2. every vertex stage that includes GLSL_VERTEX_FOG declares `out vec4 v_fogRel;` and writes `v_fogRel = vec4(<camera-relative position>, <scale>);` beside `v_fog`;
 *   3. every fragment stage that reads `v_fog` includes GLSL_FRAGMENT_FOG (the `in vec4 v_fogRel;` and `fragFog`) after `in vec2 v_fog;` and passes `fragFog(v_fog, v_fogRel)` where it passed `v_fog`;
 *   4. the particle vertex stage's fog branch became three braced statements, one per mode;
 *   5. the horizon fragment's range is measured from the character-relative origin.
 */
import { expect } from 'vitest';
import { GLSL_FRAGMENT_FOG } from '../../packages/acgl2/src/shaders/common.js';
import { preGroundPattern } from './preGroundPattern.ts';

export const preDistanceFog = (text: string): string => {
  const all = (src: string, piece: string, by: string): string => src.split(piece).join(by);
  const once = (src: string, piece: string, by: string): string => { expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 60))}`).toBe(1); return src.replace(piece, by); };
  let t = preGroundPattern(text); // a later edit, which measures from the same origin
  t = all(t, '  vec4 u_fogOrigin;\n', '');
  t = all(t, 'out vec4 v_fogRel;\n', '');
  // the particle branch first (it has three writes of different scales), then the plain `v_fog = vertexFog(length(X), gl_Position.w); v_fogRel = vec4(X, 1.0);`
  const particleNew = `  if (u_partFog.x < 0.5) { v_fog = vertexFog(length(rel), gl_Position.w); v_fogRel = vec4(rel, 1.0); }
  else if (u_partFog.x < 1.5) { v_fog = vec2(0.0, gl_Position.w); v_fogRel = vec4(rel, 0.0); } // no fog: scale 0 keeps the per-pixel factor 0
  else { v_fog = vertexFog(length(rel) * 4.0, gl_Position.w); v_fogRel = vec4(rel, 4.0); }`;
  const particleOld = `  if (u_partFog.x < 0.5) v_fog = vertexFog(length(rel), gl_Position.w);
  else if (u_partFog.x < 1.5) v_fog = vec2(0.0, gl_Position.w);
  else v_fog = vertexFog(length(rel) * 4.0, gl_Position.w);`;
  if (t.includes(particleNew)) t = once(t, particleNew, particleOld);
  t = t.replace(/ v_fogRel = vec4\(\w+, 1\.0\);/g, '');
  t = all(t, GLSL_FRAGMENT_FOG, '');
  t = all(t, 'fragFog(v_fog, v_fogRel)', 'v_fog');
  t = all(t, 'float d = length( v_rel - u_fogOrigin.xyz * u_fogOrigin.w ); // the character\'s distance while the frame fogs per pixel (w = 1; see GLSL_FRAGMENT_FOG), else the eye\'s: x - 0.0 is x exactly\n', 'float d = length( v_rel );\n');
  expect(t, 'no token of the fog-origin edits is left').not.toMatch(/fogOrigin|v_fogRel|fragFog/);
  return t;
};
