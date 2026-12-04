/**
 * Self-test for tools/lib/perf-stats.ts (pure, no browser).
 * Usage: npx tsx tools/perf-stats.selftest.ts   (exit 1 on a failed check)
 *
 * Mutation mode: PERF_STATS_MUTANT=no-floor|frame-resample applies the named mutant to the code under test
 * and runs the same checks, which MUST then exit nonzero.
 *   no-floor        compareArms is handed a noise floor of 0 (equivalent to deleting the floor clause)
 *   frame-resample  the bootstrap resamples pooled frames instead of sessions (built locally in this file)
 * The normal run also asserts that each mutant makes its guard fail, so the guards cannot rot silently.
 *
 * Fixtures: per-session offset plus AR(1) frames (phi 0.9, strongly autocorrelated). A frame-level
 * bootstrap treats those frames as independent and reports a CI far too narrow.
 */
import {
  LOW_POWER_BELOW, MIN_SESSIONS_PER_ARM, compareArms, diffOfMedians, median, mulberry32, noiseFloor, percentile, sessionMedians, verdict,
  type NoiseFloor, type SessionFrames,
} from './lib/perf-stats.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 60 s'); process.exit(1); }, 60_000).unref();

const MUTANT = process.env.PERF_STATS_MUTANT ?? '';
if (MUTANT && MUTANT !== 'no-floor' && MUTANT !== 'frame-resample') { console.error(`unknown PERF_STATS_MUTANT ${MUTANT}`); process.exit(2); }
const T0 = Date.now();

let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`);
};
const throws = (name: string, fn: () => unknown, re: RegExp) => {
  try { fn(); fail++; console.error(`FAIL ${name}: did not throw`); } catch (e) { check(name, re.test((e as Error).message), (e as Error).message); }
};

function gauss(rnd: () => number): number {
  const u = Math.max(rnd(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

interface Fixture { sessionSd: number; center: number; quantise: boolean; drift: number; dither?: number; }
const SIMPLE: Fixture = { sessionSd: 0.4, center: 16, quantise: false, drift: 0 };
/** Larger session spread, vsync-quantised frames (16.7 ms steps) centred near the 25 ms bucket boundary with per-frame dither, so session medians straddle buckets, plus a slow drifting baseline. */
const REALISTIC: Fixture = { sessionSd: 1.5, center: 25, quantise: true, drift: 2, dither: 1 };

function makeArm(rnd: () => number, shiftMs: number, n: number, fx: Fixture, frames = 150): SessionFrames {
  const out: SessionFrames = [];
  for (let s = 0; s < n; s++) {
    const offset = gauss(rnd) * fx.sessionSd;
    const phase = rnd() * 2 * Math.PI;
    let x = 0;
    const fr: number[] = [];
    for (let i = 0; i < frames; i++) {
      x = 0.9 * x + gauss(rnd) * 0.5;
      let v = fx.center + shiftMs + offset + x + fx.drift * Math.sin(phase + (i / frames) * Math.PI) + (fx.dither ? (rnd() - 0.5) * 2 * fx.dither : 0);
      if (fx.quantise) v = Math.max(1, Math.round(v / 16.7)) * 16.7;
      fr.push(v);
    }
    out.push(fr);
  }
  return out;
}

const ITERS = 200;
/** Frame-level mutant, built locally: the same estimator but resampling pooled frames, which ignores autocorrelation. */
function frameLevelDiff(base: SessionFrames, cand: SessionFrames, seed: number) {
  const rnd = mulberry32(seed);
  const bf = base.flat();
  const cf = cand.flat();
  const pick = (xs: number[]) => xs.map(() => xs[Math.floor(rnd() * xs.length)]);
  const deltas = Array.from({ length: ITERS }, () => median(pick(cf)) - median(pick(bf)));
  return { deltaMs: median(sessionMedians(cand)) - median(sessionMedians(base)), ci95: [percentile(deltas, 2.5), percentile(deltas, 97.5)] as [number, number] };
}
const cmp = (base: SessionFrames, cand: SessionFrames, floor: NoiseFloor, seed: number) => {
  if (MUTANT === 'frame-resample') {
    const d = frameLevelDiff(base, cand, seed);
    return { ...d, verdict: verdict({ ...d, noiseFloorMs: floor.value }) };
  }
  return compareArms(base, cand, MUTANT === 'no-floor' ? { ...floor, value: 0 } : floor, { seed, iters: ITERS });
};

function measuredFloor(n: number, fx: Fixture, seed: number): NoiseFloor {
  const rnd = mulberry32(seed);
  const deltas: number[] = [];
  for (let i = 0; i < 60; i++) deltas.push(diffOfMedians(makeArm(rnd, 0, n, fx), makeArm(rnd, 0, n, fx), { seed: 7000 + i, iters: ITERS }).deltaMs);
  return noiseFloor(deltas, { sessionsPerArm: n });
}

function trials(count: number, shiftMs: number, seedBase: number, n: number, fx: Fixture, floor: NoiseFloor) {
  const counts: Record<string, number> = {};
  let coverZero = 0;
  for (let t = 0; t < count; t++) {
    const rnd = mulberry32(seedBase + t);
    const base = makeArm(rnd, 0, n, fx);
    const cand = makeArm(rnd, shiftMs, n, fx);
    const r = cmp(base, cand, floor, 31 + t);
    counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
    if (r.ci95[0] <= 0 && r.ci95[1] >= 0) coverZero++;
  }
  return { counts, coverZero, count };
}

const FLOOR3 = measuredFloor(3, SIMPLE, 900001);
console.log(`     measured noise floor at 3/arm ${FLOOR3.value.toFixed(3)} ms over ${FLOOR3.pairs} pairs`);

const AA_TRIALS = 300;
const FLOOR4 = measuredFloor(4, SIMPLE, 900004);
const plus = trials(100, 2, 100000, 4, SIMPLE, FLOOR4);
check('planted +2 ms is regressed in >=95/100 (n=4)', (plus.counts.regressed ?? 0) >= 95, JSON.stringify(plus.counts));
const minus = trials(100, -2, 200000, 4, SIMPLE, FLOOR4);
check('planted -2 ms is improved in >=95/100 (n=4)', (minus.counts.improved ?? 0) >= 95, JSON.stringify(minus.counts));

// GUARD "floor guard": A/A verdict is neutral at 3/arm. The CI alone over-reports at this n, so only the floor holds it.
const aaFloorGuard = trials(AA_TRIALS, 0, 300000, 3, SIMPLE, FLOOR3);
const floorGuardPass = (aaFloorGuard.counts.neutral ?? 0) >= 0.95 * AA_TRIALS;
check(`floor guard: A/A neutral in >=95% (n=3, ${AA_TRIALS} trials)`, floorGuardPass, JSON.stringify(aaFloorGuard.counts));

// GUARD "CI-coverage guard": the A/A CI covers 0 in >=93% of trials at 6/arm. The session bootstrap measures ~97%
// there; frame-level resampling measures ~26%, and CI-alone over-reporting at small n is what this threshold sits above.
const FLOOR6 = measuredFloor(6, SIMPLE, 900002);
const aaCover = trials(200, 0, 400000, 6, SIMPLE, FLOOR6);
const coverGuardPass = aaCover.coverZero >= 0.93 * aaCover.count;
check('CI-coverage guard: A/A CI covers 0 in >=93% (n=6)', coverGuardPass, `covered ${aaCover.coverZero}/${aaCover.count}`);

// Realistic variant: A/A neutral only; power is printed as information.
const FLOORR = measuredFloor(4, REALISTIC, 900003);
const aaReal = trials(100, 0, 500000, 4, REALISTIC, FLOORR);
check('realistic fixture (sd 1.5, vsync-quantised, drift): A/A neutral in >=95/100 (n=4)', (aaReal.counts.neutral ?? 0) >= 95, `floor ${FLOORR.value.toFixed(2)} ms ${JSON.stringify(aaReal.counts)}`);
check('realistic fixture floor is > 0 (session medians straddle buckets)', FLOORR.value > 0, `floor ${FLOORR.value.toFixed(2)} ms`);
const powReal = trials(100, 2, 600000, 4, REALISTIC, FLOORR);
console.log(`     info: realistic fixture power at +2 ms, n=4: ${JSON.stringify(powReal.counts)}`);

// Mutants must trip their guards (only meaningful in the unmutated run).
if (!MUTANT) {
  const aaNoFloor = (() => {
    const counts: Record<string, number> = {};
    for (let t = 0; t < 100; t++) {
      const rnd = mulberry32(300000 + t);
      const r = compareArms(makeArm(rnd, 0, 3, SIMPLE), makeArm(rnd, 0, 3, SIMPLE), { ...FLOOR3, value: 0 }, { seed: 31 + t, iters: ITERS });
      counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
    }
    return counts;
  })();
  check('mutant no-floor trips the floor guard', (aaNoFloor.neutral ?? 0) < 95, JSON.stringify(aaNoFloor));
  let frameCover = 0;
  for (let t = 0; t < 60; t++) {
    const rnd = mulberry32(400000 + t);
    const r = frameLevelDiff(makeArm(rnd, 0, 6, SIMPLE), makeArm(rnd, 0, 6, SIMPLE), 31 + t);
    if (r.ci95[0] <= 0 && r.ci95[1] >= 0) frameCover++;
  }
  check('mutant frame-resample trips the CI-coverage guard', frameCover < 0.93 * 60, `covered ${frameCover}/60`);
}

// determinism
{
  const rnd = mulberry32(5);
  const base = makeArm(rnd, 0, 4, SIMPLE);
  const cand = makeArm(rnd, 1, 4, SIMPLE);
  const fl = noiseFloor(Array.from({ length: 20 }, (_, i) => (i % 2 ? 1 : -1) * (0.1 + i * 0.05)), { sessionsPerArm: 4 });
  const a = JSON.stringify(compareArms(base, cand, fl, { seed: 9 }));
  const b = JSON.stringify(compareArms(base, cand, fl, { seed: 9 }));
  check('same seed is byte-identical', a === b);
}

// minimum sessions and low power
{
  const rnd = mulberry32(11);
  const arm = (n: number) => makeArm(rnd, 0, n, SIMPLE, 50);
  throws('1 session per arm throws', () => diffOfMedians(arm(1), arm(1), { seed: 1 }), /at least 3 sessions/);
  throws('2 sessions per arm throws', () => diffOfMedians(arm(2), arm(2), { seed: 1 }), /at least 3 sessions/);
  throws('one short arm throws', () => diffOfMedians(arm(4), arm(2), { seed: 1 }), /at least 3 sessions/);
  check('3 per arm works and is lowPower', diffOfMedians(arm(3), arm(3), { seed: 1 }).lowPower === true);
  check('4 per arm works and is lowPower', diffOfMedians(arm(4), arm(4), { seed: 1 }).lowPower === true);
  check('6 per arm is not lowPower', diffOfMedians(arm(LOW_POWER_BELOW), arm(LOW_POWER_BELOW), { seed: 1 }).lowPower === false);
  check('MIN_SESSIONS_PER_ARM is 3', MIN_SESSIONS_PER_ARM === 3);
}

// non-finite and range guards
{
  const good = [[1, 2, 3], [1, 2, 3], [1, 2, 3]];
  throws('median rejects NaN', () => median([1, NaN, 3]), /finite/);
  throws('median rejects Infinity', () => median([1, Infinity]), /finite/);
  throws('percentile rejects p > 100', () => percentile([1, 2], 101), /0\.\.100/);
  throws('percentile rejects p < 0', () => percentile([1, 2], -1), /0\.\.100/);
  throws('percentile rejects NaN p', () => percentile([1, 2], NaN), /finite/);
  throws('sessionMedians names the bad session and frame', () => sessionMedians([[1, 2], [3, NaN]]), /session 1 frame 1/);
  throws('sessionMedians rejects Infinity frame', () => sessionMedians([[1, Infinity]]), /session 0 frame 1/);
  throws('diffOfMedians rejects a NaN frame', () => diffOfMedians(good, [[1, 2], [1, NaN], [1, 2]], { seed: 1 }), /session 1 frame 1/);
  throws('iters 0 throws', () => diffOfMedians(good, good, { seed: 1, iters: 0 }), /iters/);
  throws('iters 99 throws', () => diffOfMedians(good, good, { seed: 1, iters: 99 }), /iters/);
  check('iters 100 is accepted', Number.isFinite(diffOfMedians(good, good, { seed: 1, iters: 100 }).deltaMs));
  throws('noiseFloor rejects NaN delta', () => noiseFloor(Array.from({ length: 20 }, (_, i) => (i === 3 ? NaN : 1)), { sessionsPerArm: 3 }), /finite/);
  throws('verdict rejects NaN delta', () => verdict({ deltaMs: NaN, ci95: [-1, 1], noiseFloorMs: 1 }), /deltaMs/);
  throws('verdict rejects NaN floor', () => verdict({ deltaMs: 2, ci95: [1, 3], noiseFloorMs: NaN }), /noiseFloorMs/);
  throws('verdict rejects NaN ci', () => verdict({ deltaMs: 2, ci95: [NaN, 3], noiseFloorMs: 1 }), /ci95/);
  check('pixels with NaN floor is undecidable', verdict({ deltaMs: -2, ci95: [-3, -1], noiseFloorMs: 0.5, pixels: { diffPct: 3, aaFloorPct: NaN } }) === 'undecidable');
  check('pixels with NaN diff is undecidable', verdict({ deltaMs: -2, ci95: [-3, -1], noiseFloorMs: 0.5, pixels: { diffPct: NaN, aaFloorPct: 1 } }) === 'undecidable');
}

// noise floor: min pairs and same-n refusal
{
  throws('noiseFloor with 3 pairs throws', () => noiseFloor([1, -1, 2], { sessionsPerArm: 3 }), /at least 20 A\/A pairs/);
  throws('noiseFloor needs sessionsPerArm >= 3', () => noiseFloor(Array(20).fill(1), { sessionsPerArm: 2 }), /sessionsPerArm/);
  const nf = noiseFloor([-1, 1, -1, 1, 5, ...Array(15).fill(0)], { sessionsPerArm: 4 });
  check('noiseFloor returns value/pairs/sessionsPerArm', nf.pairs === 20 && nf.sessionsPerArm === 4 && Math.abs(nf.value - percentile([1, 1, 1, 1, 5, ...Array(15).fill(0)], 95)) < 1e-9);
  const rnd = mulberry32(21);
  const r = compareArms(makeArm(rnd, 0, 5, SIMPLE, 50), makeArm(rnd, 3, 5, SIMPLE, 50), nf, { seed: 2 });
  check('floor at n=4 vs arms 5 and 5 is accepted (floor conservative for larger n)', r.verdict !== 'not-comparable');
  const r65 = compareArms(makeArm(rnd, 0, 6, SIMPLE, 50), makeArm(rnd, 3, 5, SIMPLE, 50), { ...nf, sessionsPerArm: 5 }, { seed: 2 });
  check('6-vs-5 against a floor at 5 is accepted; lowPower keyed to the smaller arm', r65.verdict !== 'not-comparable' && r65.lowPower === true);
  const rSmall = compareArms(makeArm(rnd, 0, 4, SIMPLE, 50), makeArm(rnd, 3, 6, SIMPLE, 50), { ...nf, sessionsPerArm: 5 }, { seed: 2 });
  check('4-vs-6 against a floor at 5 is not-comparable with a reason', rSmall.verdict === 'not-comparable' && /only 4/.test(rSmall.reason ?? ''), rSmall.reason);
  throws('2-vs-6 against a floor at 3 is refused', () => compareArms(makeArm(rnd, 0, 2, SIMPLE, 50), makeArm(rnd, 0, 6, SIMPLE, 50), { ...nf, sessionsPerArm: 3 }, { seed: 2 }), /at least 3 sessions/);
  const rg = compareArms(makeArm(rnd, 0, 5, SIMPLE, 50), makeArm(rnd, 0, 5, SIMPLE, 50), nf, { seed: 2, comparable: false });
  check('comparable:false is not-comparable with a reason', rg.verdict === 'not-comparable' && !!rg.reason);
  const a5 = makeArm(rnd, 0, 5, SIMPLE, 50);
  throws('hand-built floor with 3 pairs is refused', () => compareArms(a5, a5, { value: 1, pairs: 3, sessionsPerArm: 3 }, { seed: 1 }), /floor\.pairs/);
  throws('hand-built floor with sessionsPerArm 2 is refused', () => compareArms(a5, a5, { value: 1, pairs: 20, sessionsPerArm: 2 }, { seed: 1 }), /floor\.sessionsPerArm/);
  throws('hand-built floor with NaN value is refused', () => compareArms(a5, a5, { value: NaN, pairs: 20, sessionsPerArm: 3 }, { seed: 1 }), /floor\.value/);
}

// verdict rules
{
  const ci = (lo: number, hi: number): [number, number] => [lo, hi];
  check('verdict: CI excludes 0 but |delta| <= floor is neutral', verdict({ deltaMs: 0.4, ci95: ci(0.1, 0.7), noiseFloorMs: 0.5 }) === 'neutral');
  check('verdict: |delta| > floor but CI spans 0 is neutral', verdict({ deltaMs: 2, ci95: ci(-1, 5), noiseFloorMs: 0.5 }) === 'neutral');
  check('verdict: positive significant is regressed', verdict({ deltaMs: 2, ci95: ci(1, 3), noiseFloorMs: 0.5 }) === 'regressed');
  check('verdict: negative significant is improved', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5 }) === 'improved');
  check('verdict: pixels over floor win over timing', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5, pixels: { diffPct: 3, aaFloorPct: 1 } }) === 'pixels-changed');
  check('verdict: pixels under floor do not override', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5, pixels: { diffPct: 0.5, aaFloorPct: 1 } }) === 'improved');
  check('verdict: comparable false wins over everything', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5, pixels: { diffPct: 3, aaFloorPct: 1 }, comparable: false }) === 'not-comparable');
}

// primitives
check('median odd/even', median([3, 1, 2]) === 2 && median([4, 1, 3, 2]) === 2.5);
check('percentile interpolates', percentile([0, 10], 50) === 5 && percentile([1, 2, 3, 4, 5], 95) === 4.8);

console.log(`     runtime ${((Date.now() - T0) / 1000).toFixed(1)} s${MUTANT ? ` (mutant ${MUTANT})` : ''}`);
if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('perf-stats selftest: all checks passed');
