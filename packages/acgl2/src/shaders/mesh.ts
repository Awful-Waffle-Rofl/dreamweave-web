/**
 * `mesh` program: opaque, clip and alpha batches of static objects and buildings.
 *
 * Per-draw input is ONE `ivec2 u_draw` = (part index, surface slot). Per-pass input is `u_pass`:
 *   0 opaque  - output alpha forced to 1 (three's OPAQUE define), no alpha test
 *   1 clip    - `if (alpha < surface.alphaRef) discard` (the reference comes from the surface record, 100/255 or 200/255 like
 *               SetSurface's s_256AlphaTestRef / s_ddsAlphaTestRef; a uniform-driven branch, not a compile-time define)
 *   2 alpha   - alpha = textureAlpha * (1 - surface translucency) * (1 - part translucency), no test
 *   3 clip + alpha-to-coverage (the `foliage` effect; draw/Pipelines.ts `makeA2cPipelines`, only into a multisampled target) - pass 1's test with a SHARPENED alpha: the centred coverage
 *               ramp (common.ts GLSL_A2C_COVERAGE) is the fragment alpha, `discard` where it is 0, and the pipeline's blend is ONE / ZERO (old foliage/a2c.ts header: under alpha-to-coverage
 *               the same alpha picks the samples AND weights the blend, so retail's ONE / INV_SRC_ALPHA would add the background twice at an edge)
 * Part translucency and luminosity (A4.0) come from the part row's texel 3 (z, w); see world/PartFade.ts for the retail rules. A faded part is never in
 * pass 0 or 1: the list fill moves its subsets to the alpha pipeline.
 * Fog is skipped for additive surfaces (flags bit 0), as SetFFFogAlphaDisabled does.
 */
import { GLSL_SHADOW_FRAGMENT, GLSL_SHADOW_VERTEX } from './shadow.js';
import { GLSL_GLOW_LINEAR, GLSL_PX_FRAGMENT, GLSL_PX_FRAGMENT_LINEAR, pxLinear } from './pixelLight.js';
import { GLSL_COLOR_PATH_PX_LINEAR, GLSL_DETAIL_FRAGMENT_PX_LINEAR } from './pixelLightLinear.js';
import { bumpOn, glslBpFragment, glslBpTapBlock } from './bump.js';
import {
  GLSL_A2C_COVERAGE, GLSL_BLOCKS, GLSL_DETAIL_FRAGMENT, GLSL_DETAIL_TILING_MESH, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_FOG_COLOR_HAZE, GLSL_GLOW, GLSL_LIGHTS_BLOCK, GLSL_DETAIL_FADE, GLSL_DRAW_SLOT, GLSL_PART_FADE, GLSL_PRECISION, encodeFunc, reencode, texelSample, GLSL_VERTEX_FOG, GLSL_VERSION, multiDrawHeader, partFetch, partSwayFetch, partUvFetch, surfaceFetch, vertexLight,
  type ShaderParams,
} from './common.js';

export function meshVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${multiDrawHeader(p)}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${partFetch(p)}${p.fade ? GLSL_DRAW_SLOT : ''}${partUvFetch(p)}${p.sway ? partSwayFetch(p, false) : ''}${surfaceFetch(p)}${GLSL_VERTEX_FOG}${p.pixelLight ? '' : vertexLight('u_ambient.w', true, true) + GLSL_SHADOW_VERTEX}${GLSL_DETAIL_TILING_MESH}out vec2 v_uv;
${p.pixelLight ? 'flat out float v_dif;\n' : 'out vec3 v_light;\n'}out vec3 v_rel;
out vec3 v_nrm;
out vec2 v_fog;
flat out int v_slot;
flat out vec2 v_part;
flat out float v_dt;
out vec2 v_duv;
void main() {
  vec3 n;
  vec3 rel = partToCameraRel(a_pos, a_normal, n);
${p.sway ? '  rel += partSway(); // V5: foliage wind sway (the sway variant only; 0 unless the part carries a sway record); the shadow caster applies the same offset\n' : ''}  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fog = vertexFog(length(rel), gl_Position.w);
${p.pixelLight ? `  v_rel = rel;
  v_nrm = n;
  v_dif = partDiffuse(); // F1a: the fragment stage lights (shaders/pixelLight.ts); A4.7: the part material's diffuse scales the sun term only, not the ambient
` : `  v_sh = shadowCoord(rel, n);
  v_sunShare = sunShareD(n, partDiffuse());
  v_rel = rel;
  v_nrm = n;
  v_light = vertexLightD(n, partDiffuse()); // A4.7: the part material's diffuse scales the sun term only, not the ambient (see vertexLightD)
`}  vec4 s1 = texelFetch(u_surfaces, surfaceTexel(${p.fade ? 'drawSlot()' : 'u_draw.y'}) + ivec2(1, 0), 0);
  v_uv = a_uv + (s1.yz + partUvScroll()) * u_fogParams.w; // surface scroll plus the part's (a TextureVelocity hook's velocity), both uv/s x time; the detail UV below is the raw surface UV
  v_slot = u_draw.y;
  v_part = g_partMeta.zw; // A4.0: part translucency, part luminosity
  float dt = detailTiling();
  v_dt = dt;
  v_duv = a_uv * dt;
}
`;
}

export function meshFragment(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp sampler2DArray;
${GLSL_BLOCKS}${GLSL_LIGHTS_BLOCK}${GLSL_GLOW}${surfaceFetch(p)}${p.pixelLight ? '' : GLSL_SHADOW_FRAGMENT}uniform sampler2DArray u_tex;
uniform int u_pass;
in vec2 v_uv;
${p.pixelLight ? 'flat in float v_dif;\n' : 'in vec3 v_light;\n'}in vec3 v_rel;
in vec3 v_nrm;
in vec2 v_fog;
flat in int v_slot;
flat in vec2 v_part;
flat in float v_dt;
in vec2 v_duv;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${pxLinear(p) ? GLSL_GLOW_LINEAR : ''}${encodeFunc(p)}${GLSL_FOG_COLOR_HAZE}${pxLinear(p) ? GLSL_COLOR_PATH_PX_LINEAR : GLSL_COLOR_PATH}${GLSL_PART_FADE}${GLSL_A2C_COVERAGE}${p.fade ? GLSL_DETAIL_FADE : ''}${pxLinear(p) ? GLSL_DETAIL_FRAGMENT_PX_LINEAR : GLSL_DETAIL_FRAGMENT}${p.pixelLight ? (bumpOn(p) ? glslBpFragment(p) : pxLinear(p) ? GLSL_PX_FRAGMENT_LINEAR : GLSL_PX_FRAGMENT) : ''}void main() {
  g_hazeRel = v_rel;
${p.pixelLight ? '' : '  vec3 lit = shadedLight(v_light);\n'}  vec2 dduvx = dFdx( v_duv ), dduvy = dFdy( v_duv );
  ivec2 st = surfaceTexel(v_slot${p.fade ? ' & 16777215' : ''});
  vec4 s0 = texelFetch(u_surfaces, st, 0);
  vec4 s1 = texelFetch(u_surfaces, st + ivec2(1, 0), 0);
  vec4 texel = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel')}${bumpOn(p) ? glslBpTapBlock(p, (rgb) => texelSample(p, rgb)) : ''}  float alpha = u_pass == 0 ? 1.0 : texel.a * (1.0 - s1.x) * partAlpha(v_part.x);
  if (u_pass == 1 && texel.a < s0.z) discard;
  if (u_pass == 3 && s0.z > 0.0) { float cov = a2cCoverage(texel.a, s0.z); if (cov == 0.0) discard; alpha = cov * (1.0 - s1.x) * partAlpha(v_part.x); } // the foliage A2C clip (a zero reference, a clip-list surface that tests nothing, keeps the pass-1 result): the sharpened alpha picks the covered samples (shaders/common.ts GLSL_A2C_COVERAGE)
${p.fade ? '  if (detailFadeDiscard(v_slot)) discard; // V4 fade variant only: after the texture sample, so the implicit derivatives are taken first\n' : ''}${bumpOn(p) ? `  vec3 lit = pxSurfaceLight(gn, bn, u_ambient.w, v_dif, u_look.y, v_rel); // F1b: the light at the bumped normal (shaders/bump.ts); gn and bn come from the tap block above, before the discards
` : p.pixelLight ? `  vec3 gn = normalize(v_nrm); // F1a: one normalised normal for the sum, the shadow offset and the glow (after the discards: a clipped fragment pays nothing)
  vec3 lit = pxSurfaceLight(gn, pxShadingNormal(gn), u_ambient.w, v_dif, u_look.y, v_rel);
` : ''}  if (u_lightCount.z > 0) lit += ${pxLinear(p) ? 'glowLightLinear' : 'glowLight'}(v_rel, ${p.pixelLight ? 'gn' : 'normalize(v_nrm)'}); // the glow term (lamp / torch light, gl/Lights.ts "Glow lights"), per fragment, before retail's clamp (after the discard: a clipped fragment pays nothing)
${bumpOn(p) ? '  if (bon) lit += bpSpecular(gn, bn, v_rel, bpDisp(texel.rgb), bvar, bdf); // F1b: the specular of the sun and the glow lights, tinted by the albedo like the rest of the lit sum\n' : ''}  bool additive = mod(s1.w, 2.0) >= 1.0;
  bool additive = mod(s1.w, 2.0) >= 1.0;
  float emissive = partEmissive(s0.w, v_part.y);
  vec3 rgb;
  if (v_dt > 0.0 && u_pass != 2) rgb = retailColorDetailCeil(texel.rgb, lit, emissive, v_fog, additive, textureGrad(u_detail, v_duv, dduvx * exp2(u_sunColor.w), dduvy * exp2(u_sunColor.w)), s0.z, u_pass, u_look.y);
  else rgb = retailColorCeil(texel.rgb, lit, emissive, v_fog, additive, u_look.y);
  o_color = vec4(rgb, alpha);
}
`;
}
