/**
 * Passive grass window (grass/GrassField.ts): addressing across block edges, height / density / road packing, the split bit against world-geom's split rule AND the diagonal
 * LandblockMesh.buildGeometry draws, building and unloaded exclusion, repack only on a cell or generation change, and the World as the GrassTerrainSource.
 */
import { describe, expect, it } from 'vitest';
import { computeCellSplitDir } from '@ac/shared';
import { LandblockMesh } from '../packages/world-geom/src/index.js';
import {
  GRASS_BLOCK_FLOATS, GRASS_CELL_OFFSET, GRASS_CELL_VEC4, GRASS_WIN_BACK, grassCellIndex, grassVtxIndex,
} from '../packages/acgl2/src/grass/contract.js';
import { FakeSrc, block } from './_harness/grassFixtures.ts';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { blockId, rig } from './_harness/acgl2WorldRig.ts';

const GRASSLAND = 1, ROCK = 20;
const byteOf = (type: number, road = 0): number => (type << 2) | road;
const TABLE = Float32Array.from({ length: 256 }, (_, i) => i * 3 + 0.5);

const vo = (c: number, r: number): number => grassVtxIndex(c, r) * 4;
const co = (c: number, r: number): number => GRASS_CELL_OFFSET + grassCellIndex(c, r) * 4;

describe('GrassField window', () => {
  it('addresses the window from centre cell - GRASS_WIN_BACK and reads a shared edge vertex from whichever neighbour is loaded', () => {
    const src = new FakeSrc();
    src.put(10, 10, block((c, r) => c * 10 + r, () => byteOf(GRASSLAND), TABLE)); // height index encodes (col, row)
    const f = new GrassField();
    expect(f.data.length).toBe(GRASS_BLOCK_FLOATS);
    // Centre cell (82, 83): window SW cell = (82 - BACK, 83 - BACK), so window vertex (c, r) is world vertex (82 - BACK + c, 83 - BACK + r); `wv` addresses a WORLD vertex.
    const camX = 82 * 24 + 5, camZ = 83 * 24 + 5;
    const wv = (vx: number, vz: number): number => vo(vx - (82 - GRASS_WIN_BACK), vz - (83 - GRASS_WIN_BACK));
    expect(f.update(camX, camZ, src)).toBe(true);
    expect(f.originVx).toBe(82 - GRASS_WIN_BACK);
    expect(f.originVz).toBe(83 - GRASS_WIN_BACK);
    expect(f.data[wv(80, 80)]).toBe(TABLE[0]); // world (80, 80) = block 10 col 0 row 0
    expect(f.data[wv(80, 80) + 1]).toBe(1);
    expect(f.data[wv(83, 83)]).toBe(TABLE[3 * 10 + 3]); // world (83, 83) = col 3 row 3
    expect(Array.from(f.data.subarray(wv(79, 83), wv(79, 83) + 4))).toEqual([0, 0, 0, -1]); // world vx 79 is block 9: unloaded, so of no terrain type (0 is one: bare rock)
    // Block 9 loads: its col 8 is world vx 80, a vertex block 10 also holds as col 0. Both loaded: both exist, the window shows a loaded one; world vx 79 is block 9 col 7.
    src.put(9, 10, block((c, r) => 100 + c * 10 + r, () => byteOf(GRASSLAND), TABLE));
    f.update(camX, camZ, src);
    expect(f.data[wv(79, 83)]).toBe(TABLE[100 + 7 * 10 + 3]);
    // The owner (block 10) drops: world vx 80 is still held by block 9 as col 8, so it must still be read, from there.
    src.drop(10, 10);
    f.update(camX, camZ, src);
    expect(f.data[wv(80, 83)]).toBe(TABLE[100 + 8 * 10 + 3]);
    // The same across the south edge, and the corner (both axes) read from the diagonal neighbour: block (9, 9) col 8 row 8 = world (80, 80).
    src.drop(9, 10);
    src.put(9, 9, block((c, r) => 200 + (c === 8 && r === 8 ? 7 : 0), () => byteOf(GRASSLAND), TABLE));
    f.update(camX, camZ, src);
    expect(f.data[wv(80, 80)]).toBe(TABLE[207]);
    // A vertex beyond the world edge (block -1) is unloaded rather than an error.
    const g = new GrassField();
    expect(() => g.update(5, 5, src)).not.toThrow();
    expect(g.data[vo(0, 0) + 1]).toBe(0);
  });

  it('packs height (table or raw * 2), density by type, road (the type\'s density kept, flag 1) and the type', () => {
    const src = new FakeSrc();
    src.put(5, 5, block((c, r) => c + r, (c, r) => (c === 2 ? byteOf(ROCK) : r === 6 ? byteOf(GRASSLAND, 1) : byteOf(GRASSLAND)), TABLE));
    src.put(6, 5, block((c, r) => c + r, () => byteOf(GRASSLAND), undefined)); // no table: raw * 2
    const f = new GrassField();
    // Window SW cell = block (5,5) origin (40, 40): centre cell (40 + BACK, 40 + BACK).
    f.update((40 + GRASS_WIN_BACK) * 24, (40 + GRASS_WIN_BACK) * 24, src);
    expect(f.originVx).toBe(40);
    expect(f.data[vo(1, 1)]).toBe(TABLE[2]);
    expect(Array.from(f.data.subarray(vo(1, 1), vo(1, 1) + 4))).toEqual([TABLE[2], 1, 0, GRASSLAND]);
    expect(Array.from(f.data.subarray(vo(2, 1), vo(2, 1) + 4))).toEqual([TABLE[3], 0, 0, ROCK]); // rock: bare
    expect(Array.from(f.data.subarray(vo(1, 6), vo(1, 6) + 4))).toEqual([TABLE[7], 1, 1, GRASSLAND]); // road bits: the road flag is 1 and the density is the type's own (the road surface is bare by the road weight, not by density)
    // Block (6,5) col 0 is world vx 48 = window col 8; with block 5's col 8 also loaded (same vertex) the window shows block 5 or 6, both fine; col 1 of block 6 is the window's last column.
    const g = new GrassField();
    src.drop(5, 5);
    g.update((40 + GRASS_WIN_BACK) * 24, (40 + GRASS_WIN_BACK) * 24, src);
    expect(g.data[vo(8, 0)]).toBe(0 * 2); // block 6 col 0 row 0, raw height 0
    expect(g.data[vo(8, 3)]).toBe(3 * 2); // raw * 2
  });

  it('the split bit is world-geom computeCellSplitDir and is the diagonal LandblockMesh.buildGeometry draws', () => {
    const src = new FakeSrc();
    for (const [bx, by] of [[0, 0], [17, 200], [254, 3], [128, 128]]) {
      src.put(bx, by, block((c, r) => c * 3 + r, () => byteOf(GRASSLAND), TABLE));
      const f = new GrassField();
      f.update((bx * 8 + GRASS_WIN_BACK) * 24, (by * 8 + GRASS_WIN_BACK) * 24, src); // the window starts at this block's origin: its 8 x 8 cells are the window's first eight columns and rows
      expect(f.originVx).toBe(bx * 8);
      const mesh = new LandblockMesh({ heights: src.grassTerrain(bx, by)!.heights as number[], terrain: src.grassTerrain(bx, by)!.terrain as number[], landHeightTable: TABLE, landblockId: ((bx << 24) | (by << 16) | 0xffff) >>> 0 });
      const idx = mesh.geometry.indices;
      let ones = 0;
      for (let x = 0; x < 8; x++) {
        for (let y = 0; y < 8; y++) {
          const bit = f.data[co(x, y)];
          expect(bit).toBe(computeCellSplitDir(bx, by, x, y) ? 1 : 0);
          const base = (x * 8 + y) * 6;
          const sw = x * 9 + y;
          // NW-SE diagonal: first triangle sw-nw-se; SW-NE diagonal: sw-nw-ne.
          const drawnNwSe = idx[base + 2] === sw + 9;
          expect(idx[base + 2] === sw + 10 || drawnNwSe).toBe(true);
          expect(bit, `block ${bx},${by} cell ${x},${y}`).toBe(drawnNwSe ? 1 : 0);
          ones += bit;
        }
      }
      expect(ones > 0 && ones < 64).toBe(true); // both diagonals occur: the check is not vacuous
    }
  });

  it('building cells and unloaded blocks mark the cell excluded; others are not', () => {
    const src = new FakeSrc();
    src.put(20, 20, block(() => 0, () => byteOf(GRASSLAND), TABLE));
    src.buildings.add((20 << 16) | (20 << 8) | (3 * 8 + 5)); // cellX 3, cellY 5
    const f = new GrassField();
    f.update((20 * 8 + GRASS_WIN_BACK) * 24, (20 * 8 + GRASS_WIN_BACK) * 24, src);
    expect(f.data[co(3, 5) + 1]).toBe(1);
    expect(f.data[co(5, 3) + 1]).toBe(0); // x and y are not swapped
    expect(f.data[co(0, 0) + 1]).toBe(0);
    // Slide the window one block east: block 21 is not loaded, so its cells are excluded.
    f.update((21 * 8 + GRASS_WIN_BACK) * 24, (20 * 8 + GRASS_WIN_BACK) * 24, src);
    for (let i = 0; i < GRASS_CELL_VEC4; i++) expect(f.data[GRASS_CELL_OFFSET + i * 4 + 1]).toBe(1);
    // Half and half: window straddling blocks 20 and 21 (block 20 loaded).
    f.update((20 * 8 + 4 + GRASS_WIN_BACK) * 24, (20 * 8 + GRASS_WIN_BACK) * 24, src);
    expect(f.data[co(0, 0) + 1]).toBe(0); // block 20 cell 4
    expect(f.data[co(4, 0) + 1]).toBe(1); // block 21
  });

  it('repacks only when the centre cell or the generation changes', () => {
    const src = new FakeSrc();
    src.put(30, 30, block(() => 0, () => byteOf(GRASSLAND), TABLE));
    const f = new GrassField();
    const x = 30 * 8 * 24 + 100, z = 30 * 8 * 24 + 100;
    expect(f.update(x, z, src)).toBe(true);
    expect(f.rebuilds).toBe(1);
    expect(f.update(x + 5, z + 7, src)).toBe(false); // same cell
    expect(f.update(x + 10, z, src)).toBe(false); // 110 / 24 is still cell 4
    expect(f.rebuilds).toBe(1);
    expect(f.update(x + 24, z, src)).toBe(true); // next cell
    expect(f.rebuilds).toBe(2);
    expect(f.update(x + 24, z, src)).toBe(false);
    src.gen++;
    expect(f.update(x + 24, z, src)).toBe(true); // generation moved
    expect(f.rebuilds).toBe(3);
    expect(f.update(x + 24, z - 25, src)).toBe(true); // the z axis too
    // A negative camera coordinate floors rather than truncates (cell -1, not 0).
    const h = new GrassField();
    h.update(-5, -5, src);
    expect(h.originVx).toBe(-1 - GRASS_WIN_BACK);
  });
});

describe('World as the GrassTerrainSource', () => {
  it('serves its terrain, building cells and a generation that moves on attach, building change and drop', () => {
    const r = rig();
    const w = r.w;
    const id = blockId(7, 9);
    expect(w.grassTerrain(7, 9)).toBeNull();
    expect(w.grassBuildingCell(7, 9, 1, 2)).toBe(false);
    const slot = w.addBlock(id);
    expect(w.grassTerrain(7, 9)).toBeNull(); // a slot with no terrain yet
    const g0 = w.grassGeneration();
    const heights = Array.from({ length: 81 }, (_, i) => i), terrain = Array.from({ length: 81 }, () => byteOf(GRASSLAND));
    w.setBlockTerrain(slot, { landblockId: id, heights, terrain, landHeightTable: TABLE });
    const g1 = w.grassGeneration();
    expect(g1).not.toBe(g0);
    const t = w.grassTerrain(7, 9)!;
    expect(t.heights).toBe(heights);
    expect(t.terrain).toBe(terrain);
    expect(t.landHeightTable).toBe(TABLE);
    expect(w.grassTerrain(8, 9)).toBeNull();
    w.setBuildingCells(slot, new Set([1 * 8 + 2]));
    expect(w.grassGeneration()).not.toBe(g1);
    expect(w.grassBuildingCell(7, 9, 1, 2)).toBe(true);
    expect(w.grassBuildingCell(7, 9, 2, 1)).toBe(false);
    // A GrassField on the real World sees the building cell and the heights.
    const f = new GrassField();
    f.update((7 * 8 + GRASS_WIN_BACK) * 24, (9 * 8 + GRASS_WIN_BACK) * 24, w);
    expect(f.data[co(1, 2) + 1]).toBe(1);
    expect(f.data[vo(0, 1)]).toBe(TABLE[1]);
    // Replacing the building set clears the old cells.
    w.setBuildingCells(slot, []);
    expect(w.grassBuildingCell(7, 9, 1, 2)).toBe(false);
    const g2 = w.grassGeneration();
    w.removeBlock(id);
    expect(w.grassGeneration()).not.toBe(g2);
    expect(w.grassTerrain(7, 9)).toBeNull();
    // Cells do not leak into a block that takes the slot next.
    const slotB = w.addBlock(id);
    w.setBuildingCells(slotB, new Set([1 * 8 + 2]));
    w.removeBlock(id);
    const id2 = blockId(40, 40), slot2 = w.addBlock(id2);
    w.setBlockTerrain(slot2, { landblockId: id2, heights, terrain });
    expect(w.grassBuildingCell(40, 40, 1, 2)).toBe(false);
  });
});
