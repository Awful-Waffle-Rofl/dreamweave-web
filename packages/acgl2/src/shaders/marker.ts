/**
 * `marker` program (M6): the DreamWeave world-space markers (quest glyphs, pin and nav beams and pools, patrol rings and ribbon, text labels), drawn by acgl2 after the
 * alpha pass instead of by three.js. NOT retail: it reproduces what three's MeshBasicMaterial (vertex colour * colour), MeshMatcapMaterial and SpriteMaterial give for those
 * overlays, in acgl2's colour model (see `common.ts`).
 *
 * One program, four shades picked by `u_mode.x`:
 *  0  vertex colour: `tint * vertexColour`. `tint` is LINEAR (a THREE.Color's r, g, b: the host hands them over unconverted), and the product is encoded to sRGB once at the
 *     end for a display-encoded target (`u_fogParams.z` > 0.5) or left linear for a linear one, which is where three encodes it too (blending then happens on the encoded values).
 *  1  matcap: three's view-ray matcap lookup (`meshmatcap.glsl`: the x axis is built from the view direction, uv = (x.n, y.n) * 0.495 + 0.5) on a plain RGBA8 texture.
 *     three's view space is NOT acgl2's (acgl2's view carries the AC mirror in eye x), so the eye-space position and normal are taken back to three's by negating x first.
 *  2  sprite: a camera-facing quad (`a_pos` in [-0.5, 0.5] x [0, 1], centre (0.5, 0) as the labels' `Sprite.center`), sized in metres by `u_scale.xy` along the eye axes, sampling a
 *     texture. acgl2's eye x runs left to right on screen, so the text is NOT flipped (three flips the texture's u once to cancel the projection mirror).
 *  3  lit (a viewport scene, C11): three's MeshLambertMaterial with `flatShading` and a hemisphere plus one directional light: tint * vertexColour * (mix(ground, sky, 0.5 + 0.5 n.y)
 *     + sunColor * max(n . sunDir, 0)) / PI, where the sun is the Frame block's (the viewport's light) and the hemisphere is `u_litSky` / `u_litGround`. The normal is the face's, from the
 *     screen derivatives of the camera-relative position, turned toward the viewer (flat shading does the same in three): a mesh needs neither normals nor a winding.
 *
 * Positions arrive camera-relative (`u_pos.xyz`: the host's f64 position minus the camera's, subtracted on the CPU), which is what the Frame block's `u_viewProj` expects.
 * `u_mode.y` > 0.5 draws at the far plane (a far pin beam: clip z = w * (1 - 1e-6)); a smaller z is only reached by geometry in front of it.
 */
import { GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_PRECISION, GLSL_VERSION } from './common.js';
import { GLSL_SOFT } from './softDepth.js';

/** Clip z / w of a far beam, as the three program patch (`PIN_FAR_DEPTH_Z_SCALE` in the host's PinBeamOverlay). */
export const MARKER_FAR_Z_SCALE = 1 - 1e-6;

export function markerVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec3 a_color;
${GLSL_BLOCKS}uniform vec4 u_pos;
uniform vec4 u_scale;
uniform vec4 u_mode;
uniform vec3 u_vx;
uniform vec3 u_vy;
uniform vec3 u_vz;
out vec3 v_color;
out vec3 v_rel;
out vec2 v_uv;
out vec3 v_nEye;
out vec3 v_pEye;
void main() {
  vec3 rel;
  vec3 n = vec3(0.0, 0.0, 1.0);
  if (u_mode.x > 1.5 && u_mode.x < 2.5) { // the sprite: a quad on the eye axes (the lit shade is a real mesh)
    rel = u_pos.xyz + u_vx * (a_pos.x * u_scale.x) + u_vy * (a_pos.y * u_scale.y);
    v_uv = vec2(a_pos.x + 0.5, 1.0 - a_pos.y);
  } else {
    float c = cos(u_pos.w);
    float s = sin(u_pos.w);
    vec3 p = a_pos * u_scale.xyz;
    rel = u_pos.xyz + vec3(p.x * c + p.z * s, p.y, -p.x * s + p.z * c);
    n = vec3(a_normal.x * c + a_normal.z * s, a_normal.y, -a_normal.x * s + a_normal.z * c);
    v_uv = vec2(0.0);
  }
  v_rel = rel;
  gl_Position = u_viewProj * vec4(rel, 1.0);
  if (u_mode.y > 0.5) gl_Position.z = gl_Position.w * ${MARKER_FAR_Z_SCALE.toFixed(7)};
  v_color = a_color;
  vec3 e = vec3(dot(u_vx, rel), dot(u_vy, rel), dot(u_vz, rel));
  vec3 ne = vec3(dot(u_vx, n), dot(u_vy, n), dot(u_vz, n));
  v_pEye = vec3(-e.x, e.y, e.z);
  v_nEye = vec3(-ne.x, ne.y, ne.z);
}
`;
}

export function markerFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}${GLSL_SOFT}uniform sampler2D u_marker;
uniform vec4 u_tint;
uniform vec4 u_mode;
uniform vec4 u_litSky;
uniform vec4 u_litGround;
in vec3 v_rel;
in vec3 v_color;
in vec2 v_uv;
in vec3 v_nEye;
in vec3 v_pEye;
out vec4 o_color;
${GLSL_COLOR_FUNCS}vec3 acLinearToSRGB( in vec3 c ) {
  return mix( c * 12.92, 1.055 * pow( c, vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}
void main() {
  vec3 lin;
  float a = u_tint.a;
  if (u_mode.x < 0.5) {
    lin = u_tint.rgb * v_color;
  } else if (u_mode.x < 1.5) {
    vec3 viewDir = normalize( -v_pEye );
    vec3 x = normalize( vec3( viewDir.z, 0.0, -viewDir.x ) );
    vec3 y = cross( viewDir, x );
    vec3 nrm = normalize( v_nEye );
    vec2 uv = vec2( dot( x, nrm ), dot( y, nrm ) ) * 0.495 + 0.5;
    lin = u_tint.rgb * acSRGBToLinear( texture( u_marker, vec2( uv.x, 1.0 - uv.y ) ).rgb );
  } else if (u_mode.x < 2.5) {
    vec4 t = texture( u_marker, v_uv );
    lin = u_tint.rgb * acSRGBToLinear( t.rgb );
    a *= t.a;
  } else {
    vec3 n = normalize( cross( dFdx( v_rel ), dFdy( v_rel ) ) );
    if ( dot( n, v_rel ) > 0.0 ) n = -n;
    vec3 irr = mix( u_litGround.rgb, u_litSky.rgb, 0.5 + 0.5 * n.y ) + u_sunColor.rgb * max( dot( n, u_sunDir.xyz ), 0.0 );
    lin = u_tint.rgb * v_color * irr * 0.31830989;
  }
  o_color = softGlow( vec4( u_fogParams.z > 0.5 ? acLinearToSRGB( lin ) : lin, a ) );
}
`;
}
