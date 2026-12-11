/**
 * perf-ablate's frame-rate metrics (effective fps and slow-frame %): the refresh derivation, the slow threshold, the n/a path, the row delta against its own floor, and the
 * stored-run replay (tools/perf-ablate-replay.ts --frame-rate) on a tiny fixture. Pure: synthetic slice records, no browser, no source-text reads.
 */
import { describe, expect, it } from 'vitest';
import { ablationByName } from '../tools/lib/ablations.ts';
import {
  METRIC_KEYS, SLOW_FRAME_FACTOR, analyze, buildSchedule, refreshIntervalMs, sliceFrameRate, usableIntervals, type SliceRecord,
} from '../tools/lib/perf-ablate-lib.ts';
import type { RecordedFrame } from '../tools/lib/perf-frame-recorder.ts';
import { frameRateReport, type Stored } from '../tools/perf-ablate-replay.ts';
import { frameRateHeader } from '../tools/perf-ablate.ts';

const CYCLES = 6;
const NAME = 'objects.hidden';
const N = 30;

/** A frame carrying every metric key (1 ms each, so work is constant) and a rAF interval. */
const frame = (interval: number): RecordedFrame => ({ cost: { ...Object.fromEntries(METRIC_KEYS.filter((k) => k !== 'work').map((k) => [k, 1])), rafIntervalMs: interval }, context: {} }) as unknown as RecordedFrame;

/** `n` frames: `slow` of them at twice the refresh, the rest at the refresh; the first frame carries the recorder's 0 (no previous rAF). */
function frames(refresh: number, slow: number, n = N): RecordedFrame[] {
  const out: RecordedFrame[] = [frame(0)];
  for (let i = 1; i < n; i++) out.push(frame(i <= slow ? 2 * refresh : refresh));
  return out;
}

/** A run: base slices with `baseSlow(k)` slow frames at `refresh`, ablated slices with `ablSlow` slow frames. */
function run(refresh: number, baseSlow: (k: number) => number, ablSlow: (k: number) => number): SliceRecord[] {
  let bk = 0; let ak = 0;
  return buildSchedule([NAME], CYCLES).map((step) => ({
    step, frames: step.kind === 'base' ? frames(refresh, baseSlow(bk++)) : frames(refresh, ablSlow(ak++)),
    context: {}, observations: { [NAME]: step.kind === 'base' ? 5 : 0 }, restore: { touched: 1, mismatched: [] }, sceneDiff: [],
  })) as SliceRecord[];
}

const analyse = (records: SliceRecord[]): ReturnType<typeof analyze> => analyze(records, [ablationByName(NAME)], { cycles: CYCLES, seed: 7 });

describe('interval and refresh derivation', () => {
  it('drops the recorder\'s zero first-frame interval and non-finite values', () => {
    expect(usableIntervals([frame(0), frame(16.7), frame(33.4)])).toEqual([16.7, 33.4]);
  });
  it('derives 16.7 ms from a 60 Hz session, not from a constant', () => {
    const r = refreshIntervalMs(run(1000 / 60, () => 6, () => 0));
    expect(r).toBeCloseTo(1000 / 60, 6);
  });
  it('derives 6.94 ms from a 144 Hz session and the slow threshold follows it', () => {
    const refresh = 1000 / 144;
    const a = analyse(run(refresh, () => 6, () => 0));
    expect(a.baseFrameRate.refreshMs).toBeCloseTo(refresh, 6);
    expect(a.baseFrameRate.slowThresholdMs).toBeCloseTo(refresh * SLOW_FRAME_FACTOR, 6);
    // 6 of 29 intervals at 2 refreshes are slow at 144 Hz; a hard-coded 16.7 ms refresh would call every frame fast
    expect(a.baseFrameRate.slowPct).toBeCloseTo((100 * 6) / 29, 6);
  });
  it('finds the refresh from the fast frames when most of the base is slow (the 68% slow case)', () => {
    const a = analyse(run(1000 / 60, (k) => 19 + (k % 3), () => 0));
    expect(a.baseFrameRate.refreshMs).toBeCloseTo(1000 / 60, 6);
  });
  it('is null on a session with no intervals', () => {
    expect(refreshIntervalMs([])).toBeNull();
  });
});

describe('per-slice fps and slow-frame %', () => {
  it('fps is 1000 over the MEAN interval; slow % counts intervals strictly above the threshold', () => {
    const fs = [frame(0), frame(10), frame(10), frame(30)];
    const s = sliceFrameRate(fs, 20);
    expect(s?.fps).toBeCloseTo(1000 / (50 / 3), 9);
    expect(s?.slowPct).toBeCloseTo(100 / 3, 9);
    // exactly at the threshold is not slow
    expect(sliceFrameRate([frame(20), frame(20)], 20)?.slowPct).toBe(0);
  });
  it('is null (never 0) with no usable interval', () => {
    expect(sliceFrameRate([frame(0), frame(0)], 20)).toBeNull();
    expect(sliceFrameRate([], 20)).toBeNull();
  });
});

describe('analyze frame rate', () => {
  it('reports base fps and slow %, and a row whose delta clears its own floor', () => {
    const refresh = 1000 / 60;
    const a = analyse(run(refresh, (k) => 19 + (k % 3), () => 0));
    // base slice k: 19..21 slow of 29 intervals
    expect(a.baseFrameRate.slowPct).toBeGreaterThan(60);
    expect(a.baseFrameRate.slowPct).toBeLessThan(75);
    expect(a.baseFrameRate.fps).toBeGreaterThan(30);
    expect(a.baseFrameRate.fps).toBeLessThan(42);
    const fr = a.ablations[NAME].frameRate;
    expect(fr?.fps?.ablated).toBeCloseTo(60, 3);
    expect(fr?.slowPct?.ablated).toBe(0);
    expect(fr?.fps?.delta).toBeGreaterThan(15);
    expect(fr?.slowPct?.delta).toBeLessThan(-60);
    expect(fr?.fps?.significant).toBe(true);
    expect(fr?.slowPct?.significant).toBe(true);
    expect(fr?.fps?.floor).toBeGreaterThanOrEqual(0);
    expect(fr?.fps?.ci95[0]).toBeLessThanOrEqual(fr?.fps?.ci95[1] as number);
  });
  it('an ablation that changes nothing is not significant, and the work metric is untouched', () => {
    const same = (k: number): number => 3 + (k % 2);
    const a = analyse(run(1000 / 60, same, same));
    expect(a.ablations[NAME].frameRate?.fps?.significant).toBe(false);
    expect(a.ablations[NAME].frameRate?.slowPct?.significant).toBe(false);
    expect(a.ablations[NAME].work?.deltaMs).toBe(0);
  });
  it('is n/a when no frame has a usable interval: null fields, no 0', () => {
    const records = run(1000 / 60, () => 0, () => 0).map((r) => ({ ...r, frames: r.frames.map(() => frame(0)) }));
    const a = analyse(records);
    expect(a.baseFrameRate).toMatchObject({ refreshMs: null, fps: null, slowPct: null, frames: 0 });
    expect(a.ablations[NAME].frameRate).toBeUndefined();
    expect(frameRateHeader(a.baseFrameRate)).toMatch(/n\/a/);
  });
  it('a slice with no usable interval makes that metric n/a for the row, not a number', () => {
    const records = run(1000 / 60, () => 3, () => 0);
    const k = records.findIndex((r) => r.step.kind === 'ablation');
    records[k] = { ...records[k], frames: records[k].frames.map(() => frame(0)) };
    const a = analyse(records);
    expect(a.ablations[NAME].frameRate).toEqual({ fps: null, slowPct: null });
  });
});

describe('replay of a stored run', () => {
  const stored: Stored = {
    options: { ablate: [NAME], slices: CYCLES, seed: 7 },
    ablations: { [NAME]: { refused: false } },
  };
  it('rebuilds the frame-rate lines from records alone (an ablate.json from before the fields existed)', () => {
    const lines = frameRateReport('tiny', stored, run(1000 / 60, (k) => 19 + (k % 3), () => 0));
    expect(lines[0]).toMatch(/^tiny: base \d+\.\d fps, \d+\.\d% slow frames/);
    expect(lines[1]).toContain(NAME);
    expect(lines[1]).toMatch(/fps \d+\.\d -> 60\.0 \(delta \+/);
    expect(lines[1]).toMatch(/slow% \d+\.\d -> 0\.0 \(delta -/);
    expect(lines[1]).toContain('SIGNIFICANT');
  });
  it('reports a failed analysis instead of throwing', () => {
    expect(frameRateReport('bad', stored, [])[0]).toMatch(/^bad: analysis failed/);
  });
});
