/**
 * U0b tooling: the pure parts of gfx-ab's per-pass GPU measurement (tools/lib/gpu-pass-lib.ts, tools/lib/gfx-ab-gpu.ts), the cost-mode columns that carry it
 * (tools/lib/gfx-ab-cost.ts `--gpu-passes`, `--viewport`), and the chunk driver that reads the records back (tools/lib/acgl2-verify-run.ts measureChunk) over a fake page.
 * No browser, no GL: the timer itself is pinned by verify-acgl2-gpu-pass-timer.ts.
 */
import { describe, expect, it } from 'vitest';
import { GPU_DRAIN_JS } from '../tools/lib/acgl2-ab-lib.ts';
import { measureChunk, type BuildPage } from '../tools/lib/acgl2-verify-run.ts';
import { bufferProblem, BufferSizeError, checkOf, formatGpuScene, GPU_VIEWPORT, GpuUsageError, parseGpuArgs, parseViewport, summarize, variantsOf, type GpuChunk, type GpuSceneResult } from '../tools/lib/gfx-ab-gpu.ts';
import { CostUsageError, costExitCode, gpuOfRecords, gpuText, parseCostArgs, runCostScenes, type CostRun, type CostRecord, type CostResult } from '../tools/lib/gfx-ab-cost.ts';
import { chunkMean, flatCheck, measuredRecords, observedStepMs, orderPasses, paired, passTable, seriesStat, tCritical975, type GpuRec } from '../tools/lib/gpu-pass-lib.ts';
import { ALL_PRESETS, variantSpec } from '../tools/lib/gfx-ab-lib.ts';
import { gpuLine, gpuPassLine } from '../tools/perf-ablate.ts';

const rec = (frame: number, ms: Record<string, number>): GpuRec => ({ frame, kind: 'passes', ms, sumMs: Object.values(ms).reduce((a, b) => a + b, 0), frameMs: null });
const whole = (frame: number, frameMs: number): GpuRec => ({ frame, kind: 'frame', ms: {}, sumMs: 0, frameMs });

describe('gpu-pass-lib: records and statistics', () => {
  it('keeps exactly the records of the measured frames (seen0, seen1]', () => {
    const all = [1, 2, 3, 4, 5].map((f) => rec(f, { opaque: f }));
    expect(measuredRecords(all, 2, 4).map((r) => r.frame)).toEqual([3, 4]);
    expect(measuredRecords(all, 5, 5)).toEqual([]);
  });

  it('orders pass names as the frame draws them, post stages after the resolve and before the composite, unknown names last by name', () => {
    expect(orderPasses(['post.composite', 'alpha', 'post.grade', 'shadow', 'zzz', 'opaque', 'post.resolve', 'sky0', 'markers', 'aaa', 'sky1', 'post.bloom']))
      .toEqual(['shadow', 'sky0', 'opaque', 'sky1', 'alpha', 'post.resolve', 'post.bloom', 'post.grade', 'post.composite', 'markers', 'aaa', 'zzz']);
  });

  it('seriesStat: exact median, p95 and mean; an empty series is NaN, never 0', () => {
    const s = seriesStat([1, 2, 3, 4, 100]);
    expect(s.n).toBe(5); expect(s.median).toBe(3); expect(s.mean).toBe(22);
    expect(s.p95).toBeGreaterThan(4);
    const e = seriesStat([]);
    expect(e.n).toBe(0); expect(Number.isNaN(e.median)).toBe(true); expect(Number.isNaN(e.p95)).toBe(true);
  });

  it('passTable: per pass over the frames that carry it, the sum per frame, and the whole-frame readings kept apart', () => {
    const t = passTable([rec(1, { opaque: 2, alpha: 1 }), rec(2, { opaque: 4, alpha: 1, shadow: 3 }), whole(3, 10), whole(4, 12)]);
    expect(t.frames).toBe(2);
    expect(Object.keys(t.passes)).toEqual(['shadow', 'opaque', 'alpha']);
    expect(t.passes.opaque).toMatchObject({ n: 2, median: 3 });
    expect(t.passes.shadow).toMatchObject({ n: 1, median: 3 });
    expect(t.sum).toMatchObject({ n: 2, median: 5.5 });
    expect(t.frameFrames).toBe(2);
    expect(t.frame.median).toBe(11);
  });

  it('chunkMean: the mean of one pass, of the sum, or of the whole frame over a chunk; NaN when the chunk has none', () => {
    const c = [rec(1, { opaque: 2 }), rec(2, { opaque: 4, alpha: 1 }), whole(3, 9)];
    expect(chunkMean(c, 'opaque')).toBe(3);
    expect(chunkMean(c, 'alpha')).toBe(1);
    expect(chunkMean(c, 'sum')).toBe(3.5);
    expect(chunkMean(c, 'frame')).toBe(9);
    expect(Number.isNaN(chunkMean(c, 'shadow'))).toBe(true);
  });

  it('paired: mean difference b - a and a Student-t half width', () => {
    const p = paired([1, 2, 3, 4], [2, 4, 4, 6]);
    expect(p.reps).toBe(4);
    expect(p.mean).toBe(1.5);
    // differences 1, 2, 1, 2: sd = sqrt(1/3), half = t(3) * sd / 2
    expect(p.half).toBeCloseTo(3.182 * Math.sqrt(1 / 3) / 2, 6);
    expect(paired([1, 1, 1], [1, 1, 1])).toMatchObject({ mean: 0, half: 0, reps: 3 });
    expect(Number.isNaN(paired([1], [2]).half)).toBe(true);
    expect(tCritical975(30)).toBe(2.042);
  });

  it('observedStepMs: the smallest positive gap between distinct readings (a rounded timer shows as that step)', () => {
    expect(observedStepMs([1.0, 1.1, 1.3, 2.0])).toBeCloseTo(0.1, 9);
    expect(observedStepMs([2, 2, 2])).toBeNull();
    expect(observedStepMs([3, 4, 6])).toBe(1);
  });

  it('flatCheck: the 12.7 ms signature (one value, or a spread under 2%) is flagged, a real series is not, and a short one is not judged', () => {
    expect(flatCheck(Array.from({ length: 100 }, () => 12.7)).flat).toBe(true);
    expect(flatCheck(Array.from({ length: 100 }, (_, i) => 12.7 + (i % 3) * 0.05)).flat).toBe(true);
    const real = Array.from({ length: 100 }, (_, i) => 5 + (i % 17) * 0.4 + (i % 5) * 0.13);
    expect(flatCheck(real).flat).toBe(false);
    expect(flatCheck([12.7, 12.7]).flat).toBe(false);
  });
});

describe('gfx-ab gpu mode: arguments and the drawing buffer', () => {
  it('defaults: High at 1920x1080, five scenes including the night one, no check', () => {
    const o = parseGpuArgs([], '2026-12-19T10:00:00.000Z');
    expect(o.preset).toBe('high');
    expect(o.viewport).toEqual(GPU_VIEWPORT);
    expect(o.viewport).toEqual({ width: 1920, height: 1080 });
    expect(o.scenes).toContain('eastham-square-night');
    expect(o.check).toBe(false);
    expect(o.label).toBe('gfx-ab-gpu-2026-12-19T10-00-00-000Z');
  });

  it('parses --viewport, --preset medium, --check and the counts; refuses bad values with a usage error', () => {
    const o = parseGpuArgs(['--viewport', '1280x720', '--preset', 'medium', '--check', '--reps', '10', '--time', 'live', '--scenes', 'a,b']);
    expect(o).toMatchObject({ viewport: { width: 1280, height: 720 }, preset: 'medium', check: true, reps: 10, liveTime: true, scenes: ['a', 'b'] });
    for (const bad of [['--viewport', '1920'], ['--viewport', '1920x'], ['--preset', 'classic'], ['--reps', '3'], ['--time', 'x'], ['--label', 'a b'], ['--nope']]) expect(() => parseGpuArgs(bad)).toThrow(GpuUsageError);
    expect(parseViewport('1920x1080')).toEqual({ width: 1920, height: 1080 });
  });

  it('bufferProblem: null when the page has the requested drawing buffer, a plain sentence naming both sizes when it does not', () => {
    const got = { w: 1920, h: 1080, dpr: 1, inner: [1920, 1080] };
    expect(bufferProblem(got, { width: 1920, height: 1080 })).toBeNull();
    expect(bufferProblem(got, null)).toBeNull();
    expect(bufferProblem({ ...got, w: 1890, h: 1060 }, { width: 1920, height: 1080 })).toContain('1890x1060');
    expect(bufferProblem({ ...got, dpr: 2 }, { width: 960, height: 540 })).toContain('devicePixelRatio 2');
    expect(bufferProblem(null, { width: 1920, height: 1080 })).toContain('no world canvas');
  });

  it('the arms: the shipped preset and everything off, plus the A/A control and the whole-frame reference under --check', () => {
    expect(variantsOf(false).map((v) => v.id)).toEqual(['preset/passes', 'none/passes']);
    expect(variantsOf(true).map((v) => `${v.id}:${v.effects}:${v.timer}`)).toEqual(['preset/passes:preset:passes', 'none/passes:none:passes', 'preset/passes-b:preset:passes', 'preset/frame:preset:frame']);
  });

  it('the gfx-ab tools know exactly the four shipped presets: the withdrawn Ultra preset is an unknown capture and an unknown --preset', () => {
    expect([...ALL_PRESETS]).toEqual(['classic', 'low', 'medium', 'high']);
    expect(variantSpec('high').preset).toBe('high');
    expect(() => variantSpec('ultra')).toThrow();
    expect(() => parseCostArgs(['--preset', 'ultra'])).toThrow(CostUsageError);
    expect(() => parseGpuArgs(['--preset', 'ultra'])).toThrow(GpuUsageError);
    expect(parseCostArgs(['--preset', 'medium']).preset).toBe('medium');
  });
});

// ---- checks over synthetic chunks ------------------------------------------------------------------------------------------------------------------

const chunk = (rep: number, variant: string, perFrame: Array<Record<string, number>>, frameMs: number[] = []): GpuChunk => ({
  rep, variant, cpu: [1, 1, 1], total: [4, 4, 4],
  gpu: [...perFrame.map((ms, i) => rec(rep * 1000 + i + 1, ms)), ...frameMs.map((v, i) => whole(rep * 1000 + 500 + i, v))],
});

describe('gfx-ab gpu mode: the A/A and sum-versus-frame checks', () => {
  const mk = (aaShift: number, frameMs: number, reps = 8): GpuChunk[] => {
    const out: GpuChunk[] = [];
    for (let rep = 1; rep <= reps; rep++) {
      const j = (rep % 3) * 0.01;
      out.push(chunk(rep, 'preset/passes', [{ opaque: 4 + j, alpha: 1 }, { opaque: 4 + j, alpha: 1 }]));
      out.push(chunk(rep, 'preset/passes-b', [{ opaque: 4 + j + aaShift, alpha: 1 }, { opaque: 4 + j + aaShift, alpha: 1 }]));
      out.push(chunk(rep, 'preset/frame', [], [frameMs + j, frameMs + j]));
      out.push(chunk(rep, 'none/passes', [{ opaque: 1, alpha: 1 }, { opaque: 1, alpha: 1 }]));
    }
    return out;
  };

  it('a consistent run: A/A within the bar, the sum a little under the whole frame (it holds the clear, the blit and the gaps)', () => {
    const c = checkOf(mk(0, 5.4), null);
    expect(c.aa.sum.mean).toBe(0);
    expect(c.aaConsistent).toBe(true);
    expect(c.sumBelowFrame).toBe(true);
    expect(c.sumClose).toBe(true);
    expect(c.frameVsSum.mean).toBeCloseTo(0.4, 2);
    expect(c.frameVsSum.ratio).toBeCloseTo(5.01 / 5.41, 1);
    expect(c.frameFlat.flat).toBe(false);
  });

  it('a timed-twice mismatch is caught: the A/A arm 1 ms off makes the check fail', () => {
    const c = checkOf(mk(1, 5.4), null);
    expect(c.aa.sum.mean).toBeCloseTo(1, 6);
    expect(c.aaConsistent).toBe(false);
  });

  it('a sum above the whole frame is caught (the per-pass queries must not read more than the frame they sit in)', () => {
    const c = checkOf(mk(0, 4.0), null);
    expect(c.sumBelowFrame).toBe(false);
    expect(c.sumClose).toBe(false);
  });

  it('a whole-frame series that sits on one value is flagged (the old 12.7 ms signature)', () => {
    const chunks = mk(0, 12.7, 12).map((c) => (c.variant === 'preset/frame' ? { ...c, gpu: c.gpu.map((r) => (r.frameMs === null ? r : { ...r, frameMs: 12.7 })) } : c));
    expect(checkOf(chunks, null).frameFlat.flat).toBe(true);
  });

  it('summarize + formatGpuScene: one block per arm with per-pass median and p95, the checks, the stop', () => {
    const chunks = mk(0, 5.4);
    const variants = variantsOf(true).map((v) => summarize(v.id, chunks, 2));
    const base = variants[0];
    expect(base.chunks).toBe(8);
    expect(base.gpu.passes.opaque.median).toBeCloseTo(4.01, 2);
    expect(base.missing).toBe(0);
    const r: GpuSceneResult = { scene: 'eastham-square', preset: 'high', viewport: { w: 1920, h: 1080 }, time: 'frozen', reps: 8, chunk: 2, variants, check: checkOf(chunks, null), stopped: null, renderer: 'test gpu' };
    const text = formatGpuScene(r);
    expect(text).toContain('eastham-square preset high at 1920x1080');
    expect(text).toContain('preset/passes:');
    expect(text).toMatch(/opaque\s+4\.01 \/ 4\.0\d ms/);
    expect(text).toContain('A/A');
    expect(text).toContain('CONSISTENT');
    expect(text).not.toContain('STOPPED');
    expect(formatGpuScene({ ...r, stopped: 'budget' })).toContain('STOPPED: budget');
  });

  it('without --check the report says the unattributed share was not measured; with it, it prints the number instead', () => {
    const chunks = mk(0, 5.4);
    const variants = variantsOf(false).map((v) => summarize(v.id, chunks, 2));
    const base: GpuSceneResult = { scene: 's', preset: 'high', viewport: { w: 1920, h: 1080 }, time: 'frozen', reps: 8, chunk: 2, variants, check: null, stopped: null };
    expect(formatGpuScene(base)).toContain('unattributed GPU share');
    expect(formatGpuScene(base)).toContain('not measured without --check');
    const checked = formatGpuScene({ ...base, check: checkOf(chunks, null) });
    expect(checked).not.toContain('not measured without --check');
    expect(checked).toContain('whole frame minus per-pass sum');
  });

  it('frames the timer did not report are counted, not hidden', () => {
    const s = summarize('preset/passes', [chunk(1, 'preset/passes', [{ opaque: 1 }, { opaque: 1 }, { opaque: 1 }])], 10);
    expect(s.asked).toBe(10); expect(s.missing).toBe(7);
  });
});

// ---- cost mode: --gpu-passes ------------------------------------------------------------------------------------------------------------------------

describe('gfx-ab cost mode: --viewport and --gpu-passes', () => {
  it('parse: off by default (the lab canvas, no timer), set by the flags', () => {
    const d = parseCostArgs([]);
    expect(d.viewport).toBeNull(); expect(d.gpuPasses).toBe(false);
    const o = parseCostArgs(['--viewport', '1920x1080', '--gpu-passes']);
    expect(o.viewport).toEqual({ width: 1920, height: 1080 }); expect(o.gpuPasses).toBe(true);
    expect(() => parseCostArgs(['--viewport', 'wide'])).toThrow();
  });

  const costRec = (rep: number, arm: string, gpu?: GpuRec[]): CostRecord => ({ rep, arm, cpu: [1], total: [2], ...(gpu ? { gpu } : {}) });
  it('gpuOfRecords: per pass off and on, and the paired change of the chunk means per pass and for the sum', () => {
    const recs: CostRecord[] = [];
    for (let rep = 1; rep <= 6; rep++) {
      recs.push(costRec(rep, 'off', [rec(rep * 10, { opaque: 2, alpha: 1 })]));
      recs.push(costRec(rep, 'on', [rec(rep * 10 + 1, { opaque: 2, alpha: 1, shadow: 1.5 })]));
    }
    const g = gpuOfRecords(recs);
    expect(g.off.passes.shadow).toBeUndefined();
    expect(g.on.passes.shadow.median).toBe(1.5);
    expect(g.delta.shadow).toMatchObject({ mean: NaN, reps: 0 });
    expect(g.delta.opaque.mean).toBe(0);
    expect(g.delta.sum.mean).toBe(1.5);
    expect(g.delta.sum.half).toBe(0);
  });

  it('gpuText: empty without the timer, the sum and every pass with it; a pass drawn in only one arm shows - for the other', () => {
    const base = { gpu: undefined } as unknown as CostResult;
    expect(gpuText(base)).toBe('');
    const recs: CostRecord[] = [];
    for (let rep = 1; rep <= 4; rep++) { recs.push(costRec(rep, 'off', [rec(rep, { opaque: 2 })])); recs.push(costRec(rep, 'on', [rec(rep + 100, { opaque: 2, shadow: 1 })])); }
    const t = gpuText({ gpu: gpuOfRecords(recs) } as unknown as CostResult);
    expect(t).toContain('GPU passes, median ms off -> on');
    expect(t).toContain('sum 2.00 -> 3.00');
    expect(t).toContain('shadow - -> 1.00');
    expect(t).toContain('opaque 2.00 -> 2.00');
  });
});

// ---- the chunk driver over a fake page ------------------------------------------------------------------------------------------------------------

describe('measureChunk with the GPU timer: results are read in a later task and filtered to the measured frames', () => {
  const page = (o: { gpu?: { seen0: number; seen1: number } | null; drains: Array<{ ok: boolean; records?: GpuRec[]; stats?: Record<string, unknown>; why?: string }> }): { p: BuildPage; calls: string[] } => {
    const calls: string[] = [];
    let d = 0;
    const p: BuildPage = {
      evaluate: async (js: string) => {
        if (js === GPU_DRAIN_JS) { calls.push('drain'); return o.drains[Math.min(d++, o.drains.length - 1)]; }
        calls.push('chunk');
        return { ok: true, cpu: [1, 1, 1], total: [2, 2, 2], ...(o.gpu === null ? {} : { gpu: o.gpu ?? { seen0: 2, seen1: 5 } }) };
      },
      waitForTimeout: async () => { calls.push('wait'); },
      close: async () => undefined,
    };
    return { p, calls };
  };
  const stats = (inflight: number): Record<string, unknown> => ({ seen: 5, inflight });

  it('keeps the records of frames 3..5 only (the warm frames and earlier chunks drop out) and reports the timer counters', async () => {
    const { p } = page({ drains: [{ ok: true, records: [1, 2, 3, 4, 5].map((f) => rec(f, { opaque: f })), stats: stats(0) }] });
    const r = await measureChunk(p, 'candidate', { chunk: 3, warm: 2, liveTime: false, gpuPass: 'passes' });
    expect(r.gpu!.map((x) => x.frame)).toEqual([3, 4, 5]);
    expect(r.gpuReport).toMatchObject({ seen: 5 });
  });

  it('keeps draining while queries are in flight: records that land in a later read are not lost', async () => {
    const { p, calls } = page({ drains: [
      { ok: true, records: [rec(3, { opaque: 3 })], stats: stats(2) },
      { ok: true, records: [rec(4, { opaque: 4 })], stats: stats(1) },
      { ok: true, records: [rec(5, { opaque: 5 })], stats: stats(0) },
    ] });
    const r = await measureChunk(p, 'candidate', { chunk: 3, warm: 2, liveTime: false, gpuPass: 'passes' });
    expect(r.gpu!.map((x) => x.frame)).toEqual([3, 4, 5]);
    expect(calls.filter((c) => c === 'drain')).toHaveLength(3);
    expect(calls.filter((c) => c === 'wait')).toHaveLength(2);
  });

  it('gives up after a bounded number of reads when the queries never land (the frames are then counted missing by the caller)', async () => {
    const { p, calls } = page({ drains: [{ ok: true, records: [], stats: stats(3) }] });
    const r = await measureChunk(p, 'candidate', { chunk: 3, warm: 2, liveTime: false, gpuPass: 'passes' });
    expect(r.gpu).toEqual([]);
    expect(calls.filter((c) => c === 'drain')).toHaveLength(20);
  });

  it('a page without the timer handle, or a chunk that did not turn it on, is an error and not an empty reading', async () => {
    await expect(measureChunk(page({ drains: [{ ok: false, why: 'window.__ac.acgl2.gpuPass is missing' }] }).p, 'candidate', { chunk: 3, warm: 2, liveTime: false, gpuPass: 'passes' })).rejects.toThrow(/gpuPass is missing/);
    await expect(measureChunk(page({ gpu: null, drains: [] }).p, 'candidate', { chunk: 3, warm: 2, liveTime: false, gpuPass: 'passes' })).rejects.toThrow(/no GPU frame range/);
  });

  it('without gpuPass the timer is never touched: no drain, no gpu field', async () => {
    const { p, calls } = page({ gpu: null, drains: [] });
    const r = await measureChunk(p, 'candidate', { chunk: 3, warm: 2, liveTime: false });
    expect(r.gpu).toBeUndefined();
    expect(calls).toEqual(['chunk']);
  });
});

// ---- a wrong-size drawing buffer in cost mode ----------------------------------------------------------------------------------------------------

describe('gfx-ab cost mode: a drawing buffer of the wrong size stops the run (exit 3), never a stack and exit 1', () => {
  const o = { reps: 6, chunk: 10, warm: 2, settleMs: 0, pixelThreshold: 4, toleranceMs: 0.1 };
  const noPage = { bp: undefined as unknown as BuildPage, refreshMs: null };

  it('the opener refusing the size stops the run with its sentence, keeps what is there, and the exit code is 3', async () => {
    const run: CostRun = { results: [], stopped: null };
    const opened: string[] = [];
    await runCostScenes(run, ['a', 'b'], ['lights'], o, async (scene) => { opened.push(scene); throw new BufferSizeError(`${scene}: the drawing buffer is 1890x1060 (window 1890x1060, devicePixelRatio 1), not the requested 1920x1080`); }, Date.now() + 60_000, Date.now, () => undefined);
    expect(run.stopped).toContain('1890x1060');
    expect(run.stopped).toContain('not the requested 1920x1080');
    expect(opened).toEqual(['a']); // the second scene is never opened
    expect(run.results).toEqual([]);
    expect(costExitCode(run, { expectations: [] })).toBe(3);
  });

  it('any other opener failure is NOT swallowed: it still propagates (a game that did not boot is exit 1, a different thing)', async () => {
    const run: CostRun = { results: [], stopped: null };
    await expect(runCostScenes(run, ['a'], ['lights'], o, async () => { throw new Error('game never booted'); }, Date.now() + 60_000, Date.now, () => undefined)).rejects.toThrow('game never booted');
    expect(run.stopped).toBeNull();
    void noPage;
  });
});

// ---- perf-ablate's per-pass line ------------------------------------------------------------------------------------------------------------------

describe('perf-ablate: the per-pass line carries the frame median and the unattributed remainder, and says which timer made the gpu line', () => {
  const sum = (n: number, frames: number, median: Record<string, number>, s: number) => ({ n, frames, median, counts: Object.fromEntries(Object.keys(median).map((k) => [k, n])), sum: s });
  const ctx = {
    gpuPass: { base: sum(40, 80, { opaque: 3, alpha: 1 }, 4.1), ablated: sum(40, 80, { opaque: 2.5, alpha: 1 }, 3.6) },
    gpu: { base: { ms: 5, measured: 40, frames: 80 }, ablated: { ms: 4.4, measured: 40, frames: 80 } },
    recorderContext: { gpuPassTimer: true },
  };

  it('frame median, passes sum and unattributed (frame minus sum) per arm', () => {
    const l = gpuPassLine(ctx)!;
    expect(l).toContain('opaque 3.00 -> 2.50');
    expect(l).toContain('base: frame median 5.00 ms (40 frames), passes sum 4.10 ms, unattributed 0.90 ms');
    expect(l).toContain('ablated: frame median 4.40 ms (40 frames), passes sum 3.60 ms, unattributed 0.80 ms');
  });

  it('no whole-frame reading in the row: it says so instead of printing a remainder', () => {
    const l = gpuPassLine({ gpuPass: ctx.gpuPass })!;
    expect(l).toContain('base: frame median not measured');
    expect(l).not.toContain('unattributed');
  });

  it('gpuLine names the method: the per-pass timer whole-frame query, or the old whole-render query', () => {
    expect(gpuLine(ctx)).toContain('method: per-pass timer whole-frame query, every other frame');
    expect(gpuLine({ ...ctx, recorderContext: { gpuPassTimer: false } })).toContain('method: whole sm.render query, every frame');
    expect(gpuLine({ gpu: ctx.gpu })).not.toContain('method:');
  });
});
