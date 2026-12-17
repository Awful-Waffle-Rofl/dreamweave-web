/**
 * The allocation probe (tests/_harness/allocProbe.ts) checks itself, pins the V8 allocation rules the acgl2 README states, and measures acgl2's `beginFrame` with cell ids
 * of every size class.
 *
 * 1. The probe: an empty body reads 0 with a zero noise floor, and a body allocating one Float64Array(4) per frame reads far above any limit a test uses. A plateau
 *    that ends after a few milliseconds is slept through, and a steady 32 B allocator is still measured as 32 after the sleeps.
 * 2. The rules (measured on node 22 / V8 12.4; a different V8 may differ, which is what these catch): a double stored in a field that started as null or undefined,
 *    a double stored in a closure-captured `let`, a cell id above 2^31 used as a Map key, and `Math.hypot` of three doubles each allocate; the same value written to a
 *    Float64Array scratch, to a field that started as a number, or as `id | 0`, does not.
 * 3. `beginFrame` + `setCellFrame` over a two-cell dungeon at landblock prefixes 0x0001 (Smi ids), 0x7001 (2^30..2^31) and 0xA9B4 (the real Holtburg ids, above 2^31): 0 bytes a
 *    frame in each, so a real-dat cell id is not itself an allocation. The host-side walk `cellListHeadAt` over a Uint32Array of ids above 2^31 is 0 as well, and
 *    the same walk written as `cellListHead(ids[i] >>> 0)`-style value passing is the one the rule warns about.
 */
import { describe, expect, it } from 'vitest';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { buildCellScene } from './_harness/acgl2CellScene.ts';

const LIMIT = 1; // bytes per frame: one 16 B box every frame reads 16, the probe's own jitter reads under 1

describe('allocProbe: the probe itself', () => {
  it('an empty body reads 0 with a 0 noise floor, and the positive control is sighted', () => {
    const empty = allocPerFrame(() => { /* nothing */ }, { warmup: 1000 });
    expect(empty.dirty, describeAlloc(empty)).toBeLessThan(10);
    expect(empty.windows.length).toBeGreaterThanOrEqual(10);
    expect(Math.abs(empty.bytesPerFrame), describeAlloc(empty)).toBeLessThan(LIMIT);
    expect(empty.noiseFloor, describeAlloc(empty)).toBeLessThan(LIMIT);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    expect(ctl.bytesPerFrame).toBeGreaterThan(empty.bytesPerFrame + 100 * (empty.noiseFloor + 1));
  }, 60_000);

  it('an allocation that happens only every 5000 frames reads 0 as a median and above the limit as the mean (the number every zero assertion uses)', () => {
    let k = 0;
    let keep: number[] | null = null;
    const r = allocPerFrame(() => { if (++k % 5000 === 0) keep = new Array(2000).fill(1.5); }, { warmup: 5000 });
    void keep;
    expect(r.medianBytesPerFrame, describeAlloc(r)).toBeLessThan(LIMIT); // the typical window holds none: why a median-only probe was blind
    expect(r.bytesPerFrame, describeAlloc(r)).toBeGreaterThan(LIMIT); // 16 KB per 5000 frames = 3.3 B/frame
    expect(r.maxBytesPerFrame, describeAlloc(r)).toBeGreaterThan(LIMIT);
  }, 60_000);

  it('a steady allocator (two boxed doubles, 32 B every call) is still measured as 32 after the warm-up has slept on its plateau, and fails a zero limit', () => {
    class Holder { a: number | null = null; b: number | null = null; }
    const h = new Holder();
    const cnt = new Float64Array(1);
    const r = allocPerFrame(() => { cnt[0] += 0.37; h.a = cnt[0]; h.b = cnt[0] + 1; }, { warmup: 1000 });
    expect(r.settleRounds, describeAlloc(r)).toBe(12); // every sleep spent: a plateau that survives them is the body's own
    expect(r.bytesPerFrame, describeAlloc(r)).toBeGreaterThan(28);
    expect(r.bytesPerFrame, describeAlloc(r)).toBeLessThan(36);
    expect(r.medianBytesPerFrame, describeAlloc(r)).toBeGreaterThan(LIMIT);
    expect(describeAlloc(r)).toContain('12 settle rounds');
  }, 60_000);

  it('a plateau above zero that ends a few milliseconds later (a compile landing on another thread) is slept through, not measured', () => {
    let keep: Float64Array | null = null;
    let t0 = 0;
    // 233 B per call for the first 25 ms of wall time, then nothing: the shape of unoptimised code until its compile lands. Three agreeing windows take about
    // 1 ms, so without the sleeps the warm-up ended inside the plateau. performance.now() boxes its double (16 B a call) in both phases.
    const r = allocPerFrame(() => { if (t0 === 0) t0 = performance.now(); if (performance.now() - t0 < 25) keep = new Float64Array(4); }, { warmup: 1000 });
    void keep;
    expect(r.settleRounds, describeAlloc(r)).toBeGreaterThan(0);
    expect(r.bytesPerFrame, describeAlloc(r)).toBeLessThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 60_000);

  it('after the sleeps the reading is the body\'s residual 16 B at 400 and 500 frames, not less (a baseline taken before the sleeps read -1.8 B/frame at 500 frames in CI)', () => {
    for (const frames of [400, 500]) {
      let keep: Float64Array | null = null;
      let t0 = 0;
      const r = allocPerFrame(() => { if (t0 === 0) t0 = performance.now(); if (performance.now() - t0 < 25) keep = new Float64Array(4); }, { frames, warmup: 1000 });
      void keep;
      expect(r.settleRounds, describeAlloc(r)).toBeGreaterThan(0);
      expect(Math.abs(r.medianBytesPerFrame - 16), describeAlloc(r)).toBeLessThan(LIMIT); // performance.now() boxes 16 B a call, all that is left after the 25 ms
    }
  }, 60_000);

  it('a body that scavenges in every window throws instead of returning NaN', () => {
    let keep: number[] | null = null;
    expect(() => allocPerFrame(() => { keep = new Array(8000).fill(1.5); }, { warmup: 100, warmupCap: 4000, maxDirty: 6 })).toThrow(/free of a GC/);
    void keep;
  }, 60_000);

  it('a window that ran a GC is thrown away, not averaged in: a 600000-frame allocating window scavenges, is counted dirty, and no reading comes from it', () => {
    let keep: Float64Array | null = null;
    const r = allocPerFrame(() => { keep = new Float64Array(4); }, { frames: 600_000, windows: 1, warmup: 1000, warmupCap: 1, maxDirty: 3, allowIncomplete: true });
    void keep;
    expect(r.dirty, describeAlloc(r)).toBeGreaterThan(0);
    for (const w of r.windows) expect(w).toBeGreaterThan(100); // any window that did survive is a true reading, never a scavenge-lowered one
  }, 60_000);
});

describe('allocProbe: the V8 allocation rules the acgl2 README states', () => {
  const F = 2000;
  const measure = (step: () => void) => allocPerFrame(step, { frames: F });
  const cnt = new Float64Array(1);
  const next = (): number => { cnt[0] += 0.37; return cnt[0]; };

  it('a double stored in a field that started as null or undefined allocates 16 B per store; started as a number it does not', () => {
    class FromNull { x: number | null = null; }
    class FromUndef { x: number | undefined; }
    class FromZero { x = 0; }
    class FromHalf { x = 0.5; }
    const n = new FromNull(), u = new FromUndef(), z = new FromZero(), h = new FromHalf();
    expect(measure(() => { n.x = next(); }).bytesPerFrame).toBeGreaterThan(12);
    expect(measure(() => { u.x = next(); }).bytesPerFrame).toBeGreaterThan(12);
    expect(Math.abs(measure(() => { z.x = next(); }).bytesPerFrame)).toBeLessThan(LIMIT);
    expect(Math.abs(measure(() => { h.x = next(); }).bytesPerFrame)).toBeLessThan(LIMIT);
  }, 60_000);

  it('a double stored in a closure-captured let allocates 16 B per store; a Float64Array scratch element does not', () => {
    let captured = 0;
    const scratch = new Float64Array(1);
    expect(measure(() => { captured += 0.37; }).bytesPerFrame).toBeGreaterThan(12);
    void captured;
    expect(Math.abs(measure(() => { scratch[0] += 0.37; }).bytesPerFrame)).toBeLessThan(LIMIT);
  }, 60_000);

  it('a cell id above 2^31 read from a Uint32Array allocates 16 B as a Map key; `| 0` into an int32-keyed Map does not', () => {
    const ids = new Uint32Array([0xa9b40101]);
    const raw = new Map<number, number>([[0xa9b40101, 1]]);
    const int32 = new Map<number, number>([[0xa9b40101 | 0, 1]]);
    const sink = new Int32Array(1);
    expect(measure(() => { sink[0] += raw.get(ids[0])!; }).bytesPerFrame).toBeGreaterThan(12);
    expect(measure(() => { sink[0] += raw.get(ids[0] >>> 0)!; }).bytesPerFrame).toBeGreaterThan(12);
    expect(Math.abs(measure(() => { sink[0] += int32.get(ids[0] | 0)!; }).bytesPerFrame)).toBeLessThan(LIMIT);
  }, 60_000);

  it('Math.hypot of three doubles allocates (72 B measured); Math.sqrt of the sum of squares does not', () => {
    const out = new Float64Array(1);
    expect(measure(() => { out[0] = Math.hypot(next(), 1, 2); }).bytesPerFrame).toBeGreaterThan(40);
    expect(Math.abs(measure(() => { const v = next(); out[0] = Math.sqrt(v * v + 5); }).bytesPerFrame)).toBeLessThan(LIMIT);
  }, 60_000);
});

describe('acgl2 beginFrame + setCellFrame allocate nothing whatever size the cell ids are', () => {
  for (const [name, prefix] of [['Smi ids (0x0001xxxx)', 0x0001], ['ids between 2^30 and 2^31 (0x7001xxxx)', 0x7001], ['real Holtburg ids above 2^31 (0xA9B4xxxx)', 0xa9b4]] as const) {
    it(`${name}: 0 bytes a frame, the positive control is sighted`, () => {
      const s = buildCellScene(prefix);
      expect(s.a.world!.drawnCellCount).toBe(2);
      s.a.beginFrame(s.frame);
      expect(s.a.world!.opaqueCount).toBeGreaterThan(0);
      s.fake.setQuiet(true);
      try {
        const r = allocPerFrame(s.step, {});
        expect(r.dirty, describeAlloc(r)).toBeLessThan(30);
        expect(Math.abs(r.bytesPerFrame), describeAlloc(r)).toBeLessThan(LIMIT);
        expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
        // The control through the scene's own step: a probe that goes blind only on a heavy body is caught here.
        let keep: Float64Array | null = null;
        const withLeak = allocPerFrame(() => { s.step(); keep = new Float64Array(4); }, {});
        void keep;
        expect(withLeak.bytesPerFrame, describeAlloc(withLeak)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
      } finally {
        s.fake.setQuiet(false);
      }
    }, 120_000);
  }

  it('the host-side walk `cellListHeadAt(ids, i)` over a Uint32Array of ids above 2^31 allocates nothing', () => {
    const s = buildCellScene(0xa9b4);
    const w = s.a.world!;
    const ids = s.cellFrame.drawn.ids;
    const n = s.cellFrame.drawn.count;
    const sink = new Int32Array(1);
    const walk = (): void => { for (let i = 0; i < n; i++) sink[0] += w.cellListHeadAt(ids, i); };
    const r = allocPerFrame(walk, {});
    expect(r.dirty, describeAlloc(r)).toBeLessThan(30);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    expect(sink[0]).not.toBe(0);
    expect(Math.abs(r.bytesPerFrame), describeAlloc(r)).toBeLessThan(LIMIT);
  }, 60_000);
});
