/**
 * The colour grade's constants and its maths, in ONE place: the post stage's fragment (grade.ts) and the programs' inline grade (common.ts, `acGradeRgb`) both call `acGradeCore`, so the
 * two paths cannot drift. Port of the pre-acgl2 build's `look/grade.ts` at 95ea11c5 (see grade.ts for the citations). No imports: common.ts reads this file.
 */
/** `gfx/look/grade.ts:14` (GRADE_EXPOSURE at 95ea11c5). */
export const GRADE_EXPOSURE = 1.0;
/** `gfx/look/grade.ts:15` (GRADE_SATURATION at 95ea11c5). */
export const GRADE_SATURATION = 1.15;
/** `gfx/uniforms.ts:14` (DW_LIGHT_CEILING_HDR at 95ea11c5): the highest light a lit surface reaches while the HDR ceiling is on. */
export const HDR_LIGHT_CEILING = 1.3;
/** `gfx/uniforms.ts:21` (DW_SOURCE_RAMP at 95ea11c5): the light-source restore's smoothstep over the brightest channel. `lo` is above HDR_LIGHT_CEILING, so a lit surface is never restored. */
export const GRADE_SOURCE_RAMP = [1.32, 1.6] as const;

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** GLSL: `acGradeCore(colour, fragCoord, size, exposure, saturation)`: the graded colour of one pixel of a `size` picture. */
/**
 * The core text for a light-source restore ramp. `GLSL_GRADE_CORE` (below) is the shipped one; the Ultra linear-light stage (shaders/linearLight.ts) asks for a ramp no pixel reaches, because under
 * linear light a lit surface is not capped at the HDR ceiling any more, so "brighter than a lit surface can be" no longer identifies a light source (it would flatten every unclamped highlight to its clipped colour).
 */
export function gradeCoreGlsl(ramp: readonly [number, number]): string {
  return `float shoulder1( float x ) {
  const float k = 0.75;
  return x <= k ? x : k + ( 1.0 - k ) * ( 1.0 - exp( - ( x - k ) / ( 1.0 - k ) ) );
}
vec3 shoulder( vec3 x, float w ) {
  x = min( x, vec3( 6.0e4 ) );
  float m = max( max( x.r, x.g ), x.b );
  vec3 hue = m <= 0.75 ? x : x * ( shoulder1( m ) / m );
  return mix( hue, min( x, vec3( 1.0 ) ), w );
}
vec3 acGradeCore( vec3 s0, vec2 fc, vec2 size, float exposure, float saturation ) {
  float wSrc = smoothstep( ${f(ramp[0])}, ${f(ramp[1])}, max( max( s0.r, s0.g ), s0.b ) );
  vec3 c = s0;
  c *= exposure;
  c = shoulder( c, wSrc );
  float lum = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  c = max( mix( vec3( lum ), c, saturation ), 0.0 );
  c = clamp( c, 0.0, 1.0 );
  c = mix( c, c * c * ( 3.0 - 2.0 * c ), 0.22 );
  float lw = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  c *= mix( vec3( 0.97, 0.99, 1.04 ), vec3( 1.025, 1.01, 0.98 ), smoothstep( 0.15, 0.75, lw ) );
  vec2 q = fc / size - 0.5;
  c *= 1.0 - 0.22 * dot( q, q );
  c = clamp( c, 0.0, 1.0 );
  if ( wSrc > 0.0 ) c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );
  return c;
}
`;
}

export const GLSL_GRADE_CORE = gradeCoreGlsl(GRADE_SOURCE_RAMP);
