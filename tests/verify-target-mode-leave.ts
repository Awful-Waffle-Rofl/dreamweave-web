import { describe, it, expect } from 'vitest';
import { TargetModeLeave } from '../packages/renderer/src/input/TargetModeLeave.js';

/** BUG.use-target-no-cancel - ClientUISystem::OnAction 7 / 8 + UseTime: a left / right press ends an armed mode after it runs. */
function harness(initial: string | null) {
  let key: string | null = initial;
  const queued: Array<() => void> = [];
  let leaves = 0;
  const leave = new TargetModeLeave({
    armedKey: () => key,
    leave: () => { leaves++; key = null; },
    defer: (fn) => { queued.push(fn); },
  });
  return {
    press: (button: number) => leave.onPress(button),
    set: (k: string | null) => { key = k; },
    flush: () => { while (queued.length) queued.shift()!(); },
    get leaves() { return leaves; },
    get key() { return key; },
    get queued() { return queued.length; },
  };
}

describe('TargetModeLeave', () => {
  it('a right press with "use the salvage on..." armed ends the mode once the press has run', () => {
    const h = harness('t:0x80000123');
    h.press(2);
    expect(h.leaves).toBe(0); // not before the press's own handlers
    h.flush();
    expect(h.leaves).toBe(1);
    expect(h.key).toBeNull();
  });

  it('a left press on nothing (a miss) ends the mode', () => {
    const h = harness('t:0x80000123');
    h.press(0);
    h.flush();
    expect(h.leaves).toBe(1);
  });

  it('a left press that ran the mode on a target leaves nothing to end', () => {
    const h = harness('t:0x80000123');
    h.press(0);
    h.set(null); // the press consumed the pending use (UseWithTarget sent)
    h.flush();
    expect(h.leaves).toBe(0);
  });

  it('a mode the press itself re-armed survives (SetTargetMode clears m_bLeaveTargetMode)', () => {
    const h = harness('m:examine');
    h.press(0);
    h.set('t:0x80000456');
    h.flush();
    expect(h.leaves).toBe(0);
    expect(h.key).toBe('t:0x80000456');
  });

  it('nothing armed, or a middle / other button: no leave is scheduled', () => {
    const none = harness(null);
    none.press(0); none.press(2);
    expect(none.queued).toBe(0);
    const mid = harness('m:use');
    mid.press(1); mid.press(3);
    expect(mid.queued).toBe(0);
    mid.flush();
    expect(mid.leaves).toBe(0);
  });
});
