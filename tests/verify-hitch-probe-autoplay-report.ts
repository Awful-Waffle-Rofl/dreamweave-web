/** Auto-play Phase 0: the report math of `hitch-probe --autoplay` (tools/lib/autoplay-probe-lib.ts), with fixed inputs. */
import { describe, expect, it } from 'vitest';
import { AP_SPAN_NAMES } from '../packages/renderer/src/dreamweave/autoplay/apSpans.js';
import { ROUTINE_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { distStats, parseAutoplayMode, percentile, ribbonGraphShare, routinePartStats, runFlags, spanStats, turnOnSet } from '../tools/lib/autoplay-probe-lib.js';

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

  it('turnOnSet keeps what starts in [turn-on, turn-on + 2000], in start order, and drops what began before or after', () => {
    const items = [{ start: 900, dur: 80 }, { start: 3000, dur: 60 }, { start: 1000, dur: 120 }, { start: 2999.9, dur: 70 }, { start: 3000.1, dur: 90 }, { start: 5000, dur: 400 }];
    expect(turnOnSet(items, 1000).map((e) => e.start)).toEqual([1000, 2999.9, 3000]);
    expect(turnOnSet(items, 1000, 500).map((e) => e.start)).toEqual([1000]);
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
