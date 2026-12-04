/**
 * perf-ab orchestration (plan: docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4 PR6 and section 7, owner LEAN defaults 2026-12-04).
 * Pure of I/O: the browser, the builds, the floor files and the ablate results come in through `AbDeps`, so every rule here runs against fakes.
 * Every median, CI, floor and verdict is perf-stats (tools/lib/perf-stats.ts); this file computes none of them.
 *
 * The lean procedure
 *   1. FLOOR: every scenario needs a fresh stored A/A floor (tools/lib/perf-floor.ts). Missing or stale means `not-comparable` (reason says which);
 *      a candidate run never builds one (`--aa` does). No scenario with a usable floor means no login at all.
 *   2. SCREEN (optional, `--screen <ablation>`): the latest perf-ablate result for the scenario and ablation (under 7 days old, else one is run with
 *      SCREEN_SLICES slices) gives the targeted cost. When the cost's CI upper bound is below `minTargetMs`, the scenario is `screened-out` and
 *      never logs in.
 *   3. SESSIONS: base and candidate sessions alternate in the ABBA sequence, cut in pairs: pair 0 = base,cand; pair 1 = cand,base; pair 2 = base,cand ...
 *      (two consecutive pairs are one ABBA block). The run starts with START_SESSIONS pairs (3 sessions per arm), looks, and adds ONE pair (one session
 *      per arm) at a time while any scenario is undecided, up to maxSessions per arm. All scenarios run in every session (one login).
 *   4. STOP EARLY: after each look a scenario is decided when (a) a verdict that survives the interim rule says improved / regressed, (b) the pixel
 *      evidence says pixels-changed or undecidable, (c) |delta| is within NEUTRAL_STOP_FRAC x the floor (neutral: not worth more sessions), or (d) it is the
 *      final look (n = maxSessions): the plain perf-stats verdict. A decided scenario is frozen: it is not looked at again.
 *   5. OPTIONAL STOPPING IS CORRECTED: looking after every pair and stopping on the first significant look inflates the false-positive rate of the
 *      plain rule (the plain perf-stats verdict at each look). Interim looks (n < maxSessions) therefore judge against floor * INTERIM_FLOOR_MULT, still through
 *      compareArms. The multiplier is calibrated by the seeded simulation in tools/perf-ab.selftest.ts, which drives THIS runAb with fake sessions and
 *      requires the A/A false-positive rate of the whole procedure to stay at or below 5% (and mutates the multiplier to 1 to prove it matters).
 *   6. BUDGET: `budgetMs` is charged with each session's wall time and with a screening ablate run. Before each pair the run checks that an estimated pair
 *      (twice the slowest session so far, or the constant estimate before any) still fits; if not it stops and every undecided scenario is
 *      `undecided (budget)` with the numbers measured so far. The budget is never extended. Builds and lock waits are NOT charged (they are not measurement).
 *   7. POPULATION GATE per session: each scenario's fingerprint in every session is compared with the first session's; drift makes that scenario
 *      `not-comparable` (the other scenarios go on).
 *   8. HEAVY CAPTURES ONCE PER ARM: the CPU profile window and the pixel capture are requested only in the first session of each arm (`--no-pixels` drops pixels).
 */
import { comparable, DEFAULT_MIN_ABS, type Fingerprint } from './population.ts';
import { profileDiff } from './perf-profile-lib.ts';
import type { RecordedFrame } from './perf-frame-recorder.ts';
import { metricSeries } from './perf-ablate-lib.ts';
import type { PerfScenario } from './perf-scenario.ts';
import {
  type FloorFile, type FloorKeyParts, type FloorStore, buildFloorFile, floorKey, floorStatus,
} from './perf-floor.ts';
import {
  DEFAULT_MIN_AA_PAIRS, MIN_SESSIONS_PER_ARM, compareArms, diffOfMedians, median, type NoiseFloor, type PixelEvidence, type StatResult, type Verdict,
} from './perf-stats.ts';

export const AB_SCHEMA = 1;
export const START_SESSIONS = 3;
export const DEFAULT_MAX_SESSIONS = 6;
export const DEFAULT_BUDGET_MIN = 20;
export const DEFAULT_AA_BUDGET_MIN = 45;
export const DEFAULT_MIN_TARGET_MS = 0.5;
export const DEFAULT_MAX_SCENARIOS = 2;
export const SCREEN_MAX_AGE_DAYS = 7;
export const SCREEN_SLICES = 8;
export const DEFAULT_BOOT_ITERS = 2000;
export const DEFAULT_SEED = 20261204;
/**
 * Interim looks (before the last allowed one) judge against floor * this. Calibrated by tools/perf-ab.selftest.ts (the A/A false-positive rate
 * of the whole procedure, two scenarios, stays at or below 5%); the number and the measured rates are recorded in the plan doc, section 7.
 */
export const INTERIM_FLOOR_MULT = 2.5;
/** The last allowed look judges against floor * this: it absorbs the estimation error of a floor pooled from about 10 A/A sessions (see the selftest). */
export const FINAL_FLOOR_MULT = 1.5;
/**
 * Early NEUTRAL stop: at an interim look, |delta| at or below this fraction of the floor ends the scenario as neutral. A CI-inside-the-floor rule was
 * tried first and never fires at 3-5 sessions per arm (a bootstrap over three session medians spans their whole range, wider than the floor), so the
 * lean run would always have gone to the cap. The cost is power for effects near the floor, which the selftest reports (an effect of twice the floor
 * is missed rarely; one near the floor is a coin flip at 6 per arm anyway).
 */
export const NEUTRAL_STOP_FRAC = 0.5;
/** A population radius / tolerance for scenarios without `population.expect`. */
export const DEFAULT_POP_RADIUS_M = 60;
export const DEFAULT_POP_TOLERANCE_PCT = 10;

// Wall-time constants behind the estimates (seconds). Login = the 1 minute the plan measures; a scenario costs its own settle + recorder window + the teleport/pin overhead.
export const LOGIN_S = 60;
export const GOTO_OVERHEAD_S = 15;
/** One CPU-profile window and one pixel capture, charged to the first session of each arm. */
export const PROFILE_WINDOW_S = 10;
export const PIXEL_CAPTURE_S = 5;

export type AbVerdict = Verdict | 'screened-out' | 'undecided (budget)';
export type Side = 'base' | 'cand';

// ---------------------------------------------------------------------------------------------------------------------
// Session contract (what a live or fake runner returns)

export interface SessionScenarioData {
  /** Per-frame WORK ms (the FRAME_PHASES summed: never the vsync rAF interval). */
  workFrames: number[];
  /** Per-frame ms per cost key (phases, render.matrix, render.submit). */
  phases: Record<string, number[]>;
  /** Population fingerprint at the end of the recorder window (null when it could not be read). */
  fingerprint: Fingerprint | null;
  /** Counts: never cost. */
  context: Record<string, unknown>;
  /** selfMsPerFrame by symbolicated function key, present only when the request asked for a profile. */
  profile?: Record<string, number>;
  /** The frozen, masked capture, present only when the request asked for pixels. */
  pixels?: { png: Buffer; maskedPct: number };
}

export interface SessionRequest {
  side: Side;
  sha: string;
  /** Index of this session within its arm. */
  index: number;
  scenarios: PerfScenario[];
  /** The CPU-profile window: true only for the first session of each arm. */
  profile: boolean;
  /** The pixel capture: true only for the first session of each arm (every `--aa` session), never with --no-pixels. */
  pixels: boolean;
}

export interface SessionRun {
  scenarios: Record<string, SessionScenarioData>;
  /** Wall ms this session took (login included): what the budget is charged. */
  wallMs: number;
  /** Whatever the preflight / machine record said for this session (informational). */
  note?: Record<string, unknown>;
}

export type SessionRunner = (req: SessionRequest) => Promise<SessionRun>;

/** The per-frame series of a recording: work (primary), and every cost key. The only place frames become numbers for stats. */
export function seriesOfFrames(frames: readonly RecordedFrame[]): { workFrames: number[]; phases: Record<string, number[]> } {
  const keys = Object.keys(frames[0]?.cost ?? {}).filter((k) => k !== 'rafIntervalMs' && k !== 'frameIntervalMs');
  const phases: Record<string, number[]> = {};
  for (const k of keys) phases[k] = metricSeries(frames, k);
  return { workFrames: metricSeries(frames, 'work'), phases };
}

// ---------------------------------------------------------------------------------------------------------------------
// Order, estimates

/** Side order of session `slot` (0 or 1) in pair `pair`: pairs alternate base,cand / cand,base, so two pairs make one ABBA block. */
export function pairOrder(pair: number): [Side, Side] {
  return pair % 2 === 0 ? ['base', 'cand'] : ['cand', 'base'];
}

/** The expected wall time of one session, seconds: login + each scenario's goto overhead, settle and recorder window. */
export function sessionWallEstimateS(scenarios: readonly Pick<PerfScenario, 'measure'>[], extras: { profile?: boolean; pixels?: boolean } = {}): number {
  let s = LOGIN_S;
  for (const sc of scenarios) s += GOTO_OVERHEAD_S + sc.measure.settleMs / 1000 + sc.measure.secs + (extras.profile ? PROFILE_WINDOW_S : 0) + (extras.pixels ? PIXEL_CAPTURE_S : 0);
  return s;
}

/** Estimated wall minutes of a run that stops at `perArm` sessions per arm (the first session of each arm carries the profile and pixel windows). */
export function runWallEstimateMin(scenarios: readonly Pick<PerfScenario, 'measure'>[], perArm: number, pixels = true): number {
  const plain = sessionWallEstimateS(scenarios);
  const heavy = sessionWallEstimateS(scenarios, { profile: true, pixels });
  return (2 * (perArm - 1) * plain + 2 * heavy) / 60;
}

// ---------------------------------------------------------------------------------------------------------------------
// One look

export interface LookInput {
  base: number[][];
  cand: number[][];
  floor: NoiseFloor;
  pixels?: PixelEvidence;
  /** The last look the run may take (n = maxSessions): judged against floor * finalMult, and nothing is left undecided. */
  final: boolean;
  interimMult: number;
  finalMult: number;
  seed: number;
  iters: number;
}

export interface LookOutput {
  /** The plain perf-stats comparison (the floor as stored). */
  stat: StatResult;
  decided: boolean;
  verdict: Verdict | null;
  why: string;
}

export function decideLook(i: LookInput): LookOutput {
  const opts = { seed: i.seed, iters: i.iters, pixels: i.pixels };
  const stat = compareArms(i.base, i.cand, i.floor, opts);
  if (stat.verdict === 'not-comparable') return { stat, decided: true, verdict: 'not-comparable', why: stat.reason ?? 'not comparable' };
  if (stat.verdict === 'pixels-changed' || stat.verdict === 'undecidable') return { stat, decided: true, verdict: stat.verdict, why: 'pixel evidence decides' };
  if (i.final) {
    const fin = i.finalMult === 1 ? stat : compareArms(i.base, i.cand, { ...i.floor, value: i.floor.value * i.finalMult }, opts);
    return { stat, decided: true, verdict: fin.verdict, why: `final look: perf-stats verdict against floor x ${i.finalMult}` };
  }
  const strict = compareArms(i.base, i.cand, { ...i.floor, value: i.floor.value * i.interimMult }, opts);
  if (strict.verdict === 'improved' || strict.verdict === 'regressed') return { stat, decided: true, verdict: strict.verdict, why: `survives the interim rule (floor x ${i.interimMult})` };
  if (Math.abs(stat.deltaMs) <= NEUTRAL_STOP_FRAC * i.floor.value) return { stat, decided: true, verdict: 'neutral', why: `|delta| is within ${NEUTRAL_STOP_FRAC} x the floor: stop early, neutral` };
  return { stat, decided: false, verdict: null, why: 'not decided' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Screening

export interface AblateEvidence {
  file: string;
  /** ISO time of the ablate run. */
  at: string;
  /** The targeted cost, ms per frame (positive = the kind costs this much): minus perf-ablate's deltaMs. */
  costMs: number;
  /** The cost's CI: [low, high] = minus perf-ablate's [ci95[1], ci95[0]]. */
  costCi95: [number, number];
}

export interface ScreenDeps {
  /** The latest usable perf-ablate row for this scenario and ablation no older than maxAgeMs, or null. */
  latest(scenario: string, ablation: string, maxAgeMs: number, now: Date): AblateEvidence | null;
  /** Run perf-ablate (SCREEN_SLICES slices) for the pair; its result is then visible to `latest`. exitCode follows the perf-lab convention. */
  runAblate(scenario: string, ablation: string, slices: number): Promise<{ exitCode: number; wallMs: number }>;
}

/** The latest usable `work` row of one ablation in perf-ablate result JSONs (a parsed ablate.json each), judged by `at`. Pure. */
export function pickLatestAblate(results: readonly { file: string; json: unknown }[], scenario: string, ablation: string, maxAgeMs: number, now: Date): AblateEvidence | null {
  let best: AblateEvidence | null = null;
  for (const { file, json } of results) {
    const j = json as { kind?: string; scenario?: string; at?: string; ablations?: Record<string, { refused?: boolean; work?: { deltaMs: number; ci95: [number, number] } }> } | null;
    if (!j || j.kind !== 'ablate' || j.scenario !== scenario || typeof j.at !== 'string') continue;
    const row = j.ablations?.[ablation];
    if (!row || row.refused || !row.work) continue;
    const age = now.getTime() - new Date(j.at).getTime();
    if (!Number.isFinite(age) || age > maxAgeMs || age < -60_000) continue;
    if (best && new Date(best.at).getTime() >= new Date(j.at).getTime()) continue;
    best = { file, at: j.at, costMs: -row.work.deltaMs, costCi95: [-row.work.ci95[1], -row.work.ci95[0]] };
  }
  return best;
}

export class RunStop extends Error {
  constructor(readonly exitCode: number, message: string) { super(message); }
}

// ---------------------------------------------------------------------------------------------------------------------
// Config, result

export interface AbConfig {
  base: string;
  cand: string;
  label: string;
  startSessions: number;
  maxSessions: number;
  budgetMs: number;
  screen?: string;
  minTargetMs: number;
  noPixels: boolean;
  seed: number;
  bootIters: number;
  interimMult: number;
  finalMult: number;
  /** Constant estimate of one session's wall ms before any is observed (default from the scenarios' measure windows). */
  estimateSessionMs?: number;
  /** Skip the per-phase breakdown (a bootstrap per phase): the calibration simulation does not read it. */
  skipPhases?: boolean;
}

export interface AbDeps {
  scenarios: PerfScenario[];
  runSession: SessionRunner;
  floors: FloorStore;
  /** The machine part of every floor key (perf-floor machineFingerprint) and the hash of a scenario's settings. */
  machine: string;
  settingsHash: (s: PerfScenario) => string;
  /** Percent of (unmasked) pixels that differ between two captures. */
  comparePixels: (a: Buffer, b: Buffer) => number;
  screen?: ScreenDeps;
  /** Runs once, after the floors and the screening, right before the first session (the CLI builds the shas and starts the static server here). */
  beforeSessions?: () => Promise<void>;
  now: () => Date;
  log: (s: string) => void;
}

export interface PhaseDelta { deltaMs: number; ci95: [number, number] }
export interface ProfileMover { fn: string; baseMsPerFrame: number; candMsPerFrame: number; deltaMsPerFrame: number }

export interface AbScenarioResult {
  verdict: AbVerdict;
  /** Why, for not-comparable / undecided / screened-out; the look rule for a decided verdict. */
  reason: string;
  sessionsPerArm: number;
  /** The primary metric (per-frame work): the plain perf-stats comparison at the last look. Absent when fewer than 3 sessions per arm ran. */
  frame?: StatResult;
  phases?: Record<string, PhaseDelta>;
  /** One capture per arm: indicative, not a statistic. */
  profileMovers?: ProfileMover[];
  pixels?: { diffPct: number; aaFloorPct: number | null; maskedPct: { base: number; cand: number } };
  screen?: { ablation: string; costMs: number; costCi95: [number, number]; minTargetMs: number; source: string };
  floor?: { key: string; value: number; pairs: number; sessionsPerArm: number; startedAt: string };
  /** Counts of the last base and candidate session: context only, never cost. */
  context?: { base: Record<string, unknown>; cand: Record<string, unknown> };
  decidedAtSessionsPerArm?: number;
}

export interface AbResult {
  schema: typeof AB_SCHEMA;
  kind: 'ab';
  label: string;
  base: string;
  cand: string;
  at: string;
  options: { startSessions: number; maxSessions: number; budgetMin: number; screen: string | null; minTargetMs: number; noPixels: boolean; interimFloorMult: number; finalFloorMult: number; seed: number };
  verdict: AbVerdict;
  scenarios: Record<string, AbScenarioResult>;
  sessions: { side: Side; index: number; wallMs: number }[];
  budget: { budgetMs: number; spentMs: number; stoppedBy: 'decided' | 'max-sessions' | 'budget' | 'no-live-scenario' };
  notes: string[];
}

const NOTES = [
  'deltaMs is candidate minus base in ms per frame of the primary metric (per-frame WORK time, the frame phases summed): NEGATIVE means the candidate is faster.',
  'every number is perf-stats: the CI resamples whole SESSIONS, and a verdict needs the CI to exclude 0 AND |delta| above the stored A/A floor.',
  'sessions run in the ABBA sequence in pairs; the run starts at 3 per arm and adds one pair at a time while undecided. Interim looks use floor x the calibrated multiplier (optional stopping inflates false positives); the last allowed look uses the plain floor.',
  'the CPU profile and the pixel capture happen once per arm (first session of each). profileMovers is one capture per arm: indicative, not a statistic.',
  'counts under context are never cost.',
  'budget is charged with session wall time and a screening ablate run, not with builds or lock waits.',
];

function expectWcids(s: PerfScenario): string[] { return Object.keys(s.population.expect?.byWcid ?? {}); }
function popTol(s: PerfScenario): number { return s.population.expect?.tolerancePct ?? DEFAULT_POP_TOLERANCE_PCT; }

/** Overall verdict of a multi-scenario run: the worst finding wins (regressed first); all screened-out means screened-out. */
export function overallVerdict(vs: readonly AbVerdict[]): AbVerdict {
  if (vs.length === 0) return 'not-comparable';
  if (vs.every((v) => v === 'screened-out')) return 'screened-out';
  const order: AbVerdict[] = ['regressed', 'pixels-changed', 'improved', 'undecided (budget)', 'undecidable', 'not-comparable', 'neutral'];
  for (const o of order) if (vs.includes(o)) return o;
  return 'neutral';
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

export async function runAb(cfg: AbConfig, deps: AbDeps): Promise<{ result: AbResult; exitCode: number }> {
  if (!Number.isInteger(cfg.startSessions) || cfg.startSessions < MIN_SESSIONS_PER_ARM) throw new Error(`start sessions must be an integer >= ${MIN_SESSIONS_PER_ARM}, got ${cfg.startSessions}`);
  if (!Number.isInteger(cfg.maxSessions) || cfg.maxSessions < cfg.startSessions) throw new Error(`max sessions (${cfg.maxSessions}) must be at least the start (${cfg.startSessions})`);
  const log = deps.log;
  const now = deps.now();
  const sc = deps.scenarios;
  const res: Record<string, AbScenarioResult> = {};
  const live = new Set<string>(); // scenarios still being measured: floor present, not screened out, not dead, not yet decided
  const floors = new Map<string, { file: FloorFile; floor: NoiseFloor }>();
  let spent = 0;

  // 1. floors
  for (const s of sc) {
    const parts: FloorKeyParts = { machine: deps.machine, scenario: s.name, settingsHash: deps.settingsHash(s), sessionsPerArm: cfg.startSessions };
    const key = floorKey(parts);
    const file = deps.floors.read(key);
    const st = floorStatus(file, now);
    if (st.state !== 'fresh' || !file || !file.floor) {
      res[s.name] = { verdict: 'not-comparable', reason: st.state === 'stale' ? `floor stale: ${st.reason}` : `floor ${st.state}: ${st.reason}`, sessionsPerArm: 0 };
      log(`[perf-ab] ${s.name}: not-comparable (${res[s.name].reason})`);
      continue;
    }
    floors.set(s.name, { file, floor: file.floor });
    live.add(s.name);
    res[s.name] = { verdict: 'neutral', reason: '', sessionsPerArm: 0, floor: { key, value: file.floor.value, pairs: file.floor.pairs, sessionsPerArm: file.floor.sessionsPerArm, startedAt: file.startedAt } };
  }

  // 2. screening
  if (cfg.screen && live.size) {
    const sd = deps.screen;
    if (!sd) throw new Error('--screen needs screening deps');
    for (const s of sc) {
      if (!live.has(s.name)) continue;
      const maxAge = SCREEN_MAX_AGE_DAYS * 86_400_000;
      let ev = sd.latest(s.name, cfg.screen, maxAge, now);
      if (!ev) {
        log(`[perf-ab] ${s.name}: no ${cfg.screen} ablate result under ${SCREEN_MAX_AGE_DAYS} days old; running perf-ablate with ${SCREEN_SLICES} slices`);
        const r = await sd.runAblate(s.name, cfg.screen, SCREEN_SLICES);
        spent += r.wallMs;
        if (r.exitCode !== 0) throw new RunStop(r.exitCode, `the screening perf-ablate run for ${s.name} / ${cfg.screen} exited ${r.exitCode}`);
        ev = sd.latest(s.name, cfg.screen, maxAge, now);
        if (!ev) throw new RunStop(3, `the screening perf-ablate run for ${s.name} / ${cfg.screen} left no usable row (refused or missing)`);
      }
      res[s.name].screen = { ablation: cfg.screen, costMs: ev.costMs, costCi95: ev.costCi95, minTargetMs: cfg.minTargetMs, source: ev.file };
      if (ev.costCi95[1] < cfg.minTargetMs) {
        live.delete(s.name);
        res[s.name].verdict = 'screened-out';
        res[s.name].reason = `the targeted cost (${cfg.screen}) is at most ${ev.costCi95[1].toFixed(3)} ms per frame (CI upper bound), below the ${cfg.minTargetMs} ms threshold: the A/B was skipped`;
        log(`[perf-ab] ${s.name}: screened-out (${res[s.name].reason})`);
      }
    }
  }

  const sessionsLog: AbResult['sessions'] = [];
  let stoppedBy: AbResult['budget']['stoppedBy'] = 'no-live-scenario';
  const base: SessionRun[] = [];
  const cand: SessionRun[] = [];
  const refFp = new Map<string, Fingerprint | null>();
  const pixelEv: Record<string, { baseAt: Buffer; candAt: Buffer; masked: { base: number; cand: number } } | undefined> = {};
  const profiles: Record<string, { base?: Record<string, number>; cand?: Record<string, number> }> = {};
  let maxSessionMs = cfg.estimateSessionMs ?? sessionWallEstimateS(sc, {}) * 1000;
  const sceneNames = sc.filter((s) => live.has(s.name)).map((s) => s.name);
  const scenByName = new Map(sc.map((s) => [s.name, s]));

  const seriesOf = (arm: SessionRun[], name: string): number[][] => arm.map((r) => r.scenarios[name].workFrames);

  const drop = (name: string, reason: string): void => {
    live.delete(name);
    res[name].verdict = 'not-comparable';
    res[name].reason = reason;
    log(`[perf-ab] ${name}: not-comparable (${reason})`);
  };

  /** Per-phase deltas over the first `n` sessions of each arm (the scenario's own sample: a decided scenario is frozen at its decision). */
  const finalize = (name: string, n: number): void => {
    const d = res[name];
    d.sessionsPerArm = n;
    if (n < MIN_SESSIONS_PER_ARM || cfg.skipPhases) return;
    const phases: Record<string, PhaseDelta> = {};
    for (const k of Object.keys(base[0].scenarios[name].phases)) {
      if (k === 'rafIntervalMs' || k === 'frameIntervalMs') continue;
      const dd = diffOfMedians(base.slice(0, n).map((r) => r.scenarios[name].phases[k]), cand.slice(0, n).map((r) => r.scenarios[name].phases[k]), { seed: cfg.seed, iters: cfg.bootIters });
      phases[k] = { deltaMs: dd.deltaMs, ci95: dd.ci95 };
    }
    d.phases = phases;
  };

  const pixelsOf = (name: string): PixelEvidence | undefined => {
    const p = pixelEv[name];
    if (!p) return undefined;
    const aa = floors.get(name)?.file.pixelAaFloorPct;
    return { diffPct: deps.comparePixels(p.baseAt, p.candAt), aaFloorPct: aa ?? Number.NaN };
  };

  let pair = 0;
  let perArm = 0;
  if (live.size) {
    await deps.beforeSessions?.();
    stoppedBy = 'max-sessions';
    const arms = { base: base, cand: cand };
    for (;;) {
      // budget: an estimated pair must still fit
      if (spent + 2 * maxSessionMs > cfg.budgetMs) { stoppedBy = 'budget'; break; }
      for (const side of pairOrder(pair)) {
        const arm = arms[side];
        const first = arm.length === 0;
        const run = await deps.runSession({
          side, sha: side === 'base' ? cfg.base : cfg.cand, index: arm.length, scenarios: sc.filter((s) => live.has(s.name)),
          profile: first, pixels: first && !cfg.noPixels,
        });
        arm.push(run);
        spent += run.wallMs;
        maxSessionMs = Math.max(maxSessionMs, run.wallMs);
        sessionsLog.push({ side, index: arm.length - 1, wallMs: run.wallMs });
        // per-session population gate + heavy captures
        for (const name of [...live]) {
          const data = run.scenarios[name];
          if (!data) { drop(name, `${side} session ${arm.length - 1} returned no data for the scenario`); continue; }
          const fp = data.fingerprint;
          if (!fp) { drop(name, `${side} session ${arm.length - 1}: the population could not be read`); continue; }
          if (!refFp.has(name)) refFp.set(name, fp);
          else {
            const s = scenByName.get(name)!;
            const cmp = comparable(refFp.get(name)!, fp, popTol(s), DEFAULT_MIN_ABS, expectWcids(s));
            if (!cmp.comparable) { drop(name, `population drift in ${side} session ${arm.length - 1}: ${cmp.reasons.join('; ')}`); continue; }
          }
          if (first && data.profile) (profiles[name] ??= {})[side] = data.profile;
          if (first && data.pixels) {
            const e = (pixelEv[name] ??= { baseAt: Buffer.alloc(0), candAt: Buffer.alloc(0), masked: { base: 0, cand: 0 } });
            if (side === 'base') { e.baseAt = data.pixels.png; e.masked.base = data.pixels.maskedPct; } else { e.candAt = data.pixels.png; e.masked.cand = data.pixels.maskedPct; }
          }
        }
        if (live.size === 0) break;
      }
      pair++;
      perArm = Math.min(base.length, cand.length);
      if (live.size === 0) { stoppedBy = 'no-live-scenario'; break; }
      if (perArm < cfg.startSessions) continue;
      // a look
      const finalLook = perArm >= cfg.maxSessions;
      for (const name of [...live]) {
        const fl = floors.get(name)!;
        const out = decideLook({ base: seriesOf(base, name), cand: seriesOf(cand, name), floor: fl.floor, pixels: pixelsOf(name), final: finalLook, interimMult: cfg.interimMult, finalMult: cfg.finalMult, seed: cfg.seed, iters: cfg.bootIters });
        const d = res[name];
        d.frame = out.stat;
        d.sessionsPerArm = perArm;
        if (out.decided) {
          live.delete(name);
          d.verdict = out.verdict!;
          d.reason = out.verdict === 'not-comparable' ? (out.stat.reason ?? out.why) : out.why;
          d.decidedAtSessionsPerArm = perArm;
          log(`[perf-ab] ${name}: ${d.verdict} at ${perArm} sessions per arm (${out.why})`);
        }
      }
      if (live.size === 0) { stoppedBy = 'decided'; break; }
      if (finalLook) break;
    }
    // budget stop: every undecided scenario gets what was measured
    if (stoppedBy === 'budget') {
      for (const name of [...live]) {
        const d = res[name];
        d.verdict = 'undecided (budget)';
        d.sessionsPerArm = Math.min(base.length, cand.length);
        if (d.sessionsPerArm >= MIN_SESSIONS_PER_ARM) {
          const fl = floors.get(name)!;
          d.frame = compareArms(seriesOf(base, name).slice(0, d.sessionsPerArm), seriesOf(cand, name).slice(0, d.sessionsPerArm), fl.floor, { seed: cfg.seed, iters: cfg.bootIters, pixels: pixelsOf(name) });
        }
        d.reason = `budget (${Math.round(cfg.budgetMs / 60000)} min) used up after ${d.sessionsPerArm} sessions per arm (${Math.round(spent / 1000)} s spent); an estimated further pair would not fit`;
        log(`[perf-ab] ${name}: undecided (budget): ${d.reason}`);
      }
    }
  }

  // per-scenario details (a decided scenario is frozen at the look that decided it; a dropped or screened-out one has none)
  const n = Math.min(base.length, cand.length);
  for (const s of sc) {
    const d = res[s.name];
    if (d.verdict === 'screened-out' || !floors.has(s.name) || (d.verdict === 'not-comparable' && !d.frame)) continue;
    const k = Math.min(d.sessionsPerArm || n, n);
    if (k >= 1 && base[0]?.scenarios[s.name] && cand[0]?.scenarios[s.name]) {
      d.context = { base: base[k - 1].scenarios[s.name].context, cand: cand[k - 1].scenarios[s.name].context };
      const pe = pixelEv[s.name];
      if (pe && pe.baseAt.length && pe.candAt.length) {
        d.pixels = { diffPct: deps.comparePixels(pe.baseAt, pe.candAt), aaFloorPct: floors.get(s.name)!.file.pixelAaFloorPct, maskedPct: pe.masked };
      }
      const pr = profiles[s.name];
      if (pr?.base && pr?.cand) {
        d.profileMovers = profileDiff([new Map(Object.entries(pr.base))], [new Map(Object.entries(pr.cand))], 0).slice(0, 12)
          .map((r) => ({ fn: r.key, baseMsPerFrame: r.a, candMsPerFrame: r.b, deltaMsPerFrame: r.delta }));
      }
    }
    if (k >= MIN_SESSIONS_PER_ARM) finalize(s.name, k);
  }

  const verdicts = sc.map((s) => res[s.name].verdict);
  const result: AbResult = {
    schema: AB_SCHEMA, kind: 'ab', label: cfg.label, base: cfg.base, cand: cfg.cand, at: now.toISOString(),
    options: { startSessions: cfg.startSessions, maxSessions: cfg.maxSessions, budgetMin: cfg.budgetMs / 60000, screen: cfg.screen ?? null, minTargetMs: cfg.minTargetMs, noPixels: cfg.noPixels, interimFloorMult: cfg.interimMult, finalFloorMult: cfg.finalMult, seed: cfg.seed },
    verdict: overallVerdict(verdicts), scenarios: res, sessions: sessionsLog,
    budget: { budgetMs: cfg.budgetMs, spentMs: spent, stoppedBy }, notes: NOTES,
  };
  const exitCode = result.verdict === 'not-comparable' ? 3 : 0;
  return { result, exitCode };
}

// ---------------------------------------------------------------------------------------------------------------------
// --aa: build or extend a floor

export interface AaConfig {
  base: string;
  label: string;
  sessionsPerArm: number;
  /** Sessions the pool should hold. */
  pool: number;
  budgetMs: number;
  noPixels: boolean;
  seed: number;
}

export interface AaStore extends FloorStore {
  readPng(key: string, i: number): Buffer | null;
  writePng(key: string, i: number, png: Buffer): void;
}

export interface AaResult {
  schema: typeof AB_SCHEMA;
  kind: 'aa';
  label: string;
  base: string;
  at: string;
  floors: Record<string, { key: string; sessions: number; floor: NoiseFloor | null; pixelAaFloorPct: number | null; extended: boolean }>;
  sessions: { index: number; wallMs: number }[];
  budget: { budgetMs: number; spentMs: number; stoppedBy: 'pool-full' | 'budget' };
}

/**
 * Build or extend the A/A floors for the scenarios: base-vs-base sessions (every session captures pixels unless noPixels) until each pool holds
 * `pool` sessions or the budget runs out. A fresh floor is extended; a stale or missing one starts over. The pool is saved even when the budget
 * cuts the run short (its floor stays null until 20 distinct splits exist).
 */
export async function runAa(cfg: AaConfig, deps: Omit<AbDeps, 'screen' | 'comparePixels'> & { floors: AaStore; comparePixels: (a: Buffer, b: Buffer) => number }): Promise<{ result: AaResult; exitCode: number }> {
  if (!Number.isInteger(cfg.sessionsPerArm) || cfg.sessionsPerArm < MIN_SESSIONS_PER_ARM) throw new Error(`--sessions must be an integer >= ${MIN_SESSIONS_PER_ARM} for --aa, got ${cfg.sessionsPerArm}`);
  if (cfg.pool < 2 * cfg.sessionsPerArm) throw new Error(`the A/A pool (${cfg.pool}) must hold at least ${2 * cfg.sessionsPerArm} sessions for arms of ${cfg.sessionsPerArm}`);
  const now = deps.now();
  const sc = deps.scenarios;
  const plan = new Map<string, { parts: FloorKeyParts; key: string; existing: FloorFile | null; keep: boolean }>();
  for (const s of sc) {
    const parts: FloorKeyParts = { machine: deps.machine, scenario: s.name, settingsHash: deps.settingsHash(s), sessionsPerArm: cfg.sessionsPerArm };
    const key = floorKey(parts);
    const existing = deps.floors.read(key);
    const keep = !!existing && floorStatus(existing, now).state !== 'stale';
    plan.set(s.name, { parts, key, existing, keep });
  }
  const have = Math.min(...sc.map((s) => (plan.get(s.name)!.keep ? plan.get(s.name)!.existing!.sessions.length : 0)));
  const want = Math.max(0, cfg.pool - have);
  const fresh: SessionRun[] = [];
  let spent = 0;
  let maxMs = sessionWallEstimateS(sc, { pixels: !cfg.noPixels }) * 1000;
  let stoppedBy: AaResult['budget']['stoppedBy'] = 'pool-full';
  const log = deps.log;
  const sessionsLog: AaResult['sessions'] = [];
  if (want > 0) await deps.beforeSessions?.();
  for (let i = 0; i < want; i++) {
    if (spent + maxMs > cfg.budgetMs) { stoppedBy = 'budget'; break; }
    const run = await deps.runSession({ side: 'base', sha: cfg.base, index: have + i, scenarios: sc, profile: false, pixels: !cfg.noPixels });
    fresh.push(run);
    spent += run.wallMs;
    maxMs = Math.max(maxMs, run.wallMs);
    sessionsLog.push({ index: have + i, wallMs: run.wallMs });
  }
  const floorsOut: AaResult['floors'] = {};
  for (const s of sc) {
    const p = plan.get(s.name)!;
    const poolStart = p.keep ? p.existing!.sessions.length : 0;
    const newSessions = fresh.map((r) => ({ median: median(r.scenarios[s.name].workFrames), at: now.toISOString(), sha: cfg.base }));
    // pixel pairs over every capture in the pool
    const pngs: (Buffer | null)[] = [];
    for (let i = 0; i < poolStart; i++) pngs.push(deps.floors.readPng(p.key, i));
    fresh.forEach((r, j) => { const png = r.scenarios[s.name].pixels?.png ?? null; pngs.push(png); if (png) deps.floors.writePng(p.key, poolStart + j, png); });
    const got = pngs.filter((x): x is Buffer => !!x);
    const diffs: number[] = [];
    for (let a = 0; a < got.length; a++) for (let b = a + 1; b < got.length; b++) diffs.push(deps.comparePixels(got[a], got[b]));
    const file = buildFloorFile({ parts: p.parts, existing: p.existing, now, newSessions, pixelPairDiffs: diffs, seed: cfg.seed });
    deps.floors.write(file);
    floorsOut[s.name] = { key: p.key, sessions: file.sessions.length, floor: file.floor, pixelAaFloorPct: file.pixelAaFloorPct, extended: p.keep };
    log(`[perf-ab --aa] ${s.name}: ${file.sessions.length} pooled sessions, floor ${file.floor ? file.floor.value.toFixed(3) + ' ms' : 'not yet (needs ' + DEFAULT_MIN_AA_PAIRS + ' distinct splits)'}, pixel floor ${file.pixelAaFloorPct === null ? 'none' : file.pixelAaFloorPct.toFixed(4) + ' %'}`);
  }
  const result: AaResult = { schema: AB_SCHEMA, kind: 'aa', label: cfg.label, base: cfg.base, at: now.toISOString(), floors: floorsOut, sessions: sessionsLog, budget: { budgetMs: cfg.budgetMs, spentMs: spent, stoppedBy } };
  return { result, exitCode: Object.values(floorsOut).every((f) => f.floor) ? 0 : 3 };
}


// ---------------------------------------------------------------------------------------------------------------------
// Report

const f3 = (x: number): string => x.toFixed(3);

/** The terminal / report.md summary: one block per scenario, the numbers a reviewer needs and the reason for any non-verdict. */
export function formatReport(r: AbResult): string[] {
  const L: string[] = [];
  L.push(`perf-ab ${r.base.slice(0, 9)} -> ${r.cand.slice(0, 9)} (${r.label}): ${r.verdict}`);
  L.push(`  sessions: ${r.sessions.length} (${r.budget.stoppedBy}), ${Math.round(r.budget.spentMs / 1000)} s of ${Math.round(r.budget.budgetMs / 1000)} s budget`);
  for (const [name, s] of Object.entries(r.scenarios)) {
    const head = s.verdict === 'not-comparable' || s.verdict === 'screened-out' || s.verdict === 'undecided (budget)' ? `${s.verdict} (${s.reason})` : s.verdict;
    L.push(`  ${name}: ${head}`);
    if (s.frame) {
      L.push(`    work delta ${f3(s.frame.deltaMs)} ms/frame  ci95 [${f3(s.frame.ci95[0])}, ${f3(s.frame.ci95[1])}]  floor ${f3(s.frame.noiseFloorMs)}  at ${s.sessionsPerArm} sessions per arm${s.frame.lowPower ? ' (low power)' : ''}${s.decidedAtSessionsPerArm ? '' : ' (not decided)'}`);
    }
    if (s.pixels) L.push(`    pixels: ${f3(s.pixels.diffPct)} % differ, A/A floor ${s.pixels.aaFloorPct === null ? 'none (undecidable)' : f3(s.pixels.aaFloorPct) + ' %'}, masked ${f3(s.pixels.maskedPct.base)} % / ${f3(s.pixels.maskedPct.cand)} %`);
    if (s.screen) L.push(`    screen ${s.screen.ablation}: cost ${f3(s.screen.costMs)} ms/frame, CI [${f3(s.screen.costCi95[0])}, ${f3(s.screen.costCi95[1])}], threshold ${s.screen.minTargetMs}`);
    for (const m of (s.profileMovers ?? []).slice(0, 3)) L.push(`    profile (one capture per arm) ${m.fn}: ${f3(m.deltaMsPerFrame)} ms/frame`);
  }
  return L;
}
