/**
 * `land` program: terrain, drawn per block. `u_draw` = (block index, surface slot): the block index selects Blocks.offset[]
 * (vertices are block-local, so the draw needs no part matrix), the slot selects the base texture's surface record.
 *
 * Lighting is CLandBlockStruct::calc_lighting's sum, per vertex: clamp01(sun * max(0, N.L) + ambient * level) with the
 * ambient scale fixed at 1 (RetailLighting 'landscape' kind), the same colour path as `mesh`.
 *
 * TODO(M1-5): terrain layer compositing. Only the base texture is sampled here (array layer from the surface record, uv
 * from the vertex). The per-cell road/terrain-type blend layers (retail's overlay and alpha-map passes, the renderer's
 * TerrainRenderer / overlayArray) are the world model's job and plug in at `// M1-5 LAYERS` below.
 */
import {
  GLSL_BLOCKS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_PRECISION, GLSL_VERSION, surfaceFetch, vertexLight, type ShaderParams,
} from './common.js';

export function landVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}uniform ivec2 u_draw;
${surfaceFetch(p)}${vertexLight('1.0')}out vec2 v_uv;
out vec3 v_light;
out float v_fogDepth;
flat out int v_slot;
void main() {
  vec3 rel = a_pos + u_blockOffset[u_draw.x].xyz;
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fogDepth = gl_Position.w;
  v_light = vertexLight(normalize(a_normal));
  v_uv = a_uv;
  v_slot = u_draw.y;
}
`;
}

export function landFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}
${GLSL_BLOCKS}${surfaceFetch(p)}uniform sampler2DArray u_tex;
in vec2 v_uv;
in vec3 v_light;
in float v_fogDepth;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${GLSL_COLOR_PATH}void main() {
  ivec2 st = surfaceTexel(v_slot);
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 texel = texture(u_tex, vec3(v_uv, s0.y));
  // M1-5 LAYERS: composite the cell's overlay / road layers over \`texel\` here.
  o_color = vec4(retailColor(texel.rgb, v_light, s0.w, v_fogDepth, false), 1.0);
}
`;
}
