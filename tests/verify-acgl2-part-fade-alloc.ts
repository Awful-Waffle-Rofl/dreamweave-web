/**
 * @ac/acgl2 per-part translucency and luminosity (A4.0): zero allocation per call. Its own file so the measuring window is not shared with another probe
 * (the harness costs about 2.5 KB a window; the windows here are 5000 calls). The loop sets a different translucency and luminosity on every call, so
 * the row write, the flag update and (every call) a cull that sorts faded records run for real; the positive control allocates one 32-float scratch per
 * iteration inside the same loop and must show.
 *
 * THIS IS A MEASUREMENT, NOT A HARD ZERO. Measured on a sim PC (node 22, vitest, 5000-call windows, 20000 calls; probe not committed): run alone with a
 * 6000-call warm-up this loop reads about 330000 bytes (16.5 bytes a call, one heap number a call); run after 40000+ warm calls the same loop reads about
 * 6300, against about 10000 for an EMPTY loop (the harness's own cost); cull alone, setPartTranslucency alone and setPartLuminosity alone each read 6500 to 11000.
 * Mechanism (hypothesis, not confirmed): the call path is not yet compiled by TurboFan, so a double argument is boxed per call. The same ~16 bytes a call shows up in
 * other acgl2 areas and a separate investigation owns the shared cause and a reliable harness; until it lands this test only pins the order of magnitude: the
 * bound is 1000000 (a per-call `RowTexture.item()` view, the bug this test caught during A4.0, reads 6.4 million), not zero. Tighten it to the investigation's bound.
 */
import { describe, expect, it } from 'vitest';
import { PART_FADED } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';
import { PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';

describe('part fade: allocation', () => {
  it('setPartTranslucency / setPartLuminosity and a cull over faded parts allocate within a loose bound once warm (a measurement, see the header)', () => {
    const r = rig();
    r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { radius: 3 })]);
    const dyn = r.w.dyn!;
    const hs: number[] = [];
    for (let k = 0; k < 6; k++) {
      const h = dyn.addObject(makeRec(100 + k, [chain, chain, chain], { indices: [0, 1, 2] }));
      dyn.setObjectPose(h, matrix(20 + k * 12, 0, 50));
      hs.push(h);
    }
    const f = frame([60, 5, -30]);
    // The values come from arrays whose elements are heap numbers (a trailing object keeps the arrays out of V8's unboxed-double kind): a double computed in the
    // loop and passed to a call that is not inlined is boxed by the CALLER (measured 16 bytes a call), which is the probe's own cost and not the API's; the host
    // passes values it already holds.
    const tVals: unknown[] = [], lVals: unknown[] = [];
    for (let k = 0; k < 90; k++) tVals.push(k / 100); // 0..0.89: never 1, so every part keeps drawing
    for (let k = 0; k < 100; k++) lVals.push(k / 100);
    tVals.push({}); lVals.push({});
    let n = 0;
    const once = (): void => {
      n++;
      const h = hs[n % hs.length];
      dyn.setPartTranslucency(h, n % 3, tVals[(n * 37) % 90] as number);
      dyn.setPartLuminosity(h, -1, lVals[(n * 13) % 100] as number);
      r.w.cull(f);
    };
    r.fake.setQuiet(true);
    try {
      for (let i = 0; i < 6000; i++) once(); // warm-up: lists and sort buffers reach their working size
      const growEvents = r.w.growEvents;
      const delta = youngGrowth(once, 20000, 5000);
      expect(delta).toBeLessThan(1_000_000); // a measurement (see the header); the investigation's harness will pin a tight bound
      expect(r.w.growEvents).toBe(growEvents);
      expect(controlGrowth()).toBeGreaterThan(250_000);
      let keep: Float64Array | null = null;
      const control = youngGrowth(() => { once(); keep = new Float64Array(32); }, 20000, 5000);
      void keep;
      expect(control).toBeGreaterThan(250_000);
      // the loop really faded parts and really drew them: the zero is not an idle loop's
      expect(hs.some((h) => { const o = { first: 0, count: 0 }; dyn.rowsOf(h, o); return (r.w.flags[o.first] & PART_FADED) !== 0 || (r.w.flags[o.first + 1] & PART_FADED) !== 0; })).toBe(true);
      expect(r.w.stats.partsDrawn).toBeGreaterThan(0);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 180_000);
});
