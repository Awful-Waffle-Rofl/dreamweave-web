/**
 * Self-test for tools/lib/perf-stats.ts (pure, no browser).
 * Usage: npx tsx tools/perf-stats.selftest.ts   (exit 1 on a failed check)
 *
 * Fixture: each session has its own offset (session-to-session variation, sd 1 ms) plus an AR(1) frame
 * series (phi 0.9, so frames are strongly autocorrelated). A frame-level bootstrap treats those frames as
 * independent and reports a CI far too narrow; the session-level bootstrap does not.
 */
import { compareArms, diffOfMedians, median, mulberry32, noiseFloor, percentile, verdict, type SessionFrames } from './lib/perf-stats.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 120 s'); process.exit(1); }, 120_000).unref();

let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`);
};

function gauss(rnd: () => number): number {
  const u = Math.max(rnd(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

function makeArm(rnd: () => number, shiftMs: number, sessions = 3, frames = 300): SessionFrames {
  const out: SessionFrames = [];
  for (let s = 0; s < sessions; s++) {
    const offset = gauss(rnd) * 0.4;
    let x = 0;
    const fr: number[] = [];
    for (let i = 0; i < frames; i++) {
      x = 0.9 * x + gauss(rnd) * 0.5;
      fr.push(16 + shiftMs + offset + x);
    }
    out.push(fr);
  }
  return out;
}

const TRIALS = 100;

/** Noise floor from 80 independent A/A pairs (its own seed stream, disjoint from the trials). */
function measuredFloor(): number {
  const rnd = mulberry32(900001);
  const deltas: number[] = [];
  for (let i = 0; i < 80; i++) deltas.push(diffOfMedians(makeArm(rnd, 0, 3), makeArm(rnd, 0, 3), { seed: 7000 + i, iters: 400 }).deltaMs);
  return noiseFloor(deltas);
}
const FLOOR = measuredFloor();
console.log(`     measured noise floor ${FLOOR.toFixed(3)} ms`);

function trials(shiftMs: number, seedBase: number, sessions = 3): { counts: Record<string, number>; coverZero: number } {
  const counts: Record<string, number> = {};
  let coverZero = 0;
  for (let t = 0; t < TRIALS; t++) {
    const rnd = mulberry32(seedBase + t);
    const base = makeArm(rnd, 0, sessions);
    const cand = makeArm(rnd, shiftMs, sessions);
    const r = compareArms(base, cand, FLOOR, { seed: 31 + t, iters: 600 });
    counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
    if (r.ci95[0] <= 0 && r.ci95[1] >= 0) coverZero++;
  }
  return { counts, coverZero };
}

const plus = trials(2, 100000);
check('planted +2 ms is regressed in >=95/100', (plus.counts.regressed ?? 0) >= 95, JSON.stringify(plus.counts));
const minus = trials(-2, 200000);
check('planted -2 ms is improved in >=95/100', (minus.counts.improved ?? 0) >= 95, JSON.stringify(minus.counts));
const aa = trials(0, 300000); // 3 sessions per arm: few enough that the CI alone over-reports, so the floor matters
check('A/A is neutral in >=95/100', (aa.counts.neutral ?? 0) >= 95, JSON.stringify(aa.counts));
// With 6 sessions per arm the session-level CI must be honest (frame-level resampling gives ~25/100 here).
const aa6 = trials(0, 400000, 6);
check('A/A 95% CI covers 0 in >=90/100 (session-level bootstrap is honest)', aa6.coverZero >= 90, `covered ${aa6.coverZero}/100`);

// determinism: same seed -> byte-identical output
{
  const rnd = mulberry32(5);
  const base = makeArm(rnd, 0);
  const cand = makeArm(rnd, 1);
  const a = JSON.stringify(compareArms(base, cand, 0.5, { seed: 9 }));
  const b = JSON.stringify(compareArms(base, cand, 0.5, { seed: 9 }));
  check('same seed is byte-identical', a === b);
}

// verdict rules
const ci = (lo: number, hi: number): [number, number] => [lo, hi];
check('verdict: CI excludes 0 but |delta| <= floor is neutral', verdict({ deltaMs: 0.4, ci95: ci(0.1, 0.7), noiseFloorMs: 0.5 }) === 'neutral');
check('verdict: |delta| > floor but CI spans 0 is neutral', verdict({ deltaMs: 2, ci95: ci(-1, 5), noiseFloorMs: 0.5 }) === 'neutral');
check('verdict: positive significant is regressed', verdict({ deltaMs: 2, ci95: ci(1, 3), noiseFloorMs: 0.5 }) === 'regressed');
check('verdict: negative significant is improved', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5 }) === 'improved');
check('verdict: pixels over floor win over timing', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5, pixels: { diffPct: 3, aaFloorPct: 1 } }) === 'pixels-changed');
check('verdict: pixels under floor do not override', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5, pixels: { diffPct: 0.5, aaFloorPct: 1 } }) === 'improved');
check('verdict: comparable false wins over everything', verdict({ deltaMs: -2, ci95: ci(-3, -1), noiseFloorMs: 0.5, pixels: { diffPct: 3, aaFloorPct: 1 }, comparable: false }) === 'not-comparable');

// primitives
check('median odd/even', median([3, 1, 2]) === 2 && median([4, 1, 3, 2]) === 2.5);
check('percentile interpolates', percentile([0, 10], 50) === 5 && percentile([1, 2, 3, 4, 5], 95) === 4.8);
check('noiseFloor is p95 of |delta|', Math.abs(noiseFloor([-1, 1, -1, 1, 5]) - 4.2) < 1e-9);

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('perf-stats selftest: all checks passed');
