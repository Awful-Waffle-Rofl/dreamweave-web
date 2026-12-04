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
 * Noise floor: each base slice is a unit; 2*cycles or more of them exist (cycles * (m + 1)). The floor is the p95 of |delta| over FLOOR_PAIRS random
 * splits of the base slices into two disjoint arms of `cycles` slices (perf-stats noiseFloor at sessionsPerArm = cycles). The real comparison arms are
 * ADJACENT slices, so a random split sees more drift than they do: the floor is conservative, never optimistic.
 */
import { FRAME_PHASES } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import {
  type NoiseFloor, type StatResult, type Verdict,
  MIN_BOOTSTRAP_ITERS, MIN_SESSIONS_PER_ARM, compareArms, diffOfMedians, median, mulberry32, noiseFloor,
} from './perf-stats.ts';
import {
  type FrameRecording, type RecordedFrame, costOf, installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask,
} from './perf-frame-recorder.ts';
import { type Ablation, type ControlJudgement, type SceneFingerprint, diffFingerprints, fingerprintTask, judgeControl } from './ablations.ts';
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
  /** Fingerprint differences between before-apply and after-revert (empty = restored). */
  restoreDiff: string[];
}

export interface RunOptions {
  sliceMs: number;
  settleMs: number;
  /** Ignore scene nodes that appeared or vanished (a live scene does that by itself); handles and shared nodes are still compared. */
  tolerantFingerprint: boolean;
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
  await page.evaluate(installFrameRecorderTask());
  try {
    for (const step of schedule) {
      const abl = step.ablation ? byName.get(step.ablation) : undefined;
      if (step.kind === 'ablation' && !abl) throw new Error(`schedule names an ablation that is not in the catalog run: ${step.ablation}`);
      let before: SceneFingerprint | null = null;
      let applyInfo: unknown;
      if (abl) {
        before = (await page.evaluate(fingerprintTask())) as SceneFingerprint;
        applyInfo = await page.evaluate(abl.apply);
      }
      await page.waitForTimeout(opts.settleMs);
      if (abl) await page.evaluate(abl.apply);
      await page.evaluate(resetFrameRecorderTask());
      await page.waitForTimeout(opts.sliceMs);
      const rec = (await page.evaluate(readFrameRecorderTask())) as FrameRecording | null;
      if (!rec) throw new Error('the frame recorder vanished from the page during a slice');
      const observations: Record<string, number> = {};
      for (const a of abl ? [abl] : ablations) observations[a.name] = (await page.evaluate(a.control.observe)) as number;
      let revertInfo: unknown;
      let restoreDiff: string[] = [];
      if (abl && before) {
        revertInfo = await page.evaluate(abl.revert);
        const after = (await page.evaluate(fingerprintTask())) as SceneFingerprint;
        restoreDiff = diffFingerprints(before, after, { tolerant: opts.tolerantFingerprint });
      }
      out.push({ step, frames: rec.frames, context: rec.context, observations, applyInfo, revertInfo, restoreDiff });
      log(`slice ${step.index + 1}/${schedule.length} ${step.kind === 'base' ? 'base' : step.ablation} frames ${rec.frames.length}`);
    }
  } finally {
    await page.evaluate(uninstallFrameRecorderTask());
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

/** The base/base noise floor of one metric: `arm` = slices per arm; needs at least 2*arm base series. */
export function floorOf(baseSeries: readonly number[][], arm: number, seed: number): NoiseFloor {
  if (baseSeries.length < 2 * arm) throw new Error(`noise floor needs at least ${2 * arm} base slices for arms of ${arm}, got ${baseSeries.length}`);
  const rnd = mulberry32(seed);
  const deltas: number[] = [];
  for (let k = 0; k < FLOOR_PAIRS; k++) {
    const idx = shuffled(baseSeries.length, rnd);
    const a = idx.slice(0, arm).map((i) => baseSeries[i] as number[]);
    const b = idx.slice(arm, 2 * arm).map((i) => baseSeries[i] as number[]);
    deltas.push(diffOfMedians(a, b, { seed: seed + k + 1, iters: MIN_BOOTSTRAP_ITERS }).deltaMs);
  }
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
  control: ControlJudgement & { quantity: string; base: number[]; ablated: number[] };
  /** Scene fingerprint differences across every ablation slice (empty = each revert restored the scene). */
  restore: string[];
  slices: number;
  /** Primary metric (work), present unless refused. */
  work?: MetricRow;
  /** Every other metric: phases and the render split. */
  phases?: Record<string, MetricRow>;
  attribution?: Attribution;
  /** Counts and apply info: context only, never cost. */
  context: Record<string, unknown>;
}

export interface AblateAnalysis {
  noiseFloors: Record<string, { value: number; pairs: number; sessionsPerArm: number }>;
  ablations: Record<string, AblationRow>;
  baseSlices: number;
}

function ctxMedian(frames: readonly RecordedFrame[], key: 'drawCalls' | 'triangles'): number | null {
  const v = frames.map((f) => f.context[key]).filter((x): x is number => typeof x === 'number');
  return v.length ? median(v) : null;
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
    const restore = [...new Set(mine.flatMap((r) => r.restoreDiff))];
    const first = mine[0];
    const pairedBase = mine.map((r) => records[r.step.index - 1]);
    const baseFrames = pairedBase.flatMap((r) => r.frames);
    const ablFrames = mine.flatMap((r) => r.frames);
    const context: Record<string, unknown> = {
      apply: first?.applyInfo ?? null,
      recorderContext: first?.context ?? {},
      drawCalls: { base: ctxMedian(baseFrames, 'drawCalls'), ablated: ctxMedian(ablFrames, 'drawCalls') },
      triangles: { base: ctxMedian(baseFrames, 'triangles'), ablated: ctxMedian(ablFrames, 'triangles') },
    };
    const row: AblationRow = {
      refused: false,
      control: { ...judged, quantity: abl.control.quantity, base: baseObs, ablated: ablObs },
      restore, slices: mine.length, context,
    };
    if (mine.length < opts.cycles) { row.refused = true; row.reason = `only ${mine.length} ablation slices recorded, expected ${opts.cycles}`; }
    // A revert that left the scene changed is the root cause of a later base slice's odd control reading, so it is reported first.
    else if (restore.length > 0) { row.refused = true; row.reason = `revert did not restore the scene: ${restore.slice(0, 5).join('; ')}`; }
    else if (!judged.ok) { row.refused = true; row.reason = `control failed: ${judged.reason}`; }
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
  return { noiseFloors, ablations: rows, baseSlices: baseRecords.length };
}
