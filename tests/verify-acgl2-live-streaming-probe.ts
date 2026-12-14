/** The verdict of tools/acgl2-live-streaming-probe.ts: what counts as a stab missing under three-off after a late arrival, and what is only inconclusive. */
import { describe, expect, it } from 'vitest';
import { judgeProbe, type ProbeReport } from '../tools/lib/acgl2-live-streaming-lib.ts';

const base = (over: Partial<ProbeReport> = {}): ProbeReport => ({
  haveInstance: true, haveCellLoader: true, unresolved: 0, storeSeen: true, storeFailed: false, misses: 40, arrivalNotices: 12, knobs: { threeOff: true },
  cells: [{ id: 0x86020115, filed: 3, unfiled: { animated: 1, scripted: 0, noModel: 0, noGeometry: 0 } }],
  totals: { cells: 1, filed: 3, unfiled: { animated: 1, scripted: 0, noModel: 0, noGeometry: 0 }, cellParts: 4 },
  loaderStats: { noData: 2, refused: 0, stabs: 3, cells: 1 },
  ...over,
});

describe('judgeProbe', () => {
  it('passes when every stab of the loaded cells is filed (animated ones stay on their own path)', () => {
    expect(judgeProbe(base(), true, 0).verdict).toBe('pass');
  });
  it('FAILS when a stab is left unfiled for noModel, which is exactly what a late model used to cause', () => {
    const r = base({ totals: { cells: 1, filed: 2, unfiled: { animated: 1, scripted: 0, noModel: 1, noGeometry: 0 }, cellParts: 3 } });
    expect(judgeProbe(r, true, 0).verdict).toBe('fail');
    expect(judgeProbe(r, true, 1).verdict).toBe('pass'); // the control run's own final noModel count is allowed
  });
  it('is inconclusive, never a pass, without an acgl2 handle, without cells, without a store when streaming, with misses still unresolved, or with nothing filed', () => {
    expect(judgeProbe(base({ haveInstance: false }), true, 0).verdict).toBe('inconclusive');
    expect(judgeProbe(base({ totals: { cells: 0, filed: 0, unfiled: { animated: 0, scripted: 0, noModel: 0, noGeometry: 0 }, cellParts: 0 } }), true, 0).verdict).toBe('inconclusive');
    expect(judgeProbe(base({ storeSeen: false }), true, 0).verdict).toBe('inconclusive');
    expect(judgeProbe(base({ storeSeen: false }), false, 0).verdict).toBe('pass'); // the whole-file control has no store
    expect(judgeProbe(base({ unresolved: 4 }), true, 0).verdict).toBe('inconclusive');
    expect(judgeProbe(base({ totals: { cells: 1, filed: 0, unfiled: { animated: 0, scripted: 0, noModel: 0, noGeometry: 0 }, cellParts: 1 } }), true, 0).verdict).toBe('inconclusive');
  });
  it('is inconclusive when streaming saw no miss at all: nothing arrived late, so a clean stab count proves nothing', () => {
    expect(judgeProbe(base({ misses: 0 }), true, 0).verdict).toBe('inconclusive');
    expect(judgeProbe(base({ misses: null, storeSeen: false }), false, 0).verdict).toBe('pass'); // the whole-file control needs none
  });
  it('fails a run whose dat store failed (a failed store clears its unresolved set, so it would otherwise read clean)', () => {
    expect(judgeProbe(base({ storeFailed: true }), true, 0).verdict).toBe('fail');
  });
});
