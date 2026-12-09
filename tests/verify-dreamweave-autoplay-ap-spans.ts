/** Auto-play Phase 0: the ap:* span helper (dreamweave/autoplay/apSpans.ts). Off is the function itself; on records a measure and a per-frame sum. */
import { describe, expect, it } from 'vitest';
import { AP_SPAN_NAMES, createApSpans } from '../packages/renderer/src/dreamweave/autoplay/apSpans.js';

/** A clock that advances by `step` on every read. */
function stepClock(step: number): () => number {
  let t = 0;
  return () => { const v = t; t += step; return v; };
}

describe('apSpans', () => {
  it('off: wrap returns the very function it was given, and nothing is read or recorded', () => {
    const reads: number[] = []; const measures: string[] = [];
    const spans = createApSpans({ enabled: false, now: () => { reads.push(1); return 0; }, measure: (n) => { measures.push(n); } });
    const fn = (a: number, b: number): number => a + b;
    const wrapped = spans.wrap('ap:route', fn);
    expect(wrapped).toBe(fn);
    expect(wrapped(2, 3)).toBe(5);
    const obj = { step(n: number): number { return n + 1; } };
    const before = obj.step;
    spans.wrapMethod(obj, 'step', 'ap:ribbon-step');
    expect(obj.step).toBe(before);
    const sliced = (): Promise<number> => Promise.resolve(1);
    expect(spans.sliced('ap:tour', sliced)).toBe(sliced);
    expect(reads).toEqual([]);
    expect(measures).toEqual([]);
    expect(spans.takeFrame()).toEqual(AP_SPAN_NAMES.map(() => 0));
  });

  it('on: one measure per call, the value passes through, the frame sum accumulates and takeFrame resets it', () => {
    const measures: Array<[string, number, number]> = [];
    const spans = createApSpans({ enabled: true, now: stepClock(3), measure: (n, s, e) => { measures.push([n, s, e]); } });
    const wrapped = spans.wrap('ap:graph', (x: string) => x.toUpperCase());
    expect(wrapped('a')).toBe('A');
    expect(wrapped('b')).toBe('B');
    expect(measures).toEqual([['ap:graph', 0, 3], ['ap:graph', 6, 9]]);
    const first = spans.takeFrame();
    expect(first[AP_SPAN_NAMES.indexOf('ap:graph')]).toBe(6);
    expect(first.reduce((a, b) => a + b, 0)).toBe(6);
    expect(spans.takeFrame().every((v) => v === 0)).toBe(true);
    wrapped('c');
    expect(spans.takeFrame()[AP_SPAN_NAMES.indexOf('ap:graph')]).toBe(3);
  });

  it('on: a throwing function still closes its span and the error is rethrown', () => {
    const measures: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(2), measure: (n) => { measures.push(n); } });
    const wrapped = spans.wrap('ap:probe', (): number => { throw new Error('boom'); });
    expect(() => wrapped()).toThrow('boom');
    expect(measures).toEqual(['ap:probe']);
    expect(spans.takeFrame()[AP_SPAN_NAMES.indexOf('ap:probe')]).toBe(2);
  });

  it('on: past the cap no more measures are stored, the dropped ones are counted, and the frame sums keep adding', () => {
    const measures: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(1), measure: (n) => { measures.push(n); }, measureCap: 2 });
    const wrapped = spans.wrap('ap:lof', () => 1);
    const other = spans.wrap('ap:probe', () => 2);
    for (let i = 0; i < 5; i++) wrapped();
    other();
    expect(measures).toEqual(['ap:lof', 'ap:lof', 'ap:probe']);
    const d = spans.dropped();
    expect([d['ap:lof'], d['ap:probe'], d['ap:graph']]).toEqual([3, 0, 0]);
    const sums = spans.takeFrame();
    expect(sums[AP_SPAN_NAMES.indexOf('ap:lof')]).toBe(5);
    expect(sums[AP_SPAN_NAMES.indexOf('ap:probe')]).toBe(1);
  });

  it('reset: clears every span name from the timeline and zeroes the sums, the stored count and the dropped count, so the cap starts again', () => {
    const measures: string[] = []; const cleared: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(1), measure: (n) => { measures.push(n); }, clear: (n) => { cleared.push(n); }, measureCap: 1 });
    const w = spans.wrap('ap:lof', () => 1);
    w(); w();
    expect(spans.dropped()['ap:lof']).toBe(1);
    spans.reset();
    expect(cleared).toEqual([...AP_SPAN_NAMES]);
    expect(spans.dropped()['ap:lof']).toBe(0);
    expect(spans.takeFrame().every((v) => v === 0)).toBe(true);
    w();
    expect(measures.filter((n) => n === 'ap:lof').length).toBe(2); // one before the reset, one after: the cap counted again
  });

  it('on: wrapMethod replaces the method with a timed copy bound to the object', () => {
    const measures: string[] = [];
    const spans = createApSpans({ enabled: true, now: stepClock(1), measure: (n) => { measures.push(n); } });
    const obj = { k: 10, step(n: number): number { return this.k + n; } };
    spans.wrapMethod(obj, 'step', 'ap:ribbon-step');
    expect(obj.step(5)).toBe(15);
    expect(measures).toEqual(['ap:ribbon-step']);
  });

  it('on: sliced records one span per slice, split at each yield, and passes a null plan through', async () => {
    const measures: Array<[string, number, number]> = [];
    let clock = 0;
    const spans = createApSpans({ enabled: true, now: () => clock, measure: (n, s, e) => { measures.push([n, s, e]); }, yieldFrame: () => { clock += 100; return Promise.resolve(); } });
    // A planner that works 4 ms, yields, works 6 ms, yields, works 1 ms and answers.
    const planner = async (_stale?: () => boolean, yieldFrame?: () => Promise<void>): Promise<string> => {
      clock += 4; await yieldFrame?.(); clock += 6; await yieldFrame?.(); clock += 1; return 'plan';
    };
    const run = spans.sliced('ap:tour', planner);
    await expect(run()).resolves.toBe('plan');
    expect(measures).toEqual([['ap:tour', 0, 4], ['ap:tour', 104, 110], ['ap:tour', 210, 211]]);
    expect(spans.takeFrame()[AP_SPAN_NAMES.indexOf('ap:tour')]).toBe(11);
    expect(spans.sliced('ap:tour', () => null)()).toBeNull();
  });

  it('the planner worker spans ap:handoff and ap:need are named, after the Phase 0 six (their slots do not move), and record like any other', () => {
    expect([...AP_SPAN_NAMES]).toEqual(['ap:graph', 'ap:tour', 'ap:route', 'ap:ribbon-step', 'ap:lof', 'ap:probe', 'ap:handoff', 'ap:need']);
    const measures: Array<[string, number, number]> = [];
    const spans = createApSpans({ enabled: true, now: stepClock(2), measure: (n, s, e) => { measures.push([n, s, e]); } });
    spans.wrap('ap:handoff', () => 1)();
    spans.wrap('ap:need', () => 2)();
    spans.wrap('ap:need', () => 3)();
    expect(measures.map((m) => m[0])).toEqual(['ap:handoff', 'ap:need', 'ap:need']);
    const sums = spans.takeFrame();
    expect(sums[AP_SPAN_NAMES.indexOf('ap:handoff')]).toBe(2);
    expect(sums[AP_SPAN_NAMES.indexOf('ap:need')]).toBe(4);
    expect(sums[AP_SPAN_NAMES.indexOf('ap:graph')]).toBe(0);
    // off: the same names, and the wrapper is the function itself
    const off = createApSpans({ enabled: false });
    const f = (): number => 1;
    expect(off.wrap('ap:handoff', f)).toBe(f);
    expect(off.wrap('ap:need', f)).toBe(f);
  });
});
