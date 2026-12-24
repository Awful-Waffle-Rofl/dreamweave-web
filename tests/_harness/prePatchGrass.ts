/**
 * The `grassCard` VERTEX stage with the cards-in-patches edits undone, for the tests that pin the grass text to an earlier value (tests/verify-acgl2-grass-shadow.ts). Apply it BEFORE preGrowGrass,
 * preAnchorGrass and preGroundGrass. Shared so a later intentional edit is named once, here, instead of re-hashing the pins. No other grass stage was edited.
 *
 * Each deviation is undone by one guarded replacement (it must match exactly once, so any OTHER change to the source still fails the caller's comparison):
 *   1. GLSL_GRASS_VARY, the noise, move, height and tint functions, before main;
 *   2. the move of the lattice point after the early radius reject;
 *   3. the varied height, the clump's lean and the clump's tint.
 */
import { expect } from 'vitest';
import { GLSL_GRASS_VARY } from '../../packages/acgl2/src/shaders/grassStyles.js';

export const prePatchGrass = (vertex: string): string => {
  let v = vertex;
  const cut = (piece: string): void => { expect(v.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 70))}`).toBe(1); v = v.replace(piece, ''); };
  cut(GLSL_GRASS_VARY);
  cut(`  float patch01 = 0.5; uint clump = 0u; float hv = u_gS[2].x;
  if (hv > 0.0) { // cards in patches: every gate below reads the moved point; its distance is never less than its own
    rel += varyPoint(wt, jit, (vec2(wt) + jit) * spacing, spacing, u_gS[2].y, u_gS[2].z, u_gS[2].w, patch01, clump);
    dist = varyDist(dist, length(rel));
    if (dist >= radius) { emitNothing(); return; }
  }
`);
  cut('  if (hv > 0.0) H = u_g[2].x * grow * varyHeightFactor(hv, patch01, u01(gHash(h0 ^ 0x1b873593u)), u01(gHash(clump ^ 0x51ed270bu)));\n');
  cut(`  if (hv > 0.0) { // a clump leans one way
    float la = 6.2831853 * u01(gHash(clump ^ 0x2d9f13abu));
    horiz += vec2(cos(la), sin(la)) * (vv * H * hv * 1.1 * u01(gHash(clump ^ 0x6b43a9b5u)));
  }
`);
  cut('  if (hv > 0.0) v_col *= varyTint(hv, patch01, u01(gHash(clump ^ 0x12345678u)), u01(gHash(clump ^ 0x7a1c55e3u)));\n');
  return v;
};
