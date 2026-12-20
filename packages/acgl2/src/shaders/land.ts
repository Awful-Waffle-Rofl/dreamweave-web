/**
 * `land` program: terrain, drawn per block. `u_draw.x` = block index: it selects the block's texel in the block-offset texture (vertices are
 * block-local, so the draw needs no part matrix) and its 128-texel span in the cell-layer texture (8 blocks per row). The offset texel's w =
 * the block's cells per side (8, 4, 2, 1).
 *
 * Lighting is CLandBlockStruct::calc_lighting's sum, per vertex: clamp01(sun * max(0, N.L) + ambient * level) with the ambient scale
 * fixed at 1 (RetailLighting 'landscape' kind), the same colour path as `mesh`.
 *
 * A block whose block-offset w is 0 (packed without cell layers) takes the legacy path: the surface record named by u_draw.y, plain uv.
 *
 * ---- Terrain layers (retail's TexMerge, done per fragment) -----------------------------------------------------------------
 * The fragment finds its cell from the block-local position, reads that cell's two RGBA32UI texels (world-geom terrainLayers.ts
 * `packCellLayers`, with each 16-bit texture id replaced by array layer + 1 by `World`: 0 = none) and composites in the order the
 * three.js path draws its overlays (OverlayMergePool ranks): base terrain, blend slots 0..2 (alpha = 1 - alphaMap.a), then the
 * opaque full-road texture OR road slots 0..1. The terrain texture is read straight (one cell per uv, row 0 = the cell's north edge,
 * cropped to the top-left quarter on a reduced block: retail's merged cell is base_tex_size / 4 there) and ONLY the alpha map is
 * rotated (TexMerge::MergeTexture), by the bilinear map `cellAlphaUVs` tabulates. The composite is lit and fogged once (the three.js path
 * lights and fogs each overlay on its own and blends the results: the same value when the light is the same, which it is up to the
 * per-quad normal three recomputes for an overlay). Gradients come from the continuous block-local position, so mip selection has no seam at a cell edge.
 */
import { CELL_BLOCKS_PER_ROW, CELL_BLOCKS_PER_ROW_LOG2, CELL_TEXELS_PER_BLOCK } from '../gl/Capabilities.js';
import { GLSL_SHADOW_FRAGMENT, GLSL_SHADOW_VERTEX } from './shadow.js';
import { GLSL_GLOW_LINEAR, GLSL_PX_FRAGMENT, GLSL_PX_FRAGMENT_LINEAR, pxLinear } from './pixelLight.js';
import { GLSL_COLOR_PATH_PX_LINEAR } from './pixelLightLinear.js';
import { bumpOnLand, glslBpFragment, glslBpLandBlock } from './bump.js';
import { GLSL_WATER_FRAGMENT, GLSL_WATER_FRAGMENT_L2 } from './water.js';
import {
  GLSL_BLOCKS, GLSL_BLOCK_OFFSETS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_FOG_COLOR_HAZE, GLSL_GLOW, GLSL_LIGHTS_BLOCK, encodeFunc, reencode, texelSample, GLSL_PRECISION, GLSL_VERTEX_FOG, GLSL_VERSION, surfaceFetch, vertexLight, type ShaderParams,
} from './common.js';

export function landVertex(p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${GLSL_BLOCK_OFFSETS}uniform ivec2 u_draw;
${GLSL_VERTEX_FOG}${p.pixelLight ? '' : vertexLight('1.0', true, true) + GLSL_SHADOW_VERTEX}out vec2 v_local;
out vec2 v_uv;
${p.pixelLight ? '' : 'out vec3 v_light;\n'}out vec3 v_rel;
out vec3 v_nrm;
out vec2 v_fog;
flat out int v_block;
flat out int v_side;
flat out int v_slot;
void main() {
  // Instanced like the mesh programs: a coalesced run of blocks reads block u_draw.x + gl_InstanceID.
  int blk = u_draw.x + gl_InstanceID;
  vec4 bo = blockOffset(blk);
  vec3 rel = a_pos + bo.xyz;
  gl_Position = u_viewProj * vec4(rel, 1.0);
  v_fog = vertexFog(length(rel), gl_Position.w);
${p.pixelLight ? '' : `  v_sh = shadowCoord(rel, normalize(a_normal));
  v_sunShare = sunShareD(normalize(a_normal), 1.0);
  v_light = vertexLight(normalize(a_normal));
`}  v_rel = rel;
  v_nrm = a_normal;
  v_local = a_pos.xz;
  v_uv = a_uv;
  v_block = blk;
  v_side = int(bo.w + 0.5);
  v_slot = u_draw.y;
}
`;
}

export function landFragment(p: ShaderParams): string {
  // The water variant (ShaderParams.water, Enhanced water level 1) adds the Water block, a per-fragment water state and a layer sampler that drifts the water layers' sample point,
  // and tints the lit colour toward the sky before the fog (shaders/water.ts). Every piece is the empty string for the plain program, whose text is unchanged.
  const w = p.water === true;
  const w2 = w && p.waterLevel2 === true; // level 2 (E12): the Water block grows, water layers depth-tint, the composite is shaded by retailColorWater2
  const wDecl = w ? (w2 ? GLSL_WATER_FRAGMENT_L2 : GLSL_WATER_FRAGMENT) : '';
  const wPre = w ? `  uint baseType = h & 31u;
  uint bTypes = t0.w >> 16;
  bool anyWater = dwWaIsWater(baseType);
  for (int i = 0; i < 3; i++) if (((h >> uint(6 + i)) & 1u) == 1u && dwWaIsWater((bTypes >> uint(5 * i)) & 31u)) anyWater = true;
  if (anyWater) dwWaPrepare(v_rel, crop);
  float wW = dwWaIsWater(baseType) ? 1.0 : 0.0;
` : '';
  const baseSample = w ? 'waLayer(baseL, baseType, ab, gx, gy, crop)' : 'terrainTexel(baseL, ab, gx, gy, crop)';
  const blendSample = w ? 'waLayer(bTex[i], (bTypes >> uint(5 * i)) & 31u, ab, gx, gy, crop)' : 'terrainTexel(bTex[i], ab, gx, gy, crop)';
  const wBlend = w ? '    wW = mix(wW, dwWaIsWater((bTypes >> uint(5 * i)) & 31u) ? 1.0 : 0.0, a);\n' : '';
  const wRoadFull = w ? '      wW = 0.0;\n' : '';
  const wRoad = w ? '        wW = mix(wW, 0.0, a);\n' : '';
  // F1a: under `pixelLight` the lit sum is the fragment's own (`pxLit`, computed at the top of main); otherwise the interpolated vertex light through the shadow receiver, exactly as before.
  const lit = p.pixelLight ? 'pxLit' : 'shadedLight(v_light)';
  const bp = bumpOnLand(p); // F1b: bump from the composited albedo and the specular (shaders/bump.ts); never on the water variants
  const pxLin = pxLinear(p); // both keys: the lit sum and the glow are LINEAR light (shaders/pixelLightLinear.ts)
  const finalColor = w2 ? `retailColorWater2(texel.rgb, ${lit} + glow, v_fog, v_rel, wW, v_side == 8)` : w ? `retailColorWater(texel.rgb, ${lit} + glow, v_fog, v_rel, wW)` : `retailColorCeil(texel.rgb, ${lit} + glow, 0.0, v_fog, false, u_look.y)`;
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp usampler2D;
${GLSL_BLOCKS}${GLSL_LIGHTS_BLOCK}${GLSL_GLOW}${surfaceFetch(p)}${p.pixelLight ? '' : GLSL_SHADOW_FRAGMENT}uniform sampler2DArray u_tex;
uniform sampler2DArray u_terr;
uniform sampler2DArray u_alpha;
uniform usampler2D u_cells;
in vec2 v_local;
in vec2 v_uv;
${p.pixelLight ? '' : 'in vec3 v_light;\n'}in vec3 v_rel;
in vec3 v_nrm;
in vec2 v_fog;
flat in int v_block;
flat in int v_side;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${pxLinear(p) ? GLSL_GLOW_LINEAR : ''}${encodeFunc(p)}${GLSL_FOG_COLOR_HAZE}${pxLin ? GLSL_COLOR_PATH_PX_LINEAR : GLSL_COLOR_PATH}${p.pixelLight ? (bp ? glslBpFragment(p) : pxLin ? GLSL_PX_FRAGMENT_LINEAR : GLSL_PX_FRAGMENT) : ''}
// CLandBlockStruct::land_uvs and the SW/SE/NW corner tables of cellAlphaUVs, per rotation.
const vec2 LAND_UV[4] = vec2[4](vec2(0.0, 1.0), vec2(1.0, 1.0), vec2(1.0, 0.0), vec2(0.0, 0.0));
const int SW_C[4] = int[4](0, 3, 2, 1);
const int SE_C[4] = int[4](1, 0, 3, 2);
const int NW_C[4] = int[4](3, 2, 1, 0);

// The sampler LOD bias (Frame.sunColor.w) on a textureGrad sample: scaling both gradients by 2^bias moves the LOD by bias. Retail sets it on all 16 sampler
// stages (RenderDeviceD3D::BeginScene @ 0059fc80), the terrain's alpha-map stage included.
float lodScale() { return exp2(u_sunColor.w); }
vec3 terrainTexel(uint layerPlus1, vec2 ab, vec2 gx, vec2 gy, float crop) {
  return ${texelSample(p, 'textureGrad(u_terr, vec3(vec2(ab.x, 1.0 - ab.y) * crop, float(layerPlus1) - 1.0), gx * crop * lodScale(), gy * crop * lodScale()).rgb')};
}
// Opacity of an overlay: the alpha map's alpha channel inverted (TexMerge alpha 0 = overlay here).
float overlayOpacity(uint layerPlus1, int rot, vec2 ab, vec2 dpx, vec2 dpy) {
  vec2 psw = LAND_UV[SW_C[rot]], pse = LAND_UV[SE_C[rot]], pnw = LAND_UV[NW_C[rot]];
  vec2 e = pse - psw, n = pnw - psw;
  vec2 uv = psw + e * ab.x + n * ab.y;
  vec2 gx = e * dpx.x + n * dpx.y;
  vec2 gy = e * dpy.x + n * dpy.y;
  return 1.0 - textureGrad(u_alpha, vec3(uv, float(layerPlus1) - 1.0), gx * lodScale(), gy * lodScale()).a; // the alpha map's sampler stage takes the bias too (retail sets all 16)
}
${wDecl}void main() {
  g_hazeRel = v_rel; // the haze tint's view ray (GLSL_FOG_COLOR_HAZE)
  // The glow term (lamp / torch light, gl/Lights.ts "Glow lights"): per fragment, added to the vertex light before retail's clamp. Zero lights: the loop is not entered.
${bp ? `  vec3 gn = normalize(v_nrm); // F1a: one normalised normal for the sum, the shadow offset and the glow (shaders/pixelLight.ts); F1b: the light itself is summed after the composite, at the bumped normal
` : p.pixelLight ? `  vec3 gn = normalize(v_nrm); // F1a: one normalised normal for the sum, the shadow offset and the glow (shaders/pixelLight.ts)
  vec3 pxLit = pxSurfaceLight(gn, pxShadingNormal(gn), 1.0, 1.0, u_look.y, v_rel);
` : ''}  vec3 glow = vec3(0.0);
  if (u_lightCount.z > 0) glow = ${pxLin ? 'glowLightLinear' : 'glowLight'}(v_rel, ${p.pixelLight ? 'gn' : 'normalize(v_nrm)'});
  if (v_side == 0) {
    // A block packed without cell layers (block-offset w = 0): the base texture of the surface record in u_draw.y, plain uv.
    ivec2 st = surfaceTexel(v_slot);
    vec4 s0 = texelFetch(u_surfaces, st, 0);
    vec4 texel0 = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel0')}${bp ? '    vec3 pxLit = pxSurfaceLight(gn, gn, 1.0, 1.0, u_look.y, v_rel); // F1b: a block without cell layers takes the geometric normal (no composite to read a relief from)\n' : ''}    o_color = vec4(retailColorCeil(texel0.rgb, ${lit} + glow, s0.w, v_fog, false, u_look.y), 1.0);
    return;
  }
  float side = float(v_side);
  float cs = 192.0 / side;
  vec2 p = v_local / cs;
  ivec2 ci = clamp(ivec2(floor(p)), ivec2(0), ivec2(v_side - 1));
  vec2 ab = clamp(p - vec2(ci), 0.0, 1.0);
  // Gradients of (east, north) cell fractions, continuous across cells.
  vec2 dpx = dFdx(p), dpy = dFdy(p);
  vec2 gx = vec2(dpx.x, -dpx.y), gy = vec2(dpy.x, -dpy.y);
  // Terrain texture coordinates per cell: the Frame's landTexScale (retail's merged cell size / 512: 2 at the default Very High, 1 at Medium).
  float crop = (v_side < 8 ? 0.25 : 1.0) * u_sunDir.w;
  int cell = ci.x * v_side + ci.y;
  int cellRowX = (v_block & ${CELL_BLOCKS_PER_ROW - 1}) * ${CELL_TEXELS_PER_BLOCK};
  uvec4 t0 = texelFetch(u_cells, ivec2(cellRowX + cell * 2, v_block >> ${CELL_BLOCKS_PER_ROW_LOG2}), 0);
  uvec4 t1 = texelFetch(u_cells, ivec2(cellRowX + cell * 2 + 1, v_block >> ${CELL_BLOCKS_PER_ROW_LOG2}), 0);
  uint h = t0.x;
${wPre}  uint baseL = t0.w & 0xffffu;
  vec3 c = baseL > 0u ? ${baseSample} : vec3(0.5);
  uint bTex[3] = uint[3](t0.y & 0xffffu, t0.y >> 16, t0.z & 0xffffu);
  uint bAlpha[3] = uint[3](t1.x & 0xffffu, t1.x >> 16, t1.y & 0xffffu);
  for (int i = 0; i < 3; i++) {
    if (((h >> uint(6 + i)) & 1u) == 0u || bTex[i] == 0u || bAlpha[i] == 0u) continue;
    int rot = int((h >> uint(12 + 2 * i)) & 3u);
    float a = overlayOpacity(bAlpha[i], rot, ab, dpx, dpy);
    c = mix(c, ${blendSample}, a);
${wBlend}  }
  uint roadL = t0.z >> 16;
  if (roadL > 0u) {
    if (((h >> 5u) & 1u) == 1u) {
      c = terrainTexel(roadL, ab, gx, gy, crop);
${wRoadFull}    } else {
      uint rAlpha[2] = uint[2](t1.y >> 16, t1.z & 0xffffu);
      for (int i = 0; i < 2; i++) {
        if (((h >> uint(9 + i)) & 1u) == 0u || rAlpha[i] == 0u) continue;
        int rot = int((h >> uint(18 + 2 * i)) & 3u);
        float a = overlayOpacity(rAlpha[i], rot, ab, dpx, dpy);
        c = mix(c, terrainTexel(roadL, ab, gx, gy, crop), a);
${wRoad}      }
    }
  }
${bp ? glslBpLandBlock(p) : ''}  vec4 texel = vec4(c, 1.0);
  o_color = vec4(${finalColor}, 1.0);
}
`;
}
