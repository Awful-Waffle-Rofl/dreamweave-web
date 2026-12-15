/**
 * The bloom shaders (E1): a post stage after the HDR ceiling and before the grade. A port of the pre-acgl2 build's bloom (`gfx/post/bloom.ts` at 95ea11c5) on the pass it ran,
 * three's UnrealBloomPass (three 0.186.1, `examples/jsm/postprocessing/UnrealBloomPass.js` and `LuminosityHighPassShader.js`), written out as plain GLSL:
 *
 *   1. high pass at HALF resolution: the 2x2 average of the input (what three's bilinear read gave at a half-resolution pixel centre), the sky mask, the luminance cap, then
 *      three's `mix( 0, texel, smoothstep( threshold, threshold + 0.01, luminance ) )`;
 *   2. a separable gaussian blur per mip level, each level reading the one before (bright -> level 0 at 1/2 -> level 1 at 1/4 -> ...), with three's merged-bilinear taps
 *      (`_getSeparableBlurMaterial`: coefficients `0.39894 * exp(-0.5 i^2 / sigma^2) / sigma`, sigma = kernel / 3, adjacent taps merged into one linear fetch);
 *   3. a composite that adds `3 * strength * sum(weight_i * blur_i)` to the picture (three 0.186.1's composite, `3.0 for backwards compatibility`, blended `ONE, ONE`).
 *
 * Same colour space, so no constant is re-tuned (see docs/acgl2-dropped-enhanced.md section 1): the old scene target held display-encoded colour, the same values acgl2's holds.
 * Not carried over: the three-specific debug switches (`bloomInputCap`, `bloomSkyMask`, `bloomSkyCeiling`, `bloomReach`, which only served gfx-ab captures against three), and the
 * HalfFloat render targets (the mips are RGBA16F when the scene target is, RGBA8 otherwise).
 */
import { GLSL_PRECISION, GLSL_VERSION } from './common.js';
import { HDR_LIGHT_CEILING } from './grade.js';

/** `bloom.ts:47` BLOOM_STRENGTH at 95ea11c5. */
export const BLOOM_STRENGTH = 0.22;
/** `bloom.ts:53` BLOOM_RADIUS at 95ea11c5. 0 makes three's `lerpBloomFactor` the identity, so each blur level weighs exactly its entry in BLOOM_LEVEL_WEIGHTS. */
export const BLOOM_RADIUS = 0;
/**
 * `bloom.ts:66` BLOOM_LEVEL_WEIGHTS at 95ea11c5: the composite weight of each of the five blur levels, finest first (level i blurs at 1/2^(i+1) of the frame). The two widest are 0:
 * the old build still rendered those two levels and weighed them out, this port does not render them (nothing reads them: a level only ever feeds the one after it).
 */
export const BLOOM_LEVEL_WEIGHTS: readonly number[] = [0.76, 0.68, 0.6, 0, 0];
/** `bloom.ts:71` BLOOM_THRESHOLD at 95ea11c5. */
export const BLOOM_THRESHOLD = 0.92;
/** `UnrealBloomPass.js` (three 0.186.1): `highPassUniforms.smoothWidth = 0.01`. */
export const BLOOM_SMOOTH_WIDTH = 0.01;
/** `bloom.ts:73` BLOOM_INPUT_CAP at 95ea11c5 (`DW_LIGHT_CEILING_HDR`): the high pass scales a texel down so its luminance is at most this. acgl2's `HDR_LIGHT_CEILING` is the same 1.3. */
export const BLOOM_INPUT_CAP = HDR_LIGHT_CEILING;
/** `bloom.ts:105` BLOOM_SKY_CEILING at 95ea11c5: a texel at the cleared depth (1.0) with a raw luminance no brighter than this is sky and feeds the halo nothing. */
export const BLOOM_SKY_CEILING = 2.1;
/** `bloom.ts:117` BLOOM_LUMA at 95ea11c5: Rec. 709, three's own `luminance()`. */
export const BLOOM_LUMA = [0.2126, 0.7152, 0.0722] as const;
/** `UnrealBloomPass.js` (three 0.186.1) `kernelSizeArray`, one per level (the blur's taps reach `kernel - 1` texels each way at that level's resolution). */
export const BLOOM_KERNEL_SIZES: readonly number[] = [6, 10, 14, 18, 22];

/** How many blur levels the composite reads: up to the last level with a weight (levels past it are never drawn). */
export function bloomLevelCount(weights: readonly number[] = BLOOM_LEVEL_WEIGHTS): number {
  let n = 0;
  for (let i = 0; i < weights.length; i++) if (weights[i] > 0) n = i + 1;
  return n;
}

/** The composite's per-level weight: `3 * strength * lerpBloomFactor(weight)` (three's `mix( factor, 1.2 - factor, bloomRadius )`; the radius is 0 here). */
export function bloomCompositeWeight(weight: number, strength = BLOOM_STRENGTH, radius = BLOOM_RADIUS): number {
  return 3 * strength * (weight + (1.2 - weight - weight) * radius);
}

/** The merged-bilinear gaussian of three's `_getSeparableBlurMaterial`: a centre weight and `ceil((kernel - 1) / 2)` (offset, weight) pairs, offsets in texels. */
export function bloomBlurKernel(kernel: number): { center: number; offsets: number[]; weights: number[] } {
  const sigma = kernel / 3;
  const coef: number[] = [];
  for (let i = 0; i < kernel; i++) coef.push(0.39894 * Math.exp(-0.5 * i * i / (sigma * sigma)) / sigma);
  const offsets: number[] = [], weights: number[] = [];
  for (let i = 1; i < kernel; i += 2) {
    const wa = coef[i], wb = i + 1 < kernel ? coef[i + 1] : 0;
    const w = wa + wb;
    offsets.push((i * wa + (i + 1) * wb) / w);
    weights.push(w);
  }
  return { center: coef[0], offsets, weights };
}

const f = (v: number): string => {
  if (Number.isInteger(v)) return `${v}.0`;
  const s = String(v);
  return /e/i.test(s) ? v.toFixed(12) : s;
};

/**
 * The high pass. `u_color` (unit 0) is the picture, `u_depth` (unit 1) the resolved scene depth; one output pixel per HALF-resolution pixel. The order is the old patched shader's
 * (bloom.ts `HIGH_PASS_SKY_MASK` then `HIGH_PASS_CAP`, then three's threshold): the sky mask reads the RAW luminance, written `!( luminance > ceiling )` so a NaN at depth 1.0 is
 * masked; the cap first clamps an infinite channel to the largest half float (else the scale is 0 and `inf * 0` is a NaN the blur would spread); the cap scales, never clamps per
 * channel, so a capped orange stays orange.
 */
export const BLOOM_HIGH_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
uniform sampler2D u_depth;
out vec4 o_color;
void main() {
  const vec3 L = vec3( ${BLOOM_LUMA.map(f).join(', ')} );
  ivec2 mx = textureSize( u_color, 0 ) - 1;
  ivec2 p = ivec2( gl_FragCoord.xy ) * 2;
  vec3 t = ( texelFetch( u_color, min( p, mx ), 0 ).rgb + texelFetch( u_color, min( p + ivec2( 1, 0 ), mx ), 0 ).rgb
           + texelFetch( u_color, min( p + ivec2( 0, 1 ), mx ), 0 ).rgb + texelFetch( u_color, min( p + ivec2( 1, 1 ), mx ), 0 ).rgb ) * 0.25;
  float d = texelFetch( u_depth, min( p + ivec2( 1, 1 ), mx ), 0 ).r;
  if ( !( dot( t, L ) > ${f(BLOOM_SKY_CEILING)} ) && d >= 1.0 ) t = vec3( 0.0 );
  t = min( t, vec3( 65504.0 ) );
  t *= min( 1.0, ${f(BLOOM_INPUT_CAP)} / max( dot( t, L ), 0.0001 ) );
  float a = smoothstep( ${f(BLOOM_THRESHOLD)}, ${f(BLOOM_THRESHOLD + BLOOM_SMOOTH_WIDTH)}, dot( t, L ) );
  o_color = vec4( t * a, 1.0 );
}
`;

/** One separable blur pass for a kernel size: `u_tex` (unit 0, LINEAR) read along `u_step` (the direction times the texel size of THIS level's target, set per pass from a preallocated array). */
export function bloomBlurFragment(kernel: number): string {
  const k = bloomBlurKernel(kernel);
  const n = k.offsets.length;
  return `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_tex;
uniform vec2 u_step;
in vec2 v_uv;
out vec4 o_color;
const float CENTER = ${f(k.center)};
const float OFFS[${n}] = float[${n}]( ${k.offsets.map(f).join(', ')} );
const float WTS[${n}] = float[${n}]( ${k.weights.map(f).join(', ')} );
void main() {
  vec3 sum = texture( u_tex, v_uv ).rgb * CENTER;
  for ( int i = 0; i < ${n}; i++ ) {
    vec2 o = u_step * OFFS[i];
    sum += ( texture( u_tex, v_uv + o ).rgb + texture( u_tex, v_uv - o ).rgb ) * WTS[i];
  }
  o_color = vec4( sum, 1.0 );
}
`;
}

/**
 * The composite: the picture (`u_color`, unit 0, fetched at its own pixel) plus `u_w.i * blur_i` for each level (`u_b0..`, units 1.., LINEAR, so each level is upsampled by the sampler as
 * three's composite did). `u_w` is `bloomCompositeWeight` per level, set once at link. Alpha is the picture's.
 */
export function bloomCompositeFragment(levels: number): string {
  if (!(levels >= 1 && levels <= 4)) throw new Error(`acgl2 bloom: the composite reads 1 to 4 levels, not ${levels}`);
  const wType = levels === 1 ? 'float' : `vec${levels}`;
  const comp = (i: number): string => (levels === 1 ? 'u_w' : `u_w[${i}]`);
  const samplers = Array.from({ length: levels }, (_, i) => `uniform sampler2D u_b${i};`).join('\n');
  const sum = Array.from({ length: levels }, (_, i) => `${comp(i)} * texture( u_b${i}, v_uv ).rgb`).join('\n    + ');
  return `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
${samplers}
uniform ${wType} u_w;
in vec2 v_uv;
out vec4 o_color;
void main() {
  vec4 s = texelFetch( u_color, ivec2( gl_FragCoord.xy ), 0 );
  vec3 bloom = ${sum};
  o_color = vec4( s.rgb + bloom, s.a );
}
`;
}
