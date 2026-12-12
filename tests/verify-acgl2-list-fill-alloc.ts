/**
 * acgl2 retail list fill (A4.1): zero allocation per frame once warm, in a scene that MOVES. Its own file, so the fill has not just run many scene shapes
 * in this worker before the probe starts, and the probe is the windowed one (tests/_harness/youngGrowth.ts) that a scavenge in the middle cannot blind.
 *
 * The loop alternates two cameras: parts cross degrade levels (a part flips between a 6 batch and a 3 batch mesh, so its surface-kind array changes
 * length) and the per-cell part counts change both ways (a cell's list shrinks and grows), the two paths a fixed camera never takes. Every part and cell
 * has been through both states in the warm-up, so what is measured is the steady state of a moving camera: nothing may be allocated.
 */
import { describe, expect, it } from 'vitest';
import { type CellFrameInput, PART_BUILDING, PART_CELL_MESH, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, World } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, frame, listRig, matrix, type ListRig } from './_harness/acgl2ListRig.ts';
import { makeRec } from './_harness/acgl2WorldRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
const CAM_A: [number, number, number] = [OX + 12, 2, OZ + 1];
const CAM_B: [number, number, number] = [OX + 78, 2, OZ + 90];
const CELL = (BLOCK | 0x100 | 1) >>> 0;

const lod = (g: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;

function cellFrameOf(ids: number[]): CellFrameInput {
  const a = new Uint32Array(64);
  ids.forEach((x, i) => { a[i] = x; });
  const set = { ids: a, count: ids.length, has: (id: number) => ids.includes(id) };
  return { mode: 1, frameNo: 1, landscape: true, drawn: set, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: { ids: new Uint32Array(64), count: 0 } };
}

/** Landscape parts on a 2 level degrade chain (near 6 batches, far 3), buildings among them, an env cell with a structure, stabs and a dynamic object. */
function busy(): { r: ListRig; parts: number[] } {
  const r = listRig({ dynamicParts: 16 });
  const slot = r.w.addBlock(BLOCK);
  const near = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 3 });
  const far = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 2 });
  const chain = addChain(r, [near, far], [lod(1, 0, 40, 30), lod(2, 30, 1e9, 1e9)]);
  const parts: number[] = [];
  for (let i = 0; i < 60; i++) {
    const x = OX + 6 + (i % 8) * 20, z = OZ + 6 + Math.floor(i / 8) * 24;
    parts.push(r.w.addPart(slot, chain, matrix(x, 2, z), x, 2, z, i % 9 === 0 ? PART_BUILDING : 0));
  }
  expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
  const z0 = OZ + 110;
  const structure = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { bucket: 1 });
  expect(r.w.addCellPart(CELL, addChain(r, [structure]), matrix(OX + 78, 2, z0), OX + 78, 2, z0, PART_CELL_MESH)).toBeGreaterThanOrEqual(0);
  const stab = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 4 });
  for (let k = 0; k < 4; k++) r.w.addCellPart(CELL, addChain(r, [stab]), matrix(OX + 70 + k * 6, 2, z0 + 3), OX + 70 + k * 6, 2, z0 + 3, 0);
  const h = r.w.dyn!.addObject(makeRec(90, [addChain(r, [near, far], [lod(1, 0, 40, 30), lod(2, 30, 1e9, 1e9)])]));
  expect(r.w.dyn!.setObjectPose(h, matrix(OX + 78, 2, z0 + 6), null, [CELL])).toBe(true);
  r.a.setCellFrame(cellFrameOf([CELL]));
  return { r, parts };
}

describe('acgl2 list fill: per-frame allocation under a moving camera', () => {
  it('culling two alternating cameras allocates nothing once warm (levels flip, per-cell counts change); positive controls prove the probe sees allocation', () => {
    const { r, parts } = busy();
    const fA = frame(CAM_A), fB = frame(CAM_B);
    // the loop really moves things: both cameras draw, with different counts, and part levels differ between them
    r.w.cull(fA); const countA = r.w.opaqueCount + r.w.alphaCount;
    r.w.cull(fB); const countB = r.w.opaqueCount + r.w.alphaCount;
    expect(countA).toBeGreaterThan(40);
    expect(countB).toBeGreaterThan(40);
    expect(countA).not.toBe(countB);
    let flips = 0;
    for (const p of parts) {
      const a = r.w.pickLevel(p, CAM_A[0], CAM_A[1], CAM_A[2], 0, World.objectDistance2dSq(0));
      const b = r.w.pickLevel(p, CAM_B[0], CAM_B[1], CAM_B[2], 0, World.objectDistance2dSq(0));
      if (a !== b) flips++;
    }
    expect(flips).toBeGreaterThan(5);
    expect(r.w.listStats.indoorCells).toBe(1);
    let t = 0;
    const once = (): void => { r.w.cull(t++ & 1 ? fB : fA); };
    for (let i = 0; i < 4000; i++) once(); // JIT warm-up, and every part and cell through both states
    const grow = r.w.growEvents;
    r.fake.setQuiet(true); // the fake itself then allocates nothing per GL call
    try {
      const delta = youngGrowth(once, 6000);
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      expect(r.w.growEvents).toBe(grow);
      // positive control 1: the probe measures a known allocation
      expect(controlGrowth()).toBeGreaterThan(250_000);
      // positive control 2: one small typed array allocated per frame inside this very loop is visible
      let keep: Float64Array | null = null;
      const control = youngGrowth(() => { once(); keep = new Float64Array(32); }, 6000);
      void keep;
      expect(control).toBeGreaterThan(250_000);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 120_000);
});
