/**
 * @ac/world-geom billboardRotationInto allocates nothing per call, in every degrade mode (2 Billboard, 3/4/5 the axis modes). The axis modes used to build a
 * three-entry basis array on every call, so a renderer re-orienting hundreds of axis-locked parts per frame allocated for each one. The output itself is pinned
 * separately, bit for bit, by tests/verify-world-geom-billboard.ts (golden values recorded from the original renderer).
 *
 * Allocation is measured as growth of V8's young generation across a loop. A positive control (one typed array per call) proves the probe sees allocation at
 * all; a scavenge inside a loop only lowers the delta, so each reading is the largest of several runs.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { billboardRotationInto } from '@ac/world-geom/billboard.js';

const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
// A scavenge inside a run frees young space and so can only HIDE allocation (the delta comes out smaller, even negative), never invent it: the largest of several runs is the
// honest reading, for the control (it must still see its allocation) and for the code under test (a real per-call allocation shows in every run that is not cut short).
const measure = (fn: () => void): number => {
  let best = -Infinity;
  for (let k = 0; k < 7; k++) { const before = young(); fn(); best = Math.max(best, young() - before); }
  return best;
};

describe('@ac/world-geom billboardRotationInto: no allocation per call', () => {
  const rot = { x: 0.2, y: 0.5, z: -0.3, w: 0.78 };
  const pos = { x: 10, y: 4, z: -7 };
  const viewer = { x: -3, y: 9, z: 15 };
  const out = { x: 0, y: 0, z: 0, w: 1 };
  const run = (mode: number, n: number): void => { for (let i = 0; i < n; i++) { viewer.x = -3 + (i & 7); billboardRotationInto(mode, rot, pos, viewer, out); } };

  it('the probe sees an allocation when one is added (positive control)', () => {
    run(4, 20_000); // warm-up
    const ring: Float64Array[] = new Array(64); // retained, so the optimizer cannot elide the allocation
    const control = measure(() => { for (let i = 0; i < 20_000; i++) { ring[i & 63] = new Float64Array(8); run(4, 1); } });
    void ring;
    expect(control).toBeGreaterThan(500_000);
  });

  for (const mode of [2, 3, 4, 5]) {
    it(`mode ${mode}: 20000 calls allocate (almost) nothing`, () => {
      run(mode, 30_000); // JIT warm-up: tier-up compiles allocate too
      measure(() => run(mode, 20_000)); // one discarded reading: optimizing compiles land inside the first measured loops
      const delta = measure(() => run(mode, 20_000));
      expect(delta).toBeGreaterThanOrEqual(0);
      // one 16-byte allocation per call would be 320 KB
      expect(delta).toBeLessThan(100_000);
    });
  }

  it('the axis modes leave the result a function of the inputs alone (no state carried between calls through the shared basis scratch)', () => {
    const first = { x: 0, y: 0, z: 0, w: 1 };
    const second = { x: 0, y: 0, z: 0, w: 1 };
    billboardRotationInto(4, rot, pos, viewer, first);
    billboardRotationInto(5, { x: -0.1, y: 0.7, z: 0.2, w: 0.68 }, { x: 1, y: 2, z: 3 }, { x: 9, y: -4, z: 2 }, { x: 0, y: 0, z: 0, w: 1 });
    billboardRotationInto(3, rot, pos, { x: 0, y: 30, z: 0 }, { x: 0, y: 0, z: 0, w: 1 });
    billboardRotationInto(4, rot, pos, viewer, second);
    expect(second).toEqual(first);
  });
});
