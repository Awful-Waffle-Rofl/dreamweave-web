/** The live cast probe's verdict (tools/acgl2-live-cast.ts): a cast counts only for what it adds to the ambient emitters (torches, fountains) the scene already draws. */
import { describe, expect, it } from 'vitest';
import { castVerdict } from '../tools/acgl2-live-cast.ts';

const sample = (t: number, emitters: number, instances: number, simulated = emitters) => ({
  t, scripts: 0, simulated, recordEmitters: emitters, nodeEmitters: 0, wantPartFrames: 0,
  world: { emitters, particles: instances, instances, refused: 0, dropped: 0, degradedOut: 0 },
});

describe('castVerdict', () => {
  const before = sample(0, 280, 57);

  it('fails a cast that adds nothing, however many ambient emitters the scene draws (the refused cast: peak 59 vs 57 before)', () => {
    const r = castVerdict(before, [sample(100, 280, 59), sample(2500, 280, 44)], 1);
    expect(r.ok).toBe(false);
    expect([r.peakAdopted, r.baseAdopted, r.peakInstances, r.baseInstances]).toEqual([280, 280, 59, 57]);
  });

  it('passes a cast that adds adopted emitters and instances (the live cast: 295 adopted vs 280, 209 instances vs 57)', () => {
    const r = castVerdict(before, [sample(100, 280, 55), sample(1600, 294, 179), sample(3000, 295, 209)], 1);
    expect(r.ok).toBe(true);
    expect([r.peakAdopted, r.peakInstances, r.peakSimulated]).toEqual([295, 209, 295]);
  });

  it('fails when emitters were adopted but acgl2 laid out no more instances than before', () => {
    expect(castVerdict(before, [sample(100, 290, 57)], 1).ok).toBe(false);
  });

  it('needs the stated number of extra instances', () => {
    expect(castVerdict(before, [sample(100, 281, 60)], 5).ok).toBe(false);
    expect(castVerdict(before, [sample(100, 281, 62)], 5).ok).toBe(true);
  });
});
