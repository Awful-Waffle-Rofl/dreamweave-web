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
 * A scrolling offset that wraps WITHOUT a pop: `rate` cells per second, wrapped over `period` cells. The old shader wrapped drift with fract(t * rate) in cell-UV units; here the
 * texture repeats every `period` = 1 / crop cells (the land program's texture coordinate is cell fraction times crop), so the wrap must be that long or the texture jumps. Used with
 * the water clock (contract.ts waterClock), at which every shipped rate completes a whole number of periods for crop in {0.125 .. 2}.
 */
export const GLSL_WA_DRIFT = `float dwWaDrift( float t, float rate, float period ) {
  return period * fract( t * rate / period );
}`;

/** The shared GLSL: noise, field sample, the per-fragment water state and the layer sampler. Needs the land fragment's `terrainTexel`, the Water block and `u_fogColor`/`u_fogParams`. */
export const GLSL_WATER_FRAGMENT = `${GLSL_WATER_BLOCK}${GLSL_WA_SCHLICK}
${GLSL_WA_TINT_K}
${GLSL_WA_SKY_MIX}
${GLSL_WA_DRIFT}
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
vec2 g_waDrift;   // drift + warp, in cell-UV units (u east, v = minus north), the old 'base - uv'
float g_waW;      // the warp noise value of the fragment's flow phase offset
vec2 g_waAxis;    // the flow axis
void dwWaPrepare( vec3 rel, float crop ) {
  vec2 np = ( rel.xz + u_waMisc.zw ) / DW_WA_PERIOD;
  vec3 wn = dwWaNoised( np * ${f(WATER_LOOK.warpLattice)} + mod( vec2( u_waMisc.x * ${f(WATER_LOOK.warpScroll[0])}, u_waMisc.x * ${f(WATER_LOOK.warpScroll[1])} ), ${f(WATER_LOOK.warpLattice)} ), ${f(WATER_LOOK.warpLattice)} );
  float period = 1.0 / max( crop, 0.0001 );
  g_waDrift = vec2( dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[0])}, period ), dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[1])}, period ) ) + ( wn.x - 0.5 ) * ${f(WATER_LOOK.warp)};
  g_waW = wn.x;
  g_waAxis = dwWaFlowAxis( rel );
}
// A terrain layer's colour, water or not. Water drifts (and, running, flows) by moving the sample point; the alpha maps and the layer composite are untouched.
// The offset is in cell-UV units: u is east, v is minus north (the land program's texture coordinate is (ab.x, 1 - ab.y)), so it enters as (u, -v) on the cell fractions.
vec3 waLayer( uint layerPlus1, uint type, vec2 ab, vec2 gx, vec2 gy, float crop ) {
  if ( !dwWaIsWater( type ) || u_waMisc.y < 0.5 ) return terrainTexel( layerPlus1, ab, gx, gy, crop );
  vec2 uvOff = g_waDrift;
  if ( type == ${RUNNING_WATER_TYPE}u ) {
    vec2 dir = vec2( g_waAxis.x, - g_waAxis.y ) * ${f(WATER_LOOK.flowTiles / WATER_LOOK.flowRate)};
    float ph0 = fract( u_waMisc.x * ${f(WATER_LOOK.flowRate)} + g_waW * 0.5 );
    float ph1 = fract( ph0 + 0.5 );
    vec3 s0 = terrainTexel( layerPlus1, ab + vec2( uvOff.x - dir.x * ph0, - ( uvOff.y - dir.y * ph0 ) ), gx, gy, crop );
    vec3 s1 = terrainTexel( layerPlus1, ab + vec2( uvOff.x - dir.x * ph1, - ( uvOff.y - dir.y * ph1 ) ), gx, gy, crop );
    return mix( s0, s1, abs( 1.0 - 2.0 * ph0 ) );
  }
  return terrainTexel( layerPlus1, ab + vec2( uvOff.x, - uvOff.y ), gx, gy, crop );
}
// retailColor with the sky tint between the light and the fog (the old patch ran after the lit colour and before three's fog chunk). weight = the share of the fragment that is water.
vec3 retailColorWater( vec3 texel, vec3 light, vec2 vfog, vec3 rel, float weight ) {
  vec3 c = texel * clamp( light, 0.0, 1.0 );
  if ( weight > 0.0 && u_waMisc.y > 0.5 ) {
    float dist = length( rel );
    float vy = - rel.y / max( dist, 0.0001 );
    c = mix( c, dwWaSkyMix( u_waSkyH.rgb, u_waSkyZ.rgb, vy ), dwWaTintK( vy ) * weight );
  }
  c = mix( c, u_fogColor.rgb, vfog.x / vfog.y );
  return u_fogParams.z > 0.5 ? c : acSRGBToLinear( c );
}
`;
