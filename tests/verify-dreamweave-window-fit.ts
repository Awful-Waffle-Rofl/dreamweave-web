/**
 * DreamWeave: every window fits the browser (95% of its height, 100% of its width, and the room at a docked edge),
 * and the stored size is kept for a bigger one. Real GameUI; the assess window is also driven with the real
 * LayoutRenderer when the game files are present.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { fitSize, playerGeometry, MAX_HEIGHT_SHARE } from '../packages/renderer/src/dreamweave/ui/snap/fitWindow.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { EXAMINATION_WINDOW } from '../packages/renderer/src/ui/examine/ExaminationWindow.js';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { parseMasterProperty, setMasterPropertyTypes } from '../packages/dat-parser/src/file-types/LayoutDesc.js';
import {
  mountLayout, desktopBlob, rectOf, EXAMINE_CORNER, PANELS_BOTTOM_BAR, type LayoutFixture,
} from './_harness/windowLayout.js';

const E = EXAMINATION_WINDOW;

describe('fitSize', () => {
  const screen = { w: 1500, h: 800 };
  it('limits the width to the screen and the height to 95% of it', () => {
    expect(MAX_HEIGHT_SHARE).toBe(0.95);
    expect(fitSize({ w: 3000, h: 1000 }, screen)).toEqual({ w: 1500, h: 760 });
    expect(fitSize({ w: 310, h: 500 }, screen)).toEqual({ w: 310, h: 500 });
  });
  it('limits the height to the room at the docked edge', () => {
    expect(fitSize({ h: 1000 }, screen, { bottom: 700 })).toEqual({ h: 700 });
    expect(fitSize({ h: 1000 }, screen, { top: 150 })).toEqual({ h: 650 });
    expect(fitSize({ h: 1000 }, screen, { bottom: 800 })).toEqual({ h: 760 });
  });
  it('a side that is missing stays missing', () => {
    expect(fitSize({}, screen)).toEqual({});
    expect(fitSize({ w: 10 }, screen)).toEqual({ w: 10 });
  });
});

describe('playerGeometry', () => {
  const before = { x: 10, y: 20, w: 310, h: 760 };
  const stored = { x: 10, y: 20, w: 310, h: 1000 };
  it('a move writes the place alone', () => {
    expect(playerGeometry('move', before, { x: 50, y: 20, w: 310, h: 760 }, stored)).toEqual({ x: 50, y: 20 });
  });
  it('a resize writes only what it changed and what nothing was stored for', () => {
    expect(playerGeometry('resize', before, { ...before, w: 320 }, stored)).toEqual({ w: 320 });
    expect(playerGeometry('resize', before, { ...before, h: 700 }, { x: 10 })).toEqual({ y: 20, w: 310, h: 700 });
    expect(playerGeometry('resize', before, { ...before }, {})).toEqual({});
  });
});

describe('DreamWeave window fit (real GameUI)', () => {
  let H: LayoutFixture;
  afterEach(() => { H.teardown(); resetEdition(); });

  const store = (id: number, w: Record<string, unknown>): void => H.ui.setServerChatWindowOptions(desktopBlob([[id, w]]));

  it('a stored 310x1000 panels window draws 760 high on a 800 screen, its bottom on screen', async () => {
    H = await mountLayout({ w: 1500, h: 800 });
    store(9, { x: 1100, y: 200, w: 310, h: 1000 });
    const r = rectOf(H.openPanels());
    expect(r.h).toBe(760);
    expect(r.y + r.h).toBeLessThanOrEqual(800);
  });

  it('a growing browser draws the stored height again, and shrinking fits it again', async () => {
    H = await mountLayout({ w: 1500, h: 800 });
    store(9, { x: 1100, y: 0, w: 310, h: 1000 });
    H.openPanels();
    H.resizeScreen(1500, 1200);
    expect(rectOf(H.ui.vitaePanel).h).toBe(1000);
    H.resizeScreen(1500, 800);
    expect(rectOf(H.ui.vitaePanel).h).toBe(760);
    expect(H.ui.storedFloatyWindowGeometry(9).h).toBe(1000);
  });

  it('docked above a toolbar at the bottom it draws 700 high with its bottom on the toolbar', async () => {
    H = await mountLayout({ w: 1500, h: 800 });
    store(9, { x: 1100, y: 0, w: 310, h: 1000 });
    H.toolbar();
    const wiring = H.wire();
    wiring.controller.onLayoutLoaded('{"v":1,"windows":{"9":{"to":"10","edge":"top","align":"right"},"10":{"h":"right","v":"bottom","dx":0,"dy":0}}}');
    const r = rectOf(H.openPanels());
    expect(r.h).toBe(700);
    expect(r.y + r.h).toBe(700);
    wiring.teardown();
  });

  it('a room smaller than the window minimum leaves it at its minimum of 372', async () => {
    H = await mountLayout({ w: 1500, h: 600 });
    store(9, { x: 1100, y: 0, w: 310, h: 1000 });
    expect(rectOf(H.openPanels()).h).toBe(570);
    H.toolbar();
    const wiring = H.wire();
    // The toolbar 400 above the bottom leaves 100 px over it.
    wiring.controller.onLayoutLoaded('{"v":1,"windows":{"9":{"to":"10","edge":"top","align":"right"},"10":{"h":"right","v":"bottom","dx":0,"dy":400}}}');
    expect(rectOf(H.openPanels()).h).toBe(372);
    wiring.teardown();
  });

  it('a drag of the bottom edge cannot pass 760', async () => {
    H = await mountLayout({ w: 1500, h: 800 });
    store(9, { x: 1100, y: 0, w: 310, h: 500 });
    const panels = H.openPanels();
    const frame = H.ui.panelsWindowFrameHandle;
    H.drag(frame.elements.get(PANELS_BOTTOM_BAR), 0, 900);
    expect(rectOf(panels).h).toBe(760);
  });

  it('stored oversize assess, main chat, floaty chat and combat windows all fit; growing returns them', async () => {
    H = await mountLayout({ w: 1500, h: 800 });
    const chat = H.win.document.createElement('div');
    Object.assign(chat.style, { position: 'absolute', left: '0px', top: '700px', width: '410px', height: '100px' });
    H.ui.hudContainer.appendChild(chat);
    H.ui.chatContainer = chat;
    H.ui.chatTabsFlag = false;
    H.ui.setServerChatWindowOptions(desktopBlob([
      [7, { x: 0, y: 0, w: 2000, h: 2000 }],
      [8, { x: 0, y: 0, w: 2000, h: 2000 }],
      [2, { x: 0, y: 0, w: 1024, h: 928, visible: true }],
      [15, { x: 0, y: 0, w: 3000, h: 90 }],
    ]));
    H.ui.renderFloatyChatWindows();
    const floaty = H.ui.floatyChatInstances[0].panelEl;
    const examine = H.examine();
    const combat = H.ui.mountCombatWindow(null).wrapper;
    expect(rectOf(examine)).toMatchObject({ w: 1500, h: 760 });
    expect(rectOf(chat)).toMatchObject({ w: 1500, h: 760 });
    expect(rectOf(floaty)).toMatchObject({ w: 1024, h: 760 });
    expect(rectOf(combat)).toMatchObject({ w: 1500, h: 90 });
    H.resizeScreen(2560, 1440);
    expect(rectOf(H.ui.examinePanel)).toMatchObject({ w: 2000, h: 1368 });
    expect(rectOf(chat)).toMatchObject({ w: 2000, h: 1368 });
    expect(rectOf(floaty)).toMatchObject({ w: 1024, h: 928 });
  });

  it('the webac edition draws the stored size as before', async () => {
    H = await mountLayout({ w: 1500, h: 800 });
    setEdition({ edition: 'webac', features: { automation: false } });
    store(9, { x: 1100, y: 0, w: 310, h: 1000 });
    expect(rectOf(H.openPanels()).h).toBe(1000);
  });

  describe('assess window stored 510x700', () => {
    const open = async (screen: { w: number; h: number }): Promise<HTMLElement> => {
      H = await mountLayout(screen);
      store(E.windowId, { x: 100, y: 10, w: 510, h: 700 });
      return H.examine();
    };
    const stored = (): { w?: number; h?: number } => H.ui.storedFloatyWindowGeometry(E.windowId);

    it('a 1 px press on the title keeps 510x700', async () => {
      const el = await open({ w: 1600, h: 900 });
      H.drag(H.ui.examinePanelHandle.elements.get(E.title), 1, 0);
      expect(rectOf(el).x).toBe(101);
      expect(stored()).toMatchObject({ w: 510, h: 700 });
    });

    it('a 1 px drag of the corner gives 511x700', async () => {
      const el = await open({ w: 1600, h: 900 });
      H.drag(H.ui.examinePanelHandle.elements.get(EXAMINE_CORNER), 1, 0);
      expect(rectOf(el)).toMatchObject({ w: 511, h: 700 });
      expect(stored()).toMatchObject({ w: 511, h: 700 });
    });

    it('in a browser too small for it, a move and a corner drag leave the stored height alone', async () => {
      const el = await open({ w: 1000, h: 650 });
      expect(rectOf(el)).toMatchObject({ w: 510, h: 617 });
      H.drag(H.ui.examinePanelHandle.elements.get(E.title), 20, 0);
      expect(stored()).toMatchObject({ x: 120, w: 510, h: 700 });
      H.drag(H.ui.examinePanelHandle.elements.get(EXAMINE_CORNER), 1, 0);
      expect(stored()).toMatchObject({ w: 511, h: 700 });
    });
  });
});

const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);
const DAT_DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent',
  'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

describe.skipIf(!hasDats)('assess window size (real LayoutRenderer over the DATs)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any; let win: any;

  beforeAll(async () => {
    win = await loadDomWindow({ innerWidth: 1600, innerHeight: 900 });
    installDomGlobals(win, DAT_DOM_GLOBALS as never, saved, 'animationFrame');
    win.localStorage.clear();
    const portalDb = openDat(DAT_PATHS.portal);
    const langDb = openDat(DAT_PATHS.local);
    setMasterPropertyTypes(parseMasterProperty(portalDb.getReader(0x39000001)));
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { UITextureLoader } = await import('../packages/renderer/src/ui/UITextureLoader.js');
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    const layoutRenderer = new LayoutRenderer(langDb, new UITextureLoader(new TextureManager(portalDb)));
    layoutRenderer.getTextureDataURLWithAlpha = () => null;
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    ui = new GameUI(container, {}, portalDb, undefined, undefined, undefined, null, layoutRenderer);
    ui.setChatHistoryScope('acct', 'FitterDat');
    ui.showGame();
  });
  afterAll(() => { restoreDomGlobals(DAT_DOM_GLOBALS as never, saved); });

  const drag = (el: HTMLElement, dx: number, dy: number): void => {
    const at = (type: string, x: number, y: number) => new win.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
    el.dispatchEvent(at('mousedown', 500, 500));
    win.document.dispatchEvent(at('mousemove', 500 + dx, 500 + dy));
    win.document.dispatchEvent(at('mouseup', 500 + dx, 500 + dy));
  };

  it('a title press keeps the stored size and a 1 px corner drag starts from it, never from 310x400', () => {
    ui.persistFloatyWindowGeometry(E.windowId, { x: 100, y: 10, w: 510, h: 700 });
    ui.showExaminationWindow({
      guid: 0x800009e4, title: 'Apple', page: 'item',
      item: { value: '', burden: '', runs: [], text: '', paragraphs: [], lines: [{ text: 'Value: 7', color: 0 }] },
      inscription: { visible: false, text: '', signature: '' },
    });
    drag(ui.examinePanelHandle.elements.get(E.title), 1, 0);
    expect(ui.storedFloatyWindowGeometry(E.windowId)).toMatchObject({ w: 510, h: 700 });
    drag(ui.examinePanelHandle.elements.get(EXAMINE_CORNER), 1, 0);
    const got = ui.storedFloatyWindowGeometry(E.windowId);
    expect([[511, 700], [510, 699]]).toContainEqual([got.w, got.h]);
  });
});
