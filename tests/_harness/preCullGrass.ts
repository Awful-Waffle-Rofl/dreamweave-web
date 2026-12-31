/**
 * The grass CARD's vertex stage with the early exits undone (shaders/grassStyles.ts: thinned out, out of view), for the tests that pin the grass programs' text to its value from before them. Every marker is the
 * shipped text and must match exactly once, so any other edit still reaches the callers' pins, and an edit to the exits themselves is refused here (tests/verify-acgl2-grass-cull.ts covers what they do).
 * A vertex stage without the exits (the other programs) comes back as it is. `preGlowGrass` applies it first, so its callers need nothing.
 */
import { GLSL_GRASS_OFFSCREEN } from '../../packages/acgl2/src/shaders/grassStyles.js';

const DRAWS = `  float rnd = u01(gHash(h0 ^ 0xa511e9b3u));
  float farD = u_g[2].z, band = u_g[3].w;
`;
const HEIGHT = '  float gy = grassTerrainHeight(vSW.x, vNW.x, vSE.x, vNE.x, cell.x, fr);\n';
const EARLY = `  // Out early: past the distance this point ends at on the densest ground, or out of view wherever the patches move it (GLSL_GRASS_OFFSCREEN).
${DRAWS}  if (dist >= grassEndDist(rnd, 1.0, farD, radius, band)) { emitNothing(); return; }
  vec2 viewK = vec2(length(vec3(u_viewProj[0].x, u_viewProj[1].x, u_viewProj[2].x)), length(vec3(u_viewProj[0].y, u_viewProj[1].y, u_viewProj[2].y))) + length(vec3(u_viewProj[0].w, u_viewProj[1].w, u_viewProj[2].w));
  float reach = u_gS[3].y + 3.0 * u_g[2].x, camY = u_g[1].z;
  float moveM = hv > 0.0 ? 4.081 * u_gS[2].w * spacing + 2.691 * u_gS[2].z / u_gS[2].y : 0.0;
  vec2 own = rel + u_g[3].yz;
  if (grassOffScreen(u_viewProj * vec4(own.x, float(u_gW.z) - camY, own.y, 1.0), u_viewProj * vec4(own.x, float(u_gW.w) - camY, own.y, 1.0), viewK, reach + moveM)) { emitNothing(); return; }
`;
const STANDS = `${HEIGHT}  vec4 root = u_viewProj * vec4(relCam.x, gy - camY, relCam.y, 1.0);
  if (grassOffScreen(root, root, viewK, reach)) { emitNothing(); return; } // where it really stands
`;

export const preCullGrass = (vertex: string): string => {
  if (!vertex.includes('grassOffScreen')) return vertex;
  const swap = (s: string, a: string, b: string): string => {
    const n = s.split(a).length - 1;
    if (n !== 1) throw new Error(`preCullGrass: ${n} x ${JSON.stringify(a.slice(0, 70))}, not exactly one`); // no vitest import: the smoke page bundles this file (through preGlowGrass)
    return s.replace(a, () => b);
  };
  let s = swap(vertex, GLSL_GRASS_OFFSCREEN, '');
  s = swap(s, EARLY, '');
  s = swap(s, '  if (road > ', `${DRAWS}  if (road > `);
  s = swap(s, STANDS, '');
  return swap(s, '  float grow = grassGrow(dist, endD, band);\n', `  float grow = grassGrow(dist, endD, band);\n${HEIGHT}`);
};
