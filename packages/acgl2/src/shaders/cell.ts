/**
 * `cell` program: env-cell geometry (and anything else lit the way retail lights a cell), drawn per part like `mesh`.
 *
 * Colour: `texel * clamp(bakedVertexColour + ambient + dynamicPointLights + emissive)`, evaluated PER VERTEX for the first three (Gouraud, as the
 * fixed-function pipeline does) and per fragment for the surface's emissive term, exactly like `mesh`'s luminosity:
 *   - baked      vertex attribute 3 (RGBA8 normalised), the static DAT lights retail burns into the cell mesh at load
 *                (`D3DPolyRender::SetStaticLightingVertexColors` @ 0059cfe0, fed to the pipeline as the EMISSIVE colour source);
 *                the baking is CPU work done once per cell, not this program's.
 *   - ambient    Frame.ambient.rgb * Frame.ambient.w, for cell geometry AND for the objects in a cell. Retail has ONE render ambient besides the landscape's
 *                own per-vertex lighting: `Render::world_lights.ambient_color`, written only by `SmartBox::SetWorldAmbientLight` @ 004530a0 and fed to the
 *                device by `PrimD3DRender::UpdateLightsInternal` (ambient * `ambientBoostFactor` 1.0, `SetFFAmbientColor32`). Outdoors and in a SeenOutside cell
 *                `LScape::set_landscape_lighting` @ 005054d0 passes it `|sunlight| * 0.2 + ambient_level` (= `LScape::calc_object_light` @ 00455730) times the
 *                ambient colour, so a SeenOutside cell's walls carry the OBJECT-scaled ambient, not the landscape's. Underground the host sets Frame.ambient to the
 *                dungeon ambient (white 0.2, `DUNGEON_LIGHT_MINIMUM`) and w to 1, so the product is the sealed value.
 *   - dynamic    the hardware term of `PrimD3DRender::config_hardware_light` @ 0059ad30, for every DYNAMIC light of the part's light set
 *                (part texel 3, y): `colour * intensity * max(0, N.L) / d` for d < falloff * 1.5, nothing beyond. Static lights in the set are
 *                SKIPPED here (they are already in the baked colour; `Render::minimize_envcell_lighting` @ 0054c170 enables dynamic lights only).
 *                Set -1 = no lights. JS mirror: `cellLightMirror.ts`, pinned against `@ac/world-geom` lightingMath by a golden test.
 *   There is no sun: `PView::DrawCells` draws cells under `useSunlightSet(0)`.
 *
 * Part texel 3 = (blockIndex, lightSet, translucency, luminosity override):
 *   y   light set index into `Lights.u_lightSets`, -1 = none
 *   z   part translucency 0..1, multiplies the alpha of the alpha pass by (1 - z) on top of the surface's own translucency
 *   w   part luminosity: used when the surface record's own luminosity is 0 (a luminous surface wins, as in retail's RenderMeshSubset @ 0059ca10); < 0 = none
 * Per-draw input is `ivec2 u_draw` = (part index, surface slot) and `u_pass` is 0 opaque / 1 clip / 2 alpha, exactly as `mesh`. Cell meshes are drawn
 * UNCLIPPED (retail's draw: no portal clip plane in this program or in PIPE_CELL).
 */
import {
  GLSL_BLOCKS, GLSL_DETAIL_FRAGMENT, GLSL_DETAIL_TILING_CELL, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_LIGHTS_BLOCK, GLSL_PART_FADE, GLSL_PRECISION, GLSL_VERTEX_FOG, GLSL_VERSION, encodeFunc, multiDrawHeader, reencode, partFetch, surfaceFetch,
  type ShaderParams,
} from './common.js';
import { LIGHT_SET_OBJECT_BASE, LIGHT_SET_SIZE } from '../gl/Lights.js';

/**
 * Vertex-stage light sum. `pos` is camera-relative (the light positions are too), `n` the world normal, `baked` the colour attribute.
 * Out-of-range indices (a set entry past the live light count, a set past the live set count) are ignored, so a stale part cannot read garbage.
 */
export const GLSL_CELL_AMBIENT = `vec3 cellAmbient() {
  return u_ambient.rgb * u_ambient.w;
}
`;

export const GLSL_CELL_LIGHT = `${GLSL_CELL_AMBIENT}vec3 cellLight(vec3 pos, vec3 n, vec3 baked, int set, float dif) {
  // A part flagged as an OBJECT in a cell (set >= ${LIGHT_SET_OBJECT_BASE - 1}, the stabs: furniture, torches) has no baked colour (a model's vertices are white) and reads the static lights too:
  // objects light through the hardware path, which does not skip statics (config_hardware_light @ 0059ad30). Cell geometry and objects take the same ambient (cellAmbient).
  bool obj = set >= ${LIGHT_SET_OBJECT_BASE - 1};
  if (obj) set -= ${LIGHT_SET_OBJECT_BASE};
  vec3 sum = (obj ? vec3(0.0) : baked) + cellAmbient();
  if (set >= 0 && set < u_lightCount.y) {
    for (int k = 0; k < ${LIGHT_SET_SIZE}; k++) {
      int idx = u_lightSets[set * 2 + (k >> 2)][k & 3];
      if (idx < 0 || idx >= u_lightCount.x) break;
      Light l = u_lights[idx];
      if (l.col.w > 0.5 && !obj) continue;
      vec3 lv = l.pos.xyz - pos;
      float d = length(lv);
      if (d >= l.pos.w || d <= 0.0) continue;
      sum += l.col.rgb * (max(0.0, dot(n, lv) / d) / d) * dif; // dif: the part material diffuse (A4.7), light terms only
    }
  }
  return clamp(sum, 0.0, 1.0);
}
`;

export function cellVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
layout(location = 3) in vec4 a_color;
${GLSL_BLOCKS}${GLSL_LIGHTS_BLOCK}${partFetch(p)}${surfaceFetch(p)}${GLSL_VERTEX_FOG}${GLSL_CELL_LIGHT}${GLSL_DETAIL_TILING_CELL}out vec2 v_uv;
out vec3 v_light;
out vec2 v_fog;
flat out int v_slot;
flat out vec2 v_part;
flat out float v_dt;
out vec2 v_duv;
void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fog = vertexFog(gl_Position.w);
  v_light = cellLight(rel, n, a_color.rgb, int(floor(g_partMeta.y + 0.5)), partDiffuse()); // A4.7 part diffuse
  vec4 s1 = texelFetch(u_surfaces, surfaceTexel(u_draw.y) + ivec2(1, 0), 0);
  v_uv = a_uv + s1.yz * u_fogParams.w;
  v_slot = u_draw.y;
  v_part = g_partMeta.zw;
  float dt = detailTiling();
  v_dt = dt;
  v_duv = a_uv * dt;
}
`;
}

export function cellFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform int u_pass;
in vec2 v_uv;
in vec3 v_light;
in vec2 v_fog;
flat in int v_slot;
flat in vec2 v_part;
flat in float v_dt;
in vec2 v_duv;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}${GLSL_COLOR_PATH}${GLSL_PART_FADE}${GLSL_DETAIL_FRAGMENT}void main() {
  vec2 dduvx = dFdx( v_duv ), dduvy = dFdy( v_duv );
  ivec2 st = surfaceTexel(v_slot);
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  vec4 texel = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel')}  float alpha = u_pass == 0 ? 1.0 : texel.a * (1.0 - s1.x) * partAlpha(v_part.x);
  if (u_pass == 1 && texel.a < s0.z) discard;
  bool additive = mod(s1.w, 2.0) >= 1.0;
  float emissive = partEmissive(s0.w, v_part.y); // A4.0: the surface's own luminosity wins when above 0 (RenderMeshSubset @ 0059ca10), else the part's
  vec3 rgb;
  if (v_dt > 0.0 && u_pass != 2) rgb = retailColorDetail(texel.rgb, v_light, emissive, v_fog, additive, textureGrad(u_detail, v_duv, dduvx * exp2(u_sunColor.w), dduvy * exp2(u_sunColor.w)), s0.z, u_pass);
  else rgb = retailColor(texel.rgb, v_light, emissive, v_fog, additive);
  o_color = vec4(rgb, alpha);
}
`;
}
