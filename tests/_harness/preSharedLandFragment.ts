/**
 * A `land`-family fragment (land, landWater, the level 2 water land) with the shared-decode edits of the grass placement PR undone (shared by the tests that pin the land fragment text to its earlier value,
 * so a later intentional edit is named once, here, instead of re-hashing the pins).
 *
 * That PR moved the land fragment's cell-layer decode and the overlay alpha-map frame into GLSL_LAND_LAYER_DECODE (land.ts), which the passive grass's ground read includes as well, so the two read a cell
 * with one source. The composite itself (the order of the mixes, the samples, the lighting) is untouched. Undoing exactly these seven edits, each a replacement that must match once, must give the earlier
 * fragment text back, so any OTHER change to the land source still fails the comparison the caller makes.
 */
import { expect } from 'vitest';
import { GLSL_LAND_LAYER_DECODE } from '../../packages/acgl2/src/shaders/land.js';
import { preGroundPattern } from './preGroundPattern.ts';

export const preSharedLandFragment = (fragment: string): string => {
  const cut = (src: string, piece: string, by: string): string => { expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 60))}`).toBe(1); return src.replace(piece, by); };
  let f = cut(preGroundPattern(fragment), GLSL_LAND_LAYER_DECODE, '');
  f = cut(f, '  vec2 psw, e, n;\n  landOverlayFrame(rot, psw, e, n);\n  vec2 uv =', '  vec2 psw = LAND_UV[SW_C[rot]], pse = LAND_UV[SE_C[rot]], pnw = LAND_UV[NW_C[rot]];\n  vec2 e = pse - psw, n = pnw - psw;\n  vec2 uv =');
  f = cut(f, '  uint bTex[3] = uint[3](landBlendTex(t0, 0), landBlendTex(t0, 1), landBlendTex(t0, 2));\n  uint bAlpha[3] = uint[3](landBlendAlpha(t1, 0), landBlendAlpha(t1, 1), landBlendAlpha(t1, 2));\n',
    '  uint bTex[3] = uint[3](t0.y & 0xffffu, t0.y >> 16, t0.z & 0xffffu);\n  uint bAlpha[3] = uint[3](t1.x & 0xffffu, t1.x >> 16, t1.y & 0xffffu);\n');
  f = cut(f, 'if (!landBlendUsed(h, i) || bTex[i] == 0u || bAlpha[i] == 0u) continue;\n    int rot = landBlendRot(h, i);', 'if (((h >> uint(6 + i)) & 1u) == 0u || bTex[i] == 0u || bAlpha[i] == 0u) continue;\n    int rot = int((h >> uint(12 + 2 * i)) & 3u);');
  f = cut(f, '    if (landRoadFull(h)) {\n      c = terrainTexel', '    if (((h >> 5u) & 1u) == 1u) {\n      c = terrainTexel');
  f = cut(f, 'uint rAlpha[2] = uint[2](landRoadAlpha(t1, 0), landRoadAlpha(t1, 1));', 'uint rAlpha[2] = uint[2](t1.y >> 16, t1.z & 0xffffu);');
  return cut(f, 'if (!landRoadUsed(h, i) || rAlpha[i] == 0u) continue;\n        int rot = landRoadRot(h, i);', 'if (((h >> uint(9 + i)) & 1u) == 0u || rAlpha[i] == 0u) continue;\n        int rot = int((h >> uint(18 + 2 * i)) & 3u);');
};
