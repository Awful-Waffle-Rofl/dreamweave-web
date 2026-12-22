/**
 * `horizon` program (M6): the DreamWeave Enhanced horizon ring, a low-poly vertex-coloured terrain ring beyond the drawn landscape that the host
 * builds (the gfx `horizon` feature, `dreamweave/gfx/horizon`, written to the horizon record) and the host hands over. It is NOT a retail feature; this program reproduces what the pre-acgl2 three MeshLambertMaterial
 * result of the ring was, in acgl2's gamma-space colour model:
 *
 *  - Lighting: RetailLighting's `landscape` kind, per vertex: `clamp01(ambient + sunColor * max(0, N.L))` (the same sum the `land` program takes, ambient scale 1).
 *    No point lights (the ring is beyond the drawn grid), no emissive, none of the Enhanced look steps (hemisphere tint, HDR ceiling, light set): acgl2's terrain
 *    does not take them either.
 *  - Albedo: the vertex colour is a LINEAR mean texture colour, clamped to 0..1 per fragment (the old three ring's colour clamp: sliver triangles overshoot), then
 *    sRGB-encoded, which is what RetailLighting's fragment patch does with `diffuseColor` (`sRGBTransferOETF`), and multiplied by the light in gamma space.
 *  - Fog (per fragment already): the range is measured from the CHARACTER while the frame fogs per pixel (`Frame.fogOrigin.w` = 1), else from the eye; the haze colour still reads the view ray from the camera. Retail's linear RANGE fog (the pre-acgl2 three material's RetailFog, deleted in C4-fg: `length(mvPosition.xyz)`), per fragment, from the Frame's
 *    fog near and far, mixed in gamma space toward the HAZE colour (the pre-acgl2 `dreamweave/gfx/haze/shader.ts`, deleted; the host passes no cube, docs/acgl2-dropped-enhanced.md section 14): `mix(fog, probe cube along the view ray flattened to
 *    the horizon band, k * on)`, capped at 1.15 x the fog colour's luma, or flat magenta under the haze probe switch. The cube is the host's sky probe (a texture
 *    the host owns); with none, or `k * on` 0, the fog colour is the Frame's. A degenerate fog (far <= near) is a step at near, as three's.
 *  - Depth: drawn LESS with a polygon offset (1, 4) like the three material, so where the ring meets or overlaps real terrain the terrain wins.
 *
 * Positions are world coordinates; `u_ringRel` is minus the camera position (the host's f64 position rounded once to f32: the ring is kilometres away).
 */
import { GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_PRECISION, GLSL_VERSION, HAZE_DIR_Y, HAZE_LUMA_CAP, vertexLight } from './common.js';

/** Rec. 709 luma weights and the cap: the same constants as the deleted `dreamweave/gfx/haze/shader.ts` (HAZE_LUMA_W, HAZE_LUMA_CAP). */
export const HORIZON_HAZE_DIR_Y = HAZE_DIR_Y;
export const HORIZON_HAZE_LUMA_CAP = HAZE_LUMA_CAP;

export function horizonVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_color;
${GLSL_BLOCKS}uniform vec3 u_ringRel;
${vertexLight('1.0', false)}out vec3 v_light;
out vec3 v_color;
out vec3 v_rel;
void main() {
  vec3 rel = a_pos + u_ringRel;
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_light = vertexLight(normalize(a_normal));
  v_color = a_color;
  v_rel = rel;
}
`;
}

export function horizonFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp samplerCube;
${GLSL_BLOCKS}uniform samplerCube u_hazeCube;
uniform vec4 u_haze;
in vec3 v_light;
in vec3 v_color;
in vec3 v_rel;
out vec4 o_color;
${GLSL_COLOR_FUNCS}vec3 acLinearToSRGB( in vec3 c ) {
  return mix( c * 12.92, 1.055 * pow( c, vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}
// u_haze: x = haze k * on, y = probe switch (flat magenta), z = 1 when a probe cube is bound.
vec3 hazeFog( vec3 rel ) {
  vec3 fog = u_fogColor.rgb;
  vec3 m = fog;
  if ( u_haze.z > 0.5 && u_haze.x > 0.0 ) {
    vec3 w = normalize( rel );
    vec3 sky = textureLod( u_hazeCube, normalize( vec3( w.x, ${HORIZON_HAZE_DIR_Y.toFixed(2)}, w.z ) ), 0.0 ).rgb;
    m = mix( fog, sky, u_haze.x );
    float lumaCap = dot( fog, vec3( 0.2126, 0.7152, 0.0722 ) ) * ${HORIZON_HAZE_LUMA_CAP.toFixed(2)};
    float luma = dot( m, vec3( 0.2126, 0.7152, 0.0722 ) );
    if ( luma > lumaCap ) m *= lumaCap / luma;
  }
  return u_haze.y > 0.5 && u_haze.x > 0.0 ? vec3( 1.0, 0.0, 1.0 ) : m;
}
void main() {
  vec3 albedo = acLinearToSRGB( clamp( v_color, 0.0, 1.0 ) );
  vec3 c = albedo * clamp( v_light, 0.0, 1.0 );
  if ( u_fogColor.w > 0.5 ) {
    float d = length( v_rel - u_fogOrigin.xyz * u_fogOrigin.w ); // the character's distance while the frame fogs per pixel (w = 1; see GLSL_FRAGMENT_FOG), else the eye's: x - 0.0 is x exactly
    float f = u_fogParams.y > u_fogParams.x ? clamp( ( d - u_fogParams.x ) / ( u_fogParams.y - u_fogParams.x ), 0.0, 1.0 ) : step( u_fogParams.x, d );
    c = mix( c, hazeFog( v_rel ), f );
  }
  o_color = vec4( u_fogParams.z > 0.5 ? c : acSRGBToLinear( c ), 1.0 );
}
`;
}
