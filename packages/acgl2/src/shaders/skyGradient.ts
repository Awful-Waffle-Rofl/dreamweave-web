/**
 * `skygrad` program (M6): the DreamWeave sky gradient sphere, the layer under every sky object. It is NOT a retail feature (retail clears to the fog colour
 * and draws the sky objects over it); it is a 500-unit sphere centred on the camera, drawn first,
 * back faces only, no depth write, its colour written RAW (no tone map, no colour-space chunk), as the three.js ShaderMaterial it replaced did, so this program writes raw too.
 *
 * Mirrored line for line from that material (the fragment `SkyboxRenderer` used to carry):
 *   h = normalize(vWorldPosition + offset).y;  colour = mix(bottomColor, topColor, max(pow(max(h, 0.0), exponent), 0.0))
 * where vWorldPosition is the vertex's WORLD position (the mesh's position plus the vertex), and `+ offset` adds the scalar to all three components.
 *
 * Inputs (all uniforms; the sphere's geometry is the host's, mirrored once):
 *   u_gradRel     mesh centre minus the camera (the vertex is placed camera-relative, as every acgl2 draw is)
 *   u_gradCentre  the mesh centre in world coordinates (vWorldPosition = centre + vertex, in f32 as three's modelMatrix path)
 *   u_gradTop     rgb = topColor, a = offset
 *   u_gradBottom  rgb = bottomColor, a = exponent
 */
import { GLSL_BLOCKS, GLSL_PRECISION, GLSL_VERSION } from './common.js';

export function skyGradientVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
${GLSL_BLOCKS}uniform vec3 u_gradRel;
uniform vec3 u_gradCentre;
out vec3 v_world;
void main() {
  gl_Position = u_viewProj * vec4(a_pos + u_gradRel, 1.0);
  v_world = a_pos + u_gradCentre;
}
`;
}

export function skyGradientFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}uniform vec4 u_gradTop;
uniform vec4 u_gradBottom;
in vec3 v_world;
out vec4 o_color;
void main() {
  float h = normalize(v_world + u_gradTop.a).y;
  o_color = vec4(acGradeRgb(mix(u_gradBottom.rgb, u_gradTop.rgb, max(pow(max(h, 0.0), u_gradBottom.a), 0.0))), 1.0);
}
`;
}
