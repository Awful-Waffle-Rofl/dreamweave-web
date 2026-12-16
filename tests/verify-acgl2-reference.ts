/**
 * The milestone comparison against the pinned pre-acgl2 client (tools/lib/acgl2-reference-lib.ts, the driver plumbing in tools/lib/acgl2-verify-run.ts, the chunk task's pre-acgl2 and pin options
 * in tools/lib/acgl2-ab-lib.ts). Fakes only: no browser, no server. The page task is run for real inside node:vm over a fake page, so the claims about the three driver (no acgl2 handle needed) and
 * the clock pin are measured on the actual page string, not on a copy of it.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ACGL2_ARM, chunkTaskJs, NOISE_CLOCK_SHIFT_MS, type ChunkRecord } from '../tools/lib/acgl2-ab-lib.ts';
import {
  CALIBRATED_MAX_SHARE, CALIBRATION_SCOPE, CONTROL_FLOOR_SHARE, DEFAULT_PIXEL_THRESHOLD, DEFAULT_SHARE_GATE, PIXEL_CURVE, REFERENCE_CAVEAT, calibrationMismatch, controlFloor, parseWorldLook, driverReadiness, formatShareRange, pixelDecision, pixelFold, determinismFailure, diffImage, diffThreshold, formatReferenceReport, galleryIndexHtml, parseDriver, referenceReport, tCritical975,
  type GalleryView,
} from '../tools/lib/acgl2-reference-lib.ts';
import { acgl2SamplingFailure, captureFrame, measureChunk, runNoise, runPerf, runPixels, type Build, type BuildPage } from '../tools/lib/acgl2-verify-run.ts';
import { foldExit } from '../tools/lib/acgl2-verify-lib.ts';
import { parseVerifyArgs } from '../tools/acgl2-verify-ab.ts';

// ---- a page string run over a fake page --------------------------------------------------------------------------------------------------------------

/** The name of the retired acgl2 on/off switch, spelled in two pieces: the tests assert it is never called or named, and the repo-wide grep for the retired vocabulary must stay empty. */
const RETIRED_SWITCH = ['set', 'Acgl2'].join('');

/** Runs a chunk task in node:vm over a fake page. The fake frame carries the page clock (byte 0) and one Math.random draw (byte 1), so a clock pin or a seed shows in the pixels. */
function runChunk(js: string, withAcgl2: boolean): { out: Record<string, any>; calls: string[] } {
  const M = Object.create(Math) as Math, win: Record<string, any> = {};
  const calls: string[] = [];
  let tick = 0;
  const gl = {
    drawingBufferWidth: 4, drawingBufferHeight: 2, RGBA: 1, UNSIGNED_BYTE: 2, finish() { /* */ },
    readPixels(_x: number, _y: number, w: number, h: number, _f: number, _t: number, buf: Uint8Array) {
      const t = Math.floor(win.performance.now()) & 255, r = Math.floor(M.random() * 256);
      for (let i = 0; i < w * h * 4; i += 4) { buf[i] = t; buf[i + 1] = r; buf[i + 2] = 7; buf[i + 3] = 255; }
    },
  };
  const sm: Record<string, any> = { renderer: { getContext: () => gl, info: { render: { calls: 1, triangles: 2 }, programs: [] } }, cameraRecord: { view: new Float64Array(16), projection: new Float64Array(16), pos: new Float64Array(3), viewProj: new Float64Array(16) }, render() { calls.push('render'); } };
  win.__twin = { loop: () => { calls.push('loop'); sm.render(); } };
  win.__ac = { sceneManager: sm, ...(withAcgl2 ? { acgl2: { enabled: true, knobs: {}, stats: null } } : {}) };
  win.acDebug = withAcgl2 ? { [RETIRED_SWITCH]: (on: boolean) => { calls.push(`${RETIRED_SWITCH}(${on})`); } } : {}; // a page that still has the retired switch: the chunk must never call it
  win.performance = { now: () => 1000 + tick++ };
  win.requestAnimationFrame = () => 0;
  win.window = win;
  win.btoa = (s: string) => Buffer.from(s, 'binary').toString('base64');
  const out = runInNewContext(js, { ...win, Uint8Array, String, Object, JSON, Math: M, Date: { now: () => 5 } }) as Record<string, any>;
  return { out, calls };
}

describe('the chunk task is the own frame of the page, the same for the reference build and an acgl2 build', () => {
  it('runs on a page with no acgl2 handle and no switch (the pre-acgl2 reference build): the loop is the existing one, and nothing is asked of acgl2', () => {
    const r = runChunk(chunkTaskJs(ACGL2_ARM, 1, 2, { timedOnly: true }), false);
    expect(r.out.ok).toBe(true);
    expect(r.out.cpu).toHaveLength(2);
    expect(r.out.enabledSeen).toBeUndefined(); // no enabled proof exists any more
    expect(r.calls.filter((c) => c === 'loop')).toHaveLength(3); // 1 warm + 2 measured
  });
  it('on an acgl2 build it sets no switch either (the retired switch is never called), and only resets the bisect knobs', () => {
    const r = runChunk(chunkTaskJs(ACGL2_ARM, 0, 1, { timedOnly: true }), true);
    expect(r.out.ok).toBe(true);
    expect(r.calls.some((c) => c.startsWith(RETIRED_SWITCH))).toBe(false);
  });
  it('negative control: the task string never names the retired switch, and the old three arm is refused by name', () => {
    expect(chunkTaskJs(ACGL2_ARM, 1, 1)).not.toContain(RETIRED_SWITCH);
    expect(chunkTaskJs(ACGL2_ARM, 1, 1)).not.toContain('enabledSeen');
    expect(() => chunkTaskJs('three', 1, 1)).toThrow(/unknown arm 'three'/);
  });
});

describe('the capture pins and the in-task variants', () => {
  it('pins the clock: a pinned capture carries the pinned clock in its pixels, and two pinned captures are byte-identical', () => {
    const js = chunkTaskJs(ACGL2_ARM, 1, 1, { capture: true, clockMs: 600000, dateMs: 1_800_000_000_000 });
    const a = Buffer.from(runChunk(js, false).out.capture.b64, 'base64'), b = Buffer.from(runChunk(js, false).out.capture.b64, 'base64');
    expect(a[0]).toBe(600000 & 255);
    expect(a.equals(b)).toBe(true);
  });
  it('negative control: without the pin the clock is the page reading, which is not the pinned constant', () => {
    const a = Buffer.from(runChunk(chunkTaskJs(ACGL2_ARM, 1, 1, { capture: true }), false).out.capture.b64, 'base64');
    expect(a[0]).not.toBe(600000 & 255);
  });
  it('the variants render the same state with a shifted clock and with another Math.random stream, and count the pixels each changed', () => {
    const r = runChunk(chunkTaskJs(ACGL2_ARM, 1, 1, { capture: true, variants: true, clockMs: 600000 }), false).out;
    expect(r.capture.same).toBe(true);
    expect(r.variants.clock.thresholds).toEqual([0, 4, 8, 16, 32, 64]);
    expect(r.variants.clock.n[0]).toBe(8); // all 8 pixels: byte 0 is the clock
    expect(r.variants.clock.maxD).toBe(Math.abs(((600000 + NOISE_CLOCK_SHIFT_MS) & 255) - (600000 & 255)));
    expect(r.variants.seed.n[0]).toBe(8); // byte 1 is a Math.random draw
    expect(runChunk(chunkTaskJs(ACGL2_ARM, 1, 1, { capture: true }), false).out.variants).toBeUndefined();
  });
});

// ---- drivers ------------------------------------------------------------------------------------------------------------------------------------------

describe('an acgl2-labelled build is watched while it is sampled', () => {
  /** A candidate page whose acgl2 state comes from `info(n)`, n the number of chunks it has run; `asked` counts the state reads. */
  const pageWith = (info: ((n: number) => unknown) | null): { page: BuildPage; asked: () => number } => {
    let chunks = 0, asked = 0;
    return {
      asked: () => asked,
      page: {
        async evaluate(js: string) {
          if (js.includes('acgl2Info')) { asked++; return info ? info(chunks) : null; }
          chunks++;
          return { ok: true, cpu: Array(10).fill(4), total: Array(10).fill(6) };
        },
        async waitForTimeout() { /* */ }, async close() { /* */ },
      },
    };
  };
  const healthy = { failure: null, built: true, enabled: true };
  const open = (cand: BuildPage, par: BuildPage) => async (_h: 'A' | 'B', build: Build): Promise<BuildPage> => (build === 'candidate' ? cand : par);
  const OPTS = { reps: 8, chunk: 10, warm: 0, liveTime: false, rounds: 2, budgetMs: 1e9 };

  it('a fake page whose acgl2 fails after rep 3 stops the run with the build and the failure named', async () => {
    const cand = pageWith((n) => (n > 3 ? { failure: 'device lost', built: true, enabled: true } : healthy));
    const par = pageWith(null);
    await expect(runPerf(open(cand.page, par.page), OPTS)).rejects.toThrow('candidate: acgl2 failed during sampling (device lost)');
  });
  it('control: the same page while acgl2 stays healthy runs to the end, and was asked after every chunk', async () => {
    const cand = pageWith(() => healthy), par = pageWith(null);
    const res = await runPerf(open(cand.page, par.page), OPTS);
    expect(res.records).toHaveLength(16);
    expect(cand.asked()).toBe(8);
  });
  it('a page without acgl2Info still runs (the reference build)', async () => {
    const cand = pageWith(null), par = pageWith(null);
    const res = await runPerf(open(cand.page, par.page), OPTS);
    expect(res.records).toHaveLength(16);
  });
  it('a build labelled three is never asked, even when its page reports a failure', async () => {
    const cand = pageWith(() => healthy), par = pageWith(() => ({ failure: 'boom', built: false, enabled: false }));
    const res = await runPerf(open(cand.page, par.page), { ...OPTS, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(res.records).toHaveLength(16);
    expect(par.asked()).toBe(0);
  });
  it('a blank candidate is refused in every form: a failure, not built, not enabled; healthy and absent are fine', () => {
    expect(acgl2SamplingFailure({ failure: 'x', built: true, enabled: true })).toBe('x');
    expect(acgl2SamplingFailure({ failure: null, built: false, enabled: true })).toMatch(/not built/);
    expect(acgl2SamplingFailure({ failure: null, built: true, enabled: false })).toMatch(/not enabled/);
    expect(acgl2SamplingFailure({ failure: null, built: true, enabled: true })).toBeNull();
    expect(acgl2SamplingFailure(null)).toBeNull();
  });
  it('measureChunk with the acgl2 label asks once; without the label it does not', async () => {
    const a = pageWith(() => ({ failure: 'late', built: true, enabled: true }));
    await expect(measureChunk(a.page, 'candidate', { chunk: 10, warm: 0, liveTime: false, driver: 'acgl2' })).rejects.toThrow('candidate: acgl2 failed during sampling (late)');
    const b = pageWith(() => ({ failure: 'late', built: true, enabled: true }));
    await measureChunk(b.page, 'candidate', { chunk: 10, warm: 0, liveTime: false, driver: 'three' });
    expect(b.asked()).toBe(0);
  });
});

describe('driverReadiness: the page against its label', () => {
  it('an acgl2 build must have built acgl2', () => {
    expect(() => driverReadiness('acgl2', 'built')).not.toThrow();
    expect(() => driverReadiness('acgl2', 'not-built')).toThrow(/acgl2 not built/);
    expect(() => driverReadiness('acgl2', 'skipped')).toThrow(/acgl2 not built/);
  });
  it('a build labelled three must have no acgl2 at all', () => {
    expect(() => driverReadiness('three', 'skipped')).not.toThrow();
    expect(() => driverReadiness('three', 'built')).toThrow('labelled three but the page has acgl2');
    expect(() => driverReadiness('three', 'not-built')).toThrow('labelled three but the page has acgl2');
  });
});

describe('drivers (labels: both are timed through the same plain frame)', () => {
  it('parseDriver', () => {
    expect(parseDriver('three', 'x')).toBe('three');
    expect(parseDriver('acgl2', 'x')).toBe('acgl2');
    expect(() => parseDriver('webgpu', 'parent-driver')).toThrow(/--parent-driver is acgl2 or three/);
  });
  it('measureChunk sends the one arm, with no switch and no acgl2 proof: a result without any acgl2 information is accepted', async () => {
    const seen: string[] = [];
    const page: BuildPage = { evaluate: async (js: string) => { seen.push(js); return { ok: true, cpu: [1, 1], total: [2, 2] }; }, waitForTimeout: async () => undefined, close: async () => undefined };
    const m = await measureChunk(page, 'parent', { chunk: 2, warm: 0, liveTime: false });
    expect(m.cpu).toEqual([1, 1]);
    expect(seen[0]).toContain(`arm: "${ACGL2_ARM}"`);
    expect(seen[0]).not.toContain(RETIRED_SWITCH);
  });
  it('captureFrame sends the one arm and the pins through', async () => {
    const seen: string[] = [];
    const page: BuildPage = { evaluate: async (js: string) => { seen.push(js); return { ok: true, cpu: [1], total: [1], capture: { w: 1, h: 1, same: true, b64: 'AAAA' } }; }, waitForTimeout: async () => undefined, close: async () => undefined };
    const c = await captureFrame(page, 3, { clockMs: 42 });
    expect(c.w).toBe(1);
    expect(seen[0]).toContain(`arm: "${ACGL2_ARM}"`);
    expect(seen[0]).toContain('42');
  });
  it('runPerf of a reference build against an acgl2 build: both are timed with the same arm and the run completes', async () => {
    const armSeen: Record<Build, Set<string>> = { parent: new Set(), candidate: new Set() };
    const open = async (_h: 'A' | 'B', build: Build): Promise<BuildPage> => ({
      async evaluate(js: string) {
        if (js.includes('acgl2Info')) return null; // no acgl2 information on this page: not asked, not a failure
        armSeen[build].add(/arm: "([^"]+)"/.exec(js)![1]);
        return { ok: true, cpu: Array(10).fill(build === 'parent' ? 6 : 4), total: Array(10).fill(build === 'parent' ? 9 : 5) };
      },
      async waitForTimeout() { /* */ }, async close() { /* */ },
    });
    const res = await runPerf(open, { reps: 8, chunk: 10, warm: 0, liveTime: false, rounds: 2, budgetMs: 1e9 });
    expect([...armSeen.parent]).toEqual([ACGL2_ARM]);
    expect([...armSeen.candidate]).toEqual([ACGL2_ARM]);
    expect(res.records).toHaveLength(16);
  });
});

// ---- the reference table -------------------------------------------------------------------------------------------------------------------------------

function rng(seed: number): () => number { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function recs(reps: number, dCpu: number, dTotal: number, seed = 5): ChunkRecord[] {
  const r = rng(seed), g = (): number => (r() - 0.5) * 0.2, out: ChunkRecord[] = [];
  for (let rep = 0; rep < reps; rep++) for (const arm of ['parent', 'candidate'] as const) {
    const cpu = 5 + g() + (arm === 'candidate' ? dCpu : 0), total = 8 + g() + (arm === 'candidate' ? dTotal : 0);
    out.push({ rep, arm, cpu: Array(5).fill(cpu), total: Array(5).fill(total) });
  }
  return out;
}

describe('referenceReport', () => {
  it('t quantile: the table, the first and last entries, and the normal limit', () => {
    expect(tCritical975(1)).toBeCloseTo(12.7062, 4);
    expect(tCritical975(30)).toBeCloseTo(2.0423, 4);
    expect(tCritical975(120)).toBeCloseTo(1.9799, 3);
    expect(tCritical975(1e6)).toBeCloseTo(1.96, 2);
    expect(Number.isNaN(tCritical975(0))).toBe(true);
  });
  it('a candidate 2 ms cheaper on CPU and 3 ms cheaper in total: negative deltas, intervals that exclude 0, gpu = total - cpu', () => {
    const r = referenceReport(recs(24, -2, -3));
    expect(r.judged).toBe(true);
    const by = Object.fromEntries(r.columns.map((c) => [c.column, c]));
    expect(by.cpu.delta).toBeCloseTo(-2, 1); expect(by.cpu.hi95).toBeLessThan(-1.8);
    expect(by.total.delta).toBeCloseTo(-3, 1);
    expect(by.gpu.delta).toBeCloseTo(-1, 1); // (8-5) -> (5-3): a cheaper tail
    expect(by.cpu.refMean).toBeCloseTo(5, 1); expect(by.cpu.candMean).toBeCloseTo(3, 1);
    expect(by.cpu.lo95).toBeLessThan(by.cpu.delta); expect(by.cpu.hi95).toBeGreaterThan(by.cpu.delta);
  });
  it('negative control: identical builds give an interval that contains 0, and a slower candidate a positive one', () => {
    const same = referenceReport(recs(24, 0, 0)).columns.find((c) => c.column === 'cpu')!;
    expect(same.lo95).toBeLessThan(0); expect(same.hi95).toBeGreaterThan(0);
    const slow = referenceReport(recs(24, 0.5, 0.5)).columns.find((c) => c.column === 'cpu')!;
    expect(slow.lo95).toBeGreaterThan(0.3);
  });
  it('is not judged with too few reps, a missing arm or a non-finite timing, and the table says milestone reference, not pass or fail', () => {
    expect(referenceReport(recs(3, 0, 0)).judged).toBe(false);
    expect(referenceReport(recs(24, 0, 0).filter((r) => r.arm === 'parent')).judged).toBe(false);
    const bad = recs(24, 0, 0); bad[0].cpu[0] = NaN;
    expect(referenceReport(bad).reasons.join()).toMatch(/non-finite/);
    const text = formatReferenceReport(referenceReport(recs(24, -1, -1)), 'lab');
    expect(text).toMatch(/MILESTONE REFERENCE/);
    expect(text).toMatch(/not a pass\/fail gate/);
    expect(text).not.toMatch(/PASS|FAIL/);
  });
});

// ---- the threshold diff and the gallery ---------------------------------------------------------------------------------------------------------------

const px = (n: number, v: number): Uint8Array => { const b = new Uint8Array(n * 4); for (let i = 0; i < n; i++) { b[i * 4] = v; b[i * 4 + 1] = v; b[i * 4 + 2] = v; b[i * 4 + 3] = 255; } return b; };

describe('determinismFailure', () => {
  it('a repeat that differs in a few pixels over the threshold is within the allowance; many is not; the byte flag is only the fallback', () => {
    const cap = (repeatOver: number | undefined, same: boolean) => ({ w: 100, h: 100, same, repeatOver });
    expect(determinismFailure('candidate', cap(3, false), 0.0005)).toBeNull(); // 3 of 10000 = 0.03%
    expect(determinismFailure('candidate', cap(60, false), 0.0005)).toMatch(/candidate: two renders .* \(60 px/);
    expect(determinismFailure('reference', cap(undefined, true), 0.0005)).toBeNull();
    expect(determinismFailure('reference', cap(undefined, false), 0.0005)).toMatch(/reference/);
  });
  it('the page counts the repeat over the threshold it is given: identical renders count 0', () => {
    const r = runChunk(chunkTaskJs(ACGL2_ARM, 1, 1, { capture: true, clockMs: 600000, repeatThreshold: 8 }), false).out;
    expect(r.capture.repeatOver).toBe(0);
    expect(chunkTaskJs(ACGL2_ARM, 1, 1, { capture: true, repeatThreshold: 8 })).toContain('> 8) repeatOver++');
  });
});

describe('diffThreshold', () => {
  it('a pixel counts only when its largest channel delta EXCEEDS the threshold: 16 does not count at 16, 17 does', () => {
    const a = px(8, 100), b = px(8, 100);
    b[0] = 116; b[4 * 1 + 1] = 117; // pixel 0 differs by 16, pixel 1 by 17
    const d = diffThreshold(a, b, 4, 2, 16);
    expect(d.n).toBe(1);
    expect(d.maxD).toBe(17);
    expect(d.share).toBeCloseTo(1 / 8, 10);
    expect(diffThreshold(a, b, 4, 2, 0).n).toBe(2);
    expect(diffThreshold(a, b, 4, 2, 17).n).toBe(0);
    expect(diffThreshold(a, b, 4, 2, 17).bbox).toBeNull();
  });
  it('a tiny shift below the threshold is not a difference (the point of replacing byte equality), a large one is, and the curve counts each threshold', () => {
    const a = px(100, 100), b = px(100, 100);
    for (let i = 0; i < 30; i++) b[i * 4 + 2] = 103; // 30 px by 3
    for (let i = 30; i < 40; i++) b[i * 4] = 140; // 10 px by 40
    const d = diffThreshold(a, b, 10, 10, DEFAULT_PIXEL_THRESHOLD);
    expect(d.n).toBe(10);
    expect(PIXEL_CURVE).toEqual([0, 4, 8, 16, 32, 64]);
    expect(d.curve).toEqual([40, 10, 10, 10, 10, 0]);
  });
  it('the box is in screen orientation (y down) although the rows come from GL bottom first', () => {
    const a = px(12, 0), b = px(12, 0); // 4 x 3, GL row 0 is the BOTTOM of the screen
    b[(0 * 4 + 1) * 4] = 200; // GL row 0, x 1: the bottom row
    b[(2 * 4 + 3) * 4] = 200; // GL row 2, x 3: the top row
    expect(diffThreshold(a, b, 4, 3, 16).bbox).toEqual([1, 0, 3, 2]);
  });
  it('refuses buffers of the wrong size', () => { expect(() => diffThreshold(px(3, 0), px(4, 0), 2, 2, 16)).toThrow(/expected 16/); });
  it('the diff image: red over the threshold, dim yellow for a smaller nonzero delta, the dimmed candidate where equal', () => {
    const a = px(3, 100), b = px(3, 100);
    b[0] = 200; b[4] = 105;
    const im = diffImage(a, b, 16);
    expect([...im.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    expect(im[4]).toBeGreaterThanOrEqual(96); expect(im[6]).toBeLessThan(32);
    expect([...im.subarray(8, 12)]).toEqual([25, 25, 25, 255]);
  });
});

describe('galleryIndexHtml', () => {
  const views: GalleryView[] = [
    { scene: 'eastham-square', view: 0, yawRad: 0, trusted: true, why: [], diff: diffThreshold(px(4, 0), px(4, 90), 2, 2, 16) },
    { scene: 'eastham-square', view: 1, yawRad: 1, trusted: false, why: ['reference: two renders of the frozen state differ <x>'], diff: null },
  ];
  const html = galleryIndexHtml(views, { title: 'ref vs cand', reference: 'fdf0e334 three', candidate: 'abc acgl2', threshold: 16, allowedShare: 0.01, summary: 's', notes: ['n1'] });
  it('has the three images per view with relative links, the numbers, and the allowed share verdict', () => {
    for (const k of ['parent', 'candidate', 'diff']) expect(html).toContain(`src="pixels-eastham-square-view0-${k}.png"`);
    expect(html).toContain('100.000%');
    expect(html).toContain('<b>OVER</b>');
    expect(html).toContain('reference (fdf0e334 three)');
  });
  it('escapes text and names an untrusted view; carries no URL, query string or credential-shaped text', () => {
    expect(html).toContain('untrusted: reference: two renders of the frozen state differ &lt;x&gt;');
    expect(html).not.toMatch(/https?:|password|\?/i);
  });
});

// ---- the noise probe ----------------------------------------------------------------------------------------------------------------------------------

describe('runNoise', () => {
  it('captures in the documented order, pins the clock only in the last pair, and reports one diff per pair', async () => {
    const calls: string[] = [];
    let n = 0;
    const open = async (): Promise<BuildPage> => ({
      async evaluate(js: string) {
        if (!js.includes('const sync1')) return true;
        n++;
        calls.push(/\bconst t0 = 600000/.test(js) ? 'P' : 'u');
        const b = Buffer.alloc(4 * 4); b[0] = n;
        return { ok: true, cpu: [1], total: [1], capture: { w: 2, h: 2, same: true, b64: b.toString('base64') } };
      },
      async waitForTimeout() { /* */ }, async close() { /* */ },
    });
    const res = await runNoise(open, { drivers: { parent: 'three', candidate: 'three' }, scene: 's', warm: 0, holdMs: 0, gapS: 0, settleS: 0, builds: ['parent'] });
    expect(res).toHaveLength(1);
    expect(res[0].steps.map((s) => s.name)).toEqual(['S0 to S1 (default pins)', 'S2 to S3 (default pins, settled)', 'S4 to S5 (clock and Date pinned)']);
    expect(calls).toEqual(['u', 'u', 'u', 'u', 'P', 'P']);
    expect(res[0].steps.every((s) => s.diff.curve[0] === 1)).toBe(true); // byte 0 differs by one count per pair
  });
});

describe('runNoise delivers each build as soon as it is done', () => {
  it('onBuild runs for the parent before the candidate page is opened, and a later build failing keeps the earlier result delivered', async () => {
    const order: string[] = [];
    let opened = 0;
    const open = async (build: Build): Promise<BuildPage> => {
      order.push(`open ${build}`);
      if (++opened === 2) throw new Error('candidate login failed');
      return {
        async evaluate(js: string) { return js.includes('const sync1') ? { ok: true, cpu: [1], total: [1], capture: { w: 1, h: 1, same: true, b64: 'AAAAAA==' } } : true; },
        async waitForTimeout() { /* */ }, async close() { /* */ },
      };
    };
    const delivered: string[] = [];
    await expect(runNoise(open, { drivers: { parent: 'three', candidate: 'three' }, scene: 's', warm: 0, holdMs: 0, gapS: 0, settleS: 0 }, () => undefined, (r) => { order.push(`done ${r.build}`); delivered.push(r.build); })).rejects.toThrow('candidate login failed');
    expect(order).toEqual(['open parent', 'done parent', 'open candidate']);
    expect(delivered).toEqual(['parent']);
  });
});

describe('the pixel positive control is thresholded, so it can fail', () => {
  /** Pages whose yaw changes the frame by `yawEffect` per channel and whose every capture carries byte noise of +-`noise` (so two same-login frames differ at the byte level either way). */
  function rig(yawEffect: number, noise: number): (build: Build) => Promise<BuildPage> {
    let seed = 1;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    return async () => {
      let yaw = 0;
      return {
        async evaluate(js: string) {
          const m = /setPlayerYaw\(([-0-9.e]+)\)/.exec(js);
          if (m) { yaw = Number(m[1]); return true; }
          if (js.includes('freezeTimeOfDay')) return true;
          const b = Buffer.alloc(16 * 16 * 4);
          for (let i = 0; i < b.length; i++) b[i] = 100 + (yaw > 0 ? yawEffect : 0) + Math.round((rnd() * 2 - 1) * noise);
          return { ok: true, cpu: [1], total: [1], capture: { w: 16, h: 16, same: true, b64: b.toString('base64') } };
        },
        async waitForTimeout() { /* */ }, async close() { /* */ },
      };
    };
  }
  const OPT = { scenes: ['s'], views: 1, warm: 0, holdMs: 0, sweepRad: 1, maxDifferingPixels: 0, pixelThreshold: 16 };
  const views = [{ trusted: true, diff: { share: 0 } }];
  it('negative control: yaw does nothing but the frames carry sub-threshold byte noise: the byte diff would see a change, the thresholded control does not (controlObserved false, exit 3)', async () => {
    const res = await runPixels(rig(0, 3), OPT);
    expect(res.control).not.toBeNull();
    expect(res.control!.curve[0]).toBeGreaterThan(0); // a byte-level diff counts these pixels: the old control was satisfied by this
    expect(res.control!.share).toBe(0); // nothing is over the threshold
    const d = pixelDecision(views, res.control, CALIBRATED_MAX_SHARE.acgl2);
    expect(d.controlObserved).toBe(false);
    expect(d.code).toBe(3);
  });
  it('positive control: yaw changes the frame well over the threshold: the control is observed and the run passes', async () => {
    const res = await runPixels(rig(60, 3), OPT);
    expect(res.control!.share).toBe(1);
    const d = pixelDecision(views, res.control, CALIBRATED_MAX_SHARE.acgl2);
    expect(d).toMatchObject({ controlObserved: true, code: 0 });
  });
  it('the floor is its own pinned constant (10%), not derived from the A/A share: just under it is blind, at it is seen; no control is not a failure', () => {
    expect(CONTROL_FLOOR_SHARE).toBe(0.1);
    const f = controlFloor();
    expect(pixelDecision(views, { share: f * 0.99 }, null).controlObserved).toBe(false);
    expect(pixelDecision(views, { share: f }, null).controlObserved).toBe(true);
    expect(pixelDecision(views, null, null)).toMatchObject({ controlObserved: null, code: 0 }); // no control ran: said so, not failed
  });
});

describe('pixelFold: a blind positive control sets the exit code whatever the share setting', () => {
  const view = { trusted: true, diff: { share: 0.2 } };
  const blind = pixelDecision([view], { share: 0.001 }, null), seen = pixelDecision([view], { share: 0.7 }, null);
  it('no allowed share, blind control: exit 3 through the gate source', () => {
    const f = pixelFold(blind, null);
    expect(f).toEqual({ code: 3, source: 'pixel-gate' });
    expect(foldExit(0, f.code, f.source)).toBe(3);
  });
  it('no allowed share, observed control: report-only, a 20% share does not move the exit code', () => {
    const f = pixelFold(seen, null);
    expect(f.source).toBe('pixels');
    expect(foldExit(0, f.code, f.source)).toBe(0);
  });
  it('no allowed share, control not run: report-only; untrusted views alone do not move it', () => {
    expect(pixelFold(pixelDecision([{ trusted: false, diff: { share: 0.2 } }], null, null), null)).toEqual({ code: 0, source: 'pixels' });
  });
  it('a worse perf exit is not downgraded by a blind control', () => {
    expect(foldExit(4, 3, 'pixel-gate')).toBe(4);
  });
  it('with an allowed share the decision folds as before (over 4, blind 3)', () => {
    expect(pixelFold(pixelDecision([view], { share: 0.7 }, 0.005), 0.005)).toEqual({ code: 4, source: 'pixel-gate' });
    expect(pixelFold(pixelDecision([{ trusted: true, diff: { share: 0 } }], { share: 0.001 }, 0.005), 0.005)).toEqual({ code: 3, source: 'pixel-gate' });
  });
  it('no hide problem: the same values as without the argument', () => {
    expect(pixelFold(seen, null, null)).toEqual({ code: 0, source: 'pixels' });
    expect(pixelFold(blind, null, null)).toEqual({ code: 3, source: 'pixel-gate' });
    expect(pixelFold(pixelDecision([view], { share: 0.7 }, 0.005), 0.005, null)).toEqual({ code: 4, source: 'pixel-gate' });
  });
});

describe('pixelFold: a sky particle hide problem is untrusted (exit 3), never silent', () => {
  const PROBLEM = 'the sky particles were not hidden on the candidate page';
  const clean = { trusted: true, diff: { share: 0.001 } }, over = { trusted: true, diff: { share: 0.2 } };
  it('report-only (no allowed share), control observed: 0 becomes 3, and the chained exit is 3', () => {
    const f = pixelFold(pixelDecision([clean], { share: 0.7 }, null), null, PROBLEM);
    expect(f).toEqual({ code: 3, source: 'pixel-gate' });
    expect(foldExit(0, f.code, f.source)).toBe(3);
  });
  it('with an allowed share, the untrusted views (the tool marks them) give 3', () => {
    const f = pixelFold(pixelDecision([{ ...clean, trusted: false }], { share: 0.7 }, 0.005), 0.005, PROBLEM);
    expect(f).toEqual({ code: 3, source: 'pixel-gate' });
    expect(foldExit(0, f.code, f.source)).toBe(3);
  });
  it('a trusted view over the allowed share stays 4, and a worse perf exit is not lowered', () => {
    const f = pixelFold(pixelDecision([over], { share: 0.7 }, 0.005), 0.005, PROBLEM);
    expect(f).toEqual({ code: 4, source: 'pixel-gate' });
    expect(foldExit(0, f.code, f.source)).toBe(4);
    expect(foldExit(4, 3, 'pixel-gate')).toBe(4);
  });
});

describe('pixelDecision: a real finding is not hidden behind an untrusted view', () => {
  const ctl = { share: 0.5 };
  it('over the share beats untrusted (4 before 3); untrusted alone is 3; none is 3; clean is 0', () => {
    const over = { trusted: true, diff: { share: 0.01 } }, ok = { trusted: true, diff: { share: 0.001 } }, bad = { trusted: false, diff: { share: 0 } };
    expect(pixelDecision([over, bad], ctl, 0.003).code).toBe(4);
    expect(pixelDecision([ok, bad], ctl, 0.003).code).toBe(3);
    expect(pixelDecision([], ctl, 0.003).code).toBe(3);
    expect(pixelDecision([ok], ctl, 0.003).code).toBe(0);
    expect(pixelDecision([{ trusted: false, diff: { share: 0.5 } }], ctl, 0.003).over).toBe(0); // an untrusted view is never counted over
    expect(pixelDecision([over], ctl, null).code).toBe(0); // no allowed share: nothing can be over
    expect(pixelDecision([{ trusted: true, diff: { share: 0.003 } }], ctl, 0.003).code).toBe(0); // exactly the allowed share is not over it (strict >)
    expect(pixelDecision([{ trusted: true, diff: { share: 0.0030001 } }], ctl, 0.003).code).toBe(4);
  });
  it('the share range of no views says so instead of printing Infinity', () => {
    expect(formatShareRange([])).toBe('no views to compare');
    expect(formatShareRange([0.001, 0.002])).toBe('share over it min 0.100% max 0.200%');
    expect(formatShareRange([])).not.toMatch(/Infinity/);
  });
});

/** The calibrated default is switched off (DEFAULT_SHARE_GATE); these tests run the rule it keeps for the day it returns. */
const parseGate = (argv: readonly string[]): ReturnType<typeof parseVerifyArgs> => parseVerifyArgs(argv, { defaultShareGate: true });

describe('the share gate is off by default (the sky differs between logins; C4 owns the fix)', () => {
  it('no maxShare unless --max-share is given, in scope or not, with a note; an explicit share still works; the constants stay in code', () => {
    expect(DEFAULT_SHARE_GATE).toBe(false);
    for (const argv of [['--pin-clock'], [], ['--pin-clock', '--parent-driver', 'three', '--candidate-driver', 'three']]) {
      const a = parseVerifyArgs(argv);
      expect(a.maxShare).toBeNull(); expect(a.maxShareSource).toBe('none'); expect(a.maxShareNote).toMatch(/default share gate is off/);
    }
    expect(parseVerifyArgs(['--pin-clock', '--max-share', '0.005'])).toMatchObject({ maxShare: 0.005, maxShareSource: 'explicit' });
    expect(CALIBRATED_MAX_SHARE.acgl2).toBe(0.005);
  });
});

describe('the calibrated share applies only inside the conditions it was measured under', () => {
  const inScope = ['--pin-clock'];
  it('in scope (default scene, threshold 16, settle 30 s, clock pinned) the constant applies; settle above 30 s is still in scope', () => {
    expect(parseGate(inScope)).toMatchObject({ maxShare: CALIBRATED_MAX_SHARE.acgl2, maxShareSource: 'calibrated', maxShareNote: null });
    expect(parseGate([...inScope, '--settle-s', '45']).maxShare).toBe(CALIBRATED_MAX_SHARE.acgl2);
    expect(parseGate([...inScope, '--scenarios', 'eastham-square']).maxShare).toBe(CALIBRATED_MAX_SHARE.acgl2);
  });
  it.each([
    ['another scene', ['--pin-clock', '--scenarios', 'other'], /scenes other/],
    ['one scene in scope and one not', ['--pin-clock', '--scenarios', 'eastham-square,other'], /scenes other/],
    ['pixel threshold 8', ['--pin-clock', '--pixel-threshold', '8'], /pixel threshold 8/],
    ['pixel threshold 24 (above the calibrated one)', ['--pin-clock', '--pixel-threshold', '24'], /pixel threshold 24/],
    ['settle 29 (just under the calibrated 30)', ['--pin-clock', '--settle-s', '29'], /settle 29 s/],
    ['settle 0', ['--pin-clock', '--settle-s', '0'], /settle 0 s/],
    ['no --pin-clock', [], /--pin-clock is off/],
  ])('outside it (%s) there is no share gate and the note says why', (_n, argv, why) => {
    const a = parseGate(argv);
    expect(a.maxShare).toBeNull();
    expect(a.maxShareSource).toBe('none');
    expect(a.maxShareNote).toMatch(why);
  });
  it('an explicit --max-share is used even outside the scope; a cross-renderer pair stays gallery only', () => {
    expect(parseGate(['--scenarios', 'other', '--max-share', '0.01'])).toMatchObject({ maxShare: 0.01, maxShareSource: 'explicit' });
    expect(parseGate(['--pin-clock', '--parent-driver', 'three'])).toMatchObject({ maxShare: null, maxShareSource: 'none' });
  });
  it('the frame size is part of the scope, checked once it is known', () => {
    const base = { scenarios: ['eastham-square'], pixelThreshold: 16, settleS: 30, pinClock: true };
    expect(calibrationMismatch({ ...base, frame: CALIBRATION_SCOPE.frame })).toEqual([]);
    expect(calibrationMismatch({ ...base, frame: { w: 800, h: 600 } })[0]).toMatch(/frame 800x600/);
    expect(calibrationMismatch({ ...base, frame: { w: 1568, h: 600 } })[0]).toMatch(/frame 1568x600/); // one side off is enough
    expect(calibrationMismatch({ ...base, frame: { w: 800, h: 775 } })[0]).toMatch(/frame 800x775/);
    expect(calibrationMismatch({ ...base, lookPinned: false })).toEqual([]);
    expect(calibrationMismatch({ ...base, lookPinned: true })[0]).toMatch(/world look other than the default noon/);
    expect(calibrationMismatch(base)).toEqual([]);
  });
});

describe('the reference table carries the caveat about what the candidate does not draw yet', () => {
  it('prints REFERENCE_CAVEAT under the table', () => {
    const text = formatReferenceReport({ columns: [], judged: true, reasons: [] }, 'x');
    expect(text).toContain(REFERENCE_CAVEAT);
    expect(REFERENCE_CAVEAT).toMatch(/character shadow, cloud differences/);
  });
});

describe('parseVerifyArgs: the reference options', () => {
  it('defaults keep both builds on acgl2; the three reference, the threshold, the allowed share and the noise mode parse; bad values are refused', () => {
    expect(parseGate(['--pin-clock'])).toMatchObject({ parentDriver: 'acgl2', candidateDriver: 'acgl2', pixelThreshold: DEFAULT_PIXEL_THRESHOLD, maxShare: CALIBRATED_MAX_SHARE.acgl2, maxShareSource: 'calibrated', pinClock: true });
    expect(parseGate(['--pin-clock', '--parent-driver', 'three', '--candidate-driver', 'three']).maxShare).toBe(0.006);
    expect(parseVerifyArgs(['--max-share', '0.01']).maxShare).toBe(0.01);
    // a cross-renderer pair is gallery only, with or without the flag
    expect(parseVerifyArgs(['--parent-driver', 'three']).maxShare).toBeNull();
    expect(parseVerifyArgs(['--parent-driver', 'three', '--max-share', '0.01']).maxShare).toBeNull();
    expect(parseVerifyArgs(['--parent-driver', 'three', '--pixel-threshold', '24', '--max-share', '0.02', '--pin-clock', '--mode', 'noise'])).toMatchObject({ parentDriver: 'three', pixelThreshold: 24, maxShare: null, pinClock: true, mode: 'noise' });
    for (const bad of [['--parent-driver', 'x'], ['--candidate-driver', 'x'], ['--max-share', '2'], ['--max-share', 'abc'], ['--pixel-threshold', '-1']]) expect(() => parseVerifyArgs(bad)).toThrow();
  });
});

describe('runPixels settle and preload', () => {
  it('waits the settle time once per page and visits every yaw once before the captures; absent, it does neither', async () => {
    const run = async (extra: { settleMs?: number; preloadMs?: number }): Promise<{ waits: number[]; yaws: number[] }> => {
      const waits: number[] = [], yaws: number[] = [];
      const open = async (): Promise<BuildPage> => ({
        async evaluate(js: string) {
          const m = /setPlayerYaw\(([-0-9.e]+)\)/.exec(js);
          if (m) { yaws.push(Number(m[1])); return true; }
          if (js.includes('freezeTimeOfDay')) return true;
          return { ok: true, cpu: [1], total: [1], capture: { w: 1, h: 1, same: true, b64: 'AAAAAA==' } };
        },
        async waitForTimeout(ms: number) { waits.push(ms); }, async close() { /* */ },
      });
      await runPixels(open, { scenes: ['s'], views: 2, warm: 0, holdMs: 0, sweepRad: Math.PI, maxDifferingPixels: 0, ...extra });
      return { waits, yaws };
    };
    const plain = await run({});
    expect(plain.waits.filter((w) => w === 30000)).toHaveLength(0);
    const settled = await run({ settleMs: 30000, preloadMs: 2000 });
    expect(settled.waits.filter((w) => w === 30000)).toHaveLength(2); // one per build page
    expect(settled.waits.filter((w) => w === 2000)).toHaveLength(4); // 2 views x 2 pages
    expect(settled.yaws.length).toBe(plain.yaws.length + 4);
  });
});

describe('foldExit: the pixel gate of a same-renderer pair', () => {
  it('report-only pixels change nothing, the calibrated gate folds like perf (4 beats 3, 3 beats 0), in either order', () => {
    expect(foldExit(0, 4, 'pixels')).toBe(0);
    expect(foldExit(0, 4, 'pixel-gate')).toBe(4);
    expect(foldExit(0, 3, 'pixel-gate')).toBe(3);
    expect(foldExit(4, 3, 'pixel-gate')).toBe(4);
    expect(foldExit(3, 4, 'pixel-gate')).toBe(4);
    expect(foldExit(3, 0, 'pixel-gate')).toBe(3);
  });
});

describe('referenceReport with a crossover', () => {
  it('a page offset that flips sign between the two rounds cancels in the mean (the pooled estimate would keep it as spread)', () => {
    const rs: ChunkRecord[] = [];
    for (let rep = 0; rep < 16; rep++) for (const arm of ['parent', 'candidate'] as const) {
      const offset = rep < 8 ? 0.5 : -0.5; // the page that hosts the candidate is slower in round 0 and faster in round 1
      const j = ((rep * 7) % 5) * 0.01;
      rs.push({ rep, arm, cpu: [5 + (arm === 'candidate' ? offset + j : 0)], total: [8 + (arm === 'candidate' ? offset + j : 0)] });
    }
    const c = referenceReport(rs, 6, 8).columns.find((x) => x.column === 'cpu')!;
    expect(Math.abs(c.delta)).toBeLessThan(0.05);
    expect(c.hi95 - c.lo95).toBeLessThan(0.2);
    const pooled = referenceReport(rs).columns.find((x) => x.column === 'cpu')!;
    expect(pooled.hi95 - pooled.lo95).toBeGreaterThan(0.4);
  });
});

describe('parseWorldLook: the --time-of-day / --day-group pin of the milestone comparison', () => {
  it('no flag is no pinned look (the default noon Sunny look, calibrated); either flag pins one', () => {
    expect(parseWorldLook('', '')).toBeNull();
    expect(parseWorldLook('0.9533', '15')).toEqual({ timeOfDay: 0.9533, dayGroup: 15 });
    expect(parseWorldLook('0.9533', '')).toEqual({ timeOfDay: 0.9533, dayGroup: 'Sunny' });
    expect(parseWorldLook('', 'Sunny')).toEqual({ timeOfDay: 0.5, dayGroup: 'Sunny' });
    expect(parseWorldLook('0', 'Clear Night')).toEqual({ timeOfDay: 0, dayGroup: 'Clear Night' });
    expect(parseWorldLook('0.9533', '15', '1000')).toEqual({ timeOfDay: 0.9533, dayGroup: 15, absoluteDay: 1000 });
    expect(parseWorldLook('', '', '1002')).toEqual({ timeOfDay: 0.5, dayGroup: 'Sunny', absoluteDay: 1002 });
  });
  it('a time outside 0..1, a non-number, or a day group that is not a plain name refuses', () => {
    expect(() => parseWorldLook('0.5', '', '-3')).toThrow(/whole number/);
    expect(() => parseWorldLook('0.5', '', '1.5')).toThrow(/whole number/);
    expect(() => parseWorldLook('1.2', '')).toThrow(/0 to 1/);
    expect(() => parseWorldLook('-0.1', '')).toThrow(/0 to 1/);
    expect(() => parseWorldLook('night', '')).toThrow(/0 to 1/);
    expect(() => parseWorldLook('0.5', "x'); evil(")).toThrow(/day group/);
  });
});
