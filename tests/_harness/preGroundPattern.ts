/**
 * A `land`-family fragment (land, landWater, landWater2 and its grade twin) with the pattern-by-distance edits undone, for the tests that pin the land and water text to its value from before them (called by
 * preDistanceFog and preSharedLandFragment, so a later intentional edit is named once, here, instead of re-hashing the pins).
 *
 * The edits. Each marker must match exactly once, but the new blocks are cut whole, so a change INSIDE them does not reach the callers' pins: tests/verify-acgl2-ground-by-distance.ts runs those blocks. Any change outside them still
 * fails the caller's comparison.
 *   1. land.ts: `groundTexel` and `g_broad` (the ground's texture by distance, landTexScale negative), and the land program's samples going through it;
 *   2. water.ts, level 1: `dwWaPace`, the same speed in metres on every block;
 *   3. water.ts, level 2: the water pattern by distance from the character instead of by the block's cell count.
 */
import { expect } from 'vitest';
import { GLSL_WA_FAR_WEIGHT, GLSL_WA_PACE } from '../../packages/acgl2/src/shaders/water.js';

/** The water state and the layer sampler as they were, level 1's text (level 2's differed by the sampler's name). The behaviour tests use it as the control. */
export const OLD_WATER_LAYER = `// Per-fragment water state, filled once by dwWaPrepare (only when a layer of the fragment is water).
vec2 g_waDrift;   // drift + warp, in cell-fraction units (texture repeats times 1 / crop; u east, v = minus north), the old 'base - uv'
float g_waW;      // the warp noise value of the fragment's flow phase offset
vec2 g_waAxis;    // the flow axis
void dwWaPrepare( vec3 rel, float crop ) {
  vec2 np = ( rel.xz + u_waMisc.zw ) / DW_WA_PERIOD;
  vec3 wn = dwWaNoised( np * 24.0 + mod( vec2( u_waMisc.x * 0.15, u_waMisc.x * 0.11 ), 24.0 ), 24.0 );
  float period = 1.0 / max( crop, 0.0001 );
  g_waDrift = vec2( dwWaDrift( u_waMisc.x, 0.006, period ), dwWaDrift( u_waMisc.x, 0.004, period ) ) + dwWaWarp( wn.x, period );
  g_waW = wn.x;
  g_waAxis = dwWaFlowAxis( rel );
}
// A terrain layer's colour, water or not. Water drifts (and, running, flows) by moving the sample point; the alpha maps and the layer composite are untouched.
// The offset is in cell-fraction units (the old texture-repeat offsets times period = 1 / crop): u is east, v is minus north (the land program's texture coordinate is (ab.x, 1 - ab.y)), so it enters as (u, -v) on the cell fractions.
vec3 waLayer( uint layerPlus1, uint type, vec2 ab, vec2 gx, vec2 gy, float crop ) {
  if ( !dwWaIsWater( type ) || u_waMisc.y < 0.5 ) return terrainTexel( layerPlus1, ab, gx, gy, crop );
  vec2 uvOff = g_waDrift;
  if ( type == 16u ) {
    vec2 dir = vec2( g_waAxis.x, - g_waAxis.y ) * dwWaFlowScale( 1.0 / max( crop, 0.0001 ) );
    float ph0 = fract( u_waMisc.x * 0.35 + g_waW * 0.5 );
    float ph1 = fract( ph0 + 0.5 );
    vec3 s0 = terrainTexel( layerPlus1, ab + vec2( uvOff.x - dir.x * ph0, - ( uvOff.y - dir.y * ph0 ) ), gx, gy, crop );
    vec3 s1 = terrainTexel( layerPlus1, ab + vec2( uvOff.x - dir.x * ph1, - ( uvOff.y - dir.y * ph1 ) ), gx, gy, crop );
    return mix( s0, s1, abs( 1.0 - 2.0 * ph0 ) );
  }
  return terrainTexel( layerPlus1, ab + vec2( uvOff.x, - uvOff.y ), gx, gy, crop );
}
`;

const LAYER_START = '// Per-fragment water state, filled once', LAYER_END = '// The sky tint of a lit colour: mix toward';
const GROUND_START = "// The ground's texture by distance (landTexScale negative", GROUND_END = 'layout(std140) uniform Water {';

export const preGroundPattern = (fragment: string): string => {
  const once = (src: string, piece: string): void => { expect(src.split(piece).length - 1, `exactly one ${JSON.stringify(piece.slice(0, 70))}`).toBe(1); };
  const cut = (src: string, piece: string, by: string): string => { once(src, piece); return src.split(piece).join(by); };
  const between = (src: string, from: string, to: string, by: string): string => {
    once(src, from); const a = src.indexOf(from), b = src.indexOf(to, a);
    expect(b, `${JSON.stringify(to)} after it`).toBeGreaterThan(a);
    return src.slice(0, a) + by + src.slice(b);
  };
  if (!fragment.includes('groundTexel')) { expect(fragment, 'a fragment without the ground sampler has no broad pattern either').not.toMatch(/g_broad|dwWaPace|dwWaFarWeight/); return fragment; }
  const wet = fragment.includes(GROUND_END), l2 = fragment.includes('retailColorWater2');
  let f = between(fragment, GROUND_START, wet ? GROUND_END : 'void main() {', '');
  f = cut(f, 'abs(u_sunDir.w);\n', 'u_sunDir.w;\n');
  f = between(f, '  if (u_sunDir.w < 0.0) g_broad = ', '  int cell = ', '');
  f = cut(f, '      c = groundTexel(roadL,', '      c = terrainTexel(roadL,');
  f = cut(f, '        c = mix(c, groundTexel(roadL,', '        c = mix(c, terrainTexel(roadL,');
  if (!wet) return cut(cut(f, 'groundTexel(baseL,', 'terrainTexel(baseL,'), 'groundTexel(bTex[i],', 'terrainTexel(bTex[i],');
  f = cut(f, 'dwWaPrepare(v_rel, crop, side);', 'dwWaPrepare(v_rel, crop);');
  f = cut(f, `${l2 ? GLSL_WA_FAR_WEIGHT : GLSL_WA_PACE}\n`, '');
  return between(f, LAYER_START, LAYER_END, l2 ? OLD_WATER_LAYER.replace('vec3 waLayer(', 'vec3 waLayerRaw(') : OLD_WATER_LAYER);
};
