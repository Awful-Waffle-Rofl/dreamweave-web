/**
 * Per-pass GPU time on the acgl2 frame, tool side (U0b): the records the page's `__ac.acgl2.gpuPass` hands back, their statistics, and the arithmetic of the validation checks.
 * Pure: no browser, no I/O (tests/verify-gpu-pass-lib.ts pins it).
 *
 * A record is one frame: `ms` per pass name (a PASSES frame), or `frameMs` (a FRAME frame: one TIME_ELAPSED query across the whole frame, the reference the per-pass sum is checked against).
 * Time is GPU time the driver reports for the commands between a query's begin and end. A pass that was not timed in a frame is absent from `ms`, never 0, and the statistics below say how many
 * frames carry each pass (`n`).
 */
import { median, percentile } from './gfx-ab-lib.ts';

/** Two-sided 95% critical value of Student's t, df 1..30 from the table, then the Cornish-Fisher expansion around the normal quantile 1.96. NaN for df < 1. */
export function tCritical975(df: number): number {
  if (!(df >= 1)) return NaN;
  const T = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
  const d = Math.floor(df);
  if (d <= 30) return T[d - 1];
  const z = 1.959963984540054;
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

export interface GpuRec {
  frame: number;
  kind: 'passes' | 'frame';
  ms: Record<string, number>;
  sumMs: number;
  frameMs: number | null;
}

/** The timer's own counters as read after a chunk (a subset of acgl2 `GpuTimerStats`). */
export interface GpuTimerReport { seen: number; frames: number; completed: number; queries: number; disjoint: number; dropped: number; nested: number; abandoned: number; capacity: number; mode: string; available: boolean; why: string; inflight?: number; pool?: number }

/** The records of the measured frames only: frame numbers in (seen0, seen1]. */
export function measuredRecords(records: readonly GpuRec[], seen0: number, seen1: number): GpuRec[] {
  return records.filter((r) => r.frame > seen0 && r.frame <= seen1);
}

/** The canonical order of pass names in a report: the frame's own order, post stages after the resolve in the chain's order, anything unknown last by name. */
const PASS_ORDER = ['shadow', 'sky0', 'opaque', 'sky1', 'alpha', 'post.resolve'];
export function orderPasses(names: Iterable<string>): string[] {
  const set = [...new Set(names)];
  const rank = (n: string): number => { const i = PASS_ORDER.indexOf(n); return i >= 0 ? i : n === 'post.composite' ? 1000 : n === 'markers' ? 1001 : n.startsWith('post.') ? 100 : 2000; };
  return set.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

export interface SeriesStat { n: number; median: number; p95: number; mean: number }

export function seriesStat(v: readonly number[]): SeriesStat {
  if (v.length === 0) return { n: 0, median: NaN, p95: NaN, mean: NaN };
  return { n: v.length, median: median([...v]) ?? NaN, p95: percentile([...v], 95) ?? NaN, mean: v.reduce((a, b) => a + b, 0) / v.length };
}

export interface PassTable {
  /** PASSES frames behind the table. */
  frames: number;
  /** Per pass, over the frames that carry it. */
  passes: Record<string, SeriesStat>;
  /** The per-frame sum of the timed passes. */
  sum: SeriesStat;
  /** The whole-frame readings of the FRAME frames (not part of a PASSES table: empty there). */
  frame: SeriesStat;
  frameFrames: number;
}

/** The per-pass table of a set of records: PASSES frames give the pass series and the sum, FRAME frames the whole-frame series. */
export function passTable(records: readonly GpuRec[]): PassTable {
  const passesFrames = records.filter((r) => r.kind === 'passes');
  const frameFrames = records.filter((r) => r.kind === 'frame' && r.frameMs !== null);
  const names = orderPasses(passesFrames.flatMap((r) => Object.keys(r.ms)));
  const passes: Record<string, SeriesStat> = {};
  for (const n of names) passes[n] = seriesStat(passesFrames.filter((r) => n in r.ms).map((r) => r.ms[n]));
  return { frames: passesFrames.length, passes, sum: seriesStat(passesFrames.map((r) => r.sumMs)), frame: seriesStat(frameFrames.map((r) => r.frameMs as number)), frameFrames: frameFrames.length };
}

/** Paired comparison of one number per rep between two arms (b minus a): the mean, the 95% half width (Student t), the reps behind it. */
export interface PairedStat { mean: number; half: number; reps: number }
export function paired(a: readonly number[], b: readonly number[]): PairedStat {
  const n = Math.min(a.length, b.length);
  if (n < 2) return { mean: n === 1 ? b[0] - a[0] : NaN, half: NaN, reps: n };
  const d = Array.from({ length: n }, (_, i) => b[i] - a[i]);
  const mean = d.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(d.reduce((x, y) => x + (y - mean) * (y - mean), 0) / (n - 1));
  return { mean, half: tCritical975(n - 1) * sd / Math.sqrt(n), reps: n };
}

/** The mean of a chunk's per-frame values of one pass (NaN when the chunk has none). */
export function chunkMean(records: readonly GpuRec[], pass: string | 'sum' | 'frame'): number {
  const v = pass === 'sum' ? records.filter((r) => r.kind === 'passes').map((r) => r.sumMs) : pass === 'frame' ? records.filter((r) => r.kind === 'frame' && r.frameMs !== null).map((r) => r.frameMs as number) : records.filter((r) => r.kind === 'passes' && pass in r.ms).map((r) => r.ms[pass]);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
}

/**
 * The smallest positive step between two distinct readings in a set: the timer's resolution as it shows in the data (a driver or browser that rounds a result to 0.1 ms or 1 ms shows it as a step
 * that size). Null when fewer than two distinct values. A resolution above the number being measured means the number is not trustworthy.
 */
export function observedStepMs(values: readonly number[]): number | null {
  const u = [...new Set(values.map((v) => Math.round(v * 1e6) / 1e6))].sort((a, b) => a - b);
  let best: number | null = null;
  for (let i = 1; i < u.length; i++) { const d = u[i] - u[i - 1]; if (d > 1e-6 && (best === null || d < best)) best = d; }
  return best;
}

export interface FlatCheck { flat: boolean; distinct: number; note: string }
/** Whether a series sits on one value (the old timer's 12.7 ms artifact read a flat 12.7-12.9 ms on two different GPUs): few distinct values at 0.05 ms rounding, or a spread under 2% of the median. */
export function flatCheck(values: readonly number[]): FlatCheck {
  if (values.length < 20) return { flat: false, distinct: new Set(values).size, note: 'fewer than 20 readings: not judged' };
  const distinct = new Set(values.map((v) => Math.round(v / 0.05))).size;
  const med = median([...values]) ?? 0;
  const lo = percentile([...values], 5) ?? 0, hi = percentile([...values], 95) ?? 0;
  const flat = distinct <= 3 || (med > 0 && (hi - lo) / med < 0.02);
  return { flat, distinct, note: `${distinct} distinct values at 0.05 ms, p5 ${lo.toFixed(2)} p95 ${hi.toFixed(2)} ms` };
}

/** The page's drawing buffer was not the size the run asked for: the run stops (exit 3), it is never measured at another resolution. */
export class BufferSizeError extends Error {}

/** "x.xx" or "n/a". */
export const fmt = (v: number, d = 2): string => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');
