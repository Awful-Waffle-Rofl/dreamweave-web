/**
 * perf-ablate's pure and page-driving parts (the CLI is tools/perf-ablate.ts): the slice schedule, running slices against a page, and turning the
 * recorded slices into per-ablation rows. Every median, CI, noise floor and verdict comes from tools/lib/perf-stats.ts; this file computes none.
 *
 * Design (plan section 3, PR4): ablations run inside ONE session as interleaved slices of a standing-still character. A cycle is
 *
 *     B A1 B A2 B ... B Am B        (B = a base slice, Ai = ablation i, order rotated one place per cycle)
 *
 * so every ablation slice has a base slice directly before it (its comparison unit), and the trailing B of a cycle next to the leading B of the next
 * is a literal base/base pair. `cycles` cycles give `cycles` units per arm. The unit of replication is the SLICE (frames inside one are
 * autocorrelated), the same role a session plays in perf-ab: perf-stats resamples whole slices.
 *
 * Primary metric: per-frame WORK time, the sum of the frame's FRAME_PHASES ms (frameStep total), plus each phase and render.matrix / render.submit.
 * The rAF interval is not a metric here: medians of vsync-quantised intervals are blind to sub-16.7 ms effects.
 *
 * Scope of the statistics (F9): the CI and the floor cover SLICE-TO-SLICE variation inside ONE session. They say nothing about run-to-run or
 * session-to-session variation (GPU clocks, background load, a different spawn population); a claim across sessions belongs to perf-ab.
 *
 * Noise floor: each base slice is a unit; 2*cycles or more of them exist (cycles * (m + 1)). The floor is the p95 of |delta| over FLOOR_PAIRS random
 * splits of the base slices into two disjoint arms of `cycles` slices (perf-stats noiseFloor at sessionsPerArm = cycles). The real comparison arms are
 * ADJACENT slices, so a random split sees more drift than they do: the floor is conservative, never optimistic.
 */
import { FRAME_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import {
  type NoiseFloor, type StatResult, type Verdict,
  DEFAULT_MIN_AA_PAIRS, MIN_BOOTSTRAP_ITERS, MIN_SESSIONS_PER_ARM, compareArms, diffOfMedians, median, mulberry32, noiseFloor, sessionMedians,
} from './perf-stats.ts';
import {
  type FrameRecorderOptions, type FrameRecording, type RecordedFrame, costOf, gpuSplitSummary, gpuSummary, installFrameRecorderTask, meanCost, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask,
} from './perf-frame-recorder.ts';
import { type Ablation, type ControlJudgement, type PageMeter, type RestoreCheck, type SceneFingerprint, diffFingerprints, fingerprintTask, judgeControl, restoreCheck } from './ablations.ts';
import type { PerfPage } from './perf-scenario.ts';

export const ABLATE_SCHEMA = 1;
/** Random base/base splits behind each noise floor (perf-stats needs at least 20). */
export const FLOOR_PAIRS = 40;
/** Metric keys: the primary `work`, every frame phase, and the render split. All ms. */
export const METRIC_KEYS: readonly string[] = ['work', ...FRAME_PHASES, 'render.matrix', 'render.submit'];
export const PRIMARY_METRIC = 'work';

export interface SliceStep {
  index: number;
  cycle: number;
  kind: 'base' | 'ablation';
  ablation?: string;
}

/** The slice schedule: `cycles` cycles of B A B A ... B, ablation order rotated one place per cycle (counterbalances position in the cycle). */
export function buildSchedule(names: readonly string[], cycles: number): SliceStep[] {
  if (names.length === 0) throw new Error('buildSchedule: no ablations');
  if (new Set(names).size !== names.length) throw new Error('buildSchedule: duplicate ablation names');
  if (!Number.isInteger(cycles) || cycles < 1) throw new Error(`buildSchedule: cycles must be a positive integer, got ${cycles}`);
  const out: SliceStep[] = [];
  const push = (s: Omit<SliceStep, 'index'>): void => { out.push({ ...s, index: out.length }); };
  for (let c = 0; c < cycles; c++) {
    const r = c % names.length;
    const order = [...names.slice(r), ...names.slice(0, r)];
    for (const a of order) { push({ cycle: c, kind: 'base' }); push({ cycle: c, kind: 'ablation', ablation: a }); }
    push({ cycle: c, kind: 'base' });
  }
  return out;
}

export interface SliceRecord {
  step: SliceStep;
  frames: RecordedFrame[];
  /** The recorder's once-per-read counts (server objects, contentSize): context only. */
  context: Record<string, unknown>;
  /** Control observations: a base slice observes every listed ablation's quantity, an ablation slice its own. */
  observations: Record<string, number>;
  applyInfo?: unknown;
  revertInfo?: unknown;
  /** Whole-slice page meter readings by meter name (an ablation's `meter`, or one the caller asked for in RunOptions.meters). Absent when the run has no meter. */
  meters?: Record<string, Record<string, unknown> | null>;
  /** What RunOptions.sliceProbe answered at the end of the slice (perf-ablate's combat engagement read). Absent without a probe. */
  probe?: unknown;
  /** Touched nodes and patched handles, before apply against after revert: a mismatch refuses the row. */
  restore: RestoreCheck;
  /** Every scene node that differs between before-apply and after-revert (tolerant of nodes that came or went). INFORMATIONAL: never refuses. */
  sceneDiff: string[];
}

/** A run that stopped mid-schedule: the active ablation was reverted first, the slices recorded so far ride along. */
export class ScheduleError extends Error {
  constructor(message: string, readonly records: SliceRecord[], readonly slice: number, readonly cause: unknown) { super(message); this.name = 'ScheduleError'; }
}

export interface RunOptions {
  sliceMs: number;
  settleMs: number;
  /** Ignore scene nodes that appeared or vanished (a live scene does that by itself); handles and shared nodes are still compared. */
  tolerantFingerprint: boolean;
  /** Page meters to run over every slice besides the ones the ablations carry (perf-ablate's combat gate reads the chat-append meter in a run that does not ablate chat). */
  meters?: readonly PageMeter[];
  /** A node-side read taken at the end of every slice (after the recorder is read, before the controls): its answer rides in `SliceRecord.probe`. */
  sliceProbe?: (page: PerfPage) => Promise<unknown>;
  /** Recorder options (perf-frame-recorder.ts): the GPU-timer flush discriminators, off by default. */
  recorder?: FrameRecorderOptions;
}

/** The meters a run installs: the ones the caller named and every ablation's own, one per name. */
export function metersFor(ablations: readonly Ablation[], extra: readonly PageMeter[] = []): PageMeter[] {
  const out = new Map<string, PageMeter>();
  for (const m of [...extra, ...ablations.flatMap((a) => (a.meter ? [a.meter] : []))]) if (!out.has(m.name)) out.set(m.name, m);
  return [...out.values()];
}

async function runSlice(page: PerfPage, step: SliceStep, abl: Ablation | undefined, ablations: readonly Ablation[], opts: RunOptions): Promise<SliceRecord> {
  let before: SceneFingerprint | null = null;
  let applyInfo: unknown;
  let appliedAgain: unknown;
  if (abl) {
    before = (await page.evaluate(fingerprintTask())) as SceneFingerprint;
    applyInfo = await page.evaluate(abl.apply);
  }
  await page.waitForTimeout(opts.settleMs);
  if (abl) appliedAgain = await page.evaluate(abl.apply); // spawns during the settle; the second answer lists every touched root
  const meters = metersFor(ablations, opts.meters);
  const installed: PageMeter[] = [];
  let meterReads: Record<string, Record<string, unknown> | null> | undefined;
  try {
    for (const m of meters) { await page.evaluate(m.install); installed.push(m); }
    await page.evaluate(resetFrameRecorderTask());
    await page.waitForTimeout(opts.sliceMs);
  } catch (e) {
    for (const m of installed.reverse()) { try { await page.evaluate(m.read); } catch { /* the meter takes itself off in read; the page may be gone */ } }
    throw e;
  }
  const rec = (await page.evaluate(readFrameRecorderTask())) as FrameRecording | null;
  if (meters.length) {
    meterReads = {};
    // Last installed, first taken off: the wrappers sit on the same prototypes.
    for (const m of [...installed].reverse()) meterReads[m.name] = (await page.evaluate(m.read)) as Record<string, unknown> | null;
  }
  if (!rec) throw new Error('the frame recorder vanished from the page during a slice');
  const probe = opts.sliceProbe ? await opts.sliceProbe(page) : undefined;
  const observations: Record<string, number> = {};
  for (const a of abl ? [abl] : ablations) observations[a.name] = (await page.evaluate(a.control.observe)) as number;
  let revertInfo: unknown;
  let restore: RestoreCheck = { touched: 0, mismatched: [] };
  let sceneDiff: string[] = [];
  if (abl && before) {
    revertInfo = await page.evaluate(abl.revert);
    const after = (await page.evaluate(fingerprintTask())) as SceneFingerprint;
    restore = restoreCheck(before, after, (appliedAgain as { touched?: string[] } | undefined)?.touched ? appliedAgain : applyInfo, revertInfo);
    sceneDiff = diffFingerprints(before, after, { tolerant: opts.tolerantFingerprint });
  }
  return { step, frames: rec.frames, context: rec.context, observations, applyInfo, revertInfo, restore, sceneDiff, ...(meterReads ? { meters: meterReads } : {}), ...(opts.sliceProbe ? { probe } : {}) };
}

/**
 * Run a schedule against a page that already stands in the scenario. Installs the frame recorder (throws without ?diag=1) and always uninstalls it.
 * Each slice: [fingerprint, apply] settle [apply again, for spawns during the settle] reset-recorder wait read-recorder observe [revert, fingerprint].
 */
export async function runSchedule(
  page: PerfPage, schedule: readonly SliceStep[], ablations: readonly Ablation[], opts: RunOptions, log: (s: string) => void = () => {},
): Promise<SliceRecord[]> {
  const byName = new Map(ablations.map((a) => [a.name, a]));
  const out: SliceRecord[] = [];
  await page.evaluate(installFrameRecorderTask(opts.recorder));
  try {
    for (const step of schedule) {
      const abl = step.ablation ? byName.get(step.ablation) : undefined;
      if (step.kind === 'ablation' && !abl) throw new Error(`schedule names an ablation that is not in the catalog run: ${step.ablation}`);
      try {
        out.push(await runSlice(page, step, abl, ablations, opts));
        const r = out[out.length - 1];
        log(`slice ${step.index + 1}/${schedule.length} ${step.kind === 'base' ? 'base' : step.ablation} frames ${r.frames.length}`);
      } catch (e) {
        // Whatever threw, the active ablation must not be left in force on the page.
        if (abl) { try { await page.evaluate(abl.revert); } catch { /* the page may be gone; nothing more to do */ } }
        throw new ScheduleError(`slice ${step.index} (${step.kind === 'base' ? 'base' : step.ablation}) failed: ${(e as Error).message}`, out, step.index, e);
      }
    }
  } finally {
    try { await page.evaluate(uninstallFrameRecorderTask()); } catch { /* the page may be gone */ }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Analysis

/** One metric's per-frame series for a slice: `work` is the frame's phases summed (frameStep total); anything else is that cost key. */
export function metricSeries(frames: readonly RecordedFrame[], key: string): number[] {
  return frames.map((f) => {
    const c = costOf(f);
    if (key !== 'work') {
      if (!(key in c)) throw new Error(`a recorded frame has no cost key '${key}'`);
      return c[key];
    }
    let w = 0;
    for (const p of FRAME_PHASES) w += c[p] ?? 0;
    return w;
  });
}

function shuffled(n: number, rnd: () => number): number[] {
  const idx = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
  return idx;
}

function binom(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  let r = 1n;
  for (let i = 1; i <= k; i++) r = (r * BigInt(n - k + i)) / BigInt(i);
  return r;
}

/** How many DISTINCT ways there are to split `base` base slices into two unordered arms of `arm` slices each (the floor's sample space), capped at MAX_SAFE_INTEGER. */
export function distinctSplits(base: number, arm: number): number {
  if (!Number.isInteger(base) || !Number.isInteger(arm) || arm < 1 || base < 2 * arm) return 0;
  const n = (binom(base, arm) * binom(base - arm, arm)) / 2n;
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n);
}

/** Base slices a schedule of `cycles` cycles of `ablations` ablations records: each cycle has one more base slice than ablation slices. */
export function baseSlicesIn(cycles: number, ablations: number): number {
  return cycles * (ablations + 1);
}

/** Throws unless the floor for this run could be built from at least DEFAULT_MIN_AA_PAIRS distinct base splits. Call it BEFORE a live run: it is a property of the plan. */
export function assertFloorSupport(cycles: number, ablations: number): void {
  const n = distinctSplits(baseSlicesIn(cycles, ablations), cycles);
  if (n < DEFAULT_MIN_AA_PAIRS) {
    throw new Error(`${cycles} slices per arm with ${ablations} ablation(s) records ${baseSlicesIn(cycles, ablations)} base slices, which allow only ${n} distinct base/base splits for the noise floor (need at least ${DEFAULT_MIN_AA_PAIRS}): raise --slices or ablate more kinds`);
  }
}

/**
 * The base/base noise floor of one metric: `arm` = slices per arm. Samples up to FLOOR_PAIRS DISTINCT splits of the base slices into two disjoint arms
 * (a repeat of a split adds nothing); refuses when fewer than DEFAULT_MIN_AA_PAIRS distinct splits exist or were found.
 */
export function floorOf(baseSeries: readonly number[][], arm: number, seed: number): NoiseFloor {
  if (baseSeries.length < 2 * arm) throw new Error(`noise floor needs at least ${2 * arm} base slices for arms of ${arm}, got ${baseSeries.length}`);
  const space = distinctSplits(baseSeries.length, arm);
  if (space < DEFAULT_MIN_AA_PAIRS) throw new Error(`noise floor: only ${space} distinct base/base splits exist for ${baseSeries.length} base slices in arms of ${arm} (need at least ${DEFAULT_MIN_AA_PAIRS})`);
  const want = Math.min(FLOOR_PAIRS, space);
  const rnd = mulberry32(seed);
  const seen = new Set<string>();
  const deltas: number[] = [];
  for (let attempt = 0; deltas.length < want && attempt < want * 200; attempt++) {
    const idx = shuffled(baseSeries.length, rnd);
    const a = idx.slice(0, arm).sort((x, y) => x - y);
    const b = idx.slice(arm, 2 * arm).sort((x, y) => x - y);
    const key = a[0] < b[0] ? `${a.join(',')}|${b.join(',')}` : `${b.join(',')}|${a.join(',')}`; // unordered: arms are exchangeable
    if (seen.has(key)) continue;
    seen.add(key);
    deltas.push(diffOfMedians(a.map((i) => baseSeries[i] as number[]), b.map((i) => baseSeries[i] as number[]), { seed: seed + deltas.length + 1, iters: MIN_BOOTSTRAP_ITERS }).deltaMs);
  }
  if (deltas.length < DEFAULT_MIN_AA_PAIRS) throw new Error(`noise floor: found only ${deltas.length} distinct base/base splits (need at least ${DEFAULT_MIN_AA_PAIRS})`);
  return noiseFloor(deltas, { sessionsPerArm: arm });
}

export interface MetricRow {
  /** ablated minus base, ms per frame: NEGATIVE means the ablated work cost that much. */
  deltaMs: number;
  ci95: [number, number];
  floorMs: number;
  lowPower: boolean;
  /** perf-stats verdict with the ablated arm as the "candidate": 'improved' = the ablated frames are faster by more than the floor. */
  verdict: Verdict;
}

export type Attribution = 'costly' | 'raises-cost' | 'below-floor';

export interface AblationRow {
  refused: boolean;
  /** Why the row was refused (failed control, revert did not restore, no slices). */
  reason?: string;
  /** The refusal is the vacuous control only (the base quantity was 0: nothing to remove at this place). It is data about the place, so it does not make the session exit 3; every other refusal does. */
  vacuous?: true;
  control: ControlJudgement & { quantity: string; base: number[]; ablated: number[] };
  /** Touched nodes (largest per slice) and the differences on them and on the patched handles across every ablation slice: a mismatch refuses the row. */
  restore: RestoreCheck;
  /** Keys the real call added to a temporary map and revert merged back (objects.anim.remote): above 0 refuses the row, the run was biased. */
  mergedKeys: number;
  /** The game replaced a stubbed property mid-slice, so revert left the game's value alone: refuses the row. */
  replacedByGame: boolean;
  /** Whole-scene node differences before apply against after revert, across the ablation slices. INFORMATIONAL: never refuses. */
  sceneDiff: string[];
  slices: number;
  /** Primary metric (work), present unless refused. */
  work?: MetricRow;
  /** Every other metric: phases and the render split. */
  phases?: Record<string, MetricRow>;
  attribution?: Attribution;
  /** Counts and apply info: context only, never cost. */
  context: Record<string, unknown>;
  /** Present for an ablation that carries a page meter (a cost outside the frame loop): the meter and interval readings of the base arm beside the ablated arm. Not part of `work`. */
  meter?: MeterRow;
}

/** The medians over slices of one meter key, base arm beside ablated arm. */
export interface MeterKeyRow { base: number | null; ablated: number | null }
export interface IntervalRow { p50: number | null; p95: number | null; frames: number }
export interface MeterRow {
  name: string;
  /** Every numeric key the meter answered: the median over the slices of that arm (base = the base slice before each ablation slice, the same pairing as `work`). */
  keys: Record<string, MeterKeyRow>;
  /** Slices that answered a reading, per arm (a meter that answered null in a slice is skipped). */
  slices: { base: number; ablated: number };
  /** The recorder's rAF interval and begin-to-begin frame interval (ms) over every frame of the arm: the tail the per-frame work metric is blind to. */
  intervals: Record<'rafIntervalMs' | 'frameIntervalMs', { base: IntervalRow; ablated: IntervalRow }>;
}

export interface AblateAnalysis {
  noiseFloors: Record<string, { value: number; pairs: number; sessionsPerArm: number }>;
  ablations: Record<string, AblationRow>;
  baseSlices: number;
  /** The base work ms per frame (the primary metric): the median over the base slices of each slice's median (perf-stats sessionMedians, the unit diffOfMedians compares). The scale the deltas sit against. */
  baseWorkMs: number;
}

function ctxMedian(frames: readonly RecordedFrame[], key: 'drawCalls' | 'drawCallsTotal' | 'triangles'): number | null {
  const v = frames.map((f) => f.context[key]).filter((x): x is number => typeof x === 'number');
  return v.length ? median(v) : null;
}

function quantile(sorted: readonly number[], q: number): number {
  const i = (sorted.length - 1) * q; const lo = Math.floor(i); const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

function intervalRow(frames: readonly RecordedFrame[], key: 'rafIntervalMs' | 'frameIntervalMs'): IntervalRow {
  const v = frames.map((f) => f.cost[key]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  return v.length ? { p50: quantile(v, 0.5), p95: quantile(v, 0.95), frames: v.length } : { p50: null, p95: null, frames: 0 };
}

/** The meter row of one ablation: median per slice of each numeric reading, base arm (the paired base slices) beside the ablated arm, plus the interval percentiles. Pure. */
export function meterRowOf(name: string, pairedBase: readonly SliceRecord[], mine: readonly SliceRecord[]): MeterRow {
  const read = (rs: readonly SliceRecord[]): Record<string, number>[] => rs.map((r) => r.meters?.[name]).filter((m): m is Record<string, unknown> => !!m)
    .map((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === 'number' && Number.isFinite(v))) as Record<string, number>);
  const b = read(pairedBase), a = read(mine);
  const keys: Record<string, MeterKeyRow> = {};
  for (const k of new Set([...b, ...a].flatMap((m) => Object.keys(m)))) {
    const med = (xs: Record<string, number>[]): number | null => { const v = xs.map((m) => m[k]).filter((x): x is number => typeof x === 'number'); return v.length ? median(v) : null; };
    keys[k] = { base: med(b), ablated: med(a) };
  }
  const bf = pairedBase.flatMap((r) => r.frames), af = mine.flatMap((r) => r.frames);
  return {
    name, keys, slices: { base: b.length, ablated: a.length },
    intervals: {
      rafIntervalMs: { base: intervalRow(bf, 'rafIntervalMs'), ablated: intervalRow(af, 'rafIntervalMs') },
      frameIntervalMs: { base: intervalRow(bf, 'frameIntervalMs'), ablated: intervalRow(af, 'frameIntervalMs') },
    },
  };
}

function rowOf(r: StatResult): MetricRow {
  return { deltaMs: r.deltaMs, ci95: r.ci95, floorMs: r.noiseFloorMs, lowPower: r.lowPower, verdict: r.verdict };
}

function attributionOf(v: Verdict): Attribution {
  return v === 'improved' ? 'costly' : v === 'regressed' ? 'raises-cost' : 'below-floor';
}

/**
 * Turn the recorded slices into one row per ablation. Throws when a slice recorded no frames (the page was not rendering: nothing to compare).
 * A failed control or an unrestored scene refuses the row: it carries the control and restore evidence but no deltas.
 */
export function analyze(records: readonly SliceRecord[], ablations: readonly Ablation[], opts: { cycles: number; seed: number }): AblateAnalysis {
  if (opts.cycles < MIN_SESSIONS_PER_ARM) throw new Error(`need at least ${MIN_SESSIONS_PER_ARM} cycles (slices per arm), got ${opts.cycles}`);
  assertFloorSupport(opts.cycles, ablations.length);
  for (const r of records) if (r.frames.length === 0) throw new Error(`slice ${r.step.index} (${r.step.kind === 'base' ? 'base' : r.step.ablation}) recorded no frames`);
  const baseRecords = records.filter((r) => r.step.kind === 'base');
  const keys = METRIC_KEYS;
  const noiseFloors: AblateAnalysis['noiseFloors'] = {};
  const floors = new Map<string, NoiseFloor>();
  keys.forEach((k, i) => {
    const f = floorOf(baseRecords.map((r) => metricSeries(r.frames, k)), opts.cycles, opts.seed + i * 1009);
    floors.set(k, f);
    noiseFloors[k] = { value: f.value, pairs: f.pairs, sessionsPerArm: f.sessionsPerArm };
  });
  const rows: Record<string, AblationRow> = {};
  for (const abl of ablations) {
    const mine = records.filter((r) => r.step.ablation === abl.name);
    const baseObs = baseRecords.map((r) => r.observations[abl.name]);
    const ablObs = mine.map((r) => r.observations[abl.name]);
    const judged = judgeControl(abl.control.expect, baseObs, ablObs);
    const restore: RestoreCheck = { touched: Math.max(0, ...mine.map((r) => r.restore.touched)), mismatched: [...new Set(mine.flatMap((r) => r.restore.mismatched))] };
    const sceneDiff = [...new Set(mine.flatMap((r) => r.sceneDiff))];
    const mergedKeys = mine.reduce((n, r) => n + ((r.revertInfo as { mergedKeys?: number } | undefined)?.mergedKeys ?? 0), 0);
    const replacedByGame = mine.some((r) => (r.revertInfo as { replacedByGame?: boolean } | undefined)?.replacedByGame === true);
    const first = mine[0];
    const pairedBase = mine.map((r) => records[r.step.index - 1]);
    const baseFrames = pairedBase.flatMap((r) => r.frames);
    const ablFrames = mine.flatMap((r) => r.frames);
    const context: Record<string, unknown> = {
      apply: first?.applyInfo ?? null,
      recorderContext: first?.context ?? {},
      drawCalls: { base: ctxMedian(baseFrames, 'drawCalls'), ablated: ctxMedian(ablFrames, 'drawCalls') },
      triangles: { base: ctxMedian(baseFrames, 'triangles'), ablated: ctxMedian(ablFrames, 'triangles') },
      // Every render call of the frame summed (a frame that draws the scene twice reads twice), and the GPU time where the timer answered: ms null = unavailable, never 0.
      drawCallsTotal: { base: ctxMedian(baseFrames, 'drawCallsTotal'), ablated: ctxMedian(ablFrames, 'drawCallsTotal') },
      gpu: { base: gpuSummary(baseFrames), ablated: gpuSummary(ablFrames) },
      // The MEAN GPU ms per frame beside the median above: a pass that runs on some frames only (the far shadow cascade, every 4th) is invisible to a median.
      gpuMean: { base: meanCost(baseFrames, 'gpuMs'), ablated: meanCost(ablFrames, 'gpuMs') },
      // Where the GPU timeline of a frame went (pre, shadow, gap, main; ms, mean and median over the frames whose stamps landed): null = unavailable, never 0. See perf-frame-recorder.ts.
      gpuSplit: { base: gpuSplitSummary(baseFrames), ablated: gpuSplitSummary(ablFrames) },
      // What the shadow pass handed the GPU per pass, from the caster rows' stub (null for every other row): see shadowTallySummary.
      shadowTally: shadowTallySummary(mine.map((r) => (r.revertInfo as { tally?: unknown } | undefined)?.tally)),
    };
    const row: AblationRow = {
      refused: false,
      control: { ...judged, quantity: abl.control.quantity, base: baseObs, ablated: ablObs },
      restore, replacedByGame, mergedKeys, sceneDiff, slices: mine.length, context,
      ...(abl.meter ? { meter: meterRowOf(abl.meter.name, pairedBase, mine) } : {}),
    };
    if (mine.length < opts.cycles) { row.refused = true; row.reason = `only ${mine.length} ablation slices recorded, expected ${opts.cycles}`; }
    // A revert that left things changed is the root cause of a later base slice's odd control reading, so these are reported before the control.
    else if (mergedKeys > 0) { row.refused = true; row.reason = `${mergedKeys} key(s) were added to the swapped maps during the real call and merged back: the ablated frames saw a different population, so the run is biased`; }
    else if (replacedByGame) { row.refused = true; row.reason = 'the game replaced the stubbed property mid-slice: revert left the game\'s value, so base and ablation slices are not comparable'; }
    else if (restore.mismatched.length > 0) { row.refused = true; row.reason = `revert did not restore what the ablation touched: ${restore.mismatched.slice(0, 5).join('; ')}`; }
    else if (!judged.ok) { row.refused = true; row.reason = `control failed: ${judged.reason}`; if (judged.vacuous) row.vacuous = true; }
    if (!row.refused) {
      const phases: Record<string, MetricRow> = {};
      keys.forEach((k, i) => {
        const base = pairedBase.map((r) => metricSeries(r.frames, k));
        const cand = mine.map((r) => metricSeries(r.frames, k));
        const res = compareArms(base, cand, floors.get(k) as NoiseFloor, { seed: opts.seed + 7 + i });
        if (k === PRIMARY_METRIC) row.work = rowOf(res); else phases[k] = rowOf(res);
      });
      row.phases = phases;
      row.attribution = attributionOf((row.work as MetricRow).verdict);
    }
    rows[abl.name] = row;
  }
  const baseWorkMs = median(sessionMedians(baseRecords.map((r) => metricSeries(r.frames, PRIMARY_METRIC))));
  return { noiseFloors, ablations: rows, baseSlices: baseRecords.length, baseWorkMs };
}

/** One class's per-pass numbers in a shadow tally: draws, instances, triangles, alpha-tested draws, and depth-material / geometry changes between consecutive draws. */
export interface ShadowTallyClass { draws: number; instances: number; triangles: number; clip: number; matSwitches: number; geoSwitches: number; materials: number; maps: number }
export interface ShadowTallySummary { passes: Record<string, number>; perPass: Record<string, Record<string, ShadowTallyClass>>; errors: number }

/**
 * The shadow tallies the caster rows' revert answered (one per ablated slice) pooled into per-pass means: passes per cascade, and for each cascade and class the draws,
 * instances and triangles the pass ATTEMPTED per pass (the stub counts before a row drops anything). Null when no slice carried a tally. Context, never cost.
 */
export function shadowTallySummary(tallies: readonly unknown[]): ShadowTallySummary | null {
  type Raw = { passes?: Record<string, number>; by?: Record<string, { d: number; i: number; t: number; clip: number; matSw: number; geoSw: number; matN?: number; mapN?: number }>; errors?: number };
  const have = tallies.filter((t): t is Raw => !!t && typeof t === 'object');
  if (have.length === 0) return null;
  const passes: Record<string, number> = {}; const sums: Record<string, { d: number; i: number; t: number; clip: number; matSw: number; geoSw: number; matN: number; mapN: number }> = {}; let errors = 0;
  for (const t of have) {
    errors += t.errors ?? 0;
    for (const [c, n] of Object.entries(t.passes ?? {})) passes[c] = (passes[c] ?? 0) + n;
    for (const [k, v] of Object.entries(t.by ?? {})) { const a = (sums[k] ??= { d: 0, i: 0, t: 0, clip: 0, matSw: 0, geoSw: 0, matN: 0, mapN: 0 }); a.matN += v.matN ?? 0; a.mapN += v.mapN ?? 0; a.d += v.d; a.i += v.i; a.t += v.t; a.clip += v.clip; a.matSw += v.matSw; a.geoSw += v.geoSw; }
  }
  const perPass: ShadowTallySummary['perPass'] = {};
  for (const [k, v] of Object.entries(sums)) {
    const [cascade, cls] = k.split('|'); const n = passes[cascade] || 1;
    (perPass[cascade] ??= {})[cls] = { draws: v.d / n, instances: v.i / n, triangles: v.t / n, clip: v.clip / n, matSwitches: v.matSw / n, geoSwitches: v.geoSw / n, materials: v.matN / n, maps: v.mapN / n };
  }
  return { passes, perPass, errors };
}
