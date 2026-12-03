/**
 * Enhanced Graphics horizon ring, sector geometry (pure, no rendering).
 *
 * Builds one rectangular sector of a low-poly terrain ring from landblock heights: one vertex every
 * RING_SAMPLE_CELLS cells (5x5 per block), lowered by RING_SINK_M so the ring never pokes through the
 * real terrain it abuts.
 *
 * Axis convention (identical to LandblockMesh / TerrainRenderer): a block's mesh sits at world
 * (blockX * 192, 0, blockY * 192); a vertex at height-grid index (gx, gy) is at local x = gx * 24 and
 * local z = gy * 24, with NO flip of the y index. Heights are x-major, index gx * 9 + gy. The height is
 * landHeightTable[raw] when a table is given, else raw * 2.
 *
 * Terrain words (same layout as LandblockMesh): bits 0-1 road, bits 2-6 terrain type
 * ((word & 0x7f) >> 2, equivalently (word >> 2) & 0x1f), higher bits scenery. The word array is x-major
 * gx * 9 + gy like the heights. Only the type is used here.
 *
 * Vertices on shared block edges are welded, so normals are continuous across blocks; a welded vertex takes the
 * first block's height and colour. The outerRadiusM reach test measures from the centre block's midpoint, not the
 * camera position.
 */
import { computeSmoothNormals } from '../../../terrain/LandblockMesh.js';

export const RING_SAMPLE_CELLS = 2;
export const RING_SINK_M = 2.5;

const BLOCK_M = 192;
const WORLD_BLOCKS = 255;
const STEP = 8 / RING_SAMPLE_CELLS; // 4 quads per block side
const CELL_M = BLOCK_M / STEP; // 48 m

export interface RingBlockData {
  heights: Uint8Array;
  landHeightTable?: Float32Array;
  terrain: Uint16Array;
}

export interface RingSectorInput {
  /** The hole's centre block (the loaded terrain grid's centre). */
  centerBlock: { x: number; y: number };
  /** The block outerRadiusM is measured from (default centerBlock): the installer's anchor, which moves with hysteresis. */
  reachCenter?: { x: number; y: number };
  innerRadiusBlocks: number;
  outerRadiusM: number;
  /** Block range, x0/y0 inclusive, x1/y1 exclusive. */
  sector: { x0: number; y0: number; x1: number; y1: number };
  heightsAt: (bx: number, by: number) => RingBlockData | null;
  colorOf: (terrainType: number) => [number, number, number];
}

export interface RingSectorGeometry {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
}

/** Blocks 0 .. RING_WORLD_BLOCKS - 1 on each axis can be in the ring. */
export const RING_WORLD_BLOCKS = WORLD_BLOCKS;

/**
 * Whether block (bx, by) is in the ring for this hole and reach: outside the inner square (Chebyshev distance from the hole
 * centre `c` above innerRadiusBlocks) and with its nearest point within outerRadiusM of the MIDPOINT of block `reach`
 * (default `c`). The one predicate buildRingSector and the installer's sector masks share. World bounds and data presence
 * are not tested.
 */
export function ringIncludesBlock(
  bx: number, by: number, c: { x: number; y: number }, innerRadiusBlocks: number, outerRadiusM: number, reach: { x: number; y: number } = c,
): boolean {
  if (Math.max(Math.abs(bx - c.x), Math.abs(by - c.y)) <= innerRadiusBlocks) return false;
  const px = reach.x * BLOCK_M + BLOCK_M / 2, pz = reach.y * BLOCK_M + BLOCK_M / 2;
  const dx = Math.max(bx * BLOCK_M - px, 0, px - (bx + 1) * BLOCK_M);
  const dz = Math.max(by * BLOCK_M - pz, 0, pz - (by + 1) * BLOCK_M);
  return Math.hypot(dx, dz) <= outerRadiusM;
}

export function buildRingSector(i: RingSectorInput): RingSectorGeometry {
  const { centerBlock: c, sector } = i;
  const x0 = Math.max(0, sector.x0), y0 = Math.max(0, sector.y0);
  const x1 = Math.min(WORLD_BLOCKS, sector.x1), y1 = Math.min(WORLD_BLOCKS, sector.y1);
  const nbx = Math.max(0, x1 - x0), nby = Math.max(0, y1 - y0);

  // Pass 1: choose blocks (hole, reach, data present) and count welded vertices.
  const blocks: (RingBlockData | null)[] = new Array(nbx * nby).fill(null);
  const gw = nbx * STEP + 1, gh = nby * STEP + 1;
  const vmap = new Int32Array(Math.max(0, gw * gh)).fill(-1);
  let vcount = 0, bcount = 0;
  for (let bx = x0; bx < x1; bx++) {
    for (let by = y0; by < y1; by++) {
      // Hole, and reach from the MIDPOINT of the centre block (not the camera position).
      if (!ringIncludesBlock(bx, by, c, i.innerRadiusBlocks, i.outerRadiusM, i.reachCenter ?? c)) continue;
      const data = i.heightsAt(bx, by);
      if (!data) continue;
      blocks[(bx - x0) * nby + (by - y0)] = data;
      bcount++;
      for (let u = 0; u <= STEP; u++) {
        for (let v = 0; v <= STEP; v++) {
          const g = ((bx - x0) * STEP + u) * gh + (by - y0) * STEP + v;
          if (vmap[g] < 0) vmap[g] = vcount++;
        }
      }
    }
  }

  const positions = new Float32Array(vcount * 3);
  const colors = new Float32Array(vcount * 3);
  const indices = new Uint32Array(bcount * STEP * STEP * 6);
  const coloured = new Uint8Array(vcount); // 1 once a vertex has been filled (height and colour)
  let ii = 0;
  for (let bx = x0; bx < x1; bx++) {
    for (let by = y0; by < y1; by++) {
      const data = blocks[(bx - x0) * nby + (by - y0)];
      if (!data) continue;
      const vi = (u: number, v: number): number => vmap[((bx - x0) * STEP + u) * gh + (by - y0) * STEP + v];
      for (let u = 0; u <= STEP; u++) {
        for (let v = 0; v <= STEP; v++) {
          const n = vi(u, v);
          // A welded edge vertex takes the height and colour of the FIRST block (x then y order) that reaches it.
          if (coloured[n]) continue;
          coloured[n] = 1;
          const idx = u * RING_SAMPLE_CELLS * 9 + v * RING_SAMPLE_CELLS;
          const raw = data.heights[idx];
          const h = data.landHeightTable ? data.landHeightTable[raw] : raw * 2;
          positions[n * 3] = bx * BLOCK_M + u * CELL_M;
          positions[n * 3 + 1] = h - RING_SINK_M;
          positions[n * 3 + 2] = by * BLOCK_M + v * CELL_M;
          const rgb = i.colorOf((data.terrain[idx] & 0x7f) >> 2);
          colors[n * 3] = rgb[0]; colors[n * 3 + 1] = rgb[1]; colors[n * 3 + 2] = rgb[2];
        }
      }
      for (let u = 0; u < STEP; u++) {
        for (let v = 0; v < STEP; v++) {
          const sw = vi(u, v), se = vi(u + 1, v), nw = vi(u, v + 1), ne = vi(u + 1, v + 1);
          indices[ii++] = sw; indices[ii++] = nw; indices[ii++] = se;
          indices[ii++] = se; indices[ii++] = nw; indices[ii++] = ne;
        }
      }
    }
  }
  return { positions, normals: computeSmoothNormals(positions, indices), colors, indices };
}
