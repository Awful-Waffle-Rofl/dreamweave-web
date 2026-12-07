/**
 * Ctrl+click quick move: the same-item repeat guard (dreamweave/input/quickMoveRepeat.ts), pure, with an injected clock.
 */
import { describe, it, expect } from 'vitest';
import { QuickMoveRepeatGuard, QUICK_MOVE_REPEAT_MS, MULE_VENDOR_WCID, isMuleVendorWcid } from '../packages/renderer/src/dreamweave/input/quickMoveRepeat.js';

function make(): { guard: QuickMoveRepeatGuard; at: (t: number) => void } {
  let t = 10_000;
  return { guard: new QuickMoveRepeatGuard(() => t), at: (n) => { t = n; } };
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
    expect(guard.allow(7)).toBe(true);
    at(10_499);
    expect(guard.allow(7)).toBe(false);
    at(10_500);
    expect(guard.allow(7)).toBe(true);
  });
  it('a blocked click does not extend the window', () => {
    const { guard, at } = make();
    expect(guard.allow(7)).toBe(true);
    at(10_400);
    expect(guard.allow(7)).toBe(false);
    at(10_500);
    expect(guard.allow(7)).toBe(true);
  });
  it('a different guid always runs, however fast', () => {
    const { guard } = make();
    expect(guard.allow(1)).toBe(true);
    expect(guard.allow(2)).toBe(true);
    expect(guard.allow(3)).toBe(true);
    expect(guard.allow(1)).toBe(false);
  });
  it('A, B, A inside the window: the second A is still blocked', () => {
    const { guard } = make();
    expect(guard.allow(1)).toBe(true);
    expect(guard.allow(2)).toBe(true);
    expect(guard.allow(1)).toBe(false);
  });
  it('mayRepeat lets the same guid through inside the window', () => {
    const { guard } = make();
    expect(guard.allow(9, true)).toBe(true);
    expect(guard.allow(9, true)).toBe(true);
    expect(guard.allow(9, false)).toBe(false);
  });
  it('no guid always runs', () => {
    const { guard } = make();
    expect(guard.allow(undefined)).toBe(true);
    expect(guard.allow(undefined)).toBe(true);
    expect(guard.allow(0)).toBe(true);
  });
  it('reset forgets everything', () => {
    const { guard } = make();
    guard.allow(5);
    guard.reset();
    expect(guard.allow(5)).toBe(true);
  });
});
