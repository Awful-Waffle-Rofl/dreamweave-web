/**
 * `contact` program (Enhanced V3): the contact (blob) shadow, a soft dark ellipse on the ground under each creature and player. NOT retail, and not the sun shadow
 * (`shadow.ts`): it is a flat decal for the Enhanced tiers that have no real shadows (Low, Medium).
 *
 * One instanced draw: every instance is a quad built from `gl_VertexID` (a corner of [-1, 1]^2) placed at `centre + a * u + b * v`, where `a` and `b` are the ellipse's two
 * semi-axis VECTORS in camera-relative metres. They are 3-D, so the host can tilt the quad into the slope under the creature (a flat quad on a hillside would sink half of itself
 * into the terrain and lose it to the depth test). The fragment is black with alpha = `alpha * smoothstep(1 - |uv|)`: acgl2 blends in display-encoded (gamma) space, so this
 * darkens the pixel by `(1 - alpha)` exactly as a multiplied light would, with no tone mapping or encode step to get wrong.
 */
import { GLSL_BLOCKS, GLSL_PRECISION, GLSL_VERSION } from './common.js';

export function contactVertex(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 i_centre;
layout(location = 1) in vec3 i_a;
layout(location = 2) in vec3 i_b;
layout(location = 3) in float i_alpha;
${GLSL_BLOCKS}out vec2 v_uv;
out float v_alpha;
void main() {
  vec2 q = vec2(float(gl_VertexID & 1) * 2.0 - 1.0, float((gl_VertexID >> 1) & 1) * 2.0 - 1.0);
  gl_Position = u_viewProj * vec4(i_centre + i_a * q.x + i_b * q.y, 1.0);
  v_uv = q;
  v_alpha = i_alpha;
}
`;
}

export function contactFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}${GLSL_BLOCKS}in vec2 v_uv;
in float v_alpha;
out vec4 o_color;
void main() {
  float f = clamp(1.0 - length(v_uv), 0.0, 1.0);
  f = f * f * (3.0 - 2.0 * f);
  o_color = vec4(0.0, 0.0, 0.0, v_alpha * f);
}
`;
}
