/**
 * The three blade-family grass VERTEX stages (`grass`, `grassBlade`, `grassCard`) with the ground-read edits of the grass placement PR undone (shared by the tests that pin the grass vertex text to its
 * pre-PR value, so a later intentional edit is named once, here, instead of re-hashing the pins).
 *
 * That PR's deviations in these stages, each undone here by one guarded replacement (it must match exactly once, so any OTHER change to the source still fails the caller's comparison):
 *   1. GLSL_GRASS_GROUND, the ground-read functions, appended to the vertex header;
 *   2. the bilinear `float dens = mix(...)` line, moved out of the placement block (it is no longer computed);
 *   3. the covered-mask words `uvec4 g_cov[..]` of the `Grass` block (the grass covered by static paving: the same PR's second round; `grassCovered(wl)` itself is inside GLSL_GRASS_GROUND, its call in the gate is undone with edit 4);
 *   4. the gate `u01(gHash(h0 ^ 0xa511e9b3u)) >= dens * thin` (`... * thin * patchW` in the styled programs), now `float rnd = ...` plus the early rejects and `grassGroundKeep`.
 * The `grassShell` program is NOT passed through here: it never got the ground read and keeps its raw pin.
 */
import { expect } from 'vitest';
import { GLSL_GRASS_GROUND } from '../../packages/acgl2/src/shaders/grassGround.js';
import { f } from '../../packages/acgl2/src/shaders/grass.js';
import { GRASS_COVER_VEC4, GRASS_ROAD_CUTOFF } from '../../packages/acgl2/src/grass/contract.js';

const DENS = '  float dens = mix(mix(vSW.y, vSE.y, fr.x), mix(vNW.y, vNE.y, fr.x), fr.y);\n';
const ROAD = '  float road = mix(mix(vSW.z, vSE.z, fr.x), mix(vNW.z, vNE.z, fr.x), fr.y);\n';

export const preGroundGrass = (vertex: string): string => {
  const cut = (src: string, piece: string, by: string): string => { expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 60))}`).toBe(1); return src.replace(piece, by); };
  const styled = vertex.includes('patchW'); // only the styled (blade, card) placement carries the patch weight
  const tail = styled ? 'thin * patchW' : 'thin';
  const gate = (rhs: string): string => `  if (road > ${f(GRASS_ROAD_CUTOFF)} || ${rhs}) { emitNothing(); return; }\n`;
  const newGate = `  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));\n${gate(`rnd >= max(max(vSW.y, vSE.y), max(vNW.y, vNE.y)) * ${tail} || grassCovered(wl) || rnd >= grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr) * ${tail}`)}`;
  const oldGate = gate(`u01(gHash(h0 ^ 0xa511e9b3u)) >= dens * ${tail}`);
  let v = cut(vertex, GLSL_GRASS_GROUND, '');
  v = cut(v, `  uvec4 g_cov[${GRASS_COVER_VEC4}];\n`, '');
  v = cut(v, newGate, oldGate);
  return cut(v, ROAD, DENS + ROAD);
};
