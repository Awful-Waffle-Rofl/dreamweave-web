/**
 * Ctrl+click quick move: the same-item repeat guard (dreamweave/input/quickMoveRepeat.ts), pure, with an injected clock.
 */
import { describe, it, expect } from 'vitest';
import { QuickMoveRepeatGuard, QUICK_MOVE_REPEAT_MS, QUICK_MOVE_SAME_SPOT_PX, type QuickMovePermit, MULE_VENDOR_WCID, isMuleVendorWcid } from '../packages/renderer/src/dreamweave/input/quickMoveRepeat.js';

function make(): { guard: QuickMoveRepeatGuard; at: (t: number) => void } {
  let t = 10_000;
  return { guard: new QuickMoveRepeatGuard(() => t), at: (n) => { t = n; } };
}

/** One click that runs: permitted, then recorded (what GameUI does when the action did not refuse). */
function step(guard: QuickMoveRepeatGuard, guid: number | undefined, opts: QuickMovePermit = {}): boolean {
  const ok = guard.permits(guid, opts);
  if (ok) guard.record(guid, opts);
  return ok;
}

describe('QuickMoveRepeatGuard', () => {
  it('pins the window and the mule wcid', () => {
    expect(QUICK_MOVE_REPEAT_MS).toBe(500);
    expect(MULE_VENDOR_WCID).toBe(1003150);
    expect(isMuleVendorWcid(1003150)).toBe(true);
    expect(isMuleVendorWcid(0)).toBe(false);
    expect(isMuleVendorWcid(undefined)).toBe(false);
  });
  it('blocks the same guid inside the window and allows it at 500 ms', () => {
    const { guard, at } = make();
    expect(step(guard, 7)).toBe(true);
    at(10_499);
    expect(step(guard, 7)).toBe(false);
    at(10_500);
    expect(step(guard, 7)).toBe(true);
  });
  it('a blocked click does not extend the window', () => {
    const { guard, at } = make();
    expect(step(guard, 7)).toBe(true);
    at(10_400);
    expect(step(guard, 7)).toBe(false);
    at(10_500);
    expect(step(guard, 7)).toBe(true);
  });
  it('a different guid always runs, however fast', () => {
    const { guard } = make();
    expect(step(guard, 1)).toBe(true);
    expect(step(guard, 2)).toBe(true);
    expect(step(guard, 3)).toBe(true);
    expect(step(guard, 1)).toBe(false);
  });
  it('A, B, A inside the window: the second A is still blocked', () => {
    const { guard } = make();
    expect(step(guard, 1)).toBe(true);
    expect(step(guard, 2)).toBe(true);
    expect(step(guard, 1)).toBe(false);
  });
  it('mayRepeat lets the same guid through inside the window', () => {
    const { guard } = make();
    expect(step(guard, 9, { mayRepeat: true })).toBe(true);
    expect(step(guard, 9, { mayRepeat: true })).toBe(true);
    expect(step(guard, 9, { mayRepeat: false })).toBe(false);
  });
  it('no guid always runs', () => {
    const { guard } = make();
    expect(step(guard, undefined)).toBe(true);
    expect(step(guard, undefined)).toBe(true);
    expect(step(guard, 0)).toBe(true);
  });
  it('reset forgets everything', () => {
    const { guard } = make();
    step(guard, 5);
    guard.reset();
    expect(step(guard, 5)).toBe(true);
  });
  it('F2: a click that did not run (refused) is not recorded, so a retry inside the window runs', () => {
    const { guard } = make();
    expect(guard.permits(5)).toBe(true); // the action refused: no record()
    expect(guard.permits(5)).toBe(true);
    guard.record(5);
    expect(guard.permits(5)).toBe(false);
  });
  it('F3: guids are normalised to unsigned', () => {
    const { guard } = make();
    expect(step(guard, 0x80000001)).toBe(true);
    expect(step(guard, 0x80000001 | 0)).toBe(false);
  });
  describe('F1: same-spot buy rule', () => {
    const buy = (x: number, y: number): QuickMovePermit => ({ positional: true, pos: { x, y } });
    it('a DIFFERENT guid at the same spot inside the window is dropped', () => {
      const { guard } = make();
      expect(step(guard, 1, buy(100, 200))).toBe(true);
      expect(step(guard, 2, buy(100 + QUICK_MOVE_SAME_SPOT_PX, 200 - QUICK_MOVE_SAME_SPOT_PX))).toBe(false);
    });
    it('a different guid at another spot runs', () => {
      const { guard } = make();
      expect(step(guard, 1, buy(100, 200))).toBe(true);
      expect(step(guard, 2, buy(100 + QUICK_MOVE_SAME_SPOT_PX + 1, 200))).toBe(true);
    });
    it('the same spot after the window runs', () => {
      const { guard, at } = make();
      expect(step(guard, 1, buy(100, 200))).toBe(true);
      at(10_500);
      expect(step(guard, 2, buy(100, 200))).toBe(true);
    });
    it('a mule-stack repeat (not positional) is unaffected', () => {
      const { guard } = make();
      expect(step(guard, 1, { mayRepeat: true, pos: { x: 5, y: 5 } })).toBe(true);
      expect(step(guard, 1, { mayRepeat: true, pos: { x: 5, y: 5 } })).toBe(true);
    });
    it('a non-buy click at the same spot is unaffected', () => {
      const { guard } = make();
      expect(step(guard, 1, buy(100, 200))).toBe(true);
      expect(step(guard, 2, { pos: { x: 100, y: 200 } })).toBe(true);
    });
  });
});
