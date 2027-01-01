/**
 * The god rays fragments (W4): screen-space light shafts from the sun through whatever stands between it and the viewer (GPU Gems 3 ch. 13, "Volumetric Light Scattering as a Post-Process",
 * with the sky depth as the occlusion test instead of a second scene draw). Three fullscreen passes, all on `POST_VERTEX`:
 *
 *   MASK  (quarter size)  where the scene depth is the far plane (nothing drawn there: the sky does not write depth), times a radial window around the sun's screen position. The depth is
 *                         read at four full-size texels per quarter-size pixel, one at each corner of its 4 x 4 footprint, so a thin trunk or a branch keeps its share of the mask instead of aliasing in and out.
 *   BLUR  (quarter size)  a radial blur of the mask toward the sun, GODRAYS_TAPS taps with a per-tap decay and a per-pixel start jitter (turns the stepping of 40 taps over a long ray into fine
 *                         grain the upsample hides). Normalised, so a pixel whose whole ray is unoccluded sky near the sun reads the mask's own value.
 *   COMPOSITE (full size) the input colour plus the rays, tinted by the sun's colour times the strength. The rays over the SKY are scaled down (GODRAYS_SKY_SHARE): shafts are what the occluders
 *                         cast, not a second glare around the disc. How much of a pixel is sky is the scene's ALPHA (PostStage.needsCoverage), not its depth: a leaf's soft edge writes no depth, so a depth
 *                         test took it for sky and left it unlit between a lit leaf and a bright sky, a dark outline round every branch (owner, 2026-12-31).
 *
 * Colour space: the scene is display-encoded (gamma-space), the tint is retail's gamma-space sun colour, and the add happens in that space with nothing re-encoded, like the grade does.
 */
import { GLSL_PRECISION, GLSL_VERSION } from './common.js';

/** Radial blur taps (the brief asks 32..48). */
export const GODRAYS_TAPS = 40;
/** The per-tap weight decay: after GODRAYS_TAPS taps a sample counts about 0.13 of the first. */
export const GODRAYS_DECAY = 0.95;
/** How much of the way to the sun a ray reaches (1 = to the sun itself). */
export const GODRAYS_DENSITY = 0.92;
/** The radial window around the sun in SCREEN HEIGHTS: the mask falls from 1 at the sun to 0 at this distance (squared falloff). */
export const GODRAYS_WINDOW = 0.9;
/** The colour added where the rays are 1 and the strength is 1, per channel before the tint. At 1.0 a lit trunk gains about 0.25..0.5. */
export const GODRAYS_GAIN = 1.0;
/** The share of the rays kept over the sky itself (the rest is the shafts over the world). */
export const GODRAYS_SKY_SHARE = 0.12;
/** A scene depth at or above this is "nothing was drawn there": the depth texture is cleared to exactly 1 and the sky writes none (24 bits hold 1 exactly; a surface at the 4 km far plane reads 0.999975). */
export const GODRAYS_SKY_DEPTH = 0.9999995;

/**
 * The three live knobs (GodRaysStage.ts resolves them, the host's debug values set them). Shipped values: gain GODRAYS_GAIN, sky share GODRAYS_SKY_SHARE, reach 1.
 * REACH is the beams' length, as a multiple of the shipped one: the mask's window around the sun is GODRAYS_WINDOW times it (screen heights), and the blur's weight takes that many times as many taps
 * to fall by the same factor (per-tap decay GODRAYS_DECAY to the power 1 / reach). GODRAYS_DENSITY and the tap count do not move.
 */
export const GODRAYS_REACH = 1;
export const GODRAYS_GAIN_MIN = 0, GODRAYS_GAIN_MAX = 3;
export const GODRAYS_SKY_SHARE_MIN = 0, GODRAYS_SKY_SHARE_MAX = 1;
export const GODRAYS_REACH_MIN = 0.25, GODRAYS_REACH_MAX = 3;

const SKY = `const float SKY_DEPTH = ${GODRAYS_SKY_DEPTH};\n`;

/** MASK: `u_depth` (unit 1, the resolved scene depth), `u_sun` (xy = the sun's screen position 0..1, z = aspect), `u_size` (this pass's target size in pixels), `u_window` (the radial window's radius in screen heights). Writes R. */
export const GODRAYS_MASK_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_depth;
uniform vec3 u_sun;
uniform vec2 u_size;
uniform float u_window;
out vec4 o_color;
${SKY}float dwGrMask( float sky, float d ) {
  float w = 1.0 - clamp( d / u_window, 0.0, 1.0 );
  return sky * w * w;
}
void main() {
  vec2 uv = ( gl_FragCoord.xy ) / u_size;
  ivec2 dim = textureSize( u_depth, 0 );
  ivec2 p = ivec2( uv * vec2( dim ) );
  ivec2 hi = dim - ivec2( 1 );
  // p is the middle of this quarter-size pixel's 4 x 4 full-size footprint (columns 4q..4q+3 are p-2..p+1): the four taps stand at its corners, spread over the footprint (not a contiguous 2 x 2).
  float sky = 0.25 * ( step( SKY_DEPTH, texelFetch( u_depth, clamp( p + ivec2( -2, -2 ), ivec2( 0 ), hi ), 0 ).r )
                     + step( SKY_DEPTH, texelFetch( u_depth, clamp( p + ivec2(  1, -2 ), ivec2( 0 ), hi ), 0 ).r )
                     + step( SKY_DEPTH, texelFetch( u_depth, clamp( p + ivec2( -2,  1 ), ivec2( 0 ), hi ), 0 ).r )
                     + step( SKY_DEPTH, texelFetch( u_depth, clamp( p + ivec2(  1,  1 ), ivec2( 0 ), hi ), 0 ).r ) );
  float d = length( ( uv - u_sun.xy ) * vec2( u_sun.z, 1.0 ) );
  o_color = vec4( dwGrMask( sky, d ), 0.0, 0.0, 1.0 );
}
`;

/** BLUR: `u_mask` (unit 0, linear), `u_sun` (xy = the sun's screen position 0..1), `u_decay` (the per-tap weight decay). Writes R. */
export const GODRAYS_BLUR_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_mask;
uniform vec2 u_sun;
uniform float u_decay;
out vec4 o_color;
const int TAPS = ${GODRAYS_TAPS};
const float DENSITY = ${GODRAYS_DENSITY.toFixed(3)};
void main() {
  vec2 uv = gl_FragCoord.xy / vec2( textureSize( u_mask, 0 ) );
  vec2 step_ = ( u_sun - uv ) * ( DENSITY / float( TAPS ) );
  // Interleaved gradient noise: a per-pixel start offset inside the first step.
  float jitter = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
  vec2 p = uv + step_ * jitter;
  float acc = 0.0, wsum = 0.0, wt = 1.0;
  for ( int i = 0; i < TAPS; i++ ) {
    acc += texture( u_mask, p ).r * wt;
    wsum += wt;
    wt *= u_decay;
    p += step_;
  }
  o_color = vec4( acc / wsum, 0.0, 0.0, 1.0 );
}
`;

/** COMPOSITE: `u_color` (unit 0, the picture so far; its alpha is the solid world's coverage), `u_rays` (unit 2, linear, quarter size), `u_tint` (rgb = the sun's colour times the gain times the strength), `u_skyShare`. */
export const GODRAYS_COMPOSITE_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
uniform sampler2D u_rays;
uniform vec3 u_tint;
uniform float u_skyShare;
out vec4 o_color;
vec3 dwGrAdd( vec3 base, float r, float sky ) {
  return base + u_tint * ( r * mix( 1.0, u_skyShare, sky ) );
}
vec4 dwGrPixel( vec4 s, float r ) {
  float sky = 1.0 - clamp( s.a, 0.0, 1.0 );
  return vec4( dwGrAdd( s.rgb, r, sky ), 1.0 ); // the coverage is spent: the canvas stays opaque
}
void main() {
  ivec2 p = ivec2( gl_FragCoord.xy );
  vec4 s = texelFetch( u_color, p, 0 );
  float r = texture( u_rays, gl_FragCoord.xy / vec2( textureSize( u_color, 0 ) ) ).r;
  o_color = dwGrPixel( s, r );
}
`;
