/**
 * acgl2 particles: the update stage and `Particles.beginFrame` with V8's inlining turned off (`--no-turbo-inlining` set at run time, restored in `finally`), the
 * stand-in for "the call was not inlined", so a boxed double argument shows in EVERY run instead of in some. A file of its own because the flag makes V8 compile
 * the functions it meets WITHOUT inlining and keeps that code: any test of the same file that ran after would measure the no-inline code too. The inlining-ON frame
 * tests are in tests/verify-acgl2-particles-alloc.ts. What each reads, and the mechanism the first test caught, is in that file's header.
 */
import * as v8 from 'node:v8';
import { describe, expect, it } from 'vitest';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { rigParticles } from './_harness/particleAllocRig.ts';

describe('acgl2 particles - no boxed double per frame with V8 inlining off', () => {
  it('the update stage: no boxed double per emitter per frame', () => {
    const { r, p, move } = rigParticles();
    v8.setFlagsFromString('--no-turbo-inlining');
    try {
      const step = (): void => { move(); p.update(0.016); };
      const got = allocPerFrame(step, { frames: 500 });
      expect(p.stats.emitters).toBe(2);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(1); // 128 before the fix (two emitters), in every run with inlining off
      const ctl = positiveControl({ frames: 500 });
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      v8.setFlagsFromString('--turbo-inlining');
      r.fake.setQuiet(false);
    }
  }, 300_000);

  it('Particles.beginFrame (degrade pick, billboard orientation, sort, instance write): no boxed double per particle per frame', () => {
    const { r, p, f, move } = rigParticles();
    v8.setFlagsFromString('--no-turbo-inlining');
    try {
      move(); p.update(0.016); // the emitters are at their cap: the loop below only re-lays the same particles out
      const step = (): void => { p.beginFrame(f); };
      const got = allocPerFrame(step, { frames: 500 });
      expect(p.stats.instances).toBeGreaterThan(0);
      expect(p.recordCount(1)).toBeGreaterThan(0);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(1);
    } finally {
      v8.setFlagsFromString('--turbo-inlining');
      r.fake.setQuiet(false);
    }
  }, 300_000);
});
