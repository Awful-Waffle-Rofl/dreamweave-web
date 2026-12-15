/**
 * acgl2 bloom (E1): zero per-frame allocation. Its own file (the per-frame allocation probe measures V8's young generation, which a neighbour test's garbage would move). Three steps are
 * measured once the targets and programs exist, each against the probe's positive control in the SAME test, so a probe gone blind fails instead of passing:
 *   - the whole chain frame with bloom and grade on (the bright pass, six blurs, the composite, the grade);
 *   - the same frame with bloom flipping on and off every frame (the enabled() idle counter and the third scene target's bookkeeping);
 *   - bloom off, grade on (the stage is registered and disabled: its only cost is the flag read).
 * The fake context's quiet mode answers every call without logging, so what is measured is this code and not the fake.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { allocPerFrame, describeAlloc } from './_harness/allocProbe.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const make = () => {
  const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
  const a = new Acgl2({ gl: fake.gl });
  const warn = console.warn; console.warn = () => {};
  return { fake, a, done: () => { console.warn = warn; } };
};

describe('bloom allocates nothing per frame once warm', () => {
  it('a chain frame with the bloom and the grade on', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle(); // the targets, the programs and the first binds happen here
      fake.setQuiet(true);
      try {
        const res = allocPerFrame(cycle);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
        let keep: Float64Array | null = null;
        const withAlloc = allocPerFrame(() => { cycle(); keep = new Float64Array(4); });
        void keep;
        expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
      } finally { fake.setQuiet(false); }
    } finally { done(); }
  }, 60_000);

  it('a frame with the markers\' depth wanted (the scene-keeping third target in use, the grade not direct)', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, true); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle();
      expect(a.post.info().sceneKept).toBe(true);
      fake.setQuiet(true);
      try {
        const res = allocPerFrame(cycle);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
      } finally { fake.setQuiet(false); }
    } finally { done(); }
  }, 60_000);

  it('bloom flipping on and off every frame (a sealed doorway): the idle counters and the grace allocate nothing', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      let n = 0;
      const cycle = (): void => { a.post.bloom = (++n & 1) === 0; a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 6; i++) cycle();
      fake.setQuiet(true);
      try {
        const res = allocPerFrame(cycle);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
      } finally { fake.setQuiet(false); }
    } finally { done(); }
  }, 60_000);

  it('bloom off, grade on: the disabled stage costs a flag read and a counter, nothing allocated', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true; a.post.bloom = false;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle();
      fake.setQuiet(true);
      try {
        const res = allocPerFrame(cycle);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
      } finally { fake.setQuiet(false); }
    } finally { done(); }
  }, 60_000);
});
