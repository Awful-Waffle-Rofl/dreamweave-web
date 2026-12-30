/** DreamWeave graphics tiers: the slow-machine check (SlowCheck) and DynamicResolution's read-only state. */
import { describe, expect, it } from 'vitest';
import { SLOW_CHECK, SlowCheck } from '../packages/renderer/src/dreamweave/gfx/slowCheck.js';
import { DynamicResolution, DOWN_MS } from '../packages/renderer/src/scene/DynamicResolution.js';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.js';

const SLOW = DOWN_MS + 10;
function s(worldMs: number, o: Partial<{ windowMedianMs: number | null; ratioAtFloor: boolean; activePreset: GfxPreset; cardLimited: boolean }> = {}) {
  return { worldMs, windowMedianMs: SLOW, ratioAtFloor: true, activePreset: 'low' as GfxPreset, cardLimited: false, ...o };
}
/** Slow samples every 2 s from `from` through `to` (ms), returning the results. */
function run(c: SlowCheck, from: number, to: number, o: Parameters<typeof s>[1] = {}): string[] {
  const out: string[] = [];
  for (let t = from; t <= to; t += 2000) out.push(c.sample(s(t, o)));
  return out;
}

describe('SlowCheck', () => {
  it('takes its slow threshold from DynamicResolution', () => {
    expect(SLOW_CHECK.slowMedianMs).toBe(DOWN_MS);
    expect(SLOW_CHECK.settleMs).toBe(60_000);
    expect(SLOW_CHECK.sustainMs).toBe(30_000);
    expect(SLOW_CHECK.giveUpMs).toBe(300_000);
  });
  it('never fires before the settle time, even when slow', () => {
    const c = new SlowCheck(true);
    expect(run(c, 0, 58_000)).not.toContain('fire');
    expect(c.done).toBe(false);
  });
  it('fires exactly once after 30 s of slow exhausted samples past settle', () => {
    const c = new SlowCheck(true);
    const r = run(c, 62_000, 130_000);
    expect(r.filter(x => x === 'fire')).toHaveLength(1);
    // slow run starts at the first sample (62 s); 30 s later (92 s) is sample index 15
    expect(r.indexOf('fire')).toBe(15);
    expect(run(c, 132_000, 250_000)).not.toContain('fire');
    expect(c.done).toBe(true);
  });
  it('does not fire when the ratio is not at its floor', () => {
    expect(run(new SlowCheck(true), 62_000, 200_000, { ratioAtFloor: false })).not.toContain('fire');
  });
  it('does not fire on the medium or high preset', () => {
    expect(run(new SlowCheck(true), 62_000, 200_000, { activePreset: 'medium' })).not.toContain('fire');
    expect(run(new SlowCheck(true), 62_000, 200_000, { activePreset: 'high' })).not.toContain('fire');
  });
  it('slow samples straddling the settle time do not fire until 30 s after it', () => {
    const c = new SlowCheck(true);
    expect(run(c, 50_000, 88_000)).not.toContain('fire');
    expect(c.sample(s(90_000))).toBe('fire');
  });
  it('fires on the classic preset too', () => {
    expect(run(new SlowCheck(true), 62_000, 130_000, { activePreset: 'classic' })).toContain('fire');
  });
  it('a fast sample after 20 s of slow resets the count', () => {
    const c = new SlowCheck(true);
    expect(run(c, 62_000, 82_000)).not.toContain('fire');
    expect(c.sample(s(84_000, { windowMedianMs: 20 }))).toBe('idle');
    // 20 s more of slow would have crossed 30 s without the reset
    expect(run(c, 86_000, 104_000)).not.toContain('fire');
    expect(run(c, 106_000, 130_000)).toContain('fire');
  });
  it('a null window median is not slow', () => {
    expect(run(new SlowCheck(true), 62_000, 200_000, { windowMedianMs: null })).not.toContain('fire');
  });
  it('never fires after the give-up time, and is then done', () => {
    const c = new SlowCheck(true);
    expect(c.sample(s(301_000))).toBe('idle');
    expect(run(c, 303_000, 400_000)).not.toContain('fire');
    expect(c.done).toBe(true);
  });
  it('an unarmed check is always idle', () => {
    const c = new SlowCheck(false);
    expect(run(c, 0, 400_000)).not.toContain('fire');
  });
});

describe('SlowCheck, the card trigger', () => {
  /** Nothing for the floor trigger to see. */
  const CARD = { cardLimited: true, ratioAtFloor: false, windowMedianMs: 33, activePreset: 'medium' as GfxPreset };
  const GOOD = { ...CARD, cardLimited: false };
  /** The world time of the first fire, sampling every 2 s from `from` through `to`; null: none. */
  function firedAt(c: SlowCheck, from: number, to: number, o: Parameters<typeof s>[1]): number | null {
    for (let t = from; t <= to; t += 2000) if (c.sample(s(t, o)) === 'fire') return t;
    return null;
  }
  it.each(['low', 'medium', 'high'] as const)('fires once on %s after 30 s of card-limited time past the settle point', (activePreset) => {
    const c = new SlowCheck(true);
    expect(firedAt(c, 0, 250_000, { ...CARD, activePreset })).toBe(90_000);
    expect(c.done).toBe(true);
    expect(firedAt(c, 92_000, 250_000, { ...CARD, activePreset })).toBeNull();
  });
  it('never on classic', () => {
    expect(firedAt(new SlowCheck(true), 0, 300_000, { ...CARD, activePreset: 'classic' })).toBeNull();
  });
  it('time before the settle point earns nothing, also across it', () => {
    const c = new SlowCheck(true);
    expect(c.sample(s(59_000, CARD))).toBe('idle');
    expect(c.sample(s(89_900, CARD))).toBe('idle'); // 29.9 s past settle
    expect(c.sample(s(90_000, CARD))).toBe('fire');
  });
  it('one good window among bad ones costs twice its length and does not reset the count', () => {
    const c = new SlowCheck(true);
    expect(firedAt(c, 0, 80_000, CARD)).toBeNull(); // 20 s of credit
    expect(c.sample(s(82_000, GOOD))).toBe('idle'); // 16 s
    expect(firedAt(c, 84_000, 200_000, CARD)).toBe(96_000);
  });
  it('the credit stops at zero: a long good stretch does not have to be paid back', () => {
    const c = new SlowCheck(true);
    expect(firedAt(c, 0, 150_000, GOOD)).toBeNull();
    expect(firedAt(c, 152_000, 250_000, CARD)).toBe(180_000);
  });
  it('alternating good and bad never fires', () => {
    const c = new SlowCheck(true);
    for (let t = 0; t <= 300_000; t += 2000) expect(c.sample(s(t, (t / 2000) % 2 ? CARD : GOOD))).toBe('idle');
  });
  it('both triggers together fire once', () => {
    const c = new SlowCheck(true);
    const r = run(c, 0, 250_000, { cardLimited: true });
    expect(r.filter((x) => x === 'fire')).toHaveLength(1);
    expect(r.indexOf('fire')).toBe(45); // 90 s: the floor trigger's run starts at the settle point too
  });
  it('never after the give-up time', () => {
    const c = new SlowCheck(true);
    expect(firedAt(c, 0, 272_000, GOOD)).toBeNull();
    // 28 s of card-limited time are left before 300 s.
    expect(firedAt(c, 274_000, 400_000, CARD)).toBeNull();
    expect(c.done).toBe(true);
  });
  it('an unarmed check stays idle', () => {
    expect(firedAt(new SlowCheck(false), 0, 300_000, CARD)).toBeNull();
  });
});

describe('DynamicResolution read-only state', () => {
  it('reports the ratio floor and the last window median', () => {
    const dr = new DynamicResolution({ min: 0.5, max: 1 });
    expect(dr.lastWindowMedianMs).toBeNull();
    expect(dr.atRatioFloor).toBe(false);
    // Frame time scales with the ratio, so each step down helps and the controller keeps going to the floor.
    let t = 100_000;
    for (let i = 0; i < 40; i++) { t += 60; dr.frame(t, true); }
    for (let i = 0; i < 400; i++) { t += 60; dr.frame(t, true); }
    expect(dr.lastWindowMedianMs).toBeGreaterThan(0);
    for (let i = 0; i < 20_000 && !dr.atRatioFloor; i++) { t += 120 * dr.ratio; dr.frame(t, true); }
    expect(dr.atRatioFloor).toBe(true);
    // A further full window where no step is possible: the median is recorded anyway, the ratio holds.
    const floorRatio = dr.ratio;
    for (let i = 0; i < 300; i++) { t += 10; dr.frame(t, true); }
    expect(dr.lastWindowMedianMs).toBeCloseTo(10, 5);
    expect(dr.ratio).toBe(floorRatio);
  });
  it('atRatioFloor follows setBounds', () => {
    const dr = new DynamicResolution({ min: 0.5, max: 1 });
    let t = 100_000;
    for (let i = 0; i < 20_000 && !dr.atRatioFloor; i++) { t += 120 * dr.ratio; dr.frame(t, true); }
    expect(dr.atRatioFloor).toBe(true);
    dr.setBounds(0.6, 1);
    expect(dr.atRatioFloor).toBe(true);
    dr.setBounds(0.3, 1);
    expect(dr.atRatioFloor).toBe(false);
  });
});
