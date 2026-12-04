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
  /** Set when verdict is 'not-comparable' because of the statistics layer (floor n mismatch). */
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
  /**
   * SELFTEST MUTATION HOOK ONLY. 'frame' resamples pooled frames instead of sessions, which ignores
   * autocorrelation; production callers must never set it.
   */
  resampleUnit?: 'session' | 'frame';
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
  if (opts.resampleUnit === 'frame') {
    const bf = base.flat();
    const cf = cand.flat();
    for (let i = 0; i < iters; i++) deltas[i] = median(resample(cf, rnd)) - median(resample(bf, rnd));
  } else {
    for (let i = 0; i < iters; i++) deltas[i] = median(resample(c, rnd)) - median(resample(b, rnd));
  }
  return {
    deltaMs,
    ci95: [percentile(deltas, 2.5), percentile(deltas, 97.5)],
    lowPower: base.length < LOW_POWER_BELOW || cand.length < LOW_POWER_BELOW,
  };
}

/** Noise floor = 95th percentile of |A/A delta| over A/A pairs, measured at a stated sessions-per-arm. */
export function noiseFloor(
  aaDeltasMs: readonly number[],
  opts: { sessionsPerArm: number; minPairs?: number },
): NoiseFloor {
  const minPairs = opts.minPairs ?? DEFAULT_MIN_AA_PAIRS;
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
 * Diff, floor and verdict in one call, in the shape perf-ab result JSON stores. The floor must have been
 * measured at the same sessions-per-arm as both arms, otherwise the verdict is 'not-comparable'.
 */
export function compareArms(
  base: SessionFrames,
  cand: SessionFrames,
  floor: NoiseFloor,
  opts: DiffOptions & { pixels?: PixelEvidence; comparable?: boolean },
): StatResult {
  const d = diffOfMedians(base, cand, opts);
  if (base.length !== floor.sessionsPerArm || cand.length !== floor.sessionsPerArm) {
    return {
      ...d,
      noiseFloorMs: floor.value,
      verdict: 'not-comparable',
      reason: `noise floor measured at ${floor.sessionsPerArm} sessions per arm, arms have ${base.length} and ${cand.length}`,
    };
  }
  return { ...d, noiseFloorMs: floor.value, verdict: verdict({ ...d, noiseFloorMs: floor.value, pixels: opts.pixels, comparable: opts.comparable }) };
}
