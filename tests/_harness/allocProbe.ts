/**
 * The allocation probe for per-frame paths: bytes per frame with an explicit noise floor and a sighted-ness check. Use it instead of youngGrowth.ts
 * (kept for the tests that already use it) for anything new, and for any test that has flaked.
 *
 * Why youngGrowth read unreliably (all measured, node 22 / V8 12.4):
 *  - A scavenge inside a measurement window empties the young generation, so the window reads LOW or NEGATIVE (a Float64Array(4)-per-frame loop read
 *    +466552, +466616, then -1461056 across consecutive 2000-frame windows). youngGrowth tried to survive that by summing only windows that grew, which
 *    is a lower bound that moves with the GC schedule, and the single-reading probes in verify-acgl2-cell-light and -billboard retried "until the
 *    delta is not negative", which still accepts a window that scavenged and then grew again.
 *  - Each reading of `getHeapSpaceStatistics()` allocates its own result: a constant 2496 B between two reads (2272 B the first time), not the "2.5 KB to
 *    50 KB" some reports gave; a window that appears to cost 10-50 KB contained a scavenge or a tier-up compile.
 *
 * How this works:
 *  1. Each window runs `frames` calls of `step` between two reads of the young generation's used size, wrapped in a `v8.GCProfiler` start/stop. The
 *     profiler reports synchronously how many GCs ran inside the window (measured: 0 for a quiet window, 4 for a 40000-frame Float64Array loop), so a
 *     window that scavenged is DISCARDED and re-run, never averaged in. A minor GC (`gc({type:'minor'})`, enabled through `--expose-gc` set at runtime)
 *     runs before each window so the young generation starts nearly empty and a window of a few thousand frames fits without a scavenge.
 *  2. The same window shape is run with an empty body (the control for the probe itself): its median is subtracted, and the spread of the empty
 *     windows (max - min, divided by `frames`) is reported as `noiseFloor`, in bytes per frame. A reading at or under the floor is "nothing found".
 *  3. The result is the MEDIAN over the clean windows, so a stray tier-up compile in one window cannot move it. `windows` lists every clean reading
 *     so a warm-up that is still going (readings that fall window by window) is visible instead of averaged away.
 *  4. `positiveControl()` runs a body that allocates one Float64Array(4) per frame (measured 233 B each) through the same machinery. A test asserting
 *     "allocates nothing" asserts the control reads far above its limit in the SAME test, so a probe that has gone blind fails instead of passing.
 *
 * What it does not fix: a probe run inside a long-lived vitest worker shares V8's feedback with every file that ran before it, so a step that sees
 * many object shapes can allocate where the same step in a fresh process does not (verify-acgl2-options-alloc.ts measured 32 B/frame in the shared
 * worker against ~0 in a fresh one). For that, run the step in a fresh process (`tsx`), as the measurement scripts in the acgl2 PRs do; the numbers
 * here are the same units.
 *
 * Heap-number boxing is part of what it sees: a double that leaves an inlined function is a 16 B HeapNumber, which is the usual cause of a
 * "16 B per frame" reading (README "Allocation rules" in packages/acgl2).
 */
import * as v8 from 'node:v8';
import * as vm from 'node:vm';

const young = (): number => {
  const spaces = v8.getHeapSpaceStatistics();
  for (let i = 0; i < spaces.length; i++) if (spaces[i].space_name === 'new_space') return spaces[i].space_used_size;
  return -1;
};

let minorGc: (() => void) | null | undefined;
/** A minor-GC function, or null when `--expose-gc` cannot be turned on at runtime. */
function getMinorGc(): (() => void) | null {
  if (minorGc !== undefined) return minorGc;
  try {
    v8.setFlagsFromString('--expose-gc');
    const g = vm.runInNewContext('gc') as (o?: { type: 'minor' | 'major' }) => void;
    minorGc = (): void => g({ type: 'minor' });
  } catch { minorGc = null; }
  return minorGc;
}

export interface AllocOptions {
  /** Calls of `step` per window (default 2000). Raise it to see a sub-byte allocation: the floor is `noiseFloor` = spread / frames. */
  frames?: number;
  /** Clean windows wanted (default 15). */
  windows?: number;
  /** Calls of `step` before the first window, for the JIT (default 30000). */
  warmup?: number;
  /** Give up after this many windows have scavenged (default 60); the result then has fewer clean windows than asked. */
  maxDirty?: number;
}

export interface AllocResult {
  /** Median bytes per frame over the clean windows, empty-body median subtracted (can be slightly negative: read it against `noiseFloor`). */
  bytesPerFrame: number;
  /** Bytes per frame the empty-body control moves between windows (spread / frames): readings at or under this are "nothing found". */
  noiseFloor: number;
  /** The empty-body control's median, bytes per WINDOW (the probe's own two reads; subtracted from every window). */
  emptyMedian: number;
  /** Every clean window's bytes per frame, in order, empty median subtracted: a falling sequence means the warm-up was too short. */
  windows: number[];
  /** Windows thrown away because a GC ran inside them. */
  dirty: number;
  frames: number;
}

function median(a: number[]): number {
  const s = a.slice().sort((x, y) => x - y);
  const n = s.length;
  return n === 0 ? NaN : (n & 1 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2);
}

/** One window: `frames` calls of `step` between two young-generation reads, plus the number of GCs that ran inside it. */
function runWindow(step: () => void, frames: number, gcNow: (() => void) | null, prof: v8.GCProfiler): { bytes: number; gcs: number } {
  if (gcNow) gcNow();
  prof.start();
  const a = young();
  for (let i = 0; i < frames; i++) step();
  const b = young();
  const r = prof.stop();
  return { bytes: b - a, gcs: r ? r.statistics.length : 0 };
}

/**
 * Bytes per frame that `step` allocates in the young generation, with the empty-body noise floor. `step` is one frame of the path under test and must
 * not allocate through the test harness itself (a quiet fake GL: `fake.setQuiet(true)`).
 */
export function allocPerFrame(step: () => void, opts: AllocOptions = {}): AllocResult {
  const frames = opts.frames ?? 2000;
  const want = opts.windows ?? 15;
  const maxDirty = opts.maxDirty ?? 60;
  const gcNow = getMinorGc();
  const prof = new v8.GCProfiler();
  const nothing = (): void => { /* the control's body */ };
  const rawEmpty: number[] = [];
  for (let i = 0; i < 8 + want; i++) {
    const w = runWindow(nothing, frames, gcNow, prof);
    if (w.gcs === 0 && i >= 3) rawEmpty.push(w.bytes); // the first three windows pay the probe's own first-call costs
  }
  const emptyMedian = median(rawEmpty);
  const noiseFloor = rawEmpty.length ? (Math.max(...rawEmpty) - Math.min(...rawEmpty)) / frames : NaN;
  for (let i = 0; i < (opts.warmup ?? 30_000); i++) step();
  const clean: number[] = [];
  let dirty = 0;
  while (clean.length < want && dirty < maxDirty) {
    const w = runWindow(step, frames, gcNow, prof);
    if (w.gcs === 0) clean.push((w.bytes - emptyMedian) / frames); else dirty++;
  }
  return { bytesPerFrame: median(clean), noiseFloor, emptyMedian, windows: clean, dirty, frames };
}

/** The positive control: one Float64Array(4) per frame, through the same machinery. Measured 233 B per frame on node 22. */
export function positiveControl(opts: AllocOptions = {}): AllocResult {
  let keep: Float64Array | null = null;
  const r = allocPerFrame(() => { keep = new Float64Array(4); }, opts);
  void keep;
  return r;
}

/** Minimum bytes per frame the positive control must read for the probe to count as sighted. */
export const CONTROL_MIN_BYTES_PER_FRAME = 100;

/** A one-line description of a result for assertion messages. */
export function describeAlloc(r: AllocResult): string {
  return `${r.bytesPerFrame.toFixed(3)} B/frame (floor ${r.noiseFloor.toFixed(3)}, ${r.windows.length} clean windows of ${r.frames}, ${r.dirty} dirty)`;
}
