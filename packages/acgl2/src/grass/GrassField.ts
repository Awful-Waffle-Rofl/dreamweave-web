/**
 * Passive grass window (PoC): pure data, no GL, no three. Packs the `Grass` uniform block (contract.ts) from the terrain the World already holds: an 9 x 9 vertex / 8 x 8 cell window whose
 * south-west cell is the camera's cell minus GRASS_WIN_BACK on each axis. Rewritten only when the camera's cell, the source or the source's generation changes; update() allocates nothing.
 *
 * World vertex (vx, vz) is (blockX * 8 + col, blockY * 8 + row) in 24 m units (the mapping WaterField.addBlock uses), the terrain byte is type in bits 2-6 and road in bits 0-1, and a
 * block's vertex (col, row) is at `col * 9 + row`. A vertex on a block edge exists in both neighbours (col/row 8 of one is 0 of the next): it is read from whichever is loaded.
 */
import { computeCellSplitDir } from '@ac/shared';
import {
  GRASS_BLOCK_FLOATS, GRASS_CELL_M, GRASS_CELL_OFFSET, GRASS_COVER_OFFSET, GRASS_COVER_SIDE, GRASS_COVER_VEC4, GRASS_WIN_BACK, GRASS_WIN_CELLS, GRASS_WIN_VERTS, grassDensityOfType,
  type GrassFieldApi, type GrassTerrainSource,
} from './contract.js';

const BV = 8; // cells per block side
const VERTS = BV + 1; // vertices per block side

export class GrassField implements GrassFieldApi {
  readonly data = new Float32Array(GRASS_BLOCK_FLOATS);
  /** The covered-mask words of `data` (g_cov): the same bytes seen as uints. */
  private readonly cov = new Uint32Array(this.data.buffer, GRASS_COVER_OFFSET * 4, GRASS_COVER_VEC4 * 4);
  originVx = 0;
  originVz = 0;
  rebuilds = 0;
  private cx = NaN;
  private cz = NaN;
  private gen = NaN;
  private lastSrc: GrassTerrainSource | null = null;
  private ground = true;
  private packedGround = true;
  private cover = true;
  private packedCover = true;

  /** Whether the window carries the land's block slots (the ground read); a change repacks at the next update. */
  setGround(on: boolean): void { this.ground = on; }

  /** Whether the window carries the covered masks (a static object's flat surface grows no grass); a change repacks at the next update. */
  setCover(on: boolean): void { this.cover = on; }

  update(camX: number, camZ: number, src: GrassTerrainSource): boolean {
    return this.updateCell(Math.floor(camX / GRASS_CELL_M), Math.floor(camZ / GRASS_CELL_M), src);
  }

  /** `update` for a camera whose cell is already known: whole-number arguments, so a caller V8 does not inline passes them without boxing a double per call (the per-frame path, GrassPass.stage). */
  updateCell(cx: number, cz: number, src: GrassTerrainSource): boolean {
    const gen = src.grassGeneration();
    if (cx === this.cx && cz === this.cz && gen === this.gen && src === this.lastSrc && this.ground === this.packedGround && this.cover === this.packedCover) return false;
    this.packedGround = this.ground;
    this.packedCover = this.cover;
    this.cx = cx; this.cz = cz; this.gen = gen; this.lastSrc = src;
    const ox = cx - GRASS_WIN_BACK, oz = cz - GRASS_WIN_BACK;
    this.originVx = ox; this.originVz = oz;
    for (let r = 0; r < GRASS_WIN_VERTS; r++) {
      for (let c = 0; c < GRASS_WIN_VERTS; c++) this.packVertex(src, ox + c, oz + r, (c + r * GRASS_WIN_VERTS) * 4);
    }
    for (let r = 0; r < GRASS_WIN_CELLS; r++) {
      for (let c = 0; c < GRASS_WIN_CELLS; c++) this.packCell(src, ox + c, oz + r, GRASS_CELL_OFFSET + (c + r * GRASS_WIN_CELLS) * 4);
    }
    this.packCover(src, ox, oz);
    this.rebuilds++;
    return true;
  }

  /** Copy the blocks' covered masks (texels of GRASS_COVER_M metres) into the window's bit field; a window cell is 24 / GRASS_COVER_M texels on a side. */
  private packCover(src: GrassTerrainSource, ox: number, oz: number): void {
    const cov = this.cov;
    cov.fill(0);
    if (!this.packedGround || !this.packedCover || src.grassCoverMask === undefined) return; // ground off = the placement as it was: no covered mask either
    const T = GRASS_CELL_M / 1; // texels per cell side (GRASS_COVER_M is 1)
    for (let r = 0; r < GRASS_WIN_CELLS; r++) {
      for (let c = 0; c < GRASS_WIN_CELLS; c++) {
        const wx = ox + c, wz = oz + r, bx = Math.floor(wx / BV), bz = Math.floor(wz / BV);
        if (bx < 0 || bx > 255 || bz < 0 || bz > 255) continue;
        const mask = src.grassCoverMask(bx, bz);
        if (mask === null) continue;
        const cellX = wx - bx * BV, cellY = wz - bz * BV;
        for (let ty = 0; ty < T; ty++) {
          const from = (cellY * T + ty) * (BV * T) + cellX * T, to = (r * T + ty) * GRASS_COVER_SIDE + c * T;
          for (let tx = 0; tx < T; tx++) if (mask[from + tx] !== 0) { const i = to + tx; cov[i >> 5] |= 1 << (i & 31); }
        }
      }
    }
  }

  /** Read world vertex (vx, vz) from the block that owns it, or (on a shared edge) the neighbour that is loaded. An unloaded vertex is flat, bare, no road. */
  private packVertex(src: GrassTerrainSource, vx: number, vz: number, o: number): void {
    const d = this.data;
    const bx0 = Math.floor(vx / BV), bz0 = Math.floor(vz / BV);
    const col0 = vx - bx0 * BV, row0 = vz - bz0 * BV;
    // Candidates: the owning block, then the block to the west and/or south for a vertex on a block's west/south edge (it is col/row 8 of that one).
    const nx = col0 === 0 ? 2 : 1, nz = row0 === 0 ? 2 : 1;
    for (let j = 0; j < nz; j++) {
      const bz = bz0 - j;
      if (bz < 0 || bz > 255) continue;
      const row = j === 0 ? row0 : BV;
      for (let i = 0; i < nx; i++) {
        const bx = bx0 - i;
        if (bx < 0 || bx > 255) continue;
        const t = src.grassTerrain(bx, bz);
        if (t === null || t.heights.length < VERTS * VERTS || t.terrain.length < VERTS * VERTS) continue;
        const col = i === 0 ? col0 : BV;
        const k = col * VERTS + row;
        const tbl = t.landHeightTable;
        const b = t.terrain[k];
        const type = (b >> 2) & 0x1f;
        const road = (b & 3) !== 0;
        d[o] = tbl ? tbl[t.heights[k]] : t.heights[k] * 2;
        d[o + 1] = grassDensityOfType(type); // a road vertex keeps its own type's density: the road weight (d[o + 2]) alone makes the road surface bare
        d[o + 2] = road ? 1 : 0;
        d[o + 3] = type;
        return;
      }
    }
    d[o] = 0; d[o + 1] = 0; d[o + 2] = 0; d[o + 3] = 0;
  }

  private packCell(src: GrassTerrainSource, wx: number, wz: number, o: number): void {
    const d = this.data;
    const bx = Math.floor(wx / BV), bz = Math.floor(wz / BV);
    const cellX = wx - bx * BV, cellY = wz - bz * BV;
    const inRange = bx >= 0 && bx <= 255 && bz >= 0 && bz <= 255;
    const loaded = inRange && src.grassTerrain(bx, bz) !== null;
    d[o] = inRange && computeCellSplitDir(bx, bz, cellX, cellY) ? 1 : 0;
    d[o + 1] = !loaded || src.grassBuildingCell(bx, bz, cellX, cellY) ? 1 : 0;
    // The land's slot for this block (+ 1; 0 = none) and the cell's index in it: the grass program reads the land's own cell layers by them (shaders/grassGround.ts).
    const slot = loaded && this.packedGround && src.grassBlockSlot ? src.grassBlockSlot(bx, bz) : -1;
    d[o + 2] = slot >= 0 ? slot + 1 : 0;
    d[o + 3] = slot >= 0 ? cellX + cellY * BV : 0;
  }
}
