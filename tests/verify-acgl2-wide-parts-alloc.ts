/**
 * acgl2 M6 wide parts: `World.cull` with a wide part on the list allocates nothing per frame once warm (the wide walk, the nearest-cell pick and the fill). Its own file, so no earlier
 * test in this worker has shaped the heap before the windowed probe starts.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, frame, listRig, matrix } from './_harness/acgl2ListRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;

describe('acgl2 wide parts: per-frame allocation', () => {
  it('a cull with wide parts (one over the viewer, one reaching in from outside) allocates nothing once warm; a positive control proves the probe sees allocation', () => {
    const r = listRig({ dynamicParts: 16 });
    r.w.dyn!.widePartsOn = true;
    r.w.addBlock(BLOCK);
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_ALPHA], { radius: 1 })]);
    const make = (id: number, x: number, z: number, scale: number): void => {
      const h = r.w.dyn!.addObject({ objId: id, parts: [{ gfxId: id, chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: id, refs: 0 } as never);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(r.w.dyn!.setObjectPose(h, matrix(x, 40, z, scale))).toBe(true);
    };
    make(1, OX + 90, OZ + 90, 7000);
    make(2, OX - 600, OZ + 90, 700);
    expect(r.w.wideCount).toBe(2);
    const f = frame([OX + 12, 2, OZ - 40]);
    const once = (): void => { r.w.cull(f); };
    for (let i = 0; i < 4000; i++) once();
    expect(r.w.wideDrawn).toBeGreaterThanOrEqual(1);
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
