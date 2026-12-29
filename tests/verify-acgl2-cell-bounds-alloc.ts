/**
 * `World.cellBounds` allocates nothing per frame once warm: server objects crossing cell edges (bounds grow, go loose and are fitted again), standing still and
 * flying, under a camera that moves. Its own file, so no earlier test in this worker has shaped the heap before the windowed probe starts.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, frame, listRig, matrix } from './_harness/acgl2ListRig.ts';
import { makeRec } from './_harness/acgl2WorldRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const BX = 0x0a, BY = 0x0b;
const OX = BX * 192, OZ = BY * 192;

describe('acgl2 cell bounds: per-frame allocation', () => {
  it('objects that cross cell edges under a moving camera allocate nothing once warm; a positive control proves the probe sees allocation', () => {
    const r = listRig({ dynamicParts: 64 });
    r.w.reuseStatic = true;
    r.w.cellBounds = true;
    const slot = r.w.addBlock((BX << 24 | BY << 16) >>> 0);
    const mesh = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { bucket: 2 });
    const chain = addChain(r, [mesh]);
    for (let i = 0; i < 60; i++) {
      const x = OX + 6 + (i % 8) * 20, z = OZ + 6 + Math.floor(i / 8) * 24;
      r.w.addPart(slot, chain, matrix(x, 2, z), x, 2, z, 0);
    }
    const rec = makeRec(0x02000001, [chain, chain, chain]);
    const handles = Array.from({ length: 12 }, () => r.w.dyn!.addObject(rec));
    // Two poses each, on either side of a cell edge and at two heights; the entry matrices are built once.
    const at = handles.map((_, k) => [matrix(OX + 23 + (k % 4) * 24, 2, OZ + 30 + k), matrix(OX + 26 + (k % 4) * 24, 9, OZ + 30 + k)]);
    const fA = frame([OX + 12, 2, OZ + 1]), fB = frame([OX + 78, 40, OZ + 90]);
    let t = 0;
    const once = (): void => {
      t++;
      for (let k = 0; k < 12; k++) r.w.dyn!.setObjectPose(handles[k], at[k][(t >> (k % 3)) & 1]);
      r.w.cull((t % 6) < 3 ? fA : fB);
    };
    for (let i = 0; i < 4000; i++) once();
    expect(r.w.stats.partsTested).toBeGreaterThan(0);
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
