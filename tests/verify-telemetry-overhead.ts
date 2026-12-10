/**
 * Telemetry overhead gate (tools/lib/telemetry-overhead-lib.ts, tools/telemetry-overhead.ts): the pure judgement that decides whether the
 * light world reporter may stay on. The live tool needs a game server and a browser, so only its argument parsing and exit codes are tested here.
 *
 * The gate is a release gate, so the tests are mostly about it NOT passing for nothing: a measurement window that ends after the first
 * minute, an ON arm that never sent, a noise floor of 0 (both arms locked to vsync), or an invalid session each yield "inconclusive".
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  EXIT_FAIL, EXIT_INCONCLUSIVE, EXIT_PASS, EXIT_USAGE, GAP_MS, MIN_INTERVALS, OVERHEAD_LIMITS, WINDOW,
  MIN_CONTROLS, MIN_PAIRS, READ_AT_MS, REFRESH_PERIODS_MS, RING_CAPACITY, USAGE, frameStats, pinsLateReason, judgeOverhead, parseOverheadArgs, positiveControl, recorderInitScript, schedule,
  type OverheadSession,
} from '../tools/lib/telemetry-overhead-lib.ts';
import { FIRST_MINUTE_MS } from '../packages/renderer/src/telemetry/WorldReporter.ts';
import { THROTTLE_RESET_TIMEOUT_MS, burnFor, cpuThrottle, main, parsePostBody, runtimeConfigFor, sessionUrl, summaryLine, type OverheadDeps, type OverheadReport, type SessionOutcome, type SessionTask } from '../tools/telemetry-overhead.ts';
import { loadScenario } from '../tools/lib/perf-scenario.ts';
import { AccountLockedError } from '../tools/lib/account-lock.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/** Stamps every `step` ms from `from` to `to` (inclusive). */
function ticks(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let t = from; t <= to; t += step) out.push(t);
  return out;
}

const stats = (medianMs: number, p95Ms: number, n = 2500) => ({ n, medianMs, p95Ms, meanMs: medianMs });

/** The OFF cadence the fixtures sit on: 25 ms is more than 1 ms from every refresh period, so the vsync rule never applies to them. */
const BASE = 25;

/** A valid session; `posted` is what its positive control saw (null = passed). */
function sess(kind: 'pair' | 'control', index: number, arm: 'on' | 'off', medianMs: number, p95Ms: number, over: Partial<OverheadSession> = {}): OverheadSession {
  return { kind, index, arm, stats: stats(medianMs, p95Ms), positive: null, invalid: null, ...over };
}

/**
 * Builds the sessions from per-pair differences and per-control differences: an ON session is the OFF one plus the difference.
 * Base values are well away from vsync so the numbers are not special.
 */
function build(pairD: Array<[number, number]>, ctlD: Array<[number, number]>, base = BASE): OverheadSession[] {
  const out: OverheadSession[] = [];
  pairD.forEach(([dm, dp], i) => {
    out.push(sess('pair', i, 'off', base, base + 10), sess('pair', i, 'on', base + dm, base + 10 + dp));
  });
  ctlD.forEach(([dm, dp], i) => {
    out.push(sess('control', i, 'off', base, base + 10), sess('control', i, 'off', base + dm, base + 10 + dp));
  });
  return out;
}

describe('window', () => {
  it('window ends inside the first minute', () => {
    // The reporter stops watching frames at FIRST_MINUTE_MS (WorldReporter.frame returns once the minute is sent), so a measured window that ran past
    // it would compare a reporter that is still working (ON) with nothing. Two seconds of slack cover the page-side enterAt estimate.
    expect(WINDOW.endMs).toBeLessThanOrEqual(FIRST_MINUTE_MS - 2000);
    expect(WINDOW.settleMs).toBeLessThan(WINDOW.endMs);
  });
  it('limits are the spec numbers', () => {
    expect(OVERHEAD_LIMITS).toEqual({ medianMs: 0.2, p95Ms: 0.5 });
  });
});

describe('schedule', () => {
  it('has 5 ON sessions among the pairs and 6 control sessions by default', () => {
    const s = schedule(5, 3);
    expect(s.filter((x) => x.kind === 'pair' && x.arm === 'on')).toHaveLength(5);
    expect(s.filter((x) => x.kind === 'pair' && x.arm === 'off')).toHaveLength(5);
    expect(s.filter((x) => x.kind === 'control')).toHaveLength(6);
    expect(s.filter((x) => x.kind === 'control').every((x) => x.arm === 'off')).toBe(true);
    expect(schedule()).toEqual(s);
  });
  it('alternates the order of the pairs (ABBA)', () => {
    const pairs = schedule(5, 0).filter((x) => x.kind === 'pair');
    const firstArm = [0, 1, 2, 3, 4].map((i) => pairs.find((x) => x.index === i)!.arm);
    expect(firstArm).toEqual(['on', 'off', 'on', 'off', 'on']);
    // each pair's two sessions are next to each other
    for (let i = 0; i < pairs.length; i += 2) expect(pairs[i].index).toBe(pairs[i + 1].index);
  });
  it('spreads the control pairs over start, middle and end', () => {
    const s = schedule(5, 3);
    const pos = [0, 1, 2].map((c) => s.findIndex((x) => x.kind === 'control' && x.index === c));
    expect(pos[0]).toBe(0);                                // start
    expect(pos[2]).toBe(s.length - 2);                     // end: the last two sessions
    expect(pos[1]).toBeGreaterThan(pos[0] + 2);
    expect(pos[1]).toBeLessThan(pos[2] - 2);               // middle, with pairs on both sides
    // a control's two sessions are adjacent
    for (const c of [0, 1, 2]) expect(s[pos[c] + 1]).toMatchObject({ kind: 'control', index: c });
  });
  it('indexes each kind from 0 and rejects counts it cannot honour', () => {
    const s = schedule(3, 1);
    expect(new Set(s.filter((x) => x.kind === 'pair').map((x) => x.index))).toEqual(new Set([0, 1, 2]));
    expect(s.filter((x) => x.kind === 'control')).toHaveLength(2);
    expect(() => schedule(0, 3)).toThrow();
    expect(() => schedule(5, -1)).toThrow();
    expect(() => schedule(1.5, 3)).toThrow();
  });
});

describe('frameStats', () => {
  it('uses only in-window intervals and drops the long gap', () => {
    // 16 ms stamps over 0..60000 with one 6000 ms gap in the middle of the window
    const stamps = [...ticks(0, 30_000, 16), ...ticks(36_000, 60_000, 16)];
    const st = frameStats(stamps, 0);
    expect(st.medianMs).toBe(16);
    expect(st.p95Ms).toBe(16);
    expect(st.meanMs).toBeCloseTo(16, 9);
    // every interval whose two ends are inside [15000, 57000], minus the gap interval (30000 -> 36000), which is dropped
    const inWin = stamps.filter((t) => t >= WINDOW.settleMs && t <= WINDOW.endMs);
    expect(st.n).toBe(inWin.length - 1 - 1);
  });
  it('an interval straddling a window edge does not count', () => {
    const stamps = [14_990, 15_006, 15_022, 56_984, 56_990, 57_006];
    const st = frameStats(stamps, 0);
    // 14990 -> 15006 straddles the start and 56990 -> 57006 the end; 15022 -> 56984 is in the window but a dropped gap. Left: 15006 -> 15022 and 56984 -> 56990.
    expect(st.n).toBe(2);
  });
  it('the window is relative to enterAt', () => {
    const base = ticks(0, 30_000, 10);
    const a = frameStats(base, 0);
    const b = frameStats(base.map((t) => t + 5000), 5000);
    expect(b).toEqual(a);
  });
  it('a gap of exactly GAP_MS is dropped, one just under is kept', () => {
    const under = [15_000, 15_000 + GAP_MS - 1, 15_000 + GAP_MS];
    expect(frameStats(under, 0).n).toBe(2);
    const at = [15_000, 15_000 + GAP_MS, 15_000 + GAP_MS + 10];
    expect(frameStats(at, 0).n).toBe(1);
  });
  it('quantiles are nearest-rank', () => {
    // intervals 1..20 ms: median rank ceil(0.5*20)=10 -> 10; p95 rank ceil(0.95*20)=19 -> 19
    const stamps = [15_000];
    for (let i = 1; i <= 20; i++) stamps.push(stamps[stamps.length - 1] + i);
    const st = frameStats(stamps, 0);
    expect(st.n).toBe(20);
    expect(st.medianMs).toBe(10);
    expect(st.p95Ms).toBe(19);
    expect(st.p5Ms).toBe(1); // rank ceil(0.05 * 20) = 1
    expect(st.meanMs).toBeCloseTo(10.5, 9);
  });
  it('no usable interval gives n 0 and NaN, never a plausible 0', () => {
    const st = frameStats([], 0);
    expect(st.n).toBe(0);
    expect(Number.isNaN(st.medianMs)).toBe(true);
    expect(Number.isNaN(st.p95Ms)).toBe(true);
    expect(Number.isNaN(st.meanMs)).toBe(true);
  });
  it('does not mutate or depend on the order of the input array', () => {
    const stamps = ticks(0, 60_000, 16);
    const copy = [...stamps];
    frameStats(stamps, 0);
    expect(stamps).toEqual(copy);
  });
});

describe('positive control', () => {
  const good = { outcome: 'first_minute', entryIndex: 1, zoomPct: 100, eid: 'x' };
  it('ON passes with exactly one light first_minute', () => {
    expect(positiveControl('on', [good])).toBeNull();
    expect(positiveControl('on', [{ ...good, zoomPct: null }])).toBeNull(); // the KEY must exist; null is a legal value
  });
  it('ON fails with no POST, a second one, a wrong entryIndex or no zoomPct key', () => {
    expect(positiveControl('on', [])).toMatch(/first_minute/);
    expect(positiveControl('on', [good, good])).toMatch(/2/);
    expect(positiveControl('on', [{ ...good, entryIndex: 2 }])).toMatch(/entryIndex/);
    const { zoomPct: _z, ...noZoom } = good;
    expect(positiveControl('on', [noZoom])).toMatch(/zoomPct/);
  });
  it('ON ignores bodies that are not first_minute events and non-objects', () => {
    expect(positiveControl('on', [good, { outcome: 'other' }, 'junk', null, 7])).toBeNull();
  });
  it('OFF passes with no first_minute and fails with one', () => {
    expect(positiveControl('off', [])).toBeNull();
    expect(positiveControl('off', [{ outcome: 'other' }])).toBeNull();
    expect(positiveControl('off', [good])).toMatch(/off/i);
  });
});

describe('judgeOverhead', () => {
  it('passes: pair differences small and inside the control band', () => {
    const j = judgeOverhead(build(
      [[0.05, 0.05], [0.1, 0.1], [0, 0], [0.08, 0.08], [0.02, 0.02]],
      [[0.1, 0.1], [0.06, 0.06], [0.12, 0.12]],
    ));
    expect(j.verdict).toBe('pass');
    expect(j.dMedian).toBeCloseTo(0.05, 9);
    expect(j.bandMedian).toBeCloseTo(0.12, 9);
    expect(j.reasons).toEqual([]);
    expect(j.perPair).toHaveLength(5);
  });
  it('fails on the absolute limit even when the noise band is wide enough to excuse it', () => {
    const j = judgeOverhead(build(Array(5).fill([0.25, 0.1]), [[0.3, 0.3], [0.1, 0.1], [0.2, 0.2]]));
    expect(j.dMedian).toBeCloseTo(0.25, 9);
    expect(j.bandMedian).toBeCloseTo(0.3, 9);
    expect(j.verdict).toBe('fail');
    expect(j.reasons.join(' ')).toMatch(/0\.2/);
  });
  it('fails when the median difference is under the limit but above the noise band (p95 alone within its band)', () => {
    const j = judgeOverhead(build(Array(5).fill([0.1, 0]), [[0.05, 0.05], [0.02, 0.02], [0.01, 0.01]]));
    expect(j.verdict).toBe('fail');
    expect(j.reasons).toHaveLength(1);
    expect(j.reasons[0]).toMatch(/median.*band/);
  });
  it('fails when the p95 difference is under the limit but above the noise band (median alone within its band)', () => {
    const j = judgeOverhead(build(Array(5).fill([0, 0.3]), [[0.05, 0.1], [0.02, 0.05], [0.01, 0.01]]));
    expect(j.verdict).toBe('fail');
    expect(j.reasons).toHaveLength(1);
    expect(j.reasons[0]).toMatch(/p95.*band/);
  });
  it('fails on the p95 limit', () => {
    const j = judgeOverhead(build(Array(5).fill([0.01, 0.6]), [[0.1, 0.9], [0.1, 0.9], [0.1, 0.9]]));
    expect(j.dP95).toBeCloseTo(0.6, 9);
    expect(j.verdict).toBe('fail');
    expect(j.reasons.join(' ')).toMatch(/0\.5/);
  });
  it('the band is the largest |a - b| over the controls', () => {
    const j = judgeOverhead(build([[0, 0]], [[0.05, 0.4], [-0.3, 0.1], [0.1, -0.2]]));
    expect(j.bandMedian).toBeCloseTo(0.3, 9);
    expect(j.bandP95).toBeCloseTo(0.4, 9);
  });
  it('ON faster than OFF is not a failure', () => {
    const j = judgeOverhead(build(Array(5).fill([-0.4, -0.4]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]));
    expect(j.verdict).toBe('pass');
  });
  it('is inconclusive when an ON session posted nothing (positive control)', () => {
    const s = build(Array(5).fill([0, 0]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    const on = s.find((x) => x.kind === 'pair' && x.arm === 'on')!;
    on.positive = 'ON: no first_minute POST was captured';
    const j = judgeOverhead(s);
    expect(j.verdict).toBe('inconclusive');
    expect(j.reasons.join(' ')).toMatch(/first_minute POST/);
  });
  it('is inconclusive when an OFF session leaked a POST', () => {
    const s = build(Array(5).fill([0, 0]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    s.find((x) => x.kind === 'control')!.positive = 'OFF: 1 first_minute event(s) were sent';
    expect(judgeOverhead(s).verdict).toBe('inconclusive');
  });
  it('is inconclusive when a session is invalid', () => {
    const s = build(Array(5).fill([0, 0]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    s[3].invalid = 'the character was not at the parked spot';
    const j = judgeOverhead(s);
    expect(j.verdict).toBe('inconclusive');
    expect(j.reasons.join(' ')).toMatch(/parked/);
  });
  it('is inconclusive when a session has too few intervals, or non-finite stats', () => {
    const a = build(Array(5).fill([0, 0]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    a[0].stats = stats(20, 30, MIN_INTERVALS - 1);
    expect(judgeOverhead(a).verdict).toBe('inconclusive');
    const b = build(Array(5).fill([0, 0]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    b[1].stats = { n: 2500, medianMs: NaN, p95Ms: 30, meanMs: 20 };
    expect(judgeOverhead(b).verdict).toBe('inconclusive');
  });
  it('zero band is inconclusive: every frame locked to vsync proves nothing', () => {
    const s: OverheadSession[] = [];
    for (let i = 0; i < 5; i++) s.push(sess('pair', i, 'off', 16.7, 16.7), sess('pair', i, 'on', 16.7, 16.7));
    for (let i = 0; i < 3; i++) s.push(sess('control', i, 'off', 16.7, 16.7), sess('control', i, 'off', 16.7, 16.7));
    const j = judgeOverhead(s);
    expect(j.bandMedian).toBe(0);
    expect(j.bandP95).toBe(0);
    expect(j.verdict).toBe('inconclusive');
    expect(j.reasons.join(' ')).toMatch(/noise floor/);
  });
  it('a band that is zero only up to float noise is still zero', () => {
    const s: OverheadSession[] = [];
    for (let i = 0; i < 5; i++) s.push(sess('pair', i, 'off', 16.7, 16.7), sess('pair', i, 'on', 16.7, 16.7));
    for (let i = 0; i < 3; i++) s.push(sess('control', i, 'off', 16.7, 16.7), sess('control', i, 'off', 16.7 + 1e-13, 16.7 - 1e-13));
    expect(judgeOverhead(s).verdict).toBe('inconclusive');
  });
  it('one zero band alone is not inconclusive; its limit is then "no difference"', () => {
    // median locked, p95 jittery: dMedian must be <= 0
    const s: OverheadSession[] = [];
    for (let i = 0; i < 5; i++) s.push(sess('pair', i, 'off', 25, 30), sess('pair', i, 'on', 25, 30.1));
    const jit = [30, 30.3, 30.1];
    for (let i = 0; i < 3; i++) s.push(sess('control', i, 'off', 25, 30), sess('control', i, 'off', 25, jit[i]));
    const j = judgeOverhead(s);
    expect(j.bandMedian).toBe(0);
    expect(j.bandP95).toBeCloseTo(0.3, 9);
    expect(j.verdict).toBe('pass');
  });
  it('a limit breach is a FAIL even when both bands are 0: the limits need no noise floor', () => {
    const zero = (dm: number, dp: number): OverheadSession[] => {
      const s: OverheadSession[] = [];
      for (let i = 0; i < 5; i++) s.push(sess('pair', i, 'off', 16.7, 20), sess('pair', i, 'on', 16.7 + dm, 20 + dp));
      for (let i = 0; i < 3; i++) s.push(sess('control', i, 'off', 16.7, 20), sess('control', i, 'off', 16.7, 20));
      return s;
    };
    const big = judgeOverhead(zero(5, 5));
    expect(big.bandMedian).toBe(0);
    expect(big.bandP95).toBe(0);
    expect(big.verdict).toBe('fail');
    expect(big.reasons.join(' ')).toMatch(/above the limit/);
    expect(judgeOverhead(zero(0, 0.6)).verdict).toBe('fail');
    // under the limits with no band to judge against: still inconclusive
    const small = judgeOverhead(zero(0.05, 0.05));
    expect(small.verdict).toBe('inconclusive');
    expect(small.reasons.join(' ')).toMatch(/noise floor/);
  });
  it('a failed control or an invalid session still wins over a limit breach', () => {
    const s = build(Array(5).fill([5, 5]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    s.find((x) => x.kind === 'pair' && x.arm === 'on')!.positive = 'ON: no first_minute POST was captured';
    expect(judgeOverhead(s).verdict).toBe('inconclusive');
    const t = build(Array(5).fill([5, 5]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    t[2].invalid = 'moved';
    expect(judgeOverhead(t).verdict).toBe('inconclusive');
  });
  it('records the OFF median and p95 in the verdict (mean over every OFF session)', () => {
    const j = judgeOverhead(build(Array(5).fill([0.05, 0.05]), [[0.1, 0.1], [0.06, 0.06], [0.12, 0.12]]));
    expect(j.offMedianMs).toBeCloseTo((BASE * 8 + (BASE + 0.1 + BASE + 0.06 + BASE + 0.12)) / 11, 9);
    expect(j.offP95Ms).toBeCloseTo(((BASE + 10) * 8 + ((BASE + 10.1) + (BASE + 10.06) + (BASE + 10.12))) / 11, 9);
  });
  it('is inconclusive when the OFF cadence sits on a refresh multiple and the median band is tight: the gate cannot see sub-ms cost', () => {
    for (const hz of [8.33, 16.67, 33.33, 50]) {
      for (const off of [hz - 0.9, hz, hz + 0.9]) {
        const j = judgeOverhead(build(Array(5).fill([0.01, 0.01]), [[0.01, 0.2], [0.02, 0.3], [0.03, 0.1]], off));
        expect(j.verdict, `${off}`).toBe('inconclusive');
        expect(j.reasons.join(' ')).toMatch(/vsync-bound: cannot see sub-ms cost/);
      }
    }
  });
  it('the vsync rule needs BOTH conditions: a wide band, or a cadence away from a refresh multiple, does not trigger it', () => {
    // on a multiple but the band is 0.06 ms: the gate can see that much
    expect(judgeOverhead(build(Array(5).fill([0.01, 0.01]), [[0.06, 0.2], [0.02, 0.3], [0.03, 0.1]], 16.7)).verdict).toBe('pass');
    // 1.2 ms from the nearest multiple, tight band
    expect(judgeOverhead(build(Array(5).fill([0.01, 0.01]), [[0.01, 0.2], [0.02, 0.3], [0.03, 0.1]], 17.9)).verdict).toBe('pass');
  });
  it('a limit breach is a fail even on a vsync-bound cadence', () => {
    expect(judgeOverhead(build(Array(5).fill([0.5, 0.5]), [[0.01, 0.2], [0.02, 0.3], [0.03, 0.1]], 16.7)).verdict).toBe('fail');
  });
  it.each([[4.17], [6.06], [6.94], [8.33], [10], [11.11], [13.33], [16.67], [20], [33.33], [50]])('a display-bound OFF cadence at %s ms with a tight band is inconclusive (the refresh list)', (period) => {
    // both arms sit on the refresh period; the controls differ by a few microseconds, so the band is tiny but not 0
    const j = judgeOverhead(build(Array(5).fill([0.002, 0.002]), [[0.003, 0.004], [0.001, 0.002], [0.004, 0.003]], period));
    expect(j.bandMedian).toBeGreaterThan(0);
    expect(j.bandMedian).toBeLessThan(0.05);
    expect(j.verdict).toBe('inconclusive');
    expect(j.reasons.join(' ')).toMatch(/vsync-bound: cannot see sub-ms cost/);
  });
  it('the refresh list covers 240, 165, 144, 120, 100, 90, 75, 60, 50, 30 and 20 Hz', () => {
    expect([...REFRESH_PERIODS_MS]).toEqual([4.17, 6.06, 6.94, 8.33, 10, 11.11, 13.33, 16.67, 20, 33.33, 50]);
  });
  /** A session whose frame cadence has p5 (the fastest 5% of intervals) at `p5`: what a display-locked arm looks like. */
  const withP5 = (s: OverheadSession[], p5: number): OverheadSession[] => s.map((x) => ({ ...x, stats: { ...x.stats, p5Ms: p5 } }));
  it.each([[2.78], [30.58]])('a refresh period NOT in the list is found from the OFF arm: a median of %s ms sits on a multiple of its fastest intervals (p5 2.78 ms, 360 Hz)', (median) => {
    // 2.78 ms is 1.39 ms from the nearest list entry, and 30.58 (11 x 2.78) is 2.7 ms from the nearest: only the derived period can see them
    for (const r of REFRESH_PERIODS_MS) expect(Math.abs(median - r)).toBeGreaterThan(1);
    const j = judgeOverhead(withP5(build(Array(5).fill([0.002, 0.002]), [[0.003, 0.004], [0.001, 0.002], [0.004, 0.003]], median), 2.78));
    expect(j.verdict).toBe('inconclusive');
    expect(j.reasons.join(' ')).toMatch(/vsync-bound: cannot see sub-ms cost/);
    expect(j.reasons.join(' ')).toMatch(/fastest intervals/);
  });
  it('the derived period needs the median ON a multiple, and a tight band: a free-running cadence still passes', () => {
    // median 25 ms with p5 18 ms: 25 is not near 18 or 36
    expect(judgeOverhead(withP5(build(Array(5).fill([0.002, 0.002]), [[0.003, 0.004], [0.001, 0.002], [0.004, 0.003]]), 18)).verdict).toBe('pass');
    // on a multiple but the band is wide enough to see sub-ms: not blind
    expect(judgeOverhead(withP5(build(Array(5).fill([0.002, 0.002]), [[0.08, 0.1], [0.03, 0.05], [0.04, 0.03]], 30.58), 2.78)).verdict).toBe('pass');
  });
  it('a stats object without p5 (older data) leaves the derived rule off', () => {
    expect(judgeOverhead(build(Array(5).fill([0.002, 0.002]), [[0.003, 0.004], [0.001, 0.002], [0.004, 0.003]], 25)).verdict).toBe('pass');
  });
  it('is inconclusive with no control pair, or a pair missing a side', () => {
    expect(judgeOverhead(build(Array(5).fill([0, 0]), [])).verdict).toBe('inconclusive');
    const s = build(Array(5).fill([0, 0]), [[0.1, 0.1], [0.1, 0.1], [0.1, 0.1]]);
    s.splice(s.findIndex((x) => x.kind === 'pair' && x.arm === 'on'), 1);
    expect(judgeOverhead(s).verdict).toBe('inconclusive');
    expect(judgeOverhead([]).verdict).toBe('inconclusive');
  });
  it('perPair records both arms and the difference', () => {
    const j = judgeOverhead(build([[0.1, 0.2], [0.3, 0.4]], [[0.1, 0.1]]));
    expect(j.perPair[1]).toMatchObject({ index: 1, offMedianMs: BASE, onMedianMs: expect.closeTo(BASE + 0.3, 9), dMedian: expect.closeTo(0.3, 9), dP95: expect.closeTo(0.4, 9) });
  });
});

describe('pinsLateReason', () => {
  it('pins confirmed by the time the window opens are fine; later is a reason; unknown is a reason', () => {
    expect(pinsLateReason(1200)).toBeNull();
    expect(pinsLateReason(WINDOW.settleMs)).toBeNull();
    expect(pinsLateReason(WINDOW.settleMs + 1)).toMatch(/pins/);
    expect(pinsLateReason(Number.NaN)).toMatch(/pins/);
    expect(pinsLateReason(9000, { settleMs: 8000 })).toMatch(/8000/);
  });
});

describe('parseOverheadArgs', () => {
  const ok = (argv: string[]) => { const r = parseOverheadArgs(argv, {}); if (!r.ok) throw new Error(r.error); return r.opts; };
  it('defaults: 5 pairs, 3 controls, scenario town-40fps', () => {
    const o = ok([]);
    expect(o.pairs).toBe(5);
    expect(o.controls).toBe(3);
    expect(o.scenario).toBe('town-40fps');
    expect(o.label).toMatch(/^telemetry-overhead-/);
  });
  it('reads flags and the runs dir from the env', () => {
    const r = parseOverheadArgs(['--pairs', '2', '--controls', '1', '--label', 'x', '--scenario', 'other'], { TELEMETRY_OVERHEAD_RUNS_DIR: '/tmp/runs-x' });
    expect(r.ok && r.opts).toMatchObject({ pairs: 2, controls: 1, label: 'x', scenario: 'other', runsDir: '/tmp/runs-x' });
    const r2 = parseOverheadArgs(['--runs-dir', '/tmp/runs-y'], { TELEMETRY_OVERHEAD_RUNS_DIR: '/tmp/runs-x' });
    expect(r2.ok && r2.opts.runsDir).toBe('/tmp/runs-y');
  });
  it('--sensitivity takes a positive number of ms and relabels the run', () => {
    expect(ok([]).sensitivityMs).toBeNull();
    const o = ok(['--sensitivity', '0.5']);
    expect(o.sensitivityMs).toBe(0.5);
    expect(o.label).toMatch(/^telemetry-sensitivity-/);
    expect(ok(['--sensitivity', '2', '--label', 'x']).label).toBe('x');
    for (const bad of ['0', '-1', 'abc', '', '0.5.5', '100', '1e3']) {
      const r = parseOverheadArgs(['--sensitivity', bad], {});
      expect(r.ok, bad).toBe(false);
    }
    expect(parseOverheadArgs(['--sensitivity'], {}).ok).toBe(false);
  });
  it('--throttle: default 1, accepts 1 to 20 with decimals, refuses the rest', () => {
    expect(ok([]).throttle).toBe(1);
    expect(ok(['--throttle', '4']).throttle).toBe(4);
    expect(ok(['--throttle', '2.5']).throttle).toBe(2.5);
    expect(ok(['--throttle', '1']).throttle).toBe(1);
    expect(ok(['--throttle', '20']).throttle).toBe(20);
    for (const bad of ['0', '21', 'abc', '', '0.9', '-2', '1e1']) {
      const r = parseOverheadArgs(['--throttle', bad], {});
      expect(r.ok, bad).toBe(false);
      if (!r.ok) expect(r.error).not.toMatch(/\n/);
    }
    expect(parseOverheadArgs(['--throttle'], {}).ok).toBe(false);
    expect(USAGE).toMatch(/--throttle/);
  });
  it('the minimum gate size is 5 pairs and 3 controls', () => {
    expect([MIN_PAIRS, MIN_CONTROLS]).toEqual([5, 3]);
  });
  it('refuses bad usage with a one-line reason', () => {
    for (const argv of [['--pairs', '0'], ['--pairs', 'x'], ['--pairs'], ['--controls', '-1'], ['--controls', '0'], ['--nope'], ['stray'], ['--label', '../x'], ['--label', ''], ['--pairs', '1.5']]) {
      const r = parseOverheadArgs(argv, {});
      expect(r.ok, argv.join(' ')).toBe(false);
      if (!r.ok) expect(r.error).not.toMatch(/\n/);
    }
  });
  it('--help is a usage result, not an error object to run', () => {
    const r = parseOverheadArgs(['--help'], {});
    expect(r.ok).toBe(false);
  });
});

describe('recorder init script', () => {
  /** Runs the init script against a fake page: rAF callbacks queue until the test fires them; time is set by hand. */
  function rig(capacity: number) {
    const rafs: Array<(t: number) => void> = [];
    let now = 0;
    const logged: unknown[][] = [];
    const win: Record<string, unknown> = { requestAnimationFrame: (f: (t: number) => void) => rafs.push(f) };
    const con = { log: (...a: unknown[]) => { logged.push(a); } };
    new Function('window', 'performance', 'console', recorderInitScript(capacity))(win, { now: () => now }, con);
    const st = win.__telemOverhead as { ring: Float64Array; n: number; cap: number; enterAt: number | null; enterLines: number };
    const fire = (t: number) => { now = t; const f = rafs.shift()!; f(t); };
    return { st, fire, con, logged, setNow: (t: number) => { now = t; }, pending: () => rafs.length };
  }
  it('records one performance.now() stamp per frame and keeps asking for the next frame', () => {
    const r = rig(8);
    for (const t of [10, 26, 42]) r.fire(t);
    expect(Array.from(r.st.ring.subarray(0, r.st.n))).toEqual([10, 26, 42]);
    expect(r.pending()).toBe(1);
  });
  it('a ring that wraps is visible as n > cap', () => {
    const r = rig(4);
    for (let t = 1; t <= 6; t++) r.fire(t);
    expect(r.st.n).toBe(6);
    expect(r.st.cap).toBe(4);
  });
  it('notes the page-clock time of the FIRST "has entered the world" line and passes every line through', () => {
    const r = rig(8);
    r.setNow(5000);
    r.con.log('[AC] Game started - 10 models');
    r.con.log('[AC] Jdoe has entered the world.');
    r.setNow(9000);
    r.con.log('[AC] Jdoe has entered the world.');
    expect(r.st.enterAt).toBe(5000);
    expect(r.st.enterLines).toBe(2);
    expect(r.logged).toHaveLength(3);
    expect(r.logged[0]).toEqual(['[AC] Game started - 10 models']);
  });
  it('ignores lines that only mention the phrase and non-string first arguments', () => {
    const r = rig(8);
    r.con.log('the player has entered the world.');
    r.con.log({ a: 1 });
    r.con.log();
    expect(r.st.enterAt).toBeNull();
    expect(r.st.enterLines).toBe(0);
  });
  it('with a burn it busy-waits that many ms inside each frame callback AFTER taking the stamp; without one it never reads the clock again', () => {
    for (const burn of [0, 2]) {
      const rafs: Array<(t: number) => void> = [];
      let reads = 0, now = 100;
      const win: Record<string, unknown> = { requestAnimationFrame: (f: (t: number) => void) => rafs.push(f) };
      new Function('window', 'performance', 'console', recorderInitScript(8, burn))(win, { now: () => { reads++; return (now += 0.25); } }, { log: () => {} });
      const st = win.__telemOverhead as { ring: Float64Array; n: number };
      rafs.shift()!(0);
      expect(st.ring[0]).toBe(100.25); // the stamp is the first clock read of the frame
      if (burn === 0) expect(reads).toBe(1);
      else expect(reads).toBeGreaterThanOrEqual(1 + 2 / 0.25); // the burn loop spun for at least 2 ms of fake time
      expect(now - 100.25).toBeGreaterThanOrEqual(burn);
    }
  });
  it('burnFor: only the ON arm of a sensitivity run burns', () => {
    expect(burnFor('on', 0.5)).toBe(0.5);
    expect(burnFor('off', 0.5)).toBe(0);
    expect(burnFor('on', null)).toBe(0);
    expect(burnFor('off', null)).toBe(0);
  });
  it('the ring restarts at the world entry: a long load phase before it cannot wrap the measured session', () => {
    const r = rig(1000);
    for (let t = 1; t <= 4000; t++) r.fire(t); // 4 s of menu frames at 1 kHz: wraps a 1000-slot ring four times
    expect(r.st.n).toBe(4000);
    r.setNow(4000.5);
    r.con.log('[AC] Jdoe has entered the world.');
    expect(r.st.n).toBe(0);
    for (let t = 4001; t <= 4700; t++) r.fire(t);
    expect(r.st.n).toBe(700);
    expect(r.st.n).toBeLessThanOrEqual(r.st.cap);
    expect(r.st.ring[0]).toBe(4001);
    expect(r.st.ring[699]).toBe(4700);
    // a second entry line (a resume) does not restart it again: that session is invalid anyway, and the stamps stay
    r.con.log('[AC] Jdoe has entered the world.');
    expect(r.st.n).toBe(700);
    expect(r.st.enterLines).toBe(2);
  });
  it('the ring holds the read window since the world entry at 240 Hz, with margin', () => {
    // n counts from the entry (see the restart test), so what must fit is the time until the read: READ_AT_MS
    expect(RING_CAPACITY).toBeGreaterThanOrEqual((READ_AT_MS / 1000 + 10) * 240);
  });
});

describe('session inputs', () => {
  it('the runtime config turns telemetry on for ON only, and keeps automation out of both', () => {
    const on = JSON.parse(runtimeConfigFor('on', 'ws://bench-pc:9090'));
    const off = JSON.parse(runtimeConfigFor('off', 'ws://bench-pc:9090'));
    expect(on).toEqual({ edition: 'dreamweave', features: { automation: false }, bridgeUrl: 'ws://bench-pc:9090', telemetry: true });
    expect(off).toEqual({ ...on, telemetry: false });
  });
  it('the session URL says diag=0 and debug=1, so the tools do not add diag=1', async () => {
    const url = await sessionUrl(loadScenario('town-40fps'));
    const q = new URL(url).searchParams;
    expect(q.get('diag')).toBe('0');
    expect(q.has('debug')).toBe(true);
    expect(q.get('degmul')).toBe('1');
    expect(q.get('renderAdapt')).toBe('0');
    expect(q.getAll('diag')).toHaveLength(1);
  });
  it('captured bodies are parsed; an array is flattened; junk is kept raw', () => {
    expect(parsePostBody('{"outcome":"first_minute"}')).toEqual([{ outcome: 'first_minute' }]);
    expect(parsePostBody('[{"a":1},{"b":2}]')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parsePostBody('not json')).toEqual(['not json']);
    expect(parsePostBody(null)).toEqual([]);
    expect(parsePostBody('')).toEqual([]);
  });
});

describe('telemetry-overhead main', () => {
  const GOOD = { outcome: 'first_minute', entryIndex: 1, zoomPct: 100 };
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'telem-overhead-')); dirs.push(d); return d; };
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  /**
   * A fake session runner. A pair's ON session is `extra` ms slower than its OFF one; the second session of a control is `ctlGap` ms slower than
   * the first. `on` posts a good first_minute unless `silentOn` is set.
   */
  function fake(opts: { extra?: number; ctlGap?: number; silentOn?: boolean; reparkFailAt?: number; throwAt?: number } = {}) {
    const calls: SessionTask[] = [];
    const seenControl = new Map<number, number>();
    const runSession: OverheadDeps['runSession'] = async (task) => {
      calls.push(task);
      const at = calls.length;
      if (opts.throwAt === at) throw new Error('boom');
      let median = 25, p95 = 35;
      if (task.kind === 'control') {
        const k = seenControl.get(task.index) ?? 0;
        seenControl.set(task.index, k + 1);
        if (k === 1) { median += opts.ctlGap ?? 0.1; p95 += opts.ctlGap ?? 0.1; }
      }
      if (task.arm === 'on') { median += opts.extra ?? 0; p95 += opts.extra ?? 0; }
      const out: SessionOutcome = {
        stats: { n: 2500, medianMs: median, p95Ms: p95, meanMs: median },
        posts: task.arm === 'on' && !opts.silentOn ? [GOOD] : [],
        invalid: null, reparked: opts.reparkFailAt !== at, details: { call: at },
      };
      return out;
    };
    return { calls, runSession };
  }
  const NO_CLAIM: Partial<OverheadDeps> = { claim: async () => null };
  const depsOf = (f: ReturnType<typeof fake>, over: Partial<OverheadDeps> = {}): Partial<OverheadDeps> => ({
    runLive: async (fn) => fn({} as never), runSession: f.runSession, log: () => {}, now: () => new Date('2026-12-10T01:02:03.456Z'), ...NO_CLAIM, ...over,
  });
  const read = (dir: string, label: string): OverheadReport => JSON.parse(readFileSync(join(dir, label, 'overhead.json'), 'utf8')) as OverheadReport;

  it('exit codes follow the lab convention', () => {
    expect([EXIT_PASS, EXIT_FAIL, EXIT_INCONCLUSIVE, EXIT_USAGE]).toEqual([0, 3, 4, 64]);
  });
  it('bad usage exits 64 before any lock, preflight or browser', async () => {
    const calls: string[] = [];
    const deps = { runLive: async () => { calls.push('runLive'); return 0; } };
    expect(await main(['--pairs', '0'], deps)).toBe(64);
    expect(await main(['--bogus'], deps)).toBe(64);
    expect(await main(['--help'], deps)).toBe(64);
    expect(await main(['--scenario', 'no-such-scenario-x'], deps)).toBe(64);
    expect(await main(['--preflight-ports', 'abc'], deps)).toBe(64);
    expect(calls).toEqual([]);
  });
  it('a preflight skip on the first session is passed through (10) and writes nothing', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'skipped'], { ...NO_CLAIM, runLive: async () => 10, log: () => {} })).toBe(10);
    expect(existsSync(join(dir, 'skipped'))).toBe(false);
  });
  it('runs the park session, then the schedule, in order, each under its own lock', async () => {
    const f = fake();
    let locks = 0;
    const dir = tmp();
    const code = await main(['--runs-dir', dir, '--label', 'order'], depsOf(f, { runLive: async (fn) => { locks++; return fn({} as never); } }));
    expect(code).toBe(0);
    expect(f.calls[0]).toEqual({ kind: 'park', index: 0, arm: 'off' });
    expect(f.calls.slice(1)).toEqual(schedule(5, 3));
    expect(locks).toBe(1 + 16);
  });
  it('a clean run passes (exit 0) and writes overhead.json with the numbers and every session', async () => {
    const dir = tmp();
    const code = await main(['--runs-dir', dir, '--label', 'ok'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 })));
    expect(code).toBe(0);
    const r = read(dir, 'ok');
    expect(r.verdict).toBe('pass');
    expect(r.dMedian).toBeCloseTo(0.02, 9);
    expect(r.bandMedian).toBeCloseTo(0.1, 9);
    expect(r.sessions).toHaveLength(16);
    expect(r.limits).toEqual({ medianMs: 0.2, p95Ms: 0.5 });
    expect(r.window).toEqual(WINDOW);
    expect(r.aborted).toBeNull();
    expect(r.scenario).toBe('town-40fps');
    expect(r.startedAt).toBe('2026-12-10T01:02:03.456Z');
  });
  it('a run whose ON arm costs too much fails (exit 3)', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'slow'], depsOf(fake({ extra: 0.4, ctlGap: 0.5 })))).toBe(3);
    expect(read(dir, 'slow').verdict).toBe('fail');
  });
  it('an ON arm that never posts is inconclusive (exit 4), however good the numbers', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'silent'], depsOf(fake({ silentOn: true })))).toBe(4);
    const r = read(dir, 'silent');
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons.join(' ')).toMatch(/positive control/);
  });
  it('identical vsync-locked arms are inconclusive (exit 4)', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'locked'], depsOf(fake({ extra: 0, ctlGap: 0 })))).toBe(4);
    expect(read(dir, 'locked').reasons.join(' ')).toMatch(/noise floor/);
  });
  it('a preflight skip part-way writes what ran, as inconclusive, and exits 10', async () => {
    const f = fake({ extra: 0.02 });
    let n = 0;
    const dir = tmp();
    const code = await main(['--runs-dir', dir, '--label', 'midskip'], depsOf(f, { runLive: async (fn) => (++n === 5 ? 10 : fn({} as never)) }));
    expect(code).toBe(10);
    const r = read(dir, 'midskip');
    expect(r.verdict).toBe('inconclusive');
    expect(r.aborted).toMatch(/preflight/);
    expect(r.sessions).toHaveLength(3); // park + 3 measured, the 5th lock was refused
    expect(f.calls).toHaveLength(4);
  });
  it('a session that cannot re-park stops the run (exit 4): the next login would be in another scene', async () => {
    const f = fake({ reparkFailAt: 6 });
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'repark'], depsOf(f))).toBe(4);
    expect(f.calls).toHaveLength(6);
    const r = read(dir, 'repark');
    expect(r.aborted).toMatch(/re-parked/);
    expect(r.verdict).toBe('inconclusive');
  });
  it('a failed park stops the run before any measured session', async () => {
    const f = fake({ reparkFailAt: 1 });
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'park'], depsOf(f))).toBe(4);
    expect(f.calls).toHaveLength(1);
  });
  it('a throwing session is an error (exit 2) with the partial file written', async () => {
    const f = fake({ throwAt: 4 });
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'boom'], depsOf(f))).toBe(2);
    const r = read(dir, 'boom');
    expect(r.aborted).toMatch(/boom/);
    expect(r.verdict).toBe('inconclusive');
  });
  it('an invalid session (the character was moved) makes the run inconclusive', async () => {
    const f = fake({ extra: 0.02 });
    const inner = f.runSession;
    const dir = tmp();
    let n = 0;
    const runSession: OverheadDeps['runSession'] = async (t, o, s) => { const out = await inner(t, o, s); return ++n === 3 ? { ...out, invalid: 'the character was not at the scenario spot after login' } : out; };
    expect(await main(['--runs-dir', dir, '--label', 'moved'], depsOf(f, { runSession }))).toBe(4);
    expect(read(dir, 'moved').reasons.join(' ')).toMatch(/scenario spot/);
  });
  it('a run below 5 pairs / 3 controls is never a gate run: a pass becomes inconclusive (exit 4)', async () => {
    const dir = tmp();
    const code = await main(['--runs-dir', dir, '--label', 'small', '--pairs', '1', '--controls', '1'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 })));
    expect(code).toBe(4);
    const r = read(dir, 'small');
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons.join(' ')).toMatch(/fewer than 5 pairs \/ 3 controls: not a gate run/);
    expect(r.gateRun).toBe(false);
    // 5 pairs but 2 controls is below the minimum too
    expect(await main(['--runs-dir', dir, '--label', 'small2', '--controls', '2'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 })))).toBe(4);
    // the full-size run still passes
    expect(await main(['--runs-dir', dir, '--label', 'full'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 })))).toBe(0);
    expect(read(dir, 'full').gateRun).toBe(true);
  });
  it('a small run that FAILS stays a fail (only a pass is held back)', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'smallfail', '--pairs', '1', '--controls', '1'], depsOf(fake({ extra: 0.4, ctlGap: 0.5 })))).toBe(3);
  });
  it('a limit breach with both bands 0 is a fail (exit 3), not inconclusive', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'zerobreach'], depsOf(fake({ extra: 5, ctlGap: 0 })))).toBe(3);
    expect(read(dir, 'zerobreach').verdict).toBe('fail');
  });
  it('--throttle reaches every session (park included as an option, applied only to measured ones by liveSession) and is recorded in the file', async () => {
    const dir = tmp();
    const seen: number[] = [];
    const f = fake({ extra: 0, ctlGap: 0.1 });
    const inner = f.runSession;
    const runSession: OverheadDeps['runSession'] = async (t, o, sc) => { seen.push(o.throttle); return inner(t, o, sc); };
    const lines: string[] = [];
    await main(['--runs-dir', dir, '--label', 'thr', '--throttle', '4'], depsOf(f, { runSession, log: (l) => lines.push(l) }));
    expect(seen.length).toBeGreaterThan(10);
    expect(new Set(seen)).toEqual(new Set([4]));
    expect(read(dir, 'thr').throttle).toBe(4);
    expect(lines.join('\n')).toMatch(/CPU throttle 4x/);
    await main(['--runs-dir', dir, '--label', 'nothr'], depsOf(fake({ extra: 0, ctlGap: 0.1 })));
    expect(read(dir, 'nothr').throttle).toBe(1);
  });
  it('a sensitivity run is labelled, hands the burn to the sessions, and is not a gate run', async () => {
    const dir = tmp();
    const seen: Array<number | null> = [];
    const f = fake({ extra: 0.6, ctlGap: 0.1 });
    const inner = f.runSession;
    const runSession: OverheadDeps['runSession'] = async (t, o, sc) => { seen.push(o.sensitivityMs); return inner(t, o, sc); };
    const code = await main(['--runs-dir', dir, '--label', 'sens', '--sensitivity', '0.5'], depsOf(f, { runSession }));
    expect(code).toBe(0); // the injected cost is found (verdict fail, dMedian >= half of it, a full-size run): only then does a sensitivity run exit 0
    const r = read(dir, 'sens');
    expect(r.verdict).toBe('fail');
    expect(r.run).toBe('sensitivity');
    expect(r.sensitivityMs).toBe(0.5);
    expect(r.gateRun).toBe(false);
    expect(new Set(seen)).toEqual(new Set([0.5]));
  });
  it('sensitivity exit contract at 5/3: exit 0 ONLY when the gate saw the injected cost (verdict fail)', async () => {
    const dir = tmp();
    // the injected cost is above the limit: the gate sees it -> exit 0
    expect(await main(['--runs-dir', dir, '--label', 'sens-seen', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.6, ctlGap: 0.1 })))).toBe(0);
    const seen = read(dir, 'sens-seen');
    expect(seen.verdict).toBe('fail');
    expect(seen.run).toBe('sensitivity');
    expect(seen.gateRun).toBe(false);
  });
  it('a sensitivity run that would PASS is rewritten to inconclusive and exits 4: `sens && ship` must not read it as success', async () => {
    const dir = tmp();
    const lines: string[] = [];
    const code = await main(['--runs-dir', dir, '--label', 'sens-blind', '--sensitivity', '0.5'], depsOf(fake({ extra: 0, ctlGap: 0.1 }), { log: (l) => lines.push(l) }));
    expect(code).toBe(4);
    expect(code).not.toBe(0);
    const r = read(dir, 'sens-blind');
    expect(r.verdict).toBe('inconclusive');
    expect(r.gateRun).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/sensitivity run did not fail: the gate is blind at \+0\.5 ms/);
    expect(lines.join('\n')).toMatch(/SENSITIVITY BLIND/);
    expect(lines.join('\n')).not.toMatch(/SENSITIVITY OK/);
  });
  it('a THIN sensitivity run (1 pair / 1 control) never reads as the gate seeing the cost, even when it fails: that can be noise', async () => {
    const dir = tmp();
    const code = await main(['--runs-dir', dir, '--label', 'sens-thin', '--sensitivity', '0.5', '--pairs', '1', '--controls', '1'], depsOf(fake({ extra: 0.6, ctlGap: 0.1 })));
    expect(code).toBe(4);
    const r = read(dir, 'sens-thin');
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons.join(' ')).toMatch(/fewer than 5 pairs \/ 3 controls/);
    expect(r.gateRun).toBe(false);
    // 5 pairs but 2 controls is thin too
    expect(await main(['--runs-dir', dir, '--label', 'sens-thin2', '--sensitivity', '0.5', '--controls', '2'], depsOf(fake({ extra: 0.6, ctlGap: 0.1 })))).toBe(4);
  });
  it('a 5/3 sensitivity run whose fail is NOISE, not the injected cost, exits 4 (dMedian under half of the burn)', async () => {
    const dir = tmp();
    const lines: string[] = [];
    // ON is only 0.05 ms slower than OFF against a 0.01 ms band: a band fail, but nowhere near +0.5 ms
    const code = await main(['--runs-dir', dir, '--label', 'sens-noise', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.05, ctlGap: 0.01 }), { log: (l) => lines.push(l) }));
    expect(code).toBe(4);
    const r = read(dir, 'sens-noise');
    expect(r.verdict).toBe('inconclusive');
    expect(r.reasons.join(' ')).toMatch(/not the injected cost/);
    expect(lines.join('\n')).toMatch(/SENSITIVITY BLIND/);
  });
  it('a 5/3 sensitivity run that finds at least half of the burn is OK (the edge: exactly half)', async () => {
    expect(await main(['--runs-dir', tmp(), '--label', 'sens-half', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.25, ctlGap: 0.1 })))).toBe(0);
    expect(await main(['--runs-dir', tmp(), '--label', 'sens-under', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.2, ctlGap: 0.01 })))).toBe(4);
  });
  it('a sensitivity run says SENSITIVITY OK only when it failed', async () => {
    const lines: string[] = [];
    await main(['--runs-dir', tmp(), '--label', 'sens-ok-line', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.6, ctlGap: 0.1 }), { log: (l) => lines.push(l) }));
    expect(lines.join('\n')).toMatch(/SENSITIVITY OK \(gate saw \+0\.5 ms\)/);
    expect(lines.join('\n')).not.toMatch(/SENSITIVITY BLIND/);
  });
  it('a sensitivity run that is inconclusive stays exit 4 (a silent ON arm)', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'sens-inc', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.6, silentOn: true })))).toBe(4);
    expect(read(dir, 'sens-inc').verdict).toBe('inconclusive');
  });
  it('a sensitivity run that stops early is not a success either', async () => {
    const dir = tmp();
    let n = 0;
    expect(await main(['--runs-dir', dir, '--label', 'sens-skip', '--sensitivity', '0.5'], depsOf(fake({ extra: 0.6 }), { runLive: async (fn) => (++n === 5 ? 10 : fn({} as never)) }))).toBe(10);
  });
  it('a sensitivity pass below 5/3 is also blind (exit 4), with the sensitivity reason', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'sens-small', '--sensitivity', '0.5', '--pairs', '1', '--controls', '1'], depsOf(fake({ extra: 0, ctlGap: 0.1 })))).toBe(4);
    expect(read(dir, 'sens-small').reasons.join(' ')).toMatch(/gate is blind at \+0\.5 ms/);
  });
  it('an overhead.json that appears during the run (a race on the label) is never overwritten: exit 64', async () => {
    const dir = tmp();
    const f = fake({ extra: 0.02, ctlGap: 0.1 });
    const inner = f.runSession;
    const runSession: OverheadDeps['runSession'] = async (t, o, sc) => {
      if (t.kind === 'park') { mkdirSync(join(dir, 'race'), { recursive: true }); writeFileSync(join(dir, 'race', 'overhead.json'), 'someone else'); }
      return inner(t, o, sc);
    };
    const lines: string[] = [];
    expect(await main(['--runs-dir', dir, '--label', 'race'], depsOf(f, { runSession, log: (l) => lines.push(l) }))).toBe(64);
    expect(readFileSync(join(dir, 'race', 'overhead.json'), 'utf8')).toBe('someone else');
  });
  it('a normal run says run=gate and carries the OFF cadence', async () => {
    const dir = tmp();
    await main(['--runs-dir', dir, '--label', 'plain'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 })));
    const r = read(dir, 'plain');
    expect(r.run).toBe('gate');
    expect(r.sensitivityMs).toBeNull();
    expect(r.offMedianMs).toBeGreaterThan(24);
    expect(r.offP95Ms).toBeGreaterThan(34);
  });
  it('a lock that returns 0 without running the session is an error (exit 2), first or later', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'nores1'], { ...NO_CLAIM, runLive: async () => 0, log: () => {} })).toBe(2);
    const f = fake({ extra: 0.02 });
    let n = 0;
    const code = await main(['--runs-dir', dir, '--label', 'nores2'], depsOf(f, { runLive: async (fn) => (++n === 4 ? 0 : fn({} as never)) }));
    expect(code).toBe(2);
    expect(read(dir, 'nores2').aborted).toMatch(/no result/);
  });
  it('the account is claimed ONCE for the whole run and released at the end, however the run ends', async () => {
    const dir = tmp();
    let claims = 0, releases = 0;
    const claim = async () => { claims++; return { release: () => { releases++; } }; };
    expect(await main(['--runs-dir', dir, '--label', 'claim-ok'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 }), { claim }))).toBe(0);
    expect([claims, releases]).toEqual([1, 1]);
    expect(await main(['--runs-dir', dir, '--label', 'claim-throw'], depsOf(fake({ throwAt: 3 }), { claim }))).toBe(2);
    expect([claims, releases]).toEqual([2, 2]);
  });
  it('an account held by another tool at the start ends the run cleanly: exit 10, nothing run, nothing written', async () => {
    const dir = tmp();
    const f = fake();
    const code = await main(['--runs-dir', dir, '--label', 'held'], depsOf(f, { claim: async () => { throw new AccountLockedError('account perfacjs is in use by a tool', null); } }));
    expect(code).toBe(10);
    expect(f.calls).toHaveLength(0);
    expect(existsSync(join(dir, 'held'))).toBe(false);
  });
  it('a lock conflict raised mid-run (no process.exit) writes what finished as inconclusive and exits 10', async () => {
    const dir = tmp();
    const f = fake({ extra: 0.02 });
    const inner = f.runSession;
    const runSession: OverheadDeps['runSession'] = async (t, o, s) => {
      if (f.calls.length === 4) throw new AccountLockedError('account perfacjs is in use by another tool', null);
      return inner(t, o, s);
    };
    const code = await main(['--runs-dir', dir, '--label', 'midlock'], depsOf(f, { runSession }));
    expect(code).toBe(10);
    const r = read(dir, 'midlock');
    expect(r.sessions).toHaveLength(3); // park + 3 measured finished; the 5th session start was refused
    expect(r.verdict).toBe('inconclusive');
    expect(r.aborted).toMatch(/in use by another tool/);
  });
  it('refuses to overwrite an existing overhead.json (exit 64) before any lock or session', async () => {
    const dir = tmp();
    expect(await main(['--runs-dir', dir, '--label', 'once'], depsOf(fake({ extra: 0.02, ctlGap: 0.1 })))).toBe(0);
    const before = readFileSync(join(dir, 'once', 'overhead.json'), 'utf8');
    const f = fake();
    let locks = 0;
    const code = await main(['--runs-dir', dir, '--label', 'once'], depsOf(f, { runLive: async (fn) => { locks++; return fn({} as never); } }));
    expect(code).toBe(64);
    expect(locks).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect(readFileSync(join(dir, 'once', 'overhead.json'), 'utf8')).toBe(before);
  });
  it('the summary line names the verdict, both differences, bands and limits', () => {
    const line = summaryLine({ verdict: 'pass', dMedian: 0.05, dP95: 0.1, bandMedian: 0.12, bandP95: 0.2 });
    expect(line).toMatch(/PASS/);
    expect(line).toMatch(/0\.050/);
    expect(line).toMatch(/limit 0\.5/);
    expect(line).not.toMatch(/SENSITIVITY/);
  });
  it('the summary line of a sensitivity run says OK only for a fail', () => {
    const r = { dMedian: 0.6, dP95: 0.6, bandMedian: 0.1, bandP95: 0.1, sensitivityMs: 0.5 };
    expect(summaryLine({ ...r, verdict: 'fail' })).toMatch(/SENSITIVITY OK \(gate saw \+0\.5 ms\)/);
    expect(summaryLine({ ...r, verdict: 'inconclusive' })).toMatch(/SENSITIVITY BLIND/);
    expect(summaryLine({ ...r, verdict: 'pass' })).toMatch(/SENSITIVITY BLIND/);
  });
});

describe('cpuThrottle', () => {
  const fakeCdp = (log: Array<[string, unknown]>, failSend = false) => ({ send: async (m: string, p?: Record<string, unknown>) => { log.push([m, p]); if (failSend) throw new Error('target closed'); } });
  it('sends Emulation.setCPUThrottlingRate with the rate only when it is above 1', async () => {
    const log: Array<[string, unknown]> = [];
    let opened = 0;
    const t = cpuThrottle(async () => { opened++; return fakeCdp(log); }, 4);
    await t.apply();
    expect(log).toEqual([['Emulation.setCPUThrottlingRate', { rate: 4 }]]);
    const none: Array<[string, unknown]> = [];
    const t1 = cpuThrottle(async () => fakeCdp(none), 1);
    await t1.apply(); await t1.reset();
    expect(none).toEqual([]);
    expect(opened).toBe(1);
  });
  it('reset sends rate 1 after an error in the session, and never throws', async () => {
    const log: Array<[string, unknown]> = [];
    const t = cpuThrottle(async () => fakeCdp(log), 2.5);
    await expect((async () => { try { await t.apply(); throw new Error('session failed'); } finally { await t.reset(); } })()).rejects.toThrow('session failed');
    expect(log).toEqual([['Emulation.setCPUThrottlingRate', { rate: 2.5 }], ['Emulation.setCPUThrottlingRate', { rate: 1 }]]);
    // the browser is gone: reset swallows it
    const t2 = cpuThrottle(async () => fakeCdp([], true), 3);
    await expect(t2.apply()).rejects.toThrow('target closed');
    await expect(t2.reset()).resolves.toBeUndefined();
  });
  it('reset is a no-op when apply never ran, and runs once', async () => {
    const log: Array<[string, unknown]> = [];
    const t = cpuThrottle(async () => fakeCdp(log), 3);
    await t.reset();
    expect(log).toEqual([]);
    await t.apply(); await t.reset(); await t.reset();
    expect(log.length).toBe(2);
  });
  it('liveSession wires it: the park session is never throttled, apply is before the window, reset is in the finally', () => {
    const src = readFileSync(fileURLToPath(new URL('../tools/telemetry-overhead.ts', import.meta.url)), 'utf8');
    expect(src).toContain('measure ? o.throttle : 1)');
    const apply = src.indexOf('await throttle.apply()');
    expect(apply).toBeGreaterThan(src.indexOf('applyPinsTask(perfPage'));
    expect(apply).toBeLessThan(src.indexOf('details.pinsAtMs'));
    const fn = src.slice(src.indexOf('async function liveSession'));
    const fin = fn.slice(fn.indexOf('} finally {'));
    const code = fin.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const r = code.indexOf('await throttle.reset()');
    expect(r).toBeGreaterThan(-1);
    expect(r).toBeLessThan(code.indexOf('browser.close()'));
    expect(r).toBeLessThan(code.indexOf('unhook()'));
    expect(code.indexOf('browser.close()')).toBeGreaterThan(-1);
    expect(code.indexOf('unhook()')).toBeGreaterThan(-1);
  });
  it('reset gives up after the timeout when the renderer hangs, and apply detaches its session', async () => {
    const detached: string[] = [];
    const hang = { send: () => new Promise<unknown>(() => {}), detach: async () => { detached.push('hang'); } };
    const t = cpuThrottle(async () => ({ send: async () => undefined, detach: async () => { detached.push('apply'); } }), 3);
    await t.apply();
    expect(detached).toEqual(['apply']);
    const t2 = cpuThrottle(async () => hang, 3);
    const hangApply = t2.apply(); // never resolves
    void hangApply;
    await new Promise((r) => setTimeout(r, 5));
    const t0 = Date.now();
    await t2.reset();
    expect(Date.now() - t0).toBeLessThan(THROTTLE_RESET_TIMEOUT_MS + 1500);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(THROTTLE_RESET_TIMEOUT_MS - 50);
  }, 10_000);
});
