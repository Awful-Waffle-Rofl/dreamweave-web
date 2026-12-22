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

/**
 * The vivid grade's parameter order (`FrameInput.gradeParams`, `PostChain.gradeParams`): exposure, saturation, S-curve strength, warmth (tint amount), shadow lift, vignette. These are
 * today's literals, so `GRADE_PARAM_DEFAULTS` through `acGradeVivid` reproduces `acGradeCore` (a test evaluates both). The vivid path is a separate GLSL function: with the `vividGrade` effect
 * off the plain `acGradeCore` runs, byte for byte what it was, and the Frame block's grade flag (u_gradeA.w) is 0.
 */
export const GRADE_PARAM_COUNT = 6;
export const GRADE_PARAM_DEFAULTS: readonly number[] = [GRADE_EXPOSURE, GRADE_SATURATION, 0.22, 1.0, 0.0, 0.22];

const f = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

/** GLSL: `acGradeCore(colour, fragCoord, size, exposure, saturation)`: the graded colour of one pixel of a `size` picture. */
export const GLSL_GRADE_CORE = `float shoulder1( float x ) {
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
  float wSrc = smoothstep( ${f(GRADE_SOURCE_RAMP[0])}, ${f(GRADE_SOURCE_RAMP[1])}, max( max( s0.r, s0.g ), s0.b ) );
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

/**
 * GLSL: `acGradeVivid(colour, fragCoord, size, pa, pb)`: the same grade with its literals as parameters. `pa` = (exposure, saturation, S-curve strength), `pb` = (warmth, shadow lift,
 * vignette). Needs `shoulder` from GLSL_GRADE_CORE. Written as straight-line declarations (no assignments) so tests can run the shipped text numerically. At the defaults
 * (GRADE_PARAM_DEFAULTS) it is `acGradeCore`: warmth scales the tint's distance from 1 (1 + warmth * ( tint - 1 ), exact at warmth 1), the lift adds `lift * ( 1 - c )^2` (0 at lift 0).
 */
export const GLSL_GRADE_VIVID = `vec3 acGradeVivid( vec3 s0, vec2 fc, vec2 size, vec3 pa, vec3 pb ) {
  float wSrc = smoothstep( ${f(GRADE_SOURCE_RAMP[0])}, ${f(GRADE_SOURCE_RAMP[1])}, max( max( s0.r, s0.g ), s0.b ) );
  vec3 c0 = shoulder( s0 * pa.x, wSrc );
  float lum = dot( c0, vec3( 0.2126, 0.7152, 0.0722 ) );
  vec3 c1 = clamp( max( mix( vec3( lum ), c0, pa.y ), 0.0 ), 0.0, 1.0 );
  vec3 c2 = mix( c1, c1 * c1 * ( 3.0 - 2.0 * c1 ), pa.z );
  vec3 c3 = c2 + pb.y * ( vec3( 1.0 ) - c2 ) * ( vec3( 1.0 ) - c2 );
  float lw = dot( c3, vec3( 0.2126, 0.7152, 0.0722 ) );
  vec3 tint = mix( vec3( 0.97, 0.99, 1.04 ), vec3( 1.025, 1.01, 0.98 ), smoothstep( 0.15, 0.75, lw ) );
  vec3 c4 = c3 * ( vec3( 1.0 ) + pb.x * ( tint - vec3( 1.0 ) ) );
  vec2 q = fc / size - 0.5;
  vec3 c5 = clamp( c4 * ( 1.0 - pb.z * dot( q, q ) ), 0.0, 1.0 );
  return mix( c5, min( s0, vec3( 1.0 ) ), wSrc );
}
`;

/**
 * GLSL: `acGradeSelect(colour, fragCoord, size, ga, gb, es)`: the ONE place the vivid flag chooses the grade, shared by the stage's main and the twins' main. `ga`/`gb` are the Frame block's
 * u_gradeA / u_gradeB (or the stage's u_vivA / u_vivB): `ga.w` above 0.5 = the vivid grade, else the plain `acGradeCore` with `es` = (exposure, saturation). Straight-line with early returns so a
 * test can execute it with the flag at 0 and at 1.
 */
export const GLSL_GRADE_SELECT = `vec3 acGradeSelect( vec3 c, vec2 fc, vec2 size, vec4 ga, vec4 gb, vec2 es ) {
  if ( ga.w > 0.5 ) return acGradeVivid( c, fc, size, ga.xyz, gb.xyz );
  return acGradeCore( c, fc, size, es.x, es.y );
}
`;

/**
 * GLSL: `acGradeAdditive(colour, fragCoord, size, ga, gb, es, add)`: `acGradeSelect` for a fragment that is ADDED to the target (additive blending), `add` > 0.5. The vivid grade's shadow lift
 * turns a black fragment into a small positive colour (`acGradeVivid(0)` = lift * tint, about 6 of 255 at the Vivid preset), and a black fragment is exactly what an additive sky quad
 * writes outside its disc (the Moon B halo: opaque alpha, black corners), so graded in place it adds that grey over the whole quad and the quad shows as a square. The target already
 * holds the graded sky, lift included, so an added fragment contributes only what the grade adds ABOVE black: `max(grade(c) - grade(0), 0)`. Black adds nothing; a bright colour still
 * gets the saturation, S-curve and warmth. With `add` 0 it is `acGradeSelect` untouched. Needs `acGradeSelect`.
 */
export const GLSL_GRADE_ADDITIVE = `vec3 acGradeAdditive( vec3 c, vec2 fc, vec2 size, vec4 ga, vec4 gb, vec2 es, float add ) {
  vec3 g = acGradeSelect( c, fc, size, ga, gb, es );
  if ( add > 0.5 ) return max( g - acGradeSelect( vec3( 0.0 ), fc, size, ga, gb, es ), 0.0 );
  return g;
}
`;
