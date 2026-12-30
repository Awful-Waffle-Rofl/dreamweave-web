/**
 * The card watch (packages/renderer/src/dreamweave/perf/cardWatch.ts): when the graphics card counts as what holds the frame
 * rate down, when the card's timer is asked for, and the card time an entry reports. Driven with made-up frame streams.
 */
import { describe, expect, it } from 'vitest';
import { CardWatch } from '../packages/renderer/src/dreamweave/perf/cardWatch.js';

interface F {
  /** Frame interval, ms. */
  every: number;
  /** Card time, ms; null: the timer has no number yet. */
  card?: number | null | 'unsupported';
  work?: number;
  drawn?: boolean;
}

class Rig {
  t = 1000;
  readonly w: CardWatch;
  /** `fresh`: from page load. Otherwise the display has already shown it can go fast, on covered frames. */
  constructor(o: { enabled?: boolean; telemetry?: boolean; fresh?: boolean } = {}) {
    this.w = new CardWatch({ enabled: o.enabled ?? true, telemetry: o.telemetry ?? true });
    if (!o.fresh) this.frames(61, { every: 16, drawn: false });
  }
  frame(f: F): void {
    this.t += f.every;
    const c = f.card === undefined ? null : f.card;
    const reading = c === 'unsupported' ? 'unsupported' : c === null ? 'waiting' : 1000 / c;
    this.w.displayFrame(this.t);
    this.w.frame(this.t, f.drawn ?? true, f.work ?? 5, reading);
  }
  /** `n` equal frames. */
  frames(n: number, f: F): this { for (let i = 0; i < n; i++) this.frame(f); return this; }
  /** Equal frames covering at least `ms` of intervals. */
  run(ms: number, f: F): this { return this.frames(Math.ceil(ms / f.every), f); }
}

/** One closed window of equal frames (the first frame only starts the chain). */
const limited = (f: F): boolean => new Rig().run(2000 + f.every, f).w.cardLimited;

describe('CardWatch.cardLimited', () => {
  it('a card of 25 ms at 33 ms frames is the limit, and the window holds its means', () => {
    const r = new Rig().run(2100, { every: 33, card: 25, work: 5 });
    expect(r.w.cardLimited).toBe(true);
    expect(r.w.meanMs).toBeCloseTo(33, 6);
    expect(r.w.workMs).toBeCloseTo(5, 6);
    expect(r.w.cardMs).toBeCloseTo(25, 6);
  });
  it('not without a card time (timer still waiting, or unsupported)', () => {
    for (const card of [null, 'unsupported'] as const) {
      const r = new Rig().run(2100, { every: 33, card });
      expect(r.w.meanMs).toBeCloseTo(33, 6);
      expect(r.w.cardMs).toBeNull();
      expect(r.w.cardLimited).toBe(false);
    }
  });
  it('not when the mean frame is 22 ms or less', () => {
    expect(limited({ every: 21, card: 16 })).toBe(false);
    expect(limited({ every: 23, card: 16 })).toBe(true);
  });
  it('not when the card time is 14 ms or less', () => {
    expect(limited({ every: 25, card: 13.9 })).toBe(false);
    expect(limited({ every: 25, card: 14.5 })).toBe(true);
  });
  it('not when the card fills less than half the frame (15 FPS by a cap, a 20 ms card)', () => {
    expect(limited({ every: 66, card: 20, work: 5 })).toBe(false);
    expect(limited({ every: 66, card: 34, work: 5 })).toBe(true);
  });
  it('not when the processor takes longer than the card', () => {
    expect(limited({ every: 33, card: 25, work: 26 })).toBe(false);
    expect(limited({ every: 33, card: 25, work: 24 })).toBe(true);
  });
  it('a 30 FPS cap over a 5 ms card is not the card', () => {
    expect(limited({ every: 1000 / 30, card: 5, work: 4 })).toBe(false);
  });
  it('mixed 16.7 and 33.3 ms frames with a mean of 25 are judged on the mean', () => {
    const r = new Rig();
    for (let i = 0; i < 90; i++) { r.frame({ every: 50 / 3, card: 16 }); r.frame({ every: 100 / 3, card: 16 }); }
    expect(r.w.meanMs).toBeCloseTo(25, 0);
    expect(r.w.cardLimited).toBe(true);
  });
  it('the last window decides: a fast window after a slow one clears it', () => {
    const r = new Rig().run(2100, { every: 33, card: 25 });
    expect(r.w.cardLimited).toBe(true);
    r.run(4100, { every: 10, card: 8 });
    expect(r.w.cardLimited).toBe(false);
  });
});

describe('CardWatch needs a display seen to go faster than 30 FPS', () => {
  const CAP = 1000 / 30;
  it.each([17, 20])('30 FPS from page load with a %s ms card is never the card', (card) => {
    const r = new Rig({ fresh: true });
    for (let i = 0; i < 3000; i++) { r.frame({ every: CAP, card }); expect(r.w.cardLimited).toBe(false); }
    expect(r.w.cardMs).toBeCloseTo(card, 6); // judged on everything else: only the display's evidence is missing
  });
  it.each([17, 20])('the same after 60 fast covered intervals is the card (%s ms)', (card) => {
    const r = new Rig({ fresh: true }).frames(61, { every: 1000 / 60, drawn: false });
    expect(r.run(2100, { every: CAP, card }).w.cardLimited).toBe(true);
  });
  it('59 fast intervals are not enough, the 60th is', () => {
    const r = new Rig({ fresh: true }).frames(60, { every: 1000 / 60, drawn: false });
    r.run(2100, { every: CAP, card: 20 });
    expect(r.w.cardLimited).toBe(false);
    r.frame({ every: 1000 / 60, drawn: false });
    expect(r.w.cardLimited).toBe(true);
  });
  it('a 60 Hz machine with fast covered frames and 25 ms world frames is the card', () => {
    const r = new Rig({ fresh: true }).frames(120, { every: 1000 / 60, drawn: false });
    expect(r.run(2100, { every: 25, card: 20 }).w.cardLimited).toBe(true);
  });
  it('the jitter of a 30 Hz cap, 28 to 39 ms, is not fast', () => {
    const r = new Rig({ fresh: true });
    for (let i = 0; i < 3000; i++) r.frame({ every: [28, 39, 33, 31, 36][i % 5], card: 20, drawn: i % 500 > 100 });
    expect(r.w.meanMs).toBeGreaterThan(22);
    expect(r.w.cardLimited).toBe(false);
  });
  it('a broken chain (hidden tab, no timestamp) or a repeated timestamp counts nothing', () => {
    const r = new Rig({ fresh: true });
    for (let i = 0; i < 200; i++) { r.w.displayFrame(i * 16); r.w.displayFrame(undefined); }
    for (let i = 0; i < 200; i++) r.w.displayFrame(5000);
    r.run(2100, { every: CAP, card: 20 });
    expect(r.w.cardLimited).toBe(false);
  });
  it('the evidence is the page\'s: a world entry does not ask for it again', () => {
    const r = new Rig();
    r.w.onWorldEntered();
    expect(r.run(2100, { every: CAP, card: 20 }).w.cardLimited).toBe(true);
  });
});

describe('CardWatch.onWorldEntered', () => {
  it('drops the last window\'s verdict and means, and asks for no timer on their account', () => {
    const r = new Rig({ telemetry: false }).run(2100, { every: 33, card: 25 });
    expect([r.w.cardLimited, r.w.wantsTimer]).toEqual([true, true]);
    r.w.onWorldEntered();
    expect([r.w.cardLimited, r.w.wantsTimer, r.w.meanMs, r.w.workMs, r.w.cardMs]).toEqual([false, false, 0, 0, null]);
  });
  it('drops the open window too', () => {
    const r = new Rig().frames(50, { every: 33, card: 25 }); // 1617 ms of a window
    r.w.onWorldEntered();
    r.run(2100, { every: 10, card: 4 });
    expect(r.w.meanMs).toBeCloseTo(10, 6);
  });
});

describe('CardWatch intervals', () => {
  it('a single interval over 250 ms is dropped', () => {
    const r = new Rig().frames(11, { every: 16, card: 8 });
    r.frame({ every: 900, card: 8 });
    r.frames(130, { every: 16, card: 8 });
    expect(r.w.meanMs).toBeCloseTo(16, 6);
  });
  it('a machine whose every frame is over 250 ms is still watched, each counted as 250', () => {
    const r = new Rig().frames(12, { every: 400, card: 300 });
    expect(r.w.meanMs).toBe(250);
    expect(r.w.cardLimited).toBe(true);
  });
  it('a portal gap breaks the chain: no interval spans it', () => {
    const r = new Rig().frames(31, { every: 33, card: 25 });
    r.frames(10, { every: 16, card: 25, drawn: false });
    // Under the hitch line, so only the broken chain keeps it out.
    r.frame({ every: 200, card: 25 });
    r.frames(40, { every: 33, card: 25 });
    expect(r.w.meanMs).toBeCloseTo(33, 6);
  });
  it('before the first window there is nothing to say', () => {
    const r = new Rig().frames(20, { every: 33, card: 25 });
    expect([r.w.meanMs, r.w.cardMs, r.w.cardLimited]).toEqual([0, null, false]);
  });
});

describe('CardWatch.wantsTimer', () => {
  /** Steps fast frames and notes wantsTimer at drawn-world second marks. */
  function marks(r: Rig, every: number): boolean[] {
    const out: boolean[] = [];
    let done = 0;
    for (const s of [19, 21, 29, 31]) { const n = (s - done) * 1000 / every; r.frames(done === 0 ? n + 1 : n, { every }); done = s; out.push(r.w.wantsTimer); }
    return out;
  }
  it('times the card from 20 to 30 s of drawn-world time after each entry', () => {
    const r = new Rig();
    r.w.onWorldEntered();
    expect(marks(r, 10)).toEqual([false, true, true, false]);
    r.w.onWorldEntered();
    expect(r.w.wantsTimer).toBe(false);
    expect(marks(r, 10)).toEqual([false, true, true, false]);
  });
  it('does not without a telemetry reporter', () => {
    const r = new Rig({ telemetry: false });
    r.w.onWorldEntered();
    expect(marks(r, 10)).toEqual([false, false, false, false]);
  });
  it('portal time does not move the sampling window', () => {
    const r = new Rig();
    r.w.onWorldEntered();
    r.frames(1901, { every: 10 });
    r.frames(3000, { every: 10, drawn: false });
    expect(r.w.wantsTimer).toBe(false);
  });
  it('a window mean over 20 ms turns it on, until 300 s of drawn-world time on the page', () => {
    expect(new Rig({ telemetry: false }).run(2200, { every: 19 }).w.wantsTimer).toBe(false);
    const r = new Rig({ telemetry: false }).run(2200, { every: 21 });
    expect(r.w.wantsTimer).toBe(true);
    r.run(290_000, { every: 33 });
    expect(r.w.wantsTimer).toBe(true);
    r.run(10_000, { every: 33 });
    expect(r.w.wantsTimer).toBe(false);
    // A new entry does not restart the page's clock.
    r.w.onWorldEntered();
    r.run(2200, { every: 33 });
    expect(r.w.wantsTimer).toBe(false);
  });
});

describe('CardWatch.minuteCardMs', () => {
  it('is the mean of every number since the last entry, null without one', () => {
    const r = new Rig();
    expect(r.w.minuteCardMs).toBeNull();
    r.w.onWorldEntered();
    r.frames(10, { every: 16, card: null });
    expect(r.w.minuteCardMs).toBeNull();
    r.frames(10, { every: 16, card: 10 });
    r.frames(10, { every: 16, card: 20 });
    r.frames(10, { every: 16, card: 99, drawn: false });
    expect(r.w.minuteCardMs).toBeCloseTo(15, 6);
    r.w.onWorldEntered();
    expect(r.w.minuteCardMs).toBeNull();
    r.frames(5, { every: 16, card: 8 });
    expect(r.w.minuteCardMs).toBeCloseTo(8, 6);
  });
});

describe('CardWatch disabled (automation)', () => {
  it('never asks for the timer and never says anything', () => {
    const r = new Rig({ enabled: false });
    r.w.onWorldEntered();
    for (let i = 0; i < 1000; i++) { r.frame({ every: 33, card: 25 }); expect(r.w.wantsTimer).toBe(false); }
    expect([r.w.meanMs, r.w.cardLimited, r.w.minuteCardMs]).toEqual([0, false, null]);
  });
});
