/**
 * DreamWeave: a maximized main chat window is still maximized after a logout. Retail keeps m_Maximized for the session
 * only and saves the grown size as the window's size, so the next click grew the window a second time.
 * The real GameUI HUD; a login is setChatHistoryScope + a HUD build + the server's window options, as in main.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import {
  MAIN_CHAT_MAXIMIZE_STATE_MAXIMIZED, MAIN_CHAT_MAXIMIZE_STATE_NORMAL, MAIN_CHAT_WINDOW, MAIN_CHAT_WINDOW_ID,
} from '../packages/renderer/src/ui/FloatyChatModel.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('a maximized main chat window survives a logout', () => {
  let H: GameUIFixture;
  let boxStates: number[];
  const TOP_LEFT_GRIP = 0x1000069b;
  const MOVE_BAR = 0x1000069c;
  const NORMAL = { x: 20, y: 700, w: 500, h: 150 };

  beforeEach(async () => {
    H = await mountGameUI({ size: { innerWidth: 1280, innerHeight: 900 }, callbacks: { onSaveChatWindowOptions: () => {} } });
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    boxStates = [];
    // The DAT facts the drag wiring reads: the window's size bounds its move bar (type 2) and its top-left grip (type 9, p43 left + p45 top).
    const chatDescs = new Map<number, any>([
      [MAIN_CHAT_WINDOW.rootElementId, { type: 0x10000050, media: [], states: new Map(), properties: new Map([[63, { valueInt: 300 }], [62, { valueInt: 100 }], [61, { valueInt: 2000 }], [60, { valueInt: 2000 }]]) }],
      [MOVE_BAR, { type: 2, media: [], states: new Map(), properties: new Map() }],
      [TOP_LEFT_GRIP, { type: 9, media: [], states: new Map(), properties: new Map([[43, { valueBool: true }], [45, { valueBool: true }]]) }],
    ]);
    const make = (id: number, parent: HTMLElement) => {
      const root = H.win.document.createElement('div') as any;
      parent.appendChild(root);
      const els = new Map<number, any>();
      const get = (id: number) => { let e = els.get(id); if (!e) { e = H.win.document.createElement('div'); root.appendChild(e); els.set(id, e); } return e; };
      return {
        root, elements: { get, set: () => {} }, ...(id === MAIN_CHAT_WINDOW.layoutId ? { descs: chatDescs } : {}),
        setState: (id: number, state: number) => { if (id === MAIN_CHAT_WINDOW.maximizeButtonId) boxStates.push(state); },
        resizeSubtree: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setFill: () => {},
        setPalette: () => {}, setTexture: () => {}, onClick: () => {},
        setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
        close: () => { root.remove(); }, destroy: () => { root.remove(); },
      };
    };
    H.ui.optionsSettings.lockUI = false;
    H.ui.getTexURL = () => null;
    H.ui.layoutRenderer = { render: make, renderPanel: make, getTextureDataURLWithAlpha: () => null };
  });
  afterEach(() => {
    H.teardown();
    resetEdition();
  });

  const login = (chatWindow: Record<string, unknown>, character = 'A'): void => {
    H.ui.setChatHistoryScope('acct', character);
    H.ui.showGame();
    H.ui.setServerChatWindowOptions({ chatWindows: new Map([[MAIN_CHAT_WINDOW_ID, { ...chatWindow }]]) });
  };
  /** What the server holds for the main chat window after this session's save. */
  const saved = (): Record<string, unknown> => H.ui.buildChatWindowOptionsData().chatWindows.get(MAIN_CHAT_WINDOW_ID);
  const clickBox = (): void => H.ui.chatHandle.elements.get(MAIN_CHAT_WINDOW.maximizeButtonId).click();
  const rect = () => H.ui.mainChatRect();
  const drag = (elementId: number, dy: number): void => {
    const mouse = (target: EventTarget, type: string, y: number) =>
      target.dispatchEvent(new H.win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 100, clientY: y }));
    mouse(H.ui.chatHandle.elements.get(elementId), 'mousedown', 100);
    mouse(H.win.document, 'mousemove', 100 + dy);
    mouse(H.win.document, 'mouseup', 100 + dy);
  };

  it('comes back maximized, and the next click restores the size from before it was maximized', () => {
    login(NORMAL);
    clickBox();
    const grown = rect();
    expect(grown.h).toBe(NORMAL.h + 450);
    login(saved());
    expect(rect()).toEqual(grown);
    expect(H.ui.isMainChatMaximized()).toBe(true);
    expect(boxStates.at(-1)).toBe(MAIN_CHAT_MAXIMIZE_STATE_MAXIMIZED);
    clickBox();
    expect(rect()).toEqual(NORMAL);
    expect(boxStates.at(-1)).toBe(MAIN_CHAT_MAXIMIZE_STATE_NORMAL);
    login(saved());
    expect([rect(), H.ui.isMainChatMaximized()]).toEqual([NORMAL, false]);
  });

  it('a maximized window whose height the player then dragged is still maximized', () => {
    login(NORMAL);
    clickBox();
    drag(TOP_LEFT_GRIP, 80);
    expect(rect().h).toBe(520);
    login(saved());
    expect([rect().h, H.ui.isMainChatMaximized()]).toEqual([520, true]);
    clickBox();
    expect(rect()).toEqual(NORMAL);
  });

  it('a save of its position alone (a move) keeps the flag', () => {
    login(NORMAL);
    clickBox();
    const grown = rect();
    drag(MOVE_BAR, -50);
    login(saved());
    expect(rect()).toEqual({ ...grown, y: grown.y - 50 });
    expect(H.ui.isMainChatMaximized()).toBe(true);
    clickBox();
    expect(rect()).toEqual(NORMAL);
  });

  it('a size set somewhere else since then counts as the normal size', () => {
    login(NORMAL);
    clickBox();
    const elsewhere = { x: 40, y: 500, w: 500, h: 300 };
    // Another browser's size arrives in the web layout record; the desktop layout's is no longer read.
    H.ui.webRects.replaceAll(new Map([[MAIN_CHAT_WINDOW_ID, elsewhere]]));
    login(NORMAL);
    expect([rect(), H.ui.isMainChatMaximized()]).toEqual([elsewhere, false]);
  });

  it('belongs to one character', () => {
    login(NORMAL);
    clickBox();
    const grown = saved();
    login(grown, 'B');
    expect(H.ui.isMainChatMaximized()).toBe(false);
  });

  it('restores onto the screen when the browser window is smaller than it was', () => {
    login(NORMAL);
    clickBox();
    const grown = saved();
    H.ui.hudLogicalHeight = () => 700;
    login(grown);
    expect(H.ui.isMainChatMaximized()).toBe(true);
    clickBox();
    expect(rect()).toEqual({ ...NORMAL, y: 700 - NORMAL.h });
  });

  it('the window layout reset forgets it, also when the maximized window had the default height', () => {
    login(NORMAL);
    clickBox();
    drag(TOP_LEFT_GRIP, 600); // down to the minimum height, which is the default one
    expect([rect().h, H.ui.isMainChatMaximized()]).toEqual([MAIN_CHAT_WINDOW.height, true]);
    H.ui.webRects.replaceAll(new Map()); // as the reset does before it resets the sizes
    H.ui.resetSnapWindowSizes([MAIN_CHAT_WINDOW_ID]);
    // The same height is stored again (a later resize to it): only a kept record would maximize it.
    H.ui.webRects.patch(MAIN_CHAT_WINDOW_ID, { w: rect().w, h: MAIN_CHAT_WINDOW.height });
    login(saved());
    expect([rect().h, H.ui.isMainChatMaximized()]).toEqual([MAIN_CHAT_WINDOW.height, false]);
  });

  it('outside the DreamWeave edition retail stands: the flag is not kept', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    login(NORMAL);
    clickBox();
    login(saved());
    expect([rect().h, H.ui.isMainChatMaximized()]).toEqual([NORMAL.h + 450, false]);
  });
});
