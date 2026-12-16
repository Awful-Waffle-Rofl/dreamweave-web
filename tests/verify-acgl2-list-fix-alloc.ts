/**
 * acgl2 H12 list fix: `World.reuseStatic` allocates nothing per frame once warm, over a camera that stays still for a few frames, then moves, then returns (both the
 * reuse path and the camera-state change run). Its own file, so no earlier test in this worker has shaped the heap before the windowed probe starts.
 */
import { describe, expect, it } from 'vitest';
import { PART_BUILDING, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, frame, listRig, matrix } from './_harness/acgl2ListRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
const CAM_A: [number, number, number] = [OX + 12, 2, OZ + 1];
const CAM_B: [number, number, number] = [OX + 78, 2, OZ + 90];
const lod = (g: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;

describe('acgl2 list fix: per-frame allocation with reuseStatic on', () => {
  it('a camera that holds still, moves and returns allocates nothing once warm; a positive control proves the probe sees allocation', () => {
    const r = listRig({ dynamicParts: 16 });
    r.w.reuseStatic = true;
    const slot = r.w.addBlock(BLOCK);
    const near = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 3 });
    const far = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 2 });
    const chain = addChain(r, [near, far], [lod(1, 0, 40, 30), lod(2, 30, 1e9, 1e9)]);
    for (let i = 0; i < 60; i++) {
      const x = OX + 6 + (i % 8) * 20, z = OZ + 6 + Math.floor(i / 8) * 24;
      r.w.addPart(slot, chain, matrix(x, 2, z), x, 2, z, i % 9 === 0 ? PART_BUILDING : 0);
    }
    const fA = frame(CAM_A), fB = frame(CAM_B);
    let t = 0;
    const once = (): void => { r.w.cull((t++ % 6) < 3 ? fA : fB); }; // three still frames at A, three at B
    for (let i = 0; i < 4000; i++) once();
    expect(r.w.reuseHits).toBeGreaterThan(1000);
    const grow = r.w.growEvents;
    r.fake.setQuiet(true);
    try {
      const delta = youngGrowth(once, 6000);
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      expect(r.w.growEvents).toBe(grow);
      expect(controlGrowth()).toBeGreaterThan(250_000);
      let keep: Float64Array | null = null;
      const control = youngGrowth(() => { once(); keep = new Float64Array(32); }, 6000);
      void keep;
      expect(control).toBeGreaterThan(250_000);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 120_000);
});
