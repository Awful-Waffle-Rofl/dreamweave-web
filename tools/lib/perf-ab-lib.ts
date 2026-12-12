/**
 * perf-ab orchestration (plan: docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4 PR6 and section 7, owner LEAN defaults 2026-12-04).
 * Pure of I/O: the browser, the builds, the floor files and the ablate results come in through `AbDeps`, so every rule here runs against fakes.
 * Every median, CI, floor, spread and verdict is perf-stats (tools/lib/perf-stats.ts); this file computes none of them.
 *
 * Review round 1 (2026-12-04) additions: an interrupted run (RunStop or any session error, e.g. the preflight skipping mid-run) still returns a result with the
 * undecided scenarios marked `undecided (interrupted)` and the ORIGINAL exit code; the budget is charged with the whole runSession call (lock wait and preflight
 * included) and the lock wait is capped at the remaining budget; a floor file that cannot be read is `not-comparable (floor unreadable)`; a missing pixel floor is
 * `not-comparable (no pixel floor)` up front unless pixels are off; each scenario records armSpread next to the floor's impliedSpread; each scenario carries minDetectableMs (the final-look bar).
 * Review round 2 (2026-12-04): a run noisier than the pool its floor came from does not get its verdict rejected (that left 8.7% false positives per run among the
 * reported verdicts at 2x session sd) but its FLOOR scaled by max(1, armSpread / pool spread) at every look (`REGIME_MODE` 'scale', see RegimeMode); the page origin is
 * part of a floor's identity (a floor from another origin is `not-comparable (origin changed)`); the builds run after the screening and before the first session (a fully
 * screened-out run builds nothing), outside the live-stack lock; a floor stores the measured mean A/A session wall, which seeds the budget estimate.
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
import { ACGL2_KEY, EXTRA_COST_KEYS, GPU_KEY, type RecordedFrame } from './perf-frame-recorder.ts';
import { metricSeries } from './perf-ablate-lib.ts';
import type { PerfScenario } from './perf-scenario.ts';
import {
  FloorUnreadable, type FloorFile, type FloorKeyParts, type FloorStore, buildFloorFile, floorKey, floorStatus,
} from './perf-floor.ts';
import {
  DEFAULT_MIN_AA_PAIRS, MIN_SESSIONS_PER_ARM, compareArms, diffOfMedians, median, pooledArmSpread, type NoiseFloor, type PixelEvidence, type StatResult, type Verdict,
} from './perf-stats.ts';

import { ablationAddsWork } from './ablations.ts';

export const AB_SCHEMA = 1;
export const START_SESSIONS = 3;
export const DEFAULT_MAX_SESSIONS = 6;
/**
 * The per-candidate budget (minutes). Owner decision 2026-12-04: 35. A default 2-scenario run is estimated at 17.0 / 22.3 / 27.7 / 33.0 min for 3 / 4 / 5 / 6
 * sessions per arm (runWallEstimateMin), and the pre-pair check (2 x the slowest session must still fit) lets the last pair start at 34.0 min, so 35 reaches the cap of 6.
 */
export const DEFAULT_BUDGET_MIN = 35;
/**
 * The `--aa` budget (minutes): a pool of DEFAULT_AA_POOL (20) sessions of the smoke set with pixels is 20 x 170 s = 56.7 min by sessionWallEstimateS (login 60 s,
 * per scenario 15 s goto + 15 s settle + 20 s window + 5 s pixels), and 70 leaves about 20% slack for a slower login or a heavier scenario.
 * tests/verify-perf-ab.ts asserts the margin from the estimator, so a change to the pool or the estimate fails there.
 */
export const DEFAULT_AA_BUDGET_MIN = 70;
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
/** Owner decision 2026-12-04: a pool of 20 A/A sessions with interim x 2.0 and final x 1.0. INTERIM_FLOOR_MULT, FINAL_FLOOR_MULT and DEFAULT_AA_POOL (perf-floor.ts) are the three places it lives. */
export const INTERIM_FLOOR_MULT = 2.0;
/** The last allowed look judges against floor * this: it absorbs what is left of the estimation error of a floor pooled from 20 A/A sessions (see the selftest). */
export const FINAL_FLOOR_MULT = 1.0;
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

/**
 * The ratio over which the `reject` and `defer` regime modes act (the shipped `scale` mode does not use it). Review round 2 compared the modes by simulation
 * (tools/perf-ab.selftest.ts, 1500 trials per noisier regime, numbers in the README): reject 2.0 left 8.7% false positives per run among the REPORTED verdicts at
 * 2x session sd (a rejected run is dropped from the denominator but the survivors are the unlucky ones), and no limit fixed that.
 */
export const REGIME_RATIO_MAX = 2.0;
/**
 * The regime mode the procedure runs with (see RegimeMode), chosen by simulation (review round 2, priority order: false positives among reported verdicts at 2x
 * and 1.5x session sd at most 5% per run; false-flag rate in the normal regime at most about 5%; power at +3 ms in the normal regime at least about 70%).
 * `scale` meets all three (3.3% / 2.9%, 0%, 71.5%); the others tried are in the README.
 */
export const REGIME_MODE: RegimeMode = 'scale';
/** In a `scale` mode the floor is left alone while armSpread / poolSpread is within this. */
export const REGIME_SCALE_DEAD = 1.0;

export type AbVerdict = Verdict | 'screened-out' | 'undecided (budget)' | 'undecided (interrupted)';
export type Side = 'base' | 'cand';

// ---------------------------------------------------------------------------------------------------------------------
// Session contract (what a live or fake runner returns)

export interface SessionScenarioData {
  /** Per-frame WORK ms (the FRAME_PHASES summed: never the vsync rAF interval). */
  workFrames: number[];
  /** Per-frame ms per cost key (phases, render.matrix, render.submit). */
  phases: Record<string, number[]>;
  /** Population fingerprint taken BEFORE the recorder window, after the settle (null when it could not be read). */
  fingerprint: Fingerprint | null;
  /** Why the population drifted DURING the recorder window (a second fingerprint right after it, compared with `fingerprint`): empty or absent = it did not. A drifted scenario is dropped like any other drift. */
  populationDrift?: string[];
  /** Counts: never cost. */
  context: Record<string, unknown>;
  /** selfMsPerFrame by symbolicated function key, present only when the request asked for a profile. A browser that cannot take one (the Firefox lane: no CDP) answers the reason string instead, `unavailable (firefox)`, recorded in the result and never diffed. */
  profile?: Record<string, number> | string;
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
  /** The longest the session may wait for the live-stack lock, seconds: min(600, the remaining budget). */
  lockWaitSecs: number;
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
  const keys = Object.keys(frames[0]?.cost ?? {}).filter((k) => k !== 'rafIntervalMs' && k !== 'frameIntervalMs' && k !== GPU_KEY && k !== ACGL2_KEY && !EXTRA_COST_KEYS.includes(k));
  const phases: Record<string, number[]> = {};
  for (const k of keys) phases[k] = metricSeries(frames, k);
  // gpuMs is the one OPTIONAL cost key: a frame whose timer result has not landed (the last frames of a window) or was disjoint carries none, and whichever frames
  // do carry it are not necessarily the first. Its series is over the frames that have it (absent entirely when none does), never padded with 0.
  const gpu = frames.filter((f) => typeof f.cost[GPU_KEY] === 'number');
  if (gpu.length) phases[GPU_KEY] = metricSeries(gpu, GPU_KEY);
  // render.acgl2 is optional the same way (a page without acgl2 omits it): its series is over the frames that carry it, absent when none does.
  const acgl2 = frames.filter((f) => typeof f.cost[ACGL2_KEY] === 'number');
  if (acgl2.length) phases[ACGL2_KEY] = metricSeries(acgl2, ACGL2_KEY);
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

/**
 * How a look reacts to a run noisier than the pool the floor came from (the "regime"):
 *  - `off`: no reaction (the plain rules);
 *  - `reject`: a decided timing verdict from a run over the limit is `not-comparable (floor regime)` (the first build's guard);
 *  - `scale`: the floor is multiplied by max(1, ratio / regimeDead) at every look, so the bars rise with the run's own noise (never below the stored floor);
 *  - `defer`: at an interim look a decided timing verdict from a run over the limit is NOT taken ("add a pair"); at the final look it is `not-comparable`;
 *  - `scale+defer`: both.
 */
export type RegimeMode = 'off' | 'reject' | 'scale' | 'defer' | 'scale+defer';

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
  /** The floor pool's own spread (perf-floor impliedSpread). Absent: no regime handling. */
  impliedSpread?: number | null;
  regimeMode?: RegimeMode;
  /** The ratio over which `reject` / `defer` act (default REGIME_RATIO_MAX). */
  regimeMax?: number;
  /** `scale` leaves the floor alone while the ratio is within this (default REGIME_SCALE_DEAD). */
  regimeDead?: number;
}

export interface LookOutput {
  /** The perf-stats comparison against the floor as used at this look (scaled in a `scale` mode). */
  stat: StatResult;
  decided: boolean;
  verdict: Verdict | null;
  why: string;
  /** Pooled within-arm spread of session medians (perf-stats pooledArmSpread) and its ratio to the floor pool's spread. */
  armSpread: number;
  regimeRatio: number | null;
  /** The factor the stored floor was multiplied by at this look (1 unless a `scale` mode applied). */
  floorScale: number;
}

/**
 * One look. The decision rules are in the file header; on top of them the regime mode (RegimeMode) reacts to a run whose within-arm spread differs from the
 * spread of the pool the floor came from. Only TIMING verdicts are touched (not the pixel ones, not an already-not-comparable one).
 */
export function decideLook(i: LookInput): LookOutput {
  const mode = i.regimeMode ?? REGIME_MODE;
  const armSpread = pooledArmSpread([i.base, i.cand]);
  const regimeRatio = i.impliedSpread && i.impliedSpread > 0 ? armSpread / i.impliedSpread : null;
  const scaling = (mode === 'scale' || mode === 'scale+defer') && regimeRatio !== null;
  const floorScale = scaling ? Math.max(1, regimeRatio! / (i.regimeDead ?? REGIME_SCALE_DEAD)) : 1;
  const out = decideCore(floorScale === 1 ? i : { ...i, floor: { ...i.floor, value: i.floor.value * floorScale } });
  const timing = out.verdict === 'improved' || out.verdict === 'regressed' || out.verdict === 'neutral';
  const limit = i.regimeMax ?? REGIME_RATIO_MAX;
  const over = out.decided && timing && regimeRatio !== null && regimeRatio > limit;
  const why = `the sessions' own spread (${armSpread.toFixed(3)} ms) is ${regimeRatio?.toFixed(2)}x the spread of the pool the floor came from (${i.impliedSpread?.toFixed(3)} ms), over the ${limit}x limit`;
  if (over && (mode === 'reject' || ((mode === 'defer' || mode === 'scale+defer') && i.final))) {
    return { ...out, verdict: 'not-comparable', why: `floor regime: ${why}`, armSpread, regimeRatio, floorScale };
  }
  if (over && (mode === 'defer' || mode === 'scale+defer')) {
    return { ...out, decided: false, verdict: null, why: `deferred: ${why}; adding a pair`, armSpread, regimeRatio, floorScale };
  }
  return { ...out, armSpread, regimeRatio, floorScale };
}

function decideCore(i: LookInput): Omit<LookOutput, 'armSpread' | 'regimeRatio' | 'floorScale'> {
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
  /**
   * What `runAblate` needs standing before it can run (the screened revision built and served). Called by runAb right BEFORE the budget clock starts for a
   * run, only when `latest` missed, so a build is never charged to the budget and a fresh cached result builds nothing. May be called once per scenario: idempotent.
   */
  prepare?(): Promise<void>;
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
    // An entry that removes work measures a cost as a NEGATIVE delta; one that adds work back (Ablation.addsWork) measures the saving as a positive one.
    const sign = ablationAddsWork(ablation) ? 1 : -1;
    best = sign === 1
      ? { file, at: j.at, costMs: row.work.deltaMs, costCi95: [row.work.ci95[0], row.work.ci95[1]] }
      : { file, at: j.at, costMs: -row.work.deltaMs, costCi95: [-row.work.ci95[1], -row.work.ci95[0]] };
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
  /** The regime handling (default REGIME_MODE, REGIME_RATIO_MAX, REGIME_SCALE_DEAD). */
  regimeMode?: RegimeMode;
  regimeMax?: number;
  regimeDead?: number;
  /** Estimate of one session's wall ms before any is observed. Default: the mean A/A session wall stored in the floor files (a measurement), else from the scenarios' measure windows. */
  estimateSessionMs?: number;
  /** Skip the per-phase breakdown (a bootstrap per phase): the calibration simulation does not read it. */
  skipPhases?: boolean;
}

export interface AbDeps {
  scenarios: PerfScenario[];
  runSession: SessionRunner;
  floors: FloorStore;
  /** The machine part of every floor key (perf-floor machineFingerprint), the build-environment part (buildEnvHash) and the hash of a scenario's settings. */
  machine: string;
  buildEnv: string;
  /** The origin (scheme, host, port) this run's page is served from; a stored floor from another origin is not comparable (the browser's caches are per origin). */
  origin: string;
  settingsHash: (s: PerfScenario) => string;
  /** Percent of (unmasked) pixels that differ between two captures. */
  comparePixels: (a: Buffer, b: Buffer) => number;
  screen?: ScreenDeps;
  /**
   * Runs once, after the floors and the screening and before the first session, and only when some scenario is still live (a fully screened-out run builds nothing):
   * the CLI builds the shas here. Builds take only the per-sha build lock, never the live-stack lock or a preflight (each session takes its own).
   */
  beforeSessions?: () => Promise<void>;
  now: () => Date;
  /** Monotonic-enough ms clock the budget is measured with (default Date.now). */
  clock?: () => number;
  log: (s: string) => void;
}

export interface PhaseDelta { deltaMs: number; ci95: [number, number] }
/** A key only one arm records (render.acgl2 on an acgl2 candidate against a three.js base): no delta exists, so the arm that has it reports its median of session medians, informational. */
export interface OptionalPhase { arm: 'base' | 'cand'; medianMs: number }

/** The phase keys a session may lack without it being a fault (the recorder omits them when the page has no source for them): gpuMs and render.acgl2. Every other missing key fails loudly. */
export const OPTIONAL_PHASE_KEYS: ReadonlySet<string> = new Set([GPU_KEY, ACGL2_KEY]);

/**
 * Per-phase deltas over per-session phase series. The keys are the UNION over both arms (a key only the candidate records is not lost). An OPTIONAL key (OPTIONAL_PHASE_KEYS) that every session of both
 * arms has gets a delta; one that only one arm has (all of its sessions) is reported in `optionalOnly`; one that is partly missing within an arm is skipped. Any other key missing from any
 * session throws, as a broken recorder must not quietly lose a phase.
 */
export function phaseDeltasOf(baseSessions: readonly Record<string, number[]>[], candSessions: readonly Record<string, number[]>[], seed: number, iters: number | undefined): { phases: Record<string, PhaseDelta>; optionalOnly: Record<string, OptionalPhase> } {
  const phases: Record<string, PhaseDelta> = {};
  const optionalOnly: Record<string, OptionalPhase> = {};
  const keys = new Set<string>();
  for (const x of [...baseSessions, ...candSessions]) for (const k of Object.keys(x)) keys.add(k);
  for (const k of keys) {
    if (k === 'rafIntervalMs' || k === 'frameIntervalMs') continue;
    const bAll = baseSessions.every((x) => x[k] !== undefined), cAll = candSessions.every((x) => x[k] !== undefined);
    if (bAll && cAll) {
      const dd = diffOfMedians(baseSessions.map((x) => x[k]), candSessions.map((x) => x[k]), { seed, iters });
      phases[k] = { deltaMs: dd.deltaMs, ci95: dd.ci95 };
      continue;
    }
    if (!OPTIONAL_PHASE_KEYS.has(k)) throw new Error(`phase '${k}' is missing from ${bAll ? 'a candidate' : cAll ? 'a base' : 'some'} session: the recorder lost a phase it normally carries`);
    const bAny = baseSessions.some((x) => x[k] !== undefined), cAny = candSessions.some((x) => x[k] !== undefined);
    if (cAll && !bAny) optionalOnly[k] = { arm: 'cand', medianMs: median(candSessions.map((x) => median(x[k]))) };
    else if (bAll && !cAny) optionalOnly[k] = { arm: 'base', medianMs: median(baseSessions.map((x) => median(x[k]))) };
  }
  return { phases, optionalOnly };
}

export interface ProfileMover { fn: string; baseMsPerFrame: number; candMsPerFrame: number; deltaMsPerFrame: number }

export interface AbScenarioResult {
  verdict: AbVerdict;
  /** Why, for not-comparable / undecided / screened-out; the look rule for a decided verdict. */
  reason: string;
  sessionsPerArm: number;
  /** The primary metric (per-frame work): the plain perf-stats comparison at the last look. Absent when fewer than 3 sessions per arm ran. */
  frame?: StatResult;
  /** The smallest effect this run can resolve: the final-look bar, FINAL_FLOOR_MULT (1.0) x the floor in force at the last look (ms per frame; the stored floor, times floorScale when the regime mode scaled it). A neutral verdict says nothing below it. */
  minDetectableMs?: number;
  /** Pooled within-arm spread of session medians at the last look, the spread of the pool the floor came from, and their ratio (the regime guard). */
  armSpread?: number;
  impliedSpread?: number | null;
  regimeRatio?: number | null;
  /** The factor the stored floor was multiplied by at the last look (1 unless the regime mode scales it). */
  floorScale?: number;
  phases?: Record<string, PhaseDelta>;
  /** Optional phases (gpuMs, render.acgl2) only one arm recorded: the arm and its median ms, no delta (see OptionalPhase). */
  optionalPhases?: Record<string, OptionalPhase>;
  /** One capture per arm: indicative, not a statistic. */
  profileMovers?: ProfileMover[];
  /** Why there is no CPU profile (`unavailable (firefox)`); absent when one was taken (an Edge run's result is unchanged). */
  profile?: string;
  pixels?: { diffPct: number; aaFloorPct: number | null; maskedPct: { base: number; cand: number } };
  screen?: { ablation: string; costMs: number; costCi95: [number, number]; minTargetMs: number; source: string };
  floor?: { key: string; value: number; pairs: number; sessionsPerArm: number; startedAt: string; origin: string | null };
  /** Counts of the last base and candidate session: context only, never cost. */
  context?: { base: Record<string, unknown>; cand: Record<string, unknown> };
  decidedAtSessionsPerArm?: number;
}

export interface Interruption { reason: string; exitCode: number }

export interface AbResult {
  schema: typeof AB_SCHEMA;
  kind: 'ab';
  label: string;
  base: string;
  cand: string;
  at: string;
  /** The origin the page was served from (the floors it was compared with came from the same one). */
  origin: string;
  options: { startSessions: number; maxSessions: number; budgetMin: number; screen: string | null; minTargetMs: number; noPixels: boolean; interimFloorMult: number; finalFloorMult: number; seed: number };
  verdict: AbVerdict;
  scenarios: Record<string, AbScenarioResult>;
  sessions: { side: Side; index: number; wallMs: number }[];
  budget: { budgetMs: number; spentMs: number; stoppedBy: 'decided' | 'max-sessions' | 'budget' | 'no-live-scenario' | 'interrupted' };
  /** Set when a session (or the screening run) stopped the run: the reason and the exit code the CLI keeps. */
  interrupted: Interruption | null;
  notes: string[];
}

const NOTES = [
  'deltaMs is candidate minus base in ms per frame of the primary metric (per-frame WORK time, the frame phases summed): NEGATIVE means the candidate is faster.',
  'every number is perf-stats: the CI resamples whole SESSIONS, and a verdict needs the CI to exclude 0 AND |delta| above the stored A/A floor.',
  'sessions run in the ABBA sequence in pairs; the run starts at 3 per arm and adds one pair at a time while undecided. Interim looks use floor x the calibrated interim multiplier and the last allowed look floor x the final multiplier (optional stopping inflates false positives; the multipliers also absorb the floor pool\'s estimation error).',
  'minDetectableMs is the final-look bar (FINAL_FLOOR_MULT, 1.0, x the floor in force: the stored floor times floorScale when the run was noisier than the pool the floor came from): a neutral verdict cannot resolve effects below it, and the screening ablate (slice noise inside one session) resolves much smaller costs than this A/B does.',
  'floorScale is max(1, armSpread / the floor pool\'s spread) at the last look: a run whose sessions are noisier than the A/A pool its floor came from judges against a proportionally higher floor instead of the optimistic stored one.',
  'the calibrated false-positive bound (tools/perf-ab.selftest.ts) covers the PERF path only; pixels-changed has its own A/A p99 floor and is not part of that bound.',
  'the CPU profile and the pixel capture happen once per arm (first session of each). profileMovers is one capture per arm: indicative, not a statistic.',
  'counts under context are never cost.',
  'budget is charged with the whole session call (lock wait, preflight, login, windows) and a screening ablate run, not with builds (ScreenDeps.prepare, the screened revision\'s build, runs before the screening clock starts, as do beforeSessions\' builds).',
];

function expectWcids(s: PerfScenario): string[] { return Object.keys(s.population.expect?.byWcid ?? {}); }
function popTol(s: PerfScenario): number { return s.population.expect?.tolerancePct ?? DEFAULT_POP_TOLERANCE_PCT; }

/** Overall verdict of a multi-scenario run: the worst finding wins (regressed first); all screened-out means screened-out. */
export function overallVerdict(vs: readonly AbVerdict[]): AbVerdict {
  if (vs.length === 0) return 'not-comparable';
  if (vs.every((v) => v === 'screened-out')) return 'screened-out';
  const order: AbVerdict[] = ['regressed', 'pixels-changed', 'improved', 'undecided (interrupted)', 'undecided (budget)', 'undecidable', 'not-comparable', 'neutral'];
  for (const o of order) if (vs.includes(o)) return o;
  return 'neutral';
}

function interruption(e: unknown): Interruption {
  if (e instanceof RunStop) return { reason: e.message, exitCode: e.exitCode };
  return { reason: (e as Error)?.message ?? String(e), exitCode: 2 };
}

// ---------------------------------------------------------------------------------------------------------------------
// The run

export async function runAb(cfg: AbConfig, deps: AbDeps): Promise<{ result: AbResult; exitCode: number }> {
  if (!Number.isInteger(cfg.startSessions) || cfg.startSessions < MIN_SESSIONS_PER_ARM) throw new Error(`start sessions must be an integer >= ${MIN_SESSIONS_PER_ARM}, got ${cfg.startSessions}`);
  if (!Number.isInteger(cfg.maxSessions) || cfg.maxSessions < cfg.startSessions) throw new Error(`max sessions (${cfg.maxSessions}) must be at least the start (${cfg.startSessions})`);
  const log = deps.log;
  const clock = deps.clock ?? Date.now;
  const now = deps.now();
  const sc = deps.scenarios;
  const res: Record<string, AbScenarioResult> = {};
  const live = new Set<string>(); // scenarios still being measured: floor usable, not screened out, not dead, not yet decided
  const floors = new Map<string, { file: FloorFile; floor: NoiseFloor }>();
  let spent = 0;

  // 1. floors
  for (const s of sc) {
    const parts: FloorKeyParts = { machine: deps.machine, scenario: s.name, settingsHash: deps.settingsHash(s), buildEnv: deps.buildEnv, sessionsPerArm: cfg.startSessions };
    const key = floorKey(parts);
    let file: FloorFile | null;
    try { file = deps.floors.read(key); } catch (e) {
      if (!(e instanceof FloorUnreadable)) throw e;
      res[s.name] = { verdict: 'not-comparable', reason: `floor unreadable: ${e.message} (rebuild it with --aa)`, sessionsPerArm: 0 };
      log(`[perf-ab] ${s.name}: not-comparable (${res[s.name].reason})`);
      continue;
    }
    const st = floorStatus(file, now);
    if (st.state !== 'fresh' || !file || !file.floor) {
      res[s.name] = { verdict: 'not-comparable', reason: st.state === 'stale' ? `floor stale: ${st.reason}` : `floor ${st.state}: ${st.reason}`, sessionsPerArm: 0 };
      log(`[perf-ab] ${s.name}: not-comparable (${res[s.name].reason})`);
      continue;
    }
    if (file.origin !== deps.origin) {
      res[s.name] = { verdict: 'not-comparable', reason: `origin changed: the floor was measured from ${file.origin ?? 'an unrecorded origin'}, this run serves the page from ${deps.origin} (the browser's caches are per origin; free the port or rebuild the floor with --aa)`, sessionsPerArm: 0 };
      log(`[perf-ab] ${s.name}: not-comparable (${res[s.name].reason})`);
      continue;
    }
    if (!cfg.noPixels && file.pixelAaFloorPct === null) {
      res[s.name] = { verdict: 'not-comparable', reason: 'no pixel floor: the stored A/A floor has no pixel floor (it was built with --no-pixels or has too few captures); rebuild it with --aa, or pass --no-pixels to skip the pixel check', sessionsPerArm: 0 };
      log(`[perf-ab] ${s.name}: not-comparable (${res[s.name].reason})`);
      continue;
    }
    floors.set(s.name, { file, floor: file.floor });
    live.add(s.name);
    res[s.name] = {
      verdict: 'neutral', reason: '', sessionsPerArm: 0, minDetectableMs: cfg.finalMult * file.floor.value, impliedSpread: file.impliedSpread,
      floor: { key, value: file.floor.value, pairs: file.floor.pairs, sessionsPerArm: file.floor.sessionsPerArm, startedAt: file.startedAt, origin: file.origin },
    };
  }

  const sessionsLog: AbResult['sessions'] = [];
  let stoppedBy: AbResult['budget']['stoppedBy'] = 'no-live-scenario';
  let interrupted: Interruption | null = null;
  const base: SessionRun[] = [];
  const cand: SessionRun[] = [];
  const refFp = new Map<string, Fingerprint | null>();
  const pixelEv: Record<string, { baseAt: Buffer; candAt: Buffer; masked: { base: number; cand: number } } | undefined> = {};
  const profiles: Record<string, { base?: Record<string, number>; cand?: Record<string, number> }> = {};
  const profileWhy: Record<string, string> = {};
  // The first estimate of one session's wall: the caller's, else the slowest MEASURED A/A session mean stored in the floors, else the constants' estimate.
  const measured = [...floors.values()].map((f) => f.file.sessionWallMs).filter((x): x is number => typeof x === 'number' && x > 0);
  let maxSessionMs = cfg.estimateSessionMs ?? (measured.length ? Math.max(...measured) : sessionWallEstimateS(sc, {}) * 1000);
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
    const r = phaseDeltasOf(base.slice(0, n).map((x) => x.scenarios[name].phases), cand.slice(0, n).map((x) => x.scenarios[name].phases), cfg.seed, cfg.bootIters);
    d.phases = r.phases;
    if (Object.keys(r.optionalOnly).length) d.optionalPhases = r.optionalOnly;
  };

  const pixelsOf = (name: string): PixelEvidence | undefined => {
    const p = pixelEv[name];
    if (!p) return undefined;
    const aa = floors.get(name)?.file.pixelAaFloorPct;
    return { diffPct: deps.comparePixels(p.baseAt, p.candAt), aaFloorPct: aa ?? Number.NaN };
  };

  try {
    // 2. screening
    if (cfg.screen && live.size) {
      const sd = deps.screen;
      if (!sd) throw new Error('--screen needs screening deps');
      for (const s of sc) {
        if (!live.has(s.name)) continue;
        const maxAge = SCREEN_MAX_AGE_DAYS * 86_400_000;
        // The age is judged against the clock NOW, not `now` (taken once at the top of runAb): a row the screening run writes is stamped when that run ENDS, minutes
        // after `now`, and pickLatestAblate drops a row stamped more than 60 s in the future, so the fresh row was refused as "no usable row" (2026-12-04 and 12-05 nights).
        let ev = sd.latest(s.name, cfg.screen, maxAge, deps.now());
        if (!ev) {
          log(`[perf-ab] ${s.name}: no ${cfg.screen} ablate result under ${SCREEN_MAX_AGE_DAYS} days old; running perf-ablate with ${SCREEN_SLICES} slices`);
          await sd.prepare?.();
          const t0 = clock();
          let r: { exitCode: number; wallMs: number };
          try { r = await sd.runAblate(s.name, cfg.screen, SCREEN_SLICES); } catch (e) { spent += clock() - t0; throw e; }
          spent += Math.max(clock() - t0, r.wallMs);
          if (r.exitCode !== 0) throw new RunStop(r.exitCode, `the screening perf-ablate run for ${s.name} / ${cfg.screen} exited ${r.exitCode}`);
          ev = sd.latest(s.name, cfg.screen, maxAge, deps.now());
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

    // 3. prepare (the builds), only for what is still live: a run whose every scenario is screened out builds nothing. It takes no live-stack lock and no preflight
    //    (builds take only the per-sha build lock); each session below takes its own.
    if (live.size) await deps.beforeSessions?.();

    // 4. sessions
    let pair = 0;
    let perArm = 0;
    if (live.size) {
      stoppedBy = 'max-sessions';
      const arms = { base, cand };
      for (;;) {
        // budget: an estimated pair must still fit
        if (spent + 2 * maxSessionMs > cfg.budgetMs) { stoppedBy = 'budget'; break; }
        for (const side of pairOrder(pair)) {
          const arm = arms[side];
          const first = arm.length === 0;
          const t0 = clock();
          let run: SessionRun;
          try {
            run = await deps.runSession({
              side, sha: side === 'base' ? cfg.base : cfg.cand, index: arm.length, scenarios: sc.filter((s) => live.has(s.name)),
              profile: first, pixels: first && !cfg.noPixels,
              lockWaitSecs: Math.max(1, Math.min(600, Math.floor((cfg.budgetMs - spent) / 1000))),
            });
          } catch (e) { spent += clock() - t0; throw e; }
          // The WHOLE call is timed here (lock wait and preflight included), never only what the runner reports about itself.
          const took = Math.max(clock() - t0, run.wallMs);
          arm.push(run);
          spent += took;
          maxSessionMs = Math.max(maxSessionMs, took);
          sessionsLog.push({ side, index: arm.length - 1, wallMs: took });
          // per-session population gate + heavy captures
          for (const name of [...live]) {
            const data = run.scenarios[name];
            if (!data) { drop(name, `${side} session ${arm.length - 1} returned no data for the scenario`); continue; }
            const fp = data.fingerprint;
            if (!fp) { drop(name, `${side} session ${arm.length - 1}: the population could not be read`); continue; }
            if (data.populationDrift?.length) { drop(name, `population drift DURING the recorder window of ${side} session ${arm.length - 1}: ${data.populationDrift.join('; ')}`); continue; }
            if (!refFp.has(name)) refFp.set(name, fp);
            else {
              const s = scenByName.get(name)!;
              const cmp = comparable(refFp.get(name)!, fp, popTol(s), DEFAULT_MIN_ABS, expectWcids(s));
              if (!cmp.comparable) { drop(name, `population drift in ${side} session ${arm.length - 1}: ${cmp.reasons.join('; ')}`); continue; }
            }
            if (first && typeof data.profile === 'string') profileWhy[name] = data.profile;
            else if (first && data.profile && typeof data.profile === 'object') (profiles[name] ??= {})[side] = data.profile;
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
          const out = decideLook({
            base: seriesOf(base, name), cand: seriesOf(cand, name), floor: fl.floor, pixels: pixelsOf(name), final: finalLook,
            interimMult: cfg.interimMult, finalMult: cfg.finalMult, seed: cfg.seed, iters: cfg.bootIters, impliedSpread: fl.file.impliedSpread, regimeMode: cfg.regimeMode, regimeMax: cfg.regimeMax, regimeDead: cfg.regimeDead,
          });
          const d = res[name];
          d.frame = out.stat;
          d.sessionsPerArm = perArm;
          d.armSpread = out.armSpread;
          d.regimeRatio = out.regimeRatio;
          d.floorScale = out.floorScale;
          d.minDetectableMs = cfg.finalMult * fl.floor.value * out.floorScale;
          if (out.decided) {
            live.delete(name);
            d.verdict = out.verdict!;
            d.reason = out.why;
            d.decidedAtSessionsPerArm = perArm;
            log(`[perf-ab] ${name}: ${d.verdict} at ${perArm} sessions per arm (${out.why})`);
          }
        }
        if (live.size === 0) { stoppedBy = 'decided'; break; }
        if (finalLook) break;
      }
    }
  } catch (e) {
    interrupted = interruption(e);
    stoppedBy = 'interrupted';
    log(`[perf-ab] interrupted: ${interrupted.reason}`);
  }

  // A stop by budget or by an interruption: every undecided scenario gets what was measured, with the reason.
  if (stoppedBy === 'budget' || stoppedBy === 'interrupted') {
    for (const name of [...live]) {
      const d = res[name];
      const k = Math.min(base.length, cand.length);
      d.sessionsPerArm = k;
      d.verdict = stoppedBy === 'budget' ? 'undecided (budget)' : 'undecided (interrupted)';
      if (k >= MIN_SESSIONS_PER_ARM) {
        const fl = floors.get(name)!;
        d.frame = compareArms(seriesOf(base, name).slice(0, k), seriesOf(cand, name).slice(0, k), fl.floor, { seed: cfg.seed, iters: cfg.bootIters, pixels: pixelsOf(name) });
        d.armSpread = pooledArmSpread([seriesOf(base, name).slice(0, k), seriesOf(cand, name).slice(0, k)]);
        d.regimeRatio = fl.file.impliedSpread ? d.armSpread / fl.file.impliedSpread : null;
      }
      d.reason = stoppedBy === 'budget'
        ? `budget (${Math.round(cfg.budgetMs / 60000)} min) used up after ${k} sessions per arm (${Math.round(spent / 1000)} s spent); an estimated further pair would not fit`
        : `interrupted: ${interrupted!.reason} (after ${k} sessions per arm)`;
      log(`[perf-ab] ${name}: ${d.verdict}: ${d.reason}`);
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
      if (profileWhy[s.name]) d.profile = profileWhy[s.name];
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
    schema: AB_SCHEMA, kind: 'ab', label: cfg.label, base: cfg.base, cand: cfg.cand, at: now.toISOString(), origin: deps.origin,
    options: { startSessions: cfg.startSessions, maxSessions: cfg.maxSessions, budgetMin: cfg.budgetMs / 60000, screen: cfg.screen ?? null, minTargetMs: cfg.minTargetMs, noPixels: cfg.noPixels, interimFloorMult: cfg.interimMult, finalFloorMult: cfg.finalMult, seed: cfg.seed },
    verdict: overallVerdict(verdicts), scenarios: res, sessions: sessionsLog,
    budget: { budgetMs: cfg.budgetMs, spentMs: spent, stoppedBy }, interrupted, notes: NOTES,
  };
  const exitCode = interrupted ? interrupted.exitCode : result.verdict === 'not-comparable' ? 3 : 0;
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
  origin: string;
  floors: Record<string, { key: string; sessions: number; floor: NoiseFloor | null; complete: boolean; pixelAaFloorPct: number | null; extended: boolean; impliedSpread: number | null; dropped: { index: number; reason: string }[] }>;
  sessions: { index: number; wallMs: number }[];
  budget: { budgetMs: number; spentMs: number; stoppedBy: 'pool-full' | 'budget' | 'interrupted' };
  interrupted: Interruption | null;
}

/**
 * Build or extend the A/A floors for the scenarios: base-vs-base sessions (every session captures pixels unless noPixels) until each pool holds
 * `pool` sessions or the budget runs out. A fresh floor is extended; a stale, unreadable or missing one starts over. A session whose population is not
 * comparable to the pool's first session is dropped and flagged (it would put a different world into the floor). The pool is saved even when the budget
 * cuts the run short or a session interrupts it (its floor stays null until 20 distinct splits exist), and the read-modify-write of each floor file
 * runs under that floor's lock.
 */
export async function runAa(cfg: AaConfig, deps: Omit<AbDeps, 'screen' | 'comparePixels'> & { floors: AaStore; comparePixels: (a: Buffer, b: Buffer) => number }): Promise<{ result: AaResult; exitCode: number }> {
  if (!Number.isInteger(cfg.sessionsPerArm) || cfg.sessionsPerArm < MIN_SESSIONS_PER_ARM) throw new Error(`--sessions must be an integer >= ${MIN_SESSIONS_PER_ARM} for --aa, got ${cfg.sessionsPerArm}`);
  if (cfg.pool < 2 * cfg.sessionsPerArm) throw new Error(`the A/A pool (${cfg.pool}) must hold at least ${2 * cfg.sessionsPerArm} sessions for arms of ${cfg.sessionsPerArm}`);
  const now = deps.now();
  const clock = deps.clock ?? Date.now;
  const log = deps.log;
  const sc = deps.scenarios;
  const readSafe = (key: string): FloorFile | null => {
    try { return deps.floors.read(key); } catch (e) {
      if (!(e instanceof FloorUnreadable)) throw e;
      log(`[perf-ab --aa] ${key}: unreadable (${e.message}); it will be rebuilt`);
      return null;
    }
  };
  const plan = new Map<string, { parts: FloorKeyParts; key: string; keep: boolean; ref: Fingerprint | null }>();
  for (const s of sc) {
    const parts: FloorKeyParts = { machine: deps.machine, scenario: s.name, settingsHash: deps.settingsHash(s), buildEnv: deps.buildEnv, sessionsPerArm: cfg.sessionsPerArm };
    const key = floorKey(parts);
    const existing = readSafe(key);
    const keep = !!existing && floorStatus(existing, now).state !== 'stale' && existing.origin === deps.origin;
    if (existing && existing.origin !== deps.origin) log(`[perf-ab --aa] ${s.name}: the stored floor came from ${existing.origin ?? 'an unrecorded origin'}, this run serves ${deps.origin}: rebuilding from scratch`);
    plan.set(s.name, { parts, key, keep, ref: keep ? existing!.refFingerprint : null });
  }
  const have = Math.min(...sc.map((s) => (plan.get(s.name)!.keep ? readSafe(plan.get(s.name)!.key)!.sessions.length : 0)));
  const want = Math.max(0, cfg.pool - have);
  const fresh: SessionRun[] = [];
  const dropped = new Map<string, { index: number; reason: string }[]>(sc.map((s) => [s.name, []]));
  const kept = new Map<string, number[]>(sc.map((s) => [s.name, []])); // indexes into `fresh` that joined the pool
  const ref = new Map<string, Fingerprint | null>(sc.map((s) => [s.name, plan.get(s.name)!.ref]));
  let spent = 0;
  let maxMs = sessionWallEstimateS(sc, { pixels: !cfg.noPixels }) * 1000;
  let stoppedBy: AaResult['budget']['stoppedBy'] = 'pool-full';
  let interrupted: Interruption | null = null;
  const sessionsLog: AaResult['sessions'] = [];
  const lockOf = deps.floors.lock ? deps.floors.lock.bind(deps.floors) : <T,>(_k: string, fn: () => Promise<T>): Promise<T> => fn();
  // Persist the pool: after EVERY session (a kill or crash then keeps the completed sessions) and once more at the end. Each call stores only what the earlier
  // calls have not (`savedKept`, `savedWalls`); the read-modify-write of each floor file runs under that floor's lock. `extended` reports the state at the START.
  const savedKept = new Map<string, number>(sc.map((s) => [s.name, 0]));
  let savedWalls = 0;
  const persistAll = async (): Promise<AaResult['floors']> => {
    const out: AaResult['floors'] = {};
    // The body wall (`run.wallMs`: login, scenarios, captures) of EVERY session this call ran counts toward the stored median (a dropped one took the time too). The
    // budget is charged with `took` (lock wait and preflight included) instead; the floor stores only what a session itself costs.
    const wallMs = fresh.slice(savedWalls).map((r) => r.wallMs);
    for (const s of sc) {
      const p = plan.get(s.name)!;
      const keptIdx = kept.get(s.name)!;
      const mine = keptIdx.slice(savedKept.get(s.name)!).map((j) => fresh[j]);
      out[s.name] = await lockOf(p.key, async () => {
        // Read-modify-write: re-read under the lock, another --aa may have extended the pool since the plan was made.
        const existing = readSafe(p.key);
        const keep = !!existing && floorStatus(existing, now).state !== 'stale' && existing.origin === deps.origin;
        const poolStart = keep ? existing!.sessions.length : 0;
        const settled = !!existing && (existing.complete === true || existing.sessions.length < cfg.pool);
        if (mine.length === 0 && existing && settled) {
          return { key: p.key, sessions: existing.sessions.length, floor: existing.floor, complete: existing.complete ?? existing.sessions.length >= cfg.pool, pixelAaFloorPct: existing.pixelAaFloorPct, extended: p.keep, impliedSpread: existing.impliedSpread, dropped: dropped.get(s.name)! };
        }
        const newSessions = mine.map((r) => ({ median: median(r.scenarios[s.name].workFrames), at: now.toISOString(), sha: cfg.base }));
        // Pixel pairs: the existing pool's pairs are kept (`existing.pixelPairDiffs`), and only the NEW captures are compared, against every earlier capture
        // and each other. Recomputing the whole pool after every session was 1330 comparisons for a pool of 20 (about 130 ms each, measured), against 190.
        const before: Buffer[] = [];
        for (let i = 0; i < poolStart; i++) { const png = deps.floors.readPng(p.key, i); if (png) before.push(png); }
        const diffs: number[] = keep ? [...existing!.pixelPairDiffs] : [];
        const seen = [...before];
        mine.forEach((r, j) => {
          const png = r.scenarios[s.name].pixels?.png ?? null;
          if (!png) return;
          deps.floors.writePng(p.key, poolStart + j, png);
          for (const o of seen) diffs.push(deps.comparePixels(o, png));
          seen.push(png);
        });
        const file = buildFloorFile({ parts: p.parts, existing: keep ? existing : null, now, newSessions, pixelPairDiffs: diffs, seed: cfg.seed, refFingerprint: ref.get(s.name) ?? null, origin: deps.origin, wallMs, poolTarget: cfg.pool });
        if (newSessions.length > 0 || !existing || existing.complete !== file.complete) deps.floors.write(file);
        log(`[perf-ab --aa] ${s.name}: ${file.sessions.length} pooled sessions, floor ${file.floor ? file.floor.value.toFixed(3) + ' ms' : 'not yet (needs ' + DEFAULT_MIN_AA_PAIRS + ' distinct splits)'}, pixel floor (p99) ${file.pixelAaFloorPct === null ? 'none' : file.pixelAaFloorPct.toFixed(4) + ' %'}`);
        return { key: p.key, sessions: file.sessions.length, floor: file.floor, complete: !!file.complete, pixelAaFloorPct: file.pixelAaFloorPct, extended: p.keep, impliedSpread: file.impliedSpread, dropped: dropped.get(s.name)! };
      });
      savedKept.set(s.name, keptIdx.length);
    }
    savedWalls = fresh.length;
    return out;
  };
  try {
    if (want > 0) await deps.beforeSessions?.();
    for (let i = 0; i < want; i++) {
      if (spent + maxMs > cfg.budgetMs) { stoppedBy = 'budget'; break; }
      const t0 = clock();
      let run: SessionRun;
      try {
        run = await deps.runSession({ side: 'base', sha: cfg.base, index: have + i, scenarios: sc, profile: false, pixels: !cfg.noPixels, lockWaitSecs: Math.max(1, Math.min(600, Math.floor((cfg.budgetMs - spent) / 1000))) });
      } catch (e) { spent += clock() - t0; throw e; }
      const took = Math.max(clock() - t0, run.wallMs);
      const idx = fresh.length;
      fresh.push(run);
      spent += took;
      maxMs = Math.max(maxMs, took);
      sessionsLog.push({ index: have + i, wallMs: took });
      // population gate: every A/A session must see the same world as the pool's first
      for (const s of sc) {
        const fp = run.scenarios[s.name]?.fingerprint ?? null;
        if (!fp) { dropped.get(s.name)!.push({ index: have + i, reason: 'the population could not be read' }); continue; }
        const during = run.scenarios[s.name]?.populationDrift;
        if (during?.length) {
          const reason = `population drifted during the recorder window: ${during.join('; ')}`;
          dropped.get(s.name)!.push({ index: have + i, reason });
          log(`[perf-ab --aa] ${s.name}: session ${have + i} dropped (${reason})`);
          continue;
        }
        const r = ref.get(s.name);
        if (!r) { ref.set(s.name, fp); kept.get(s.name)!.push(idx); continue; }
        const cmp = comparable(r, fp, popTol(s), DEFAULT_MIN_ABS, expectWcids(s));
        if (!cmp.comparable) {
          const reason = `population not comparable to the pool's first session: ${cmp.reasons.join('; ')}`;
          dropped.get(s.name)!.push({ index: have + i, reason });
          log(`[perf-ab --aa] ${s.name}: session ${have + i} dropped (${reason})`);
          continue;
        }
        kept.get(s.name)!.push(idx);
      }
      await persistAll();
    }
  } catch (e) {
    interrupted = interruption(e);
    stoppedBy = 'interrupted';
    log(`[perf-ab --aa] interrupted: ${interrupted.reason}; the sessions measured so far are saved`);
  }
  const floorsOut = await persistAll();
  const result: AaResult = { schema: AB_SCHEMA, kind: 'aa', label: cfg.label, base: cfg.base, at: now.toISOString(), origin: deps.origin, floors: floorsOut, sessions: sessionsLog, budget: { budgetMs: cfg.budgetMs, spentMs: spent, stoppedBy }, interrupted };
  return { result, exitCode: interrupted ? interrupted.exitCode : Object.values(floorsOut).every((f) => f.floor && f.complete) ? 0 : 3 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Report

const f3 = (x: number): string => x.toFixed(3);

/** The terminal / report.md summary: one block per scenario, the numbers a reviewer needs and the reason for any non-verdict. */
export function formatReport(r: AbResult): string[] {
  const L: string[] = [];
  L.push(`perf-ab ${r.base.slice(0, 9)} -> ${r.cand.slice(0, 9)} (${r.label}): ${r.verdict}`);
  L.push(`  sessions: ${r.sessions.length} (${r.budget.stoppedBy}), ${Math.round(r.budget.spentMs / 1000)} s of ${Math.round(r.budget.budgetMs / 1000)} s budget`);
  if (r.interrupted) L.push(`  INTERRUPTED (exit ${r.interrupted.exitCode}): ${r.interrupted.reason}`);
  for (const [name, s] of Object.entries(r.scenarios)) {
    const res = s.minDetectableMs !== undefined ? ` (cannot resolve effects under ~${f3(s.minDetectableMs)} ms)` : '';
    const head = s.verdict === 'neutral' ? `neutral${res}`
      : s.verdict === 'undecided (interrupted)' ? `undecided (${s.reason})`
      : s.verdict === 'not-comparable' || s.verdict === 'screened-out' || s.verdict === 'undecided (budget)' ? `${s.verdict} (${s.reason})` : s.verdict;
    L.push(`  ${name}: ${head}`);
    if (s.frame) {
      L.push(`    work delta ${f3(s.frame.deltaMs)} ms/frame  ci95 [${f3(s.frame.ci95[0])}, ${f3(s.frame.ci95[1])}]  floor ${f3(s.frame.noiseFloorMs)}  at ${s.sessionsPerArm} sessions per arm${s.frame.lowPower ? ' (low power)' : ''}${s.decidedAtSessionsPerArm ? '' : ' (not decided)'}`);
    }
    if (s.minDetectableMs !== undefined) L.push(`    min detectable (final-look bar) ${f3(s.minDetectableMs)} ms/frame${s.armSpread !== undefined ? `; armSpread ${f3(s.armSpread)} ms vs the floor pool's ${s.impliedSpread == null ? '?' : f3(s.impliedSpread)} ms` : ''}`);
    if (s.pixels) L.push(`    pixels: ${f3(s.pixels.diffPct)} % differ, A/A floor (p99) ${s.pixels.aaFloorPct === null ? 'none (undecidable)' : f3(s.pixels.aaFloorPct) + ' %'}, masked ${f3(s.pixels.maskedPct.base)} % / ${f3(s.pixels.maskedPct.cand)} %`);
    if (s.screen) L.push(`    screen ${s.screen.ablation}: cost ${f3(s.screen.costMs)} ms/frame, CI [${f3(s.screen.costCi95[0])}, ${f3(s.screen.costCi95[1])}], threshold ${s.screen.minTargetMs}`);
    for (const m of (s.profileMovers ?? []).slice(0, 3)) L.push(`    profile (one capture per arm) ${m.fn}: ${f3(m.deltaMsPerFrame)} ms/frame`);
    if (s.profile) L.push(`    profile: ${s.profile}`);
  }
  return L;
}
