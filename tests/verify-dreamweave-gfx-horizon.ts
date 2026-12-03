/**
 * Enhanced Graphics horizon ring, sector geometry (dreamweave/gfx/horizon/ringGeometry).
 */
import { describe, expect, it } from 'vitest';
import { RING_SAMPLE_CELLS, RING_SINK_M, buildRingSector, type RingBlockData } from '../packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.js';
import { LandblockMesh } from '../packages/renderer/src/terrain/LandblockMesh.js';

const hRaw = (bx: number, by: number, gx: number, gy: number): number => (bx * 7 + by * 13 + gx * 3 + gy * 5) % 200;
function block(bx: number, by: number, table?: Float32Array): RingBlockData {
  const heights = new Uint8Array(81), terrain = new Uint16Array(81);
  for (let gx = 0; gx < 9; gx++) for (let gy = 0; gy < 9; gy++) {
    heights[gx * 9 + gy] = hRaw(bx, by, gx, gy);
    terrain[gx * 9 + gy] = (((gx * 3 + gy) % 20) << 2) | 3 | 0x8000;
  }
  return { heights, terrain, landHeightTable: table };
}
const colorOf = (t: number): [number, number, number] => [t, t / 2, 1];
const base = (over: Record<string, unknown> = {}) => ({
  centerBlock: { x: 100, y: 100 }, innerRadiusBlocks: 3, outerRadiusM: 100000,
  sector: { x0: 90, y0: 90, x1: 110, y1: 110 }, heightsAt: (bx: number, by: number) => block(bx, by), colorOf, ...over,
});

describe('buildRingSector', () => {
  it('pins constants', () => { expect(RING_SAMPLE_CELLS).toBe(2); expect(RING_SINK_M).toBe(2.5); });
  it('(a) no vertex inside the inner square', () => {
    const g = buildRingSector(base());
    expect(g.positions.length).toBeGreaterThan(0);
    for (let k = 0; k < g.positions.length; k += 3) {
      const bx = Math.floor(g.positions[k] / 192), by = Math.floor(g.positions[k + 2] / 192);
      // a vertex on a block edge belongs to the neighbouring ring block, so the strict test is on the hole interior
      const inside = g.positions[k] > (100 - 3) * 192 && g.positions[k] < (100 + 4) * 192
        && g.positions[k + 2] > (100 - 3) * 192 && g.positions[k + 2] < (100 + 4) * 192;
      expect(inside, `vertex in block ${bx},${by}`).toBe(false);
    }
  });
  it('(b) a sector entirely past outerRadiusM is empty', () => {
    const g = buildRingSector(base({ outerRadiusM: 500, sector: { x0: 120, y0: 100, x1: 128, y1: 108 } }));
    expect(g.positions.length).toBe(0); expect(g.indices.length).toBe(0);
  });
  it('(c) vertex y = sampled height - 2.5 (raw*2 and table)', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 } }));
    const hs = [...g.positions].filter((_, k) => k % 3 === 1);
    const expected: number[] = [];
    for (let u = 0; u <= 4; u++) for (let v = 0; v <= 4; v++) expected.push(hRaw(104, 104, u * 2, v * 2) * 2 - 2.5);
    expect(hs.sort((p, q) => p - q)).toEqual(expected.sort((p, q) => p - q));
    const table = new Float32Array(256).map((_, k) => k * 0.5 + 7);
    const t = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 }, heightsAt: (bx: number, by: number) => block(bx, by, table) }));
    const te: number[] = [];
    for (let u = 0; u <= 4; u++) for (let v = 0; v <= 4; v++) te.push(table[hRaw(104, 104, u * 2, v * 2)] - 2.5);
    expect([...t.positions].filter((_, k) => k % 3 === 1).sort((p, q) => p - q)).toEqual(te.sort((p, q) => p - q));
  });
  it('(d) null heightsAt at the world edge leaves no vertex past it and does not throw', () => {
    const run = () => buildRingSector(base({
      centerBlock: { x: 240, y: 100 }, innerRadiusBlocks: 2, sector: { x0: 244, y0: 100, x1: 260, y1: 110 },
      heightsAt: (bx: number, by: number) => (bx >= 254 ? null : block(bx, by)),
    }));
    const g = run();
    expect(g.positions.length).toBeGreaterThan(0);
    for (let k = 0; k < g.positions.length; k += 3) expect(g.positions[k]).toBeLessThanOrEqual(254 * 192);
  });
  it('(e) normals are unit length and point up on a flat ring', () => {
    const g = buildRingSector(base());
    for (let k = 0; k < g.normals.length; k += 3) expect(Math.hypot(g.normals[k], g.normals[k + 1], g.normals[k + 2])).toBeCloseTo(1, 4);
    const flat = buildRingSector(base({ heightsAt: () => ({ heights: new Uint8Array(81).fill(10), terrain: new Uint16Array(81) }) }));
    for (let k = 1; k < flat.normals.length; k += 3) expect(flat.normals[k]).toBeCloseTo(1, 5);
  });
  it('colours come from terrain type bits 2-6 and indices are Uint32 and in range', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 105, y1: 105 } }));
    expect(g.indices).toBeInstanceOf(Uint32Array);
    expect(g.indices.length).toBe(4 * 4 * 6);
    expect(Math.max(...g.indices)).toBeLessThan(g.positions.length / 3);
    expect(g.positions.length / 3).toBe(25);
    // vertex (u=1,v=2) -> grid (2,4): word type = (2*3+4)%20 = 10 (asymmetric, so a transposed index differs)
    const n = [...Array(25).keys()].find((q) => g.positions[q * 3] === 104 * 192 + 48 && g.positions[q * 3 + 2] === 104 * 192 + 96)!;
    expect(g.colors[n * 3]).toBe(10);
  });
  it('outer radius boundary: block within reach kept, next one just beyond dropped', () => {
    // centre midpoint x = 100*192+96; block 105 nearest edge is 105*192, i.e. 4*192+96 = 864 m away.
    const at = (r: number) => buildRingSector(base({ outerRadiusM: r, innerRadiusBlocks: 3, sector: { x0: 104, y0: 100, x1: 106, y1: 101 } }));
    expect(at(863.9).positions.length / 3).toBe(25); // block 104 (672 m) only
    expect(at(864).positions.length / 3).toBe(9 * 5 - 0); // both blocks, welded
    expect(at(671.9).positions.length).toBe(0);
  });
  it('welds shared block edges (2 blocks -> 9x5 vertices)', () => {
    const g = buildRingSector(base({ sector: { x0: 104, y0: 104, x1: 106, y1: 105 } }));
    expect(g.positions.length / 3).toBe(9 * 5);
  });
  it('pins all 25 vertex world positions against the real terrain mesh (axis convention)', () => {
    const bx = 104, by = 107;
    const b = block(bx, by);
    const real = new LandblockMesh({ heights: Array.from(b.heights), terrain: Array.from(b.terrain), landblockId: ((bx << 24) | (by << 16) | 0xffff) >>> 0 });
    const g = buildRingSector(base({ sector: { x0: bx, y0: by, x1: bx + 1, y1: by + 1 } }));
    const rp = real.geometry.positions;
    for (let u = 0; u <= 4; u++) for (let v = 0; v <= 4; v++) {
      const gi = u * 2 * 9 + v * 2; // real index col*9+row
      const wx = bx * 192 + rp[gi * 3], wz = by * 192 + rp[gi * 3 + 2];
      const n = [...Array(25).keys()].find((q) => g.positions[q * 3] === wx && g.positions[q * 3 + 2] === wz);
      expect(n, `vertex ${u},${v}`).toBeDefined();
      expect(g.positions[n! * 3 + 1]).toBe(rp[gi * 3 + 1] - RING_SINK_M);
    }
  });
});
