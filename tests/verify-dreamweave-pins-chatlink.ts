/**
 * DreamWeave world pins: the chat coordinate entry point. A click on a coordinate link opens the add-pin popover anchored to
 * the link's box; the link's hover cursor is the pin cursor while pins are on, re-read on every mouse move, so turning pins
 * off while the pointer rests on a link reverts the cursor on the next move and the click does nothing. The popover host is a
 * spy, so each test reads the anchor and place the click asked for.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchChatCoordClick, installChatLinkListeners, setChatCoordClickHandler, setChatCoordCursor, setChatLinkRects, type ChatCoordClick } from '../packages/renderer/src/dreamweave/ui/chatLinkClicks.js';
import { chatCoordPinCursor, installChatPinLinks, openChatCoordPopover, teardownPinEntryPoints } from '../packages/renderer/src/dreamweave/pins/pinChatLink.ts';
import * as pinPopover from '../packages/renderer/src/dreamweave/pins/PinPopover.ts';
import { PIN_CURSOR } from '../packages/renderer/src/dreamweave/pins/pinCursor.ts';
import { loadDomWindow } from './_harness/dom.js';

vi.mock('../packages/renderer/src/dreamweave/pins/PinPopover.ts', async (orig) => ({ ...(await orig<typeof import('../packages/renderer/src/dreamweave/pins/PinPopover.ts')>()), openPinPopover: vi.fn() }));
const open = vi.mocked(pinPopover.openPinPopover);

const click = (over: Partial<ChatCoordClick> = {}): ChatCoordClick => ({
  value: '12.3N, 45.6E', coords: { ns: 12.3, ew: 45.6 }, modifiers: { shift: false, ctrl: false, alt: false, meta: false },
  clientX: 30, clientY: 12, rect: { left: 10, top: 4, width: 90, height: 14 }, ...over,
});

afterEach(() => {
  open.mockClear();
  setChatCoordClickHandler(null);
  setChatCoordCursor(null);
});

describe('chat coordinate click', () => {
  it('coordClick_opensPopover_anchoredToRect_withValueLabel', () => {
    openChatCoordPopover(click(), () => true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ left: 10, top: 4, width: 90, height: 14 }, { northSouth: 12.3, eastWest: 45.6, label: '12.3N, 45.6E' });
  });
  it('coordClick_southWest_signsKept', () => {
    openChatCoordPopover(click({ value: '5.5S, 7.5W', coords: { ns: -5.5, ew: -7.5 } }), () => true);
    expect(open.mock.calls[0][1]).toMatchObject({ northSouth: -5.5, eastWest: -7.5, label: '5.5S, 7.5W' });
  });
  it('coordClick_unparsed_noPopover', () => {
    openChatCoordPopover(click({ coords: null }), () => true);
    expect(open).not.toHaveBeenCalled();
  });
  it('coordClick_pinsOff_noPopover', () => {
    openChatCoordPopover(click(), () => false);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('chat coordinate cursor', () => {
  async function rig() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow();
    const doc = win.document as Document;
    const log = doc.createElement('div');
    const canvas = doc.createElement('canvas');
    canvas.width = 200; canvas.height = 20;
    log.appendChild(canvas);
    doc.body.appendChild(log);
    setChatLinkRects(canvas, [{ x: 0, y: 0, w: 100, h: 20, link: { kind: 'coords', start: 0, length: 12, value: '12.3N, 45.6E' } }]);
    installChatLinkListeners(log);
    const move = (x: number) => canvas.dispatchEvent(new win.MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: 5 }));
    const clickAt = (x: number) => canvas.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: x, clientY: 5 }));
    return { log, move, clickAt };
  }

  it('chatCoordCursor_isPinCursor_whenEnabled', async () => {
    const { log, move } = await rig();
    setChatCoordCursor(chatCoordPinCursor(() => true));
    move(10);
    expect(log.style.cursor).toBe(PIN_CURSOR);
  });
  it('chatCoordCursor_default_isPointer', async () => {
    const { log, move } = await rig();
    move(10);
    expect(log.style.cursor).toBe('pointer');
  });
  it('chatCoordCursor_pinsOff_staysPointer', async () => {
    const { log, move } = await rig();
    setChatCoordCursor(chatCoordPinCursor(() => false));
    move(10);
    expect(log.style.cursor).toBe('pointer');
  });
  it('chatCoordCursor_notOverLink_restored', async () => {
    const { log, move } = await rig();
    setChatCoordCursor(chatCoordPinCursor(() => true));
    move(10);
    move(150);
    expect(log.style.cursor).toBe('');
  });
  it('pinsOffWhileOverLink_cursorRevertsOnNextMove_andClickDoesNothing', async () => {
    const { log, move, clickAt } = await rig();
    let on = true;
    setChatCoordCursor(chatCoordPinCursor(() => on));
    setChatCoordClickHandler((c) => openChatCoordPopover(c, () => on));
    move(10);
    expect(log.style.cursor).toBe(PIN_CURSOR);
    on = false;
    move(12);
    expect(log.style.cursor).toBe('pointer');
    clickAt(12);
    expect(open).not.toHaveBeenCalled();
    on = true;
    move(14);
    expect(log.style.cursor).toBe(PIN_CURSOR);
    clickAt(14);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('the chat links across a world teardown', () => {
  it('chatLinks_stillOpenPopover_afterTeardown', () => {
    let on = true;
    installChatPinLinks(() => on);
    dispatchChatCoordClick(click());
    expect(open).toHaveBeenCalledTimes(1);
    teardownPinEntryPoints(); // a logout, a character switch or a resume: the install is a one-shot at page load
    dispatchChatCoordClick(click());
    expect(open).toHaveBeenCalledTimes(2);
    on = false;
    dispatchChatCoordClick(click());
    expect(open).toHaveBeenCalledTimes(2);
  });
  it('chatLinks_cursorStillPin_afterTeardown', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow();
    const doc = win.document as Document;
    const log = doc.createElement('div');
    const canvas = doc.createElement('canvas');
    canvas.width = 200; canvas.height = 20;
    log.appendChild(canvas);
    doc.body.appendChild(log);
    setChatLinkRects(canvas, [{ x: 0, y: 0, w: 100, h: 20, link: { kind: 'coords', start: 0, length: 12, value: '12.3N, 45.6E' } }]);
    installChatLinkListeners(log);
    installChatPinLinks(() => true);
    teardownPinEntryPoints();
    canvas.dispatchEvent(new win.MouseEvent('mousemove', { bubbles: true, clientX: 10, clientY: 5 }));
    expect(log.style.cursor).toBe(PIN_CURSOR);
  });
});
