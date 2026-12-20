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
 *   There is no sun: `PView::DrawCells` draws cells under `useSunlightSet(0)`. The one exception is an OBJECT's clip or alpha batch (u_pass 1 / 2), which retail
 *   delays to the alpha list and draws after DrawCells restored the sun: ambient + sun, no point light (`GLSL_CELL_DELAYED_LIGHT`). JS mirror: `cellDelayedObjectLight`.
 *
 * Part texel 3 = (blockIndex, lightSet, translucency, luminosity override):
 *   y   light set index into `Lights.u_lightSets`, -1 = none
 *   z   part translucency 0..1, multiplies the alpha of the alpha pass by (1 - z) on top of the surface's own translucency
 *   w   part luminosity: used when the surface record's own luminosity is 0 (a luminous surface wins, as in retail's RenderMeshSubset @ 0059ca10); < 0 = none
 * Per-draw input is `ivec2 u_draw` = (part index, surface slot) and `u_pass` is 0 opaque / 1 clip / 2 alpha / 3 clip with alpha-to-coverage (the `foliage` effect), exactly as `mesh`. Cell meshes are drawn
 * UNCLIPPED (retail's draw: no portal clip plane in this program or in PIPE_CELL).
 */
import {
  GLSL_A2C_COVERAGE, GLSL_BLOCKS, GLSL_DETAIL_FRAGMENT, GLSL_DETAIL_TILING_CELL, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_FOG_COLOR_HAZE, GLSL_LIGHTS_BLOCK, GLSL_DETAIL_FADE, GLSL_DRAW_SLOT, GLSL_PART_FADE, GLSL_PRECISION, GLSL_VERTEX_FOG, GLSL_VERSION, encodeFunc, multiDrawHeader, reencode, texelSample, partFetch, partUvFetch, surfaceFetch,
  type ShaderParams,
} from './common.js';
import { LIGHT_SET_OBJECT_BASE, LIGHT_SET_SIZE } from '../gl/Lights.js';
import { GLSL_PX_CLAMP, GLSL_PX_SHADING_NORMAL, pxLinear } from './pixelLight.js';
import { GLSL_COLOR_PATH_PX_LINEAR, GLSL_DETAIL_FRAGMENT_PX_LINEAR } from './pixelLightLinear.js';
import { bumpOn, glslBpCellFragment, glslBpTapBlock } from './bump.js';

/**
 * Vertex-stage light sum. `pos` is camera-relative (the light positions are too), `n` the world normal, `baked` the colour attribute.
 * Out-of-range indices (a set entry past the live light count, a set past the live set count) are ignored, so a stale part cannot read garbage.
 */
export const GLSL_CELL_AMBIENT = `vec3 cellAmbient() {
  return u_ambient.rgb * u_ambient.w;
}
`;

/**
 * The light of an OBJECT's delayed batch in a cell (its clip and alpha passes, u_pass 1 / 2): the render ambient plus the sun, no point light. Retail
 * `D3DPolyRender::DrawMesh @ 0059d4a0` hands a clip / alpha subset to `AddMeshToAlphaList @ 0059c230`, which keeps the world matrix and the material but not
 * the lights `minimize_object_lighting` picked; `FlushAlphaList @ 0059d2e0` draws it later with whatever lights are active then. `PView::DrawCells @ 005a4840`
 * ends with `useSunlightSet(1)` (the sun the only active light, `Render::useSunlightSet @ 0054d450`) and `SmartBox::RenderNormalMode @ 00453aa0` flushes the
 * list after it, so an object's leaf cards and glass in a cell take the ambient and the (frozen, in a sealed dungeon) sun, as the landscape pass's objects
 * do (`vertexLightD` in mesh: the part diffuse scales the sun term only). The cell's own structure is not delayed while the environment detail surface is set
 * (`RenderDeviceD3D::DrawEnvCell @ 0059f170` sets `curr_detail_surface`, which DrawMesh's delay test requires to be null), so it keeps `cellLight`.
 */
export const GLSL_CELL_DELAYED_LIGHT = `vec3 cellDelayedObjectLight(vec3 n, float dif) {
  return clamp(cellAmbient() * hemiTint(n) + u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * dif, 0.0, 1.0);
}
`;

export const GLSL_CELL_LIGHT = `${GLSL_CELL_AMBIENT}${GLSL_CELL_DELAYED_LIGHT}vec3 cellLight(vec3 pos, vec3 n, vec3 baked, int set, float dif) {
  // A part flagged as an OBJECT in a cell (set >= ${LIGHT_SET_OBJECT_BASE - 1}, the stabs: furniture, torches) has no baked colour (a model's vertices are white) and reads the static lights too:
  // objects light through the hardware path, which does not skip statics (config_hardware_light @ 0059ad30). Cell geometry and objects take the same ambient (cellAmbient).
  bool obj = set >= ${LIGHT_SET_OBJECT_BASE - 1};
  if (obj) set -= ${LIGHT_SET_OBJECT_BASE};
  vec3 sum = (obj ? vec3(0.0) : baked) + cellAmbient() * hemiTint(n);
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

/**
 * F1a (`pixelLight`): the cell's light sum in the FRAGMENT stage (shaders/pixelLight.ts has the switch and the rules). The same terms as `cellLight` and `cellDelayedObjectLight` above, line for line, with the
 * fragment's camera-relative position and its normalised normal in place of the vertex's, and the ceiling clamp split off into `pxClampLight` (called once, with 1.0 today: the step the linear-light work lifts).
 * `baked` is the baked static vertex colour, still a per-vertex attribute (interpolated as before: the static DAT lights burnt into the mesh at load stay where retail put them); the ambient, the part-diffuse
 * scaled dynamic lights of the part's set (up to ${LIGHT_SET_SIZE}, retail's D3D term colour * N.L / d inside the range, a hard cutoff) and the delayed object light move per fragment. At a vertex, with the vertex's own normal and
 * position, `cellLightPx` equals `cellLight` / `cellDelayedObjectLight` of the per-vertex path (tests/verify-acgl2-pixel-light.ts).
 */
export const GLSL_CELL_LIGHT_PIXEL = `${GLSL_CELL_AMBIENT}${GLSL_PX_CLAMP}${GLSL_PX_SHADING_NORMAL}vec3 cellLightSumPx(vec3 pos, vec3 n, vec3 baked, int set, float dif) {
  bool obj = set >= ${LIGHT_SET_OBJECT_BASE - 1};
  if (obj) set -= ${LIGHT_SET_OBJECT_BASE};
  vec3 sum = (obj ? vec3(0.0) : baked) + cellAmbient() * hemiTint(n);
  if (set >= 0 && set < u_lightCount.y) {
    for (int k = 0; k < ${LIGHT_SET_SIZE}; k++) {
      int idx = u_lightSets[set * 2 + (k >> 2)][k & 3];
      if (idx < 0 || idx >= u_lightCount.x) break;
      Light l = u_lights[idx];
      if (l.col.w > 0.5 && !obj) continue;
      vec3 lv = l.pos.xyz - pos;
      float d = length(lv);
      if (d >= l.pos.w || d <= 0.0) continue;
      sum += l.col.rgb * (max(0.0, dot(n, lv) / d) / d) * dif;
    }
  }
  return sum;
}
vec3 cellDelayedSumPx(vec3 n, float dif) {
  return cellAmbient() * hemiTint(n) + u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * dif;
}
vec3 cellLightPx(vec3 pos, vec3 n, vec3 baked, int lset, float dif) {
  bool delayed = u_pass != 0 && lset >= ${LIGHT_SET_OBJECT_BASE - 1};
  return pxClampLight(delayed ? cellDelayedSumPx(n, dif) : cellLightSumPx(pos, n, baked, lset, dif), 1.0);
}
`;

/**
 * `GLSL_CELL_LIGHT_PIXEL` with both Ultra keys on (shaders/pixelLight.ts "Both keys"): `cellLightPx` returns LINEAR light. Every display-domain input is decoded once and the decoded terms are added: the baked
 * static vertex colour, the hemisphere-tinted ambient, and each dynamic light's own `col * N.L / d * dif` term (the same loop, the same hard cutoff and skips as `cellLightSumPx`). The delayed object light
 * decodes its ambient and its sun term. The clamp is the same single `pxClampLight` step at the cell's ceiling (1.0 display, 1.0 linear). Needs `acSRGBToLinear` (GLSL_COLOR_FUNCS) before it.
 */
export const GLSL_CELL_LIGHT_PIXEL_LINEAR = `${GLSL_CELL_AMBIENT}${GLSL_PX_CLAMP}${GLSL_PX_SHADING_NORMAL}vec3 cellLightSumPx(vec3 pos, vec3 n, vec3 baked, int set, float dif) {
  bool obj = set >= ${LIGHT_SET_OBJECT_BASE - 1};
  if (obj) set -= ${LIGHT_SET_OBJECT_BASE};
  vec3 sum = (obj ? vec3(0.0) : acSRGBToLinear(baked)) + acSRGBToLinear(cellAmbient() * hemiTint(n));
  if (set >= 0 && set < u_lightCount.y) {
    for (int k = 0; k < ${LIGHT_SET_SIZE}; k++) {
      int idx = u_lightSets[set * 2 + (k >> 2)][k & 3];
      if (idx < 0 || idx >= u_lightCount.x) break;
      Light l = u_lights[idx];
      if (l.col.w > 0.5 && !obj) continue;
      vec3 lv = l.pos.xyz - pos;
      float d = length(lv);
      if (d >= l.pos.w || d <= 0.0) continue;
      sum += acSRGBToLinear(l.col.rgb * (max(0.0, dot(n, lv) / d) / d) * dif);
    }
  }
  return sum;
}
vec3 cellDelayedSumPx(vec3 n, float dif) {
  return acSRGBToLinear(cellAmbient() * hemiTint(n)) + acSRGBToLinear(u_sunColor.rgb * clamp(dot(n, u_sunDir.xyz), 0.0, 1.0) * dif);
}
vec3 cellLightPx(vec3 pos, vec3 n, vec3 baked, int lset, float dif) {
  bool delayed = u_pass != 0 && lset >= ${LIGHT_SET_OBJECT_BASE - 1};
  return pxClampLight(delayed ? cellDelayedSumPx(n, dif) : cellLightSumPx(pos, n, baked, lset, dif), 1.0);
}
`;

export function cellVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
layout(location = 3) in vec4 a_color;
${GLSL_BLOCKS}${p.pixelLight ? '' : GLSL_LIGHTS_BLOCK}${partFetch(p)}${p.fade ? GLSL_DRAW_SLOT : ''}${partUvFetch(p)}${surfaceFetch(p)}${GLSL_VERTEX_FOG}${p.pixelLight ? '' : GLSL_CELL_LIGHT}${GLSL_DETAIL_TILING_CELL}uniform int u_pass;
out vec2 v_uv;
${p.pixelLight ? 'out vec3 v_nrm;\nout vec3 v_baked;\nflat out int v_lset;\nflat out float v_dif;\n' : 'out vec3 v_light;\n'}out vec3 v_rel;
out vec2 v_fog;
flat out int v_slot;
flat out vec2 v_part;
flat out float v_dt;
out vec2 v_duv;
void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fog = vertexFog(length(rel), gl_Position.w);
  v_rel = rel; // the haze tint's view ray (GLSL_FOG_COLOR_HAZE)
  int lset = int(floor(g_partMeta.y + 0.5));
${p.pixelLight ? `  v_nrm = n; // F1a: the fragment stage sums the light (GLSL_CELL_LIGHT_PIXEL); the baked colour stays a vertex attribute
  v_baked = a_color.rgb;
  v_lset = lset;
  v_dif = partDiffuse();
` : `  // An object's clip / alpha batch is drawn from retail's delayed list under the sun set (GLSL_CELL_DELAYED_LIGHT); everything else takes its light set. A4.7 part diffuse.
  v_light = (u_pass != 0 && lset >= ${LIGHT_SET_OBJECT_BASE - 1}) ? cellDelayedObjectLight(n, partDiffuse()) : cellLight(rel, n, a_color.rgb, lset, partDiffuse());
`}  vec4 s1 = texelFetch(u_surfaces, surfaceTexel(${p.fade ? 'drawSlot()' : 'u_draw.y'}) + ivec2(1, 0), 0);
  v_uv = a_uv + (s1.yz + partUvScroll()) * u_fogParams.w; // surface scroll plus the part's (a TextureVelocity hook's velocity), both uv/s x time
  v_slot = u_draw.y;
  v_part = g_partMeta.zw;
  float dt = detailTiling();
  v_dt = dt;
  v_duv = a_uv * dt;
}
`;
}

export function cellFragment(p: ShaderParams): string {
  const litVar = p.pixelLight ? 'cellLit' : 'v_light'; // F1a: the fragment's own light sum, or the interpolated vertex light
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${p.pixelLight ? GLSL_LIGHTS_BLOCK : ''}${surfaceFetch(p)}uniform sampler2DArray u_tex;
uniform int u_pass;
in vec2 v_uv;
${p.pixelLight ? 'in vec3 v_nrm;\nin vec3 v_baked;\nflat in int v_lset;\nflat in float v_dif;\n' : 'in vec3 v_light;\n'}in vec3 v_rel;
in vec2 v_fog;
flat in int v_slot;
flat in vec2 v_part;
flat in float v_dt;
in vec2 v_duv;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}${GLSL_FOG_COLOR_HAZE}${pxLinear(p) ? GLSL_COLOR_PATH_PX_LINEAR : GLSL_COLOR_PATH}${GLSL_PART_FADE}${GLSL_A2C_COVERAGE}${p.fade ? GLSL_DETAIL_FADE : ''}${pxLinear(p) ? GLSL_DETAIL_FRAGMENT_PX_LINEAR : GLSL_DETAIL_FRAGMENT}${p.pixelLight ? (pxLinear(p) ? GLSL_CELL_LIGHT_PIXEL_LINEAR : GLSL_CELL_LIGHT_PIXEL) : ''}${bumpOn(p) ? glslBpCellFragment(p) : ''}void main() {
  g_hazeRel = v_rel;
  vec2 dduvx = dFdx( v_duv ), dduvy = dFdy( v_duv );
  ivec2 st = surfaceTexel(v_slot${p.fade ? ' & 16777215' : ''});
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  vec4 texel = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel')}${bumpOn(p) ? glslBpTapBlock(p, (rgb) => texelSample(p, rgb)) : ''}  float alpha = u_pass == 0 ? 1.0 : texel.a * (1.0 - s1.x) * partAlpha(v_part.x);
  if (u_pass == 1 && texel.a < s0.z) discard;
  if (u_pass == 3 && s0.z > 0.0) { float cov = a2cCoverage(texel.a, s0.z); if (cov == 0.0) discard; alpha = cov * (1.0 - s1.x) * partAlpha(v_part.x); } // the foliage A2C clip (a zero reference, a clip-list surface that tests nothing, keeps the pass-1 result): the sharpened alpha picks the covered samples (shaders/common.ts GLSL_A2C_COVERAGE)
${p.fade ? '  if (detailFadeDiscard(v_slot)) discard; // V4 fade variant only: after the texture sample, so the implicit derivatives are taken first\n' : ''}  bool additive = mod(s1.w, 2.0) >= 1.0;
  float emissive = partEmissive(s0.w, v_part.y); // A4.0: the surface's own luminosity wins when above 0 (RenderMeshSubset @ 0059ca10), else the part's
${bumpOn(p) ? `  vec3 cellLit = cellLightPx(v_rel, bn, v_baked, v_lset, v_dif); // F1b: the light at the bumped normal (shaders/bump.ts); gn and bn come from the tap block above
  if (bon) cellLit += bpCellSpecular(gn, bn, v_rel, bpDisp(texel.rgb), bvar, bdf, v_lset, v_dif); // the specular of the part's dynamic lights, tinted by the albedo like the rest of the sum
` : p.pixelLight ? `  vec3 gn = normalize(v_nrm); // F1a: the cell's light at this fragment (after the discards: a clipped fragment pays nothing)
  vec3 cellLit = cellLightPx(v_rel, pxShadingNormal(gn), v_baked, v_lset, v_dif);
` : ''}  vec3 rgb;
  if (v_dt > 0.0 && u_pass != 2) rgb = retailColorDetail(texel.rgb, ${litVar}, emissive, v_fog, additive, textureGrad(u_detail, v_duv, dduvx * exp2(u_sunColor.w), dduvy * exp2(u_sunColor.w)), s0.z, u_pass);
  else rgb = retailColor(texel.rgb, ${litVar}, emissive, v_fog, additive);
  o_color = vec4(rgb, alpha);
}
`;
}
