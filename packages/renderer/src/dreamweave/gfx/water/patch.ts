/**
 * Enhanced water: the GLSL the patch splices into a retail-lit landscape fragment shader (plan 3.3, "Anchors" and
 * "Shading per level"). Pure string builders, no module state: materials.ts runs them inside each patched material's
 * chained onBeforeCompile, after RetailLighting (and the landscape detail pass and the Enhanced scaffold, when present)
 * has rewritten the shader.
 *
 * Splices, each at an anchor that must occur EXACTLY once (else WaterAnchorError, and the material stays retail):
 * - the defines (DW_WA_ROLE, DW_WA_TIER, optionally DW_WA_RUNNING) at the very top;
 * - the uniform declarations and helper functions before `void main() {`;
 * - roles 1-2 only: the map sample `texture2D( map, vMapUv, acMipBias )` (TextureSamplerPrefs.patchSamplerBias's form)
 *   becomes `dwWaMap( vMapUv )`: drift plus a noise warp, and on running water a two-phase flow map along the field's
 *   flow axis;
 * - the shading call before `#include <opaque_fragment>` (after outgoingLight, before fog). The landscape detail pass
 *   REPLACES retail's outgoing line, so the patch never anchors on that line.
 *
 * Shading works in display space (the retail multiply's space): outgoingLight -> sRGBTransferOETF -> shading -> clamp
 * to dwWaCeil -> acSRGBToLinear. Camera-relative world offset `rel = transpose( mat3( viewMatrix ) ) * -vViewPosition`;
 * noise is sampled at `rel.xz + dwWaNoiseOff` on lattices that wrap every WATER_NOISE_PERIOD_M, so it never loses
 * float precision far from the origin.
 *
 * Runtime state is uniforms only: `dwWaLevel` (the ACTIVE level) gates each tier's terms, so a shed changes no program.
 * Level 0 returns the retail sample and the retail colour unchanged.
 */
import {
  FIELD_SPACING_M, WATER_DEFINES, WATER_NOISE_PERIOD_M, WATER_ROLE, WATER_UNIFORMS, waterMoonUniformDecls, waterNightUniformDecls, waterSkyUniformDecls,
  waterUniformDecl,
  type WaterLevel, type WaterRole, type WaterUniformName,
} from './contract.js';
import {
  WATER_FOAM_BAND, WATER_FRESNEL_MAX, WATER_GLINT_POWER, WATER_L1_SKY_MIX, WATER_MOON_GLINT_POWER, WATER_REFL_TINT, WATER_REFL_TINT_SKY,
} from './constants.js';

// ------------------------------------------------------------------------------------------------ anchors

/** The map sample of a retail-lit material after patchSamplerBias (roles 1-2 replace it). */
export const WATER_MAP_ANCHOR = 'texture2D( map, vMapUv, acMipBias )';
/** What the map sample becomes. */
export const WATER_MAP_CALL = 'dwWaMap( vMapUv )';
/** The shading call goes just before this include (after outgoingLight, before fog). */
export const WATER_SHADE_ANCHOR = '#include <opaque_fragment>';
/** The uniform declarations and helper functions go just before this line (file scope, after every include's declarations). */
export const WATER_PARS_ANCHOR = 'void main() {';

export type WaterPatchRole = Exclude<WaterRole, 0>;
export type WaterPatchTier = Exclude<WaterLevel, 0>;

export interface WaterPatchOptions {
  readonly role: WaterPatchRole;
  /** The COMPILED level (waterLevel of the chosen effects). */
  readonly tier: WaterPatchTier;
  /** Running water (type 0x10): DW_WA_RUNNING is defined. */
  readonly running: boolean;
}

/** The anchors a role needs, in splice order. */
export function waterAnchorsFor(role: WaterPatchRole): readonly string[] {
  return role === WATER_ROLE.landOverlay
    ? [WATER_PARS_ANCHOR, WATER_SHADE_ANCHOR]
    : [WATER_PARS_ANCHOR, WATER_MAP_ANCHOR, WATER_SHADE_ANCHOR];
}

/** An anchor was absent or repeated: the material must stay retail. */
export class WaterAnchorError extends Error {
  constructor(readonly anchor: string, readonly count: number) {
    super(`water patch: anchor ${JSON.stringify(anchor)} found ${count} times (want exactly 1)`);
    this.name = 'WaterAnchorError';
  }
}

/** How many times `anchor` occurs in `s` (non-overlapping). */
export function countAnchor(s: string, anchor: string): number {
  let n = 0;
  for (let i = s.indexOf(anchor); i >= 0; i = s.indexOf(anchor, i + anchor.length)) n++;
  return n;
}

// ------------------------------------------------------------------------------------------------ look values

/**
 * Starting look values (tuned with the owner after integration, plan section 5). Units: `tiles` are vMapUv units (one
 * terrain texture repeat); `lattice` values are noise cells per WATER_NOISE_PERIOD_M.
 */
export const WATER_LOOK = Object.freeze({
  /** Still-water drift, tiles per second (x, y). */
  drift: Object.freeze([0.006, 0.004] as const),
  /** Noise warp of the map sample, tiles at full noise. */
  warp: 0.03,
  /** Warp noise lattice (cells per period: 16 m cells). */
  warpLattice: 24,
  /** Running water: flow speed at full axis magnitude, tiles per second. */
  flowTiles: 0.12,
  /** Running water: flow-map cycles per second (each phase shows one cycle). */
  flowRate: 0.35,
  /** Ripple octaves: lattice (cells per period) and scroll (lattice cells per second, x and z). */
  rippleLattice: Object.freeze([384, 768] as const),
  rippleScroll: Object.freeze([[0.9, 0.55], [-0.7, 1.1]] as const),
  /** Ripple slope scale, and the distance (m) over which ripples fade to flat (no shimmer far off). */
  rippleAmp: 0.15,
  rippleFade: Object.freeze([80, 500] as const),
  /** Schlick F0 of water. */
  fresnelF0: 0.02,
  /** Mirror lookup offset by the ripple normal, view-space metres per unit slope. */
  mirrorWobble: 0.6,
  /** Mirror height match: full within the first value of dwWaMirrorH, none beyond the second (m). */
  mirrorHeightMatch: Object.freeze([0.1, 0.6] as const),
  /** Foam: colour (display, before acLight), noise lattice, scroll (cells per second) and pulse rate (rad per second). */
  foamColor: Object.freeze([0.92, 0.95, 0.96] as const),
  foamLattice: 192,
  foamScroll: 0.35,
  foamPulse: 0.9,
  /** Foam fades out between these distances (m); coarse materials draw none at all (`dwWaFoam` 0). */
  foamFade: Object.freeze([300, 450] as const),
});

// ------------------------------------------------------------------------------------------------ GLSL

const f = (v: number): string => {
  const s = String(v);
  return /[.e]/.test(s) ? s : `${s}.0`;
};
const v2 = (a: readonly number[]): string => `vec2( ${f(a[0])}, ${f(a[1])} )`;
const v3 = (a: readonly number[]): string => `vec3( ${f(a[0])}, ${f(a[1])}, ${f(a[2])} )`;

/**
 * Role 3 compositing, as GLSL (pinned against landFoamComposite by the tests): foam weight f fills the overlay's
 * transparent part, f' = f * (1 - a); rgb = (land * a + foam * f') / (a + f'); alpha = min(1, a + f').
 */
export const GLSL_WA_FOAM_RGB = `vec3 dwWaFoamRgb( vec3 land, float a, vec3 foam, float f ) {
	float fp = f * ( 1.0 - a );
	return ( land * a + foam * fp ) / max( a + fp, 0.00001 );
}`;
export const GLSL_WA_FOAM_ALPHA = `float dwWaFoamAlpha( float a, float f ) {
	return min( 1.0, a + f * ( 1.0 - a ) );
}`;
/** The final clamp, display space (pinned against waterClampOut). */
export const GLSL_WA_CLAMP_OUT = `vec3 dwWaClampOut( vec3 c, float hi ) {
	return min( c, vec3( hi ) );
}`;
/** Schlick Fresnel of water at cos(theta) = c. */
export const GLSL_WA_SCHLICK = `float dwWaSchlick( float c ) {
	return ${f(WATER_LOOK.fresnelF0)} + ${f(1 - WATER_LOOK.fresnelF0)} * pow( 1.0 - clamp( c, 0.0, 1.0 ), 5.0 );
}`;

/** The defines a program compiles with (prepended to the fragment shader). */
export function waterDefinesHeader(o: WaterPatchOptions): string {
  return `#define ${WATER_DEFINES.role} ${o.role}\n#define ${WATER_DEFINES.tier} ${o.tier}\n`
    + (o.running ? `#define ${WATER_DEFINES.running}\n` : '');
}

/** Every contract uniform's declaration, in contract order. */
export function waterUniformDecls(): string {
  return (Object.keys(WATER_UNIFORMS) as WaterUniformName[]).map(waterUniformDecl).join('\n');
}

const L = WATER_LOOK;
const [FOAM_LO, FOAM_HI] = WATER_FOAM_BAND;
const FOAM_MID = (FOAM_LO + FOAM_HI) / 2;

/**
 * The moon glint (tiers 2 and 3 only, beside the sun glint and like it hidden by the mirror's coverage): one specular
 * lobe per moon, WATER_MOON_GLINT_POWER wide, times the moon's glint colour (moonGlint.ts writes 0 for a hidden moon).
 */
export const GLSL_WA_MOON_GLINT = `\tdl2 += ( pow( max( dot( r, dwWaMoonDir0 ), 0.0 ), ${f(WATER_MOON_GLINT_POWER)} ) * dwWaMoon0 + pow( max( dot( r, dwWaMoonDir1 ), 0.0 ), ${f(WATER_MOON_GLINT_POWER)} ) * dwWaMoon1 ) * ( 1.0 - mw );\n`;

/**
 * The real sky reflection (tiers 2 and 3 only): the gradient, or the sky capture's cube along the world reflect vector
 * blended in by dwWaSkyOn (water/skyCapture.ts). The ray is lifted to the horizon first, so a ripple-tilted ray never
 * reads the cube below it (the y floor is just above 0: a straight-down ray would be the zero vector, an undefined
 * lookup). A cube render target is sampled by the raw direction: no flip. dwWaSkyOn 0 returns the gradient untouched and
 * never samples the cube.
 */
export const GLSL_WA_SKY_AT = `vec3 dwWaSkyAt( vec3 r ) {
	vec3 g = dwWaSky( r.y );
	if ( dwWaSkyOn <= 0.0 ) return g;
	vec3 c = textureCube( dwWaSkyCube, vec3( r.x, max( r.y, 0.0001 ), r.z ) ).rgb;
	return mix( g, c, dwWaSkyOn );
}
`;

/**
 * The night signal from the retail sun's elevation (dwWaSunDir.y = sin(pitch); SkyboxRenderer sunDirectionFromHeadingPitch):
 * 1 at or below WATER_NIGHT_SUN_Y[0] (sin 1 deg: the DAT night sun sits at pitch 0.9 deg), 0 at or above
 * WATER_NIGHT_SUN_Y[1] (sin 10 deg: the first dawn and last dusk key of the day groups dumped), smooth between. Always
 * Daylight reads the noon sun: 0.
 */
export const WATER_NIGHT_SUN_Y = Object.freeze([0.017452, 0.173648] as const);
export const GLSL_WA_NIGHTNESS = `float dwWaNightness( float sunY ) {
	return 1.0 - smoothstep( ${f(WATER_NIGHT_SUN_Y[0])}, ${f(WATER_NIGHT_SUN_Y[1])}, sunY );
}
`;
/** The body's colour factor at night n: 1 - (1 - dwWaNightBody) n (exactly 1 at dwWaNightBody 1, whatever n). */
export const GLSL_WA_BODY_SCALE = `float dwWaBodyScale( float n ) {
	return 1.0 - ( 1.0 - dwWaNightBody ) * n;
}
`;
/** The Fresnel cap at night n: dwWaReflCap + dwWaNightReflBoost n (exactly dwWaReflCap at a boost of 0). */
export const GLSL_WA_REFL_CAP = `float dwWaReflCapAt( float n ) {
	return dwWaReflCap + dwWaNightReflBoost * n;
}
`;
/**
 * Tiers 2 and 3: the Fresnel mix with the night tunables. At the shipped values (body 1, cap WATER_FRESNEL_MAX, boost 0)
 * it is the tier 1 expression exactly: the body times 1.0 and the cap the same float.
 */
export const GLSL_WA_NIGHT_MIX = `	float dwWaN = dwWaNightness( dwWaSunDir.y );
	float fr = min( dwWaSchlick( dot( N, V ) ), dwWaReflCapAt( dwWaN ) );
	vec3 dl2 = mix( d * dwWaBodyScale( dwWaN ), refl, fr ) +`;

/** The hue tint's weight at tiers 2 and 3: WATER_REFL_TINT on the gradient, WATER_REFL_TINT_SKY on the real sky. */
export const GLSL_WA_TINT_WEIGHT = `mix( ${f(WATER_REFL_TINT)}, ${f(WATER_REFL_TINT_SKY)}, dwWaSkyOn )`;

/**
 * The file-scope GLSL (uniforms and functions). One text per tier group: the preprocessor picks the parts by
 * DW_WA_ROLE, DW_WA_TIER and DW_WA_RUNNING, and tiers 2 and 3 alone also carry the moon glint's and the real sky
 * reflection's uniform declarations and their terms, so the tier 1 (Low) text is exactly the text it had before either. Reads three's `viewMatrix`
 * and `vViewPosition`, the map uniforms (`map`, `acMipBias`), and the retail helpers `sRGBTransferOETF` /
 * `acSRGBToLinear`. `tier` defaults to 3 (the full text).
 */
export function waterFragmentPars(tier: WaterPatchTier = 3): string {
  const moon = tier >= 2;
  return `${waterUniformDecls()}${moon ? `\n${waterMoonUniformDecls()}\n${waterSkyUniformDecls()}\n${waterNightUniformDecls()}` : ''}
#define DW_WA_PERIOD ${f(WATER_NOISE_PERIOD_M)}
#define DW_WA_SPACING ${f(FIELD_SPACING_M)}
vec3 dwWaRel() {
	return transpose( mat3( viewMatrix ) ) * ( - vViewPosition );
}
float dwWaHash( vec2 i ) {
	return fract( sin( dot( i, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
}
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
vec4 dwWaFieldAt( vec3 rel ) {
	return texture2D( dwWaField, ( dwWaFieldXf.xy + rel.xz / DW_WA_SPACING + dwWaFieldXf.w ) * dwWaFieldXf.z );
}
// The cell map bilinearly filtered between cell centres (four taps: the texture itself stays nearest; JS mirror:
// contract.ts cellSmooth). Foam gated on the
// raw cell value stops dead at a cell edge, a hard straight seam through the shore blend; this weight is 0.5 on the edge
// from both sides, so the land overlay's foam and the water overlay's foam meet without a step.
float dwWaCellSmooth( vec3 rel ) {
	vec2 p = dwWaFieldXf.xy + rel.xz / DW_WA_SPACING - 0.5;
	vec2 i = floor( p );
	vec2 t = p - i;
	float z = dwWaFieldXf.z;
	float a = texture2D( dwWaCells, ( i + vec2( 0.5, 0.5 ) ) * z ).r;
	float b = texture2D( dwWaCells, ( i + vec2( 1.5, 0.5 ) ) * z ).r;
	float c = texture2D( dwWaCells, ( i + vec2( 0.5, 1.5 ) ) * z ).r;
	float d = texture2D( dwWaCells, ( i + vec2( 1.5, 1.5 ) ) * z ).r;
	return mix( mix( a, b, t.x ), mix( c, d, t.x ), t.y );
}
${GLSL_WA_FOAM_RGB}
${GLSL_WA_FOAM_ALPHA}
${GLSL_WA_CLAMP_OUT}
${GLSL_WA_SCHLICK}
vec3 dwWaSky( float y ) {
	return mix( dwWaSkyH, dwWaSkyZ, smoothstep( 0.0, 0.6, y ) );
}
${moon ? GLSL_WA_SKY_AT + GLSL_WA_NIGHTNESS + GLSL_WA_BODY_SCALE + GLSL_WA_REFL_CAP : ''}#if ${WATER_DEFINES.role} != 3 && defined( USE_MAP )
vec4 dwWaMap( vec2 uv ) {
	if ( dwWaLevel < 0.5 ) return texture2D( map, uv, acMipBias );
	vec3 rel = dwWaRel();
	vec2 np = ( rel.xz + dwWaNoiseOff ) / DW_WA_PERIOD;
	vec3 wn = dwWaNoised( np * ${f(L.warpLattice)} + mod( vec2( dwWaTime * 0.15, dwWaTime * 0.11 ), ${f(L.warpLattice)} ), ${f(L.warpLattice)} );
	vec2 base = uv + fract( dwWaTime * ${v2(L.drift)} ) + ( wn.x - 0.5 ) * ${f(L.warp)};
	#ifdef ${WATER_DEFINES.running}
	vec2 axis = ( dwWaFieldAt( rel ).ba - 0.5 ) * 2.0;
	vec2 dir = vec2( axis.x, - axis.y ) * ${f(L.flowTiles / L.flowRate)};
	float ph0 = fract( dwWaTime * ${f(L.flowRate)} + wn.x * 0.5 );
	float ph1 = fract( ph0 + 0.5 );
	vec4 s0 = texture2D( map, base - dir * ph0, acMipBias );
	vec4 s1 = texture2D( map, base - dir * ph1, acMipBias );
	return mix( s0, s1, abs( 1.0 - 2.0 * ph0 ) );
	#else
	return texture2D( map, base, acMipBias );
	#endif
}
#endif
#if ${WATER_DEFINES.tier} >= 2
vec3 dwWaRipple( vec2 np, float dist ) {
	vec3 a = dwWaNoised( np * ${f(L.rippleLattice[0])} + mod( dwWaTime * ${v2(L.rippleScroll[0])}, ${f(L.rippleLattice[0])} ), ${f(L.rippleLattice[0])} );
	vec3 b = dwWaNoised( np * ${f(L.rippleLattice[1])} + mod( dwWaTime * ${v2(L.rippleScroll[1])}, ${f(L.rippleLattice[1])} ), ${f(L.rippleLattice[1])} );
	vec2 g = a.yz * ( ${f(L.rippleLattice[0])} / DW_WA_PERIOD ) + b.yz * ( ${f(L.rippleLattice[1] * 0.5)} / DW_WA_PERIOD );
	float amp = ${f(L.rippleAmp)} * ( 1.0 - smoothstep( ${f(L.rippleFade[0])}, ${f(L.rippleFade[1])}, dist ) );
	return normalize( vec3( - g.x * amp, 1.0, - g.y * amp ) );
}
float dwWaFoamWeight( float w, vec2 np, float dist ) {
	float band = smoothstep( ${f(FOAM_LO)}, ${f(FOAM_MID)}, w ) * ( 1.0 - smoothstep( ${f(FOAM_MID)}, ${f(FOAM_HI)}, w ) );
	vec3 fn = dwWaNoised( np * ${f(L.foamLattice)} + vec2( mod( dwWaTime * ${f(L.foamScroll)}, ${f(L.foamLattice)} ), 0.0 ), ${f(L.foamLattice)} );
	float pulse = 0.5 + 0.5 * sin( dwWaTime * ${f(L.foamPulse)} + fn.x * 6.2832 );
	float breakup = smoothstep( 0.35, 0.75, fn.x * 0.7 + pulse * 0.3 + 0.1 );
	return band * breakup * ( 1.0 - smoothstep( ${f(L.foamFade[0])}, ${f(L.foamFade[1])}, dist ) );
}
#endif
void dwWaShade( inout vec3 outgoing, inout float alpha, vec3 light ) {
	if ( dwWaLevel < 0.5 ) return;
	#if ${WATER_DEFINES.role} == 3
	#if ${WATER_DEFINES.tier} >= 2
	if ( dwWaLevel < 1.5 || dwWaFoam < 0.5 ) return;
	vec3 rel = dwWaRel();
	float cw = dwWaCellSmooth( rel );
	if ( cw > 0.0 ) {
		vec2 np = ( rel.xz + dwWaNoiseOff ) / DW_WA_PERIOD;
		float fw = dwWaFoamWeight( 1.0 - alpha, np, length( rel ) ) * cw * dwWaFoam;
		vec3 d = dwWaFoamRgb( sRGBTransferOETF( vec4( outgoing, 1.0 ) ).rgb, alpha, clamp( ${v3(L.foamColor)} * light, 0.0, 1.0 ), fw );
		alpha = dwWaFoamAlpha( alpha, fw );
		outgoing = acSRGBToLinear( dwWaClampOut( d, dwWaCeil ) );
	}
	#endif
	#else
	vec3 rel = dwWaRel();
	float dist = length( rel );
	vec3 V = - rel / max( dist, 0.0001 );
	vec2 np = ( rel.xz + dwWaNoiseOff ) / DW_WA_PERIOD;
	float l2 = step( 1.5, dwWaLevel );
	#if ${WATER_DEFINES.tier} >= 2
	vec4 field = dwWaFieldAt( rel );
	outgoing *= mix( vec3( 1.0 ), dwWaTint, smoothstep( 0.0, 1.0, field.g ) * l2 );
	#endif
	vec3 d = sRGBTransferOETF( vec4( outgoing, 1.0 ) ).rgb;
	vec3 dl1 = mix( d, dwWaSky( reflect( - V, vec3( 0.0, 1.0, 0.0 ) ).y ), ${f(WATER_L1_SKY_MIX)} * dwWaSchlick( V.y ) );
	#if ${WATER_DEFINES.tier} >= 2
	vec3 N = dwWaRipple( np, dist );
	vec3 r = reflect( - V, N );
	vec3 refl = ${moon ? 'dwWaSkyAt( r )' : 'dwWaSky( r.y )'};
	float mw = 0.0;
	#if ${WATER_DEFINES.tier} >= 3
	if ( dwWaMirrorOn > 0.5 ) {
		vec3 vp = - vViewPosition + mat3( viewMatrix ) * vec3( N.x, 0.0, N.z ) * ${f(L.mirrorWobble)};
		vec4 mc = dwWaMirrorMat * vec4( vp, 1.0 );
		if ( mc.w > 0.00001 ) {
			vec4 m = texture2D( dwWaMirror, mc.xy / mc.w );
			float hm = 1.0 - smoothstep( ${f(L.mirrorHeightMatch[0])}, ${f(L.mirrorHeightMatch[1])}, abs( dwWaCamY + rel.y - dwWaMirrorH ) );
			mw = m.a * hm * dwWaMirrorOn;
			// The image is cleared to (0, 0, 0, 0) and linearly filtered, so a silhouette texel is colour * coverage:
			// un-premultiply, or every reflected edge gets a dark halo.
			refl = mix( refl, m.rgb / max( m.a, 0.001 ), mw );
		}
	}
	#endif
	// Tint the reflected sky by the water's own hue: the sky inputs are fog-derived greys, and untinted they wash a dark sea to pale grey.
	refl *= mix( vec3( 1.0 ), d / max( max( d.r, max( d.g, d.b ) ), 0.05 ), ${moon ? GLSL_WA_TINT_WEIGHT : `${f(WATER_REFL_TINT)}`} * ( 1.0 - mw ) );
${moon ? GLSL_WA_NIGHT_MIX : `	float fr = min( dwWaSchlick( dot( N, V ) ), ${f(WATER_FRESNEL_MAX)} );
	vec3 dl2 = mix( d, refl, fr ) +`} pow( max( dot( r, dwWaSunDir ), 0.0 ), ${f(WATER_GLINT_POWER)} ) * dwWaSun * ( 1.0 - mw );
${moon ? GLSL_WA_MOON_GLINT : ''}	#if ${WATER_DEFINES.role} == 2
	float fw = dwWaFoamWeight( alpha, np, dist ) * ( 1.0 - dwWaCellSmooth( rel ) ) * dwWaFoam;
	dl2 = mix( dl2, clamp( ${v3(L.foamColor)} * light, 0.0, 1.0 ), fw );
	#endif
	d = mix( dl1, dl2, l2 );
	#else
	d = dl1;
	#endif
	if ( dwWaProbe > 0.5 ) d = vec3( 1.0, 0.0, 1.0 );
	outgoing = acSRGBToLinear( dwWaClampOut( d, dwWaCeil ) );
	#endif
}
`;
}

/** The statement spliced before WATER_SHADE_ANCHOR. */
export const WATER_SHADE_CALL = '\t{ float dwWaA = diffuseColor.a; dwWaShade( outgoingLight, dwWaA, acLight ); diffuseColor.a = dwWaA; }\n';

/**
 * Patch a retail-lit landscape fragment shader for one role and compiled tier. Throws WaterAnchorError (before
 * changing anything) when any anchor the role needs is not present exactly once.
 */
export function patchWaterFragment(fragmentShader: string, o: WaterPatchOptions): string {
  for (const a of waterAnchorsFor(o.role)) {
    const n = countAnchor(fragmentShader, a);
    if (n !== 1) throw new WaterAnchorError(a, n);
  }
  let out = fragmentShader
    .replace(WATER_PARS_ANCHOR, () => `${waterFragmentPars(o.tier)}${WATER_PARS_ANCHOR}`)
    .replace(WATER_SHADE_ANCHOR, () => `${WATER_SHADE_CALL}${WATER_SHADE_ANCHOR}`);
  if (o.role !== WATER_ROLE.landOverlay) out = out.replace(WATER_MAP_ANCHOR, () => WATER_MAP_CALL);
  return waterDefinesHeader(o) + out;
}

// ------------------------------------------------------------------------------------------------ JS mirrors

export type Rgb = readonly [number, number, number];

/** JS mirror of GLSL_WA_FOAM_RGB / GLSL_WA_FOAM_ALPHA (role 3 compositing). */
export function landFoamComposite(land: Rgb, a: number, foam: Rgb, fw: number): { rgb: [number, number, number]; alpha: number } {
  const fp = fw * (1 - a);
  const den = Math.max(a + fp, 0.00001);
  return {
    rgb: [0, 1, 2].map((i) => (land[i] * a + foam[i] * fp) / den) as [number, number, number],
    alpha: Math.min(1, a + fw * (1 - a)),
  };
}

/** JS mirror of GLSL_WA_CLAMP_OUT. */
export function waterClampOut(c: Rgb, hi: number): [number, number, number] {
  return [Math.min(c[0], hi), Math.min(c[1], hi), Math.min(c[2], hi)];
}
