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
 *  3. `bytesPerFrame` is the MEAN over the clean windows (total bytes / total frames), so an allocation that happens only every N frames (a pool grow, a
 *     list resize) shows up in proportion: 16 KB every 5000 frames read 0.000 as a MEDIAN and 3.3 B/frame as the mean. `medianBytesPerFrame` (the typical
 *     window; a periodic allocation is invisible in it) and `maxBytesPerFrame` (the worst window) are reported beside it, and `windows` lists every clean
 *     reading. A path with a refresh period P needs `frames >= 2P` for every window to contain one.
 *     Warm-up is adaptive: at least `warmup` frames (default 20000), then windows until three consecutive ones agree within `noiseFloor + 0.5` B/frame
 *     (capped at `warmupCap` frames, after which the readings are taken anyway and read HIGH, never falsely low).
 *     A body that scavenges in every window cannot be measured at that window size: `allocPerFrame` THROWS (lower `frames`, or pass `allowIncomplete`), it
 *     never returns NaN or a partial reading.
 *  4. `positiveControl()` runs a body that allocates one Float64Array(4) per frame (measured 233 B each) through the same machinery. A test asserting
 *     "allocates nothing" asserts the control reads far above its limit in the SAME test, so a probe that has gone blind fails instead of passing.
 *
 * What it does not fix: a probe run inside a long-lived vitest worker shares V8's feedback with every file that ran before it, so a step that sees
 * many object shapes can allocate where the same step in a fresh process does not (verify-acgl2-options-alloc.ts measured 32 B/frame in the shared
 * worker against ~0 in a fresh one). For that, run the step in a fresh process (`tsx`), as the measurement scripts in the acgl2 PRs do; the numbers
 * here are the same units.
 *
 * What it cannot see: it reads V8's NEW SPACE only. Typed-array backing stores above a small inline size, large objects and external memory are not in it
 * (a per-frame `new Float64Array(20000)`, 160 KB of backing store, reads about 184 B/frame, the same as `new Float64Array(64)`: only the wrapper object counts),
 * so a byte budget written against this probe under-counts them. Read a per-frame typed-array construction as "allocates", never as "allocates N bytes".
 * Failure messages (`describeAlloc`) carry the node and V8 version: the CI gate and the sim queue run different node majors, and a rule that flips with the
 * V8 version is the tripwire these tests exist to be, so they are not version-gated.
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
  /** Minimum calls of `step` before the first window, for the JIT (default 20000); adaptive warm-up continues past it until three windows agree. */
  warmup?: number;
  /** Most frames the adaptive warm-up may add beyond `warmup` (default 200000). */
  warmupCap?: number;
  /** Give up after this many windows have scavenged (default 60). */
  maxDirty?: number;
  /** Return a result with fewer clean windows than asked instead of throwing (the GC-discard self-test only). */
  allowIncomplete?: boolean;
}

export interface AllocResult {
  /** MEAN bytes per frame over the clean windows (total / total frames), empty-body median subtracted (can be slightly negative: read it against `noiseFloor`). Assert zero on this one. */
  bytesPerFrame: number;
  /** The median window: the typical frame. A periodic allocation (one big one every N frames) is invisible here. */
  medianBytesPerFrame: number;
  /** The worst clean window. */
  maxBytesPerFrame: number;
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

/** Rounds of sleep-then-window the warm-up spends on a plateau above zero before measuring it as the body's own reading. */
const SETTLE_ROUNDS = 12;
const SETTLE_SLEEP_MS = 5;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
/** Block this thread for `ms` without spinning, so a background compile thread gets the core. */
function sleepMs(ms: number): void { Atomics.wait(sleepCell, 0, 0, ms); }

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
  const warmupCap = opts.warmupCap ?? 200_000;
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
  for (let i = 0; i < (opts.warmup ?? 20_000); i++) step();
  // Adaptive warm-up: windows until three consecutive clean ones agree (unoptimised code boxes doubles, so readings fall until the compile lands).
  const agree = (Number.isNaN(noiseFloor) ? 0 : noiseFloor) + 0.5;
  const recent: number[] = [];
  let settleLeft = SETTLE_ROUNDS;
  for (let spent = 0; spent < warmupCap; spent += frames) {
    const w = runWindow(step, frames, gcNow, prof);
    if (w.gcs !== 0) { recent.length = 0; continue; }
    recent.push(w.bytes / frames);
    if (recent.length > 3) recent.shift();
    if (recent.length === 3 && Math.max(...recent) - Math.min(...recent) <= agree) {
      // Three windows agreeing at ZERO is converged. Three agreeing ABOVE zero is either a body that allocates or a plateau of unoptimised code (boxed doubles,
      // 16 B each) whose compile has not landed: the compile runs on another thread, so on a loaded machine the 20000 warm-up calls and the three windows all finish
      // in less wall time than it takes, and the plateau read as the answer (CI 2026-12-17: skyDetailTargets 32 B in 6 of 15 windows, the same body 0 B alone, on a
      // shard whose neighbours changed; the same flake reproduced on other readers under 3x CPU oversubscription with no neighbour file at all). Sleeping hands
      // the CPU to the compiler, which spinning does not; a plateau that survives the sleeps is the body's own and is measured as before.
      if (Math.max(...recent) <= agree || settleLeft-- <= 0) break;
      sleepMs(SETTLE_SLEEP_MS);
    }
  }
  const clean: number[] = [];
  let dirty = 0;
  while (clean.length < want && dirty < maxDirty) {
    const w = runWindow(step, frames, gcNow, prof);
    if (w.gcs === 0) clean.push((w.bytes - emptyMedian) / frames); else dirty++;
  }
  if (clean.length < want && !opts.allowIncomplete) {
    throw new Error(`allocPerFrame: only ${clean.length} of ${want} windows were free of a GC (${dirty} discarded, ${frames} frames each, node ${process.version} V8 ${process.versions.v8}): the body allocates more than a window can hold; lower \`frames\``);
  }
  const mean = clean.length ? clean.reduce((a, b) => a + b, 0) / clean.length : NaN;
  return { bytesPerFrame: mean, medianBytesPerFrame: median(clean), maxBytesPerFrame: clean.length ? Math.max(...clean) : NaN, noiseFloor, emptyMedian, windows: clean, dirty, frames };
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
  return `${r.bytesPerFrame.toFixed(3)} B/frame mean (median ${r.medianBytesPerFrame.toFixed(3)}, max ${r.maxBytesPerFrame.toFixed(3)}, floor ${r.noiseFloor.toFixed(3)}, ${r.windows.length} clean windows of ${r.frames}, ${r.dirty} dirty) on node ${process.version} V8 ${process.versions.v8}`;
}
