/**
 * Distance rule P10, allocation: the adaptive gate's per-frame path (`setCameraQuat`, `observe`, `decide`, `release`) and the controller step that calls it
 * (`DegMulController.tick` with a gate, accepting and denying steps) allocate nothing once warm. Measured with tests/_harness/allocProbe.ts, positive control through the
 * same machinery. Its own file on purpose: the probe shares V8's type feedback with whatever ran before it in the worker.
 */
import { describe, expect, it } from 'vitest';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { AdaptiveGate } from '../packages/world-geom/src/adaptiveGate.js';
import { BlockAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { attachAdaptiveGates, feedAdaptiveGates } from '../packages/renderer/src/scene/adaptiveGateFeed.js';
import { DegMulController } from '../packages/renderer/src/models/DegradeLod.js';

describe('the adaptive gate allocates nothing per frame once warm', () => {
  it('observe + setCameraQuat + decide + release over a camera that turns, stops and a character that crosses chunks (positive control: one array per frame is seen)', () => {
    const g = new AdaptiveGate();
    const q = new Float64Array([0, 0, 0, 1]);
    let i = 0, sink = 0;
    const st = g.input; // the clock lives in the gate's own typed array: a captured `let` double is a heap number and would read as an allocation of the test's own
    const step = (): void => {
      i++; st[0] += 16.7;
      const a = ((i % 900) < 450 ? i * 0.02 : 9) * 0.5; // turns for 450 frames, then holds still
      q[1] = Math.sin(a); q[3] = Math.cos(a);
      g.setCameraQuat(q);
      g.observe(i % 3000 > 40, 1 + ((i / 700) | 0), 5 + ((i / 300) | 0) % 3, 7);
      if (g.decide(i % 5 === 0 ? 1 : -1)) sink++;
      if (i % 11 === 0) g.release();
    };
    for (let k = 0; k < 4000; k++) step();
    const res = allocPerFrame(step);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    let keep: Float64Array | null = null;
    const withAlloc = allocPerFrame(() => { step(); keep = new Float64Array(4); });
    void keep; void sink;
    expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(res.bytesPerFrame);
  }, 60_000);

  it('DegMulController.tick through a gate (steps accepted and denied) costs no more per frame than the same controller without one', () => {
    // The gate is measured as the difference to the ungated twin, so the controller's own cost (a step that is taken builds its derived caps) is not charged to it. (`tick` used to return deg_mul: a double result of a call V8 does not inline is boxed, 16 B a frame, which this test measured as the gate's.)
    const build = (gated: boolean) => {
      const g = new AdaptiveGate();
      const c = new DegMulController();
      if (gated) c.gate = g;
      let i = 0;
      const st = g.input; // no captured double
      const step = (): void => {
        i++; st[0] += 16.7;
        if ((i % 1200) < 300) st[1] += 1.8; // a turn now and then, so steps are denied
        if (gated) g.observe(true, 1, 5 + ((i / 2500) | 0) % 2, 5);
        c.tick((i % 2400) < 1200 ? 4 : 40, true); // very low, then very high frame rates: steps down, then up
      };
      return { g, c, step };
    };
    const twin = build(false), gated = build(true);
    for (let k = 0; k < 6000; k++) { twin.step(); gated.step(); }
    const base = allocPerFrame(twin.step);
    const res = allocPerFrame(gated.step);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
    expect(res.bytesPerFrame - base.bytesPerFrame, `gated ${describeAlloc(res)} vs ungated ${describeAlloc(base)}`).toBeLessThan(8);
    let keep: Float64Array | null = null;
    const withAlloc = allocPerFrame(() => { gated.step(); keep = new Float64Array(4); });
    void keep;
    expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
    expect(gated.g.commits, 'control: the run did commit steps').toBeGreaterThan(3);
  }, 60_000);

  it('the host feed (feedAdaptiveGates over both gates, a moving anchor, a turning camera) allocates nothing once warm', () => {
    const degMul = new DegMulController();
    const gates = attachAdaptiveGates(degMul, new AdaptiveGate());
    const anchor = new BlockAnchor();
    const q = new Float64Array([0, 0, 0, 1]);
    const clock = new Float64Array(1);
    let i = 0;
    const step = (): void => {
      i++; clock[0] += 16.7;
      const a = i * 0.01;
      q[1] = Math.sin(a); q[3] = Math.cos(a);
      anchor.update((i % 900) * 2, 100, 0);
      feedAdaptiveGates(gates, clock[0], q, anchor);
    };
    for (let k = 0; k < 6000; k++) step();
    const res = allocPerFrame(step);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    let keep: Float64Array | null = null;
    const withAlloc = allocPerFrame(() => { step(); keep = new Float64Array(4); });
    void keep;
    expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
    expect(anchor.moves, 'control: the anchor did move').toBeGreaterThan(0);
  }, 60_000);

  it('DIAG: the host feed with a Smi clock', () => {
    const degMul = new DegMulController();
    const gates = attachAdaptiveGates(degMul, new AdaptiveGate());
    const anchor = new BlockAnchor();
    const q = new Float64Array([0, 0, 0, 1]);
    const clock = new Float64Array(1);
    let i = 0;
    const step = (): void => {
      i++; clock[0] += 16.7;
      const a = i * 0.01;
      q[1] = Math.sin(a); q[3] = Math.cos(a);
      anchor.update((i % 900) * 2, 100, 0);
      feedAdaptiveGates(gates, 5, q, anchor);
    };
    for (let k = 0; k < 6000; k++) step();
    const res = allocPerFrame(step);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    let keep: Float64Array | null = null;
    const withAlloc = allocPerFrame(() => { step(); keep = new Float64Array(4); });
    void keep;
    expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
    expect(anchor.moves, 'control: the anchor did move').toBeGreaterThan(0);
  }, 60_000);

});
