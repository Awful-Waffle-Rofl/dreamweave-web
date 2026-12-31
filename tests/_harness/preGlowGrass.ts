/**
 * The four grass VERTEX stages (`grass`, `grassBlade`, `grassCard`, `grassShell`) with the glow edits undone (the lamp, torch and weapon light on the grass, shaders/grass.ts GLSL_GRASS_GLOW), for the tests
 * that pin the grass text to an earlier value (tests/verify-acgl2-grass-shadow.ts, tests/verify-acgl2-grass-shadow-card.ts) and for the real-GL before / after (tools/lib/acgl2-smoke-page.ts). Apply it
 * BEFORE every older `pre*` helper. Shared so a later intentional edit is named once, here, instead of re-hashing the pins. No fragment stage was edited.
 *
 * Each deviation is undone by one guarded replacement (it must match exactly once, so any OTHER change to the source still fails the caller's comparison):
 *   1. GLSL_GRASS_GLOW (the Lights block, the land's glow term and `grassGlow`), after the shadow receiver in the vertex header;
 *   2. the one line that adds the term to `v_light`, at the instance's root (the shell: at the ground-quad corner).
 */
import { GLSL_GRASS_GLOW } from '../../packages/acgl2/src/shaders/grass.js';
import { preCullGrass } from './preCullGrass.js';

export const GLOW_LINE_ROOT = '  v_light += grassGlow(vec3(relCam.x, gy - u_g[1].z, relCam.y), nrm);\n';
export const GLOW_LINE_SHELL = '  v_light += grassGlow(vec3(p.x + aRel.x, gy - u_g[1].z, p.y + aRel.y), normalize(vec3(-slope.x, 1.0, -slope.y)));\n';

export const preGlowGrass = (vertex: string): string => {
  let v = preCullGrass(vertex); // the newest edit: the card's early exits
  const cut = (piece: string): void => {
    const n = v.split(piece).length - 1;
    if (n !== 1) throw new Error(`preGlowGrass: ${n} x ${JSON.stringify(piece.slice(0, 70))}, not exactly one`); // no vitest import: the smoke page bundles this file
    v = v.replace(piece, () => '');
  };
  cut(GLSL_GRASS_GLOW);
  cut(vertex.includes('vec2 aRel') ? GLOW_LINE_SHELL : GLOW_LINE_ROOT);
  return v;
};
