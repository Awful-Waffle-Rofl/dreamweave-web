/**
 * Passive grass window (PoC): pure data, no GL, no three. Packs the `Grass` uniform block (contract.ts) from the terrain the World already holds: a 10 x 10 vertex / 9 x 9 cell window whose
 * south-west cell is the window centre cell minus GRASS_WIN_BACK on each axis (GrassPass picks the centre cell: the character's, with a cell of hysteresis). Rewritten only when the centre cell, the source or the source's generation changes; update() allocates nothing.
 *
 * World vertex (vx, vz) is (blockX * 8 + col, blockY * 8 + row) in 24 m units (the mapping WaterField.addBlock uses), the terrain byte is type in bits 2-6 and road in bits 0-1, and a
 * block's vertex (col, row) is at `col * 9 + row`. A vertex on a block edge exists in both neighbours (col/row 8 of one is 0 of the next): it is read from whichever is loaded.
 */
import { computeCellSplitDir } from '@ac/shared';
import {
  GRASS_BLOCK_FLOATS, GRASS_CELL_M, GRASS_CELL_OFFSET, GRASS_WIN_BACK, GRASS_WIN_CELLS, GRASS_WIN_VERTS, grassDensityOfType,
  type GrassFieldApi, type GrassTerrainSource,
} from './contract.js';

const BV = 8; // cells per block side
const VERTS = BV + 1; // vertices per block side

export class GrassField implements GrassFieldApi {
  readonly data = new Float32Array(GRASS_BLOCK_FLOATS);
  originVx = 0;
  originVz = 0;
  rebuilds = 0;
  /** Window cells packed with the land's block slot in the last repack. */
  groundCells = 0;
  /** Window cells whose block has terrain loaded in the last repack. */
  loadedCells = 0;
  /** The lowest and highest ground in the window, whole metres (rounded outwards), over the vertices that are loaded; 0, 0 when none is. */
  minY = 0;
  maxY = 0;
  private cx = NaN;
  private cz = NaN;
  private gen = NaN;
  private lastSrc: GrassTerrainSource | null = null;
  private ground = true;
  private packedGround = true;

  /** Whether the window carries the land's block slots (the ground read); a change repacks at the next update. */
  setGround(on: boolean): void { this.ground = on; }

  /** The last repack packed block slots (the ground knob was not off). */
  get groundArmed(): boolean { return this.packedGround; }

  update(x: number, z: number, src: GrassTerrainSource): boolean {
    return this.updateCell(Math.floor(x / GRASS_CELL_M), Math.floor(z / GRASS_CELL_M), src);
  }

  /** `update` for a window centre whose cell is already known: whole-number arguments, so a caller V8 does not inline passes them without boxing a double per call (the per-frame path, GrassPass.stage). */
  updateCell(cx: number, cz: number, src: GrassTerrainSource): boolean {
    const gen = src.grassGeneration();
    if (cx === this.cx && cz === this.cz && gen === this.gen && src === this.lastSrc && this.ground === this.packedGround) return false;
    this.packedGround = this.ground;
    this.cx = cx; this.cz = cz; this.gen = gen; this.lastSrc = src;
    const ox = cx - GRASS_WIN_BACK, oz = cz - GRASS_WIN_BACK;
    this.originVx = ox; this.originVz = oz;
    let lo = Infinity, hi = -Infinity;
    for (let r = 0; r < GRASS_WIN_VERTS; r++) {
      for (let c = 0; c < GRASS_WIN_VERTS; c++) {
        const o = (c + r * GRASS_WIN_VERTS) * 4;
        if (!this.packVertex(src, ox + c, oz + r, o)) continue;
        const h = this.data[o]!;
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    this.minY = lo <= hi ? Math.floor(lo) : 0; this.maxY = lo <= hi ? Math.ceil(hi) : 0;
    this.groundCells = 0; this.loadedCells = 0;
    for (let r = 0; r < GRASS_WIN_CELLS; r++) {
      for (let c = 0; c < GRASS_WIN_CELLS; c++) this.packCell(src, ox + c, oz + r, GRASS_CELL_OFFSET + (c + r * GRASS_WIN_CELLS) * 4);
    }
    this.rebuilds++;
    return true;
  }

  /** Read world vertex (vx, vz) from the block that owns it, or (on a shared edge) the neighbour that is loaded. An unloaded vertex is flat, bare, no road, of no terrain type (-1), and returns false. */
  private packVertex(src: GrassTerrainSource, vx: number, vz: number, o: number): boolean {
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
        return true;
      }
    }
    d[o] = 0; d[o + 1] = 0; d[o + 2] = 0; d[o + 3] = -1; // not 0, which is a terrain type (bare rock's list holds it)
    return false;
  }

  private packCell(src: GrassTerrainSource, wx: number, wz: number, o: number): void {
    const d = this.data;
    const bx = Math.floor(wx / BV), bz = Math.floor(wz / BV);
    const cellX = wx - bx * BV, cellY = wz - bz * BV;
    const inRange = bx >= 0 && bx <= 255 && bz >= 0 && bz <= 255;
    const loaded = inRange && src.grassTerrain(bx, bz) !== null;
    if (loaded) this.loadedCells++;
    d[o] = inRange && computeCellSplitDir(bx, bz, cellX, cellY) ? 1 : 0;
    d[o + 1] = !loaded || src.grassBuildingCell(bx, bz, cellX, cellY) ? 1 : 0;
    // The land's slot for this block (+ 1; 0 = none) and the cell's index in it: the grass program reads the land's own cell layers by them (shaders/grassGround.ts).
    const slot = loaded && this.packedGround && src.grassBlockSlot ? src.grassBlockSlot(bx, bz) : -1;
    d[o + 2] = slot >= 0 ? slot + 1 : 0;
    if (slot >= 0) this.groundCells++;
    d[o + 3] = slot >= 0 ? cellX + cellY * BV : 0;
  }
}
