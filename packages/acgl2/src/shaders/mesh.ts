/**
 * `mesh` program: opaque, clip and alpha batches of static objects and buildings.
 *
 * Per-draw input is ONE `ivec2 u_draw` = (part index, surface slot). Per-pass input is `u_pass`:
 *   0 opaque  - output alpha forced to 1 (three's OPAQUE define), no alpha test
 *   1 clip    - `if (alpha < surface.alphaRef) discard` (the reference comes from the surface record, 100/255 or 200/255 like
 *               SetSurface's s_256AlphaTestRef / s_ddsAlphaTestRef; a uniform-driven branch, not a compile-time define)
 *   2 alpha   - alpha = textureAlpha * (1 - translucency), no test
 * Fog is skipped for additive surfaces (flags bit 0), as SetFFFogAlphaDisabled does.
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_PRECISION, encodeFunc, reencode, GLSL_VERTEX_FOG, GLSL_VERSION, multiDrawHeader, partFetch, surfaceFetch, vertexLight,
  type ShaderParams,
} from './common.js';

export function meshVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${partFetch(p)}${surfaceFetch(p)}${GLSL_VERTEX_FOG}${vertexLight('u_ambient.w')}out vec2 v_uv;
out vec3 v_light;
out vec2 v_fog;
flat out int v_slot;
void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fog = vertexFog(gl_Position.w);
  v_light = vertexLight(n);
  vec4 s1 = texelFetch(u_surfaces, surfaceTexel(u_draw.y) + ivec2(1, 0), 0);
  v_uv = a_uv + s1.yz * u_fogParams.w;
  v_slot = u_draw.y;
}
`;
}

export function meshFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform int u_pass;
in vec2 v_uv;
in vec3 v_light;
in vec2 v_fog;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}${GLSL_COLOR_PATH}void main() {
  ivec2 st = surfaceTexel(v_slot);
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  vec4 texel = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel')}  float alpha = u_pass == 0 ? 1.0 : texel.a * (1.0 - s1.x);
  if (u_pass == 1 && texel.a < s0.z) discard;
  bool additive = mod(s1.w, 2.0) >= 1.0;
  o_color = vec4(retailColor(texel.rgb, v_light, s0.w, v_fog, additive), alpha);
}
`;
}
