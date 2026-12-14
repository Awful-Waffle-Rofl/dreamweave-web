/**
 * The three-free acgl2 A/B and pixel twin (tools/lib/acgl2-verify-lib.ts, tools/lib/acgl2-verify-run.ts, tools/acgl2-verify-ab.ts, tools/acgl2-verify-ab.sh). Fakes only, no browser, no server.
 * Every verdict has both controls: an identical build pair PASSES and a deliberately changed one FAILS, in perf and in pixels; the crossover test shows a page difference that a one-round run
 * mistakes for a regression and the two-round run cancels.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { chunkTaskJs, type ChunkRecord } from '../tools/lib/acgl2-ab-lib.ts';
import {
  EXIT_PASS, EXIT_UNTRUSTED, EXIT_WORSE, diffRgba, gpuRecords, pairViews, perfExitCode, perfVerdict, pixelVerdict, planRounds, repOrder, type Capture, type ViewShot,
} from '../tools/lib/acgl2-verify-lib.ts';
import { measureChunk, pinWorldLook, runPerf, runPixels, type Build, type BuildPage } from '../tools/lib/acgl2-verify-run.ts';
import { parseVerifyArgs } from '../tools/acgl2-verify-ab.ts';

// ---- deterministic noise ----------------------------------------------------------------------------------------------------------------------------

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
/** Roughly normal (sum of uniforms), mean 0, sd ~ `sd`. */
function noise(r: () => number, sd: number): number { let t = 0; for (let i = 0; i < 12; i++) t += r(); return (t - 6) * sd; }

/** `reps` paired chunks: parent around 5 ms CPU / 8 ms total, candidate shifted by `dCpu` / `dTotal`. */
function records(reps: number, dCpu: number, dTotal: number, seed = 1, sd = 0.05): ChunkRecord[] {
  const r = rng(seed), out: ChunkRecord[] = [];
  for (let rep = 0; rep < reps; rep++) {
    const jitter = noise(r, sd);
    for (const arm of ['parent', 'candidate'] as const) {
      const cpu = 5 + jitter + (arm === 'candidate' ? dCpu : 0) + noise(r, sd), total = 8 + jitter + (arm === 'candidate' ? dTotal : 0) + noise(r, sd);
      out.push({ rep, arm, cpu: Array.from({ length: 20 }, () => cpu + noise(r, 0.02)), total: Array.from({ length: 20 }, () => total + noise(r, 0.02)) });
    }
  }
  return out;
}

describe('perfVerdict: candidate against parent, not worse within a tolerance', () => {
  it('positive control: an identical build pair passes in every column', () => {
    const v = perfVerdict(records(24, 0, 0));
    expect(v.judged).toBe(true);
    expect(v.columns.map((c) => c.column)).toEqual(['cpu', 'total', 'gpu']);
    for (const c of v.columns) { expect(c.reps).toBe(24); expect(c.pass).toBe(true); expect(Math.abs(c.mean)).toBeLessThan(0.1); }
    expect(v.pass).toBe(true);
    expect(perfExitCode(v)).toBe(EXIT_PASS);
  });
  it('negative control: a candidate 0.5 ms slower on CPU fails the CPU column and the run (exit 4)', () => {
    const v = perfVerdict(records(24, 0.5, 0.5));
    expect(v.columns[0].pass).toBe(false);
    expect(v.columns[0].upper95).toBeGreaterThan(0.4);
    expect(v.pass).toBe(false);
    expect(perfExitCode(v)).toBe(EXIT_WORSE);
  });
  it('a GPU-only regression (CPU+sync up, CPU flat) fails total and gpu, not cpu', () => {
    const v = perfVerdict(records(24, 0, 0.6));
    const by = Object.fromEntries(v.columns.map((c) => [c.column, c.pass]));
    expect(by).toEqual({ cpu: true, total: false, gpu: false });
    expect(v.pass).toBe(false);
  });
  it('a faster candidate passes (the rule is not worse, not equal)', () => {
    const v = perfVerdict(records(24, -0.4, -0.4));
    expect(v.pass).toBe(true);
    expect(v.columns[0].mean).toBeLessThan(-0.3);
  });
  it('the tolerance decides: a +0.15 ms shift passes at 0.2 and fails at 0.05', () => {
    const rs = records(24, 0.15, 0.15, 7, 0.01);
    expect(perfVerdict(rs, { toleranceMs: { cpu: 0.2, total: 0.2, gpu: 0.2 } }).pass).toBe(true);
    expect(perfVerdict(rs, { toleranceMs: { cpu: 0.05 } }).columns[0].pass).toBe(false);
  });
  it('the gpu column is total - cpu per frame', () => {
    const g = gpuRecords([{ rep: 0, arm: 'parent', cpu: [1, 2], total: [4, 7] }]);
    expect(g[0].cpu).toEqual([3, 5]);
  });
  it('too few reps, a missing arm or a non-finite timing is NOT JUDGED (exit 3), never a pass', () => {
    const few = perfVerdict(records(4, 0, 0));
    expect(few.judged).toBe(false); expect(few.pass).toBe(false); expect(perfExitCode(few)).toBe(EXIT_UNTRUSTED);
    const noCand = perfVerdict(records(24, 0, 0).filter((r) => r.arm === 'parent'));
    expect(noCand.judged).toBe(false); expect(noCand.reasons.join(' ')).toContain('no chunk of candidate');
    const nan = records(24, 0, 0); nan[3].cpu[0] = Number.NaN;
    expect(perfVerdict(nan).judged).toBe(false);
  });
  it('the upper bound is the existing verdict statistic (mean + t * sd / sqrt(n)): a hand-computed pair of columns', () => {
    // 8 reps, constant per-rep delta pattern: deltas -0.1, 0.1 alternating -> mean 0, sd = 0.1069..., t(0.95, 7) = 1.8946
    const rs: ChunkRecord[] = [];
    for (let rep = 0; rep < 8; rep++) { rs.push({ rep, arm: 'parent', cpu: [5], total: [8] }); rs.push({ rep, arm: 'candidate', cpu: [5 + (rep % 2 === 0 ? -0.1 : 0.1)], total: [8] }); }
    const c = perfVerdict(rs).columns[0];
    const sd = Math.sqrt((8 * 0.01) / 7);
    expect(c.sd).toBeCloseTo(sd, 9);
    expect(c.upper95).toBeCloseTo(1.8946 * sd / Math.sqrt(8), 6);
  });
});

describe('planRounds and repOrder', () => {
  it('two rounds swap the pages and split the reps into two even halves', () => {
    const p = planRounds(24, 2);
    expect(p.map((r) => r.host)).toEqual([{ parent: 'A', candidate: 'B' }, { parent: 'B', candidate: 'A' }]);
    expect(p[0].reps).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(p[1].reps).toEqual(Array.from({ length: 12 }, (_, i) => 12 + i));
  });
  it('an odd request rounds up to an even count per round; one round keeps the hosts', () => {
    expect(planRounds(7, 2).map((r) => r.reps.length)).toEqual([4, 4]);
    const one = planRounds(5, 1);
    expect(one).toHaveLength(1); expect(one[0].reps).toHaveLength(6); expect(one[0].host).toEqual({ parent: 'A', candidate: 'B' });
  });
  it('the build order alternates, so each build leads half the reps', () => {
    const leads = Array.from({ length: 12 }, (_, i) => repOrder(i)[0]);
    expect(leads.filter((x) => x === 'parent')).toHaveLength(6);
    expect(repOrder(0)).toEqual(['parent', 'candidate']); expect(repOrder(1)).toEqual(['candidate', 'parent']);
  });
});

// ---- fake pages -------------------------------------------------------------------------------------------------------------------------------------

interface FakeOpts { bias: Record<'A' | 'B', number>; slow: Partial<Record<Build, number>>; seed?: number }

/** A perf fake: every chunk task returns timings of the build it hosts plus the page's bias; records the order of the calls. */
function perfRig(o: FakeOpts): { open: (host: 'A' | 'B', build: Build) => Promise<BuildPage>; log: string[]; closed: string[]; opened: string[] } {
  const log: string[] = [], closed: string[] = [], opened: string[] = [];
  const r = rng(o.seed ?? 3);
  return {
    log, closed, opened,
    open: async (host, build) => {
      opened.push(`${build}@${host}`);
      return {
        async evaluate(js: string) {
          expect(js).toContain('threeOff = true');
          log.push(`${build}@${host}`);
          const base = 5 + o.bias[host] + (o.slow[build] ?? 0);
          const n = 20;
          return { ok: true, cpu: Array.from({ length: n }, () => base + noise(r, 0.03)), total: Array.from({ length: n }, () => base + 3 + noise(r, 0.03)), enabledSeen: true };
        },
        async waitForTimeout() { /* no time passes */ },
        async close() { closed.push(`${build}@${host}`); },
      };
    },
  };
}

const PERF = { reps: 24, chunk: 20, warm: 5, liveTime: false, budgetMs: 1e9 };

describe('runPerf: two pages, interleaved, builds swapped between pages', () => {
  it('positive control: the same build on both pages passes; every chunk alternates between the two pages', async () => {
    const rig = perfRig({ bias: { A: 0, B: 0 }, slow: {} });
    const res = await runPerf(rig.open, { ...PERF, rounds: 2 });
    expect(res.verdict.pass).toBe(true);
    expect(res.records).toHaveLength(48);
    // interleaved: chunks come in pairs (one rep), each pair one chunk per build, the two on different pages
    for (let i = 0; i < rig.log.length; i += 2) expect(rig.log[i].split('@')[0]).not.toBe(rig.log[i + 1].split('@')[0]);
    expect(rig.log).toHaveLength(48);
    expect(rig.opened).toEqual(['parent@A', 'candidate@B', 'parent@B', 'candidate@A']);
    expect(rig.closed.sort()).toEqual(['candidate@A', 'candidate@B', 'parent@A', 'parent@B']);
  });
  it('negative control: a candidate 0.5 ms slower fails with exit 4', async () => {
    const res = await runPerf(perfRig({ bias: { A: 0, B: 0 }, slow: { candidate: 0.5 } }).open, { ...PERF, rounds: 2 });
    expect(res.verdict.pass).toBe(false);
    expect(perfExitCode(res.verdict)).toBe(EXIT_WORSE);
  });
  it('a page that is 0.4 ms slower fails a one-round run of identical builds (the false alarm) and passes the two-round crossover', async () => {
    const one = await runPerf(perfRig({ bias: { A: 0, B: 0.4 }, slow: {} }).open, { ...PERF, rounds: 1 });
    expect(one.verdict.pass).toBe(false);
    const two = await runPerf(perfRig({ bias: { A: 0, B: 0.4 }, slow: {} }).open, { ...PERF, rounds: 2 });
    expect(two.verdict.pass).toBe(true);
    // ...and the crossover does not hide a real regression of the same size on top of the page difference
    const bad = await runPerf(perfRig({ bias: { A: 0, B: 0.4 }, slow: { candidate: 0.5 } }).open, { ...PERF, rounds: 2 });
    expect(bad.verdict.pass).toBe(false);
  });
  it('a spent wall-clock budget stops the run unjudged (exit 3) and still closes the pages', async () => {
    let t = 0;
    const rig = perfRig({ bias: { A: 0, B: 0 }, slow: {} });
    const res = await runPerf(rig.open, { ...PERF, rounds: 2, budgetMs: 10, now: () => (t += 4) });
    expect(res.stopped).not.toBeNull();
    expect(res.verdict.judged).toBe(false);
    expect(perfExitCode(res.verdict)).toBe(EXIT_UNTRUSTED);
    expect(rig.closed.length).toBeGreaterThanOrEqual(2);
  });
  it('a chunk where acgl2 switched itself off is refused, and a page that throws still closes', async () => {
    const closed: string[] = [];
    const open = async (_h: 'A' | 'B', build: Build): Promise<BuildPage> => ({
      async evaluate() { return { ok: true, cpu: Array(20).fill(5), total: Array(20).fill(8), enabledSeen: build === 'parent' }; },
      async waitForTimeout() { /* */ }, async close() { closed.push(build); },
    });
    await expect(runPerf(open, { ...PERF, rounds: 1 })).rejects.toThrow(/candidate: acgl2 was not enabled/);
    expect(closed.sort()).toEqual(['candidate', 'parent']);
  });
  it('measureChunk refuses a short chunk and a failed one', async () => {
    const mk = (r: unknown): BuildPage => ({ evaluate: async () => r, waitForTimeout: async () => undefined, close: async () => undefined });
    await expect(measureChunk(mk({ ok: false, why: 'no game loop hook' }), 'parent', { chunk: 3, warm: 0, liveTime: false })).rejects.toThrow('no game loop hook');
    await expect(measureChunk(mk({ ok: true, cpu: [1], total: [1], enabledSeen: true }), 'parent', { chunk: 3, warm: 0, liveTime: false })).rejects.toThrow('expected 3');
  });
});

// ---- pixels ------------------------------------------------------------------------------------------------------------------------------------------

const W = 8, H = 4;
function frame(seed: number, tweak?: (b: Uint8Array) => void): Capture {
  const b = new Uint8Array(W * H * 4);
  const r = rng(seed);
  for (let i = 0; i < b.length; i++) b[i] = Math.floor(r() * 256);
  tweak?.(b);
  return { w: W, h: H, same: true, b64: Buffer.from(b).toString('base64') };
}
const shot = (scene: string, view: number, c: Capture): ViewShot => ({ scene, view, yawRad: view, capture: c });

describe('diffRgba and pairViews', () => {
  it('counts a pixel that differs in any byte, the largest channel delta and the box (y down)', () => {
    const a = new Uint8Array(W * H * 4), b = new Uint8Array(W * H * 4);
    b[(3 * W + 2) * 4 + 1] = 9; // GL row 3 = screen row 0
    expect(diffRgba(a, b, W, H)).toEqual({ n: 1, maxD: 9, bbox: [2, 0, 2, 0] });
    expect(diffRgba(a, a, W, H)).toEqual({ n: 0, maxD: 0, bbox: null });
    expect(() => diffRgba(a, new Uint8Array(4), W, H)).toThrow(/expected/);
  });
  it('a view the candidate run lacks is untrusted, a size change differs, a determinism-control failure on either side is untrusted', () => {
    const p = [shot('s', 0, frame(1))];
    expect(pairViews(p, [])[0].trusted).toBe(false);
    expect(pairViews(p, [shot('s', 0, { ...frame(1), w: W * 2, h: H / 2 })])[0].diff.n).toBeGreaterThan(0);
    const unstable = pairViews(p, [shot('s', 0, { ...frame(1), same: false })])[0];
    expect(unstable.trusted).toBe(false); expect(unstable.why.join(' ')).toContain('candidate');
  });
});

describe('pixelVerdict: identical frames pass, a changed one fails', () => {
  const ctl = { n: 12, maxD: 80, bbox: [0, 0, 1, 1] as [number, number, number, number] };
  it('positive control: identical frames and an observed control pass (exit 0)', () => {
    const pairs = pairViews([shot('s', 0, frame(1)), shot('s', 1, frame(2))], [shot('s', 0, frame(1)), shot('s', 1, frame(2))]);
    const v = pixelVerdict(pairs, ctl);
    expect(v.pass).toBe(true); expect(v.exitCode).toBe(EXIT_PASS); expect(v.identical).toBe(2);
  });
  it('negative control: one pixel changed in one view fails (exit 4), even though the other view is identical', () => {
    const changed = frame(2, (b) => { b[5] ^= 1; });
    const pairs = pairViews([shot('s', 0, frame(1)), shot('s', 1, frame(2))], [shot('s', 0, frame(1)), shot('s', 1, changed)]);
    const v = pixelVerdict(pairs, ctl);
    expect(v.pass).toBe(false); expect(v.exitCode).toBe(EXIT_WORSE); expect(v.differs).toBe(1); expect(v.identical).toBe(1);
    expect(pixelVerdict(pairs, ctl, 1).pass).toBe(true); // --max-diff-px 1 tolerates it
  });
  it('a blind comparison is untrusted: the positive control did not differ, or there was nothing to compare, or a shot was not still', () => {
    const same = pairViews([shot('s', 0, frame(1))], [shot('s', 0, frame(1))]);
    expect(pixelVerdict(same, { n: 0, maxD: 0, bbox: null }).exitCode).toBe(EXIT_UNTRUSTED);
    expect(pixelVerdict([], ctl).exitCode).toBe(EXIT_UNTRUSTED);
    const wobbly = pairViews([shot('s', 0, { ...frame(1), same: false })], [shot('s', 0, frame(1))]);
    expect(pixelVerdict(wobbly, ctl).exitCode).toBe(EXIT_UNTRUSTED);
    expect(pixelVerdict(same, null).pass).toBe(true); // control not run: the verdict says so instead of failing
  });
});

/** A pixel fake: the frame is a function of (build, scene, yaw), so builds agree unless `changed` says a build differs at a yaw. */
function pixelRig(changed: (build: Build, yaw: number) => boolean) {
  const yaws: Record<string, number[]> = {};
  const log: string[] = [];
  const open = async (build: Build, scene: string): Promise<BuildPage> => {
    let yaw = 0;
    return {
      async evaluate(js: string) {
        const m = js.startsWith('window.acDebug.setPlayerYaw(') ? /setPlayerYaw\(([-0-9.e]+)\)/.exec(js) : null;
        if (m) { yaw = Number(m[1]); (yaws[`${build}:${scene}`] ??= []).push(yaw); return true; }
        if (js.includes('freezeTimeOfDay')) { log.push(`${build}:pin`); return true; }
        log.push(`${build}:capture`);
        expect(js).toContain('threeOff = true');
        const c = frame(Math.round((yaw + 1) * 1000) + scene.length, (b) => { if (changed(build, yaw)) b[7] ^= 0x10; });
        return { ok: true, cpu: [1], total: [1], enabledSeen: true, capture: c };
      },
      async waitForTimeout() { /* */ }, async close() { /* */ },
    };
  };
  return { open, yaws, log };
}
const PIXELS = { scenes: ['eastham-square'], views: 3, warm: 2, holdMs: 0, sweepRad: Math.PI * 2, maxDifferingPixels: 0 };

describe('runPixels: parent and candidate, same scenes and the same yaw views', () => {
  it('positive control: identical builds pass; both saw the same yaws; the parent control (one step further round) differs', async () => {
    const rig = pixelRig(() => false);
    const res = await runPixels(rig.open, PIXELS);
    expect(res.verdict.pass).toBe(true);
    expect(res.pairs).toHaveLength(3);
    expect(rig.yaws['parent:eastham-square'].slice(0, 3)).toEqual(rig.yaws['candidate:eastham-square']);
    expect(res.control?.n).toBeGreaterThan(0);
  });
  it('pins the world look (time of day, weather, day group) in every page before its first capture, and the pin names all three', async () => {
    const rig = pixelRig(() => false);
    await runPixels(rig.open, PIXELS);
    expect(rig.log.indexOf('parent:pin')).toBeLessThan(rig.log.indexOf('parent:capture'));
    expect(rig.log.indexOf('candidate:pin')).toBeLessThan(rig.log.indexOf('candidate:capture'));
    expect(rig.log.filter((l) => l.endsWith(':pin'))).toHaveLength(4); // two evaluate calls per page: the second beats the world clock's overwrite
    const seen: string[] = [];
    await pinWorldLook({ async evaluate(js: string) { seen.push(js); return true; }, async waitForTimeout() { /* */ }, async close() { /* */ } }, 0);
    expect(seen[0]).toMatch(/setWeatherEnabled\(false\)/);
    expect(seen[0]).toMatch(/pinDayGroup\('Sunny'\)/);
    expect(seen[0]).toMatch(/freezeTimeOfDay\(0\.5\)/);
    expect(seen).toHaveLength(2);
  });
  it('negative control: a candidate that changes the frame at one yaw fails with exit 4 and names the view', async () => {
    const res = await runPixels(pixelRig((build, yaw) => build === 'candidate' && yaw > 2 && yaw < 3).open, PIXELS);
    expect(res.verdict.exitCode).toBe(EXIT_WORSE);
    expect(res.pairs.filter((p) => p.diff.n > 0).map((p) => p.view)).toEqual([1]);
  });
});

// ---- the page string and the wrapper --------------------------------------------------------------------------------------------------------------

describe('page tasks and the wrapper', () => {
  it('the capture and timing chunk strings parse as scripts and hold no backtick', () => {
    for (const opts of [{ capture: true }, { timedOnly: true }]) {
      const js = chunkTaskJs('acgl2-threeoff', 2, 3, { liveTime: false, ...opts });
      expect(js.includes('`')).toBe(false);
      expect(() => new Script(js)).not.toThrow();
    }
    expect(chunkTaskJs('acgl2-threeoff', 2, 3, { capture: true })).toMatch(/if \(true\) \{\s*const w = gl\.drawingBufferWidth/);
    expect(chunkTaskJs('acgl2-threeoff', 2, 3, {})).toMatch(/if \(false\) \{\s*const w = gl\.drawingBufferWidth/);
  });
  it('parseVerifyArgs: the defaults, and the refusals', () => {
    const a = parseVerifyArgs([]);
    expect(a).toMatchObject({ mode: 'both', scenario: 'eastham-square', scenarios: ['eastham-square'], reps: 48, chunk: 100, warm: 20, rounds: 2, time: 'frozen', views: 6, maxDiffPx: 0, toleranceMs: { cpu: 0.2, total: 0.2, gpu: 0.2 } });
    expect(parseVerifyArgs(['--tolerance-ms', '0.5', '--tolerance-gpu-ms', '0.1']).toleranceMs).toEqual({ cpu: 0.5, total: 0.5, gpu: 0.1 });
    for (const bad of [['--mode', 'x'], ['--rounds', '3'], ['--time', 'x'], ['--reps', '1'], ['--label', 'a/b'], ['--tolerance-ms', '-1']]) expect(() => parseVerifyArgs(bad)).toThrow();
  });
  const SH = resolve(__dirname, '..', 'tools', 'acgl2-verify-ab.sh');
  it('the wrapper scripts are valid bash and refuse a run with no parent tree, and an unknown wrapper argument, with exit 2 before starting anything', () => {
    for (const f of ['acgl2-verify-ab.sh', 'acgl2-verify-stage.sh']) expect(spawnSync('bash', ['-n', resolve(__dirname, '..', 'tools', f)]).status).toBe(0);
    const none = spawnSync('bash', [SH], { encoding: 'utf8', env: { ...process.env, TMPDIR: '/nonexistent-tmp' } });
    expect(none.status).toBe(2); expect(none.stdout).toContain('need --parent');
    const bad = spawnSync('bash', [SH, '--bogus'], { encoding: 'utf8' });
    expect(bad.status).toBe(2); expect(bad.stdout).toContain('unknown wrapper argument');
  });
});
