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
 *  2. The same window function is run with an empty body (the control for the probe itself). After the warm-up, a block of empty windows gives
 *     `noiseFloor`: their spread (max - min, divided by `frames`), in bytes per frame; a reading at or under the floor is "nothing found". Then every body window is followed by an empty window and the reading is the PAIR's
 *     difference, because what the probe's own two reads cost changes as the window function is compiled (a baseline taken once, before the warm-up
 *     ended, left readings about 930 B per window too low under CI load).
 *  3. `bytesPerFrame` is the MEAN over the clean windows (total bytes / total frames), so an allocation that happens only every N frames (a pool grow, a
 *     list resize) shows up in proportion: 16 KB every 5000 frames read 0.000 as a MEDIAN and 3.3 B/frame as the mean. `medianBytesPerFrame` (the typical
 *     window; a periodic allocation is invisible in it) and `maxBytesPerFrame` (the worst window) are reported beside it, and `windows` lists every clean
 *     reading. A path with a refresh period P needs `frames >= 2P` for every window to contain one.
 *     Warm-up is adaptive: at least `warmup` frames (default 20000), then windows until three consecutive ones agree within the early empty windows'
 *     spread + 0.5 B/frame (capped at `warmupCap` frames, after which the readings are taken anyway and read HIGH, never falsely low). Three agreeing windows
 *     ABOVE zero may be unoptimised code whose compile is still queued on a loaded machine, so the warm-up then sleeps 5 ms and looks again, up to 12 times
 *     (`settleRounds`); a plateau that survives that is the body's own and is measured, so a steady allocator still reads what it allocates.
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
  /** The median of the empty windows paired with the body windows, bytes per WINDOW (the probe's own two reads; each pair subtracts its own). */
  emptyMedian: number;
  /** Every clean window's bytes per frame, in order, its paired empty window subtracted: a falling sequence means the warm-up was too short. */
  windows: number[];
  /** Windows (body-and-empty pairs) thrown away because a GC ran inside them. */
  dirty: number;
  /** Sleep-then-window rounds the warm-up spent on a plateau above zero: 0 for a body that reads zero at once, all of them (12) for a steady allocator. */
  settleRounds: number;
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
 * The empty-body control: one function for the life of the process. Empty windows go through `runWindow` like body windows, never through a copy of it: what
 * the probe's own two reads cost depends on how the window function itself is compiled, and an identical copy used for the empty windows read 928 B per window
 * below the body windows' function on every run (sim 2026-12-17, verify-anim-quantum-alloc: median 2.320 B/frame at 400 frames, normal and loaded).
 */
const nothing = (): void => { /* the control's body */ };

/** Sleep-then-window rounds the warm-up spends on a plateau above zero before measuring it as the body's own reading. */
const SETTLE_ROUNDS = 12;
const SETTLE_SLEEP_MS = 5;
/** Most sleep-then-empty-window rounds spent waiting for two equal empty windows before the noise-floor block. */
const QUIET_ROUNDS = 12;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
/** Block this thread for `ms` without spinning, so a background compile thread gets the core. */
function sleepMs(ms: number): void { Atomics.wait(sleepCell, 0, 0, ms); }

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
  // 1. The probe's own warm-up: empty windows, whose spread sets how closely warm-up windows must agree.
  const early: number[] = [];
  for (let i = 0; i < 8 + want; i++) {
    const w = runWindow(nothing, frames, gcNow, prof);
    if (w.gcs === 0 && i >= 3) early.push(w.bytes); // the first three windows pay the probe's own first-call costs
  }
  const earlyFloor = early.length ? (Math.max(...early) - Math.min(...early)) / frames : NaN;
  const agree = (Number.isNaN(earlyFloor) ? 0 : earlyFloor) + 0.5;
  // 2. The body's warm-up: windows until three consecutive clean ones agree (unoptimised code boxes doubles, so readings fall until the compile lands).
  for (let i = 0; i < (opts.warmup ?? 20_000); i++) step();
  const recent: number[] = [];
  let settleLeft = SETTLE_ROUNDS;
  let settleRounds = 0;
  for (let spent = 0; spent < warmupCap; spent += frames) {
    const w = runWindow(step, frames, gcNow, prof);
    if (w.gcs !== 0) { recent.length = 0; continue; }
    recent.push(w.bytes);
    if (recent.length > 3) recent.shift();
    if (recent.length < 3 || (Math.max(...recent) - Math.min(...recent)) / frames > agree) continue;
    // Three windows agreeing at ZERO is converged. Three agreeing ABOVE zero is either a body that allocates, or a plateau of unoptimised code (boxed doubles,
    // 16 B each) whose optimising compile has not landed: that compile runs on another thread, so on a loaded machine the warm-up calls and three windows can all
    // finish before it does, and the plateau was read as the answer (CI 2026-12-17: skyDetailTargets 32 B in 6 of 15 windows, 0 B on a quiet machine; the same
    // plateau reproduced on sim under 3x CPU oversubscription with no other test file running). Sleeping hands the core to the compiler, which spinning does not.
    // "Zero" is judged against a fresh empty window, not the early ones: the probe's own two reads cost a different number of bytes once its code has tiered up.
    const e = runWindow(nothing, frames, gcNow, prof);
    const plateau = e.gcs === 0 ? (Math.min(...recent) - e.bytes) / frames : Infinity;
    if (plateau <= agree || settleLeft-- <= 0) break;
    sleepMs(SETTLE_SLEEP_MS);
    settleRounds++;
  }
  // 3. The noise floor: a contiguous block of empty windows AFTER the warm-up and settle, under the conditions the measurement runs in. It starts once two empty
  // windows in a row read the same, after a sleep: under CPU load an empty window now and then read 2-3.5 KB high (sim 2026-12-17, 3x oversubscribed: a floor of
  // 1.768 B/frame from one window of 15, 1 run in 6, with the mean, median and max of the body windows all at 0), which fits a compile queued by the warm-up landing
  // on this thread inside that window [not confirmed]. The wait is bounded (QUIET_ROUNDS); the block is taken either way, so this can only ever delay it.
  let prevEmpty = NaN;
  for (let q = 0; q < QUIET_ROUNDS; q++) {
    sleepMs(SETTLE_SLEEP_MS);
    const e = runWindow(nothing, frames, gcNow, prof);
    if (e.gcs === 0 && e.bytes === prevEmpty) break;
    prevEmpty = e.gcs === 0 ? e.bytes : NaN;
  }
  const floorEmpty: number[] = [];
  for (let i = 0; i < want; i++) {
    const w = runWindow(nothing, frames, gcNow, prof);
    if (w.gcs === 0) floorEmpty.push(w.bytes);
  }
  const noiseFloor = floorEmpty.length ? (Math.max(...floorEmpty) - Math.min(...floorEmpty)) / frames : NaN;
  // 4. The measurement: each body window is followed by an empty window and the pair's difference is the reading, so the probe's own read cost is subtracted
  // as it is at that moment. A baseline taken once, before the settle, sat about 930 B per window above the body windows measured after it (CI 2026-12-17,
  // verify-acgl2-world-capacity -1.841 B/frame and verify-anim-quantum-alloc -1.856). A pair where either window ran a GC is thrown away.
  const clean: number[] = [];
  const pairEmpty: number[] = [];
  let dirty = 0;
  while (clean.length < want && dirty < maxDirty) {
    const w = runWindow(step, frames, gcNow, prof);
    const e = runWindow(nothing, frames, gcNow, prof);
    if (w.gcs === 0 && e.gcs === 0) { clean.push((w.bytes - e.bytes) / frames); pairEmpty.push(e.bytes); } else dirty++;
  }
  if (clean.length < want && !opts.allowIncomplete) {
    throw new Error(`allocPerFrame: only ${clean.length} of ${want} windows were free of a GC (${dirty} discarded, ${frames} frames each, node ${process.version} V8 ${process.versions.v8}): the body allocates more than a window can hold; lower \`frames\``);
  }
  const mean = clean.length ? clean.reduce((a, b) => a + b, 0) / clean.length : NaN;
  return { bytesPerFrame: mean, medianBytesPerFrame: median(clean), maxBytesPerFrame: clean.length ? Math.max(...clean) : NaN, noiseFloor, emptyMedian: median(pairEmpty), windows: clean, dirty, settleRounds, frames };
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
  return `${r.bytesPerFrame.toFixed(3)} B/frame mean (median ${r.medianBytesPerFrame.toFixed(3)}, max ${r.maxBytesPerFrame.toFixed(3)}, floor ${r.noiseFloor.toFixed(3)}, ${r.windows.length} clean windows of ${r.frames}, ${r.dirty} dirty, ${r.settleRounds} settle rounds) on node ${process.version} V8 ${process.versions.v8}`;
}
