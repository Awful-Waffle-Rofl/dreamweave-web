/** Auto-play Phase 0: the report math of `hitch-probe --autoplay` (tools/lib/autoplay-probe-lib.ts), with fixed inputs. */
import { describe, expect, it } from 'vitest';
import { AP_SPAN_NAMES } from '../packages/renderer/src/dreamweave/autoplay/apSpans.js';
import { ROUTINE_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { seriesOfFrames } from '../tools/lib/perf-ab-lib.js';
import { loginCompletesIn, startWarning, assembleHitchReport, buildAutoplayReport, invalidMessage, positionCheck, spansMayBeMissing, teleportRunVerdict, type AutoplayReportInput, type HitchReportBase, detectTeleport, distStats, frameStats, longEntriesIn, selectFrameGaps, spansOverlapping, teleportJumpLimitM, teleportVerdict, TELEPORT_IN_WINDOW_EXIT, TELEPORT_JUMP_BASE_M, MAX_RUN_SPEED_MPS, parseAutoplayMode, parseZoneWait, zoneWaitDecision, ZONE_REFUSED_EXIT, ZONE_UNANSWERED_EXIT, withAutoplayKeys, percentile, ribbonGraphShare, ribbonStepShare, routinePartStats, runFlags, spanStats, turnOnSet, isDeathLine, detectDeath, teleportCause, DEATH_CLOCK_SLACK_MS, DEATH_TELEPORT_MAX_GAP_MS, watchDeaths, deathCutAt, invalidityOf, notRunning, maxTravelM, NOT_RUNNING_MAX_TRAVEL_M, NOT_RUNNING_MIN_WINDOW_MS, NOT_RUNNING_EXIT, autoplayLabel, walkingSpanCalls, WALKING_SPAN_NAMES, combatLineKind, watchCombat, combatSummary, combatWarning, COMBAT_NOT_MEASURED } from '../tools/lib/autoplay-probe-lib.js';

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

  it('spanStats reports the planner worker spans ap:handoff and ap:need too (the printed report loops over every name)', () => {
    const m = [
      { name: 'ap:need', start: 10, dur: 2 }, { name: 'ap:need', start: 20, dur: 4 }, { name: 'ap:need', start: 30, dur: 3 },
      { name: 'ap:handoff', start: 40, dur: 0.5 },
    ];
    const s = spanStats(m, 0, 1000);
    expect(s['ap:need']).toEqual({ count: 3, p50: 3, p95: 4, p99: 4, max: 4, totalMs: 9 });
    expect(s['ap:handoff']).toEqual({ count: 1, p50: 0.5, p95: 0.5, p99: 0.5, max: 0.5, totalMs: 0.5 });
    expect(Object.keys(s).slice(-2)).toEqual(['ap:handoff', 'ap:need']);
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
    const base = { startedAt: 'x', run: 60, summaries: [], report: [] };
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
    expect(j).toMatchObject({ kind: 'position-jump', at: 10000, afterTurnOnMs: 5000, inTurnOnWindow: false, jump: { metres: 57.6, limitM: 57.5, dtMs: 500, lastGood: { t: 10000, x: 100, z: 100 }, firstBad: { t: 10500, x: 157.6, z: 100 } } });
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
    // both signals: the position jump wins (a page-clock time), even when the LoginComplete time is the earlier one; the LoginComplete is labelled approximate
    const both = detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [4000], positions: [{ t: 3000, x: 0, z: 0 }, { t: 3500, x: 5000, z: 0 }] });
    expect(both).toMatchObject({ kind: 'position-jump', at: 3000, clock: 'page' });
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [2000], positions: [{ t: 3000, x: 0, z: 0 }, { t: 3500, x: 5000, z: 0 }] })).toMatchObject({ kind: 'position-jump', at: 3000 });
    expect(detectTeleport({ turnOnAt: 1000, phaseEnd: 9000, loginCompleteTimes: [4000, 3000], positions: [] })).toMatchObject({ kind: 'login-complete', at: 3000, clock: 'tool-wall-approximate' }); // no jump: the earliest LoginComplete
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
    expect(jump?.reason).toMatch(/position jump \(the character was teleported; in a dungeon this is usually a portal\) of 9999 m in 500 ms \(limit 57.5 m\).*\+8000 ms/);
    expect(jump?.reason.match(/statistics cover only/g)?.length).toBe(1);
    expect(jump?.exit).toBe(0);
    expect(TELEPORT_IN_WINDOW_EXIT).toBe(6);
    expect(new Set([TELEPORT_IN_WINDOW_EXIT, 2, 3, 4, 5, 64, 73, 75, 78]).size).toBe(9);
  });

  it('spansOverlapping: an overlap that rounds to 0.0 ms is not a row; 0.1 ms is', () => {
    expect(spansOverlapping([{ name: 'ap:graph', start: 99.96, dur: 0.08 }], 100, 50, 0)).toEqual([]); // overlap 0.04 rounds to 0.0
    expect(spansOverlapping([{ name: 'ap:graph', start: 99.94, dur: 0.12 }], 100, 50, 0).map((o) => o.overlapMs)).toEqual([0.1]); // overlap 0.06 rounds to 0.1
  });

  it('spansMayBeMissing: a capped name whose last stored entry starts before the task end is flagged; an uncapped name, or a task ending before the last stored entry, is not', () => {
    const m = [{ name: 'ap:graph', start: 100, dur: 5 }, { name: 'ap:graph', start: 200, dur: 5 }, { name: 'ap:lof', start: 10, dur: 1 }];
    expect(spansMayBeMissing(m, { 'ap:graph': 7, 'ap:lof': 0 }, 300)).toEqual(['ap:graph']);
    expect(spansMayBeMissing(m, { 'ap:graph': 7 }, 200)).toEqual([]); // the task ends exactly at the last stored start: the cap had not hit yet
    expect(spansMayBeMissing(m, { 'ap:graph': 7 }, 200.1)).toEqual(['ap:graph']);
    expect(spansMayBeMissing([], { 'ap:probe': 1 }, 50)).toEqual(['ap:probe']); // capped with nothing stored
    expect(spansMayBeMissing(m, {}, 300)).toEqual([]);
  });

  it('positionCheck: the sample count and the largest gap (null below two samples)', () => {
    expect(positionCheck([])).toEqual({ samples: 0, maxGapMs: null });
    expect(positionCheck([{ t: 5 }])).toEqual({ samples: 1, maxGapMs: null });
    expect(positionCheck([{ t: 1500 }, { t: 1000 }, { t: 3200 }])).toEqual({ samples: 3, maxGapMs: 1700 });
  });

  it('teleportRunVerdict: every teleporting stop is named; exit 6 when ANY stop is inside its turn-on window, in either order; none is null', () => {
    const t = (stop: string, inWin: boolean | null) => ({ stop, invalidity: inWin === null ? null : { cause: 'teleport' as const, inTurnOnWindow: inWin, reason: `r-${stop}` } });
    expect(teleportRunVerdict([t('A', null), t('B', null)])).toBeNull();
    expect(teleportRunVerdict([t('A', false), t('B', true)])).toMatchObject({ exit: 6, kind: 'teleport', stops: ['A', 'B'] });
    expect(teleportRunVerdict([t('A', true), t('B', false)])?.exit).toBe(6);
    expect(teleportRunVerdict([t('A', false), t('B', null)])).toMatchObject({ exit: 0, stops: ['A'] });
    expect(teleportRunVerdict([t('A', false), t('B', false)])?.reason).toBe('A: r-A | B: r-B');
  });

  it('invalidMessage: a teleport states what still stands without asserting a portal or repeating the window sentence, and gives no rerun advice; a session fault keeps the rerun advice', () => {
    const reason = 'S: teleport during auto-play: a position jump (the character was teleported; in a dungeon this is usually a portal) of 9.5 m in 500 ms (limit 57.5 m), +5000 ms after turn-on; auto-play statistics cover only the 5000 ms before it';
    const tp = invalidMessage({ reason, kind: 'teleport' }, 'f.json');
    expect(tp).toMatch(/^TELEPORT: S: teleport during auto-play/);
    expect(tp).toMatch(/perf-compare refuses this file/);
    expect(tp).not.toMatch(/left the dungeon through a portal/);
    expect(tp).not.toMatch(/rerun it on an account/);
    expect(tp.match(/statistics cover only/g)?.length).toBe(1);
    expect(invalidMessage({ reason: 'session-ended at +3 s' }, 'f.json')).toMatch(/INVALID RUN: session-ended at \+3 s .*rerun it on an account nothing else uses/);
  });

  const reportInput = (over: Partial<AutoplayReportInput> = {}): AutoplayReportInput => {
    const phase = 'S:autoplay';
    // turn-on at 1000; the phase is [900, 31000]; the character walks (3 m / sample) every 500 ms and jumps 5000 m after the sample at 6000 (a cut at 6000, +5000 ms)
    const positions = Array.from({ length: 60 }, (_, i) => ({ phase, t: 1000 + i * 500, x: 100 + i * 3 + (1000 + i * 500 > 6000 ? 5000 : 0), z: 0 }));
    return {
      run: { stop: 'S', mode: 'patrol', combat: false, attack: false, nav: true, turnOnAt: 1000, turnOnCallMs: 40, phase }, throttle: 4, window: { t0: 900, t1: 31000 },
      longTasks: [{ start: 990, dur: 300 }, { start: 3000, dur: 60 }, { start: 5990, dur: 80 }, { start: 8000, dur: 90 }, { start: 20000, dur: 70 }],
      loafs: [{ start: 990, dur: 310, block: 250 }, { start: 8000, dur: 95, block: 40 }],
      frames: [{ phase, t: 1100, d: 16 }, { phase, t: 1200, d: 60 }, { phase, t: 5000, d: 120 }, { phase, t: 9000, d: 200 }, { phase: 'other', t: 2000, d: 500 }],
      fps: [{ phase, t: 1100, routine: [], ap: [3, 0, 0, 2, 0, 0] }, { phase, t: 5900, routine: [], ap: [0, 0, 0, 9, 0, 0] }, { phase, t: 6100, routine: [], ap: [0, 0, 0, 9, 0, 0] }, { phase: 'other', t: 100, routine: [], ap: [] }],
      measures: [{ name: 'ap:graph', start: 1000, dur: 200 }, { name: 'ap:tour', start: 1000, dur: 10 }, { name: 'ap:tour', start: 3000, dur: 20 }, { name: 'ap:graph', start: 8010, dur: 50 }, { name: 'ap:lof', start: 20010, dur: 5 }],
      dropped: {}, loginCompleteTimes: [200], deathTimes: [], combatEvents: [], positions, ...over,
    };
  };

  it('buildAutoplayReport: a teleport cuts the turn-on set, the long-task list, the span stats, the frame gaps and the frame rows to the window before it', () => {
    const r = buildAutoplayReport(reportInput());
    expect(r.teleportStatus).toBe('detected');
    expect(r.teleport).toMatchObject({ kind: 'position-jump', at: 6000, afterTurnOnMs: 5000, inTurnOnWindow: false, exit: 0 });
    expect(r.statsWindow).toEqual({ start: 900, end: 6000, afterTurnOnMs: 5000, lengthMs: 5100, cutAtTeleport: true, cutAtDeath: false });
    expect(r.turnOn.shownWindowMs).toBe(2000);
    expect(r.turnOn.longTasks.map((t) => t.start)).toEqual([990, 3000]); // 3000 is exactly the 2 s window edge (inside); 8000 and 20000 are past the cut
    expect(r.longTasksOver50.tasks.map((t) => t.start)).toEqual([990, 3000, 5990]); // the 5990 task starts before the cut
    expect(r.spans['ap:graph']).toMatchObject({ count: 1, totalMs: 200 }); // the 8010 graph is after the cut
    expect(r.spans['ap:lof'].count).toBe(0);
    expect(r.tourTotalMs).toBe(30);
    expect(r.frameStats.rafGapMs.count).toBe(3); // 1100, 1200, 5000 (9000 is after the cut; 'other' is another phase)
    expect(r.frameStats).toMatchObject({ over50ms: 2, over100ms: 1 });
    expect(r.frameRows).toBe(2); // fps rows at 1100 and 5900; 6100 is after the cut
    expect(r.ribbonStepAlone).toMatchObject({ frames: 2, over: 1 });
    expect(r.turnOn.longAnimationFrames.map((t) => t.start)).toEqual([990]);
    expect(r.teleportCheck).toEqual({ positionSamples: 60, maxSampleGapMs: 500, loginCompleteEvents: 0 }); // the fixture's LoginComplete (200) is before this stop's turn-on
    expect(r.turnOn.longTasks[0].spans.map((x) => x.name)).toEqual(['ap:graph', 'ap:tour']);
  });

  it('buildAutoplayReport: a teleport inside the turn-on window shrinks the shown turn-on window; a run with no teleport keeps every statistic and the full window', () => {
    const early = buildAutoplayReport(reportInput({ positions: [{ phase: 'S:autoplay', t: 1000, x: 0, z: 0 }, { phase: 'S:autoplay', t: 1500, x: 0, z: 0 }, { phase: 'S:autoplay', t: 2000, x: 9999, z: 0 }] }));
    expect(early.teleport).toMatchObject({ at: 1500, inTurnOnWindow: true });
    expect(early.turnOn.shownWindowMs).toBe(500);
    expect(early.spans['ap:tour'].count).toBe(1); // the 3000 slice is after the cut
    const clean = buildAutoplayReport(reportInput({ positions: Array.from({ length: 5 }, (_, i) => ({ phase: 'S:autoplay', t: 1000 + i * 500, x: i * 3, z: 0 })), loginCompleteTimes: [] }));
    expect(clean.teleport).toBeNull();
    expect(clean.teleportStatus).toBe('none');
    expect(clean.statsWindow).toMatchObject({ end: 31000, cutAtTeleport: false, lengthMs: 30100 });
    expect(clean.longTasksOver50.tasks.length).toBe(5);
    expect(clean.spans['ap:lof'].count).toBe(1);
  });

  it('buildAutoplayReport: no position samples is teleport status unknown (not none); a LoginComplete alone still detects', () => {
    expect(buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [] }))).toMatchObject({ teleportStatus: 'unknown', teleport: null, teleportCheck: { positionSamples: 0, maxSampleGapMs: null } });
    expect(buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [4000] }))).toMatchObject({ teleportStatus: 'detected', teleport: { kind: 'login-complete', clock: 'tool-wall-approximate' } });
  });

  it('buildAutoplayReport: each stop is built from its own measures (a stop never sees another stop\'s spans)', () => {
    const a = buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [] }));
    const b = buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [], measures: [] }));
    expect(a.spans['ap:graph'].count).toBe(2);
    expect(b.spans['ap:graph'].count).toBe(0);
    expect(b.turnOn.longTasks[0].spans).toEqual([]);
  });

  it('buildAutoplayReport: forced layout is summed per long animation frame and as a per-second rate over the window', () => {
    const r = buildAutoplayReport(reportInput({
      positions: [], loginCompleteTimes: [],
      loafs: [{ start: 990, dur: 310, block: 250, forcedMs: 12.34 }, { start: 8000, dur: 95, block: 40, forcedMs: 3 }, { start: 8100, dur: 60, block: 10 }, { start: 99999, dur: 60, block: 10, forcedMs: 500 }],
    }));
    expect(r.turnOn.longAnimationFrames.map((l) => l.forcedMs)).toEqual([12.3]); // the turn-on set is the first 2 s only
    // the frames starting inside the 900..31000 window: 12.34 + 3 (+ 0 for the one that reports none); the one at 99999 is outside
    expect(r.perSecond.forcedLayoutMsPerSec).toBe(Math.round((15.34 / 30100) * 1e6) / 1000);
    const none = buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [] }));
    // a browser without forcedStyleAndLayoutDuration: no frame carries the figure, so the rate is absent, never a false 0
    expect(none.perSecond.forcedLayoutMsPerSec).toBeNull();
    expect(none.turnOn.longAnimationFrames.every((l) => l.forcedMs === null)).toBe(true);
    // a supporting browser with no long frame in the window reports a true 0
    expect(buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [], loafs: [] })).perSecond.forcedLayoutMsPerSec).toBe(0);
    // a frame that reports 0 forced ms is a measured zero
    expect(buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [], loafs: [{ start: 990, dur: 310, block: 250, forcedMs: 0 }] })).perSecond.forcedLayoutMsPerSec).toBe(0);
  });

  it('buildAutoplayReport: rates over the window, and the may-be-missing marker per task', () => {
    const r = buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [], dropped: { 'ap:graph': 4 } }));
    expect(r.perSecond.windowMs).toBe(30100);
    expect(r.perSecond.spanTotalMsPerSec['ap:tour']).toBe(Math.round((30 / 30100) * 1e6) / 1000);
    expect(r.perSecond.spanCallsPerSec['ap:graph']).toBe(Math.round((2 / 30100) * 1e6) / 1000);
    expect(r.perSecond.over50msPerSec).toBe(Math.round((3 / 30100) * 1e6) / 1000); // 60, 120, 200
    expect(r.turnOn.longTasks[0].spansMayBeMissing).toEqual([]); // this task ends (1290) before the last stored graph starts (8010): it was not capped yet
    expect(r.longTasksOver50.tasks.find((t) => t.start === 20000)?.spansMayBeMissing).toEqual(['ap:graph']); // ends after the last stored graph: a graph here may have been dropped
  });

  it('teleport scoping: a later stop\'s LoginComplete never counts against an earlier stop; loginCompleteEvents counts only the stop\'s own window', () => {
    const lcs = [200, 15000, 60000]; // 200 before A's turn-on; 15000 inside A; 60000 is stop B's arrival, long after A's phase ends (31000)
    const a = buildAutoplayReport(reportInput({ positions: [{ phase: 'S:autoplay', t: 1000, x: 0, z: 0 }], loginCompleteTimes: lcs }));
    expect(a.teleportCheck.loginCompleteEvents).toBe(1);
    expect(a.teleport).toMatchObject({ kind: 'login-complete', at: 15000 });
    const aOnlyLater = buildAutoplayReport(reportInput({ positions: [{ phase: 'S:autoplay', t: 1000, x: 0, z: 0 }], loginCompleteTimes: [200, 60000] }));
    expect(aOnlyLater.teleport).toBeNull();
    expect(aOnlyLater.teleportCheck.loginCompleteEvents).toBe(0);
    // stop B (turn-on 50000, phase [49000, 80000]) sees 60000 and not 15000
    const b = buildAutoplayReport(reportInput({ run: { ...reportInput().run, stop: 'T', phase: 'T:autoplay', turnOnAt: 50000 }, window: { t0: 49000, t1: 80000 }, positions: [{ phase: 'T:autoplay', t: 50000, x: 0, z: 0 }], loginCompleteTimes: lcs }));
    expect(b.teleportCheck.loginCompleteEvents).toBe(1);
    expect(b.teleport).toMatchObject({ at: 60000 });
    // exactly at the turn-on counts as an event of the window (but is not a teleport); exactly at the phase end counts
    expect(buildAutoplayReport(reportInput({ positions: [{ phase: 'S:autoplay', t: 1000, x: 0, z: 0 }], loginCompleteTimes: [1000, 31000] })).teleportCheck.loginCompleteEvents).toBe(2);
    expect(loginCompletesIn([999.9, 1000, 31000, 31000.1, null], 1000, 31000)).toEqual([1000, 31000]);
  });

  it('a recorded jump rounds distances and the limit to 1 decimal', () => {
    const j = detectTeleport({ turnOnAt: 0, phaseEnd: 9000, loginCompleteTimes: [], positions: [{ t: 1000, x: 0, z: 0 }, { t: 1333, x: 100.04, z: 0 }] });
    expect(j?.jump).toMatchObject({ metres: 100, limitM: 55, dtMs: 333 }); // limit 54.995 -> 55
  });

  it('startWarning: only with --start and more than one stop; startUsed is recorded per stop', () => {
    expect(startWarning(['A', 'B'], undefined)).toBeNull();
    expect(startWarning(['A'], '@teleloc 0x1')).toBeNull();
    expect(startWarning(['A', 'B'], '@teleloc 0x1')).toMatch(/every stop starts at the same location \(@teleloc 0x1\)/);
    expect(buildAutoplayReport(reportInput({ startUsed: '@teleloc 0x1' })).startUsed).toBe('@teleloc 0x1');
    expect(buildAutoplayReport(reportInput()).startUsed).toBeNull();
  });

  it('a detected jump records the raw samples either side of it (last good and first bad); a LoginComplete-only finding has none', () => {
    const r = buildAutoplayReport(reportInput());
    expect(r.teleport?.jump).toMatchObject({ lastGood: { t: 6000, x: 100 + 10 * 3, z: 0 }, firstBad: { t: 6500, x: 100 + 11 * 3 + 5000, z: 0 } });
    expect(buildAutoplayReport(reportInput({ positions: [{ phase: 'S:autoplay', t: 1000, x: 0, z: 0 }], loginCompleteTimes: [4000] })).teleport?.jump).toBeUndefined();
  });

  it('assembleHitchReport: every base key is written, renderer among them, in file order; a run without --autoplay has exactly those keys', () => {
    const keys = ['startedAt', 'renderer', 'invalid', 'measureWindow', 'sessionEvents', 'loginCompleteTimeouts', 'phaseAttribution', 'frameAttribution', 'profileMapping', 'profileClockOffsetMs', 'endTimeInBracket', 'profileSamplesClamped', 'profilerStartMs', 'settleMs', 'startBracket', 'stopBracket', 'profileStartAnchorDeltaMs', 'phaseChanges', 'stops', 'minMs', 'run', 'steady', 'yaw', 'throttle', 'drawDistance', 'pinAdapt', 'eval', 'url', 'summaries', 'arrive', 'arriveCadence', 'arriveCoveredCadence', 'coverSplit', 'path', 'longTasks', 'report', 'progs'];
    const p = Object.fromEntries(keys.map((k) => [k, k === 'renderer' ? { gpu: 'ANGLE (test)' } : k === 'invalid' ? null : `v-${k}`])) as unknown as HitchReportBase;
    const plain = assembleHitchReport(p, null, []);
    expect(Object.keys(plain)).toEqual(keys); // the pin: dropping `renderer` (or any key) from the assembly fails here
    expect((plain as unknown as Record<string, unknown>).renderer).toEqual({ gpu: 'ANGLE (test)' });
    expect(Object.keys(assembleHitchReport(p, 'patrol', [{ a: 1 }]))).toEqual([...keys, 'autoplayMode', 'autoplay']);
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

  it('parseAutoplayMode: absent is no mode; patrol is the route WITH combat, patrol-nocombat the route without it, fight always attacks; anything else, or no --run, is a usage error', () => {
    expect(parseAutoplayMode(undefined, false, 0)).toEqual({ mode: null, combat: false });
    expect(parseAutoplayMode('patrol', true, 60)).toEqual({ mode: 'patrol', combat: true });
    expect(parseAutoplayMode('patrol-nocombat', true, 60)).toEqual({ mode: 'patrol', combat: false });
    expect(parseAutoplayMode('fight', true, 30)).toEqual({ mode: 'fight', combat: true });
    expect(parseAutoplayMode('both', true, 60).error).toMatch(/patrol, patrol-nocombat or fight/);
    expect(parseAutoplayMode('nocombat', true, 60).error).toMatch(/got nocombat/);
    expect(parseAutoplayMode(undefined, true, 60).error).toMatch(/patrol, patrol-nocombat or fight/);
    expect(parseAutoplayMode('patrol', true, 0).error).toMatch(/--run/);
    expect(parseAutoplayMode('patrol-nocombat', true, 0).error).toMatch(/--run/);
  });

  it('runFlags: fight is the HUD Attack-only run; patrol is Attack + Nav (combat on); patrol without combat is the Nav-only run', () => {
    expect(runFlags('fight', true)).toEqual({ attack: true, nav: false });
    expect(runFlags('patrol', true)).toEqual({ attack: true, nav: true });
    expect(runFlags('patrol', false)).toEqual({ attack: false, nav: true });
  });

  // The line main.ts logs (checkPlayerDeath), copied from the saved 0x0280 run; the dash it carries is built here, never written as a literal.
  const REAL_DEATH_LINE = `[AC] Player died (ACE mode) ${String.fromCharCode(0x2014)} server will handle respawn`;

  it('isDeathLine: the REAL page line (with its em dash), nothing else', () => {
    expect(REAL_DEATH_LINE).toMatch(/^\[AC\] Player died \(ACE mode\) \S server will handle respawn$/);
    expect(isDeathLine(REAL_DEATH_LINE)).toBe(true);
    expect(isDeathLine('[Death] NumDeaths now 26')).toBe(false);
    expect(isDeathLine('[AC] Player revived')).toBe(false);
  });

  it('watchDeaths: records the wall time of each death line only, and maps them to page times (null before the time origin or without one)', () => {
    let handler: ((m: { text(): string }) => void) | null = null;
    let clock = 1000;
    const w = watchDeaths({ on: (ev, fn) => { expect(ev).toBe('console'); handler = fn; } }, () => clock);
    const say = (text: string, at: number) => { clock = at; handler!({ text: () => text }); };
    say('[AC] Sent LoginComplete', 1500);
    say(REAL_DEATH_LINE, 5000);
    say('[AC] Player revived', 6000);
    say(REAL_DEATH_LINE, 9000);
    expect(w.walls).toEqual([5000, 9000]);
    expect(w.pageTimes(4000)).toEqual([1000, 5000]);
    expect(w.pageTimes(6000)).toEqual([null, 3000]); // 5000 is before the page's time origin
    expect(w.pageTimes(null)).toEqual([null, null]);
  });

  it('detectDeath: the first death inside [turn-on, phase end]; null times, earlier and later deaths are ignored; the 2 s edge is inclusive', () => {
    expect(detectDeath({ turnOnAt: 1000, phaseEnd: 9000, deathTimes: [] })).toBeNull();
    expect(detectDeath({ turnOnAt: 1000, phaseEnd: 9000, deathTimes: [null, 999, 9001] })).toBeNull();
    expect(detectDeath({ turnOnAt: 1000, phaseEnd: 9000, deathTimes: [8000, null, 4000] })).toEqual({ at: 4000, afterTurnOnMs: 3000, inTurnOnWindow: false, clock: 'tool-wall-approximate' });
    expect(detectDeath({ turnOnAt: 1000, phaseEnd: 9000, deathTimes: [3000] })).toMatchObject({ afterTurnOnMs: 2000, inTurnOnWindow: true });
    expect(detectDeath({ turnOnAt: 1000, phaseEnd: 9000, deathTimes: [3001] })).toMatchObject({ inTurnOnWindow: false });
    expect(detectDeath({ turnOnAt: 1000, phaseEnd: 9000, deathTimes: [1000, 9000] })).toMatchObject({ at: 1000 });
  });

  it('deathCutAt: the death time minus the clock allowance, never before the turn-on', () => {
    const d = (t: number) => detectDeath({ turnOnAt: 1000, phaseEnd: 99999, deathTimes: [t] })!;
    expect(deathCutAt(d(4000), 1000)).toBe(4000 - DEATH_CLOCK_SLACK_MS);
    expect(deathCutAt(d(1200), 1000)).toBe(1000);
  });

  const jumpAt = (lastGood: number, firstBad: number) => detectTeleport({ turnOnAt: 1000, phaseEnd: 40000, loginCompleteTimes: [], positions: [{ t: lastGood, x: 0, z: 0 }, { t: firstBad, x: 5000, z: 0 }] });
  const deathAt = (t: number) => detectDeath({ turnOnAt: 1000, phaseEnd: 40000, deathTimes: [t] });

  it('teleportCause: a death explains a teleport seen from DEATH_CLOCK_SLACK_MS before it up to DEATH_TELEPORT_MAX_GAP_MS after it; a death after it, a much later teleport, or no death is a plain teleport; no teleport is null', () => {
    const tp = jumpAt(12000, 14000); // last good 12000, seen at 14000
    expect(teleportCause(tp, deathAt(12100))).toBe('death'); // after the last good sample but before the jump was seen: the gap case
    expect(teleportCause(tp, deathAt(14000))).toBe('death');
    expect(teleportCause(tp, deathAt(14000 + DEATH_CLOCK_SLACK_MS))).toBe('death');
    expect(teleportCause(tp, deathAt(14000 + DEATH_CLOCK_SLACK_MS + 1))).toBe('teleport'); // a death after the teleport
    const late = jumpAt(20000, 22000); // seen at 22000
    expect(teleportCause(late, deathAt(22000 - DEATH_TELEPORT_MAX_GAP_MS))).toBe('death'); // exactly the limit
    expect(teleportCause(late, deathAt(22000 - DEATH_TELEPORT_MAX_GAP_MS - 1))).toBe('teleport'); // a death too long before
    expect(DEATH_TELEPORT_MAX_GAP_MS).toBeGreaterThan(2100); // the saved run's respawn came 2.1 s after the death
    expect(teleportCause(tp, null)).toBe('teleport');
    expect(teleportCause(null, deathAt(12100))).toBeNull();
    expect(teleportCause(null, null)).toBeNull();
    const lc = detectTeleport({ turnOnAt: 1000, phaseEnd: 40000, loginCompleteTimes: [14000], positions: [] }); // a LoginComplete-only finding is judged at its own time
    expect(teleportCause(lc, deathAt(11100))).toBe('death');
    expect(teleportCause(lc, deathAt(30000))).toBe('teleport');
  });

  it('invalidityOf: a death wins and names its time; an explained teleport joins the reason, an unexplained one is named separately; the window flag is the death\'s or its teleport\'s; teleport alone and not-running follow; clean is null', () => {
    const explained = invalidityOf({ teleport: jumpAt(12000, 14000), death: deathAt(11500), windowMs: 11000, notRunning: false });
    expect(explained).toMatchObject({ cause: 'death', inTurnOnWindow: false });
    expect(explained?.reason).toMatch(/^death during auto-play: the character died \+10500 ms after turn-on .*was then respawned elsewhere \(a position jump/);
    expect(explained?.reason).toMatch(/\+11000 ms after turn-on; auto-play statistics cover only the 11000 ms before it$/);
    const separate = invalidityOf({ teleport: jumpAt(30000, 31000), death: deathAt(5000), windowMs: 4500, notRunning: false });
    expect(separate?.cause).toBe('death');
    expect(separate?.reason).toMatch(/a separate teleport was also seen .* not explained by the death/);
    const noTp = invalidityOf({ teleport: null, death: deathAt(12137), windowMs: 10600, notRunning: false });
    expect(noTp).toMatchObject({ cause: 'death', inTurnOnWindow: false });
    expect(noTp?.reason).not.toMatch(/teleport/);
    expect(invalidityOf({ teleport: null, death: deathAt(2500), windowMs: 500, notRunning: false })?.inTurnOnWindow).toBe(true); // +1500 ms
    expect(invalidityOf({ teleport: jumpAt(1500, 2500), death: deathAt(13000), windowMs: 500, notRunning: false })).toMatchObject({ cause: 'death', inTurnOnWindow: true }); // the teleport is inside the window
    expect(invalidityOf({ teleport: jumpAt(12000, 14000), death: null, windowMs: 11000, notRunning: false })).toMatchObject({ cause: 'teleport', inTurnOnWindow: false });
    expect(invalidityOf({ teleport: jumpAt(12000, 14000), death: null, windowMs: 11000, notRunning: false })?.reason).toMatch(/^teleport during auto-play/);
    const idle = invalidityOf({ teleport: null, death: null, windowMs: 29000, notRunning: true, mode: 'patrol', combat: true });
    expect(idle).toMatchObject({ cause: 'not-running', inTurnOnWindow: false });
    expect(idle?.reason).toMatch(/with combat did not run.*no weapon equipped/);
    expect(invalidityOf({ teleport: null, death: null, windowMs: 29000, notRunning: false })).toBeNull();
  });

  it('notRunning: only a patrol window of at least 5 s with at least two samples, no walking span and under 3 m of travel; fight, a short window, one sample, a walking span or 3 m of travel is not', () => {
    const base = { mode: 'patrol' as const, walkingSpanCalls: 0, travelM: 0.5, samples: 20, windowMs: 29000 };
    expect(notRunning(base)).toBe(true);
    expect(notRunning({ ...base, mode: 'fight' })).toBe(false);
    expect(notRunning({ ...base, walkingSpanCalls: 1 })).toBe(false);
    expect(notRunning({ ...base, travelM: NOT_RUNNING_MAX_TRAVEL_M })).toBe(false);
    expect(notRunning({ ...base, travelM: NOT_RUNNING_MAX_TRAVEL_M - 0.01 })).toBe(true);
    expect(notRunning({ ...base, samples: 1 })).toBe(false);
    expect(notRunning({ ...base, travelM: null })).toBe(false);
    expect(notRunning({ ...base, windowMs: NOT_RUNNING_MIN_WINDOW_MS - 1 })).toBe(false);
    expect(notRunning({ ...base, windowMs: NOT_RUNNING_MIN_WINDOW_MS })).toBe(true);
    expect(maxTravelM([])).toBeNull();
    expect(maxTravelM([{ t: 2, x: 3, z: 4 }, { t: 1, x: 0, z: 0 }, { t: 3, x: 0, z: 1 }])).toBe(5); // the farthest from the EARLIEST sample
  });

  it('walkingSpanCalls: only ap:route, ap:ribbon-step and ap:probe that start from one second after the turn-on up to the window end; planning spans and the first second do not count', () => {
    const m = (name: string, start: number) => ({ name, start, dur: 1 });
    const ms = [m('ap:graph', 1500), m('ap:tour', 1500), m('ap:lof', 5000), m('ap:route', 1999), m('ap:ribbon-step', 2000), m('ap:probe', 3000), m('ap:route', 3001), m('other', 2500)];
    expect(walkingSpanCalls(ms, 1000, 3000)).toBe(2); // ribbon-step at the grace edge (2000) and probe at the window end (3000)
    expect(walkingSpanCalls(ms, 1000, 99999)).toBe(3);
    expect(walkingSpanCalls(ms.filter((x) => x.name === 'ap:graph' || x.name === 'ap:tour'), 1000, 99999)).toBe(0);
    expect(WALKING_SPAN_NAMES).toEqual(['ap:route', 'ap:ribbon-step', 'ap:probe']);
  });

  it('buildAutoplayReport: the run records mode, combat, attack and nav as used', () => {
    const on = buildAutoplayReport(reportInput({ run: { stop: 'S', mode: 'patrol', combat: true, attack: true, nav: true, turnOnAt: 1000, turnOnCallMs: 40, phase: 'S:autoplay' }, positions: [], loginCompleteTimes: [] }));
    expect(on).toMatchObject({ mode: 'patrol', combat: true, attack: true, nav: true });
    const off = buildAutoplayReport(reportInput({ positions: [], loginCompleteTimes: [] }));
    expect(off).toMatchObject({ mode: 'patrol-nocombat', combat: false, attack: false, nav: true }); // one run, one label (top level: autoplayLabel)
  });

  const walking = (jumpAfter: number | null = null) => Array.from({ length: 60 }, (_, i) => ({ phase: 'S:autoplay', t: 1000 + i * 500, x: i * 3 + (jumpAfter !== null && 1000 + i * 500 > jumpAfter ? 5000 : 0), z: 0 }));

  it('buildAutoplayReport: ANY death is invalid kind death and cuts the statistics at the death minus the clock allowance, with or without a teleport; a teleport earlier than that cuts earlier', () => {
    // 12 s style case: the death at +3000 and no teleport at all (the respawn would come after the phase)
    const alone = buildAutoplayReport(reportInput({ deathTimes: [4000], positions: walking(), loginCompleteTimes: [] }));
    expect(alone.teleport).toBeNull();
    expect(alone.invalidity).toMatchObject({ cause: 'death', inTurnOnWindow: false });
    expect(alone.death).toEqual({ at: 4000, afterTurnOnMs: 3000, inTurnOnWindow: false, clock: 'tool-wall-approximate' });
    expect(alone.statsWindow).toMatchObject({ end: 4000 - DEATH_CLOCK_SLACK_MS, afterTurnOnMs: 2500, cutAtDeath: true, cutAtTeleport: false });
    expect(alone.frameStats.rafGapMs.count).toBe(2); // the gaps at 1100 and 1200; the 5000 gap is after the cut
    expect(alone.frameRows).toBe(1); // the row at 1100; 5900 is after the cut
    // death, then the respawn jump 2 s later (first bad sample after 6000): the death cut is the earlier one
    const respawn = buildAutoplayReport(reportInput({ deathTimes: [4000] }));
    expect(respawn.invalidity).toMatchObject({ cause: 'death' });
    expect(respawn.invalidity?.reason).toMatch(/respawned elsewhere/);
    expect(respawn.statsWindow).toMatchObject({ end: 3500, cutAtDeath: true, cutAtTeleport: false });
    // a teleport before the death's cut: the earlier of the two
    const tpFirst = buildAutoplayReport(reportInput({ deathTimes: [9000], positions: walking(3000) }));
    expect(tpFirst.invalidity?.cause).toBe('death');
    expect(tpFirst.statsWindow).toMatchObject({ end: 3000, cutAtTeleport: true, cutAtDeath: false });
    // a death inside the 2 s window is exit 6 territory
    expect(buildAutoplayReport(reportInput({ deathTimes: [2500], positions: walking(), loginCompleteTimes: [] })).invalidity).toMatchObject({ cause: 'death', inTurnOnWindow: true });
    // a death at the very start cuts to a zero window, not a negative one
    expect(buildAutoplayReport(reportInput({ deathTimes: [1200], positions: walking(), loginCompleteTimes: [] })).statsWindow).toMatchObject({ end: 1000, afterTurnOnMs: 0 });
    // a teleport with no death stays a teleport; a death before the turn-on is not counted
    const plain = buildAutoplayReport(reportInput());
    expect(plain).toMatchObject({ death: null, invalidity: { cause: 'teleport' } });
    expect(buildAutoplayReport(reportInput({ deathTimes: [900] })).death).toBeNull();
    // a clean run
    expect(buildAutoplayReport(reportInput({ positions: walking(), loginCompleteTimes: [] })).invalidity).toBeNull();
  });

  it('buildAutoplayReport: the saved P1 run (combat patrol, no weapon): planning spans in the first second, no movement for 31 s -> invalid not-running', () => {
    // Real numbers from the live check (ap-first-tick-fix, run P1): turned on at 58489 ms, phase [58381, 89631], every position sample (60, -90) from +398 to +30342 ms,
    // ap:graph 1 call (245.4 ms) and ap:tour 16 slices (410 ms in all) in the first second, no ap:route / ap:ribbon-step / ap:lof / ap:probe.
    const phase = 'S:autoplay', turnOnAt = 58489;
    const positions = Array.from({ length: 61 }, (_, i) => ({ phase, t: turnOnAt + 398 + Math.round((i * (30342 - 398)) / 60), x: 60, z: -90 }));
    const measures = [{ name: 'ap:graph', start: turnOnAt + 5, dur: 245.4 }, ...Array.from({ length: 16 }, (_, i) => ({ name: 'ap:tour', start: turnOnAt + 260 + i * 40, dur: 410 / 16 }))];
    const p1 = buildAutoplayReport(reportInput({ run: { stop: 'S', mode: 'patrol', combat: true, attack: true, nav: true, turnOnAt, turnOnCallMs: 1115, phase }, window: { t0: 58381, t1: 89631 }, positions, measures, loginCompleteTimes: [], fps: [], frames: [], longTasks: [], loafs: [] }));
    expect(p1.spans['ap:graph'].count + p1.spans['ap:tour'].count).toBe(17); // the planning spans ARE in the window: they must not count as running
    expect(p1.teleportStatus).toBe('none');
    expect(p1.statsWindow.afterTurnOnMs).toBe(31142);
    expect(p1.invalidity).toMatchObject({ cause: 'not-running', inTurnOnWindow: false });
    expect(p1.invalidity?.reason).toMatch(/with combat did not run.*no weapon equipped/);
    expect(teleportRunVerdict([{ stop: 'S', invalidity: p1.invalidity }])).toMatchObject({ kind: 'not-running', exit: NOT_RUNNING_EXIT });
    expect(p1.mode).toBe('patrol');
    expect(p1.combatStats.attacks).toBe(0);
    expect(p1.combatWarning).toBeNull(); // already invalid as not-running: no second warning
  });

  it('buildAutoplayReport: a patrol run that moved, or has a walking span after the first second, is not not-running; fight is never judged', () => {
    const still = Array.from({ length: 60 }, (_, i) => ({ phase: 'S:autoplay', t: 1000 + i * 500, x: 100, z: 0 }));
    const plan = [{ name: 'ap:graph', start: 1010, dur: 200 }, { name: 'ap:tour', start: 1300, dur: 10 }];
    expect(buildAutoplayReport(reportInput({ positions: still, loginCompleteTimes: [], measures: plan })).invalidity).toMatchObject({ cause: 'not-running' });
    expect(buildAutoplayReport(reportInput({ positions: walking(), loginCompleteTimes: [], measures: plan })).invalidity).toBeNull(); // it moved
    expect(buildAutoplayReport(reportInput({ positions: still, loginCompleteTimes: [], measures: [...plan, { name: 'ap:ribbon-step', start: 5000, dur: 2 }] })).invalidity).toBeNull(); // walking span
    expect(buildAutoplayReport(reportInput({ positions: still, loginCompleteTimes: [], measures: [...plan, { name: 'ap:route', start: 1900, dur: 2 }] })).invalidity).toMatchObject({ cause: 'not-running' }); // inside the first second
    const fight = buildAutoplayReport(reportInput({ run: { stop: 'S', mode: 'fight', combat: true, attack: true, nav: false, turnOnAt: 1000, turnOnCallMs: 40, phase: 'S:autoplay' }, positions: still, loginCompleteTimes: [], measures: plan }));
    expect(fight.invalidity).toBeNull();
    expect(fight.mode).toBe('fight');
  });

  it('autoplayLabel: the combat-free patrol is patrol-nocombat at the top level; patrol with combat and fight keep their names; the label is what withAutoplayKeys writes', () => {
    expect(autoplayLabel('patrol', true)).toBe('patrol');
    expect(autoplayLabel('patrol', false)).toBe('patrol-nocombat');
    expect(autoplayLabel('fight', true)).toBe('fight');
    expect(withAutoplayKeys({ a: 1 }, autoplayLabel('patrol', false), [])).toMatchObject({ autoplayMode: 'patrol-nocombat' });
  });

  it('teleportRunVerdict: the kind is the stops\' shared cause, mixed when they differ; exit 6 for any stop in its window, else 7 when a stop never ran, else 0', () => {
    const inv = (cause: 'death' | 'teleport' | 'not-running', inTurnOnWindow = false) => ({ cause, reason: `r-${cause}`, inTurnOnWindow });
    const st = (stop: string, i: ReturnType<typeof inv> | null) => ({ stop, invalidity: i });
    expect(teleportRunVerdict([st('A', null), st('B', null)])).toBeNull();
    expect(teleportRunVerdict([st('A', inv('death'))])).toMatchObject({ kind: 'death', exit: 0, stops: ['A'] });
    expect(teleportRunVerdict([st('A', inv('death', true))])).toMatchObject({ kind: 'death', exit: 6 });
    expect(teleportRunVerdict([st('A', inv('teleport')), st('B', inv('teleport', true))])).toMatchObject({ kind: 'teleport', exit: 6, stops: ['A', 'B'] });
    expect(teleportRunVerdict([st('A', inv('death')), st('B', inv('teleport'))])).toMatchObject({ kind: 'mixed', exit: 0 });
    expect(teleportRunVerdict([st('A', inv('death')), st('B', null)])).toMatchObject({ kind: 'death', stops: ['A'] });
    expect(teleportRunVerdict([st('A', inv('not-running'))])).toMatchObject({ kind: 'not-running', exit: NOT_RUNNING_EXIT });
    expect(teleportRunVerdict([st('A', inv('not-running')), st('B', inv('death', true))])).toMatchObject({ kind: 'mixed', exit: 6 });
    expect(teleportRunVerdict([st('A', inv('death')), st('B', inv('teleport'))])?.reason).toBe('A: r-death | B: r-teleport');
  });

  it('invalidMessage: death, mixed and teleport say what still stands and give no rerun advice; not-running says nothing running was measured', () => {
    const m = invalidMessage({ reason: 'S: death during auto-play: x', kind: 'death' }, 'f.json');
    expect(m).toMatch(/^DEATH: S: death during auto-play/);
    expect(m).toMatch(/perf-compare refuses this file/);
    expect(m).not.toMatch(/rerun it on an account/);
    expect(invalidMessage({ reason: 'x', kind: 'mixed' }, 'f.json')).toMatch(/^DEATH\/TELEPORT: x/);
    const n = invalidMessage({ reason: 'S: did not run', kind: 'not-running' }, 'f.json');
    expect(n).toMatch(/^NOT RUNNING: S: did not run/);
    expect(n).not.toMatch(/rerun it on an account/);
  });

  // The lines main.ts logs (onCombatCommenceAttack, the melee and missile senders), copied from main.ts; the em dash of the death line is not involved here.
  const COMMENCE = '[CommenceAttack]';
  const SENT_MELEE = '[AC] Sent TargetedMeleeAttack: target=0x80001391 height=2 power=0.50';
  const SENT_MISSILE = '[AC] Sent TargetedMissileAttack: target=0x80001391 height=2 accuracy=0.75';

  it('combatLineKind: [CommenceAttack] is an attack, the Sent Targeted melee/missile lines are requests; AttackDone, suppressed attacks, casts and chat are neither', () => {
    expect(combatLineKind(COMMENCE)).toBe('attack');
    expect(combatLineKind(SENT_MELEE)).toBe('attack-request');
    expect(combatLineKind(SENT_MISSILE)).toBe('attack-request');
    expect(combatLineKind('[AttackDone] errorType=0x0')).toBeNull();
    expect(combatLineKind('[AC] Melee attack suppressed: target 0x80001391 missing/not-creature/dead')).toBeNull();
    expect(combatLineKind('[AC] Cast suppressed: spell 12 requires a target and none is selected')).toBeNull();
    expect(combatLineKind('[AC:Chat] You hit the Drudge Skulker for 6 points of slashing damage!')).toBeNull();
    expect(combatLineKind('x [CommenceAttack]')).toBeNull();
  });

  it('watchCombat: records only attack and request lines with their wall times and maps them to page times (null before the origin or without one)', () => {
    let handler: ((m: { text(): string }) => void) | null = null;
    let clock = 0;
    const w = watchCombat({ on: (ev, fn) => { expect(ev).toBe('console'); handler = fn; } }, () => clock);
    const say = (text: string, at: number) => { clock = at; handler!({ text: () => text }); };
    say('[AC] Sent LoginComplete', 1000);
    say(SENT_MELEE, 5000);
    say(COMMENCE, 5200);
    say('[AttackDone] errorType=0x0', 5900);
    say(COMMENCE, 7000);
    expect(w.events).toEqual([{ kind: 'attack-request', wall: 5000 }, { kind: 'attack', wall: 5200 }, { kind: 'attack', wall: 7000 }]);
    expect(w.pageEvents(4000)).toEqual([{ kind: 'attack-request', t: 1000 }, { kind: 'attack', t: 1200 }, { kind: 'attack', t: 3000 }]);
    expect(w.pageEvents(5100).map((e) => e.t)).toEqual([null, 100, 1900]);
    expect(w.pageEvents(null).map((e) => e.t)).toEqual([null, null, null]);
  });

  it('combatSummary: counts attacks and requests inside [turn-on, end] only, with first and last attack after turn-on; none gives zeros and nulls; the unmeasured counts are named, never numbered', () => {
    const ev = [{ kind: 'attack-request' as const, t: 2000 }, { kind: 'attack' as const, t: 2300 }, { kind: 'attack' as const, t: 4300 }, { kind: 'attack' as const, t: 9000 }, { kind: 'attack' as const, t: 500 }, { kind: 'attack' as const, t: null }];
    expect(combatSummary(ev, 1000, 5000)).toEqual({ attacks: 2, attackRequests: 1, firstAttackAfterTurnOnMs: 1300, lastAttackAfterTurnOnMs: 3300, notMeasured: COMBAT_NOT_MEASURED });
    expect(combatSummary(ev, 1000, 9000).attacks).toBe(3); // the end edge is inside
    expect(combatSummary([], 1000, 5000)).toMatchObject({ attacks: 0, attackRequests: 0, firstAttackAfterTurnOnMs: null, lastAttackAfterTurnOnMs: null });
    expect(COMBAT_NOT_MEASURED).toEqual(['hits', 'damageDealt', 'kills', 'damageTaken', 'casts']);
    expect(Object.keys(combatSummary(ev, 1000, 5000))).not.toContain('kills');
  });

  it('combatWarning: only combat on, zero attacks, a window of at least 5 s, and a run that did run', () => {
    const base = { attack: true, attacks: 0, windowMs: 29000, neverRan: false };
    expect(combatWarning(base)).toMatch(/no fighting was observed/);
    expect(combatWarning({ ...base, attacks: 1 })).toBeNull();
    expect(combatWarning({ ...base, attack: false })).toBeNull(); // patrol-nocombat
    expect(combatWarning({ ...base, windowMs: NOT_RUNNING_MIN_WINDOW_MS - 1 })).toBeNull();
    expect(combatWarning({ ...base, windowMs: NOT_RUNNING_MIN_WINDOW_MS })).not.toBeNull();
    expect(combatWarning({ ...base, neverRan: true })).toBeNull(); // already invalid
  });

  it('buildAutoplayReport: combatStats are cut with the statistics window (a death cut drops later attacks), the combat boolean stays, and a combat-on stop with no attacks warns without being invalid', () => {
    const fighting = [{ kind: 'attack' as const, t: 2000 }, { kind: 'attack' as const, t: 3000 }, { kind: 'attack' as const, t: 9000 }];
    const run = { stop: 'S', mode: 'patrol' as const, combat: true, attack: true, nav: true, turnOnAt: 1000, turnOnCallMs: 40, phase: 'S:autoplay' };
    const clean = buildAutoplayReport(reportInput({ run, positions: walking(), loginCompleteTimes: [], combatEvents: fighting }));
    expect(clean.combat).toBe(true);
    expect(clean.combatStats).toMatchObject({ attacks: 3, firstAttackAfterTurnOnMs: 1000, lastAttackAfterTurnOnMs: 8000 });
    expect(clean.combatWarning).toBeNull();
    const dead = buildAutoplayReport(reportInput({ run, positions: walking(), loginCompleteTimes: [], combatEvents: fighting, deathTimes: [4000] })); // cut at 3500
    expect(dead.combatStats).toMatchObject({ attacks: 2, lastAttackAfterTurnOnMs: 2000 });
    const quiet = buildAutoplayReport(reportInput({ run, positions: walking(), loginCompleteTimes: [], combatEvents: [] }));
    expect(quiet.combatStats.attacks).toBe(0);
    expect(quiet.combatWarning).toMatch(/no fighting was observed/);
    expect(quiet.invalidity).toBeNull();
    expect(buildAutoplayReport(reportInput({ positions: walking(), loginCompleteTimes: [], combatEvents: [] })).combatWarning).toBeNull(); // the fixture is combat off
  });
});
