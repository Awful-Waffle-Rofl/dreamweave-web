/**
 * W4 - the god rays stage allocates nothing per frame once warm. Its own file on purpose: the probe reads V8's young generation, and a worker that has already run this stage against many fake contexts
 * (verify-acgl2-god-rays.ts) has polymorphic feedback that boxes doubles at the GL call sites (measured 40 B a frame there against 0 B in a fresh worker), so the allocation rule is pinned where the
 * feedback is the shipped, monomorphic one. The probe's own positive control proves it can see an allocation.
 */
import { describe, expect, it } from 'vitest';
import { createFakeGl } from './_harness/acgl2FakeGl.js';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { PostChain } from '../packages/acgl2/src/post/PostChain.ts';
import { createGradeStage } from '../packages/acgl2/src/post/GradeStage.ts';
import { createGodRaysInput, createGodRaysStage } from '../packages/acgl2/src/post/GodRaysStage.ts';

describe('GodRaysStage: nothing is allocated per frame', () => {
  it('the whole cycle (active, prepare, begin, the stage, end) allocates nothing once warm; the probe sees an allocation when one is added', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const chain = new PostChain(fake.gl, { log: () => {} });
    const input = createGodRaysInput();
    chain.register(createGodRaysStage(() => input));
    chain.register(createGradeStage(() => chain.grade));
    chain.grade = true;
    Object.assign(input, { strength: 1, x: 0.4, y: 0.6, aspect: 2, r: 1, g: 0.5, b: 0.25 });
    const cycle = (): void => { chain.active(); chain.begin(64, 32, true); chain.end(); };
    for (let i = 0; i < 4; i++) cycle();
    fake.setQuiet(true);
    try {
      const res = allocPerFrame(cycle);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
      let keep: Float64Array | null = null;
      const withAlloc = allocPerFrame(() => { cycle(); keep = new Float64Array(4); });
      void keep;
      expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
      expect(positiveControl().bytesPerFrame).toBeGreaterThan(res.bytesPerFrame);
    } finally { fake.setQuiet(false); }
  }, 60_000);
});
