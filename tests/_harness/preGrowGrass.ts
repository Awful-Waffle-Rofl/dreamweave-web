/**
 * The four grass VERTEX stages (`grass`, `grassBlade`, `grassCard`, `grassShell`) with the edits of the even-grass PR undone, for the tests that pin the grass text to an earlier value
 * (tests/verify-acgl2-grass-shadow.ts). Apply it BEFORE preAnchorGrass and preGroundGrass. Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * That PR's deviations, each undone by one guarded replacement (it must match exactly once, so any OTHER change to the source still fails the caller's comparison):
 *   1. the three tone rows (styled programs) or tint rows (`grass`) of terrain types 14, 21 and 28, all four programs;
 *   2. blade family only: GLSL_GRASS_GROW, the appearance functions, in the vertex header;
 *   3. blade family only: the keep test is solved for the point's distance (`grassEndDist`) instead of `rnd < keep * thin`;
 *   4. blade family only: the blade / card height is scaled by `grow`, and `v_fade` is `grow`'s dither coverage instead of the edge fade over the last `fadeFraction` of the radius.
 */
import { expect } from 'vitest';
import { GLSL_GRASS_GROW, GRASS_FADE_SOLID, f } from '../../packages/acgl2/src/shaders/grass.js';
import { GRASS_ROAD_CUTOFF } from '../../packages/acgl2/src/grass/contract.js';

const ROAD = f(GRASS_ROAD_CUTOFF);
const MAX4 = 'max(max(vSW.y, vSE.y), max(vNW.y, vNE.y))';
const KEEP = 'grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr)';
const OLD_FADE = '  v_fade = clamp((radius - dist) / max(radius * u_g[3].x, 0.0001), 0.0, 1.0);\n';
const NEW_FADE = `  v_fade = min(1.0, grow * ${f(GRASS_FADE_SOLID)});\n`;
const THIN = '  float thin = mix(1.0, u_g[2].z, dist / radius);\n';

export const preGrowGrass = (vertex: string): string => {
  let v = vertex;
  const cut = (piece: string, by: string): void => { expect(v.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 70))}`).toBe(1); v = v.replace(piece, by); };
  const shell = v.includes('vec2 aRel');
  const today = v.includes('vec3 grassTint(int ty)');
  if (today) {
    cut('  if (ty == 14) return vec3(0.27, 0.38, 0.17);\n', '');
    cut('  if (ty == 21) return vec3(0.34, 0.5, 0.17);\n', '');
    cut('  if (ty == 28) return vec3(0.4, 0.5, 0.2);\n', '');
  } else {
    cut('  if (ty == 14) return vec3(0.27, 0.33, 0.16);\n', '');
    cut('  if (ty == 21) return vec3(0.34, 0.44, 0.16);\n', '');
    cut('  if (ty == 28) return vec3(0.39, 0.46, 0.2);\n', '');
  }
  if (shell) return v;
  const k = today ? '' : ' * patchW';
  cut(GLSL_GRASS_GROW, '');
  const gate = `  float farD = u_g[2].z, band = u_g[3].w;
  if (road > ${ROAD} || dist >= grassEndDist(rnd, ${MAX4}${k}, farD, radius, band)) { emitNothing(); return; }
  float endD = grassEndDist(rnd, ${KEEP}${k}, farD, radius, band);
  if (dist >= endD) { emitNothing(); return; }
  float grow = grassGrow(dist, endD, band);
`;
  cut(gate, `  if (road > ${ROAD} || rnd >= ${MAX4} * thin${k} || rnd >= ${KEEP} * thin${k}) { emitNothing(); return; }\n`);
  if (today) {
    cut('  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));\n', `${THIN}  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));\n`);
    cut('* u01(h1)) * grow;\n', '* u01(h1));\n');
    cut(`  // Appearance: the dither coverage follows the blade's own rise (GLSL_GRASS_GROW).\n${NEW_FADE}`, `  // Edge fade: 1 inside (1 - fadeFraction) * radius, 0 at the radius.\n${OLD_FADE}`);
  } else {
    cut('  vec2 wpos = (vec2(wt) + jit) * spacing;', `${THIN}  vec2 wpos = (vec2(wt) + jit) * spacing;`);
    if (v.includes('float clumpH')) cut('* u01(gHash(hb ^ 0x85ebca6bu))) * grow;\n', '* u01(gHash(hb ^ 0x85ebca6bu)));\n');
    else cut('* u01(gHash(h0 ^ 0x1b873593u))) * grow;\n', '* u01(gHash(h0 ^ 0x1b873593u)));\n');
    cut(NEW_FADE, OLD_FADE);
  }
  return v;
};
