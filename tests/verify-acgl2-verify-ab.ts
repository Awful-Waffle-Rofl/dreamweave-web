/**
 * The three-free acgl2 A/B and pixel twin (tools/lib/acgl2-verify-lib.ts, tools/lib/acgl2-verify-run.ts, tools/acgl2-verify-ab.ts, tools/acgl2-verify-ab.sh). Fakes only, no browser, no server.
 * Every verdict has both controls: an identical build pair PASSES and a deliberately changed one FAILS, in perf and in pixels; the crossover test shows a page difference that a one-round run
 * mistakes for a regression and the two-round run cancels.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { chunkTaskJs, type ChunkRecord } from '../tools/lib/acgl2-ab-lib.ts';
import {
  DEFAULT_REPS, DEFAULT_TOLERANCE_MS, EXIT_PASS, EXIT_UNTRUSTED, EXIT_WORSE, crossoverEstimate, diffRgba, foldExit, formatPerfVerdict, formatPixelGallery, gpuRecords, pairViews, perfExitCode, perfVerdict, pixelVerdict, planRounds, repOrder, type Capture, type ViewShot,
} from '../tools/lib/acgl2-verify-lib.ts';
import { redactAll } from '../tools/lib/acgl2-verify-redact.ts';
import { HIDE_SKY_EMITTERS_JS } from '../tools/lib/gfx-ab-lib.ts';
import { CONTROL_NUDGE_RAD, HIDE_SKY_PARTICLES_JS, SKY_PARTICLES_HIDDEN_NOTE, measureChunk, pinWorldLook, runPerf, runPixels, skyHideProblem, SKY_PROBES, threeEmittersHidden, type Build, type BuildPage } from '../tools/lib/acgl2-verify-run.ts';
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
  it('a regression in the gpu column ONLY fails the run: cpu 0.5 ms faster, total unchanged means gpu (total - cpu) is 0.5 ms slower while cpu and total both pass', () => {
    const v = perfVerdict(records(24, -0.5, 0, 11, 0.01));
    expect(Object.fromEntries(v.columns.map((c) => [c.column, c.pass]))).toEqual({ cpu: true, total: true, gpu: false });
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
  it('one group (no perRound) is the plain paired bound, mean + t * sd / sqrt(n): a hand-computed column', () => {
    // 8 reps, constant per-rep delta pattern: deltas -0.1, 0.1 alternating -> mean 0, sd = 0.1069..., t(0.95, 7) = 1.8946
    const rs: ChunkRecord[] = [];
    for (let rep = 0; rep < 8; rep++) { rs.push({ rep, arm: 'parent', cpu: [5], total: [8] }); rs.push({ rep, arm: 'candidate', cpu: [5 + (rep % 2 === 0 ? -0.1 : 0.1)], total: [8] }); }
    const c = perfVerdict(rs).columns[0];
    const sd = Math.sqrt((8 * 0.01) / 7);
    expect(c.sd).toBeCloseTo(sd, 9);
    expect(c.upper95).toBeCloseTo(1.8946 * sd / Math.sqrt(8), 6);
    expect(c.roundMeans).toHaveLength(1);
  });
});

describe('crossoverEstimate: group sizes and the round boundary', () => {
  it('the reported sd weights the groups by their size (n - 1); the mean is the mean of the round MEANS, not of the pooled reps', () => {
    const e = crossoverEstimate([[0, 2], [10, 10, 10, 10, 10, 12]]); // sample variances 2 and 2/3, sizes 2 and 6
    expect(e.sd).toBeCloseTo(Math.sqrt((1 * 2 + 5 * (2 / 3)) / 6), 12);
    expect(e.mean).toBeCloseTo((1 + 10.333333333333334) / 2, 12);
  });
  it('perfVerdict groups the reps by floor(rep / perRound): rep perRound - 1 is the last of round 0 and rep perRound the first of round 1', () => {
    const rs: ChunkRecord[] = [];
    for (let rep = 0; rep < 8; rep++) { rs.push({ rep, arm: 'parent', cpu: [5], total: [8] }); const d = (rep < 4 ? 1 : -1) + (rep % 2) * 0.01; rs.push({ rep, arm: 'candidate', cpu: [5 + d], total: [8 + d] }); }
    const c = perfVerdict(rs, { perRound: 4 }).columns[0];
    expect(c.roundMeans[0]).toBeCloseTo(1.005, 12); expect(c.roundMeans[1]).toBeCloseTo(-0.995, 12);
    expect(c.mean).toBeCloseTo(0.005, 12);
  });
});

describe('crossoverEstimate, four rounds: the login-to-login spread of the page offset widens the bound', () => {
  it('hand-computed: round means +0.5 / -0.3 / +0.3 / -0.1 (offsets 0.4 and 0.2 differ between logins), tiny within-round noise: the between-round variance of each parity class sets the se', () => {
    const grp = (m: number): number[] => [m - 0.005, m + 0.005, m - 0.005, m + 0.005];
    const e = crossoverEstimate([grp(0.5), grp(-0.3), grp(0.3), grp(-0.1)]);
    expect(e.seBasis).toBe('between');
    expect(e.mean).toBeCloseTo(0.1, 12); // mean of the four round means
    // each parity class has two round means 0.2 apart: sample variance 0.02; se^2 = (0.02/2 + 0.02/2) / 4 = 0.005
    expect(e.se).toBeCloseTo(Math.sqrt(0.005), 9);
    expect(e.df).toBeCloseTo(2, 9);
    expect(e.upper95).toBeCloseTo(0.1 + 2.92 * Math.sqrt(0.005), 3); // t(0.95, 2) = 2.920
    expect(e.roundMeans.map((x) => Math.round(x * 1e6) / 1e6)).toEqual([0.5, -0.3, 0.3, -0.1]);
    // the two-round estimator on the first two rounds alone would have trusted the within-round noise and called the same data tight
    const two = crossoverEstimate([grp(0.5), grp(-0.3)]);
    expect(two.seBasis).toBe('within'); expect(two.se).toBeLessThan(0.01);
  });
  it('when the offset does not vary between logins the within-round se is kept, and a regression shows in the mean', () => {
    const grp = (m: number): number[] => [m - 0.1, m + 0.1, m - 0.1, m + 0.1];
    const e = crossoverEstimate([grp(0.4), grp(-0.4), grp(0.4), grp(-0.4)]);
    expect(e.seBasis).toBe('within'); expect(e.mean).toBeCloseTo(0, 12);
    expect(crossoverEstimate([grp(0.7), grp(-0.1), grp(0.7), grp(-0.1)]).mean).toBeCloseTo(0.3, 12);
  });
  it('six rounds use the parity classes too (3 + 3), and an odd count of rounds is a within-round estimate only', () => {
    const grp = (m: number): number[] => [m - 0.001, m + 0.001, m - 0.001, m + 0.001];
    const e = crossoverEstimate([grp(0.5), grp(-0.5), grp(0.3), grp(-0.3), grp(0.1), grp(-0.1)]);
    expect(e.seBasis).toBe('between'); expect(e.df).toBeLessThan(5);
    expect(crossoverEstimate([grp(0.5), grp(-0.5), grp(0.3)]).seBasis).toBe('within');
  });
});

describe('crossoverEstimate: the page offset cancels, and the bound uses the within-round variance', () => {
  it('hand-computed: two rounds of 4 reps, mean of the round means, se^2 = (se0^2 + se1^2) / 4, Welch df', () => {
    const g0 = [0.1, 0.3, 0.1, 0.3], g1 = [-0.3, -0.1, -0.3, -0.1]; // means +0.2 / -0.2 (a page offset of 0.2 each way), within-round sd = 0.1155
    const e = crossoverEstimate([g0, g1]);
    const var0 = 0.04 / 3 * 1, se0sq = var0 / 4, se1sq = var0 / 4;
    expect(e.mean).toBeCloseTo(0, 12);
    expect(e.se).toBeCloseTo(Math.sqrt((se0sq + se1sq) / 4), 12);
    expect(e.df).toBeCloseTo(6, 9); // equal variances and sizes: df = n0 + n1 - 2
    expect(e.upper95).toBeCloseTo(1.9432 * e.se, 3); // t(0.95, 6) = 1.9432
    expect(e.sd).toBeCloseTo(Math.sqrt(var0), 12);
    // the pooled one-group estimate of the same eight deltas counts the offset as noise: about twice as wide a bound
    const pooled = crossoverEstimate([[...g0, ...g1]]);
    expect(pooled.upper95).toBeGreaterThan(e.upper95 * 1.8);
  });
  it('a group under two reps has no variance: NaN, so the verdict is not judged rather than passed', () => {
    expect(Number.isNaN(crossoverEstimate([[0.1, 0.2], [0.1]]).upper95)).toBe(true);
    const rs: ChunkRecord[] = [];
    for (let rep = 0; rep < 7; rep++) { rs.push({ rep, arm: 'parent', cpu: [5], total: [8] }); rs.push({ rep, arm: 'candidate', cpu: [5 + (rep % 2) * 0.01], total: [8 + (rep % 2) * 0.01] }); }
    const v = perfVerdict(rs, { perRound: 6 }); // round 1 holds the single rep 6
    expect(v.judged).toBe(false); expect(v.reasons.join(' ')).toContain('fewer than 2');
  });
});

// ---- the false-FAIL rate of identical builds ----------------------------------------------------------------------------------------------------------------

/** mulberry32 + Box-Muller: a seeded standard normal stream. */
function gauss(seed: number): () => number {
  let a = seed >>> 0;
  const u = (): number => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return () => Math.sqrt(-2 * Math.log(u() || 1e-12)) * Math.cos(2 * Math.PI * u());
}

/**
 * Identical builds with the spreads the A/A demo measured: per-rep delta sd 0.326 cpu, 0.733 total, 0.458 gpu (so the cpu / gpu correlation is (0.733^2 - 0.326^2 - 0.458^2) / (2 * 0.326 * 0.458) = 0.74),
 * plus a page offset of +-0.4 ms (candidate on the slower page in round 0, on the faster in round 1). The demo's sds are POOLED over both rounds, so used as the within-round sd they are an upper bound.
 */
function identicalPair(z: () => number, reps: number): ChunkRecord[] {
  const SD = { cpu: 0.326, total: 0.733, gpu: 0.458 }, RHO = (SD.total ** 2 - SD.cpu ** 2 - SD.gpu ** 2) / (2 * SD.cpu * SD.gpu), OFFSET = 0.4;
  const out: ChunkRecord[] = [];
  for (let rep = 0; rep < reps; rep++) {
    const off = rep < reps / 2 ? OFFSET : -OFFSET, z1 = z(), z2 = z();
    const dCpu = SD.cpu * z1 + off, dGpu = SD.gpu * (RHO * z1 + Math.sqrt(1 - RHO * RHO) * z2);
    out.push({ rep, arm: 'parent', cpu: [5], total: [8] }, { rep, arm: 'candidate', cpu: [5 + dCpu], total: [8 + dCpu + dGpu + off] });
  }
  return out;
}

/**
 * Identical builds over `rounds` logins: the same per-rep spreads as `identicalPair`, a page offset of 0.4 ms on cpu and total that changes sign each round (the builds swap pages), plus a per-LOGIN offset
 * change of sd `loginSd` (the page offset is not the same in two logins). gpu = total - cpu carries none of it. Reps per round = ceil(reps / rounds).
 */
function identicalRounds(z: () => number, reps: number, rounds: number, loginSd: number): { records: ChunkRecord[]; perRound: number } {
  const SD = { cpu: 0.326, total: 0.733, gpu: 0.458 }, RHO = (SD.total ** 2 - SD.cpu ** 2 - SD.gpu ** 2) / (2 * SD.cpu * SD.gpu), OFFSET = 0.4;
  const perRound = Math.ceil(reps / rounds), offsets: number[] = [];
  for (let r = 0; r < rounds; r++) offsets.push((r % 2 === 0 ? 1 : -1) * (OFFSET + loginSd * z()));
  const records: ChunkRecord[] = [];
  for (let rep = 0; rep < perRound * rounds; rep++) {
    const o = offsets[Math.floor(rep / perRound)], z1 = z(), z2 = z();
    const dCpu = SD.cpu * z1 + o, dGpu = SD.gpu * (RHO * z1 + Math.sqrt(1 - RHO * RHO) * z2);
    records.push({ rep, arm: 'parent', cpu: [5], total: [8] }, { rep, arm: 'candidate', cpu: [5 + dCpu], total: [8 + dCpu + dGpu] });
  }
  return { records, perRound };
}
const identicalFailRate = (rounds: number, loginSd: number, trials = 2000): number => {
  const z = gauss(20261214);
  let fails = 0;
  for (let i = 0; i < trials; i++) { const { records, perRound } = identicalRounds(z, DEFAULT_REPS, rounds, loginSd); if (!perfVerdict(records, { perRound }).pass) fails++; }
  return fails / trials;
};

describe('the false-FAIL rate of identical builds at --rounds 2, 4, 6, 8 (seeded, 2000 trials each, 96 reps, 0.3 ms)', () => {
  // Measured with this seed (tsx probe, 2000 trials of identicalRounds): the numbers in docs/acgl2-verify.md come from here. The bands are +-3 points around them.
  it('page offset the same in every login (loginSd 0): 2 rounds 1.2%, 4 rounds 42.8%, 6 rounds 11.9%, 8 rounds 4.9%', () => {
    expect(Math.abs(identicalFailRate(2, 0) - 0.012)).toBeLessThan(0.03);
    expect(Math.abs(identicalFailRate(4, 0) - 0.428)).toBeLessThan(0.03);
    expect(Math.abs(identicalFailRate(6, 0) - 0.119)).toBeLessThan(0.03);
    expect(Math.abs(identicalFailRate(8, 0) - 0.049)).toBeLessThan(0.03);
  });
  it('page offset moving 0.2 ms (sd) between logins: 2 rounds 13.8%, 4 rounds 88.7%, 6 rounds 41.0%, 8 rounds 24.0%', () => {
    expect(Math.abs(identicalFailRate(2, 0.2) - 0.138)).toBeLessThan(0.03);
    expect(Math.abs(identicalFailRate(4, 0.2) - 0.887)).toBeLessThan(0.03);
    expect(Math.abs(identicalFailRate(6, 0.2) - 0.41)).toBeLessThan(0.03);
    expect(Math.abs(identicalFailRate(8, 0.2) - 0.24)).toBeLessThan(0.03);
  });
  it('control: a real +0.5 ms regression on every column still FAILs every one of 100 trials at 6 and at 8 rounds, with the login spread', () => {
    for (const rounds of [6, 8]) {
      const z = gauss(99 + rounds);
      let caught = 0;
      for (let i = 0; i < 100; i++) {
        const { records, perRound } = identicalRounds(z, DEFAULT_REPS, rounds, 0.2);
        const slow = records.map((r) => (r.arm === 'candidate' ? { ...r, cpu: r.cpu.map((v) => v + 0.5), total: r.total.map((v) => v + 0.5) } : r));
        if (!perfVerdict(slow, { perRound }).pass) caught++;
      }
      expect(caught).toBe(100);
    }
  });
});

describe('the false-FAIL rate of two identical builds', () => {
  it('at the default reps and tolerance, identical builds with the demo spreads FAIL in at most 5% of 2000 seeded trials', () => {
    const z = gauss(20261214), perRound = DEFAULT_REPS / 2;
    let fails = 0;
    for (let i = 0; i < 2000; i++) if (!perfVerdict(identicalPair(z, DEFAULT_REPS), { perRound }).pass) fails++;
    expect(fails / 2000).toBeLessThanOrEqual(0.05);
  });
  it('control: the old rule (pooled estimate, 48 reps, 0.2 ms) false-FAILs the same identical builds in over a quarter of the trials, so the simulation can see a bad rule', () => {
    const z = gauss(20261214);
    let fails = 0;
    for (let i = 0; i < 400; i++) if (!perfVerdict(identicalPair(z, 48), { toleranceMs: { cpu: 0.2, total: 0.2, gpu: 0.2 } }).pass) fails++;
    expect(fails / 400).toBeGreaterThan(0.25);
  });
  it('a real regression is still caught at the default size: +0.5 ms on every column FAILs in every one of 200 trials', () => {
    const z = gauss(7);
    let caught = 0;
    for (let i = 0; i < 200; i++) {
      const rs = identicalPair(z, DEFAULT_REPS).map((r) => (r.arm === 'candidate' ? { ...r, cpu: r.cpu.map((v) => v + 0.5), total: r.total.map((v) => v + 0.5) } : r));
      if (!perfVerdict(rs, { perRound: DEFAULT_REPS / 2 }).pass) caught++;
    }
    expect(caught).toBe(200);
  });
  it('the defaults are the sized ones', () => { expect(DEFAULT_REPS).toBe(96); expect(DEFAULT_TOLERANCE_MS).toBe(0.3); });
});

describe('round means are printed and saved, so an unequal page offset can be read', () => {
  it('the verdict carries the round means per column, the table prints them, and a run with unequal offsets shows them apart', async () => {
    const res = await runPerf(perfRig({ bias: { A: 0, B: 0.4 }, slow: {} }).open, { ...PERF, rounds: 2 });
    for (const c of res.verdict.columns) expect(c.roundMeans).toHaveLength(2);
    // gpu = total - cpu: the page bias is in both, so it cancels there
    for (const c of res.verdict.columns.filter((x) => x.column !== 'gpu')) { expect(c.roundMeans[0]).toBeGreaterThan(0.3); expect(c.roundMeans[1]).toBeLessThan(-0.3); }
    expect(JSON.parse(JSON.stringify(res.verdict)).columns[0].roundMeans).toHaveLength(2);
    expect(formatPerfVerdict(res.verdict, 'x')).toMatch(/\| \+0\.\d{3} \/ -0\.\d{3} \|/);
  });
  it('--rounds 4: four rounds, a fresh login (two pages) per round, the builds swap pages every round, and identical builds pass', async () => {
    const rig = perfRig({ bias: { A: 0, B: 0.4 }, slow: {} });
    const res = await runPerf(rig.open, { ...PERF, reps: 48, rounds: 4 });
    expect(rig.opened).toEqual(['parent@A', 'candidate@B', 'parent@B', 'candidate@A', 'parent@A', 'candidate@B', 'parent@B', 'candidate@A']);
    expect(res.rounds.map((r) => r.reps)).toEqual([12, 12, 12, 12]);
    expect(res.verdict.columns[0].roundMeans).toHaveLength(4);
    expect(res.verdict.pass).toBe(true);
    const bad = await runPerf(perfRig({ bias: { A: 0, B: 0.4 }, slow: { candidate: 0.6 } }).open, { ...PERF, reps: 48, rounds: 4 });
    expect(bad.verdict.pass).toBe(false);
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
          if (js.includes('acgl2Info')) return null; // the after-chunk acgl2 state read: these pages have none
          expect(js).toContain("kn.stopAfter = 'none'");
          expect(js).not.toMatch(/setAcgl2|threeOff|noPorted|keepShadowCasters|legacyPrepass|threeSky/);
          log.push(`${build}@${host}`);
          const base = 5 + o.bias[host] + (o.slow[build] ?? 0);
          const n = 20;
          return { ok: true, cpu: Array.from({ length: n }, () => base + noise(r, 0.03)), total: Array.from({ length: n }, () => base + 3 + noise(r, 0.03)) };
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
  it('a page whose chunk fails is reported by build, and both pages still close', async () => {
    const closed: string[] = [];
    const open = async (_h: 'A' | 'B', build: Build): Promise<BuildPage> => ({
      async evaluate(js: string) { if (js.includes('acgl2Info')) return null; return build === 'parent' ? { ok: true, cpu: Array(20).fill(5), total: Array(20).fill(8) } : { ok: false, why: 'no game loop hook' }; },
      async waitForTimeout() { /* */ }, async close() { closed.push(build); },
    });
    await expect(runPerf(open, { ...PERF, rounds: 1 })).rejects.toThrow(/candidate: no game loop hook/);
    expect(closed.sort()).toEqual(['candidate', 'parent']);
  });
  it('measureChunk refuses a short chunk and a failed one', async () => {
    const mk = (r: unknown): BuildPage => ({ evaluate: async () => r, waitForTimeout: async () => undefined, close: async () => undefined });
    await expect(measureChunk(mk({ ok: false, why: 'no game loop hook' }), 'parent', { chunk: 3, warm: 0, liveTime: false })).rejects.toThrow('no game loop hook');
    await expect(measureChunk(mk({ ok: true, cpu: [1], total: [1] }), 'parent', { chunk: 3, warm: 0, liveTime: false })).rejects.toThrow('expected 3');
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
function pixelRig(changed: (build: Build, yaw: number) => boolean, hide: (build: Build) => boolean = () => true, threeHide: (build: Build) => unknown = () => '{"hidden":3,"hooked":true}') {
  const yaws: Record<string, number[]> = {};
  const log: string[] = [];
  const open = async (build: Build, scene: string): Promise<BuildPage> => {
    let yaw = 0;
    return {
      async evaluate(js: string) {
        const m = js.startsWith('window.acDebug.setPlayerYaw(') ? /setPlayerYaw\(([-0-9.e]+)\)/.exec(js) : null;
        if (m) { yaw = Number(m[1]); (yaws[`${build}:${scene}`] ??= []).push(yaw); return true; }
        if (js.includes('freezeTimeOfDay')) { log.push(`${build}:pin`); return true; }
        if (js === HIDE_SKY_PARTICLES_JS) { log.push(`${build}:hide`); return hide(build); }
        if (js === SKY_PROBES.skyemitters.three) { log.push(`${build}:threehide`); return threeHide(build); }
        const named = PROBE_BY_SCRIPT.get(js);
        if (named !== undefined) { log.push(`${build}:probe:${named}`); return PROBE_ANSWER[named] ?? true; } // a sky probe script (SKY_PROBES): a hide answers true, a dump answers its JSON
        log.push(`${build}:capture`);
        expect(js).toContain("kn.stopAfter = 'none'");
        expect(js).not.toMatch(/setAcgl2|threeOff|noPorted|keepShadowCasters|legacyPrepass|threeSky/);
        const c = frame(Math.round((yaw + 1) * 1000) + scene.length, (b) => { if (changed(build, yaw)) b[7] ^= 0x10; });
        return { ok: true, cpu: [1], total: [1], capture: c };
      },
      async waitForTimeout() { /* */ }, async close() { /* */ },
    };
  };
  return { open, yaws, log };
}
/** Every sky probe script of both families, by name: the rig and the recorder recognise a probe by identity, not by what it happens to contain. */
const PROBE_BY_SCRIPT = new Map<string, string>(Object.entries(SKY_PROBES).flatMap(([name, fam]) => Object.values(fam).map((js) => [js, name] as [string, string])));
const PROBE_ANSWER: Record<string, unknown> = { veildump: '{"rot":[1,0,0,0,1,0,0,0,1],"stars":3}', skystate: '{"tod":0.9533}' };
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
    // A pinned night look reaches BOTH evaluate calls (the second beats the world clock's overwrite), a day group by index stays a number, and a bad time is refused before any page call.
    const night: string[] = [];
    const nightPage = { async evaluate(js: string) { night.push(js); return true; }, async waitForTimeout() { /* */ }, async close() { /* */ } };
    await pinWorldLook(nightPage, 0, { timeOfDay: 0.9533, dayGroup: 15 });
    expect(night[0]).toMatch(/pinDayGroup\(15\)/);
    expect(night.map((j) => /freezeTimeOfDay\(0\.9533\)/.test(j))).toEqual([true, true]);
    await expect(pinWorldLook(nightPage, 0, { timeOfDay: 1.5, dayGroup: 'Sunny' })).rejects.toThrow(/timeOfDay 1.5/);
    expect(night).toHaveLength(2);
    expect(night[0]).not.toMatch(/currentAbsoluteDay/); // no day pinned: the world clock's day stays
    night.length = 0;
    await pinWorldLook(nightPage, 0, { timeOfDay: 0.9533, dayGroup: 15, absoluteDay: 1000 });
    expect(night[0]).toMatch(/defineProperty\(k, 'currentAbsoluteDay', \{ get\(\) \{ return 1000; \}/);
    await expect(pinWorldLook(nightPage, 0, { timeOfDay: 0.9, dayGroup: 15, absoluteDay: -1 })).rejects.toThrow(/absoluteDay/);
  });
  it('runPixels pins the look it is given in every page, and the default noon Sunny look when it is given none', async () => {
    const seen: string[] = [];
    const wrap = (open: Parameters<typeof runPixels>[0]): Parameters<typeof runPixels>[0] => async (build, scene) => {
      const page = await open(build, scene);
      return { ...page, async evaluate(js: string) { if (/freezeTimeOfDay/.test(js)) seen.push(js); return page.evaluate(js); } } as BuildPage;
    };
    await runPixels(wrap(pixelRig(() => false).open), { ...PIXELS, look: { timeOfDay: 0.9533, dayGroup: 15 } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((j) => /freezeTimeOfDay\(0\.9533\)/.test(j) && /pinDayGroup\(15\)/.test(j) || /^window\.acDebug\.freezeTimeOfDay\(0\.9533\)$/.test(j))).toBe(true);
    seen.length = 0;
    await runPixels(wrap(pixelRig(() => false).open), PIXELS);
    expect(seen.every((j) => /freezeTimeOfDay\(0\.5\)/.test(j))).toBe(true);
  });
  it('sky probes: a named layer is hidden on the named build only, with the script of that build\'s renderer family', async () => {
    const seen: Array<{ build: string; js: string }> = [];
    const wrap = (open: Parameters<typeof runPixels>[0]): Parameters<typeof runPixels>[0] => async (build, scene) => {
      const page = await open(build, scene);
      return { ...page, async evaluate(js: string) { if (PROBE_BY_SCRIPT.has(js)) { seen.push({ build, js }); return PROBE_ANSWER[PROBE_BY_SCRIPT.get(js)!] ?? true; } return page.evaluate(js); } } as BuildPage;
    };
    const logs: string[] = [];
    await runPixels(wrap(pixelRig(() => false).open), { ...PIXELS, probes: { parent: 'gradient' }, drivers: { parent: 'three', candidate: 'acgl2' } }, (m: string) => logs.push(m));
    expect(seen.map((x) => x.build)).toEqual(['parent']);
    expect(seen[0].js).toMatch(/skybox\.skyObject/); // the three family's gradient mesh
    expect(logs.some((l) => /parent: sky probe gradient/.test(l))).toBe(true);
    seen.length = 0;
    await runPixels(wrap(pixelRig(() => false).open), { ...PIXELS, probes: { candidate: 'objects' } });
    expect(seen.map((x) => x.build)).toEqual(['candidate']);
    expect(seen[0].js).toMatch(/\['veil', 'cloud', 'detail'\]/); // the acgl2 family: every sky layer target
    await expect(runPixels(wrap(pixelRig(() => false).open), { ...PIXELS, probes: { parent: 'nope' } })).rejects.toThrow(/unknown sky probe nope/);
    // a name that is on Object.prototype is not a probe either (a plain `SKY_PROBES[name]` lookup would find the Object constructor and run `undefined` through the page)
    for (const name of ['constructor', 'toString', '__proto__']) {
      await expect(runPixels(wrap(pixelRig(() => false).open), { ...PIXELS, probes: { parent: name } })).rejects.toThrow(/unknown sky probe/);
    }
    seen.length = 0;
    await runPixels(wrap(pixelRig(() => false).open), PIXELS);
    expect(seen).toEqual([]); // no probe asked, none applied
  });
  it('every sky probe script of both renderer families parses as an expression', async () => {
    const { SKY_PROBES } = await import('../tools/lib/acgl2-verify-run.ts');
    for (const [name, fam] of Object.entries(SKY_PROBES)) for (const [f, js] of Object.entries(fam)) expect(() => new Function(`return ${js}`), `${name}/${f}`).not.toThrow();
    expect(Object.keys(SKY_PROBES)).toEqual(expect.arrayContaining(['veildump', 'skystate', 'veilonly', 'skyemitters']));
  });
  it('a probe name is validated while the arguments are parsed, before any browser opens', () => {
    for (const flag of ['--probe-parent', '--probe-candidate']) {
      for (const name of ['nope', 'constructor']) expect(() => parseVerifyArgs(['--mode', 'pixels', flag, name])).toThrow(/unknown sky probe/);
      for (const name of ['gradient', 'objects', 'veil']) expect(() => parseVerifyArgs(['--mode', 'pixels', flag, name])).not.toThrow();
    }
  });
  it('--views 1: the positive control is the fixed 0.2 rad nudge, not a whole sweep back onto view 0', async () => {
    const rig = pixelRig(() => false);
    const res = await runPixels(rig.open, { ...PIXELS, views: 1 });
    expect(rig.yaws['parent:eastham-square']).toEqual([0, CONTROL_NUDGE_RAD]);
    expect(CONTROL_NUDGE_RAD).toBe(0.2);
    expect(res.control?.n).toBeGreaterThan(0);
    expect(res.verdict.controlObserved).toBe(true);
  });
  it('negative control: a candidate that changes the frame at one yaw fails with exit 4 and names the view', async () => {
    const res = await runPixels(pixelRig((build, yaw) => build === 'candidate' && yaw > 2 && yaw < 3).open, PIXELS);
    expect(res.verdict.exitCode).toBe(EXIT_WORSE);
    expect(res.pairs.filter((p) => p.diff.n > 0).map((p) => p.view)).toEqual([1]);
  });
});

describe('runPixels: the sky particle layers are hidden under the pinned clock', () => {
  const PINNED = { ...PIXELS, clockMs: 600_000, dateMs: 1_800_000_000_000 };
  it('with clockMs: each build hides after its pin and before its first capture, and the run logs the note once per build', async () => {
    const rig = pixelRig(() => false);
    const lines: string[] = [];
    const res = await runPixels(rig.open, PINNED, (l) => lines.push(l));
    for (const b of ['parent', 'candidate']) {
      expect(rig.log.filter((l) => l === `${b}:hide`)).toHaveLength(1);
      expect(rig.log.lastIndexOf(`${b}:pin`)).toBeLessThan(rig.log.indexOf(`${b}:hide`));
      expect(rig.log.indexOf(`${b}:hide`)).toBeLessThan(rig.log.indexOf(`${b}:capture`));
      expect(lines).toContain(`[verify] ${b}: ${SKY_PARTICLES_HIDDEN_NOTE}`);
    }
    expect(res.skyParticlesHidden).toEqual({ parent: true, candidate: true });
    expect(res.hideProblem).toBeNull();
    expect(res.verdict.pass).toBe(true);
  });
  it('negative control: without clockMs nothing is hidden, nothing is logged and nothing is recorded', async () => {
    const rig = pixelRig(() => false);
    const lines: string[] = [];
    const res = await runPixels(rig.open, PIXELS, (l) => lines.push(l));
    expect(rig.log.filter((l) => l.endsWith(':hide'))).toEqual([]);
    expect(lines.join('\n')).not.toContain(SKY_PARTICLES_HIDDEN_NOTE);
    expect(res.skyParticlesHidden).toEqual({ parent: null, candidate: null });
    expect(res.hideProblem).toBeNull();
  });
  it('a page whose hide returns false is reported, and the run has a problem (the tool turns it into untrusted views and exit 3)', async () => {
    const lines: string[] = [];
    const res = await runPixels(pixelRig(() => false, (b) => b === 'parent').open, PINNED, (l) => lines.push(l));
    expect(res.skyParticlesHidden).toEqual({ parent: true, candidate: false });
    expect(res.hideProblem).toMatch(/not hidden on the candidate page/);
    expect(lines.some((l) => l.includes('candidate') && l.includes('could NOT be hidden'))).toBe(true);
  });
  it('a three-driven build under the pin has its sky emitters hidden before EVERY capture, the acgl2 build its layers once', async () => {
    const rig = pixelRig(() => false);
    const lines: string[] = [];
    const res = await runPixels(rig.open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' } }, (l) => lines.push(l));
    expect(rig.log.filter((l) => l.endsWith(':hide'))).toEqual(['candidate:hide']);
    // views 3 + the parent's control capture: every parent capture is directly preceded by a three hide
    const p = rig.log.filter((l) => l.startsWith('parent:'));
    expect(p.filter((l) => l === 'parent:threehide').length).toBeGreaterThanOrEqual(3);
    p.forEach((l, i) => { if (l === 'parent:capture') expect(p[i - 1]).toBe('parent:threehide'); });
    expect(rig.log.filter((l) => l === 'candidate:threehide')).toEqual([]);
    expect(lines.some((l) => l.includes('parent: three sky emitters hidden for determinism'))).toBe(true);
    expect(res.skyParticlesHidden).toEqual({ parent: true, candidate: true });
    expect(res.hideProblem).toBeNull();
  });
  it('keepThreeSkyEmitters: the three page is not touched (the old one-sided behaviour); unpinned runs never hide it', async () => {
    const rig = pixelRig(() => false);
    const res = await runPixels(rig.open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' }, keepThreeSkyEmitters: true });
    expect(rig.log.filter((l) => l.endsWith(':threehide'))).toEqual([]);
    expect(res.skyParticlesHidden).toEqual({ parent: null, candidate: true });
    const rig2 = pixelRig(() => false);
    await runPixels(rig2.open, { ...PIXELS, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(rig2.log.filter((l) => l.endsWith(':threehide'))).toEqual([]);
  });
  it('a three page whose emitter hide answers false is a problem (exit 3 in the tool)', async () => {
    const res = await runPixels(pixelRig(() => false, () => true, (b) => b !== 'parent').open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(res.skyParticlesHidden.parent).toBe(false);
    expect(res.hideProblem).toMatch(/not hidden on the parent page/);
  });
  it('a three page that answers hidden:0 (no emitter found: a build with a sky has some) is a failed hide too', async () => {
    const res = await runPixels(pixelRig(() => false, () => true, () => '{"hidden":0,"hooked":true}').open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(res.skyParticlesHidden.parent).toBe(false);
    expect(res.hideProblem).toMatch(/not hidden on the parent page/);
  });
  it('--probe-parent skyemitters (unpinned): the hide is evaluated before EACH capture of that build, and a failed hide is a problem', async () => {
    const rig = pixelRig(() => false);
    const lines: string[] = [];
    const res = await runPixels(rig.open, { ...PIXELS, probes: { parent: 'skyemitters', candidate: 'skyemitters' }, drivers: { parent: 'three', candidate: 'acgl2' } }, (l) => lines.push(l));
    const p = rig.log.filter((l) => l.startsWith('parent:'));
    p.forEach((l, i) => { if (l === 'parent:capture') expect(p[i - 1]).toBe('parent:threehide'); });
    expect(p.filter((l) => l === 'parent:threehide').length).toBeGreaterThanOrEqual(3);
    const c = rig.log.filter((l) => l.startsWith('candidate:'));
    c.forEach((l, i) => { if (l === 'candidate:capture') expect(c[i - 1]).toBe('candidate:hide'); }); // the acgl2 skyemitters script IS HIDE_SKY_PARTICLES_JS, which the rig logs as hide
    expect(c.filter((l) => l === 'candidate:hide').length).toBeGreaterThanOrEqual(3);
    expect(res.hideProblem).toBeNull();
    const bad = await runPixels(pixelRig(() => false, () => true, () => false).open, { ...PIXELS, probes: { parent: 'skyemitters' }, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(bad.hideProblem).toMatch(/not hidden on the parent page/);
  });
  it('veildump logs a per-view line after each capture, with the page answer', async () => {
    const rig = pixelRig(() => false);
    const lines: string[] = [];
    await runPixels(rig.open, { ...PIXELS, probes: { candidate: 'veildump' } }, (l) => lines.push(l));
    expect(lines.filter((l) => /candidate eastham-square view \d: veildump \{"rot":\[1,0,0,0,1,0,0,0,1\],"stars":3\}/.test(l))).toHaveLength(3);
    expect(lines.some((l) => /candidate: sky probe veildump reports /.test(l))).toBe(true);
  });
  it('the three skyemitters page script: hides every emitter, hooks the set so a later emitter is hidden at birth, answers false without a player', () => {
    const mk = () => ({ handle: { visible: true } as { visible: boolean } });
    const set = new Set<ReturnType<typeof mk>>();
    const a = mk(); set.add(a);
    const win = { __ac: { physicsScriptPlayer: { skyEmitters: set } } };
    const out = new Script(SKY_PROBES.skyemitters.three).runInNewContext({ window: win });
    expect(JSON.parse(out as string)).toEqual({ hidden: 1, hooked: true });
    expect(a.handle.visible).toBe(false);
    a.handle.visible = true; // the sim's own re-show is ignored
    expect(a.handle.visible).toBe(false);
    const b = mk(); set.add(b); // born after the hide (a warm frame)
    expect(b.handle.visible).toBe(false);
    expect(JSON.parse(new Script(SKY_PROBES.skyemitters.three).runInNewContext({ window: win }) as string).hidden).toBe(2);
    expect(new Script(SKY_PROBES.skyemitters.three).runInNewContext({ window: { __ac: {} } })).toBe(false);
    expect(new Script(SKY_PROBES.skyemitters.three).runInNewContext({ window: { __ac: { physicsScriptPlayer: { skyEmitters: [] } } } })).toBe(false); // no `add`: not the player's emitter set
    expect(new Script(SKY_PROBES.skyemitters.three).runInNewContext({ window: { __ac: { physicsScriptPlayer: { skyEmitters: new Set() } } } })).toBe('{"hidden":0,"hooked":true}');
    // The pinned reference (fdf0e334): ParticleSystem has no `handle`, its node is `object3D`. A probe that read only `handle` answered hidden 0 there and left the sparks drawn.
    const refMk = () => ({ object3D: { visible: true } as { visible: boolean } });
    const refSet = new Set<ReturnType<typeof refMk>>();
    const r1 = refMk(); refSet.add(r1);
    const refWin = { __ac: { physicsScriptPlayer: { skyEmitters: refSet } } };
    expect(JSON.parse(new Script(SKY_PROBES.skyemitters.three).runInNewContext({ window: refWin }) as string)).toEqual({ hidden: 1, hooked: true });
    expect(r1.object3D.visible).toBe(false);
    const r2 = refMk(); refSet.add(r2); // born after the hide
    expect(r2.object3D.visible).toBe(false);
    // the gfx-ab hide takes both shapes and shows each emitter again
    for (const [shape, mk2] of [['handle', mk], ['object3D', refMk]] as const) {
      const set2 = new Set<Record<string, { visible: boolean }>>();
      const e = mk2() as Record<string, { visible: boolean }>; set2.add(e);
      const hide = new Script(`${HIDE_SKY_EMITTERS_JS}; hideSkyEmitters`).runInNewContext({ window: { __ac: { physicsScriptPlayer: { skyEmitters: set2 } } } }) as (h: boolean) => () => void;
      const unhide = hide(true);
      expect(e[shape].visible, shape).toBe(false);
      unhide();
      expect(e[shape].visible, shape).toBe(true);
    }
    expect(threeEmittersHidden('{"hidden":0,"hooked":true}')).toBe(false); // the first application must find an emitter
    expect(threeEmittersHidden('{"hidden":0,"hooked":true}', false)).toBe(true); // a later one needs the hook only
    expect(threeEmittersHidden('{"hidden":0,"hooked":false}', false)).toBe(false);
    expect(threeEmittersHidden('{"hidden":3}')).toBe(false); // no hook
    expect(threeEmittersHidden('{"hidden":0}')).toBe(false);
    expect(threeEmittersHidden(false)).toBe(false);
    expect(threeEmittersHidden('{"hidden":3,"hooked":true}')).toBe(true);
  });
  it('hidden:0 fails only the FIRST application to a page; later ones need the hook alone (a pinned night run applies it before every capture)', async () => {
    let calls = 0;
    const res = await runPixels(pixelRig(() => false, () => true, (b) => (b === 'parent' && ++calls > 1 ? '{"hidden":0,"hooked":true}' : '{"hidden":3,"hooked":true}')).open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(calls).toBeGreaterThan(2); // the later applications really did answer hidden:0
    expect(res.skyParticlesHidden.parent).toBe(true);
    expect(res.hideProblem).toBeNull();
    // ... and a later answer that lost the hook is still a failure
    const bad = await runPixels(pixelRig(() => false, () => true, (b) => (b === 'parent' && ++calls > 100 ? '{"hidden":0,"hooked":false}' : '{"hidden":3,"hooked":true}')).open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(bad.hideProblem).toBeNull(); // (the counter never reached 100 in this short run: the control for the next one)
    calls = 99;
    const lost = await runPixels(pixelRig(() => false, () => true, (b) => (b === 'parent' && ++calls > 100 ? '{"hidden":0,"hooked":false}' : '{"hidden":3,"hooked":true}')).open, { ...PINNED, drivers: { parent: 'three', candidate: 'acgl2' } });
    expect(lost.skyParticlesHidden.parent).toBe(false);
    expect(lost.hideProblem).toMatch(/not hidden on the parent page/);
  });
  it('--probe-candidate skyemitters on an acgl2 page whose hide fails is recorded in skyParticlesHidden (unpinned), as on the pinned path', async () => {
    const res = await runPixels(pixelRig(() => false, (b) => b !== 'candidate').open, { ...PIXELS, probes: { candidate: 'skyemitters' } });
    expect(res.skyParticlesHidden.candidate).toBe(false);
    expect(res.hideProblem).toMatch(/not hidden on the candidate page/);
  });
  it('--keep-three-sky-emitters is parsed, and off by default', () => {
    expect(parseVerifyArgs(['--mode', 'pixels', '--pin-clock']).keepThreeSkyEmitters).toBe(false);
    expect(parseVerifyArgs(['--mode', 'pixels', '--pin-clock', '--keep-three-sky-emitters']).keepThreeSkyEmitters).toBe(true);
  });
  it('skyHideProblem: unpinned never complains; pinned names every acgl2 side that did not hide', () => {
    expect(skyHideProblem(false, { parent: false, candidate: false })).toBeNull();
    expect(skyHideProblem(true, { parent: true, candidate: true })).toBeNull();
    expect(skyHideProblem(true, { parent: null, candidate: true })).toBeNull();
    expect(skyHideProblem(true, { parent: false, candidate: false })).toMatch(/parent and candidate/);
  });
});

describe('HIDE_SKY_PARTICLES_JS: the page script, run over a fake page', () => {
  const run = (win: unknown): unknown => new Script(HIDE_SKY_PARTICLES_JS).runInNewContext({ window: win });
  it('replaces every layer draw with a no-op and returns true', () => {
    const layers = [{ draw: () => 5 }, { draw: () => 7 }];
    expect(run({ __ac: { acgl2: { debugInstance: () => ({ skyParticles: layers }) } } })).toBe(true);
    expect(layers.map((l) => l.draw())).toEqual([0, 0]);
  });
  it('returns false, and touches nothing, without an instance or without skyParticles', () => {
    expect(run({})).toBe(false);
    expect(run({ __ac: { acgl2: {} } })).toBe(false);
    expect(run({ __ac: { acgl2: { debugInstance: () => null } } })).toBe(false);
    expect(run({ __ac: { acgl2: { debugInstance: () => ({}) } } })).toBe(false);
    expect(run({ __ac: { acgl2: { debugInstance: () => ({ skyParticles: [] }) } } })).toBe(false);
  });
});

// ---- the page string and the wrapper --------------------------------------------------------------------------------------------------------------

describe('pixels are a gallery: they never move the exit code', () => {
  it('foldExit: a perf FAIL (4) or not-judged (3) sets the exit, and a differing pixel result changes nothing, in either order', () => {
    const pix = pixelVerdict(pairViews([shot('s', 0, frame(1))], [shot('s', 0, frame(2))]), { n: 5, maxD: 9, bbox: null });
    expect(pix.exitCode).toBe(EXIT_WORSE); // the verdict object still says 4 ...
    expect(foldExit(0, pix.exitCode, 'pixels')).toBe(0); // ... and the run ignores it
    expect(foldExit(3, pix.exitCode, 'pixels')).toBe(3);
    expect(foldExit(EXIT_WORSE, 3, 'pixels')).toBe(EXIT_WORSE);
    expect(foldExit(0, EXIT_WORSE, 'perf')).toBe(EXIT_WORSE);
    expect(foldExit(0, EXIT_UNTRUSTED, 'perf')).toBe(EXIT_UNTRUSTED);
    expect(foldExit(EXIT_WORSE, EXIT_UNTRUSTED, 'perf')).toBe(EXIT_WORSE);
    expect(foldExit(0, 0, 'perf')).toBe(0);
  });
  it('the closing line says GALLERY (not a verdict) and never PASS or FAIL', () => {
    const line = formatPixelGallery(pixelVerdict(pairViews([shot('s', 0, frame(1))], [shot('s', 0, frame(2))]), { n: 5, maxD: 9, bbox: null }));
    expect(line).toContain('GALLERY (not a verdict)');
    expect(line).not.toMatch(/PASS|FAIL|verdict: /);
  });
});

describe('secrets never reach the log or the error output', () => {
  // Built from pieces: the repo is public and its push scan matches credential-looking assignments, even fake ones.
  const K1 = ['AC', 'PASS' + 'WORD'].join('_'), K2 = `${K1}_2`, EQ = 'pass' + 'word=';
  it('redactAll masks a credential assignment, the first account\'s literal and the SECOND account\'s literal, plain and URL-encoded', () => {
    const second = ['hunter', '2x&y'].join(''), first = ['first', 'Pw 1'].join('-');
    const env = { [K1]: first, [K2]: second } as NodeJS.ProcessEnv;
    const text = `login failed: ${EQ}hunter2 url ?account=a&pass${'word%3D'}abc and literal ${second} and ${encodeURIComponent(second)} and ${first}`;
    const out = redactAll(text, env);
    for (const secret of ['hunter2', 'hunter2x', 'abc', 'first-Pw']) expect(out).not.toContain(secret);
    expect(redactAll(new Error(`connect failed ${EQ}hunter2`).stack ?? '', {} as NodeJS.ProcessEnv)).not.toContain('hunter2');
  });
});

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
    expect(a).toMatchObject({ mode: 'perf', scenario: 'eastham-square', scenarios: ['eastham-square'], reps: 96, chunk: 100, warm: 20, rounds: 2, time: 'frozen', views: 6, toleranceMs: { cpu: 0.3, total: 0.3, gpu: 0.3 } });
    expect(parseVerifyArgs(['--mode', 'pixels']).mode).toBe('pixels');
    expect(parseVerifyArgs(['--tolerance-ms', '0.5', '--tolerance-gpu-ms', '0.1']).toleranceMs).toEqual({ cpu: 0.5, total: 0.5, gpu: 0.1 });
    expect(parseVerifyArgs(['--rounds', '8']).rounds).toBe(8); expect(parseVerifyArgs(['--rounds', '2']).rounds).toBe(2); expect(parseVerifyArgs(['--rounds', '1']).rounds).toBe(1); expect(parseVerifyArgs([]).rounds).toBe(2);
    for (const bad of [['--mode', 'x'], ['--rounds', '3'], ['--rounds', '4'], ['--rounds', '6'], ['--rounds', '5'], ['--rounds', '9'], ['--rounds', '14'], ['--rounds', '2.5'], ['--time', 'x'], ['--reps', '1'], ['--label', 'a/b'], ['--tolerance-ms', '-1']]) expect(() => parseVerifyArgs(bad)).toThrow();
  });
  const SH = resolve(__dirname, '..', 'tools', 'acgl2-verify-ab.sh');
  it('the wrapper scripts are valid bash and refuse a run with no parent tree, and an unknown wrapper argument, with exit 2 before starting anything', () => {
    for (const f of ['acgl2-verify-ab.sh', 'acgl2-verify-stage.sh']) expect(spawnSync('bash', ['-n', resolve(__dirname, '..', 'tools', f)]).status).toBe(0);
    const none = spawnSync('bash', [SH], { encoding: 'utf8', env: { ...process.env, TMPDIR: '/nonexistent-tmp' } });
    expect(none.status).toBe(2); expect(none.stdout).toContain('need --parent');
    const bad = spawnSync('bash', [SH, '--bogus'], { encoding: 'utf8' });
    expect(bad.status).toBe(2); expect(bad.stdout).toContain('unknown wrapper argument');
  });
  it('a staged ab-parent.tgz that is not the revision --parent names exits 2 (a copy of the wrapper in a scratch tree with no .git: --parent must be the full sha)', () => {
    const root = mkdtempSync(join(tmpdir(), 'acgl2-wrap-'));
    try {
      mkdirSync(join(root, 'tools'));
      copyFileSync(SH, join(root, 'tools', 'acgl2-verify-ab.sh'));
      writeFileSync(join(root, 'marker.txt'), 'x');
      expect(spawnSync('tar', ['-czf', join(root, 'ab-parent.tgz'), '-C', root, 'marker.txt']).status).toBe(0);
      const A = 'a'.repeat(40), B = 'b'.repeat(40);
      const run = (args: string[]) => spawnSync('bash', [join(root, 'tools', 'acgl2-verify-ab.sh'), ...args], { encoding: 'utf8' });
      const noSha = run(['--parent', A]);
      expect(noSha.status).toBe(2); expect(noSha.stdout).toContain('no ab-parent.sha');
      writeFileSync(join(root, 'ab-parent.sha'), `${A}\n`);
      const mismatch = run(['--parent', B]);
      expect(mismatch.status).toBe(2); expect(mismatch.stdout).toContain(`ab-parent.tgz is ${A} but --parent ${B}`);
      const named = run(['--parent', 'origin/acgl2']);
      expect(named.status).toBe(2); expect(named.stdout).toContain('pass --parent as the full sha');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
