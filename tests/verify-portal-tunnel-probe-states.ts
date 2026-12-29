/**
 * tools/acgl2-portal-tunnel-probe.ts `hopStat`: the per-state readings (3 to 6) and the worker's frames. The rows have the shape its page sampler pushes.
 */
import { describe, expect, it } from 'vitest';
import { hopStat, probeExtraArgs, type Row } from '../tools/acgl2-portal-tunnel-probe.ts';

const row = (t: number, state: number, draws: number, worker: number): Row => ({ t, state, mounted: state >= 3 && state <= 5, open: state >= 3 && state <= 5, draws, worker });
const ROWS: Row[] = [
  row(0, 0, 0, 0), row(16, 3, 1, 0), row(32, 3, 2, 0), row(48, 4, 3, 1), row(64, 4, 3, 2), row(80, 5, 3, 3), row(380, 5, 3, 21), row(396, 5, 3, 22),
  row(412, 6, 3, 22), row(428, 6, 3, 22), row(444, 0, 3, 22), row(9000, 3, 4, 22),
];

describe('the probe\'s per-state readings', () => {
  const s = hopStat(1, 'town', ROWS, [{ start: 81, dur: 300 }, { start: 413, dur: 60 }, { start: 9001, dur: 90 }], 0);

  it('reports states 3 to 6 of this hop, and stops where the animation is off', () => {
    expect(Object.keys(s.states)).toEqual(['3', '4', '5', '6']);
    expect(s.states[3]).toEqual({ ms: 32, maxGapMs: 16, longTasks: [], workerFrames: 1 });
    expect(s.states[5]).toEqual({ ms: 332, maxGapMs: 300, longTasks: [300], workerFrames: 19 });
    expect(s.states[6]).toEqual({ ms: 32, maxGapMs: 16, longTasks: [60], workerFrames: 0 });
  });

  it('counts the worker\'s frames in the window beside the main thread\'s draws', () => {
    expect([s.drawsInWindow, s.workerFramesInWindow]).toEqual([2, 2]);
  });
});

describe('the probe takes its captures from the main thread', () => {
  it('asks for the worker off, unless the caller names the switch', () => {
    expect(probeExtraArgs(['--hops', '1'])).toEqual(['--param', 'portalworker=0']);
    expect(probeExtraArgs(['--param', 'portalworker=1'])).toEqual([]);
  });
});
