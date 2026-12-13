/**
 * acgl2 particles (A4.4b): the per-frame path allocates nothing once warm. Measured with the windowed probe (tests/_harness/allocProbe.ts: windows that ran a GC are
 * discarded, an empty-body floor, a positive control), in a file of its own so no other probe has shaped V8's feedback first.
 *
 * What the old youngGrowth reading of this file hid: a frame read anywhere from 5 B to 133 B depending on the run. The mechanism, verified by mutation with V8's
 * inlining off: `ParticleEmitter.readFrame` passed the parent's position to `sim.setFrameOrigin(x, y, z)` as three doubles read from a typed array, and
 * `Particles.landCell` passed two more to `landCellCenterInto`. A double argument that comes out of a typed-array read is a fresh unboxed value, and a call V8
 * does not inline boxes it (16 B each): 32 B per emitter for the origin and 32 B per land-cell emitter for the cell centre, 128 B for these two emitters
 * together. Whether those calls are inlined depends on the run (the inlining budget is shared by everything compiled before it in the worker), so the same frame
 * read 0 B in one run and 64 or 128 B in the next (the 69 and 133 B readings are those plus the probe's floor). Both calls are gone: the frame is written into
 * the sim's own fields and the cell centre is computed inline. Mutation proof: restoring only the `setFrameOrigin` call reads 64 B in test 1 of tests/verify-acgl2-particles-alloc-noinline.ts (inlining off).
 *
 * Where each stage is measured. The inlining-OFF stand-ins (the update stage, and `Particles.beginFrame`, which read 128 B and about 3.3 KB per frame before the fixes
 * and 0 B after) are in tests/verify-acgl2-particles-alloc-noinline.ts, a file of its own because V8 keeps the code it compiled without inlining. This file holds the
 * inlining-ON whole frames through `Acgl2` (parent move, `update`, `beginFrame`, `drawOpaque`, `drawAlpha`), with the world's own alpha records and the particle alpha
 * records both present so `executeWithParticles` (the splitter over the world alpha list, the land / env filter) runs for real: outdoors, and through the indoor split
 * path (`setCellFrame` mode 1: landscape opaque and alpha, land-cell particle records, depth clear, cells, env-cell records). The bound is 12 B per frame (less than one
 * boxed double), with the positive control in the same test. That bound is one-sided (a boxed double that V8 inlines away in a given run reads 0), which is why the
 * stand-ins exist.
 *
 * The emitters sit at their cap with a long life: an emission draws from the injected random stream and V8 boxes the double a non-inlined stream returns, which is
 * the stream's cost and not the renderer's (the same exclusion verify-world-geom-particle-kinematics.ts makes).
 */
import { describe, expect, it } from 'vitest';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { rigParticles, rigSplitParticles, TARGET } from './_harness/particleAllocRig.ts';
import { TARGET as LTARGET } from './_harness/acgl2ListRig.ts';

describe('acgl2 particles - the per-frame path allocates nothing once warm (V8 inlining ON; the inlining-off stand-ins are in verify-acgl2-particles-alloc-noinline.ts)', () => {
  it('a whole host frame through Acgl2 (parent move, update, beginFrame, drawOpaque, drawAlpha with particle AND world alpha records) stays under one boxed double per frame', () => {
    const { r, p, move, f } = rigParticles();
    try {
      const step = (): void => { move(); p.update(0.016); r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
      const got = allocPerFrame(step);
      expect(p.stats.emitters).toBe(2);
      expect(p.stats.instances).toBeGreaterThan(0);
      expect(p.stats.dropped).toBe(0);
      expect(r.w.alphaCount).toBeGreaterThan(0); // the splitter really has a world list to merge into
      expect(p.recordCount(1)).toBeGreaterThan(0); // and particle alpha records to place
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(12);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 300_000);

  it('the same frame through the indoor split path (setCellFrame mode 1: landscape opaque and alpha, land-cell particle records, depth clear, cells, env-cell records)', () => {
    const { r, p, move, f } = rigSplitParticles();
    try {
      const step = (): void => { move(); p.update(0.016); r.a.beginFrame(f); r.a.drawOpaque(LTARGET); r.a.drawAlpha(LTARGET); };
      step();
      // the split branch really runs: landscape records on both sides of the split, alpha entries on both sides, particle records of both kinds on both passes
      expect(r.w.opaqueSplit).toBeGreaterThan(0);
      expect(r.w.opaqueSplit).toBeLessThan(r.w.opaqueCount);
      expect(r.w.alphaSplit).toBeGreaterThan(0);
      expect(r.w.alphaSplit).toBeLessThan(r.w.alphaCount);
      expect(p.recordCount(0)).toBeGreaterThan(0);
      expect(p.recordCount(1)).toBeGreaterThan(0);
      let land = 0, env = 0;
      for (let i = 0; i < p.recordCount(1); i++) { if (p.alphaLand[i] === 1) land++; else env++; }
      expect(land).toBeGreaterThan(0);
      expect(env).toBeGreaterThan(0);
      expect(p.stats.dropped).toBe(0);
      const got = allocPerFrame(step);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(12);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 300_000);
});
