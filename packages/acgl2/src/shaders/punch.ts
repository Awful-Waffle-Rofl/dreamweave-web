/**
 * `punch` program: depth-only. Same part/block vertex path as `mesh` (so a punch draw list is a mesh draw list), fragment writes
 * nothing useful (`invariant gl_Position` in every vertex shader makes a punch and the surface redrawn over it produce the very same
 * depth, which a LEQUAL redraw relies on): the host masks colour (cache.colorMask(false,...)) and draws it to stamp depth, e.g. doorway punch-through.
 */
import { GLSL_BLOCKS, GLSL_PRECISION, GLSL_VERSION, multiDrawHeader, partFetch, type ShaderParams } from './common.js';

export function punchVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${partFetch(p)}void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
  gl_Position = u_viewProj * vec4(rel, 1.0);
}
`;
}

export function punchFragment(): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}out vec4 o_color;
void main() {
  o_color = vec4(0.0);
}
`;
}
