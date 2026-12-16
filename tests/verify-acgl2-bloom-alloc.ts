/**
 * acgl2 bloom (E1): zero per-frame allocation. Its own file (the per-frame allocation probe measures V8's young generation, which a neighbour test's garbage would move). Every step is
 * measured once the targets and programs exist, each against the probe's positive control in the SAME test (the `measured` helper), so a probe gone blind fails instead of passing:
 *   - the whole chain frame with bloom and grade on (the bright pass, six blurs, the composite, the grade);
 *   - the same frame with bloom flipping on and off every frame (the enabled() idle counter and the third scene target's bookkeeping);
 *   - bloom off, grade on (the stage is registered and disabled: its only cost is the flag read);
 *   - an odd drawing-buffer size (65 x 32 rounds the half and quarter levels), and the marker frame with the third target in use;
 *   - the whole host path: BloomHost's frame hook writing the record, the copy onto the post chain, and `drawAcgl2Frame` driving the chain.
 * The fake context's quiet mode answers every call without logging, so what is measured is this code and not the fake.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { BloomHost } from '../packages/renderer/src/dreamweave/acgl2/bloomHost.ts';
import { createBloomRecord } from '../packages/world-geom/src/records/bloom.js';
import { allocPerFrame, describeAlloc } from './_harness/allocProbe.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const make = () => {
  const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
  const a = new Acgl2({ gl: fake.gl });
  const warn = console.warn; console.warn = () => {};
  return { fake, a, done: () => { console.warn = warn; } };
};

/** Measure `cycle` quietly and assert it allocates (almost) nothing, AND that the probe sees a deliberate allocation in the same conditions (a blind probe fails here, not silently passes). */
function measured(fake: ReturnType<typeof make>['fake'], cycle: () => void): void {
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
}

describe('bloom allocates nothing per frame once warm', () => {
  it('a chain frame with the bloom and the grade on', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle(); // the targets, the programs and the first binds happen here
      measured(fake, cycle);
    } finally { done(); }
  }, 60_000);

  it('an odd drawing-buffer size (65 x 33: the half, quarter and eighth levels are rounded, the stage and the chain still allocate nothing)', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(65, 33, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle();
      measured(fake, cycle);
    } finally { done(); }
  }, 60_000);

  it('a frame with the markers\' depth wanted (the fused grade writes a texture, then the depth copy runs)', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, true); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle();
      expect(a.post.info()).toMatchObject({ fused: true, sceneKept: false });
      measured(fake, cycle);
    } finally { done(); }
  }, 60_000);

  it('the unfused path (the identity debug stage first: three stages, the scene-keeping third target in use, the grade on its scene variant)', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true; a.post.debug = 'identity';
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle();
      expect(a.post.info()).toMatchObject({ fused: false, sceneKept: true });
      measured(fake, cycle);
    } finally { done(); }
  }, 60_000);

  it('bloom flipping on and off every frame (a sealed doorway): the idle counters and the grace allocate nothing', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      let n = 0;
      const cycle = (): void => { a.post.bloom = (++n & 1) === 0; a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 6; i++) cycle();
      measured(fake, cycle);
    } finally { done(); }
  }, 60_000);

  it('bloom off, grade on: the disabled stage costs a flag read and a counter, nothing allocated', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true; a.post.bloom = false;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle();
      measured(fake, cycle);
    } finally { done(); }
  }, 60_000);

  it('the host path: BloomHost writes the record, the chain switch is copied from it, and drawAcgl2Frame drives the frame; the frame function itself allocates a little, so the bloom is measured as the DIFFERENCE from the same frames with the effect off', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      const record = createBloomRecord();
      const host = new BloomHost({ record });
      let sealed = false, effectOn = true;
      const ctx = { effects: { get bloom() { return effectOn; } }, env: { sealedInterior: () => sealed } } as never;
      const api: Acgl2FrameApi = { invalidateGlState: () => {}, beginFrame: () => {}, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {} };
      const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
      const fog = { on: false, color: new Float32Array(3), near: 0, far: 0 } as never;
      const input = (): never => ({ frame: 1, hdrCeiling: 1.3 }) as never;
      let n = 0;
      const cycle = (): void => {
        sealed = (++n & 7) < 2; // two sealed frames in eight: the stage goes off and on inside its idle grace
        host.frame(ctx);
        a.post.bloom = record.on; // what install.ts does each frame
        drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input, now: () => 0, fog, post: a.post });
        host.endFrame();
      };
      for (let i = 0; i < 15; i++) cycle();
      expect(a.post.info().stages).toContain('bloom'); // the last cycle (n = 15) ran outdoors: the record reached the chain
      fake.setQuiet(true);
      try {
        const withBloom = allocPerFrame(cycle);
        effectOn = false;
        for (let i = 0; i < 4; i++) cycle();
        const without = allocPerFrame(cycle);
        effectOn = true;
        expect(without.bytesPerFrame, describeAlloc(without)).toBeGreaterThan(-1);
        expect(withBloom.bytesPerFrame - without.bytesPerFrame, `${describeAlloc(withBloom)} vs ${describeAlloc(without)}`).toBeLessThan(8);
        let keep: Float64Array | null = null;
        const control = allocPerFrame(() => { cycle(); keep = new Float64Array(4); });
        void keep;
        expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(withBloom.bytesPerFrame + 50); // the probe sees a deliberate allocation through the host path
      } finally { fake.setQuiet(false); }
    } finally { done(); }
  }, 60_000);
});
