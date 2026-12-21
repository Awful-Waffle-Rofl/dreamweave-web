/**
 * The grass covered mask: ground that a static object's flat surface lies on (paving, a plaza, a portal platform) grows no passive grass, whatever terrain type the cells under it have.
 * The rule (grass/contract.ts GRASS_COVER_*): a triangle of a static or building part that faces up or down (|normal.y| > 0.9), whose centroid is within [-0.25, +0.6] m of the terrain, covers the 1 m
 * texels whose centres lie within 0.3 m of it; the World records those triangles as parts are added and rasterizes them against the block's terrain on demand; GrassField packs the blocks' masks into
 * the `Grass` block's `g_cov` bits; the grass vertex stage rejects a point whose bit is set (shaders/grassGround.ts `grassCovered`, run on the real GL in tools/lib/acgl2-smoke-page.ts scenario 8b5).
 */
import { describe, expect, it } from 'vitest';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { GRASS_COVER_OFFSET, GRASS_COVER_SIDE, GRASS_COVER_VEC4, GRASS_BLOCK_FLOATS, GRASS_WIN_BACK, GRASS_CELL_M } from '../packages/acgl2/src/grass/contract.js';
import { PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.js';
import { createGrassRecord } from '@ac/world-geom/records/grass.js';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { PART_SCENERY } from '../packages/acgl2/src/world/World.js';
import { FakeSrc, block } from './_harness/grassFixtures.ts';
import { addChain, addMesh, blockId, makeRec, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const BX = 7, BY = 9, OX = BX * 192, OZ = BY * 192, GROUND = 20; // raw height 10 with no table is 20 m
const flatTerrain = (id: number) => ({ landblockId: id, heights: new Array<number>(81).fill(10), terrain: new Array<number>(81).fill(1 << 2) });

/** A mesh whose geometry (the CPU copy the World reads) is the given triangles; returns the rec of a one-part object of it. */
function objectOf(r: Rig, objId: number, positions: number[], indices: number[]) {
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
  (r.meshes[mesh] as unknown as Record<string, unknown>).geom = { positions: Float32Array.from(positions), indices: Uint16Array.from(indices) };
  return makeRec(objId, [addChain(r, [mesh])]);
}
/** A 6 x 6 m horizontal slab at local height y: two triangles. */
const slab = (y: number) => ({ positions: [0, y, 0, 6, y, 0, 6, y, 6, 0, y, 6], indices: [0, 1, 2, 0, 2, 3] });
const at = (x: number, y: number, z: number): Float64Array => new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
const covered = (mask: Uint8Array): Array<[number, number]> => { const o: Array<[number, number]> = []; for (let i = 0; i < mask.length; i++) if (mask[i]) o.push([i % GRASS_COVER_SIDE, Math.floor(i / GRASS_COVER_SIDE)]); return o; };
const count = (mask: Uint8Array | null): number => (mask ? covered(mask).length : 0);

function world() {
  const r = rig();
  const id = blockId(BX, BY);
  const slot = r.w.addBlock(id);
  r.w.setBlockTerrain(slot, flatTerrain(id));
  return { r, w: r.w, slot, id };
}

describe('the World records flat near-ground surfaces of the objects placed on a block', () => {
  it('covers exactly the texels of a slab lying on the ground (x 30..36, z 50..56 block-local = columns 30..35, rows 50..55)', () => {
    const { r, w, slot } = world();
    const g = slab(0.1);
    w.addObject(slot, objectOf(r, 1, g.positions, g.indices), at(OX + 30, GROUND, OZ + 50));
    const m = w.grassCoverMask(BX, BY)!;
    expect(m).not.toBeNull();
    const cells = covered(m);
    expect(cells.length).toBe(36);
    expect(cells.every(([x, z]) => x >= 30 && x <= 35 && z >= 50 && z <= 55)).toBe(true);
  });

  it('covers nothing for a surface 3 m up (a roof) or 0.4 m below the ground, and covers one sunk 0.2 m (a paving stone set into the turf)', () => {
    for (const [dy, want] of [[3, 0], [-0.5, 0], [-0.3, 36], [0.4, 36]] as const) {
      const { r, w, slot } = world();
      const g = slab(0.1);
      w.addObject(slot, objectOf(r, 1, g.positions, g.indices), at(OX + 30, GROUND + dy, OZ + 50));
      expect(count(w.grassCoverMask(BX, BY)), `dy ${dy}`).toBe(want);
    }
  });

  it('follows the object\'s yaw: a slab turned a quarter turn covers the rotated footprint', () => {
    const { r, w, slot } = world();
    const g = slab(0.1);
    // local (x, y, z) -> (z + tx, y + ty, -x + tz): the 6 x 6 slab spans x tx..tx+6, z tz-6..tz
    const yaw = new Float64Array([0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, OX + 40, GROUND, OZ + 80, 1]);
    w.addObject(slot, objectOf(r, 1, g.positions, g.indices), yaw);
    const cells = covered(w.grassCoverMask(BX, BY)!);
    expect(cells.length).toBe(36);
    expect(cells.every(([x, z]) => x >= 40 && x <= 45 && z >= 74 && z <= 79)).toBe(true);
  });

  it('a wall (vertical triangles), a tilted object and a scenery part cover nothing', () => {
    const wall = { positions: [0, 0, 0, 6, 0, 0, 6, 3, 0, 0, 3, 0], indices: [0, 1, 2, 0, 2, 3] };
    { const { r, w, slot } = world(); w.addObject(slot, objectOf(r, 1, wall.positions, wall.indices), at(OX + 30, GROUND, OZ + 50)); expect(w.grassCoverMask(BX, BY)).toBeNull(); }
    { // the slab laid on its side by a quarter turn about x: its triangles are vertical now
      const { r, w, slot } = world(); const g = slab(0.1);
      w.addObject(slot, objectOf(r, 1, g.positions, g.indices), new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, OX + 30, GROUND + 3, OZ + 50, 1]));
      expect(w.grassCoverMask(BX, BY)).toBeNull();
    }
    { const { r, w, slot } = world(); const g = slab(0.1); w.addObject(slot, objectOf(r, 1, g.positions, g.indices), at(OX + 30, GROUND, OZ + 50), PART_SCENERY); expect(w.grassCoverMask(BX, BY)).toBeNull(); }
  });

  it('is order independent (terrain attached after the object), moves the generation, and clearObjects removes it', () => {
    const r = rig();
    const w = r.w, id = blockId(BX, BY), slot = w.addBlock(id);
    const g = slab(0.1);
    const g0 = w.grassGeneration();
    w.addObject(slot, objectOf(r, 1, g.positions, g.indices), at(OX + 30, GROUND, OZ + 50));
    expect(w.grassGeneration()).not.toBe(g0); // the grass repacks when a covering object arrives
    expect(w.grassCoverMask(BX, BY)).toBeNull(); // no terrain yet: nothing to judge "near the ground" against
    w.setBlockTerrain(slot, flatTerrain(id));
    expect(count(w.grassCoverMask(BX, BY))).toBe(36);
    const g1 = w.grassGeneration();
    w.clearObjects(slot);
    expect(w.grassGeneration()).not.toBe(g1);
    expect(w.grassCoverMask(BX, BY)).toBeNull();
  });

  it('an edge within the 0.3 m dilation still covers a texel whose centre is just outside, and one 0.75 m outside is clear', () => {
    const { r, w, slot } = world();
    const g = slab(0.1);
    w.addObject(slot, objectOf(r, 1, g.positions, g.indices), at(OX + 30.25, GROUND, OZ + 50)); // spans x 30.25..36.25: centre 30.5 is inside; 29.5 is 0.75 out; 36.5 is 0.25 out
    const cells = covered(w.grassCoverMask(BX, BY)!);
    const cols = new Set(cells.map(([x]) => x));
    expect(cols.has(30)).toBe(true);
    expect(cols.has(36)).toBe(true); // 0.25 m outside: inside the 0.3 m dilation
    expect(cols.has(29)).toBe(false);
    expect(cols.has(37)).toBe(false);
  });
});

describe('the field packs the covered masks into the Grass block', () => {
  const bit = (f: GrassField, i: number): boolean => ((new Uint32Array(f.data.buffer, GRASS_COVER_OFFSET * 4, GRASS_COVER_VEC4 * 4))[i >> 5] >>> (i & 31) & 1) === 1;
  const popcount = (f: GrassField): number => { let n = 0; const w = new Uint32Array(f.data.buffer, GRASS_COVER_OFFSET * 4, GRASS_COVER_VEC4 * 4); for (const x of w) { let v = x; while (v) { n += v & 1; v >>>= 1; } } return n; };

  it('the block is the vertices, the cells and the mask words, and the mask is one bit per 1 m square of the 192 m window', () => {
    expect(GRASS_COVER_SIDE).toBe(192);
    expect(GRASS_COVER_VEC4 * 128).toBe(GRASS_COVER_SIDE * GRASS_COVER_SIDE);
    expect(GRASS_BLOCK_FLOATS).toBe(GRASS_COVER_OFFSET + GRASS_COVER_VEC4 * 4);
    expect(new GrassField().data.length).toBe(GRASS_BLOCK_FLOATS);
  });

  it('puts a block\'s covered texel at the bit of its window position (row * 192 + column, rows north) and nothing else', () => {
    const src = new FakeSrc();
    const bx = 2, bz = 3;
    src.put(bx, bz, block(() => 1, () => 1 << 2));
    const mask = new Uint8Array(GRASS_COVER_SIDE * GRASS_COVER_SIDE);
    mask[57 * GRASS_COVER_SIDE + 100] = 1; // block-local x 100 m, z 57 m
    (src as unknown as { grassCoverMask: (x: number, z: number) => Uint8Array | null }).grassCoverMask = (x, z) => (x === bx && z === bz ? mask : null);
    const f = new GrassField();
    const camX = bx * 192 + 100, camZ = bz * 192 + 60;
    f.update(camX, camZ, src);
    const ox = Math.floor(camX / GRASS_CELL_M) - GRASS_WIN_BACK, oz = Math.floor(camZ / GRASS_CELL_M) - GRASS_WIN_BACK;
    const wx = bx * 192 + 100 - ox * GRASS_CELL_M, wz = bz * 192 + 57 - oz * GRASS_CELL_M;
    expect(popcount(f)).toBe(1);
    expect(bit(f, wz * GRASS_COVER_SIDE + wx)).toBe(true);
  });

  it('packs nothing for a source without a mask, and clears a mask that went away when the source changes (no stale bits)', () => {
    const src = new FakeSrc();
    src.put(2, 3, block(() => 1, () => 1 << 2));
    const mask = new Uint8Array(GRASS_COVER_SIDE * GRASS_COVER_SIDE).fill(1);
    const f = new GrassField();
    f.update(2 * 192 + 96, 3 * 192 + 96, src);
    expect(popcount(f)).toBe(0);
    (src as unknown as { grassCoverMask: (x: number, z: number) => Uint8Array | null }).grassCoverMask = (x, z) => (x === 2 && z === 3 ? mask : null);
    src.gen++;
    f.update(2 * 192 + 96, 3 * 192 + 96, src);
    expect(popcount(f)).toBeGreaterThan(0);
    (src as unknown as { grassCoverMask: (x: number, z: number) => Uint8Array | null }).grassCoverMask = () => null;
    src.gen++;
    f.update(2 * 192 + 96, 3 * 192 + 96, src);
    expect(popcount(f)).toBe(0);
  });

  it('a full-block mask lights exactly the 192 x 192 texels of that block that fall in the window (the window straddling two blocks takes each one\'s own)', () => {
    const src = new FakeSrc();
    for (const [x, z] of [[2, 3], [3, 3]]) src.put(x, z, block(() => 1, () => 1 << 2));
    const full = new Uint8Array(GRASS_COVER_SIDE * GRASS_COVER_SIDE).fill(1);
    (src as unknown as { grassCoverMask: (x: number, z: number) => Uint8Array | null }).grassCoverMask = (x, z) => (x === 3 && z === 3 ? full : null);
    const f = new GrassField();
    const camX = 3 * 192 - 10; // 10 m west of the block boundary: the window reaches into block (3, 3) by its east cells
    f.update(camX, 3 * 192 + 96, src);
    const ox = Math.floor(camX / GRASS_CELL_M) - GRASS_WIN_BACK;
    const inWindowColumns = ox * GRASS_CELL_M + GRASS_COVER_SIDE - 3 * 192; // window metres east of the boundary
    const oz = Math.floor((3 * 192 + 96) / GRASS_CELL_M) - GRASS_WIN_BACK;
    const rowsIn = Math.min(oz * GRASS_CELL_M + GRASS_COVER_SIDE, 4 * 192) - Math.max(oz * GRASS_CELL_M, 3 * 192); // window metres inside block row 3
    expect(popcount(f)).toBe(inWindowColumns * rowsIn);
  });

  it('the cover switch (setCover, the knobs.grassCover shot) leaves the masks out and brings them back, and so does turning the ground read off', () => {
    const src = new FakeSrc();
    src.put(2, 3, block(() => 1, () => 1 << 2));
    const full = new Uint8Array(GRASS_COVER_SIDE * GRASS_COVER_SIDE).fill(1);
    (src as unknown as { grassCoverMask: (x: number, z: number) => Uint8Array | null }).grassCoverMask = (x, z) => (x === 2 && z === 3 ? full : null);
    const f = new GrassField();
    const cx = Math.floor((2 * 192 + 96) / GRASS_CELL_M), cz = Math.floor((3 * 192 + 96) / GRASS_CELL_M); // the same camera cell every time: only the switches repack
    f.updateCell(cx, cz, src);
    const on = popcount(f);
    expect(on).toBeGreaterThan(0);
    f.setCover(false);
    expect(f.updateCell(cx, cz, src)).toBe(true);
    expect(popcount(f)).toBe(0);
    f.setCover(true);
    f.updateCell(cx, cz, src);
    expect(popcount(f)).toBe(on);
    f.setGround(false);
    f.updateCell(cx, cz, src);
    expect(popcount(f)).toBe(0); // the ground switch is the whole "placement as it was"
  });
});

describe('the host hands the covering switch to the grass input', () => {
  it('knobs.grassCover = false reaches GrassInput.cover; anything else leaves the shipped placement', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    h.frame({ effects: { ...NO_EFFECTS, grass: true } }, 'high');
    expect(h.input(true, 0, null, null, null, false)!.cover).toBe(false);
    expect(h.input(true, 0, null, null, null, null)!.cover).toBeUndefined();
    expect(h.input(true, 0, null, null, null, true)!.cover).toBeUndefined();
  });
});
