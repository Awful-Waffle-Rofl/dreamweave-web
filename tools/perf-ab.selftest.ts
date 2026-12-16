/**
 * Calibration selftest for perf-ab's sequential (early-stopping) procedure (pure, no browser, no network).
 * Usage: npx tsx tools/perf-ab.selftest.ts   (exit 1 when a check fails)
 *
 * Why: perf-ab looks after 3 sessions per arm and adds one pair at a time (up to 6), stopping the first time a scenario is decided. Optional
 * stopping inflates the false-positive rate of the plain perf-stats verdict. This test drives the REAL `runAb` (tools/lib/perf-ab-lib.ts) with fake
 * sessions under a null effect (base and candidate drawn from one distribution) and requires the A/A false-positive rate of the WHOLE procedure to
 * stay at or below 5%, as a Wilson 95% upper bound over the trials. It also reports the false-positive rate per scenario, the mean sessions
 * per arm the procedure used, and the power for a 1 ms, 2 ms and 3 ms effect.
 *
 * Data shape: every session is recorded by the REAL frame recorder (tools/lib/perf-frame-recorder.ts, its page tasks evaluated in a vm sandbox
 * against a fake `window.__ac` whose FramePhaseTimer, scene and renderer the test drives frame by frame), then turned into series by the same
 * `seriesOfFrames` the live runner uses. Not hand-built frames: the cost keys, the render split and the context keys are the recorder's own.
 * Noise: a per-session offset (sd 1.0 ms and 1.5 ms for the two scenarios: the reviewer calibration of PR #176 used session sd 1, and
 * tools/perf-stats.selftest.ts REALISTIC used 1.5) plus per-frame AR(1) noise (phi 0.9, sd 0.5, the stats selftest's autocorrelation) and a slow
 * drift. The noise floor of every trial comes from a pool of A/A floors built by the real floor code (tools/lib/perf-floor.ts buildFloorFile: 10
 * pooled sessions, floorOf splits), one drawn per trial, so the floor's own estimation error is part of the measured rate.
 *
 * Mutation modes: PERF_AB_MUTANT=no-correction runs the same checks with the multipliers at 1 (the plain perf-stats verdict at every look); PERF_AB_MUTANT=no-regime
 * turns the regime handling off. Each run MUST exit nonzero; tests/verify-perf-lab-selftests.ts asserts both do.
 * Knobs (exploration; the defaults are what CI runs): PERF_AB_TRIALS (null trials), PERF_AB_POWER (trials per power effect), PERF_AB_MULT / PERF_AB_FMULT
 * (interim and final multipliers), PERF_AB_POOL (how many independent A/A floors are simulated, default 300), PERF_AB_POOLSEED (their seed),
 * PERF_AB_POOL_SESSIONS (sessions pooled into each floor, default the real --aa default), PERF_AB_BUDGET (trials of the budget-bound mode).
 *
 * What it reports and checks:
 *  - the false-positive rate of the whole procedure (asserted <= 5% by Wilson upper bound), and CONDITIONAL on the floor being one of the lowest 5% / 10%
 *    of the pool (reported: a low floor is the dangerous case, and the headline rate averages it away; with the default sizes each tail holds roughly
 *    100 scenario trials, so its interval is wide and it is reported, not asserted);
 *  - power for +1, +2, +3 and +4 ms, each against a documented band (POWER_BANDS below; a band replaces the old "3 ms is found more often than not");
 *  - noisier regimes: the pool's floors with the session sd DOUBLED and x1.5 (a floor measured in a calmer regime than the run). Asserted: among REPORTED verdicts
 *    (a scenario outcome that is not-comparable is not reported) at most 5% of runs are false positives, at each scale, with at least 600 trials; reported: all runs
 *    in the denominator, the not-comparable share, the sessions used. The normal-regime false-flag rate (a null run turned not-comparable) is asserted <= 5%.
 *    The regime mode (perf-ab-lib RegimeMode, shipped 'scale') was chosen by this simulation at 1500 trials (PERF_AB_DOUBLED=1500, PERF_AB_REGIMEMODE=reject|scale|
 *    defer|scale+defer, PERF_AB_REGIME=<limit>, PERF_AB_REGIMEDEAD=<dead zone>, PERF_AB_EFFECTS=3 for the +3 ms power alone);
 *  - the budget-bound runs: the real DEFAULT_BUDGET_MIN with the sessions charged at sessionWallEstimateS, next to the unbounded ones. The
 *    default (35 min, owner decision 2026-12-04) reaches the cap of 6 per arm (33.0 min estimated, the last pair may start at 34.0), so the budget never binds and the
 *    budget-bound numbers equal the unbounded ones; at the old 20 min it stopped at 3 per arm, and the bands would fail.
 *
 * Time: the default size runs in about 25 s; the trial counts are the lever, and the binomial CI printed beside each rate says what that buys.
 */
import { COST_KEYS, CONTEXT_KEYS, type RecordedFrame } from './lib/perf-frame-recorder.ts';
import { makeRig } from '../tests/_harness/perfRecorderRig.ts';
import {
  DEFAULT_BUDGET_MIN, FINAL_FLOOR_MULT, OPTIONAL_PHASE_KEYS, phaseDeltasOf, INTERIM_FLOOR_MULT, REGIME_MODE, REGIME_RATIO_MAX, REGIME_SCALE_DEAD, runAb, runWallEstimateMin, seriesOfFrames, sessionWallEstimateS, type AbConfig, type AbDeps, type AbResult, type RegimeMode, type SessionRunner,
} from './lib/perf-ab-lib.ts';
import { DEFAULT_AA_POOL, buildFloorFile, memoryFloorStore, type FloorFile } from './lib/perf-floor.ts';
import { loadScenario } from './lib/perf-scenario.ts';
import { mulberry32, median } from './lib/perf-stats.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 150 s'); process.exit(1); }, 150_000).unref();

const MUTANT = process.env.PERF_AB_MUTANT ?? '';
if (MUTANT && MUTANT !== 'no-correction' && MUTANT !== 'no-regime') { console.error(`unknown PERF_AB_MUTANT ${MUTANT}`); process.exit(2); }
const MULT = MUTANT === 'no-correction' ? 1 : Number(process.env.PERF_AB_MULT ?? INTERIM_FLOOR_MULT);
const FMULT = MUTANT === 'no-correction' ? 1 : Number(process.env.PERF_AB_FMULT ?? FINAL_FLOOR_MULT);
const REGIME = process.env.PERF_AB_REGIME === undefined ? undefined : Number(process.env.PERF_AB_REGIME);
const REGIME_MODE_ENV = process.env.PERF_AB_REGIMEMODE as RegimeMode | undefined;
const REGIME_DEAD = process.env.PERF_AB_REGIMEDEAD === undefined ? undefined : Number(process.env.PERF_AB_REGIMEDEAD);
const T0 = Date.now();
let fail = 0;
const check = (name: string, ok: boolean, detail = ''): void => {
  if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`);
};

/** Wilson score interval (95%) for k events in n trials. */
function wilson(k: number, n: number): [number, number] {
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const pct = (x: number): string => `${(100 * x).toFixed(1)}%`;

function gauss(rnd: () => number): number {
  const u = Math.max(rnd(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

interface Noise { sessionSd: number; center: number }
const NOISE: Noise[] = [{ sessionSd: 1.0, center: 14 }, { sessionSd: 1.5, center: 12 }];
const FRAMES = 30;
/** Sessions in each simulated A/A pool (the real --aa default); PERF_AB_POOL_SESSIONS overrides it for exploration. */
const POOL_SESSIONS = Number(process.env.PERF_AB_POOL_SESSIONS ?? DEFAULT_AA_POOL);

function sessionFrames(rig: ReturnType<typeof makeRig>, rnd: () => number, nz: Noise, shiftMs: number, sdScale = 1): RecordedFrame[] {
  const offset = gauss(rnd) * nz.sessionSd * sdScale;
  const phase = rnd() * 2 * Math.PI;
  let x = 0;
  const vals: number[] = [];
  for (let i = 0; i < FRAMES; i++) {
    x = 0.9 * x + gauss(rnd) * 0.5;
    vals.push(Math.max(0.5, nz.center + shiftMs + offset + x + 0.5 * Math.sin(phase + (i / FRAMES) * Math.PI)));
  }
  return rig.session(FRAMES, (i) => vals[i]);
}

const rig = makeRig();

// -- check 1: the recorder's real output shape -------------------------------------------------------------------------
{
  const f = sessionFrames(rig, mulberry32(1), NOISE[0], 0);
  const costKeys = Object.keys(f[0].cost).sort();
  // The rig has no GPU timer extension, so gpuMs is ABSENT (unavailable, never 0); every other cost key is present.
  const expectKeys = COST_KEYS.filter((k) => k !== 'gpuMs');
  check('recorder output: every frame has the recorder cost keys and no others (gpuMs absent: the rig has no GPU timer)', JSON.stringify(costKeys) === JSON.stringify([...expectKeys].sort()) && f.every((fr) => !('gpuMs' in fr.cost)), `${costKeys.length} cost keys`);
  check('recorder output: context holds only counts and state', Object.keys(f[0].context).every((k) => (CONTEXT_KEYS as readonly string[]).includes(k)), JSON.stringify(f[0].context));
  const s = seriesOfFrames(f);
  check('seriesOfFrames: work is the phases summed, one value per frame, in the plausible range', s.workFrames.length === FRAMES && s.workFrames.every((v) => v > 5 && v < 40), `median ${median(s.workFrames).toFixed(2)} ms over ${s.workFrames.length} frames`);
  check('seriesOfFrames: the render split is in the phases and the vsync intervals are not', 'render.matrix' in s.phases && 'render.submit' in s.phases && !('rafIntervalMs' in s.phases) && !('frameIntervalMs' in s.phases));
  // render.acgl2 is optional the same way (a page without acgl2 omits it): the series is over the frames that carry it, and is absent when none does.
  const withAcgl2 = f.map((fr, i) => (i % 2 === 0 ? { ...fr, cost: { ...fr.cost, 'render.acgl2': 1.5 + i } } : fr));
  const sa = seriesOfFrames(withAcgl2);
  check('seriesOfFrames: render.acgl2 is a series over the frames that have it (not padded with 0), is not summed into work, and is absent on a page without acgl2',
    sa.phases['render.acgl2']?.length === Math.ceil(FRAMES / 2) && sa.phases['render.acgl2'].every((v) => v >= 1.5) && JSON.stringify(sa.workFrames) === JSON.stringify(s.workFrames) && !('render.acgl2' in s.phases));
  // phaseDeltasOf: the per-phase deltas over per-session series. Only OPTIONAL keys (gpuMs, render.acgl2) may be missing from a session; any other missing key fails loudly.
  {
    const sess = (shift: number, extra: Record<string, number[]> = {}, drop: string[] = []): Record<string, number[]> => {
      const o: Record<string, number[]> = { render: [5 + shift, 5.1 + shift, 4.9 + shift, 5 + shift], 'render.submit': [2 + shift, 2.1 + shift, 1.9 + shift, 2 + shift], ...extra };
      for (const k of drop) delete o[k];
      return o;
    };
    const arm = (n: number, shift: number, extra: Record<string, number[]> = {}, drop: string[] = []) => Array.from({ length: n }, (_, i) => sess(shift + i * 0.01, extra, drop));
    const throws = (fn: () => unknown): string => { try { fn(); return ''; } catch (e) { return (e as Error).message; } };
    check('phaseDeltasOf: the optional keys are exactly gpuMs and render.acgl2', JSON.stringify([...OPTIONAL_PHASE_KEYS].sort()) === JSON.stringify(['gpuMs', 'render.acgl2']));
    const both = phaseDeltasOf(arm(4, 0, { 'render.acgl2': [1, 1, 1, 1] }), arm(4, 1, { 'render.acgl2': [3, 3, 3, 3] }), 7, 200);
    check('phaseDeltasOf: an optional key in every session of both arms gets a delta', Math.abs(both.phases['render.acgl2'].deltaMs - 2) < 0.1 && Object.keys(both.optionalOnly).length === 0, JSON.stringify(both.phases['render.acgl2']));
    const candOnly = phaseDeltasOf(arm(4, 0), arm(4, 0, { 'render.acgl2': [3, 3, 3, 3] }), 7, 200);
    check('phaseDeltasOf: a key only the candidate arm records (every session) is REPORTED, not lost: no delta, optionalOnly names the arm and its median',
      !('render.acgl2' in candOnly.phases) && candOnly.optionalOnly['render.acgl2']?.arm === 'cand' && candOnly.optionalOnly['render.acgl2'].medianMs === 3 && 'render' in candOnly.phases, JSON.stringify(candOnly));
    const baseOnly = phaseDeltasOf(arm(4, 0, { gpuMs: [2, 2, 2, 2] }), arm(4, 0), 7, 200);
    check('phaseDeltasOf: a key only the base arm records is reported with arm base', baseOnly.optionalOnly.gpuMs?.arm === 'base' && !('gpuMs' in baseOnly.phases));
    const partial = phaseDeltasOf([...arm(3, 0, { gpuMs: [2, 2, 2, 2] }), sess(0)], arm(4, 0, { gpuMs: [2, 2, 2, 2] }), 7, 200);
    check('phaseDeltasOf: an optional key missing from SOME sessions of an arm is skipped without a throw', !('gpuMs' in partial.phases) && !('gpuMs' in partial.optionalOnly));
    const lostSubmit = throws(() => phaseDeltasOf(arm(4, 0), [...arm(3, 0), sess(0, {}, ['render.submit'])], 7, 200));
    check('phaseDeltasOf: a NON-optional key (render.submit) missing from one candidate session throws, naming it', /render\.submit/.test(lostSubmit), lostSubmit);
    const lostBase = throws(() => phaseDeltasOf([...arm(3, 0), sess(0, {}, ['render'])], arm(4, 0), 7, 200));
    check('phaseDeltasOf: a non-optional key missing from one base session throws', /'render'/.test(lostBase), lostBase);
  }
  // F1: gpuMs is optional per frame. A real timer lands on most frames but not the last few of a window (still in flight at read time): frame 0 has it, the end does not.
  const withGpu = (idx: ReadonlySet<number>): typeof f => f.map((fr, i) => (idx.has(i) ? { ...fr, cost: { ...fr.cost, gpuMs: 3 + i } } : fr));
  const lead = new Set(Array.from({ length: FRAMES - 3 }, (_, i) => i));        // present on all but the last 3 frames
  const sl = seriesOfFrames(withGpu(lead));
  check('F1: gpuMs on the leading frames only: seriesOfFrames does not throw, the gpuMs series is over the frames that carry it', sl.phases.gpuMs?.length === FRAMES - 3 && sl.phases.gpuMs[0] === 3 && sl.workFrames.length === FRAMES, `${sl.phases.gpuMs?.length} gpu values`);
  const mid = seriesOfFrames(withGpu(new Set([5, 6, 7])));
  check('F1: gpuMs on middle frames only (not frame 0): the series is those frames, in order', mid.phases.gpuMs?.length === 3 && mid.phases.gpuMs.join() === '8,9,10', JSON.stringify(mid.phases.gpuMs));
  check('F1: no frame carries gpuMs: the key is absent from the phases (unavailable, never a zero series)', !('gpuMs' in s.phases));
}

// -- the procedure under test --------------------------------------------------------------------------------------------

const SCEN = [loadScenario('holtburg-town-view'), loadScenario('holtburg-away')];
const FP = { radiusM: 60, total: 20, byWcid: { '1': 20 }, posHash: 'sim' };
const SETTINGS = (s: { name: string }): string => `sim-${s.name}`;
const NOW = new Date('2026-12-04T12:00:00Z');
const START = 3;
const MAX = 6;

/** A pool of independent A/A floors per scenario, built by the real floor code from 10 recorded base sessions each. */
function floorPool(count: number, seed: number): FloorFile[][] {
  const rnd = mulberry32(seed);
  const out: FloorFile[][] = [];
  for (let k = 0; k < count; k++) {
    const row: FloorFile[] = [];
    for (let si = 0; si < SCEN.length; si++) {
      const medians = Array.from({ length: POOL_SESSIONS }, () => ({ median: median(seriesOfFrames(sessionFrames(rig, rnd, NOISE[si], 0)).workFrames), at: NOW.toISOString(), sha: 'base' }));
      const f = buildFloorFile({ parts: { machine: 'sim', scenario: SCEN[si].name, settingsHash: SETTINGS(SCEN[si]), buildEnv: 'sim', sessionsPerArm: START }, existing: null, now: NOW, newSessions: medians, pixelPairDiffs: [], seed: 7 + k, origin: 'sim' });
      if (!f.floor) throw new Error('floor pool: no floor');
      row.push(f);
    }
    out.push(row);
  }
  return out;
}

const cfg: AbConfig = {
  base: 'base', cand: 'cand', label: 'sim', startSessions: START, maxSessions: MAX, budgetMs: 1e12 /* unbounded: the budget-bound runs pass their own */, minTargetMs: 0.5, noPixels: true, seed: 20261204,
  bootIters: 200, interimMult: MULT, finalMult: FMULT, regimeMax: REGIME, regimeMode: MUTANT === 'no-regime' ? 'off' : REGIME_MODE_ENV, regimeDead: REGIME_DEAD, estimateSessionMs: 160_000, skipPhases: true,
};

interface TrialOpts { sdScale?: number; budgetMs?: number }

async function trial(floors: FloorFile[], seed: number, effects: number[], o: TrialOpts = {}): Promise<AbResult> {
  const rnd = mulberry32(seed);
  const runSession: SessionRunner = async (req) => {
    const scenarios: Record<string, ReturnType<typeof seriesOfFrames> & { fingerprint: typeof FP; context: Record<string, unknown> }> = {};
    for (const s of req.scenarios) {
      const si = SCEN.findIndex((x) => x.name === s.name);
      scenarios[s.name] = { ...seriesOfFrames(sessionFrames(rig, rnd, NOISE[si], req.side === 'cand' ? effects[si] : 0, o.sdScale ?? 1)), fingerprint: FP, context: {} };
    }
    // The wall a live session of these scenarios takes by the estimator the budget uses (the first session of an arm also profiles).
    return { scenarios, wallMs: sessionWallEstimateS(req.scenarios, { profile: req.profile }) * 1000 };
  };
  const deps: AbDeps = {
    scenarios: SCEN, runSession, floors: memoryFloorStore(floors), machine: 'sim', buildEnv: 'sim', origin: 'sim', settingsHash: SETTINGS,
    comparePixels: () => 0, now: () => NOW, log: () => undefined,
  };
  return (await runAb(o.budgetMs === undefined ? cfg : { ...cfg, budgetMs: o.budgetMs }, deps)).result;
}

const N_NULL = Number(process.env.PERF_AB_TRIALS ?? 900);
const N_POWER = Number(process.env.PERF_AB_POWER ?? 100);
const N_BUDGET = Number(process.env.PERF_AB_BUDGET ?? 200);
/** Trials of the noisier-regime runs (x2 and x1.5 session sd). 1500 or more for an exploration (PERF_AB_DOUBLED). */
const N_DOUBLED = Number(process.env.PERF_AB_DOUBLED ?? 600);
const N_ONEPOINT5 = Number(process.env.PERF_AB_ONEPOINT5 ?? N_DOUBLED);
/** At most this share of runs with a reported verdict may be false positives in a noisier regime (point estimate), and this share of normal-regime runs may be flagged not-comparable. */
const REGIME_FP_BAND = 0.05;
const FLAG_BAND = 0.05;
const EFFECTS = (process.env.PERF_AB_EFFECTS ?? '1,2,3,4').split(',').filter(Boolean).map(Number);
/** Independent simulated A/A floors per scenario (each built from POOL_SESSIONS recorded sessions): the floor's own estimation error is part of every rate. */
const POOL = Number(process.env.PERF_AB_POOL ?? 300);
const POOLSEED = Number(process.env.PERF_AB_POOLSEED ?? 99);
const BUDGET_MS = DEFAULT_BUDGET_MIN * 60_000;
console.log(`estimated wall (${SCEN.length} scenarios, pixels on, ${DEFAULT_BUDGET_MIN} min budget): ${[3, 4, 5, 6].map((n) => `${n}/arm ${runWallEstimateMin(SCEN, n).toFixed(1)} min`).join(', ')}`);
/** Power bands (fractions of trials, effect on scenario 1 only, session sd 1.0, shipped defaults: pool 20, multipliers 2.0 / 1.0). Measured 2026-12-04 at the default
 *  sizes (5% / 34% / 75% / 98%; the +3 ms figure is about 68-75%: 68.3% at 300 trials) and widened by about two binomial standard errors of the 100-trial power runs so seed changes do not flake; a mutant that loses power or gains it fails. */
const POWER_BANDS: Record<number, [number, number]> = { 1: [0, 0.20], 2: [0.20, 0.50], 3: [0.58, 0.88], 4: [0.86, 1.0] };
/** The 35 minute default budget never binds (the worst case, 6 per arm, is estimated at 33.0 min), so the budget-bound bands are the unbounded ones: a lower default budget would fail them. */
const BUDGET_POWER_BANDS = POWER_BANDS;

console.log(`floor pool: ${POOL} independent A/A floors per scenario (${POOL_SESSIONS} sessions each, seed ${POOLSEED})`);
const pool = floorPool(POOL, POOLSEED);
check('trivial-data guard: every pooled floor is above 0.3 ms and the floors differ', pool.every((r) => r.every((f) => f.floor!.value > 0.3)) && new Set(pool.map((r) => r[0].floor!.value.toFixed(6))).size > POOL / 2, `floor values ${pool.slice(0, 4).map((r) => r.map((f) => f.floor!.value.toFixed(2)).join('/')).join(' ')} ...`);
check('pool guard: every pooled floor carries the spread of its pool', pool.every((r) => r.every((f) => f.impliedSpread !== null && f.impliedSpread > 0.1)), `spreads ${pool.slice(0, 3).map((r) => r.map((f) => f.impliedSpread!.toFixed(2)).join('/')).join(' ')} ...`);

const decisive = (v: string): boolean => v === 'improved' || v === 'regressed';
const guarded = (r: AbResult): boolean => SCEN.some((s) => r.scenarios[s.name].verdict === 'not-comparable' && /floor regime/.test(r.scenarios[s.name].reason));

/** Per scenario, the floor values at the 5% and 10% quantiles of the pool: a trial is "low floor" for a scenario when its floor is at or under one. */
const lowCut = SCEN.map((_, si) => {
  const v = pool.map((r) => r[si].floor!.value).sort((a, b) => a - b);
  return { p5: v[Math.max(0, Math.floor(0.05 * v.length) - 1)], p10: v[Math.max(0, Math.floor(0.10 * v.length) - 1)] };
});

interface NullStats {
  n: number; anyFp: number; perScen: number[]; used: number; first: number; guardFires: number; low5: [number, number]; low10: [number, number];
  /** Among REPORTED verdicts (a scenario outcome that is not-comparable is not reported): runs with at least one reported scenario, of those the runs with a decisive verdict, and the same per scenario outcome. */
  repRuns: number; repFpRuns: number; repScen: number; repFpScen: number;
}

async function nullRun(n: number, seedBase: number, o: TrialOpts = {}): Promise<NullStats> {
  const st: NullStats = { n, anyFp: 0, perScen: [0, 0], used: 0, first: 0, guardFires: 0, low5: [0, 0], low10: [0, 0], repRuns: 0, repFpRuns: 0, repScen: 0, repFpScen: 0 };
  for (let t = 0; t < n; t++) {
    const fl = pool[t % POOL];
    const r = await trial(fl, seedBase + t, [0, 0], o);
    const vs = SCEN.map((s) => r.scenarios[s.name].verdict);
    if (vs.some(decisive)) st.anyFp++;
    const reported = vs.filter((v) => v !== 'not-comparable');
    if (reported.length) { st.repRuns++; if (reported.some(decisive)) st.repFpRuns++; }
    st.repScen += reported.length;
    st.repFpScen += reported.filter(decisive).length;
    vs.forEach((v, i) => {
      if (decisive(v)) st.perScen[i]++;
      const fv = fl[i].floor!.value;
      if (fv <= lowCut[i].p5) { st.low5[0]++; if (decisive(v)) st.low5[1]++; }
      if (fv <= lowCut[i].p10) { st.low10[0]++; if (decisive(v)) st.low10[1]++; }
    });
    st.used += r.sessions.length / 2;
    if (r.sessions.length === 2 * START) st.first++;
    if (guarded(r)) st.guardFires++;
  }
  return st;
}

const rate = (k: number, n: number): string => { const [a, b] = wilson(k, n); return `${k}/${n} = ${pct(k / n)}, Wilson 95% [${pct(a)}, ${pct(b)}]`; };

async function powerRun(eff: number, n: number, o: TrialOpts = {}): Promise<{ hit: number; used: number }> {
  let hit = 0, used = 0;
  for (let t = 0; t < n; t++) {
    const r = await trial(pool[t % POOL], 50_000 + t + eff * 1000, [eff, 0], o);
    if (r.scenarios[SCEN[0].name].verdict === 'regressed') hit++;
    used += r.sessions.length / 2;
  }
  return { hit, used };
}

async function main(): Promise<void> {
  // -- null: base and candidate drawn from one distribution, unbounded budget --
  const nu = await nullRun(N_NULL, 1000);
  const [lo, hi] = wilson(nu.anyFp, N_NULL);
  console.log(`null (A/A), ${N_NULL} trials, 2 scenarios, interim multiplier ${MULT}, final ${FMULT}${MUTANT ? ` (MUTANT ${MUTANT})` : ''}, unbounded budget:`);
  console.log(`  false-positive rate of the WHOLE procedure (a decisive verdict in either scenario): ${rate(nu.anyFp, N_NULL)}`);
  nu.perScen.forEach((k, i) => console.log(`  per scenario ${SCEN[i].name}: ${rate(k, N_NULL)}`));
  console.log(`  mean sessions per arm used: ${(nu.used / N_NULL).toFixed(2)}; stopped at the first look (3 per arm): ${pct(nu.first / N_NULL)}`);
  console.log(`  CONDITIONAL on a low floor (per scenario trials whose floor is in that scenario's lowest 5% / 10% of the pool):`);
  console.log(`    lowest 5%:  ${rate(nu.low5[1], nu.low5[0])}`);
  console.log(`    lowest 10%: ${rate(nu.low10[1], nu.low10[0])}`);
  console.log(`  regime handling flags a null run from the pool's own regime (some scenario not-comparable, a false alarm): ${rate(nu.guardFires, N_NULL)}; reported-verdict false-positive per run ${rate(nu.repFpRuns, nu.repRuns)}`);
  check(`normal regime: the false-flag rate (not-comparable floor regime) is at most ${pct(FLAG_BAND)}`, nu.guardFires / N_NULL <= FLAG_BAND, `${pct(nu.guardFires / N_NULL)}`);
  check('A/A false-positive rate of the whole procedure is at most 5% (Wilson 95% upper bound)', hi <= 0.05, `upper ${pct(hi)}`);

  // -- noisier regimes: the pool's floors, sessions 2x and 1.5x as noisy (the floor was measured in a calmer regime) --
  const modeNow = REGIME_MODE_ENV ?? REGIME_MODE;
  console.log(`regime handling: mode ${MUTANT === 'no-regime' ? 'off (MUTANT)' : modeNow}, limit ${REGIME ?? REGIME_RATIO_MAX}x, scale dead zone ${REGIME_DEAD ?? REGIME_SCALE_DEAD}`);
  for (const scale of [2, 1.5]) {
    const n = scale === 2 ? N_DOUBLED : N_ONEPOINT5;
    const nr = await nullRun(n, scale === 2 ? 7000 : 17_000, { sdScale: scale });
    const [, rhi] = wilson(nr.repFpRuns, nr.repRuns);
    console.log(`null with the session sd x${scale} (floors from the normal pool), ${n} trials:`);
    console.log(`  among REPORTED verdicts: false-positive per run ${rate(nr.repFpRuns, nr.repRuns)}; per scenario ${rate(nr.repFpScen, nr.repScen)}`);
    console.log(`  all runs in the denominator: ${rate(nr.anyFp, n)}; some scenario not-comparable (floor regime): ${rate(nr.guardFires, n)}; mean sessions per arm ${(nr.used / n).toFixed(2)}`);
    check(`x${scale} session sd: the false-positive rate among reported verdicts is inside its band (at most ${pct(REGIME_FP_BAND)} per run, point estimate)`, nr.repFpRuns / nr.repRuns <= REGIME_FP_BAND, `${pct(nr.repFpRuns / nr.repRuns)} (Wilson upper ${pct(rhi)}) of ${nr.repRuns} runs with a reported verdict`);
  }

  // -- power: the effect on scenario 1 only, unbounded --
  const powers: number[] = [];
  if (N_POWER) for (const eff of EFFECTS) {
    const { hit, used } = await powerRun(eff, N_POWER);
    powers[eff - 1] = hit / N_POWER;
    const [a, b] = POWER_BANDS[eff];
    console.log(`power for a +${eff} ms effect (scenario sd 1.0): ${rate(hit, N_POWER)} (mean ${(used / N_POWER).toFixed(2)} sessions per arm), band [${pct(a)}, ${pct(b)}]`);
    check(`power for +${eff} ms is inside its documented band`, hit / N_POWER >= a && hit / N_POWER <= b, `${pct(hit / N_POWER)} vs [${pct(a)}, ${pct(b)}]`);
  }

  // -- budget-bound: the real default budget, sessions charged at the estimator's wall --
  if (N_BUDGET) {
    const bn = await nullRun(N_BUDGET, 31_000, { budgetMs: BUDGET_MS });
    const [, bhi] = wilson(bn.anyFp, bn.n);
    console.log(`BUDGET-BOUND (${DEFAULT_BUDGET_MIN} min default, ${(sessionWallEstimateS(SCEN) / 60).toFixed(1)} min per plain session): null ${bn.n} trials: false-positive ${rate(bn.anyFp, bn.n)}; mean sessions per arm ${(bn.used / bn.n).toFixed(2)}`);
    check('budget-bound false-positive rate is at most 5% (Wilson 95% upper bound)', bhi <= 0.05, `upper ${pct(bhi)}`);
    for (const eff of [1, 2, 3, 4]) {
      const nb = Math.min(N_POWER || 100, 100);
      const { hit, used } = await powerRun(eff, nb, { budgetMs: BUDGET_MS });
      const [a, b] = BUDGET_POWER_BANDS[eff];
      console.log(`  budget-bound power for +${eff} ms: ${rate(hit, nb)} (mean ${(used / nb).toFixed(2)} sessions per arm), unbounded was ${powers[eff - 1] === undefined ? '?' : pct(powers[eff - 1])}, band [${pct(a)}, ${pct(b)}]`);
      check(`budget-bound power for +${eff} ms is inside its documented band`, hit / nb >= a && hit / nb <= b, `${pct(hit / nb)} vs [${pct(a)}, ${pct(b)}]`);
    }
  }

  console.log(`${fail ? 'FAILED' : 'passed'} in ${((Date.now() - T0) / 1000).toFixed(1)} s`);
  process.exit(fail ? 1 : 0);
}

void main();
