/**
 * The passive grass's read of the GROUND THE LAND SHADER DRAWS (grass/contract.ts). NOT retail.
 *
 * Why it exists: a terrain vertex carries one terrain type, and a landcell is drawn from its four corner types: a base texture plus up to three overlay textures, each laid over the base by an
 * alpha map (the `land` program's per-fragment TexMerge, shaders/land.ts), then the road. The old placement gave a blade the BILINEAR mix of the four corner densities, which says nothing about where the
 * drawn texture changes: a cell with one grass corner and three rock corners grew grass fading over all 24 m while the land draws mostly rock there. Here a blade reads what the land reads, at the blade's
 * own point: the cell's packed layers (base type, overlay types, alpha-map layers and rotations, road layers; world-geom terrainLayers.ts `packCellLayers`), the alpha maps themselves and the block's cells
 * per side, and runs the SAME composite on grass weights instead of colours:
 *
 *   density = base type's density, then for each used overlay `mix(density, overlay type's density, overlay opacity)`, then `mix(density, 0, road opacity)` (a full-road cell is 0);
 *   cover   = the same composite on 1 (a grass type, any density) / 0 (every other type): the share of the drawn ground that is grass.
 *
 * `density` is GRASS_DENSITY_BY_TYPE weighted by the composite (a sparse type stays sparse); `cover` gates it, so a blend thins out over its alpha map instead of ending on a vertex line:
 * keep = density * smoothstep(GRASS_COVER_LO, GRASS_COVER_HI, cover). The two type tables are generated from GRASS_DENSITY_BY_TYPE (the one table GrassField packs the vertex densities from), so the
 * placement, the field and the shader cannot disagree on which type is grass.
 *
 * Textures: the program samples the land's own `u_alpha` (alpha-map array, unit TEX_UNIT_ALPHA), `u_cells` (per-cell layers, TEX_UNIT_CELLS) and `u_blocks` (block-offset texture, TEX_UNIT_BLOCKS). No texture
 * unit is added: the grass draws after the world, while those three are still bound, and GrassPass rebinds them through the state cache before its draw (`GrassDeps.bindFrame`). The block is named by the
 * slot packed in g_cell.z (contract.ts), so a block that streams in, drops or changes level of detail is followed with no repack: the side is read from the block-offset texture each time.
 *
 * Shared source, one deviation. The cell-layer decode, the alpha-map frame (`landOverlayFrame`) and the corner tables are the land fragment's own GLSL (land.ts GLSL_LAND_LAYER_DECODE,
 * GLSL_LAND_ALPHA_CORNERS), included in both programs. The one place the grass reads differently is the alpha-map tap: the land fragment uses `textureGrad` with the screen derivatives of the cell
 * fraction (and the sampler LOD bias, `u_sunColor.w`), which a vertex shader cannot form (no derivatives), so the grass takes `textureLod(.., GRASS_ALPHA_LOD)`, a FIXED level 1. A blade is a point
 * sample, and level 1 is the map averaged over 2 x 2 texels, a texel of a fraction of a metre across a 24 m cell, finer than a blade's own spacing, so the
 * opacity the grass reads is the opacity the land draws to within a texel of the blend's edge (the GL smoke compares it with a CPU opacity from the same tables, tools/lib/acgl2-smoke-page.ts "8b3"). A map
 * with fewer levels clamps to its last level (a defined result), never an error.
 *
 * Level of detail of the block. The cell layers of a block exist at the block's drawn level of detail (`side` cells per side: 8, 4, 2 or 1; the side is read from the block-offset texture and the
 * composite uses it, so a coarser block is read at its own cell size). The `plain` skip below is the one shortcut that assumes side 8: the vertex window (g_vtx) is the full-resolution 9 x 9 grid, so a
 * cell of four equal corner types and no road is "plain" at side 8, while a coarser block would be drawn from larger cells. That never applies within the grass radius: the retail scheme
 * (world-geom LandblockMesh.ts `retailBlockLod`, LScape::get_block_orient) draws every block within one block of the viewer's block at side 8, a coarser block starts at least 192 m from the viewer,
 * and the grass radius is at most 70 m (GRASS_MAX_RADIUS_M). A block that is not yet at side 8 under the window (still streaming in) has no slot (-1: bilinear fallback) or reads its own coarser cells; both
 * are transient and bounded to the first frames of a block.
 *
 * Cost: a cell whose four corners share one terrain type and carry no road bit is `plain` (the land composes nothing there): its density is the vertex density, no texture read. Only a blend cell or a road
 * cell pays the three taps of `u_cells` / `u_blocks` and up to five alpha-map taps, once per vertex of a blade that survived every cheaper gate.
 */
import { CELL_BLOCKS_PER_ROW, CELL_BLOCKS_PER_ROW_LOG2, CELL_TEXELS_PER_BLOCK } from '../gl/Capabilities.js';
import { GRASS_COVER_HI, GRASS_COVER_LO, GRASS_DENSITY_BY_TYPE } from '../grass/contract.js';
import { GLSL_BLOCK_OFFSETS } from './common.js';
import { GLSL_LAND_ALPHA_CORNERS, GLSL_LAND_LAYER_DECODE } from './land.js';

/** The alpha-map sample's mip level (the alpha maps are smooth blobs: a coarse level costs less and reads the same shape). Level 0 when the array has no mips. */
export const GRASS_ALPHA_LOD = 1;

const num = (n: number): string => { const s = String(n); return /[.e]/.test(s) ? s : `${s}.0`; };

/** `grassTypeDensity` and `grassTypeCover`, generated from GRASS_DENSITY_BY_TYPE. Types arrive as floats (the subset tests/_harness/glslEval.ts runs). */
function typeTables(): string {
  const ids = Object.keys(GRASS_DENSITY_BY_TYPE).map(Number).sort((a, b) => a - b).filter((t) => GRASS_DENSITY_BY_TYPE[t]! > 0);
  const dens = ids.map((t) => `  if (ty == ${num(t)}) return ${num(GRASS_DENSITY_BY_TYPE[t]!)};`).join('\n');
  const cover = ids.map((t) => `  if (ty == ${num(t)}) return 1.0;`).join('\n');
  return `float grassTypeDensity(float ty) {
${dens}
  return 0.0;
}
float grassTypeCover(float ty) {
${cover}
  return 0.0;
}
`;
}

/**
 * The composite on grass weights, from the cell's layers as floats: `baseType`, the three overlay types `bType` and their opacities `bOp` (0 where a slot is unused), `roadFull` (1 for an opaque
 * full-road cell) and the two road layers' opacities `rOp`. Returns (density, cover). Pure arithmetic in the subset tests/_harness/glslEval.ts runs, so a test evaluates this very text.
 */
export const GLSL_GRASS_BLEND = `vec2 grassGroundBlend(float baseType, vec3 bType, vec3 bOp, float roadFull, vec2 rOp) {
  float d0 = grassTypeDensity(baseType);
  float c0 = grassTypeCover(baseType);
  float d1 = mix(d0, grassTypeDensity(bType.x), bOp.x);
  float c1 = mix(c0, grassTypeCover(bType.x), bOp.x);
  float d2 = mix(d1, grassTypeDensity(bType.y), bOp.y);
  float c2 = mix(c1, grassTypeCover(bType.y), bOp.y);
  float d3 = mix(d2, grassTypeDensity(bType.z), bOp.z);
  float c3 = mix(c2, grassTypeCover(bType.z), bOp.z);
  float d4 = mix(d3, 0.0, roadFull);
  float c4 = mix(c3, 0.0, roadFull);
  float d5 = mix(d4, 0.0, rOp.x);
  float c5 = mix(c4, 0.0, rOp.x);
  float d6 = mix(d5, 0.0, rOp.y);
  float c6 = mix(c5, 0.0, rOp.y);
  return vec2(d6, c6);
}
`;

/** The soft gate on the grass share: 0 below GRASS_COVER_LO, 1 above GRASS_COVER_HI, smooth between. */
export const GLSL_GRASS_COVER_GATE = `float grassCoverGate(float cover) {
  return smoothstep(${num(GRASS_COVER_LO)}, ${num(GRASS_COVER_HI)}, cover);
}
`;

/** The land's overlay opacity at the cell fraction `ab` (east, north) for an alpha-map layer + 1 and rotation, sampled at one fixed level (the vertex stage has no screen gradients). */
const OVERLAY = `float grassOverlayOpacity(uint layerPlus1, int rot, vec2 ab) {
  vec2 psw, e, n;
  landOverlayFrame(rot, psw, e, n);
  vec2 uv = psw + e * ab.x + n * ab.y;
  return 1.0 - textureLod(u_alpha, vec3(uv, float(layerPlus1) - 1.0), ${num(GRASS_ALPHA_LOD)}).a;
}
`;

/**
 * `grassGround(slot1, cellXY, fr)`: (density, cover) of the ground the land draws at the fraction `fr` (east, north) of cell `cellXY` (cellX + 8 * cellY, g_cell.w) of the block whose slot + 1 is `slot1`
 * (g_cell.z). (-1, -1) when the block has no cell layers (the land's legacy path: its block-offset side is 0), and the caller falls back to the vertex densities. The cell, fraction, packed words and
 * rotations are read exactly as the `land` fragment reads them (shaders/land.ts main): same texel addressing, same bit fields.
 */
/** The cell read of `grassGround` and `drawnGround`: the packed layers at the point, the overlays' opacities `bOp`, and the road's (`roadFull`, `rOp`). Needs blk and side; declares ci, ab, t0, t1, h. */
const CELL_READ = `  int cxy = int(cellXY + 0.5);
  vec2 p = (vec2(float(cxy & 7), float(cxy >> 3)) + fr) * 24.0 / (192.0 / float(side));
  ivec2 ci = clamp(ivec2(floor(p)), ivec2(0), ivec2(side - 1));
  vec2 ab = clamp(p - vec2(ci), 0.0, 1.0);
  ivec2 tp = ivec2((blk & ${CELL_BLOCKS_PER_ROW - 1}) * ${CELL_TEXELS_PER_BLOCK} + (ci.x * side + ci.y) * 2, blk >> ${CELL_BLOCKS_PER_ROW_LOG2});
  uvec4 t0 = texelFetch(u_cells, tp, 0);
  uvec4 t1 = texelFetch(u_cells, tp + ivec2(1, 0), 0);
  uint h = t0.x;
  vec3 bOp = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    uint tex = landBlendTex(t0, i), alp = landBlendAlpha(t1, i);
    if (!landBlendUsed(h, i) || tex == 0u || alp == 0u) continue;
    bOp[i] = grassOverlayOpacity(alp, landBlendRot(h, i), ab);
  }
  float roadFull = 0.0;
  vec2 rOp = vec2(0.0);
  if ((t0.z >> 16) != 0u) {
    if (landRoadFull(h)) roadFull = 1.0;
    else {
      for (int i = 0; i < 2; i++) {
        uint alp = landRoadAlpha(t1, i);
        if (!landRoadUsed(h, i) || alp == 0u) continue;
        rOp[i] = grassOverlayOpacity(alp, landRoadRot(h, i), ab);
      }
    }
  }
`;
/** The land composite on grass weights of what CELL_READ found. */
const BLEND_CALL = `grassGroundBlend(float(h & 31u), vec3(float(landBlendType(t0, 0)), float(landBlendType(t0, 1)), float(landBlendType(t0, 2))), bOp, roadFull, rOp)`;
const GROUND = `vec2 grassGround(float slot1, float cellXY, vec2 fr) {
  int blk = int(slot1 + 0.5) - 1;
  int side = int(blockOffset(blk).w + 0.5);
  if (side == 0) return vec2(-1.0);
${CELL_READ}  return ${BLEND_CALL};
}
`;

/**
 * `drawnGround(slot1, cellXY, fr, pick, vType, ty, layer, ro, dc)`: WHAT the land draws at that point, from the same read as `grassGround` (ground cover, shaders/groundCover.ts). `ty` is the land type picked
 * at the point before any road (`pick` 0..1 chooses across a blend, by the overlays' opacities; a full-road cell keeps `vType`, the nearest corner's), `layer` its texture layer in the terrain array (the road's
 * where the road is drawn, `ro` above 0.8; -1 = unknown), `ro` the drawn road's opacity and `dc` what `grassGround` returns. Without cell layers: `vType`, -1, 0 and (-1, -1).
 */
export const GLSL_DRAWN_GROUND = `void drawnGround(float slot1, float cellXY, vec2 fr, float pick, float vType, out float ty, out float layer, out float ro, out vec2 dc) {
  ty = vType; layer = -1.0; ro = 0.0; dc = vec2(-1.0);
  if (slot1 < 0.5) return;
  int blk = int(slot1 + 0.5) - 1;
  int side = int(blockOffset(blk).w + 0.5);
  if (side == 0) return;
${CELL_READ}  dc = ${BLEND_CALL};
  ro = max(roadFull, max(rOp.x, rOp.y));
  if (roadFull > 0.5) { layer = float(t0.z >> 16) - 1.0; return; }
  ty = float(h & 31u); layer = float(t0.w & 0xffffu) - 1.0;
  for (int i = 2; i >= 0; i--) {
    if (pick < smoothstep(0.3, 0.7, bOp[i])) { ty = float(landBlendType(t0, i)); layer = float(landBlendTex(t0, i)) - 1.0; break; }
  }
  if (ro > 0.8) layer = float(t0.z >> 16) - 1.0;
}
`;

/** The vertex densities' bilinear mix, the fallback of a cell with no layers. */
export const GLSL_GRASS_BILINEAR = `mix(mix(vSW.y, vSE.y, fr.x), mix(vNW.y, vNE.y, fr.x), fr.y)`;
/** A cell of one terrain type all over and no road: its density is the vertex density. */
export const GLSL_GRASS_PLAIN = `vSW.w == vSE.w && vSW.w == vNW.w && vSW.w == vNE.w && vSW.z + vSE.z + vNW.z + vNE.z == 0.0`;
/** The density of a blend cell from the land composite's (density, cover) in `g`. */
export const grassGatedDensity = (g: string): string => `${g}.x * grassCoverGate(${g}.y)`;

/**
 * `grassGroundKeep(vSW, vSE, vNW, vNE, cell, fr)`: the probability scale of a blade at the fraction `fr` of the window cell whose corner vertices are vSW.. (g_vtx: x height, y density, z road, w type) and
 * whose g_cell is `cell`. A plain cell (one type on all four corners, no road bit) is its vertex density; a blend or road cell is the ground composite's density gated by its cover; a cell with no slot
 * (cell.z 0) or no layers keeps the old bilinear vertex density.
 */
const KEEP = `float grassGroundKeep(vec4 vSW, vec4 vSE, vec4 vNW, vec4 vNE, vec4 cell, vec2 fr) {
  bool plain = ${GLSL_GRASS_PLAIN};
  if (plain) return vSW.y;
  if (cell.z > 0.5) {
    vec2 g = grassGround(cell.z, cell.w, fr);
    if (g.x >= 0.0) return ${grassGatedDensity('g')};
  }
  return ${GLSL_GRASS_BILINEAR};
}
`;

/** Everything a grass vertex shader needs to read the ground: the samplers, the land's alpha corner tables, the type tables, the composite, the gate, the cell read and the keep scale. */
export const GLSL_GRASS_GROUND = `precision highp usampler2D;
uniform sampler2DArray u_alpha;
uniform usampler2D u_cells;
${GLSL_BLOCK_OFFSETS}${GLSL_LAND_ALPHA_CORNERS}${GLSL_LAND_LAYER_DECODE}${typeTables()}${GLSL_GRASS_BLEND}${GLSL_GRASS_COVER_GATE}${OVERLAY}${GROUND}${KEEP}`;

// ---- JS twins (tests, tools) ------------------------------------------------------------------------------------------------------------------------------------------------

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const mixf = (a: number, b: number, t: number): number => a + (b - a) * t;

/** The JS twin of `grassTypeDensity`. */
export function grassTypeDensityJs(ty: number): number { return GRASS_DENSITY_BY_TYPE[ty] ?? 0; }
/** The JS twin of `grassTypeCover`: 1 for a grass type (any density above 0), else 0. */
export function grassTypeCoverJs(ty: number): number { return (GRASS_DENSITY_BY_TYPE[ty] ?? 0) > 0 ? 1 : 0; }
/** The JS twin of `grassGroundBlend` (same arithmetic order): `[density, cover]`. */
export function grassGroundBlendJs(baseType: number, bType: readonly number[], bOp: readonly number[], roadFull: number, rOp: readonly number[]): [number, number] {
  let d = grassTypeDensityJs(baseType), c = grassTypeCoverJs(baseType);
  for (let i = 0; i < 3; i++) { d = mixf(d, grassTypeDensityJs(bType[i]!), bOp[i]!); c = mixf(c, grassTypeCoverJs(bType[i]!), bOp[i]!); }
  d = mixf(d, 0, roadFull); c = mixf(c, 0, roadFull);
  for (let i = 0; i < 2; i++) { d = mixf(d, 0, rOp[i]!); c = mixf(c, 0, rOp[i]!); }
  return [d, c];
}
/** The JS twin of `grassCoverGate`. */
export function grassCoverGateJs(cover: number): number {
  const t = clamp01((cover - GRASS_COVER_LO) / (GRASS_COVER_HI - GRASS_COVER_LO));
  return t * t * (3 - 2 * t);
}
/** The keep scale of a blade over ground of (density, cover): what `grassGroundKeep` returns for a blend cell. */
export function grassKeepJs(density: number, cover: number): number { return density * grassCoverGateJs(cover); }

// ---- JS twin of the land's alpha-map frame (tests, the GL smoke) -----------------------------------------------------------------------------------------------------------

/** land.ts GLSL_LAND_ALPHA_CORNERS as numbers: tests/verify-acgl2-grass-placement.ts parses the GLSL text and checks these equal it, so the twin cannot drift. */
export const LAND_UV_JS: readonly (readonly [number, number])[] = [[0, 1], [1, 1], [1, 0], [0, 0]];
export const SW_C_JS: readonly number[] = [0, 3, 2, 1];
export const SE_C_JS: readonly number[] = [1, 0, 3, 2];
export const NW_C_JS: readonly number[] = [3, 2, 1, 0];
/** The alpha-map coordinate of cell fraction (abx, aby) under rotation `rot`: GLSL `landOverlayFrame` + `psw + e * ab.x + n * ab.y`. */
export function landOverlayUvJs(rot: number, abx: number, aby: number): [number, number] {
  const sw = LAND_UV_JS[SW_C_JS[rot]!]!, se = LAND_UV_JS[SE_C_JS[rot]!]!, nw = LAND_UV_JS[NW_C_JS[rot]!]!;
  return [sw[0] + (se[0] - sw[0]) * abx + (nw[0] - sw[0]) * aby, sw[1] + (se[1] - sw[1]) * abx + (nw[1] - sw[1]) * aby];
}
