/** Auto-play Phase 0: the report math of `hitch-probe --autoplay` (tools/lib/autoplay-probe-lib.ts), with fixed inputs. */
import { describe, expect, it } from 'vitest';
import { AP_SPAN_NAMES } from '../packages/renderer/src/dreamweave/autoplay/apSpans.js';
import { ROUTINE_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { seriesOfFrames } from '../tools/lib/perf-ab-lib.js';
import { detectTeleport, distStats, frameStats, longEntriesIn, selectFrameGaps, spansOverlapping, teleportJumpLimitM, teleportVerdict, TELEPORT_IN_WINDOW_EXIT, TELEPORT_JUMP_BASE_M, MAX_RUN_SPEED_MPS, parseAutoplayMode, parseZoneWait, zoneWaitDecision, ZONE_REFUSED_EXIT, ZONE_UNANSWERED_EXIT, withAutoplayKeys, percentile, ribbonGraphShare, ribbonStepShare, routinePartStats, runFlags, spanStats, turnOnSet } from '../tools/lib/autoplay-probe-lib.js';

const ap = (o: Partial<Record<(typeof AP_SPAN_NAMES)[number], number>>): number[] => AP_SPAN_NAMES.map((n) => o[n] ?? 0);
const routine = (o: Partial<Record<(typeof ROUTINE_PHASES)[number], number>>): number[] => ROUTINE_PHASES.map((n) => o[n] ?? 0);

describe('hitch-probe autoplay report', () => {
  it('percentile is the probe convention: sorted, index floor(p * n), clamped', () => {
    const v = [9, 1, 5, 3, 7, 2, 8, 4, 6, 10];
    expect(percentile(v, 0.5)).toBe(6);
    expect(percentile(v, 0.95)).toBe(10);
    expect(percentile(v, 0.99)).toBe(10);
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([1, 2, 3, 4, 5, 6, 7], 0.5)).toBe(4); // floor(3.5) = 3: the upper index is not taken
    expect(percentile([1, 2, 3, 4, 5, 6, 7], 0.95)).toBe(7);
    expect(distStats(v)).toEqual({ count: 10, p50: 6, p95: 10, p99: 10, max: 10 });
    expect(distStats([])).toEqual({ count: 0, p50: null, p95: null, p99: null, max: null });
  });

  it('turnOnSet keeps what overlaps [turn-on, turn-on + 2000] (ends at or after the turn-on, starts within the window), in start order, and marks what began before', () => {
    const items = [{ start: 900, dur: 80 }, { start: 3000, dur: 60 }, { start: 1000, dur: 120 }, { start: 2999.9, dur: 70 }, { start: 3000.1, dur: 90 }, { start: 5000, dur: 400 }];
    expect(turnOnSet(items, 1000).map((e) => e.start)).toEqual([1000, 2999.9, 3000]);
    expect(turnOnSet(items, 1000, 500).map((e) => e.start)).toEqual([1000]);
    // The call's own task starts before the timestamp the page read inside the call: kept and marked. One that ended before the turn-on, or ends exactly at it, is the boundary.
    expect(turnOnSet([{ start: 999.6, dur: 400 }], 1000)).toEqual([{ start: 999.6, dur: 400, beginsBefore: true }]);
    expect(turnOnSet([{ start: 900, dur: 80 }], 1000)).toEqual([]);
    expect(turnOnSet([{ start: 900, dur: 100 }], 1000).length).toBe(1);
    expect(turnOnSet([{ start: 899.9, dur: 100 }], 1000).length).toBe(0);
    expect(turnOnSet([{ start: 1000, dur: 5 }], 1000)[0].beginsBefore).toBe(false);
  });

  it('distStats does not spread into Math.max: 200000 values do not overflow the stack', () => {
    const v = Array.from({ length: 200000 }, (_, i) => (i * 7919) % 200000);
    expect(distStats(v)).toEqual({ count: 200000, p50: 100000, p95: 190000, p99: 198000, max: 199999 });
  });

  it('spanStats: per-span count and percentiles over the measures that start inside the window; a span that never ran has count 0', () => {
    const m = [
      { name: 'ap:graph', start: 10, dur: 30 }, { name: 'ap:graph', start: 20, dur: 10 },
      { name: 'ap:graph', start: 5000, dur: 99 }, // outside the window
      { name: 'ap:lof', start: 12, dur: 1 }, { name: 'ap:lof', start: 13, dur: 2 }, { name: 'ap:lof', start: 14, dur: 3 }, { name: 'ap:lof', start: 15, dur: 4 },
      { name: 'other', start: 11, dur: 500 },
    ];
    const s = spanStats(m, 0, 1000);
    expect(s['ap:graph']).toEqual({ count: 2, p50: 30, p95: 30, p99: 30, max: 30, totalMs: 40 });
    expect(s['ap:lof']).toEqual({ count: 4, p50: 3, p95: 4, p99: 4, max: 4, totalMs: 10 });
    expect(s['ap:tour'].count).toBe(0);
    expect(s['ap:tour'].totalMs).toBe(0);
    expect(spanStats([], 0, 1)['ap:graph']).toEqual({ count: 0, p50: null, p95: null, p99: null, max: null, totalMs: 0 });
    expect(Object.keys(s)).toEqual([...AP_SPAN_NAMES]);
  });

  it('routinePartStats: per-frame percentiles of each routine part, in ROUTINE_PHASES order', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ routine: routine({ plan: i + 1, scan: i === 99 ? 50 : 0 }), ap: ap({}) }));
    const s = routinePartStats(rows);
    expect(Object.keys(s)).toEqual([...ROUTINE_PHASES]);
    expect(s.plan).toEqual({ count: 100, p50: 51, p95: 96, p99: 100, max: 100 });
    expect(s.scan.p95).toBe(0);
    expect(s.scan.p99).toBe(50);
    expect(s.scan.max).toBe(50);
  });

  it('ribbonGraphShare: frames where ap:ribbon-step + ap:graph is strictly over 4 ms, of all frames', () => {
    const rows = [
      { routine: [], ap: ap({ 'ap:ribbon-step': 4, 'ap:graph': 0 }) },      // exactly 4: not over
      { routine: [], ap: ap({ 'ap:ribbon-step': 3, 'ap:graph': 1.5 }) },    // 4.5: over
      { routine: [], ap: ap({ 'ap:route': 50 }) },                           // neither span: not over
      { routine: [], ap: ap({ 'ap:graph': 7 }) },                            // over
    ];
    expect(ribbonGraphShare(rows)).toEqual({ frames: 4, over: 2, share: 0.5 });
    expect(ribbonGraphShare(rows, 8)).toEqual({ frames: 4, over: 0, share: 0 });
    expect(ribbonGraphShare([])).toEqual({ frames: 0, over: 0, share: null });
    expect(ribbonGraphShare([{ routine: [], ap: [] }])).toEqual({ frames: 1, over: 0, share: 0 });
  });

  it('ribbonStepShare: frames where ap:ribbon-step alone is strictly over the threshold', () => {
    const rows = [
      { routine: [], ap: ap({ 'ap:ribbon-step': 4 }) },
      { routine: [], ap: ap({ 'ap:ribbon-step': 4.1 }) },
      { routine: [], ap: ap({ 'ap:graph': 30 }) },
    ];
    expect(ribbonStepShare(rows)).toEqual({ frames: 3, over: 1, share: 1 / 3 });
    expect(ribbonGraphShare(rows).over).toBe(2);
    expect(ribbonStepShare([])).toEqual({ frames: 0, over: 0, share: null });
  });

  it('perf-ab keeps its phase rows: the Phase 0 extra cost keys on a page frame add none', () => {
    const frame = { cost: { anim: 2, render: 5, 'routine.plan': 1, 'ap:graph': 3 }, context: {} };
    const s = seriesOfFrames([frame, frame]);
    expect(Object.keys(s.phases).sort()).toEqual(['anim', 'render']);
  });

  it('withAutoplayKeys: a run without --autoplay keeps exactly the base key list; with a mode it adds autoplayMode and autoplay only', () => {
    // The base key list of a no-autoplay report. `renderer` was added deliberately (the WebGL renderer string, every run): it is the ONE key a run without --autoplay gains.
    const base = { startedAt: 'x', renderer: null, run: 60, summaries: [], report: [] };
    expect(Object.keys(base)).toEqual(['startedAt', 'renderer', 'run', 'summaries', 'report']);
    expect(Object.keys(withAutoplayKeys(base, null, []))).toEqual(Object.keys(base));
    expect(Object.keys(withAutoplayKeys(base, 'fight', [{ a: 1 }]))).toEqual([...Object.keys(base), 'autoplayMode', 'autoplay']);
    expect(withAutoplayKeys(base, 'patrol', [])).toMatchObject({ autoplayMode: 'patrol', autoplay: [] });
  });

  it('ap:tour total is the sum of its slice durations; a span total sums every entry inside the window and nothing outside it', () => {
    const m = [{ name: 'ap:tour', start: 1, dur: 12.5 }, { name: 'ap:tour', start: 20, dur: 7.25 }, { name: 'ap:tour', start: 90, dur: 100 }];
    expect(spanStats(m, 0, 50)['ap:tour']).toMatchObject({ count: 2, totalMs: 19.75 });
    expect(spanStats(m, 0, 90)['ap:tour'].totalMs).toBe(119.75); // a start exactly at the window end is inside
    expect(spanStats(m, 0, 89.9)['ap:tour'].totalMs).toBe(19.75);
  });

  it('spansOverlapping: spans inside, straddling either edge and enclosing a task are listed with their overlap, largest first; one that only touches an edge is not', () => {
    const task = { start: 1000, dur: 100 }; // [1000, 1100]
    const m = [
      { name: 'ap:graph', start: 1010, dur: 60 },     // inside: overlap 60
      { name: 'ap:route', start: 950, dur: 80 },      // straddles the start: [950, 1030] overlap 30
      { name: 'ap:lof', start: 1090, dur: 50 },       // straddles the end: overlap 10
      { name: 'ap:tour', start: 900, dur: 400 },      // encloses the task: overlap 100
      { name: 'ap:probe', start: 900, dur: 100 },     // ends exactly at the start: touches only
      { name: 'ap:ribbon-step', start: 1100, dur: 5 }, // starts exactly at the end: touches only
      { name: 'ap:graph', start: 5000, dur: 5 },      // far away
    ];
    const out = spansOverlapping(m, task.start, task.dur, 800);
    expect(out.map((o) => [o.name, o.overlapMs])).toEqual([['ap:tour', 100], ['ap:graph', 60], ['ap:route', 30], ['ap:lof', 10]]);
    expect(out[1]).toEqual({ name: 'ap:graph', afterTurnOnMs: 210, dur: 60, overlapMs: 60 }); // times are relative to the turn-on (800)
    expect(spansOverlapping(m, 1099.9, 0.2, 800).map((o) => o.name)).toEqual(['ap:tour', 'ap:lof', 'ap:ribbon-step']); // a 0.2 ms task across the 1100 touch point: the span that only touched [1000, 1100] now overlaps (equal overlaps: earlier start first)
    expect(spansOverlapping([], 1000, 100, 0)).toEqual([]);
    expect(spansOverlapping(m, 1000, 0, 0)).toEqual([]); // an empty task overlaps nothing
    // equal overlap: the earlier start first
    expect(spansOverlapping([{ name: 'ap:lof', start: 20, dur: 10 }, { name: 'ap:graph', start: 10, dur: 10 }], 0, 100, 0).map((o) => o.name)).toEqual(['ap:graph', 'ap:lof']);
  });

  it('longEntriesIn: entries of at least 50 ms that start inside [from, to], in start order', () => {
    const items = [{ start: 300, dur: 50 }, { start: 100, dur: 49.9 }, { start: 200, dur: 120 }, { start: 1000, dur: 500 }, { start: 99.9, dur: 90 }];
    expect(longEntriesIn(items, 100, 1000).map((e) => e.start)).toEqual([200, 300, 1000]); // 49.9 is under, 99.9 starts before, 1000 starts exactly at the end
    expect(longEntriesIn(items, 100, 999.9).map((e) => e.start)).toEqual([200, 300]);
    expect(longEntriesIn([], 0, 10)).toEqual([]);
  });

  it('frameStats: p50 / p95 / p99 of the gaps, and the counts strictly over 50 ms and over 100 ms (a gap of exactly 50 or 100 is not over)', () => {
    const gaps = [16.7, 16.7, 50, 50.1, 100, 100.1, 250];
    const f = frameStats(gaps);
    expect(f.over50ms).toBe(4); // 50.1, 100, 100.1, 250
    expect(f.over100ms).toBe(2); // 100.1, 250
    expect(f.rafGapMs).toEqual({ count: 7, p50: 50.1, p95: 250, p99: 250, max: 250 });
    expect(frameStats([50, 100])).toMatchObject({ over50ms: 1, over100ms: 0 });
    expect(frameStats([50])).toMatchObject({ over50ms: 0, over100ms: 0 });
    expect(frameStats([])).toEqual({ rafGapMs: { count: 0, p50: null, p95: null, p99: null, max: null }, over50ms: 0, over100ms: 0 });
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    expect(frameStats(hundred).rafGapMs).toEqual({ count: 100, p50: 51, p95: 96, p99: 100, max: 100 });
  });

  it('selectFrameGaps: gaps that start at or after `from` and end at or before `to`', () => {
    const frames = [{ t: 100, d: 20 }, { t: 120, d: 20 }, { t: 140, d: 20 }, { t: 160, d: 20 }];
    expect(selectFrameGaps(frames, 100, 160)).toEqual([20, 20, 20]); // the first starts at 80: before `from`
    expect(selectFrameGaps(frames, 80, 140)).toEqual([20, 20, 20]);
    expect(selectFrameGaps(frames, 80, 139.9)).toEqual([20, 20]);
    expect(selectFrameGaps([], 0, 1)).toEqual([]);
  });

  it('teleportJumpLimitM: the base slack plus top speed times the gap; the constants are the ones the report quotes', () => {
    expect(teleportJumpLimitM(500)).toBe(TELEPORT_JUMP_BASE_M + MAX_RUN_SPEED_MPS * 0.5);
    expect(teleportJumpLimitM(500)).toBe(57.5);
    expect(teleportJumpLimitM(0)).toBe(50);
    expect(teleportJumpLimitM(-5)).toBe(50);
    expect(teleportJumpLimitM(2000)).toBe(80);
  });

  it('detectTeleport: a position jump beyond the limit fires, exactly at the limit does not; the statistics stop at the last good sample', () => {
    const at = (metres: number) => [{ t: 10000, x: 100, z: 100 }, { t: 10500, x: 100 + metres, z: 100 }];
    expect(detectTeleport({ turnOnAt: 5000, phaseEnd: 20000, loginCompleteTimes: [], positions: at(57.5) })).toBeNull(); // exactly the limit: not a jump
    const j = detectTeleport({ turnOnAt: 5000, phaseEnd: 20000, loginCompleteTimes: [], positions: at(57.6) });
    expect(j).toMatchObject({ kind: 'position-jump', at: 10000, afterTurnOnMs: 5000, inTurnOnWindow: false, jump: { metres: 58, limitM: 57.5, dtMs: 500 } });
    // a normal run (about 6.5 m/s: 3.25 m per 500 ms) never fires, and neither does a sample gap stretched by a busy page at the same speed
    expect(detectTeleport({ turnOnAt: 0, phaseEnd: 99999, loginCompleteTimes: [], positions: [{ t: 1000, x: 0, z: 0 }, { t: 1500, x: 3.25, z: 0 }, { t: 3500, x: 16.25, z: 0 }] })).toBeNull();
  });

  it('detectTeleport: the diagonal case is measured as a straight line (40, 41 is 57.28 m: under the 500 ms limit)', () => {
    expect(detectTeleport({ turnOnAt: 0, phaseEnd: 99999, loginCompleteTimes: [], positions: [{ t: 1000, x: 0, z: 0 }, { t: 1500, x: 40, z: 41 }] })).toBeNull();
    expect(detectTeleport({ turnOnAt: 0, phaseEnd: 99999, loginCompleteTimes: [], positions: [{ t: 1000, x: 0, z: 0 }, { t: 1500, x: 41, z: 41 }] })?.kind).toBe('position-jump'); // 57.98 m
  });

  it('detectTeleport: a second LoginComplete after the turn-on is a teleport; one at or before the turn-on, after the phase, or without a page time is not', () => {
    const base = { turnOnAt: 1000, phaseEnd: 9000, positions: [] };
    expect(detectTeleport({ ...base, loginCompleteTimes: [500, 1000, 9001, null] })).toBeNull(); // the turn-on's own, exactly at it, after the phase end, unknown
    expect(detectTeleport({ ...base, loginCompleteTimes: [500, 4000] })).toMatchObject({ kind: 'login-complete', at: 4000, afterTurnOnMs: 3000, inTurnOnWindow: false });
    expect(detectTeleport({ ...base, loginCompleteTimes: [9000] })).toMatchObject({ at: 9000 }); // exactly at the phase end is inside the phase
  });

  it('detectTeleport: the 2 s turn-on window edge is inclusive; the earlier of the two signals wins; samples before the turn-on are not a pair', () => {
    const lc = (t: number) => detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [t], positions: [] });
    expect(lc(3000)).toMatchObject({ afterTurnOnMs: 2000, inTurnOnWindow: true }); // exactly 2 s after turn-on
    expect(lc(3000.1)).toMatchObject({ inTurnOnWindow: false });
    expect(lc(1000.1)).toMatchObject({ inTurnOnWindow: true });
    // a jump at 3000 (last good sample) is earlier than a LoginComplete at 4000
    const both = detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [4000], positions: [{ t: 3000, x: 0, z: 0 }, { t: 3500, x: 5000, z: 0 }] });
    expect(both).toMatchObject({ kind: 'position-jump', at: 3000 });
    // the jump that happened between two samples both before the turn-on is not this run's
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 100, x: 0, z: 0 }, { t: 600, x: 5000, z: 0 }] })).toBeNull();
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [] })).toBeNull();
    // a jump in the gap that straddles the phase end counts (its last good sample is in the phase); one whose last good sample is already past the end does not
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 8900, x: 0, z: 0 }, { t: 9400, x: 5000, z: 0 }] })).toMatchObject({ kind: 'position-jump', at: 8900 });
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 9000, x: 0, z: 0 }, { t: 9500, x: 5000, z: 0 }] })).toMatchObject({ at: 9000 });
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 9000.1, x: 0, z: 0 }, { t: 9500, x: 5000, z: 0 }] })).toBeNull();
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 2000, x: 1, z: 1 }] })).toBeNull();
    // the pair straddling the turn-on counts when its later sample is after it; its `at` before the turn-on reads as +0
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 800, x: 0, z: 0 }, { t: 1300, x: 5000, z: 0 }] })).toMatchObject({ at: 800, afterTurnOnMs: 0, inTurnOnWindow: true });
  });

  it('teleportVerdict: exit 6 inside the turn-on window (edge included), 0 after it; the reason names the signal and the window the statistics cover; none is null', () => {
    expect(teleportVerdict(null, 1000)).toBeNull();
    const inWin = teleportVerdict(detectTeleport({ turnOnAt: 0, phaseEnd: 9000, loginCompleteTimes: [2000], positions: [] }), 2000);
    expect(inWin).toMatchObject({ exit: TELEPORT_IN_WINDOW_EXIT });
    expect(inWin?.reason).toMatch(/second LoginComplete.*\+2000 ms after turn-on.*only the 2000 ms before it/);
    const after = teleportVerdict(detectTeleport({ turnOnAt: 0, phaseEnd: 9000, loginCompleteTimes: [2001], positions: [] }), 2001);
    expect(after?.exit).toBe(0);
    const jump = teleportVerdict(detectTeleport({ turnOnAt: 0, phaseEnd: 99999, loginCompleteTimes: [], positions: [{ t: 8000, x: 0, z: 0 }, { t: 8500, x: 9999, z: 0 }] }), 8000);
    expect(jump?.reason).toMatch(/position jump of 9999 m in 500 ms \(limit 57.5 m\).*\+8000 ms/);
    expect(jump?.exit).toBe(0);
    expect(TELEPORT_IN_WINDOW_EXIT).toBe(6);
    expect(new Set([TELEPORT_IN_WINDOW_EXIT, 2, 3, 4, 5, 64, 73, 75, 78]).size).toBe(9);
  });

  it('zoneWaitDecision: every branch, including the boundary at exactly the limit', () => {
    const L = 10000;
    expect(zoneWaitDecision(['outside'], 0, L)).toEqual({ action: 'proceed' });
    expect(zoneWaitDecision(['unknown', 'unknown', 'outside'], 9000, L)).toEqual({ action: 'proceed' });
    expect(zoneWaitDecision(['outside'], 99999, L)).toEqual({ action: 'proceed' }); // known beats a late clock
    expect(zoneWaitDecision(['unknown'], 0, L)).toEqual({ action: 'wait' });
    expect(zoneWaitDecision([], 0, L)).toEqual({ action: 'wait' });
    expect(zoneWaitDecision(['unknown'], 9999, L)).toEqual({ action: 'wait' });
    const unanswered = zoneWaitDecision(['unknown'], 10000, L); // exactly the limit fails
    expect(unanswered).toMatchObject({ action: 'fail', exit: ZONE_UNANSWERED_EXIT });
    expect((unanswered as { message: string }).message).toMatch(/never answered.*ACE #2454.*Nothing was measured/);
    expect(zoneWaitDecision([], 10001, L)).toMatchObject({ action: 'fail', exit: ZONE_UNANSWERED_EXIT });
    const inside = zoneWaitDecision(['unknown', 'inside'], 100, L); // at once, no waiting
    expect(inside).toMatchObject({ action: 'fail', exit: ZONE_REFUSED_EXIT });
    expect((inside as { message: string }).message).toMatch(/inside a Thread/);
    const none = zoneWaitDecision(['no-hook'], 0, L);
    expect(none).toMatchObject({ action: 'fail', exit: ZONE_REFUSED_EXIT });
    expect((none as { message: string }).message).toMatch(/no __ac.autoPlayZone hook/);
    expect(zoneWaitDecision(['unknown'], 0, 0)).toMatchObject({ action: 'fail', exit: ZONE_UNANSWERED_EXIT }); // --zone-wait 0: one look
    expect(new Set([ZONE_REFUSED_EXIT, ZONE_UNANSWERED_EXIT, 2, 4, 64, 73, 75, 78]).size).toBe(8);
  });

  it('parseZoneWait: default 10 s, seconds to ms, a bad value is a usage error', () => {
    expect(parseZoneWait(undefined)).toEqual({ ms: 10000 });
    expect(parseZoneWait('2.5')).toEqual({ ms: 2500 });
    expect(parseZoneWait('0')).toEqual({ ms: 0 });
    expect(parseZoneWait('-1').error).toMatch(/--zone-wait/);
    expect(parseZoneWait('abc').error).toMatch(/--zone-wait/);
    expect(parseZoneWait('').error).toMatch(/--zone-wait/);
  });

  it('parseAutoplayMode: absent is no mode; a value other than patrol or fight, or no --run, is a usage error', () => {
    expect(parseAutoplayMode(undefined, false, 0)).toEqual({ mode: null });
    expect(parseAutoplayMode('patrol', true, 60)).toEqual({ mode: 'patrol' });
    expect(parseAutoplayMode('fight', true, 30)).toEqual({ mode: 'fight' });
    expect(parseAutoplayMode('both', true, 60).error).toMatch(/patrol or fight/);
    expect(parseAutoplayMode(undefined, true, 60).error).toMatch(/patrol or fight/);
    expect(parseAutoplayMode('patrol', true, 0).error).toMatch(/--run/);
  });

  it('runFlags: fight is the HUD Attack-only run, patrol the Nav-only run', () => {
    expect(runFlags('fight')).toEqual({ attack: true, nav: false });
    expect(runFlags('patrol')).toEqual({ attack: false, nav: true });
  });
});
