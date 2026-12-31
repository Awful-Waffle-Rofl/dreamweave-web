/**
 * Enhanced water, level 1 (Low) GLSL: the pieces the `landWater` program (land.ts, `ShaderParams.water`) adds to the `land` fragment shader. A port of the pre-acgl2 build's
 * `gfx/water/patch.ts` (95ea11c5) level-1 terms, re-expressed for acgl2's per-fragment terrain composite and its gamma-space colour path (see land.ts for what differs and why):
 *   - `dwWaMap` (patch.ts:253-273): the map sample's drift, noise warp and, on running water, a two-phase flow along the field's flow axis;
 *   - the sky tint (patch.ts:300-303, `dl1`): `mix(lit, sky(reflect(-V, up).y), 0.2 * schlick(V.y))`, display space, before the fog.
 * The level 2 terms (Medium and High: ripples, sky reflection, sun and moon glints, foam, depth tint) are the second half of this file (`GLSL_WATER_FRAGMENT_L2`, E12); the level 3 mirror is E13. The level 1 text
 * (`GLSL_WATER_FRAGMENT`) is what E11 shipped except for the water state and the layer sampler, whose drift, warp and flow now run alike in metres on every block (GLSL_WA_PACE;
 * tests/verify-acgl2-ground-by-distance.ts runs them). tests/verify-acgl2-water-level2.ts pins the text outside them against the E11 head.
 *
 * Every constant is WATER_LOOK / WATER_L1_SKY_MIX of water/contract.ts. The small pure functions (`GLSL_WA_*`) are plain `float` / `vec3` functions so a test can evaluate the shipped
 * text numerically (tests/_harness/glslEval.ts) and compare it with its JS mirror.
 */
import {
  FIELD_SPACING_M, WATER_L1_SKY_MIX, WATER_LOOK, WATER_NOISE_PERIOD_M, WATER_SKY_BLEND_Y, RUNNING_WATER_TYPE, WATER_TYPE_MAX, WATER_TYPE_MIN,
  WATER_FOAM_BAND, WATER_FRESNEL_MAX, WATER_GLINT_POWER, WATER_LEVEL2, WATER_LOOK2, WATER_MOON_GLINT_POWER, WATER_NIGHT_BODY, WATER_NIGHT_REFL_BOOST, WATER_REFL_TINT, WATER_REFL_TINT_SKY,
  WATER_NOISE_SLOPE_VAR, WATER_SKY_LOD, WATER_TINTS_DISPLAY,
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

/** The level 2 Water block: the level 1 members, then the sun, the sun glint, and the two moons (water/contract.ts WATER_BLOCK2_OFFSET); the sky cube's sampler. */
export const GLSL_WATER_BLOCK2 = `layout(std140) uniform Water {
  vec4 u_waXf;
  vec4 u_waMisc;
  vec4 u_waSkyH;
  vec4 u_waSkyZ;
  vec4 u_waSun;
  vec4 u_waSunCol;
  vec4 u_waMoon0;
  vec4 u_waMoon1;
  vec4 u_waRip;
  vec4 u_waFoam;
  vec4 u_waAnchor;
};
uniform sampler2D u_waField;
uniform samplerCube u_waSkyCube;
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

/**
 * How far the texture motion of a block drawn with `side` cells runs against a full block's (8), in texture repeats: retail draws the terrain textures of a reduced block larger on the ground (a quarter of the repeats per
 * cell, over a cell 2 to 8 times as wide), 8, 16 and 32 times at 4, 2 and 1 cells a side. Every rate here is in repeats, so without this the same river ran 8 times as fast from the first reduced ring on. The flow and the
 * warp take it as an amplitude (their phases are unchanged, so the clock still wraps without a pop).
 */
export const GLSL_WA_PACE = `float dwWaPace( float side ) {
  return side < 8.0 ? side / 32.0 : 1.0;
}`;
/** The still-water drift is a scroll, so it can only be slowed by its rate, and the water clock (WATER_TIME_PERIOD_S) holds a whole number of repeats down to an eighth of it: 2 and 1 cells a side stay at that eighth (0.14 and 0.29 m a second). */
export const WATER_DRIFT_PACE_MIN = 1 / 8;

/** The broad pattern's weight at `d` metres from the character: 0 up close, 1 far (WATER_LOOK2.farBlend). */
export const GLSL_WA_FAR_WEIGHT = `float dwWaFarWeight( float d ) {
  return smoothstep( ${f(WATER_LOOK2.farBlend[0])}, ${f(WATER_LOOK2.farBlend[1])}, d );
}`;

/** The drift of the broad pattern of level 1, in repeats a second against the small one's: the same metres a second over a repeat 8 times as long (land.ts `groundTexel`; an eighth is what the water clock allows, WATER_DRIFT_PACE_MIN). */
const L1_BROAD = WATER_DRIFT_PACE_MIN;
/**
 * Level 1: the water state and the layer sampler, in the block's own cell fractions (the texture's size is the block's). Where the ground's texture goes by distance (land.ts `g_broad`: High's far-terrain detail keeps
 * full cells far out) the water takes the same broad size by the same weight, at the same speed in metres; only Low's water under a High ground row meets that.
 */
const GLSL_WATER_LAYER_L1 = `// Per-fragment water state, filled once by dwWaPrepare (only when a layer of the fragment is water).
vec2 g_waDrift;   // drift + warp, in cell-fraction units (texture repeats times 1 / crop; u east, v = minus north), the old 'base - uv'
vec2 g_waBroad;   // the broad pattern's: the same speed, starting over on ITS repeats
float g_waW;      // the warp noise value of the fragment's flow phase offset
float g_waPace;   // dwWaPace of the block
vec2 g_waAxis;    // the flow axis
void dwWaPrepare( vec3 rel, float crop, float side ) {
  vec2 np = ( rel.xz + u_waMisc.zw ) / DW_WA_PERIOD;
  vec3 wn = dwWaNoised( np * ${f(WATER_LOOK.warpLattice)} + mod( vec2( u_waMisc.x * ${f(WATER_LOOK.warpScroll[0])}, u_waMisc.x * ${f(WATER_LOOK.warpScroll[1])} ), ${f(WATER_LOOK.warpLattice)} ), ${f(WATER_LOOK.warpLattice)} );
  float period = 1.0 / max( crop, 0.0001 );
  g_waPace = dwWaPace( side );
  float dp = max( g_waPace, ${f(WATER_DRIFT_PACE_MIN)} );
  g_waDrift = vec2( dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[0])} * dp, period ), dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[1])} * dp, period ) ) + dwWaWarp( wn.x, period ) * g_waPace;
  g_waBroad = vec2( dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[0])} * ${f(L1_BROAD)}, period * ${f(1 / L1_BROAD)} ), dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[1])} * ${f(L1_BROAD)}, period * ${f(1 / L1_BROAD)} ) ) + dwWaWarp( wn.x, period );
  g_waW = wn.x;
  g_waAxis = dwWaFlowAxis( rel );
}
// The layer moved by the state plus move (cell fractions, u east, v minus north), so the offset enters as (u, -v); past the ground's fade, the broad pattern moved as many metres.
vec3 waTexel( uint layerPlus1, vec2 ab, vec2 move, vec2 gx, vec2 gy, float crop ) {
  vec2 o = g_waDrift + move;
  if ( g_broad <= 0.0 ) return terrainTexel( layerPlus1, ab + vec2( o.x, - o.y ), gx, gy, crop );
  float len = min( 192.0 / abs( u_sunDir.w ), 192.0 );
  float k = 192.0 / ( float( v_side ) * len );
  vec2 b = ( v_side < 8 ? g_waDrift : g_waBroad ) + move; // a reduced block (on screen until High's plan reaches it) repeats that broadly already, and its own state is paced for it
  vec3 far = terrainTexel( layerPlus1, v_local / len + vec2( b.x, - b.y ) * k, gx * k, gy * k, 1.0 );
  return g_broad >= 1.0 ? far : mix( terrainTexel( layerPlus1, ab + vec2( o.x, - o.y ), gx, gy, crop ), far, g_broad );
}
// A terrain layer's colour, water or not. Water drifts (and, running, flows) by moving the sample point; the alpha maps and the layer composite are untouched.
// The offset is in cell-fraction units (the old texture-repeat offsets times period = 1 / crop): u is east, v is minus north (the land program's texture coordinate is (ab.x, 1 - ab.y)), so it enters as (u, -v) on the cell fractions.
vec3 waLayer( uint layerPlus1, uint type, vec2 ab, vec2 gx, vec2 gy, float crop ) {
  if ( !dwWaIsWater( type ) || u_waMisc.y < 0.5 ) return groundTexel( layerPlus1, ab, gx, gy, crop );
  if ( type == ${RUNNING_WATER_TYPE}u ) {
    vec2 dir = vec2( g_waAxis.x, - g_waAxis.y ) * dwWaFlowScale( 1.0 / max( crop, 0.0001 ) ) * g_waPace;
    float ph0 = fract( u_waMisc.x * ${f(WATER_LOOK.flowRate)} + g_waW * 0.5 );
    float ph1 = fract( ph0 + 0.5 );
    return mix( waTexel( layerPlus1, ab, - dir * ph0, gx, gy, crop ), waTexel( layerPlus1, ab, - dir * ph1, gx, gy, crop ), abs( 1.0 - 2.0 * ph0 ) );
  }
  return waTexel( layerPlus1, ab, vec2( 0.0 ), gx, gy, crop );
}
`;

/** The broad pattern's drift and flow in repeats a second against the small one's: `farPace` times the metres over a repeat `farPattern` times as long. */
const FAR_RATE = WATER_LOOK2.farPace / WATER_LOOK2.farPattern;
/** Level 2: the water state and the layer sampler, in metres on the ground: the pattern's size and speed depend on the distance from the character, not on the block's cell count (WATER_LOOK2.farBlend). */
const GLSL_WATER_LAYER_L2 = `// Per-fragment water state, filled once by dwWaPrepare (only when a layer of the fragment is water).
float g_waW;      // the warp noise value of the fragment's flow phase offset
float g_waCell;   // the block's cell edge, metres
float g_waFar;    // the broad pattern's weight
vec2 g_waAxis;    // the flow axis
void dwWaPrepare( vec3 rel, float crop, float side ) {
  vec2 np = ( rel.xz + u_waMisc.zw ) / DW_WA_PERIOD;
  vec3 wn = dwWaNoised( np * ${f(WATER_LOOK.warpLattice)} + mod( vec2( u_waMisc.x * ${f(WATER_LOOK.warpScroll[0])}, u_waMisc.x * ${f(WATER_LOOK.warpScroll[1])} ), ${f(WATER_LOOK.warpLattice)} ), ${f(WATER_LOOK.warpLattice)} );
  g_waCell = 192.0 / side;
  g_waFar = dwWaFarWeight( length( rel - u_waAnchor.xyz ) );
  g_waW = wn.x;
  g_waAxis = dwWaFlowAxis( rel );
}
// One pattern of a water layer. It repeats every len metres from the block's south-west corner (a whole number of times a block, so it runs on across cells and blocks); rate = its motion against the small pattern's, in repeats.
// The offset enters as (u, -v): u is east, v is minus north (the land program's texture coordinate is (ab.x, 1 - ab.y)).
vec3 waPattern( uint layerPlus1, uint type, vec2 gx, vec2 gy, float len, float rate ) {
  vec2 q = v_local / len;
  vec2 dx = gx * ( g_waCell / len );
  vec2 dy = gy * ( g_waCell / len );
  vec2 off = vec2( dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[0])} * rate, 1.0 ), dwWaDrift( u_waMisc.x, ${f(WATER_LOOK.drift[1])} * rate, 1.0 ) ) + dwWaWarp( g_waW, 1.0 ) * rate;
  if ( type != ${RUNNING_WATER_TYPE}u ) return terrainTexel( layerPlus1, q + vec2( off.x, - off.y ), dx, dy, 1.0 );
  vec2 dir = vec2( g_waAxis.x, - g_waAxis.y ) * dwWaFlowScale( 1.0 ) * rate;
  float ph0 = fract( u_waMisc.x * ${f(WATER_LOOK.flowRate)} + g_waW * 0.5 );
  float ph1 = fract( ph0 + 0.5 );
  vec3 s0 = terrainTexel( layerPlus1, q + vec2( off.x - dir.x * ph0, - ( off.y - dir.y * ph0 ) ), dx, dy, 1.0 );
  vec3 s1 = terrainTexel( layerPlus1, q + vec2( off.x - dir.x * ph1, - ( off.y - dir.y * ph1 ) ), dx, dy, 1.0 );
  return mix( s0, s1, abs( 1.0 - 2.0 * ph0 ) );
}
// A terrain layer's colour, water or not. The alpha maps and the layer composite are untouched. Two patterns are sampled only inside the cross fade.
vec3 waLayerRaw( uint layerPlus1, uint type, vec2 ab, vec2 gx, vec2 gy, float crop ) {
  if ( !dwWaIsWater( type ) || u_waMisc.y < 0.5 ) return groundTexel( layerPlus1, ab, gx, gy, crop );
  float len = ${f(FIELD_SPACING_M)} / abs( u_sunDir.w );
  vec3 c = vec3( 0.0 );
  if ( g_waFar < 1.0 ) c = waPattern( layerPlus1, type, gx, gy, len, 1.0 ) * ( 1.0 - g_waFar );
  if ( g_waFar > 0.0 ) c = c + waPattern( layerPlus1, type, gx, gy, min( len * ${f(WATER_LOOK2.farPattern)}, 192.0 ), ${f(FAR_RATE)} ) * g_waFar;
  return c;
}
`;

/**
 * The shared GLSL: noise, field sample, the per-fragment water state and the layer sampler. Needs the land fragment's `terrainTexel`, the Water block and `u_fogColor`/`u_fogParams`.
 * `l2` adds the level 2 pieces (below); with `l2` false every conditional piece is the empty string and the text is E11's exactly.
 */
function waterFragment(l2: boolean): string {
  return `${l2 ? GLSL_WATER_BLOCK2 : GLSL_WATER_BLOCK}${GLSL_WA_SCHLICK}
${GLSL_WA_TINT_K}
${GLSL_WA_SKY_MIX}
${GLSL_WA_DRIFT}
${GLSL_WA_WARP}
${GLSL_WA_FLOW_SCALE}
${l2 ? GLSL_WA_FAR_WEIGHT : GLSL_WA_PACE}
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
${l2 ? 'float g_waShore;   // level 2: the shore distance (G of the field, 0..1 over the 96 m cap) under the fragment, set by dwWaFlowAxis\n' : ''}// The flow axis (B, A of the field, 0.5 = still) under the fragment: world +X, +Z. Level of detail 0: no derivatives, so it is safe in non-uniform control flow.
vec2 dwWaFlowAxis( vec3 rel ) {
  vec4 fld = textureLod( u_waField, ( u_waXf.xy + rel.xz / DW_WA_SPACING + u_waXf.w ) * u_waXf.z, 0.0 );
${l2 ? '  g_waShore = fld.g;\n' : ''}  return ( fld.ba - 0.5 ) * 2.0;
}
${l2 ? GLSL_WATER_LAYER_L2 : GLSL_WATER_LAYER_L1}// The sky tint of a lit colour: mix toward the reflected sky by 0.2 * schlick(V.y), times the share of the fragment that is water and the tint switch (u_waSkyH.w: 0 until the sky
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
${l2 ? GLSL_WATER_LEVEL2 : ''}`;
}

/** The level 1 water fragment text: what E11 shipped. */
export const GLSL_WATER_FRAGMENT = waterFragment(false);

// ------------------------------------------------------------------------------------------------ level 2 (E12)

/** The share of an octave a pixel still shows, from its cells (`cell` metres) and the pixel's footprint `fp` (metres of water the pixel covers along its long axis): 1 while `fp` is at most 0.35 of a cell, fading to 0 as it reaches a whole cell. WATER_LOOK2.rippleKeep. */
export const GLSL_WA_RIPPLE_KEEP = `float dwWaRippleKeep( float fp, float cell ) {
  return 1.0 - smoothstep( ${f(WATER_LOOK2.rippleKeep[0])}, ${f(WATER_LOOK2.rippleKeep[1])}, fp / cell );
}`;

/** The largest step k of the far ripples' cell ladder (cells of 2^k metres). */
const FAR_TOP = Math.log2(WATER_LOOK2.rippleFar.maxCellM);
/**
 * The far ripples' derivative (unit slope variance times WATER_NOISE_SLOPE_VAR): a ladder of cells of 1, 2, 4 ... metres, the two steps around `cellPerPixel` footprints cross-faded, so the drawn cells
 * stay about that many pixels long. They ride octave 0's scroll in metres (its period, 384 m, is a whole number of cells at every step, so the wrap has no seam). The constant offset keeps the 1 m step off octave 0's own lattice: the
 * same noise added to itself would double the slope where the two overlap. `floor( exp2 + 0.5 )`: exp2 need not be exact, and a lattice of 95.99 cells would tear at the wrap.
 */
export const GLSL_WA_RIPPLE_FAR = `vec2 dwWaRippleFar( vec2 np, float fp ) {
  float lv = clamp( log2( ${f(WATER_LOOK2.rippleFar.cellPerPixel)} * fp ), 0.0, ${f(FAR_TOP)} );
  float k = min( floor( lv ), ${f(FAR_TOP - 1)} );
  float t = lv - k;
  float s0 = floor( exp2( k ) + 0.5 );
  float s1 = s0 * 2.0;
  vec3 a = dwWaNoised( np * ( DW_WA_PERIOD / s0 ) + u_waRip.xy / s0 + vec2( 17.3, 9.7 ), DW_WA_PERIOD / s0 );
  vec3 b = dwWaNoised( np * ( DW_WA_PERIOD / s1 ) + u_waRip.xy / s1 + vec2( 17.3, 9.7 ), DW_WA_PERIOD / s1 );
  return a.yz * sqrt( 1.0 - t ) + b.yz * sqrt( t );
}`;

/**
 * The ripples' normal (xyz) and the slope variance per axis the pixel cannot show (w): two value-noise lattices scrolling against each other, slope scaled and faded to flat with distance (patch.ts:213-218), each octave kept
 * only as far as the pixel's footprint `fp` can resolve it; the far ripples take over part of what was faded and w carries the rest to the shading. Where both octaves fit the pixel w is 0 and the normal is the old one.
 * Needs `dwWaNoised`, `dwWaRippleKeep`, `dwWaRippleFar`, `DW_WA_PERIOD` and `u_waRip` (the scrolls, already reduced to each lattice on the host: WATER_PHASE_RATES).
 */
export const GLSL_WA_RIPPLE = `vec4 dwWaRipple( vec2 np, float dist, float fp ) {
  float amp = ${f(WATER_LOOK2.rippleAmp)} * ( 1.0 - smoothstep( ${f(WATER_LOOK2.rippleFade[0])}, ${f(WATER_LOOK2.rippleFade[1])}, dist ) );
  if ( amp <= 0.0 ) return vec4( 0.0, 1.0, 0.0, 0.0 );
  float sa = ${f(WATER_LOOK2.rippleLattice[0])} / DW_WA_PERIOD;
  float sb = ${f(WATER_LOOK2.rippleLattice[1] * 0.5)} / DW_WA_PERIOD;
  float ka = dwWaRippleKeep( fp, DW_WA_PERIOD / ${f(WATER_LOOK2.rippleLattice[0])} );
  float kb = dwWaRippleKeep( fp, DW_WA_PERIOD / ${f(WATER_LOOK2.rippleLattice[1])} );
  vec2 g = vec2( 0.0 );
  if ( ka > 0.0 ) { vec3 a = dwWaNoised( np * ${f(WATER_LOOK2.rippleLattice[0])} + u_waRip.xy, ${f(WATER_LOOK2.rippleLattice[0])} ); g = a.yz * ( sa * ka ); }
  if ( kb > 0.0 ) { vec3 b = dwWaNoised( np * ${f(WATER_LOOK2.rippleLattice[1])} + u_waRip.zw, ${f(WATER_LOOK2.rippleLattice[1])} ); g = g + b.yz * ( sb * kb ); }
  float lost = sa * sa * ( 1.0 - ka * ka ) + sb * sb * ( 1.0 - kb * kb );
  if ( lost > 0.0 ) {
    float share = ${f(WATER_LOOK2.rippleFar.share)} * ( 1.0 - smoothstep( ${f(WATER_LOOK2.rippleFar.maxCellM / WATER_LOOK2.rippleFar.cellPerPixel)}, ${f((2 * WATER_LOOK2.rippleFar.maxCellM) / WATER_LOOK2.rippleFar.cellPerPixel)}, fp ) );
    if ( share > 0.0 ) g = g + dwWaRippleFar( np, fp ) * sqrt( share * lost );
    lost = lost * ( 1.0 - share );
  }
  return vec4( normalize( vec3( - g.x * amp, 1.0, - g.y * amp ) ), ${f(WATER_NOISE_SLOPE_VAR)} * lost * amp * amp );
}`;

const FOAM_MID = (WATER_FOAM_BAND[0] + WATER_FOAM_BAND[1]) / 2;
/** The foam's band: where the water share `w` is inside WATER_FOAM_BAND, a bump peaking in the middle. patch.ts:220 (the `band` of `dwWaFoamWeight`). */
export const GLSL_WA_FOAM_BAND = `float dwWaFoamBand( float w ) {
  return smoothstep( ${f(WATER_FOAM_BAND[0])}, ${f(FOAM_MID)}, w ) * ( 1.0 - smoothstep( ${f(FOAM_MID)}, ${f(WATER_FOAM_BAND[1])}, w ) );
}`;
/** The foam's break-up and distance fade on top of the band, times the foam strength. patch.ts:220-224. Needs `dwWaNoised`, `dwWaFoamBand`, `u_waFoam` (the lattice scroll and the pulse phase, reduced on the host, and the strength, the peak opacity multiplier: WATER_LOOK2.foamStrength). */
export const GLSL_WA_FOAM_WEIGHT = `float dwWaFoamWeight( float w, vec2 np, float dist ) {
  float band = dwWaFoamBand( w );
  vec3 fn = dwWaNoised( np * ${f(WATER_LOOK2.foamLattice)} + vec2( u_waFoam.x, 0.0 ), ${f(WATER_LOOK2.foamLattice)} );
  float pulse = 0.5 + 0.5 * sin( u_waFoam.y + fn.x * 6.2832 );
  float breakup = smoothstep( 0.35, 0.75, fn.x * 0.7 + pulse * 0.3 + 0.1 );
  return band * breakup * ( 1.0 - smoothstep( ${f(WATER_LOOK2.foamFade[0])}, ${f(WATER_LOOK2.foamFade[1])}, dist ) ) * u_waFoam.z;
}`;

/**
 * The reflected sky: the gradient, or the probe's cube along the world reflect vector blended in by `skyOn` (0 = the gradient, the cube is not even sampled). The ray is lifted to the horizon first so a
 * ripple-tilted ray never reads below it. The cube is sampled by the raw world direction, no flip (sky/SkyProbe.ts "The convention a consumer samples with"), at a fixed level (WATER_SKY_LOD).
 * patch.ts:162 (`dwWaSkyAt`).
 */
export const GLSL_WA_SKY_AT = `vec3 dwWaSkyAt( vec3 r, vec3 h, vec3 z, float skyOn ) {
  vec3 g = dwWaSkyMix( h, z, r.y );
  if ( skyOn <= 0.0 ) return g;
  vec3 c = textureLod( u_waSkyCube, vec3( r.x, max( r.y, 0.0001 ), r.z ), ${f(WATER_SKY_LOD)} ).rgb;
  return mix( g, c, skyOn );
}`;

/** The Fresnel mix of the body `d` and the reflection `refl` at weight `fr`, with the night look: the body darkens by 1 - (1 - body) * night. patch.ts:171 (`dwWaFresnelMix`; the cap is applied by the caller). */
export const GLSL_WA_FRESNEL_MIX = `vec3 dwWaFresnelMix( vec3 d, vec3 refl, float fr, float night ) {
  return mix( d * ( 1.0 - ( 1.0 - ${f(WATER_NIGHT_BODY)} ) * night ), refl, fr );
}`;

/** The Fresnel weight's cap, raised at night. patch.ts:171 (`min( s, dwWaReflCap + dwWaNightReflBoost * dwWaNight )`). */
export const GLSL_WA_REFL_CAP = `float dwWaReflCap( float s, float night ) {
  return min( s, ${f(WATER_FRESNEL_MAX)} + ${f(WATER_NIGHT_REFL_BOOST)} * night );
}`;

/**
 * The sun and moon glints: one specular lobe each along the reflect vector `r`. `m0` / `m1` carry the moon's direction in xyz and its strength in w (0 while hidden). patch.ts:331-333. `v` is the spread of the reflected ray
 * over the slopes the pixel cannot show (4 times their variance): each lobe is then as wide as itself and the spread together, at the same energy. v = 0 is the old lobe.
 */
export const GLSL_WA_GLINTS = `vec3 dwWaGlints( vec3 r, vec3 sunDir, vec3 sunCol, vec4 m0, vec4 m1, float v ) {
  float ws = 1.0 + ${f(WATER_GLINT_POWER)} * v;
  float wm = 1.0 + ${f(WATER_MOON_GLINT_POWER)} * v;
  return pow( max( dot( r, sunDir ), 0.0 ), ${f(WATER_GLINT_POWER)} / ws ) * sunCol / ws
    + ( pow( max( dot( r, m0.xyz ), 0.0 ), ${f(WATER_MOON_GLINT_POWER)} / wm ) * m0.w + pow( max( dot( r, m1.xyz ), 0.0 ), ${f(WATER_MOON_GLINT_POWER)} / wm ) * m1.w ) / wm;
}`;

/** One facet's reflection: the sky along its reflect vector times its Fresnel weight, and the weight (rgb premultiplied, so facets average by adding). The same terms `retailColorWater2` takes for the pixel's own normal. */
export const GLSL_WA_FACET = `vec4 dwWaFacet( vec3 n, vec3 V, float night, float skyOn ) {
  float fr = dwWaReflCap( dwWaSchlick( dot( n, V ) ), night ) * max( u_waSkyH.w, skyOn );
  return vec4( dwWaSkyAt( reflect( - V, n ), u_waSkyH.rgb, u_waSkyZ.rgb, skyOn ) * fr, fr );
}`;

/**
 * The reflection (premultiplied, weight in a) averaged over the slopes a pixel cannot show, instead of the one slope it happened to land on: the pixel's own facet `own` (weight 2/3) and two facets tilted toward and away from
 * the eye by sqrt(3) standard deviations (1/6 each), the 3-point Gauss-Hermite rule. Only the tilt along the view changes the reflection much at the low angles where this matters. `lost` is the variance per axis.
 */
export const GLSL_WA_FACET_MEAN = `vec4 dwWaFacetMean( vec4 own, vec3 N, vec3 V, float lost, float night, float skyOn ) {
  vec2 d = V.xz / max( length( V.xz ), 0.0001 ) * sqrt( 3.0 * lost );
  vec2 s = N.xz / N.y;
  vec4 a = dwWaFacet( normalize( vec3( s.x + d.x, 1.0, s.y + d.y ) ), V, night, skyOn );
  vec4 b = dwWaFacet( normalize( vec3( s.x - d.x, 1.0, s.y - d.y ) ), V, night, skyOn );
  return ( own * 4.0 + a + b ) / 6.0;
}`;

/** The depth tint of a water type's preset, display-encoded (water/contract.ts WATER_TINTS_DISPLAY). uniforms.ts:132-140. */
const v3 = (a: ArrayLike<number>): string => `vec3( ${f(a[0])}, ${f(a[1])}, ${f(a[2])} )`;
export const GLSL_WA_DEPTH_TINT = `vec3 dwWaDepthTint( uint t ) {
  if ( t == ${RUNNING_WATER_TYPE}u ) return ${v3(WATER_TINTS_DISPLAY.running)};
  if ( t == 17u ) return ${v3(WATER_TINTS_DISPLAY.fresh)};
  return ${v3(WATER_TINTS_DISPLAY.sea)};
}`;

/** The hue tint's weight on the reflected sky: WATER_REFL_TINT on the gradient, WATER_REFL_TINT_SKY on the real sky, by `skyOn`. patch.ts:172. */
export const GLSL_WA_REFL_TINT_WEIGHT = `float dwWaReflTintWeight( float skyOn ) {
  return mix( ${f(WATER_REFL_TINT)}, ${f(WATER_REFL_TINT_SKY)}, skyOn );
}`;

/**
 * The water's colour at a fragment of water share `weight`: the lit colour `lit` against the Fresnel mix of itself and the reflected sky `refl` (hue-tinted by the lit colour, so a dark sea does not wash to the sky's grey),
 * plus the glints, clamped at `ceil` (the frame's HDR light ceiling, Frame.look.y: 1.0 unless the E5 effect is on, so the lit and glinting water follow the same ceiling as every other lit path), mixed in by the share. Pure (float and vec3 only) so a test can evaluate the shipped text. patch.ts:325-334.
 */
export const GLSL_WA_SHADE_COMPOSITE = `vec3 dwWaShadeComposite( vec3 lit, float weight, vec3 refl, vec3 glint, float fr, float night, float skyOn, float ceil ) {
  vec3 tinted = refl * mix( vec3( 1.0 ), lit / max( max( lit.r, max( lit.g, lit.b ) ), 0.05 ), dwWaReflTintWeight( skyOn ) );
  vec3 w2 = min( dwWaFresnelMix( lit, tinted, fr, night ) + glint, vec3( ceil ) );
  return mix( lit, w2, weight );
}`;

/**
 * The level 2 pieces appended to the level 1 text. Each water layer's colour is depth-tinted where it is sampled (`waLayer` over `waLayerRaw`: darker toward open water by the shore distance, per the
 * layer's own type, exactly the old per-material tint); the composite is shaded once (`retailColorWater2`): the Fresnel mix of the lit colour and the reflected sky seen through the ripples,
 * plus the sun and moon glints, mixed in by the water share of the fragment (the old build shaded each layer on its own; the share is the same weight, the hue tint of the reflection reads the
 * composite), then the foam where the share is between the band's edges (the old foam read each overlay's own alpha and the cell grid: the share is that same alpha, and a fully water or fully land
 * cell has no share in the band, so the cell grid is not needed), then the fog as level 1 does. The foam is fine blocks only (`fine`): the old build drew none on the coarse materials.
 */
export const GLSL_WATER_LEVEL2 = `
${GLSL_WA_DEPTH_TINT}
vec3 waLayer( uint layerPlus1, uint type, vec2 ab, vec2 gx, vec2 gy, float crop ) {
  vec3 col = waLayerRaw( layerPlus1, type, ab, gx, gy, crop );
  if ( !dwWaIsWater( type ) || u_waMisc.y < ${f(WATER_LEVEL2 - 0.5)} ) return col;
  return col * mix( vec3( 1.0 ), dwWaDepthTint( type ), smoothstep( 0.0, 1.0, g_waShore ) );
}
${GLSL_WA_RIPPLE_KEEP}
${GLSL_WA_RIPPLE_FAR}
${GLSL_WA_RIPPLE}
${GLSL_WA_FOAM_BAND}
${GLSL_WA_FOAM_WEIGHT}
${GLSL_WA_SKY_AT}
${GLSL_WA_FRESNEL_MIX}
${GLSL_WA_REFL_CAP}
${GLSL_WA_GLINTS}
${GLSL_WA_FACET}
${GLSL_WA_FACET_MEAN}
${GLSL_WA_REFL_TINT_WEIGHT}
${GLSL_WA_SHADE_COMPOSITE}
// The level 2 colour of a fragment: the water's shading, the foam, then the fog. weight = the share of the fragment that is water; fine = a full-resolution block (foam). fp = metres of water the pixel covers along its long axis. Below level 2 it is level 1's colour.
vec3 retailColorWater2( vec3 texel, vec3 light, vec2 vfog, vec3 rel, float weight, bool fine, float fp ) {
  if ( weight <= 0.0 || u_waMisc.y < ${f(WATER_LEVEL2 - 0.5)} ) return retailColorWater( texel, light, vfog, rel, weight );
  vec3 lit = texel * clamp( light, 0.0, u_look.y ); // the HDR light ceiling (E5), as the plain land path
  float dist = length( rel );
  float distC = length( rel - u_waAnchor.xyz ); // the distance from the CHARACTER (the camera with no anchor): the ripple and foam fades use it, so turning the camera on its boom changes neither
  vec3 V = - rel / max( dist, 0.0001 );
  vec2 np = ( rel.xz + u_waMisc.zw ) / DW_WA_PERIOD;
  float skyOn = u_waSunCol.w;
  float night = u_waSun.w;
  vec4 rp = dwWaRipple( np, distC, fp );
  vec3 N = rp.xyz;
  vec3 r = reflect( - V, N );
  vec3 refl = dwWaSkyAt( r, u_waSkyH.rgb, u_waSkyZ.rgb, skyOn );
  float fr = dwWaReflCap( dwWaSchlick( dot( N, V ) ), night ) * max( u_waSkyH.w, skyOn ); // no real sky colours yet (no tint, no cube): no reflection
  if ( rp.w > 0.0 ) { // slopes the pixel cannot show: average the reflection over them
    vec4 m = dwWaFacetMean( vec4( refl * fr, fr ), N, V, rp.w, night, skyOn );
    fr = m.a;
    refl = m.rgb / max( fr, 0.0001 );
  }
  vec3 glint = dwWaGlints( r, u_waSun.xyz, u_waSunCol.rgb, u_waMoon0, u_waMoon1, 4.0 * rp.w );
  vec3 c = dwWaShadeComposite( lit, weight, refl, glint, fr, night, skyOn, u_look.y );
  if ( fine && weight > ${f(WATER_FOAM_BAND[0])} && weight < ${f(WATER_FOAM_BAND[1])} ) c = mix( c, clamp( ${v3(WATER_LOOK2.foamColor)} * light, 0.0, u_look.y ), dwWaFoamWeight( weight, np, distC ) );
  float fgf = vfog.x / vfog.y;
  vec3 fogged = fgf > 0.0 ? mix( c, acFogColor(), fgf ) : c; // E14: the haze-tinted fog colour (the plain fog colour with the tint off)
  return u_fogParams.z > 0.5 ? fogged : acSRGBToLinear( fogged );
}
`;

/** The level 2 water fragment text: level 1 plus the E12 pieces (the Water block grows, the layer sampler depth-tints, the final colour is `retailColorWater2`). */
export const GLSL_WATER_FRAGMENT_L2 = waterFragment(true);
