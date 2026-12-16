/**
 * Terrain model: one arena mesh per landblock at its retail LOD, one row of per-cell layer words per block, and the two texture
 * arrays (terrain colour, alpha maps) the `land` program composites from (see shaders/land.ts for the composite and its order).
 *
 *  - Geometry and the per-cell inputs come from @ac/world-geom: `LandblockMesh` at 8 cells per side, `buildLandblockLod` below that
 *    (retail seams by `dir`, or the Enhanced `stitch` plan), exactly the builders the three.js TerrainRenderer uses.
 *  - What each cell layers is `planCellLayers` (the three.js path's own decision code); `packCellLayers` packs it as 2 x RGBA32UI per
 *    cell. The packer stores dat texture ids (0x0500xxxx, low 16 bits); a GPU path needs array layers, so `remapLayers` rewrites every
 *    16-bit texture field to (array layer + 1), 0 = none, in the same bit positions.
 *  - The cell-layer texture is 128 texels (64 cells x 2) wide and one row per block slot, RGBA32UI, uploaded by dirty row.
 */
import { LandblockMesh, buildLandblockLod, planCellLayers, packCellLayers, PACKED_WORDS_PER_CELL, PACKED_TEXTURE_HIGH, type BlockLod, type CellLayers, type CellView, type LandblockData, type LayerTexMerge } from '@ac/world-geom';
import type { TextureDecoder, RgbaImage } from '@ac/world-geom';
import type { GlStateCache } from '../gl/GlStateCache.js';
import { CELL_BLOCKS_PER_ROW, CELL_TEXELS_PER_BLOCK, MAX_BLOCKS } from '../gl/Capabilities.js';
import { TEX_UNIT_CELLS } from '../gl/Units.js';
import type { MeshGeometryInput } from '../gl/MeshArena.js';
import type { TextureArrays } from '../gl/TextureArrays.js';

export const CELL_TEXELS_PER_ROW = CELL_TEXELS_PER_BLOCK * CELL_BLOCKS_PER_ROW;
const WORDS_PER_BLOCK = CELL_TEXELS_PER_BLOCK * 4;
/** Rows of the cell-layer texture. */
export const CELL_ROWS = MAX_BLOCKS / CELL_BLOCKS_PER_ROW;

/** The block-LOD-independent source of one landblock. */
export interface BlockSource {
  landblockId: number;
  heights: number[];
  terrain: number[];
  landHeightTable?: Float32Array;
}

export interface TerrainGeometry {
  side: number;
  geom: MeshGeometryInput;
  words: Uint32Array;
  minY: number;
  maxY: number;
}

/** A block's geometry arrays and the per-cell inputs of the layer planner, at one LOD. */
function blockView(src: BlockSource, lod: BlockLod, fullResNormals = false): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint16Array; view: CellView } {
  const data: LandblockData = { heights: src.heights, terrain: src.terrain, landHeightTable: src.landHeightTable, landblockId: src.landblockId };
  if (lod.sideCells === 8) {
    const m = new LandblockMesh(data, lod.stitch);
    const { positions, normals, uvs, indices } = m.geometry;
    return { positions, normals, uvs, indices, view: { side: 8, positions, cellTerrainTypes: m.cellTerrainTypes, cellRoadMasks: m.cellRoadMasks, cellCornerTerrainTypes: m.cellCornerTerrainTypes, cellCornerRoadBits: m.cellCornerRoadBits } };
  }
  // A reduced block (side 4 / 2 / 1) takes the full-resolution grid's normals when asked (far shading, docs/acgl2-dropped-enhanced.md section 10): only the normals move, never the positions, UVs or indices.
  const m = buildLandblockLod(data, lod, { fullResNormals });
  const { positions, normals, uvs, indices } = m.geometry;
  return { positions, normals, uvs, indices, view: { side: lod.sideCells, positions, cellTerrainTypes: m.cellTerrainTypes, cellRoadMasks: m.cellRoadMasks, cellCornerTerrainTypes: m.cellCornerTerrainTypes, cellCornerRoadBits: m.cellCornerRoadBits } };
}

/** What `planCellLayers` decides for every cell of a block at a LOD (the planner the three.js path shares; tests and tools read it). */
export function planBlockLayers(src: BlockSource, lod: BlockLod, texMerge: LayerTexMerge): CellLayers {
  return planCellLayers(blockView(src, lod).view, texMerge);
}

/**
 * Build one block's geometry and packed layer words (layer ids still dat ids; call `remapLayers`). `fullResNormals` (far shading, FrameInput.farShading): a reduced block is lit from the
 * full-resolution normals; a full-resolution block (side 8) already is, so it is the same either way. Default false: the retail coarse normals, byte for byte.
 */
export function buildTerrainGeometry(src: BlockSource, lod: BlockLod, texMerge: LayerTexMerge, fullResNormals = false): TerrainGeometry {
  const { positions, normals, uvs, indices, view } = blockView(src, lod, fullResNormals);
  // Winding: the same order `ModelLib.addMesh` gives models (world-geom's, two indices swapped; back faces culled, the host's view
  // carries the AC -> Y-up mirror), i.e. the right-handed cross product of a ground triangle points DOWN. Terrain index order comes from the three.js
  // path, which draws it double sided and so never needed to agree: wind every triangle that way.
  windDown(positions, indices);
  const plan = planCellLayers(view, texMerge);
  const words = packCellLayers(plan);
  let minY = Infinity, maxY = -Infinity;
  for (let i = 1; i < positions.length; i += 3) { if (positions[i] < minY) minY = positions[i]; if (positions[i] > maxY) maxY = positions[i]; }
  return {
    side: lod.sideCells,
    geom: { positions, normals, uvs, indices, surfaceIndices: new Uint8Array(indices.length / 3) },
    words, minY, maxY,
  };
}

/**
 * Make every ground triangle's right-handed normal point DOWN (cross.y < 0): swap two indices of each triangle that points up. The
 * terrain is a heightfield, so "down" is a per-triangle fact; the three.js index order mixes both windings (it draws double sided).
 */
export function windDown(positions: Float32Array, indices: Uint16Array): void {
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const ux = positions[b] - positions[a], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vz = positions[c + 2] - positions[a + 2];
    const ny = uz * vx - ux * vz;
    if (ny > 0) { const tmp = indices[t + 1]; indices[t + 1] = indices[t + 2]; indices[t + 2] = tmp; }
  }
}

/** Replace every 16-bit texture id field of packed cells by (layer + 1) from the given id -> layer maps (0 when unknown). */
export function remapLayers(words: Uint32Array, cells: number, terrain: ReadonlyMap<number, number>, alpha: ReadonlyMap<number, number>): void {
  const map = (low: number, m: ReadonlyMap<number, number>): number => (low === 0 ? 0 : (m.get(((PACKED_TEXTURE_HIGH << 16) | low) >>> 0) ?? 0) + 0);
  const lo = (w: number): number => w & 0xffff, hi = (w: number): number => w >>> 16;
  for (let c = 0; c < cells; c++) {
    const o = c * PACKED_WORDS_PER_CELL;
    words[o + 1] = (map(lo(words[o + 1]), terrain) | (map(hi(words[o + 1]), terrain) << 16)) >>> 0;
    words[o + 2] = (map(lo(words[o + 2]), terrain) | (map(hi(words[o + 2]), terrain) << 16)) >>> 0;
    // w3: low = base terrain texture; the high half (blend types) stays.
    words[o + 3] = ((words[o + 3] & 0xffff0000) | map(lo(words[o + 3]), terrain)) >>> 0;
    words[o + 4] = (map(lo(words[o + 4]), alpha) | (map(hi(words[o + 4]), alpha) << 16)) >>> 0;
    words[o + 5] = (map(lo(words[o + 5]), alpha) | (map(hi(words[o + 5]), alpha) << 16)) >>> 0;
    words[o + 6] = map(lo(words[o + 6]), alpha) >>> 0;
  }
}

/** Nearest-neighbour resample (terrain and alpha-map arrays are one bucket each, so every image must share a size). */
export function resizeNearest(img: RgbaImage, w: number, h: number): RgbaImage {
  if (img.width === w && img.height === h) return img;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / w));
      const s = (sy * img.width + sx) * 4, d = (y * w + x) * 4;
      out[d] = img.data[s]; out[d + 1] = img.data[s + 1]; out[d + 2] = img.data[s + 2]; out[d + 3] = img.data[s + 3];
    }
  }
  return { data: out, width: w, height: h };
}

/** The terrain and alpha-map layers of a region: texture id -> array layer + 1. */
export class TerrainTextures {
  readonly terrainLayer = new Map<number, number>();
  readonly alphaLayer = new Map<number, number>();
  /** Images whose size was not the array's (resampled), for the report. */
  resized = 0;
  private size = [0, 0];
  private asize = [0, 0];

  constructor(readonly terrain: TextureArrays, readonly alpha: TextureArrays, private readonly decoder: TextureDecoder) {}

  private add(arr: TextureArrays, map: Map<number, number>, id: number, size: number[], clamp: boolean): void {
    if (map.has(id) || id === 0) return;
    let img: RgbaImage | null = null;
    try { img = this.decoder.getRGBA(id); } catch { img = null; }
    if (!img) return;
    if (size[0] === 0) { size[0] = img.width; size[1] = img.height; }
    if (img.width !== size[0] || img.height !== size[1]) { img = resizeNearest(img, size[0], size[1]); this.resized++; }
    const h = arr.acquire(`${clamp ? 'a' : 't'}:${id}`, { width: img.width, height: img.height, wrap: clamp ? 'clamp' : 'repeat' }, img.data);
    if (h) map.set(id, h.layer + 1);
  }

  /** Load every terrain texture and every alpha map the region's TexMerge names. */
  load(texMerge: LayerTexMerge): void {
    for (const d of texMerge.terrainDesc) this.add(this.terrain, this.terrainLayer, d.terrainTex.texGID, this.size, false);
    for (const m of texMerge.cornerTerrainMaps) this.add(this.alpha, this.alphaLayer, m.texGID, this.asize, true);
    for (const m of texMerge.sideTerrainMaps) this.add(this.alpha, this.alphaLayer, m.texGID, this.asize, true);
    for (const m of texMerge.roadMaps) this.add(this.alpha, this.alphaLayer, m.roadTexGID, this.asize, true);
  }
}

/**
 * The RGBA32UI per-cell layer texture: CELL_BLOCKS_PER_ROW blocks per texture row (unit TEX_UNIT_CELLS), block slot s at texel x =
 * (s % 8) * 128, row s >> 3. That is slot-major in `data`, so a slot's words are contiguous and a texture row is 8 slots. Dirty by texture row.
 */
export class CellLayerTexture {
  readonly data = new Uint32Array(MAX_BLOCKS * WORDS_PER_BLOCK);
  private readonly dirty = new Uint8Array(CELL_ROWS);
  private tex: WebGLTexture | null = null;
  private lost = true;
  uploadCalls = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {}

  get texture(): WebGLTexture | null { return this.tex; }

  /** Upload work the next `flush()` would do: dirty rows, or 1 when the GL texture is missing (first flush, or after a context loss). 0 = what the GPU holds is current. */
  get pendingRows(): number {
    if (this.lost || !this.tex) return 1;
    let n = 0;
    for (let r = 0; r < CELL_ROWS; r++) if (this.dirty[r]) n++;
    return n;
  }

  /** Write a block slot's packed cells (the rest of the slot's span is cleared). */
  setRow(slot: number, words: Uint32Array): void {
    const o = slot * WORDS_PER_BLOCK;
    this.data.fill(0, o, o + WORDS_PER_BLOCK);
    this.data.set(words.subarray(0, Math.min(words.length, WORDS_PER_BLOCK)), o);
    this.dirty[slot / CELL_BLOCKS_PER_ROW | 0] = 1;
  }

  clearRow(slot: number): void { this.data.fill(0, slot * WORDS_PER_BLOCK, (slot + 1) * WORDS_PER_BLOCK); this.dirty[slot / CELL_BLOCKS_PER_ROW | 0] = 1; }

  /** The GL texture is gone (context loss): the next flush re-creates it and re-uploads every row. */
  markLost(): void { this.tex = null; this.lost = true; this.dirty.fill(1); }

  flush(): void {
    const gl = this.gl;
    if (this.lost || !this.tex) {
      this.cache.unpackDefaults();
      const t = gl.createTexture();
      this.cache.bindTexture2D(TEX_UNIT_CELLS, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, CELL_TEXELS_PER_ROW, CELL_ROWS);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CELL_TEXELS_PER_ROW, CELL_ROWS, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.data);
      this.cache.note(7);
      this.uploadCalls++;
      this.tex = t; this.lost = false; this.dirty.fill(0);
      return;
    }
    const rowWords = WORDS_PER_BLOCK * CELL_BLOCKS_PER_ROW;
    let r = 0;
    let bound = false;
    while (r < CELL_ROWS) {
      if (!this.dirty[r]) { r++; continue; }
      let e = r;
      while (e < CELL_ROWS && this.dirty[e]) e++;
      // bindTexture2D returns early when its shadow already holds the texture, WITHOUT making the unit active: select the unit explicitly
      // (as DataTextures.flush does), or the rows go to the active unit's texture.
      if (!bound) { this.cache.unpackDefaults(); this.cache.bindTexture2D(TEX_UNIT_CELLS, this.tex); this.cache.activeTexture(TEX_UNIT_CELLS); bound = true; }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, CELL_TEXELS_PER_ROW, e - r, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.data.subarray(r * rowWords, e * rowWords));
      this.cache.note();
      this.uploadCalls++;
      this.dirty.fill(0, r, e);
      r = e;
    }
  }

  dispose(): void { if (this.tex) this.gl.deleteTexture(this.tex); this.tex = null; }
}
