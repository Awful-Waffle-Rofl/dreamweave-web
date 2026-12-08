/** Auto-play Phase 0: the report math of `hitch-probe --autoplay` (tools/lib/autoplay-probe-lib.ts), with fixed inputs. */
import { describe, expect, it } from 'vitest';
import { AP_SPAN_NAMES } from '../packages/renderer/src/dreamweave/autoplay/apSpans.js';
import { ROUTINE_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { seriesOfFrames } from '../tools/lib/perf-ab-lib.js';
import { distStats, parseAutoplayMode, parseZoneWait, zoneWaitDecision, ZONE_REFUSED_EXIT, ZONE_UNANSWERED_EXIT, withAutoplayKeys, percentile, ribbonGraphShare, ribbonStepShare, routinePartStats, runFlags, spanStats, turnOnSet } from '../tools/lib/autoplay-probe-lib.js';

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
    expect(s['ap:graph']).toEqual({ count: 2, p50: 30, p95: 30, p99: 30, max: 30 });
    expect(s['ap:lof']).toEqual({ count: 4, p50: 3, p95: 4, p99: 4, max: 4 });
    expect(s['ap:tour'].count).toBe(0);
    expect(Object.keys(s)).toEqual([...AP_SPAN_NAMES]);
  });

  it('spanStats reports the planner worker spans ap:handoff and ap:need too (the printed report loops over every name)', () => {
    const m = [
      { name: 'ap:need', start: 10, dur: 2 }, { name: 'ap:need', start: 20, dur: 4 }, { name: 'ap:need', start: 30, dur: 3 },
      { name: 'ap:handoff', start: 40, dur: 0.5 },
    ];
    const s = spanStats(m, 0, 1000);
    expect(s['ap:need']).toEqual({ count: 3, p50: 3, p95: 4, p99: 4, max: 4 });
    expect(s['ap:handoff']).toEqual({ count: 1, p50: 0.5, p95: 0.5, p99: 0.5, max: 0.5 });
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
