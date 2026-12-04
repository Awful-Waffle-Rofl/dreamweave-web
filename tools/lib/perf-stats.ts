/**
 * Perf-lab statistics: the ONLY place the perf lab computes medians, confidence intervals, noise floors
 * and verdicts (plan invariant: no tool computes its own median or CI). Pure, no I/O, deterministic.
 *
 * Unit of replication is the SESSION (one browser run): frames inside a session are autocorrelated, so
 * the bootstrap resamples sessions, never frames. Negative delta = faster = improved.
 *
 * Sessions per arm: `--sessions` in perf-ab means sessions PER ARM (default 4; 6 or more recommended).
 * Fewer than MIN_SESSIONS_PER_ARM (3) throws: reviewer A/A calibration (CI alone excludes 0, session sd 1)
 * gave false-positive rates of 32.8% at 2/arm, 9.9% at 3/arm, 6.8% at 4/arm, 3.0% at 6/arm. Results with
 * fewer than LOW_POWER_BELOW (6) per arm carry `lowPower: true`. The noise floor must be measured at the
 * same sessions-per-arm as the comparison it is applied to; compareArms refuses a mismatch.
 *
 * A 20-pair floor (the minimum) sits roughly 5-20% low at the median, and the measured false-positive rate
 * stays at or below about 3.5% [obs reviewer probe]; use more pairs where the run budget allows.
 *
 * Medians of vsync-locked frame intervals are bucketed (16.7 ms steps) and blind to sub-16.7 ms effects, so
 * perf-ab reports per-frame work/phase time (frameStep, phase ms) as its primary cost metric, not the rAF interval.
 *
 * Every numeric input must be finite: NaN or Infinity throws instead of producing a silent verdict.
 */

export type Verdict = 'improved' | 'neutral' | 'regressed' | 'pixels-changed' | 'undecidable' | 'not-comparable';

/** Frame times (ms) grouped by session: one inner array per session. */
export type SessionFrames = number[][];

export const MIN_SESSIONS_PER_ARM = 3;
export const LOW_POWER_BELOW = 6;
export const MIN_BOOTSTRAP_ITERS = 100;
export const DEFAULT_BOOTSTRAP_ITERS = 2000;
export const DEFAULT_MIN_AA_PAIRS = 20;

export interface DiffResult {
  /** median of candidate session medians minus median of base session medians (ms). */
  deltaMs: number;
  ci95: [number, number];
  /** true when either arm has fewer than LOW_POWER_BELOW sessions. */
  lowPower: boolean;
}

export interface PixelEvidence {
  /** Cross-arm pixel diff, percent of pixels differing. Non-finite makes the verdict 'undecidable'. */
  diffPct: number;
  /** A/A pixel diff floor, same unit. Non-finite makes the verdict 'undecidable'. */
  aaFloorPct: number;
}

export interface NoiseFloor {
  /** p95 of |A/A deltaMs|. */
  value: number;
  pairs: number;
  /** Sessions per arm the A/A pairs were measured at. */
  sessionsPerArm: number;
}

export interface VerdictInput {
  deltaMs: number;
  ci95: [number, number];
  noiseFloorMs: number;
  pixels?: PixelEvidence;
  /** false means the two arms saw different worlds (population gate failed). */
  comparable?: boolean;
}

/** Plain-JSON shape perf-ab results embed for one compared metric. */
export interface StatResult extends DiffResult {
  noiseFloorMs: number;
  verdict: Verdict;
  /** Always set when verdict is 'not-comparable'. */
  reason?: string;
}

function finite(x: number, what: string): number {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`${what} must be a finite number, got ${String(x)}`);
  return x;
}

function finiteAll(xs: readonly number[], what: string): void {
  for (let i = 0; i < xs.length; i++) finite(xs[i], `${what}[${i}]`);
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error('median of empty array');
  finiteAll(xs, 'median input');
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Linear-interpolated percentile, p in [0,100]. */
export function percentile(xs: readonly number[], p: number): number {
  if (xs.length === 0) throw new Error('percentile of empty array');
  finite(p, 'percentile p');
  if (p < 0 || p > 100) throw new Error(`percentile p must be within 0..100, got ${p}`);
  finiteAll(xs, 'percentile input');
  const s = [...xs].sort((a, b) => a - b);
  const r = (p / 100) * (s.length - 1);
  const lo = Math.floor(r);
  const hi = Math.ceil(r);
  return s[lo] + (s[hi] - s[lo]) * (r - lo);
}

export function sessionMedians(sessions: SessionFrames): number[] {
  return sessions.map((s, si) => {
    if (s.length === 0) throw new Error(`session ${si} has no frames`);
    for (let i = 0; i < s.length; i++) finite(s[i], `session ${si} frame ${i}`);
    return median(s);
  });
}

/** Sample standard deviation (n - 1). Needs at least 2 values. */
export function sampleSd(xs: readonly number[]): number {
  if (xs.length < 2) throw new Error('sampleSd needs at least 2 values');
  finiteAll(xs, 'sampleSd input');
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}

/**
 * Pooled within-arm spread of session medians: the square root of the pooled variance of each arm's session medians around that arm's own mean.
 * The between-arm shift (a real effect) does not enter it, so it measures the noise regime of the run. Every arm needs at least 2 sessions.
 */
export function pooledArmSpread(arms: readonly SessionFrames[]): number {
  let ss = 0, dof = 0;
  for (const arm of arms) {
    const m = sessionMedians(arm);
    if (m.length < 2) throw new Error('pooledArmSpread needs at least 2 sessions per arm');
    const mean = m.reduce((a, b) => a + b, 0) / m.length;
    for (const x of m) ss += (x - mean) * (x - mean);
    dof += m.length - 1;
  }
  return Math.sqrt(ss / dof);
}

/** Seeded PRNG (mulberry32): uniform in [0,1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resample<T>(xs: readonly T[], rnd: () => number): T[] {
  const out = new Array<T>(xs.length);
  for (let i = 0; i < xs.length; i++) out[i] = xs[Math.floor(rnd() * xs.length)];
  return out;
}

export interface DiffOptions {
  seed: number;
  iters?: number;
}

/**
 * Difference of session-median medians with a session-level bootstrap 95% CI.
 * Each iteration resamples whole sessions (with replacement) within each arm, then takes the median of
 * the resampled per-session medians. Throws below MIN_SESSIONS_PER_ARM sessions in either arm.
 */
export function diffOfMedians(base: SessionFrames, cand: SessionFrames, opts: DiffOptions): DiffResult {
  if (base.length < MIN_SESSIONS_PER_ARM || cand.length < MIN_SESSIONS_PER_ARM) {
    throw new Error(`need at least ${MIN_SESSIONS_PER_ARM} sessions per arm, got base ${base.length} and candidate ${cand.length}`);
  }
  const iters = opts.iters ?? DEFAULT_BOOTSTRAP_ITERS;
  if (!Number.isInteger(iters) || iters < MIN_BOOTSTRAP_ITERS) throw new Error(`iters must be an integer >= ${MIN_BOOTSTRAP_ITERS}, got ${iters}`);
  finite(opts.seed, 'seed');
  const b = sessionMedians(base);
  const c = sessionMedians(cand);
  const deltaMs = median(c) - median(b);
  const rnd = mulberry32(opts.seed);
  const deltas = new Array<number>(iters);
  for (let i = 0; i < iters; i++) deltas[i] = median(resample(c, rnd)) - median(resample(b, rnd));
  return {
    deltaMs,
    ci95: [percentile(deltas, 2.5), percentile(deltas, 97.5)],
    lowPower: Math.min(base.length, cand.length) < LOW_POWER_BELOW,
  };
}

/** Noise floor = 95th percentile of |A/A delta| over A/A pairs, measured at a stated sessions-per-arm. */
export function noiseFloor(
  aaDeltasMs: readonly number[],
  opts: { sessionsPerArm: number },
): NoiseFloor {
  const minPairs = DEFAULT_MIN_AA_PAIRS;
  if (!Number.isInteger(opts.sessionsPerArm) || opts.sessionsPerArm < MIN_SESSIONS_PER_ARM) {
    throw new Error(`noiseFloor sessionsPerArm must be an integer >= ${MIN_SESSIONS_PER_ARM}, got ${opts.sessionsPerArm}`);
  }
  if (aaDeltasMs.length < minPairs) throw new Error(`noiseFloor needs at least ${minPairs} A/A pairs, got ${aaDeltasMs.length}`);
  finiteAll(aaDeltasMs, 'A/A delta');
  return { value: percentile(aaDeltasMs.map(Math.abs), 95), pairs: aaDeltasMs.length, sessionsPerArm: opts.sessionsPerArm };
}

export function verdict(v: VerdictInput): Verdict {
  if (v.comparable === false) return 'not-comparable';
  if (v.pixels) {
    if (!Number.isFinite(v.pixels.diffPct) || !Number.isFinite(v.pixels.aaFloorPct)) return 'undecidable';
    if (v.pixels.diffPct > v.pixels.aaFloorPct) return 'pixels-changed';
  }
  finite(v.deltaMs, 'deltaMs');
  finite(v.ci95[0], 'ci95[0]');
  finite(v.ci95[1], 'ci95[1]');
  finite(v.noiseFloorMs, 'noiseFloorMs');
  const [lo, hi] = v.ci95;
  const ciExcludesZero = lo > 0 || hi < 0;
  if (!ciExcludesZero || Math.abs(v.deltaMs) <= v.noiseFloorMs) return 'neutral';
  return v.deltaMs < 0 ? 'improved' : 'regressed';
}

/**
 * Diff, floor and verdict in one call, in the shape perf-ab result JSON stores. The floor is re-validated here
 * (it may be hand-built or read from JSON). A floor measured at n sessions per arm is conservative for larger
 * arms, so the SMALLER arm must have at least floor.sessionsPerArm sessions; otherwise the verdict is
 * 'not-comparable' with a reason. Fewer than MIN_SESSIONS_PER_ARM in either arm throws.
 */
export function compareArms(
  base: SessionFrames,
  cand: SessionFrames,
  floor: NoiseFloor,
  opts: DiffOptions & { pixels?: PixelEvidence; comparable?: boolean },
): StatResult {
  finite(floor.value, 'floor.value');
  if (floor.value < 0) throw new Error(`floor.value must be >= 0, got ${floor.value}`);
  if (!Number.isInteger(floor.pairs) || floor.pairs < DEFAULT_MIN_AA_PAIRS) throw new Error(`floor.pairs must be an integer >= ${DEFAULT_MIN_AA_PAIRS}, got ${floor.pairs}`);
  if (!Number.isInteger(floor.sessionsPerArm) || floor.sessionsPerArm < MIN_SESSIONS_PER_ARM) {
    throw new Error(`floor.sessionsPerArm must be an integer >= ${MIN_SESSIONS_PER_ARM}, got ${floor.sessionsPerArm}`);
  }
  const d = diffOfMedians(base, cand, opts);
  const smaller = Math.min(base.length, cand.length);
  if (opts.comparable === false) {
    return { ...d, noiseFloorMs: floor.value, verdict: 'not-comparable', reason: 'comparability gate (population/world) failed' };
  }
  if (smaller < floor.sessionsPerArm) {
    return {
      ...d,
      noiseFloorMs: floor.value,
      verdict: 'not-comparable',
      reason: `noise floor measured at ${floor.sessionsPerArm} sessions per arm, but the smaller arm has only ${smaller}`,
    };
  }
  return { ...d, noiseFloorMs: floor.value, verdict: verdict({ ...d, noiseFloorMs: floor.value, pixels: opts.pixels }) };
}
