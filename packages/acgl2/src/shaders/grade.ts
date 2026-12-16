/**
 * The colour grade fragment (E3): a fullscreen post stage, last in the chain, port of the pre-acgl2 build's composite stage `look/grade.ts` at 95ea11c5
 * (`gfx/look/grade.ts:17-40`, the `PARS` and `BODY` strings). The maths is carried over line for line: a hue-preserving highlight shoulder, a little saturation, a gentle S-curve,
 * warm highlights and cool shadows, a vignette.
 *
 * Same colour space, so no constant is re-tuned: the old build's scene target held the retail DISPLAY-ENCODED (gamma-space) colour too (RetailLighting wrote it as-is and the
 * target was tagged sRGB, `common.ts` header), and the composite read it with `texelFetch` and wrote it to the canvas without an encode. acgl2's scene target holds the same values,
 * and the chain's final composite is the same exact copy.
 *
 * The old composite also owned a "light-source restore" (`GfxPipeline.ts:172-200`, `DW_SOURCE_RAMP` [1.32, 1.6] in `uniforms.ts:21`): where the SCENE's brightest channel is above any
 * lit surface can reach (the HDR ceiling is 1.3), the pixel is a light source (a flame core, a lamp, a swirl) and shows Classic's clipped colour, not the graded one. That is carried
 * here as `wSrc`, computed from this stage's own input (the picture so far). With an RGBA8 target nothing exceeds 1.0 and `wSrc` is 0.
 */
import { GLSL_PRECISION, GLSL_VERSION } from './common.js';

/** `gfx/look/grade.ts:14` (GRADE_EXPOSURE at 95ea11c5). */
export const GRADE_EXPOSURE = 1.0;
/** `gfx/look/grade.ts:15` (GRADE_SATURATION at 95ea11c5). */
export const GRADE_SATURATION = 1.15;
/** `gfx/uniforms.ts:14` (DW_LIGHT_CEILING_HDR at 95ea11c5): the highest light a lit surface reaches while the HDR ceiling is on. */
export const HDR_LIGHT_CEILING = 1.3;
/** `gfx/uniforms.ts:21` (DW_SOURCE_RAMP at 95ea11c5): the light-source restore's smoothstep over the brightest channel. `lo` is above HDR_LIGHT_CEILING, so a lit surface is never restored. */
export const GRADE_SOURCE_RAMP = [1.32, 1.6] as const;

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** The sampler, weight and varying declarations of the fused variant: `levels` LINEAR level textures on units 1.. and their weights in `u_w` (set once at link). */
const addendDecl = (levels: number): string => `${Array.from({ length: levels }, (_, i) => `uniform sampler2D u_b${i};`).join('\n')}\nuniform vec4 u_w; // the weight of each level (PostAddend.weights)\nin vec2 v_uv;\n`;
const addendSum = (levels: number): string => Array.from({ length: levels }, (_, i) => `u_w.${'xyzw'[i]} * texture( u_b${i}, v_uv ).rgb`).join(' + ');

/** The grade fragment: reads `u_color` (unit 0) at its own pixel, writes the graded colour. Alpha is the input's, clamped to 0..1 (the canvas copy keeps it, an RGBA16F alpha can leave 0..1). */
export const gradeFragment = (withScene: boolean, addendLevels = 0): string => `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
${withScene ? 'uniform sampler2D u_scene; // the resolved world before any stage (unit 1)\n' : ''}${addendLevels > 0 ? addendDecl(addendLevels) : ''}uniform vec2 u_grade; // x = exposure, y = saturation (set once at link)
out vec4 o_color;
float shoulder1( float x ) {
  const float k = 0.75;
  return x <= k ? x : k + ( 1.0 - k ) * ( 1.0 - exp( - ( x - k ) / ( 1.0 - k ) ) );
}
vec3 shoulder( vec3 x, float w ) {
  x = min( x, vec3( 6.0e4 ) );
  float m = max( max( x.r, x.g ), x.b );
  vec3 hue = m <= 0.75 ? x : x * ( shoulder1( m ) / m );
  return mix( hue, min( x, vec3( 1.0 ) ), w );
}
void main() {
  vec4 s = texelFetch( u_color, ivec2( gl_FragCoord.xy ), 0 );
  vec3 s0 = ${withScene ? 'texelFetch( u_scene, ivec2( gl_FragCoord.xy ), 0 ).rgb' : 's.rgb'};
  float wSrc = smoothstep( ${f(GRADE_SOURCE_RAMP[0])}, ${f(GRADE_SOURCE_RAMP[1])}, max( max( s0.r, s0.g ), s0.b ) );
  vec3 c = ${addendLevels > 0 ? `s0 + ( ${addendSum(addendLevels)} )` : withScene ? 's.rgb' : 's0'};
  c *= u_grade.x;
  c = shoulder( c, wSrc );
  float lum = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  c = max( mix( vec3( lum ), c, u_grade.y ), 0.0 );
  c = clamp( c, 0.0, 1.0 );
  c = mix( c, c * c * ( 3.0 - 2.0 * c ), 0.22 );
  float lw = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  c *= mix( vec3( 0.97, 0.99, 1.04 ), vec3( 1.025, 1.01, 0.98 ), smoothstep( 0.15, 0.75, lw ) );
  vec2 q = gl_FragCoord.xy / vec2( textureSize( u_color, 0 ) ) - 0.5;
  c *= 1.0 - 0.22 * dot( q, q );
  c = clamp( c, 0.0, 1.0 );
  if ( wSrc > 0.0 ) c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );
  o_color = vec4( c, clamp( s.a, 0.0, 1.0 ) );
}
`;

/** The grade as E5+E3 shipped it: `s0` is the picture itself. */
export const GRADE_FRAGMENT = gradeFragment(false);

/** The grade for a frame where the bloom ran first and left its composite to this pass: `s0` is the scene (this stage's input) and the weighted bloom levels are added before the grade (E1). */
export const gradeAddendFragment = (levels: number): string => gradeFragment(false, levels);

/**
 * The grade for a frame where another stage (the bloom, E1) ran before it. The light-source restore must see the WORLD, not the bloomed picture: the old composite fetched `tScene`
 * (the scene target before any pass, `GfxPipeline.ts:156`, `SCENE_FETCH`) for `s0` while the stages worked on `tColor` (the last pass's output), so a flame core shows the scene's
 * clipped colour and only the halo around it is new. Same body as GRADE_FRAGMENT with `s0` read from `u_scene` (unit 1) and the graded colour `c` from `u_color`.
 */
export const GRADE_SCENE_FRAGMENT = gradeFragment(true);
