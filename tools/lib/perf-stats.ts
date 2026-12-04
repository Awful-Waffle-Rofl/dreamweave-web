/**
 * Perf-lab statistics: the ONLY place the perf lab computes medians, confidence intervals, noise floors
 * and verdicts (plan invariant: no tool computes its own median or CI). Pure, no I/O, deterministic.
 *
 * Unit of replication is the SESSION (one browser run): frames inside a session are autocorrelated, so
 * the bootstrap resamples sessions, never frames. Negative delta = faster = improved.
 */

export type Verdict = 'improved' | 'neutral' | 'regressed' | 'pixels-changed' | 'not-comparable';

/** Frame times (ms) grouped by session: one inner array per session. */
export type SessionFrames = number[][];

export interface DiffResult {
  /** median of candidate session medians minus median of base session medians (ms). */
  deltaMs: number;
  ci95: [number, number];
}

export interface PixelEvidence {
  /** Cross-arm pixel diff, percent of pixels differing. */
  diffPct: number;
  /** A/A pixel diff floor, same unit. */
  aaFloorPct: number;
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
}

export const DEFAULT_BOOTSTRAP_ITERS = 2000;

export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error('median of empty array');
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Linear-interpolated percentile, p in [0,100]. */
export function percentile(xs: readonly number[], p: number): number {
  if (xs.length === 0) throw new Error('percentile of empty array');
  const s = [...xs].sort((a, b) => a - b);
  const r = (p / 100) * (s.length - 1);
  const lo = Math.floor(r);
  const hi = Math.ceil(r);
  return s[lo] + (s[hi] - s[lo]) * (r - lo);
}

export function sessionMedians(sessions: SessionFrames): number[] {
  return sessions.map((s) => median(s));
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

/**
 * Difference of session-median medians with a session-level bootstrap 95% CI.
 * Each iteration resamples whole sessions (with replacement) within each arm, then takes the median of
 * the resampled per-session medians.
 */
export function diffOfMedians(
  base: SessionFrames,
  cand: SessionFrames,
  opts: { seed: number; iters?: number },
): DiffResult {
  if (base.length === 0 || cand.length === 0) throw new Error('diffOfMedians needs at least one session per arm');
  const iters = opts.iters ?? DEFAULT_BOOTSTRAP_ITERS;
  const b = sessionMedians(base);
  const c = sessionMedians(cand);
  const deltaMs = median(c) - median(b);
  const rnd = mulberry32(opts.seed);
  const deltas = new Array<number>(iters);
  for (let i = 0; i < iters; i++) deltas[i] = median(resample(c, rnd)) - median(resample(b, rnd));
  return { deltaMs, ci95: [percentile(deltas, 2.5), percentile(deltas, 97.5)] };
}

/** Noise floor = 95th percentile of |A/A delta| over A/A pairs (each pair's deltaMs). */
export function noiseFloor(aaDeltasMs: readonly number[]): number {
  return percentile(aaDeltasMs.map(Math.abs), 95);
}

export function verdict(v: VerdictInput): Verdict {
  if (v.comparable === false) return 'not-comparable';
  if (v.pixels && v.pixels.diffPct > v.pixels.aaFloorPct) return 'pixels-changed';
  const [lo, hi] = v.ci95;
  const ciExcludesZero = lo > 0 || hi < 0;
  if (!ciExcludesZero || Math.abs(v.deltaMs) <= v.noiseFloorMs) return 'neutral';
  return v.deltaMs < 0 ? 'improved' : 'regressed';
}

/** Convenience: diff, floor and verdict in one call, in the shape perf-ab result JSON stores. */
export function compareArms(
  base: SessionFrames,
  cand: SessionFrames,
  noiseFloorMs: number,
  opts: { seed: number; iters?: number; pixels?: PixelEvidence; comparable?: boolean },
): StatResult {
  const d = diffOfMedians(base, cand, opts);
  return { ...d, noiseFloorMs, verdict: verdict({ ...d, noiseFloorMs, pixels: opts.pixels, comparable: opts.comparable }) };
}
