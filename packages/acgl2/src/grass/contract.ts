/**
 * Enhanced passive grass (PoC): the shared contract. NOT retail. Short blades drawn on grassy landscape terrain near the camera, generated on the GPU from the
 * instance id plus a small camera-centred window of terrain data; no per-blade CPU work. The parts build against this file only:
 *
 * - `GrassField` (grass/GrassField.ts): pure data, no GL. Packs the window block (heights, grass density, road, the cell split direction and the building mask)
 *   from the terrain the World already holds, rewriting it only when the camera's cell changes.
 * - `GrassPass` (grass/GrassPass.ts) and the `grass` program (shaders/grass.ts): one attribute-less instanced draw, after the opaque terrain.
 * - The host (renderer dreamweave/acgl2/grassHost.ts): the `grass` Enhanced effect and the `?acgl2grass` knob decide whether `FrameInput.grass` is set.
 *
 * Off = nothing: no `FrameInput.grass` (the Classic preset, and any frame with the effect off) means no field, no program compile, no buffer and no GL call.
 *
 * Why a uniform block and not a texture: all 16 texture units are taken (gl/Units.ts), and the window is small (81 vertices + 64 cells = 145 vec4, 2320 bytes),
 * so it rides uniform buffer binding UBO_BINDING_GRASS.
 */

/** Terrain cell edge, metres (a landblock is 8 x 8 cells of 24 m). */
export const GRASS_CELL_M = 24;
/** The window is GRASS_WIN_CELLS x GRASS_WIN_CELLS terrain cells (and one more vertex per side). */
export const GRASS_WIN_CELLS = 8;
export const GRASS_WIN_VERTS = GRASS_WIN_CELLS + 1;
/**
 * The window's south-west cell is the camera's cell minus GRASS_WIN_BACK on each axis, so with the camera anywhere in its cell the window reaches at least
 * GRASS_WIN_BACK * 24 = 72 m behind and (GRASS_WIN_CELLS - GRASS_WIN_BACK - 1) * 24 = 96 m ahead: enough for any radius up to GRASS_MAX_RADIUS_M.
 */
export const GRASS_WIN_BACK = 3;
/** The largest draw radius the window supports, metres. */
export const GRASS_MAX_RADIUS_M = 70;

/** Uniform buffer binding of the `Grass` block (0-2 are Frame, Lights, Water): defined beside the other bindings in gl/Units.ts, re-exported here with the block layout. */
export { UBO_BINDING_GRASS } from '../gl/Units.js';
/**
 * The `Grass` block, std140, all vec4:
 *   vec4 g_vtx[81]   per window vertex (col + row * 9, col along world +X, row along world +Z):
 *                    x = terrain height (m, absolute: the land height table value), y = grass density 0..1 (GRASS_DENSITY_BY_TYPE of the vertex's own terrain type, road vertices included; 0 for water or an unloaded block),
 *                    z = 1 on a road vertex (bits 0-1 of its terrain byte nonzero) else 0, w = the vertex's terrain type (0..31).
 *   vec4 g_cell[64]  per window cell (col + row * 8): x = 1 when world-geom `computeCellSplitDir(blockX, blockY, cellX, cellY)` is true, which is the diagonal NW-SE
 *                    (triangles sw-nw-se and se-nw-ne, LandblockMesh.buildGeometry), else 0 (diagonal SW-NE: sw-nw-ne and sw-ne-se); here S = row 0, W = col 0 of the cell;
 *                    y = 1 when the landcell holds a building (world-geom `buildingCellMask` of the landblock's buildings) or the block is not loaded, else 0; z, w = 0.
 * The block's float count is GRASS_BLOCK_FLOATS; GrassField.data is exactly that long.
 */
export const GRASS_VTX_VEC4 = GRASS_WIN_VERTS * GRASS_WIN_VERTS;
export const GRASS_CELL_VEC4 = GRASS_WIN_CELLS * GRASS_WIN_CELLS;
export const GRASS_BLOCK_FLOATS = (GRASS_VTX_VEC4 + GRASS_CELL_VEC4) * 4;
/** Offset (floats) of g_cell[0] in the block. */
export const GRASS_CELL_OFFSET = GRASS_VTX_VEC4 * 4;

/** Index of window vertex (col, row) in g_vtx, and of window cell (col, row) in g_cell. */
export function grassVtxIndex(col: number, row: number): number { return col + row * GRASS_WIN_VERTS; }
export function grassCellIndex(col: number, row: number): number { return col + row * GRASS_WIN_CELLS; }

/**
 * Grass density by terrain type (bits 2-6 of a terrain byte). Types per the region's TerrainDesc order [?] - GrassField's tests verify the ids against the
 * region's `terrainName`s before this is trusted: 1 Grassland, 3 LushGrass, 4 MarshSparseSwamp, 8 PatchyDirt, 9 PatchyGrassland. Every other type (rock, sand,
 * snow, ice, dirt, water 16-20) is bare. A road vertex keeps the density of its own type (the dat gives a road vertex a grass type with the road bits set): only the road SURFACE is bare, by `GRASS_ROAD_CUTOFF`.
 */
export const GRASS_DENSITY_BY_TYPE: Readonly<Record<number, number>> = Object.freeze({ 1: 1, 3: 1, 4: 0.45, 8: 0.15, 9: 0.6 });
/**
 * A blade is rejected where the bilinear road weight (g_vtx.z, 1 on a road vertex, interpolated over the 24 m cell) is above this. 0.6 leaves about 9.6 m bare on each side of a line of road vertices
 * (the weight falls 1/24 per metre) and keeps the verge: the road mesh is one cell wide and the road weight is the only thing that says where it is.
 */
export const GRASS_ROAD_CUTOFF = 0.6;
export function grassDensityOfType(type: number): number { return GRASS_DENSITY_BY_TYPE[type] ?? 0; }

/** What the host hands acgl2 per frame (`FrameInput.grass`). Absent or null: no grass this frame, and nothing is created. Every field is a tunable. */
export interface GrassInput {
  /** Blades per square metre at full density near the camera (the lattice spacing is 1 / sqrt(density)). */
  density: number;
  /** Draw radius, metres (clamped to GRASS_MAX_RADIUS_M). Blades thin out with distance and dither-fade over the last `fadeFraction` of it. */
  radiusM: number;
  /** Blade height (m) and base width (m) at full size; each blade varies by a hash. */
  heightM: number;
  widthM: number;
  /** The fraction of `radiusM` the edge fade covers (the V4 bayer dither). */
  fadeFraction: number;
  /** The density left at the edge before the fade, 0..1 (thinning is linear in distance from 0 to radiusM). */
  farDensity: number;
  /** Wind gain on the V5 sway (0 = still). */
  wind: number;
  /** Frame clock, seconds (the sway's clock: the same `timeSec` the foliage sway reads). */
  timeSec: number;
}

/** The PoC defaults (the knob and the effect start from these). */
export const GRASS_DEFAULTS: Readonly<Omit<GrassInput, 'timeSec'>> = Object.freeze({
  density: 16, radiusM: 50, heightM: 0.4, widthM: 0.06, fadeFraction: 0.2, farDensity: 0.25, wind: 1,
});

/** A loaded block's terrain as the World holds it (acgl2 world/Terrain.ts BlockSource): 81 heights (land height table indices, or raw * 2 m without a table) and 81 terrain bytes, vertex (col, row) at col * 9 + row. */
export interface GrassBlockTerrain {
  heights: ArrayLike<number>;
  terrain: ArrayLike<number>;
  landHeightTable?: Float32Array;
}

/** What GrassField reads (implemented by the World). Every method allocates nothing. */
export interface GrassTerrainSource {
  /** The terrain of world block (bx, by) (0..255 each), or null when it is not loaded. */
  grassTerrain(bx: number, by: number): GrassBlockTerrain | null;
  /** True when landcell (cellX, cellY) (0..7, x east, y north) of block (bx, by) holds a building (world-geom `buildingCellMask` of the block's LandblockInfo buildings). False when unknown. */
  grassBuildingCell(bx: number, by: number, cellX: number, cellY: number): boolean;
  /** A counter that changes whenever any block's terrain attaches or drops or its building cells are set: GrassField repacks when it moves. */
  grassGeneration(): number;
}

/** GrassField's surface (grass/GrassField.ts), which GrassPass and Acgl2 use. */
export interface GrassFieldApi {
  /** The packed `Grass` block, GRASS_BLOCK_FLOATS long, reused. */
  readonly data: Float32Array;
  /** World vertex coordinates of the window's south-west vertex (integers: world x = originVx * 24 m, world z = originVz * 24 m). */
  readonly originVx: number;
  readonly originVz: number;
  /** Repack when the camera's cell or the source's generation changed since the last call. Returns true when `data` changed (upload it). Allocates nothing. */
  update(camX: number, camZ: number, src: GrassTerrainSource): boolean;
  readonly rebuilds: number;
}

/** Counters for the frame stats and tests. */
export interface GrassStats {
  /** Instances submitted (the lattice size), and draw calls made (0 or 1) in the last frame. */
  instances: number;
  draws: number;
  /** Window rebuilds since creation (the camera's cell changed, or a block in the window attached or dropped). */
  rebuilds: number;
}
