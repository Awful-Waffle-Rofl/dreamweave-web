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
 * Mutation mode: PERF_AB_MUTANT=no-correction runs the same checks with the interim multiplier at 1 (the plain perf-stats verdict at every look).
 * That run MUST exit nonzero (its false-positive rate must exceed the 5% bound); tests/verify-perf-lab-selftests.ts asserts it does.
 * PERF_AB_TRIALS=<n> and PERF_AB_MULT=<x> override the null trial count and the interim multiplier (exploration only).
 *
 * Time: the default size runs in about 10 s; the trial count is the lever, and the binomial CI printed beside each rate says what that buys.
 */
import { COST_KEYS, CONTEXT_KEYS, type RecordedFrame } from './lib/perf-frame-recorder.ts';
import { makeRig } from '../tests/_harness/perfRecorderRig.ts';
import {
  FINAL_FLOOR_MULT, INTERIM_FLOOR_MULT, runAb, seriesOfFrames, type AbConfig, type AbDeps, type AbResult, type SessionRunner,
} from './lib/perf-ab-lib.ts';
import { buildFloorFile, floorKey, memoryFloorStore, type FloorFile } from './lib/perf-floor.ts';
import { loadScenario } from './lib/perf-scenario.ts';
import { mulberry32, median } from './lib/perf-stats.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 90 s'); process.exit(1); }, 90_000).unref();

const MUTANT = process.env.PERF_AB_MUTANT ?? '';
if (MUTANT && MUTANT !== 'no-correction') { console.error(`unknown PERF_AB_MUTANT ${MUTANT}`); process.exit(2); }
const MULT = MUTANT === 'no-correction' ? 1 : Number(process.env.PERF_AB_MULT ?? INTERIM_FLOOR_MULT);
const FMULT = MUTANT === 'no-correction' ? 1 : Number(process.env.PERF_AB_FMULT ?? FINAL_FLOOR_MULT);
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
/** Sessions in each simulated A/A pool (perf-ab --aa builds 10 by default); PERF_AB_POOL_SESSIONS overrides it for exploration. */
const POOL_SESSIONS = Number(process.env.PERF_AB_POOL_SESSIONS ?? 10);

function sessionFrames(rig: ReturnType<typeof makeRig>, rnd: () => number, nz: Noise, shiftMs: number): RecordedFrame[] {
  const offset = gauss(rnd) * nz.sessionSd;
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
  check('recorder output: every frame has the recorder cost keys and no others', JSON.stringify(costKeys) === JSON.stringify([...COST_KEYS].sort()), `${costKeys.length} cost keys`);
  check('recorder output: context holds only counts and state', Object.keys(f[0].context).every((k) => (CONTEXT_KEYS as readonly string[]).includes(k)), JSON.stringify(f[0].context));
  const s = seriesOfFrames(f);
  check('seriesOfFrames: work is the phases summed, one value per frame, in the plausible range', s.workFrames.length === FRAMES && s.workFrames.every((v) => v > 5 && v < 40), `median ${median(s.workFrames).toFixed(2)} ms over ${s.workFrames.length} frames`);
  check('seriesOfFrames: the render split is in the phases and the vsync intervals are not', 'render.matrix' in s.phases && 'render.submit' in s.phases && !('rafIntervalMs' in s.phases) && !('frameIntervalMs' in s.phases));
}

// -- the procedure under test --------------------------------------------------------------------------------------------

const SCEN = [loadScenario('holtburg-town-view'), loadScenario('holtburg-away')];
const FP = { radiusM: 60, total: 20, byWcid: { '1': 20 }, posHash: 'sim' };
const SETTINGS = (s: { name: string }): string => `sim-${s.name}`;
const KEY = (name: string, n: number): string => floorKey({ machine: 'sim', scenario: name, settingsHash: SETTINGS({ name }), sessionsPerArm: n });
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
      const f = buildFloorFile({ parts: { machine: 'sim', scenario: SCEN[si].name, settingsHash: SETTINGS(SCEN[si]), sessionsPerArm: START }, existing: null, now: NOW, newSessions: medians, pixelPairDiffs: [], seed: 7 + k });
      if (!f.floor) throw new Error('floor pool: no floor');
      row.push(f);
    }
    out.push(row);
  }
  return out;
}

const cfg: AbConfig = {
  base: 'base', cand: 'cand', label: 'sim', startSessions: START, maxSessions: MAX, budgetMs: 1e12, minTargetMs: 0.5, noPixels: true, seed: 20261204,
  bootIters: 200, interimMult: MULT, finalMult: FMULT, estimateSessionMs: 160_000, skipPhases: true,
};

async function trial(floors: FloorFile[], seed: number, effects: number[]): Promise<AbResult> {
  const rnd = mulberry32(seed);
  const runSession: SessionRunner = async (req) => {
    const scenarios: Record<string, ReturnType<typeof seriesOfFrames> & { fingerprint: typeof FP; context: Record<string, unknown> }> = {};
    for (const s of req.scenarios) {
      const si = SCEN.findIndex((x) => x.name === s.name);
      scenarios[s.name] = { ...seriesOfFrames(sessionFrames(rig, rnd, NOISE[si], req.side === 'cand' ? effects[si] : 0)), fingerprint: FP, context: {} };
    }
    return { scenarios, wallMs: 160_000 };
  };
  const deps: AbDeps = {
    scenarios: SCEN, runSession, floors: memoryFloorStore(floors), machine: 'sim', settingsHash: SETTINGS,
    comparePixels: () => 0, now: () => NOW, log: () => undefined,
  };
  return (await runAb(cfg, deps)).result;
}

const N_NULL = Number(process.env.PERF_AB_TRIALS ?? 800);
const N_POWER = Number(process.env.PERF_AB_POWER ?? 100);
const POOL = 40;

const pool = floorPool(POOL, 99);
check('trivial-data guard: every pooled floor is above 0.3 ms and the floors differ', pool.every((r) => r.every((f) => f.floor!.value > 0.3)) && new Set(pool.map((r) => r[0].floor!.value.toFixed(6))).size > POOL / 2, `floor values ${pool.slice(0, 4).map((r) => r.map((f) => f.floor!.value.toFixed(2)).join('/')).join(' ')} ...`);

const decisive = (v: string): boolean => v === 'improved' || v === 'regressed';

async function main(): Promise<void> {
  // null: base and candidate drawn from one distribution
  let anyFp = 0;
  const perScen = [0, 0];
  let sessionsUsed = 0;
  let stopped3 = 0;
  for (let t = 0; t < N_NULL; t++) {
    const r = await trial(pool[t % POOL], 1000 + t, [0, 0]);
    const vs = SCEN.map((s) => r.scenarios[s.name].verdict);
    if (vs.some(decisive)) anyFp++;
    vs.forEach((v, i) => { if (decisive(v)) perScen[i]++; });
    sessionsUsed += r.sessions.length / 2;
    if (r.sessions.length === 2 * START) stopped3++;
  }
  const [lo, hi] = wilson(anyFp, N_NULL);
  console.log(`null (A/A), ${N_NULL} trials, 2 scenarios, interim multiplier ${MULT}, final ${FMULT}${MUTANT ? ` (MUTANT ${MUTANT})` : ''}:`);
  console.log(`  false-positive rate of the WHOLE procedure (a decisive verdict in either scenario): ${anyFp}/${N_NULL} = ${pct(anyFp / N_NULL)}, Wilson 95% [${pct(lo)}, ${pct(hi)}]`);
  perScen.forEach((k, i) => { const [a, b] = wilson(k, N_NULL); console.log(`  per scenario ${SCEN[i].name}: ${k}/${N_NULL} = ${pct(k / N_NULL)}, Wilson 95% [${pct(a)}, ${pct(b)}]`); });
  console.log(`  mean sessions per arm used: ${(sessionsUsed / N_NULL).toFixed(2)}; stopped at the first look (3 per arm): ${pct(stopped3 / N_NULL)}`);
  check('A/A false-positive rate of the whole procedure is at most 5% (Wilson 95% upper bound)', hi <= 0.05, `upper ${pct(hi)}`);

  // power: the effect on scenario 1 only
  const powers: number[] = [];
  for (const eff of N_POWER ? [1, 2, 3] : []) {
    let hit = 0, used = 0;
    for (let t = 0; t < N_POWER; t++) {
      const r = await trial(pool[t % POOL], 50_000 + t + eff * 1000, [eff, 0]);
      if (r.scenarios[SCEN[0].name].verdict === 'regressed') hit++;
      used += r.sessions.length / 2;
    }
    const [a, b] = wilson(hit, N_POWER);
    powers.push(hit / N_POWER);
    console.log(`power for a +${eff} ms effect (scenario sd 1.0): ${hit}/${N_POWER} = ${pct(hit / N_POWER)}, Wilson 95% [${pct(a)}, ${pct(b)}] (mean ${(used / N_POWER).toFixed(2)} sessions per arm)`);
  }
  if (N_POWER) check('power rises with the effect and a 3 ms effect is found more often than not', powers[0] <= powers[1] + 0.05 && powers[1] <= powers[2] + 0.05 && powers[2] > 0.5, powers.map(pct).join(' / '));

  console.log(`${fail ? 'FAILED' : 'passed'} in ${((Date.now() - T0) / 1000).toFixed(1)} s`);
  process.exit(fail ? 1 : 0);
}

void main();
