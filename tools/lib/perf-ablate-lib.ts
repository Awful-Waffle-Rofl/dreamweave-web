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
 * The rAF interval is not a WORK metric here: medians of vsync-quantised intervals are blind to sub-16.7 ms effects. What the player sees is reported separately (effective fps and slow-frame %, per slice, `frameRate`), because work cannot show a GPU- or present-limited frame.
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
  ACGL2_KEY, type FrameRecorderOptions, type FrameRecording, type RecordedFrame, costOf, gpuSplitSummary, gpuSummary, installFrameRecorderTask, meanCost, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask,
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

/**
 * One cycle of the schedule: B A B A ... B over ALL the rows, the order rotated by `cycle` places (counterbalances position in the cycle). A row in `dropped` (its refusal is already settled) loses its
 * ablation slice and nothing else: every base slice of the full schedule is still run, so the noise floor is built from the same base slices as the full run's. An ablation slice therefore
 * still has a base slice on both sides, and no two ablation slices are ever adjacent; a dropped row leaves a base/base pair (the cycle boundary already has one) where its slice was. Numbering starts at `firstIndex`.
 */
export function cycleSteps(names: readonly string[], cycle: number, firstIndex: number, dropped: ReadonlySet<string> = new Set()): SliceStep[] {
  const out: SliceStep[] = [];
  const push = (s: Omit<SliceStep, 'index'>): void => { out.push({ ...s, index: firstIndex + out.length }); };
  const r = names.length === 0 ? 0 : cycle % names.length;
  const order = [...names.slice(r), ...names.slice(0, r)];
  for (const a of order) { push({ cycle, kind: 'base' }); if (!dropped.has(a)) push({ cycle, kind: 'ablation', ablation: a }); }
  push({ cycle, kind: 'base' });
  return out;
}

/** The slice schedule: `cycles` cycles of B A B A ... B, ablation order rotated one place per cycle (counterbalances position in the cycle). */
export function buildSchedule(names: readonly string[], cycles: number): SliceStep[] {
  if (names.length === 0) throw new Error('buildSchedule: no ablations');
  if (new Set(names).size !== names.length) throw new Error('buildSchedule: duplicate ablation names');
  if (!Number.isInteger(cycles) || cycles < 1) throw new Error(`buildSchedule: cycles must be a positive integer, got ${cycles}`);
  const out: SliceStep[] = [];
  for (let c = 0; c < cycles; c++) out.push(...cycleSteps(names, c, out.length));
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
  /** What RunOptions.extraProbe answered at the end of the slice (the reality ladder's document.visibilityState read). Kept apart from `probe` so a combat run's own probe and a caller's read coexist. Absent without one. */
  extra?: unknown;
  /** What the row's node-side hooks answered (Ablation.node): `apply`, `settled` (evidence read after the settle) and `revert`. Absent for a row without hooks. */
  nodeInfo?: { apply?: unknown; settled?: unknown; revert?: unknown };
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
  /** A second node-side read at the end of every slice, independent of `sliceProbe` (a combat run owns that one): its answer rides in `SliceRecord.extra`. */
  extraProbe?: (page: PerfPage) => Promise<unknown>;
  /** Recorder options (perf-frame-recorder.ts): the GPU-timer flush discriminators, off by default. */
  recorder?: FrameRecorderOptions;
}

/** The meters a run installs: the ones the caller named and every ablation's own, one per name. */
export function metersFor(ablations: readonly Ablation[], extra: readonly PageMeter[] = []): PageMeter[] {
  const out = new Map<string, PageMeter>();
  for (const m of [...extra, ...ablations.flatMap((a) => (a.meter ? [a.meter] : []))]) if (!out.has(m.name)) out.set(m.name, m);
  return [...out.values()];
}

/**
 * `ablations` is every row of the session (the page meters stay installed for all of them, so a row dropping out does not change the conditions of the slices that follow);
 * `observe` is the rows whose control a BASE slice reads (the rows still being measured).
 */
async function runSlice(page: PerfPage, step: SliceStep, abl: Ablation | undefined, ablations: readonly Ablation[], observe: readonly Ablation[], opts: RunOptions): Promise<SliceRecord> {
  let before: SceneFingerprint | null = null;
  let applyInfo: unknown;
  let appliedAgain: unknown;
  const nodeInfo: NonNullable<SliceRecord['nodeInfo']> = {};
  const hooks = abl?.node;
  try {
    if (abl) {
      before = (await page.evaluate(fingerprintTask())) as SceneFingerprint;
      // The node hooks go first (a window or emulation change), then the page task; the run's settle wait (or the row's longer one) lets both land before anything is measured.
      if (hooks) nodeInfo.apply = await hooks.apply(page);
      applyInfo = await page.evaluate(abl.apply);
    }
    await page.waitForTimeout(Math.max(opts.settleMs, abl?.settleMs ?? 0));
    if (abl) appliedAgain = await page.evaluate(abl.apply); // spawns during the settle; the second answer lists every touched root
    if (hooks?.settled) nodeInfo.settled = await hooks.settled(page);
  } catch (e) {
    // The node hooks already changed the browser outside the page: put them back before the throw leaves this slice (runStep reverts the page side).
    if (hooks) { try { await hooks.revert(page); } catch { /* the page or the browser may be gone */ } }
    throw e;
  }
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
  const extra = opts.extraProbe ? await opts.extraProbe(page) : undefined;
  const observations: Record<string, number> = {};
  for (const a of abl ? [abl] : observe) observations[a.name] = (await page.evaluate(a.control.observe)) as number;
  let revertInfo: unknown;
  let restore: RestoreCheck = { touched: 0, mismatched: [] };
  let sceneDiff: string[] = [];
  if (abl && before) {
    revertInfo = await page.evaluate(abl.revert);
    if (hooks) nodeInfo.revert = await hooks.revert(page);
    const after = (await page.evaluate(fingerprintTask())) as SceneFingerprint;
    restore = restoreCheck(before, after, (appliedAgain as { touched?: string[] } | undefined)?.touched ? appliedAgain : applyInfo, revertInfo);
    // A node hook that checked its own revert (the window and pixel ratio are back where they were) reports what is still different as `mismatched`: the row is refused like any unrestored scene.
    const nodeMismatch = (nodeInfo.revert as { mismatched?: unknown } | null | undefined)?.mismatched;
    if (Array.isArray(nodeMismatch) && nodeMismatch.length) restore = { touched: restore.touched, mismatched: [...restore.mismatched, ...nodeMismatch.map(String)] };
    sceneDiff = diffFingerprints(before, after, { tolerant: opts.tolerantFingerprint });
  }
  return { step, frames: rec.frames, context: rec.context, observations, applyInfo, revertInfo, restore, sceneDiff, ...(hooks ? { nodeInfo } : {}), ...(meterReads ? { meters: meterReads } : {}), ...(opts.sliceProbe ? { probe } : {}), ...(opts.extraProbe ? { extra } : {}) };
}

/** One slice of a run: look up the row, run it, log it; a throw reverts the active ablation first and carries the slices so far. */
async function runStep(
  page: PerfPage, step: SliceStep, byName: ReadonlyMap<string, Ablation>, ablations: readonly Ablation[], observe: readonly Ablation[], opts: RunOptions,
  out: SliceRecord[], total: string, log: (s: string) => void,
): Promise<void> {
  const abl = step.ablation ? byName.get(step.ablation) : undefined;
  if (step.kind === 'ablation' && !abl) throw new Error(`schedule names an ablation that is not in the catalog run: ${step.ablation}`);
  try {
    out.push(await runSlice(page, step, abl, ablations, observe, opts));
    const r = out[out.length - 1];
    log(`slice ${step.index + 1}/${total} ${step.kind === 'base' ? 'base' : step.ablation} frames ${r.frames.length}`);
  } catch (e) {
    // Whatever threw, the active ablation must not be left in force on the page.
    if (abl) {
      try { await page.evaluate(abl.revert); } catch { /* the page may be gone; nothing more to do */ }
      if (abl.node) { try { await abl.node.revert(page); } catch { /* the browser may be gone; nothing more to do */ } }
    }
    throw new ScheduleError(`slice ${step.index} (${step.kind === 'base' ? 'base' : step.ablation}) failed: ${(e as Error).message}`, out, step.index, e);
  }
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
    for (const step of schedule) await runStep(page, step, byName, ablations, ablations, opts, out, String(schedule.length), log);
  } finally {
    try { await page.evaluate(uninstallFrameRecorderTask()); } catch { /* the page may be gone */ }
  }
  return out;
}

/** A row dropped from the remaining cycles because its refusal was already settled by the slices so far: the complete cycles it was measured for, and the reason it is refused with. */
export interface RowDrop { cycles: number; why: 'refused'; detail: string }

export interface RefusalDropOptions {
  /** The configured cycle count (the plan; a row that never stops gets exactly this many). */
  cycles: number;
  /** False = the fixed schedule of today: no row is ever dropped. */
  refusalDrop: boolean;
}

export interface AdaptiveRun { records: SliceRecord[]; stops: Record<string, RowDrop>; plannedSlices: number }

/**
 * The same session as runSchedule, one cycle at a time: after each complete cycle `decideDrops` may drop rows whose refusal is already settled from the remaining cycles. A dropped row loses its ablation slice only: every base slice still runs, so the noise floor of the rows still measured is built from exactly the base slices the full run has, and no ablation arm gets consecutive slices. With `refusalDrop` false it runs exactly buildSchedule's schedule.
 */
export async function runAdaptive(
  page: PerfPage, ablations: readonly Ablation[], plan: RefusalDropOptions, opts: RunOptions, log: (s: string) => void = () => {},
): Promise<AdaptiveRun> {
  if (ablations.length === 0) throw new Error('runAdaptive: no ablations');
  const byName = new Map(ablations.map((a) => [a.name, a]));
  const out: SliceRecord[] = [];
  const stops: Record<string, RowDrop> = {};
  const plannedSlices = plan.cycles * (2 * ablations.length + 1);
  await page.evaluate(installFrameRecorderTask(opts.recorder));
  try {
    for (let c = 0; c < plan.cycles; c++) {
      const active = ablations.filter((a) => !(a.name in stops));
      if (active.length === 0) break;
      for (const step of cycleSteps(ablations.map((a) => a.name), c, out.length, new Set(Object.keys(stops)))) await runStep(page, step, byName, ablations, active, opts, out, `${plannedSlices} planned`, log);
      if (plan.refusalDrop) {
        const fresh = decideDrops(out, ablations, active.map((a) => a.name), c + 1, plan);
        for (const [n, st] of Object.entries(fresh)) { stops[n] = st; log(`[perf-ablate] ${n}: dropped from the remaining cycles after cycle ${st.cycles} of ${plan.cycles}, refused: ${st.detail}`); }
      }
    }
  } finally {
    try { await page.evaluate(uninstallFrameRecorderTask()); } catch { /* the page may be gone */ }
  }
  return { records: out, stops, plannedSlices };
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
  /** Present when the row stopped being measured before the configured cycle count (perf-ablate's refusal drop): the complete cycles it was measured for. Its numbers are those cycles' alone. */
  droppedEarly?: { cycles: number };
  /** Primary metric (work), present unless refused. */
  work?: MetricRow;
  /** Effective fps and slow-frame % (what the player sees), present unless refused. A metric is null when a slice of either arm had no usable frame interval. */
  frameRate: RowFrameRate;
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

/** One frame-rate metric of one row (what the player sees), computed exactly as the work metric: per-slice values, perf-stats session-level bootstrap, base/base floor. Higher fps is better, lower slowPct is better: `delta` is ablated minus base, so for fps POSITIVE means the ablation raised the frame rate. `significant`: the CI excludes 0 and |delta| exceeds the floor (perf-stats' verdict is not reported: its improved/regressed wording assumes lower is better). */
export interface FrameRateMetricRow { base: number; ablated: number; delta: number; ci95: [number, number]; floor: number; lowPower: boolean; significant: boolean }
export interface RowFrameRate { fps: FrameRateMetricRow | null; slowPct: FrameRateMetricRow | null }
export interface BaseFrameRate {
  /** The refresh interval the slow-frame threshold is derived from (ms): FRAME_RATE_REFRESH_PCT percentile of every recorded rAF interval in the session, all arms. Null when no frame has a usable interval. */
  refreshMs: number | null;
  /** 'override' when --refresh-ms pinned it, else 'derived'. */
  refreshSource: 'derived' | 'override';
  /** Share (0..1) of the pooled usable intervals within +-10% of refreshMs. Under REFRESH_SHARE_WARN the refresh may be the slow mode (a session that never showed a fast frame reads as 0% slow). Null with no intervals. */
  refreshShare: number | null;
  slowThresholdMs: number | null;
  /** Frames with a usable rAF interval (> 0), all slices. */
  frames: number;
  /** Median over the base slices of each slice's fps / slowPct; null = no usable frames (never 0). */
  fps: number | null;
  slowPct: number | null;
  /** Base/base noise floors (same procedure as noiseFloors.work); null when unavailable. */
  floors: { fps: number | null; slowPct: number | null };
}

export interface AblateAnalysis {
  /** What the player sees: effective fps and slow-frame %, beside the work metric. Additive; see FRAME_RATE_NOTE. */
  baseFrameRate: BaseFrameRate;
  noiseFloors: Record<string, { value: number; pairs: number; sessionsPerArm: number }>;
  ablations: Record<string, AblationRow>;
  baseSlices: number;
  /** The base work ms per frame (the primary metric): the median over the base slices of each slice's median (perf-stats sessionMedians, the unit diffOfMedians compares). The scale the deltas sit against. */
  baseWorkMs: number;
}

function ctxMedian(frames: readonly RecordedFrame[], key: 'drawCalls' | 'drawCallsTotal' | 'triangles' | 'acgl2Draws' | 'acgl2GlCalls'): number | null {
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

export interface AnalyzeOptions {
  /** The configured cycle count: the slices per arm of a row that ran the whole schedule. */
  cycles: number;
  seed: number;
  /**
   * Rows dropped early (RowDrop.cycles = the complete cycles they were measured for). Such a row is analysed on the first `cycles` cycles only: its base arm, its noise floor (arms of that many slices)
   * and its control all come from those cycles, which is exactly what the stop decision saw. A row not listed here must have `cycles` ablation slices or it is refused.
   */
  stops?: Readonly<Record<string, { cycles: number }>>;
  /** Pin the refresh interval (ms) the slow-frame threshold derives from, instead of deriving it from the intervals (perf-ablate --refresh-ms). */
  refreshMs?: number;
}

/** What the slices of one row say about it, before any statistics: the control judgement, the restore evidence and the refusal (if any) they settle. Monotone: more slices can only add to a refusal. */
interface RowEvidence {
  mine: SliceRecord[];
  baseObs: number[];
  ablObs: number[];
  judged: ControlJudgement;
  restore: RestoreCheck;
  sceneDiff: string[];
  mergedKeys: number;
  replacedByGame: boolean;
  /** The first of: keys merged back, a stub the game replaced, a revert that did not restore, a failed control (in that order, which is the order of the reasons). */
  refusal: { reason: string; vacuous?: true } | null;
}

function rowEvidence(abl: Ablation, mine: SliceRecord[], baseRecords: readonly SliceRecord[]): RowEvidence {
  const baseObs = baseRecords.map((r) => r.observations[abl.name]);
  const ablObs = mine.map((r) => r.observations[abl.name]);
  const judged = judgeControl(abl.control.expect, baseObs, ablObs);
  const restore: RestoreCheck = { touched: Math.max(0, ...mine.map((r) => r.restore.touched)), mismatched: [...new Set(mine.flatMap((r) => r.restore.mismatched))] };
  const sceneDiff = [...new Set(mine.flatMap((r) => r.sceneDiff))];
  const mergedKeys = mine.reduce((n, r) => n + ((r.revertInfo as { mergedKeys?: number } | undefined)?.mergedKeys ?? 0), 0);
  const replacedByGame = mine.some((r) => (r.revertInfo as { replacedByGame?: boolean } | undefined)?.replacedByGame === true);
  let refusal: RowEvidence['refusal'] = null;
  // A revert that left things changed is the root cause of a later base slice's odd control reading, so these are reported before the control.
  if (mergedKeys > 0) refusal = { reason: `${mergedKeys} key(s) were added to the swapped maps during the real call and merged back: the ablated frames saw a different population, so the run is biased` };
  else if (replacedByGame) refusal = { reason: 'the game replaced the stubbed property mid-slice: revert left the game\'s value, so base and ablation slices are not comparable' };
  else if (restore.mismatched.length > 0) refusal = { reason: `revert did not restore what the ablation touched: ${restore.mismatched.slice(0, 5).join('; ')}` };
  else if (!judged.ok) refusal = { reason: `control failed: ${judged.reason}`, ...(judged.vacuous ? { vacuous: true as const } : {}) };
  return { mine, baseObs, ablObs, judged, restore, sceneDiff, mergedKeys, replacedByGame, refusal };
}

// Frame rate: what the player sees. Work is main-thread CPU time and cannot show a GPU-, present- or compositor-limited frame.

/** Which recorded cost key is the interval: `rafIntervalMs` is rAF-callback to rAF-callback (the display cadence); `frameIntervalMs` is begin-to-begin of the recorder's own cuts. */
export const FRAME_RATE_KEY = 'rafIntervalMs';
/** The refresh interval is this percentile of every positive rAF interval in the session (all arms): the lower mode, so a mostly-slow base still finds the refresh from its fast frames. */
export const FRAME_RATE_REFRESH_PCT = 10;
/** A frame is slow when its interval exceeds this many refresh intervals (it spans 2 or more refreshes). */
export const SLOW_FRAME_FACTOR = 1.5;
/** A delta below this (fps or percentage points, the summary's print resolution) is never `significant`: with a floor of 0 (a flat 60 fps run) float noise would otherwise pass. */
/** A derived refresh with fewer than this share of intervals near it may be the slow mode: the summary warns. */
export const REFRESH_SHARE_WARN = 0.2;
/** A derived refresh above this (under 50 Hz) also warns: an all-slow session derives the slow mode itself, which has a HIGH share near it, so the share test alone cannot see it. */
export const REFRESH_SLOW_MS = 20;
export const FRAME_RATE_MIN_DELTA = 0.05;
export const FRAME_RATE_NOTE = 'fps = 1000 / mean rAF interval and slowPct = % of frames whose rAF interval exceeds 1.5 x the derived refresh interval (baseFrameRate.refreshMs), per slice; each row\'s frameRate has delta (ablated minus base: POSITIVE fps = the ablation raised the frame rate), a session-level bootstrap ci95 and a base/base floor, computed like the work metric. Work is main-thread CPU time and cannot show a GPU-, present- or compositor-limited frame: a frame-rate complaint is compared against fps and slowPct, never against work alone.';

/** A slice's usable intervals (ms): finite and > 0 (the first frame of a recording has 0). */
export function usableIntervals(frames: readonly RecordedFrame[]): number[] {
  const out: number[] = [];
  for (const f of frames) { const v = costOf(f)[FRAME_RATE_KEY]; if (typeof v === 'number' && Number.isFinite(v) && v > 0) out.push(v); }
  return out;
}

/** The session's refresh interval: the FRAME_RATE_REFRESH_PCT percentile of the pooled intervals; null when there are none. Not hard-coded: a 120/144 Hz display derives 8.3/6.9 ms. */
export function refreshIntervalMs(records: readonly SliceRecord[], override?: number): number | null {
  if (override !== undefined) return override;
  const all = records.flatMap((r) => usableIntervals(r.frames)).sort((a, b) => a - b);
  return all.length ? quantile(all, FRAME_RATE_REFRESH_PCT / 100) : null;
}

/** One slice's effective fps (1000 / mean interval) and slow-frame % (frames above `slowMs`); null when it has no usable interval. */
export function sliceFrameRate(frames: readonly RecordedFrame[], slowMs: number): { fps: number; slowPct: number } | null {
  const v = usableIntervals(frames);
  if (v.length === 0) return null;
  return { fps: 1000 / (v.reduce((a, b) => a + b, 0) / v.length), slowPct: (100 * v.filter((x) => x > slowMs).length) / v.length };
}

type FrameRateKey = 'fps' | 'slowPct';
const FR_KEYS: readonly FrameRateKey[] = ['fps', 'slowPct'];

/** Per-slice scalars as perf-stats' unit-of-replication shape (one value per slice, so its session median is the value). A slice with no usable interval is dropped from the series, not the whole metric; null when no slice is usable. */
function frSeries(recs: readonly SliceRecord[], slowMs: number, key: FrameRateKey): number[][] | null {
  const out: number[][] = [];
  for (const r of recs) { const x = sliceFrameRate(r.frames, slowMs); if (x) out.push([x[key]]); }
  return out.length ? out : null;
}

/** Share (0..1) of the pooled usable intervals within +-10% of `refreshMs`. */
export function refreshShareOf(records: readonly SliceRecord[], refreshMs: number): number | null {
  const all = records.flatMap((r) => usableIntervals(r.frames));
  return all.length ? all.filter((x) => Math.abs(x - refreshMs) <= 0.1 * refreshMs).length / all.length : null;
}

function frameRateOf(records: readonly SliceRecord[], rows: Record<string, AblationRow>, ablations: readonly Ablation[], opts: AnalyzeOptions): BaseFrameRate {
  const allBase = records.filter((r) => r.step.kind === 'base');
  const refreshMs = refreshIntervalMs(records, opts.refreshMs);
  const none: BaseFrameRate = { refreshMs: null, refreshSource: 'derived', refreshShare: null, slowThresholdMs: null, frames: 0, fps: null, slowPct: null, floors: { fps: null, slowPct: null } };
  if (refreshMs === null) { for (const r of Object.values(rows)) r.frameRate = { fps: null, slowPct: null }; return none; }
  const slowMs = refreshMs * SLOW_FRAME_FACTOR;
  const baseOf = (key: FrameRateKey): number | null => { const s = frSeries(allBase, slowMs, key); return s ? median(sessionMedians(s)) : null; };
  const floors: Record<FrameRateKey, NoiseFloor | null> = { fps: null, slowPct: null };
  for (const key of FR_KEYS) {
    const s = frSeries(allBase, slowMs, key);
    if (!s) continue;
    // A dropped base slice leaves fewer than 2 x cycles: the floor is then measured at the largest arm size that still fits (at least MIN_SESSIONS_PER_ARM); a floor at fewer slices per arm is conservative for the larger row arms.
    const arm = Math.min(opts.cycles, s.length >> 1);
    if (arm < MIN_SESSIONS_PER_ARM) continue;
    try { floors[key] = floorOf(s, arm, opts.seed + 90_000 + FR_KEYS.indexOf(key) * 1009); } catch { floors[key] = null; }
  }
  const prev = new Map<SliceRecord, SliceRecord>();
  for (let i = 1; i < records.length; i++) prev.set(records[i], records[i - 1]);
  for (const a of ablations) {
    const row = rows[a.name];
    row.frameRate = { fps: null, slowPct: null };
    if (row.refused) continue;
    const mine = records.filter((r) => r.step.ablation === a.name);
    const paired = mine.map((r) => prev.get(r) as SliceRecord);
    const fr: RowFrameRate = { fps: null, slowPct: null };
    for (const key of FR_KEYS) {
      const b = frSeries(paired, slowMs, key); const c = frSeries(mine, slowMs, key); const fl = floors[key];
      if (!b || !c || !fl) continue;
      let res;
      try { res = compareArms(b, c, fl, { seed: opts.seed + 70_000 + FR_KEYS.indexOf(key) }); } catch { continue; } // too few usable slices left in an arm: n/a
      fr[key] = { base: median(sessionMedians(b)), ablated: median(sessionMedians(c)), delta: res.deltaMs, ci95: res.ci95, floor: res.noiseFloorMs, lowPower: res.lowPower, significant: (res.verdict === 'improved' || res.verdict === 'regressed') && Math.abs(res.deltaMs) >= FRAME_RATE_MIN_DELTA };
    }
    row.frameRate = fr;
  }
  return { refreshMs, refreshSource: opts.refreshMs !== undefined ? 'override' : 'derived', refreshShare: refreshShareOf(records, refreshMs), slowThresholdMs: slowMs, frames: records.reduce((n, r) => n + usableIntervals(r.frames).length, 0), fps: baseOf('fps'), slowPct: baseOf('slowPct'), floors: { fps: floors.fps ? floors.fps.value : null, slowPct: floors.slowPct ? floors.slowPct.value : null } };
}

/** The header's frame-rate part: base fps and slow-frame %, n/a when no frame had a usable interval (never 0). Higher fps and lower slow% are better. */
export function frameRateHeader(b: BaseFrameRate | undefined): string {
  if (!b || b.fps === null || b.slowPct === null) return 'base fps n/a, slow n/a (no usable frame intervals)';
  return `base ${b.fps.toFixed(1)} fps, ${b.slowPct.toFixed(1)}% slow frames (> ${(b.slowThresholdMs as number).toFixed(1)} ms; refresh ${(b.refreshMs as number).toFixed(1)} ms ${b.refreshSource}); medians of per-slice values; higher fps and lower slow% are better`;
}

/** A warning line when the derived refresh may be the slow mode, else null. */
export function refreshWarning(b: BaseFrameRate | undefined): string | null {
  if (!b || b.refreshSource === 'override' || b.refreshMs === null || b.refreshShare === null) return null;
  const slowRefresh = b.refreshMs > REFRESH_SLOW_MS;
  if (b.refreshShare >= REFRESH_SHARE_WARN && !slowRefresh) return null;
  const why = slowRefresh ? `the derived refresh is ${b.refreshMs.toFixed(1)} ms (under ${(1000 / REFRESH_SLOW_MS).toFixed(0)} Hz)` : `only ${(100 * b.refreshShare).toFixed(0)}% of frame intervals lie within 10% of the derived refresh (${b.refreshMs.toFixed(1)} ms)`;
  return `  WARNING: ${why}: it may be the slow mode (a session that never showed a fast frame reads as 0% slow). Pass --refresh-ms <n> with the display's refresh interval.`;
}

/** One row's "player sees" line. SIGNIFICANT carries a direction word: fps up or slow% down is better. */
export function frameRateRowLine(fr: RowFrameRate | undefined): string {
  const part = (label: string, unit: string, higherIsBetter: boolean, m: RowFrameRate['fps'] | undefined): string => {
    if (!m) return `${label} n/a`;
    const d = m.delta;
    const dir = m.significant ? ` SIGNIFICANT ${(d > 0) === higherIsBetter ? 'better' : 'worse'}` : '';
    return `${label} ${m.base.toFixed(1)} -> ${m.ablated.toFixed(1)} (delta ${d >= 0 ? '+' : ''}${d.toFixed(1).replace(/^-0\.0$/, '0.0')}${unit} ci95 [${m.ci95[0].toFixed(1)}, ${m.ci95[1].toFixed(1)}] floor ${m.floor.toFixed(1)}${dir}${m.lowPower ? ' low power' : ''})`;
  };
  return `player sees: ${part('fps', '', true, fr?.fps)}; ${part('slow%', ' pts', false, fr?.slowPct)}`;
}

/**
 * Turn the recorded slices into one row per ablation. Throws when a slice recorded no frames (the page was not rendering: nothing to compare).
 * A failed control or an unrestored scene refuses the row: it carries the control and restore evidence but no deltas.
 */
export function analyze(records: readonly SliceRecord[], ablations: readonly Ablation[], opts: AnalyzeOptions): AblateAnalysis {
  if (opts.cycles < MIN_SESSIONS_PER_ARM) throw new Error(`need at least ${MIN_SESSIONS_PER_ARM} cycles (slices per arm), got ${opts.cycles}`);
  assertFloorSupport(opts.cycles, ablations.length);
  for (const r of records) if (r.frames.length === 0) throw new Error(`slice ${r.step.index} (${r.step.kind === 'base' ? 'base' : r.step.ablation}) recorded no frames`);
  return analyzeCore(records, ablations, opts);
}

function analyzeCore(records: readonly SliceRecord[], ablations: readonly Ablation[], opts: AnalyzeOptions): AblateAnalysis {
  const keys = METRIC_KEYS;
  const allBase = records.filter((r) => r.step.kind === 'base');
  // The floor of arms of `opts.cycles` slices from every base slice: built once, and only when a measured row needs it. Rows named in `stops` are refused rows (decideDrops drops nothing else), which never get a floor.
  type Made = { floors: Map<string, NoiseFloor>; reported: AblateAnalysis['noiseFloors'] };
  const cache: { made: Made | null } = { made: null };
  const floorsOf = (): Made => {
    if (cache.made) return cache.made;
    const floors = new Map<string, NoiseFloor>();
    const reported: AblateAnalysis['noiseFloors'] = {};
    for (const key of keys) {
      const f = floorOf(allBase.map((r) => metricSeries(r.frames, key)), opts.cycles, opts.seed + keys.indexOf(key) * 1009);
      floors.set(key, f);
      reported[key] = { value: f.value, pairs: f.pairs, sessionsPerArm: f.sessionsPerArm };
    }
    cache.made = { floors, reported };
    return cache.made;
  };
  // No row dropped: the floor is built up front, as it always was (a run whose rows are all refused still reports it).
  if (!opts.stops || Object.keys(opts.stops).length === 0) floorsOf();
  const rows: Record<string, AblationRow> = {};
  for (const abl of ablations) {
    const stop = opts.stops?.[abl.name];
    // A dropped row is refused on the cycles it was measured for (its control was not read after that), so its evidence window is the first `k` cycles; a row not dropped has the whole run.
    const k = stop ? stop.cycles : opts.cycles;
    const recs = stop && k < opts.cycles ? records.filter((r) => r.step.cycle < k) : records;
    const baseRecords = recs.filter((r) => r.step.kind === 'base');
    const prev = new Map<SliceRecord, SliceRecord>();
    for (let i = 1; i < recs.length; i++) prev.set(recs[i], recs[i - 1]);
    const mine = recs.filter((r) => r.step.ablation === abl.name);
    const ev = rowEvidence(abl, mine, baseRecords);
    const pairedBase = mine.map((r) => prev.get(r) as SliceRecord);
    const baseFrames = pairedBase.flatMap((r) => r.frames);
    const ablFrames = mine.flatMap((r) => r.frames);
    const first = mine[0];
    const context: Record<string, unknown> = {
      apply: first?.applyInfo ?? null,
      ...(first?.nodeInfo ? { node: first.nodeInfo } : {}),
      recorderContext: first?.context ?? {},
      drawCalls: { base: ctxMedian(baseFrames, 'drawCalls'), ablated: ctxMedian(ablFrames, 'drawCalls') },
      triangles: { base: ctxMedian(baseFrames, 'triangles'), ablated: ctxMedian(ablFrames, 'triangles') },
      // Every render call of the frame summed (a frame that draws the scene twice reads twice), and the GPU time where the timer answered: ms null = unavailable, never 0.
      drawCallsTotal: { base: ctxMedian(baseFrames, 'drawCallsTotal'), ablated: ctxMedian(ablFrames, 'drawCallsTotal') },
      gpu: { base: gpuSummary(baseFrames), ablated: gpuSummary(ablFrames) },
      // The MEAN GPU ms per frame beside the median above: a pass that runs on some frames only (the far shadow cascade, every 4th) is invisible to a median.
      gpuMean: { base: meanCost(baseFrames, 'gpuMs'), ablated: meanCost(ablFrames, 'gpuMs') },
      // acgl2's own CPU ms per frame (mean over the frames that carry render.acgl2; null = the page has no acgl2, never 0) and its draw / GL-call medians. render.acgl2 is not a METRIC_KEYS member and is not part of `work`: it is
      // reported here so a renderer.acgl2 delta can be read against acgl2's own time (see the renderer.acgl2 row's describe).
      acgl2Ms: { base: meanCost(baseFrames, ACGL2_KEY), ablated: meanCost(ablFrames, ACGL2_KEY) },
      acgl2Draws: { base: ctxMedian(baseFrames, 'acgl2Draws'), ablated: ctxMedian(ablFrames, 'acgl2Draws') },
      acgl2GlCalls: { base: ctxMedian(baseFrames, 'acgl2GlCalls'), ablated: ctxMedian(ablFrames, 'acgl2GlCalls') },
      // Where the GPU timeline of a frame went (pre, shadow, gap, main; ms, mean and median over the frames whose stamps landed): null = unavailable, never 0. See perf-frame-recorder.ts.
      gpuSplit: { base: gpuSplitSummary(baseFrames), ablated: gpuSplitSummary(ablFrames) },
      // What the shadow pass handed the GPU per pass, from the caster rows' stub (null for every other row): see shadowTallySummary.
      shadowTally: shadowTallySummary(mine.map((r) => (r.revertInfo as { tally?: unknown } | undefined)?.tally)),
    };
    const row: AblationRow = {
      refused: false,
      frameRate: { fps: null, slowPct: null },
      control: { ...ev.judged, quantity: abl.control.quantity, base: ev.baseObs, ablated: ev.ablObs },
      restore: ev.restore, replacedByGame: ev.replacedByGame, mergedKeys: ev.mergedKeys, sceneDiff: ev.sceneDiff, slices: mine.length, context,
      ...(abl.meter ? { meter: meterRowOf(abl.meter.name, pairedBase, mine) } : {}),
      ...(stop ? { droppedEarly: { cycles: k } } : {}),
    };
    if (mine.length < k) { row.refused = true; row.reason = `only ${mine.length} ablation slices recorded, expected ${k}`; }
    else if (ev.refusal) { row.refused = true; row.reason = ev.refusal.reason; if (ev.refusal.vacuous) row.vacuous = true; }
    if (stop && !row.refused) throw new Error(`analyze: '${abl.name}' is in stops but is not refused (only a refused row can be dropped)`);
    if (!row.refused) {
      const { floors } = floorsOf();
      const phases: Record<string, MetricRow> = {};
      for (const key of keys) {
        const i = keys.indexOf(key);
        const base = pairedBase.map((r) => metricSeries(r.frames, key));
        const cand = mine.map((r) => metricSeries(r.frames, key));
        const res = compareArms(base, cand, floors.get(key) as NoiseFloor, { seed: opts.seed + 7 + i });
        if (key === PRIMARY_METRIC) row.work = rowOf(res); else phases[key] = rowOf(res);
      }
      row.phases = phases;
      row.attribution = attributionOf((row.work as MetricRow).verdict);
    }
    rows[abl.name] = row;
  }
  const baseWorkMs = median(sessionMedians(allBase.map((r) => metricSeries(r.frames, PRIMARY_METRIC))));
  const baseFrameRate = frameRateOf(records, rows, ablations, opts);
  return { baseFrameRate, noiseFloors: cache.made ? cache.made.reported : {}, ablations: rows, baseSlices: allBase.length, baseWorkMs };
}

/** A vacuous refusal (a base quantity of 0) needs this many complete cycles before the row is dropped: the first cycle's base slices can read 0 while the scene is still settling, and a second cycle shows whether the 0 is the place or the warm-up. */
export const MIN_CYCLES_BEFORE_VACUOUS_DROP = 2;

/**
 * Which rows to drop after `done` complete cycles: those whose refusal the slices so far already settle (a base quantity of 0, a control that did not take effect, keys merged back, a stub the game replaced,
 * a revert that did not restore). The test is `rowEvidence`, the one analyze refuses with. Each of those only gets truer as slices accrue (a base reading of 0 stays the minimum, an ablated reading above
 * the limit stays the maximum), so the row is refused whatever the later cycles would hold, and its remaining slices could change nothing about it. The reason is the one `analyze` gives from these
 * slices (the same CLASS of refusal; the numbers in the wording are those of the cycles run, and a later cycle can in principle turn one refusal into another that outranks it, which is why a vacuous row waits for
 * MIN_CYCLES_BEFORE_VACUOUS_DROP cycles). Measured rows are never touched: no verdict is ever decided early. Every base slice of the full schedule still runs, so the noise floor of the rows that stay is built from the full run's base slices. Pure; returns just the new drops.
 */
export function decideDrops(
  records: readonly SliceRecord[], ablations: readonly Ablation[], active: readonly string[], done: number, plan: RefusalDropOptions,
): Record<string, RowDrop> {
  const out: Record<string, RowDrop> = {};
  if (!plan.refusalDrop || done >= plan.cycles) return out;
  const byName = new Map(ablations.map((a) => [a.name, a]));
  const baseRecords = records.filter((r) => r.step.kind === 'base');
  for (const name of active) {
    const ev = rowEvidence(byName.get(name) as Ablation, records.filter((r) => r.step.ablation === name), baseRecords);
    if (ev.refusal && !(ev.refusal.vacuous && done < MIN_CYCLES_BEFORE_VACUOUS_DROP)) out[name] = { cycles: done, why: 'refused', detail: ev.refusal.reason };
  }
  return out;
}

/**
 * What a refusal-dropping run WOULD have recorded, from the slices of a stored full run: replays the cycles in order, removes a dropped row's ablation slice from every later cycle (B A1 B A2 B with A2 gone reads
 * B A1 B B; every base slice stays), renumbers, and asks `decideDrops` after each cycle, exactly as `runAdaptive` does live. The kept slices are the run's own measurements, base slices included, so a measured row's
 * analysis is the full run's, to the digit. Pure.
 */
export function simulateRefusalDrop(stored: readonly SliceRecord[], ablations: readonly Ablation[], plan: RefusalDropOptions): { records: SliceRecord[]; stops: Record<string, RowDrop> } {
  const out: SliceRecord[] = [];
  const stops: Record<string, RowDrop> = {};
  for (let c = 0; c < plan.cycles; c++) {
    const active = ablations.filter((a) => !(a.name in stops)).map((a) => a.name);
    if (active.length === 0) break;
    for (const r of stored.filter((x) => x.step.cycle === c)) {
      if (r.step.kind === 'ablation' && r.step.ablation && !active.includes(r.step.ablation)) continue; // the dropped row's slice only: every base slice stays
      out.push({ ...r, step: { ...r.step, index: out.length } });
    }
    for (const [n, st] of Object.entries(decideDrops(out, ablations, active, c + 1, plan))) stops[n] = st;
  }
  return { records: out, stops };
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
