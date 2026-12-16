/**
 * Enhanced water, level 1 (Low) GLSL: the pieces the `landWater` program (land.ts, `ShaderParams.water`) adds to the `land` fragment shader. A port of the pre-acgl2 build's
 * `gfx/water/patch.ts` (95ea11c5) level-1 terms, re-expressed for acgl2's per-fragment terrain composite and its gamma-space colour path (see land.ts for what differs and why):
 *   - `dwWaMap` (patch.ts:253-273): the map sample's drift, noise warp and, on running water, a two-phase flow along the field's flow axis;
 *   - the sky tint (patch.ts:300-303, `dl1`): `mix(lit, sky(reflect(-V, up).y), 0.2 * schlick(V.y))`, display space, before the fog.
 * The level 2 and 3 terms (ripples, glints, Fresnel mix, foam, depth tint, mirror) are E12 / E13; the Water block carries the level for them (`u_waMisc.y`).
 *
 * Every constant is WATER_LOOK / WATER_L1_SKY_MIX of water/contract.ts. The small pure functions (`GLSL_WA_*`) are plain `float` / `vec3` functions so a test can evaluate the shipped
 * text numerically (tests/_harness/glslEval.ts) and compare it with its JS mirror.
 */
import {
  FIELD_SPACING_M, WATER_L1_SKY_MIX, WATER_LOOK, WATER_NOISE_PERIOD_M, WATER_SKY_BLEND_Y, RUNNING_WATER_TYPE, WATER_TYPE_MAX, WATER_TYPE_MIN,
} from '../water/contract.js';

/** A GLSL float literal. */
const f = (v: number): string => { const s = String(v); return /[.e]/.test(s) ? s : `${s}.0`; };

/** The Water uniform block (water/contract.ts WATER_BLOCK_OFFSET) and the field sampler. */
export const GLSL_WATER_BLOCK = `layout(std140) uniform Water {
  vec4 u_waXf;
  vec4 u_waMisc;
  vec4 u_waSkyH;
  vec4 u_waSkyZ;
};
uniform sampler2D u_waField;
`;

/** Schlick Fresnel of water at cos(theta) = c. patch.ts:119 (`dwWaSchlick`). */
export const GLSL_WA_SCHLICK = `float dwWaSchlick( float c ) {
  return ${f(WATER_LOOK.fresnelF0)} + ${f(1 - WATER_LOOK.fresnelF0)} * pow( 1.0 - clamp( c, 0.0, 1.0 ), 5.0 );
}`;

/** The tint's weight at view cosine `vy` (V.y, positive when the camera is above the fragment): WATER_L1_SKY_MIX times Schlick. patch.ts:300. */
export const GLSL_WA_TINT_K = `float dwWaTintK( float vy ) {
  return ${f(WATER_L1_SKY_MIX)} * dwWaSchlick( vy );
}`;

/** The sky gradient at height y of the reflected ray: horizon to zenith colour. patch.ts:249-250 (`dwWaSky`). */
export const GLSL_WA_SKY_MIX = `vec3 dwWaSkyMix( vec3 h, vec3 z, float y ) {
  return mix( h, z, smoothstep( 0.0, ${f(WATER_SKY_BLEND_Y)}, y ) );
}`;

/**
 * A scrolling offset that wraps WITHOUT a pop, in CELL-FRACTION units. The old shader (patch.ts:258) added `fract(t * rate)` to `vMapUv`, which already carries the terrain texture's repeat
 * (TerrainRenderer.ts:254-257, :498), so `rate` is in texture REPEATS per second. acgl2's land program multiplies the cell fraction by `crop` to get the texture coordinate
 * (`terrainTexel`), so a texture-space offset of `fract(t * rate)` is `period * fract(t * rate)` cell fractions with `period` = 1 / crop. The wrap is then one whole texture repeat
 * whatever `crop` is, and at the water clock's period (contract.ts waterClock) every shipped rate completes a whole number of repeats, so the clock wrap is seamless too.
 */
export const GLSL_WA_DRIFT = `float dwWaDrift( float t, float rate, float period ) {
  return period * fract( t * rate );
}`;

/** The noise warp of the sample point, in cell fractions: the old (n - 0.5) * 0.03 texture repeats (patch.ts:258) times 1 / crop. `n` is the noise value 0..1. */
export const GLSL_WA_WARP = `float dwWaWarp( float n, float period ) {
  return ( n - 0.5 ) * ${f(WATER_LOOK.warp)} * period;
}`;

/** The flow offset per phase unit at full axis magnitude, in cell fractions: the old flowTiles / flowRate texture repeats (patch.ts:261-266) times 1 / crop. */
export const GLSL_WA_FLOW_SCALE = `float dwWaFlowScale( float period ) {
  return ${f(WATER_LOOK.flowTiles / WATER_LOOK.flowRate)} * period;
}`;

/** The shared GLSL: noise, field sample, the per-fragment water state and the layer sampler. Needs the land fragment's `terrainTexel`, the Water block and `u_fogColor`/`u_fogParams`. */
export const GLSL_WATER_FRAGMENT = `${GLSL_WATER_BLOCK}${GLSL_WA_SCHLICK}
${GLSL_WA_TINT_K}
${GLSL_WA_SKY_MIX}
${GLSL_WA_DRIFT}
${GLSL_WA_WARP}
${GLSL_WA_FLOW_SCALE}
#define DW_WA_PERIOD ${f(WATER_NOISE_PERIOD_M)}
#define DW_WA_SPACING ${f(FIELD_SPACING_M)}
// Water terrain types 0x10-0x14 (water/contract.ts isWaterType); 0x10 is running.
bool dwWaIsWater( uint t ) { return t >= ${WATER_TYPE_MIN}u && t <= ${WATER_TYPE_MAX}u; }
float dwWaHash( vec2 i ) {
  return fract( sin( dot( i, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
}
// Value noise on a lattice that wraps every n cells; .x the value, .yz its derivative. patch.ts:174 (dwWaNoised).
vec3 dwWaNoised( vec2 p, float n ) {
  vec2 i = floor( p );
  vec2 t = p - i;
  vec2 u = t * t * ( 3.0 - 2.0 * t );
  vec2 du = 6.0 * t * ( 1.0 - t );
  vec2 i0 = mod( i, n );
  vec2 i1 = mod( i + 1.0, n );
  float a = dwWaHash( i0 );
  float b = dwWaHash( vec2( i1.x, i0.y ) );
  float c = dwWaHash( vec2( i0.x, i1.y ) );
  float e = dwWaHash( i1 );
  float k = a - b - c + e;
  return vec3( a + ( b - a ) * u.x + ( c - a ) * u.y + k * u.x * u.y, du * ( vec2( b - a, c - a ) + k * u.yx ) );
}
// The flow axis (B, A of the field, 0.5 = still) under the fragment: world +X, +Z. Level of detail 0: no derivatives, so it is safe in non-uniform control flow.
vec2 dwWaFlowAxis( vec3 rel ) {
  vec4 fld = textureLod( u_waField, ( u_waXf.xy + rel.xz / DW_WA_SPACING + u_waXf.w ) * u_waXf.z, 0.0 );
  return ( fld.ba - 0.5 ) * 2.0;
}
// Per-fragment water state, filled once by dwWaPrepare (only when a layer of the fragment is water).
vec2 g_waDrift;   // drift + warp, in cell-fraction units (texture repeats times 1 / crop; u east, v = minus north), the old 'base - uv'
float g_waW;      // the warp noise value of the fragment's flow phase offset
vec2 g_waAxis;    // the flow axis
void dwWaPrepare( vec3 rel, float crop ) {
  vec2 np = ( rel.xz + u_waMisc.zw ) / DW_WA_PERIOD;
  vec3 wn = dwWaNoised( np * ${f(WATER_LOOK.warpLattice)} + mod( vec2( u_waMisc.x * ${f(WATER_LOOK.warpScroll[0])}, u_waMisc.x * ${f(WATER_LOOK.warpScroll[1])} ), ${f(WATER_LOOK.warpLattice)} ), ${f(WATER_LOOK.warpLattice)} );
  float period = 1.0 / max( crop, 0.0001 );
  g_waDrift = vec2( dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[0])}, period ), dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[1])}, period ) ) + dwWaWarp( wn.x, period );
  g_waW = wn.x;
  g_waAxis = dwWaFlowAxis( rel );
}
// A terrain layer's colour, water or not. Water drifts (and, running, flows) by moving the sample point; the alpha maps and the layer composite are untouched.
// The offset is in cell-fraction units (the old texture-repeat offsets times period = 1 / crop): u is east, v is minus north (the land program's texture coordinate is (ab.x, 1 - ab.y)), so it enters as (u, -v) on the cell fractions.
vec3 waLayer( uint layerPlus1, uint type, vec2 ab, vec2 gx, vec2 gy, float crop ) {
  if ( !dwWaIsWater( type ) || u_waMisc.y < 0.5 ) return terrainTexel( layerPlus1, ab, gx, gy, crop );
  vec2 uvOff = g_waDrift;
  if ( type == ${RUNNING_WATER_TYPE}u ) {
    vec2 dir = vec2( g_waAxis.x, - g_waAxis.y ) * dwWaFlowScale( 1.0 / max( crop, 0.0001 ) );
    float ph0 = fract( u_waMisc.x * ${f(WATER_LOOK.flowRate)} + g_waW * 0.5 );
    float ph1 = fract( ph0 + 0.5 );
    vec3 s0 = terrainTexel( layerPlus1, ab + vec2( uvOff.x - dir.x * ph0, - ( uvOff.y - dir.y * ph0 ) ), gx, gy, crop );
    vec3 s1 = terrainTexel( layerPlus1, ab + vec2( uvOff.x - dir.x * ph1, - ( uvOff.y - dir.y * ph1 ) ), gx, gy, crop );
    return mix( s0, s1, abs( 1.0 - 2.0 * ph0 ) );
  }
  return terrainTexel( layerPlus1, ab + vec2( uvOff.x, - uvOff.y ), gx, gy, crop );
}
// The sky tint of a lit colour: mix toward the reflected sky by 0.2 * schlick(V.y), times the share of the fragment that is water and the tint switch (u_waSkyH.w: 0 until the sky
// colours are real). Pure (its inputs are arguments) so a test can evaluate the shipped text. patch.ts:300-303.
vec3 dwWaTint( vec3 c, vec3 h, vec3 z, float skyOn, float level, vec3 rel, float weight ) {
  if ( weight <= 0.0 ) return c;
  if ( level < 0.5 ) return c;
  float vy = ( 0.0 - rel.y ) / max( length( rel ), 0.0001 );
  return mix( c, dwWaSkyMix( h, z, vy ), dwWaTintK( vy ) * weight * skyOn );
}
// retailColorCeil with the sky tint between the light and the fog (the old patch ran after the lit colour and before three's fog chunk). weight = the share of the fragment that is water.
// The light clamps at the frame's HDR ceiling (Frame.look.y, E5: 1.0 unless the effect is on) and the fog colour is acFogColor() (E14: u_fogColor.rgb with the haze tint off), as in the plain land path.
vec3 retailColorWater( vec3 texel, vec3 light, vec2 vfog, vec3 rel, float weight ) {
  vec3 c = dwWaTint( texel * clamp( light, 0.0, u_look.y ), u_waSkyH.rgb, u_waSkyZ.rgb, u_waSkyH.w, u_waMisc.y, rel, weight );
  float f = vfog.x / vfog.y;
  vec3 fogged = f > 0.0 ? mix( c, acFogColor(), f ) : c;
  return u_fogParams.z > 0.5 ? fogged : acSRGBToLinear( fogged );
}
`;
