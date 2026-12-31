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
import { GLSL_WATER_FRAGMENT, GLSL_WATER_FRAGMENT_L2 } from './water.js';
import {
  GLSL_BLOCKS, GLSL_BLOCK_OFFSETS, GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_FOG_COLOR_HAZE, GLSL_GLOW, GLSL_LIGHTS_BLOCK, encodeFunc, reencode, texelSample, GLSL_PRECISION, GLSL_VERTEX_FOG, GLSL_FRAGMENT_FOG, GLSL_VERSION, surfaceFetch, vertexLight, type ShaderParams,
} from './common.js';

/**
 * CLandBlockStruct::land_uvs and the SW/SE/NW corner tables of cellAlphaUVs, per rotation: the alpha-map corner tables of the layer composite. Shared by the `land` fragment (here) and the passive grass's ground read
 * (shaders/grassGround.ts), which evaluates the same overlay opacities, so the two cannot drift apart. Ends with a newline, like the lines it replaced.
 */
export const GLSL_LAND_ALPHA_CORNERS = `// CLandBlockStruct::land_uvs and the SW/SE/NW corner tables of cellAlphaUVs, per rotation.
const vec2 LAND_UV[4] = vec2[4](vec2(0.0, 1.0), vec2(1.0, 1.0), vec2(1.0, 0.0), vec2(0.0, 0.0));
const int SW_C[4] = int[4](0, 3, 2, 1);
const int SE_C[4] = int[4](1, 0, 3, 2);
const int NW_C[4] = int[4](3, 2, 1, 0);
`;

/**
 * The cell-layer decode and the overlay alpha-map frame of the layer composite, shared by the `land` fragment and the passive grass's ground read (shaders/grassGround.ts): one GLSL source for "which overlays
 * does this cell use, with which rotation and which alpha-map layer", so the grass cannot place blades by a different reading of the cell than the land draws. The packing is world-geom terrainLayers.ts
 * `packCellLayers` (two RGBA32UI texels per cell, t0 and t1; header h = t0.x): header bits 5 roadFull, 6-8 overlay used, 9-10 road layer used, 12-17 overlay rotations (2 bits each), 18-21 road rotations;
 * t0.y / t0.z the overlay texture layers (+1, 0 = none), t0.z high half the road texture layer, t0.w the base layer (low half) and the three overlay terrain types (high half, 5 bits each); t1.x, t1.y low
 * half, the overlay alpha-map layers (+1), t1.y high half and t1.z low half the road alpha-map layers. Rotation `rot` of an alpha map: `landOverlayFrame` returns the map coordinate of the cell's SW corner
 * and the map-space axes of east and north, so the coordinate of cell fraction ab is `psw + e * ab.x + n * ab.y`.
 */
export const GLSL_LAND_LAYER_DECODE = `bool landBlendUsed(uint h, int i) { return ((h >> uint(6 + i)) & 1u) == 1u; }
int landBlendRot(uint h, int i) { return int((h >> uint(12 + 2 * i)) & 3u); }
bool landRoadFull(uint h) { return ((h >> 5u) & 1u) == 1u; }
bool landRoadUsed(uint h, int i) { return ((h >> uint(9 + i)) & 1u) == 1u; }
int landRoadRot(uint h, int i) { return int((h >> uint(18 + 2 * i)) & 3u); }
uint landBlendTex(uvec4 t0, int i) { return i == 0 ? (t0.y & 0xffffu) : i == 1 ? (t0.y >> 16) : (t0.z & 0xffffu); }
uint landBlendAlpha(uvec4 t1, int i) { return i == 0 ? (t1.x & 0xffffu) : i == 1 ? (t1.x >> 16) : (t1.y & 0xffffu); }
uint landRoadAlpha(uvec4 t1, int i) { return i == 0 ? (t1.y >> 16) : (t1.z & 0xffffu); }
uint landBlendType(uvec4 t0, int i) { return (t0.w >> uint(16 + 5 * i)) & 31u; }
void landOverlayFrame(int rot, out vec2 psw, out vec2 e, out vec2 n) {
  psw = LAND_UV[SW_C[rot]];
  e = LAND_UV[SE_C[rot]] - psw;
  n = LAND_UV[NW_C[rot]] - psw;
}
`;

export function landVertex(_p: ShaderParams): string {
  return `${GLSL_VERSION}${GLSL_PRECISION}invariant gl_Position;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
${GLSL_BLOCKS}${GLSL_BLOCK_OFFSETS}uniform ivec2 u_draw;
${GLSL_VERTEX_FOG}${vertexLight('1.0', true, true)}${GLSL_SHADOW_VERTEX}out vec2 v_local;
out vec2 v_uv;
out vec3 v_light;
out vec3 v_rel;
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
  v_fog = vertexFog(length(rel), gl_Position.w); v_fogRel = vec4(rel, 1.0);
  v_sh = shadowCoord(rel, normalize(a_normal));
  v_sunShare = sunShareD(normalize(a_normal), 1.0);
  v_light = vertexLight(normalize(a_normal));
  v_rel = rel;
  v_nrm = a_normal;
  v_local = a_pos.xz;
  v_uv = a_uv;
  v_block = blk;
  v_side = int(bo.w + 0.5);
  v_slot = u_draw.y;
}
`;
}

/** Metres from the character over which the ground fades from its small texture to the broad one (landTexScale negative): over by where the texture size steps with reduced blocks, 3 blocks out. */
export const LAND_BROAD_FADE_M = [250, 500] as const;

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
  if (anyWater) dwWaPrepare(v_rel, crop, side);
  float wW = dwWaIsWater(baseType) ? 1.0 : 0.0;
` : '';
  const baseSample = w ? 'waLayer(baseL, baseType, ab, gx, gy, crop)' : 'groundTexel(baseL, ab, gx, gy, crop)';
  const blendSample = w ? 'waLayer(bTex[i], (bTypes >> uint(5 * i)) & 31u, ab, gx, gy, crop)' : 'groundTexel(bTex[i], ab, gx, gy, crop)';
  const wBlend = w ? '    wW = mix(wW, dwWaIsWater((bTypes >> uint(5 * i)) & 31u) ? 1.0 : 0.0, a);\n' : '';
  const wRoadFull = w ? '      wW = 0.0;\n' : '';
  const wRoad = w ? '        wW = mix(wW, 0.0, a);\n' : '';
  const finalColor = w2 ? 'retailColorWater2(texel.rgb, shadedLight(v_light) + glow, fragFog(v_fog, v_fogRel), v_rel, wW, v_side == 8, max(length(dpx), length(dpy)) * cs)' : w ? 'retailColorWater(texel.rgb, shadedLight(v_light) + glow, fragFog(v_fog, v_fogRel), v_rel, wW)' : 'retailColorCeil(texel.rgb, shadedLight(v_light) + glow, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y)';
  return `${GLSL_VERSION}${GLSL_PRECISION}precision highp usampler2D;
${GLSL_BLOCKS}${GLSL_LIGHTS_BLOCK}${GLSL_GLOW}${surfaceFetch(p)}${GLSL_SHADOW_FRAGMENT}uniform sampler2DArray u_tex;
uniform sampler2DArray u_terr;
uniform sampler2DArray u_alpha;
uniform usampler2D u_cells;
in vec2 v_local;
in vec2 v_uv;
in vec3 v_light;
in vec3 v_rel;
in vec3 v_nrm;
in vec2 v_fog;
${GLSL_FRAGMENT_FOG}flat in int v_block;
flat in int v_side;
flat in int v_slot;
out vec4 o_color;
${GLSL_COLOR_FUNCS}${encodeFunc(p)}${GLSL_FOG_COLOR_HAZE}${GLSL_COLOR_PATH}
${GLSL_LAND_ALPHA_CORNERS}${GLSL_LAND_LAYER_DECODE}
// The sampler LOD bias (Frame.sunColor.w) on a textureGrad sample: scaling both gradients by 2^bias moves the LOD by bias. Retail sets it on all 16 sampler
// stages (RenderDeviceD3D::BeginScene @ 0059fc80), the terrain's alpha-map stage included.
float lodScale() { return exp2(u_sunColor.w); }
vec3 terrainTexel(uint layerPlus1, vec2 ab, vec2 gx, vec2 gy, float crop) {
  return ${texelSample(p, 'textureGrad(u_terr, vec3(vec2(ab.x, 1.0 - ab.y) * crop, float(layerPlus1) - 1.0), gx * crop * lodScale(), gy * crop * lodScale()).rgb')};
}
// Opacity of an overlay: the alpha map's alpha channel inverted (TexMerge alpha 0 = overlay here).
float overlayOpacity(uint layerPlus1, int rot, vec2 ab, vec2 dpx, vec2 dpy) {
  vec2 psw, e, n;
  landOverlayFrame(rot, psw, e, n);
  vec2 uv = psw + e * ab.x + n * ab.y;
  vec2 gx = e * dpx.x + n * dpx.y;
  vec2 gy = e * dpy.x + n * dpy.y;
  return 1.0 - textureGrad(u_alpha, vec3(uv, float(layerPlus1) - 1.0), gx * lodScale(), gy * lodScale()).a; // the alpha map's sampler stage takes the bias too (retail sets all 16)
}
// The ground's texture by distance (landTexScale negative: the far-terrain schemes that keep full cells far out). A full block repeats its texture every 24 / scale metres, which is a flat tone with a visible grid some hundred metres
// off, so past that it fades to the size retail draws a block of 4 cells with. g_broad = that one's weight.
float g_broad = 0.0;
// Its weight on a block of side cells at d metres from the character. A reduced block has no small texture of its own to fade from.
float groundBroad(float side, float d) {
  return side < 8.0 ? 1.0 : clamp((d - ${LAND_BROAD_FADE_M[0]}.0) / ${LAND_BROAD_FADE_M[1] - LAND_BROAD_FADE_M[0]}.0, 0.0, 1.0);
}
vec3 groundTexel(uint layerPlus1, vec2 ab, vec2 gx, vec2 gy, float crop) {
  if (g_broad <= 0.0) return terrainTexel(layerPlus1, ab, gx, gy, crop);
  float len = min(192.0 / abs(u_sunDir.w), 192.0);
  float k = 192.0 / (float(v_side) * len);
  vec3 b = terrainTexel(layerPlus1, v_local / len, gx * k, gy * k, 1.0);
  return g_broad >= 1.0 ? b : mix(terrainTexel(layerPlus1, ab, gx, gy, crop), b, g_broad);
}
${wDecl}void main() {
  g_hazeRel = v_rel; // the haze tint's view ray (GLSL_FOG_COLOR_HAZE)
  // The glow term (lamp / torch light, gl/Lights.ts "Glow lights"): per fragment, added to the vertex light before retail's clamp. Zero lights: the loop is not entered.
  vec3 glow = vec3(0.0);
  if (u_lightCount.z > 0) glow = glowLight(v_rel, normalize(v_nrm));
  if (v_side == 0) {
    // A block packed without cell layers (block-offset w = 0): the base texture of the surface record in u_draw.y, plain uv.
    ivec2 st = surfaceTexel(v_slot);
    vec4 s0 = texelFetch(u_surfaces, st, 0);
    vec4 texel0 = texture(u_tex, vec3(v_uv, s0.y), u_sunColor.w);
${reencode(p, 'texel0')}    o_color = vec4(retailColorCeil(texel0.rgb, shadedLight(v_light) + glow, s0.w, fragFog(v_fog, v_fogRel), false, u_look.y), 1.0);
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
  float crop = (v_side < 8 ? 0.25 : 1.0) * abs(u_sunDir.w);
  if (u_sunDir.w < 0.0) g_broad = groundBroad(side, length(v_rel - u_fogOrigin.xyz * u_fogOrigin.w));
  int cell = ci.x * v_side + ci.y;
  int cellRowX = (v_block & ${CELL_BLOCKS_PER_ROW - 1}) * ${CELL_TEXELS_PER_BLOCK};
  uvec4 t0 = texelFetch(u_cells, ivec2(cellRowX + cell * 2, v_block >> ${CELL_BLOCKS_PER_ROW_LOG2}), 0);
  uvec4 t1 = texelFetch(u_cells, ivec2(cellRowX + cell * 2 + 1, v_block >> ${CELL_BLOCKS_PER_ROW_LOG2}), 0);
  uint h = t0.x;
${wPre}  uint baseL = t0.w & 0xffffu;
  vec3 c = baseL > 0u ? ${baseSample} : vec3(0.5);
  uint bTex[3] = uint[3](landBlendTex(t0, 0), landBlendTex(t0, 1), landBlendTex(t0, 2));
  uint bAlpha[3] = uint[3](landBlendAlpha(t1, 0), landBlendAlpha(t1, 1), landBlendAlpha(t1, 2));
  for (int i = 0; i < 3; i++) {
    if (!landBlendUsed(h, i) || bTex[i] == 0u || bAlpha[i] == 0u) continue;
    int rot = landBlendRot(h, i);
    float a = overlayOpacity(bAlpha[i], rot, ab, dpx, dpy);
    c = mix(c, ${blendSample}, a);
${wBlend}  }
  uint roadL = t0.z >> 16;
  if (roadL > 0u) {
    if (landRoadFull(h)) {
      c = groundTexel(roadL, ab, gx, gy, crop);
${wRoadFull}    } else {
      uint rAlpha[2] = uint[2](landRoadAlpha(t1, 0), landRoadAlpha(t1, 1));
      for (int i = 0; i < 2; i++) {
        if (!landRoadUsed(h, i) || rAlpha[i] == 0u) continue;
        int rot = landRoadRot(h, i);
        float a = overlayOpacity(rAlpha[i], rot, ab, dpx, dpy);
        c = mix(c, groundTexel(roadL, ab, gx, gy, crop), a);
${wRoad}      }
    }
  }
  vec4 texel = vec4(c, 1.0);
  o_color = vec4(${finalColor}, 1.0);
}
`;
}
