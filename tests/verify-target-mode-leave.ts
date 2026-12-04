/**
 * BUG.use-target-no-cancel - end of retail: a left or right press ends an armed target mode once the
 * press has run (ClientUISystem::OnAction 7 / 8 set m_bLeaveTargetMode, UseTime ends the mode).
 * Drives installTargetModeLeave on a happy-dom document (Node's own EventTarget ignores the capture
 * flag on removeEventListener): a click-driven consumer (the toolbar /
 * paperdoll / fellow-row targets) must still find the mode armed, and a right release must not.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { installTargetModeLeave } from '../packages/renderer/src/input/TargetModeLeave.js';
import { loadDomWindow } from './_harness/dom.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let W: any;
beforeAll(async () => { W = await loadDomWindow(); });

function mouse(type: string, button = 0): Event {
  return new W.MouseEvent(type, { button }) as Event;
}

function rig(initial: string | null) {
  // A fresh window per rig, so no listener carries over between cases.
  const win = new W.constructor({ innerWidth: 1024, innerHeight: 768 });
  const doc = win.document;
  const state = { key: initial as string | null, leaves: 0 };
  const uninstall = installTargetModeLeave(doc, win, {
    armedKey: () => state.key,
    leave: () => { state.leaves++; state.key = null; },
  });
  return { doc, win, state, uninstall };
}

describe('installTargetModeLeave', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('a right press with "use the salvage on..." armed ends the mode before the right release runs', () => {
    const { doc, state } = rig('t:0x80000123');
    doc.dispatchEvent(mouse('mousedown', 2));
    expect(state.leaves).toBe(0); // the press's own handlers run first
    vi.advanceTimersByTime(0);
    expect(state.leaves).toBe(1);
    // WorldRightClick's mouseup select now finds nothing pending to use.
    let usedOnRelease = false;
    doc.addEventListener('mouseup', () => { if (state.key !== null) usedOnRelease = true; });
    doc.dispatchEvent(mouse('mouseup', 2));
    expect(usedOnRelease).toBe(false);
  });

  it('a left press held long before its release keeps the mode for a click-driven target', () => {
    const { doc, state } = rig('t:0x80000123');
    let consumed: string | null = null;
    doc.addEventListener('click', () => { consumed = state.key; state.key = null; }); // e.g. a kit dropped on a toolbar slot
    doc.dispatchEvent(mouse('mousedown', 0));
    vi.advanceTimersByTime(150); // the button is still down
    expect(state.key).toBe('t:0x80000123');
    doc.dispatchEvent(mouse('mouseup', 0));
    doc.dispatchEvent(mouse('click', 0));
    vi.advanceTimersByTime(0);
    expect(consumed).toBe('t:0x80000123');
    expect(state.leaves).toBe(0);
  });

  it('a left press on nothing (a miss) ends the mode after its release', () => {
    const { doc, state } = rig('t:0x80000123');
    doc.dispatchEvent(mouse('mousedown', 0));
    vi.advanceTimersByTime(50);
    expect(state.leaves).toBe(0);
    doc.dispatchEvent(mouse('mouseup', 0));
    vi.advanceTimersByTime(0);
    expect(state.leaves).toBe(1);
  });

  it('a left press that becomes a drag (no mouseup) still ends on dragend, and on window blur', () => {
    const a = rig('m:use');
    a.doc.dispatchEvent(mouse('mousedown', 0));
    a.doc.dispatchEvent(mouse('dragend', 0));
    vi.advanceTimersByTime(0);
    expect(a.state.leaves).toBe(1);
    const b = rig('m:examine');
    b.doc.dispatchEvent(mouse('mousedown', 0));
    b.win.dispatchEvent(new W.Event('blur'));
    vi.advanceTimersByTime(0);
    expect(b.state.leaves).toBe(1);
  });

  it('a focused chat input blurring under the press does not end the mode before the click', () => {
    const { doc, state } = rig('t:0x80000123');
    const input = doc.createElement('input');
    doc.body.appendChild(input);
    input.focus();
    let consumed: string | null = null;
    doc.addEventListener('click', () => { consumed = state.key; state.key = null; });
    doc.dispatchEvent(mouse('mousedown', 0));
    input.blur(); // the browser's default action for the press
    vi.advanceTimersByTime(150);
    doc.dispatchEvent(mouse('mouseup', 0));
    doc.dispatchEvent(mouse('click', 0));
    vi.advanceTimersByTime(0);
    expect(consumed).toBe('t:0x80000123');
    expect(state.leaves).toBe(0);
  });

  it('a mode the press itself armed survives; one release ends one press only', () => {
    const { doc, state } = rig('m:examine');
    doc.dispatchEvent(mouse('mousedown', 0));
    state.key = 't:0x80000456'; // re-armed during the press
    doc.dispatchEvent(mouse('mouseup', 0));
    doc.dispatchEvent(mouse('mouseup', 0));
    vi.advanceTimersByTime(0);
    expect(state.leaves).toBe(0);
    expect(state.key).toBe('t:0x80000456');
  });

  it('nothing armed, a middle press, or after uninstall: nothing ends', () => {
    const none = rig(null);
    none.doc.dispatchEvent(mouse('mousedown', 0));
    none.doc.dispatchEvent(mouse('mouseup', 0));
    vi.advanceTimersByTime(0);
    expect(none.state.leaves).toBe(0);
    const mid = rig('m:use');
    mid.doc.dispatchEvent(mouse('mousedown', 1));
    mid.doc.dispatchEvent(mouse('mouseup', 1));
    vi.advanceTimersByTime(0);
    expect(mid.state.leaves).toBe(0);
    const off = rig('m:use');
    off.uninstall();
    off.doc.dispatchEvent(mouse('mousedown', 2));
    vi.advanceTimersByTime(0);
    expect(off.state.leaves).toBe(0);
  });
});
