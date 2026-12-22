/** The distance anchor allocates nothing per call once warm: `BlockAnchor.update`, `band` and `levelWithBand`. The probe's positive control proves it can see an allocation. */
import { describe, expect, it } from 'vitest';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { BlockAnchor, band, levelWithBand, stepDistanceAnchor, type AnchorStepInput } from '../packages/world-geom/src/distanceAnchor.js';

describe('distanceAnchor: nothing is allocated per call', () => {
  it('update (moving across lines and teleporting), band and levelWithBand allocate nothing once warm', () => {
    const a = new BlockAnchor();
    const T = new Float64Array([100, 200, 300]);
    let i = 0, lvl = 0, inn = false, sink = 0;
    const step = (): void => {
      i++;
      a.update((i % 7) * 100 + (i % 3) * 60, ((i * 5) % 400) * 5);
      if (i % 50 === 0) a.update(i * 977, i * 31); // a teleport now and then
      inn = band(inn, (i % 40) * 3, 50, 70);
      lvl = levelWithBand(lvl, (i % 90) * 4, T, 5);
      sink += lvl + (inn ? 1 : 0);
    };
    for (let k = 0; k < 2000; k++) step();
    const res = allocPerFrame(step);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    let keep: Float64Array | null = null;
    const withAlloc = allocPerFrame(() => { step(); keep = new Float64Array(4); });
    void keep; void sink;
    expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(res.bytesPerFrame);
  }, 60_000);

  it('stepDistanceAnchor over a reused input object allocates nothing once warm (moving, map view toggling, logout and relogin)', () => {
    const a = new BlockAnchor();
    const inp: AnchorStepInput = { gameStarted: true, mapView: false, x: 0, feetY: 0, z: 0 };
    let i = 0;
    const step = (): void => {
      i++;
      inp.gameStarted = i % 400 > 5; inp.mapView = i % 90 < 30;
      inp.x = (i % 700) * 2.5; inp.feetY = (i % 13) * 0.5; inp.z = ((i * 3) % 900) * 1.5;
      stepDistanceAnchor(a, inp);
    };
    for (let k = 0; k < 2000; k++) step();
    const res = allocPerFrame(step);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    let keep: Float64Array | null = null;
    const withAlloc = allocPerFrame(() => { step(); keep = new Float64Array(4); });
    void keep;
    expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
  }, 60_000);
});
