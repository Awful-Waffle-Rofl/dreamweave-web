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

import { GLSL_GRADE_CORE, gradeCoreGlsl } from './gradeMath.js';
import { GLSL_LINEAR_ENCODE } from './linearLight.js';
export { GRADE_EXPOSURE, GRADE_SATURATION, GRADE_SOURCE_RAMP, HDR_LIGHT_CEILING } from './gradeMath.js';

/** The grade fragment: reads `u_color` (unit 0) at its own pixel, writes the graded colour. Alpha is the input's, clamped to 0..1 (the canvas copy keeps it, an RGBA16F alpha can leave 0..1). */
export const GRADE_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
uniform vec2 u_grade; // x = exposure, y = saturation (set once at link)
out vec4 o_color;
${GLSL_GRADE_CORE}void main() {
  vec4 s = texelFetch( u_color, ivec2( gl_FragCoord.xy ), 0 );
  vec3 c = acGradeCore( s.rgb, gl_FragCoord.xy, vec2( textureSize( u_color, 0 ) ), u_grade.x, u_grade.y );
  o_color = vec4( c, clamp( s.a, 0.0, 1.0 ) );
}
`;

/**
 * The light-source restore ramp of the linear grade: no picture reaches it. Under linear light a lit surface is not capped at the HDR ceiling (1.3), so "brighter than any lit surface can be"
 * no longer identifies a flame or a lamp, and the restore would clip every unclamped highlight to its Classic colour instead of rolling it off.
 */
export const GRADE_LINEAR_SOURCE_RAMP = [1.0e6, 1.0e6 + 1] as const;

/**
 * The grade for the Ultra linear-light scene target (U1): the picture is LINEAR light, possibly above 1.0. It is encoded for the display first (the sRGB transfer, continued above 1 by the same
 * power law), and then the SAME grade runs on that display-domain value (`acGradeCore`: shoulder, saturation, S-curve, warm and cool tint, vignette), so a surface graded under High and the
 * same surface under Ultra see the same operations on the same value. `u_grade.z` 0 (the `grade` effect is off but `linearLight` is on) is the encode alone, clamped to the display. Alpha as the
 * gamma grade's.
 */
export const GRADE_LINEAR_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
uniform vec3 u_grade; // x = exposure, y = saturation, z = the grade is on (1) or only the encode runs (0)
out vec4 o_color;
${GLSL_LINEAR_ENCODE}${gradeCoreGlsl(GRADE_LINEAR_SOURCE_RAMP)}void main() {
  vec4 s = texelFetch( u_color, ivec2( gl_FragCoord.xy ), 0 );
  vec3 d = acLinearToSRGB( max( s.rgb, vec3( 0.0 ) ) );
  vec3 c = u_grade.z > 0.5 ? acGradeCore( d, gl_FragCoord.xy, vec2( textureSize( u_color, 0 ) ), u_grade.x, u_grade.y ) : clamp( d, 0.0, 1.0 );
  o_color = vec4( c, clamp( s.a, 0.0, 1.0 ) );
}
`;
