/**
 * DreamWeave: after any drop, resize, maximize, open, close or browser resize every window is on screen and a docked
 * one is at its dock, whether or not it was shown when the layout arrived. Real GameUI, controller and page panels.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { EXAMINATION_WINDOW } from '../packages/renderer/src/ui/examine/ExaminationWindow.js';
import { saveFloatyWindowState, loadFloatyWindowStates } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { FLOATY_TITLE_BAR_ID } from '../packages/renderer/src/ui/FloatyChatModel.js';
import { QuestsPinsPanel, QP_DEFAULT_SIZE } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { QuestLogPanel, QUEST_LOG_DEFAULT_SIZE } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { PinsWindow, PINS_WINDOW_DEFAULT_SIZE } from '../packages/renderer/src/dreamweave/pins/PinsWindow.js';
import { DEFAULT_QP_UI, QP_HEIGHT_REV } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { createDragHolds } from '../packages/renderer/src/dreamweave/ui/snap/dragHold.js';
import type { WindowSnapWiring } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import {
  mountLayout, desktopBlob, rectOf, PANELS_TITLE_BAR, PANELS_BOTTOM_BAR, CHAT_CORNER, EXAMINE_CORNER, type LayoutFixture,
} from './_harness/windowLayout.js';
import { qpDeps } from './_harness/questsPins.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const SCOPE = 'acct:Fitter';
const QP = 21, LOG = 22, PINS = 23;
const CORNER_DOCK = { h: 'right', v: 'bottom', dx: 0, dy: 0 };
/** A record with these docks and rects; 21 and 23 are named so that no late default is added for them. */
const record = (windows: Record<number, unknown>, rects: Record<number, unknown>): string => JSON.stringify({
  v: 2, windows: { 21: { h: 'left', v: 'top', dx: 8, dy: 84 }, 23: { to: '14', edge: 'bottom', align: 'right' }, ...windows }, rects,
});
const ON_TOOLBAR = { to: '10', edge: 'top', align: 'right' };
const TOOLBAR_DOCK = { h: 'right', v: 'bottom', dx: 0, dy: 0 };

let H: LayoutFixture;
let wirings: WindowSnapWiring[] = [];
afterEach(() => {
  for (const w of wirings) w.teardown();
  wirings = [];
  vi.useRealTimers();
  H.teardown();
  resetEdition();
});

async function mount(w = 1500, h = 800): Promise<void> {
  H = await mountLayout({ w, h });
  vi.useFakeTimers();
}

function login(blob: Any = desktopBlob([])): { wiring: WindowSnapWiring; reply(json: string | null, version?: number): void } {
  const s = H.login();
  wirings.push(s.wiring);
  H.ui.setServerChatWindowOptions(blob);
  H.ui.renderFloatyChatWindows();
  return s;
}

const settle = (): void => { vi.advanceTimersByTime(10_000); };
const saves = (): Any[] => { settle(); return H.saves(); };
const chat = (): Any => H.ui.floatyChatInstances.find((i: Any) => i.def.index === 1);
const part = (id: number): HTMLElement => chat().panelEl.querySelector(`[data-desc-id="${id}"]`);
const onScreen = (r: { x: number; y: number; w: number; h: number }): void => {
  expect(r.x).toBeGreaterThanOrEqual(0);
  expect(r.y).toBeGreaterThanOrEqual(0);
  expect(r.x + r.w).toBeLessThanOrEqual(H.win.innerWidth);
  expect(r.y + r.h).toBeLessThanOrEqual(H.win.innerHeight);
};
const corner = (r: { x: number; y: number; w: number; h: number }): [number, number] => [r.x + r.w, r.y + r.h];

describe('F1: a window that grows back after leaving its dock stays on screen', () => {
  const dockedChat = async (): Promise<void> => {
    await mount();
    H.toolbar();
    const s = login();
    s.reply(record({ 2: ON_TOOLBAR, 10: TOOLBAR_DOCK }, { 2: { x: 0, y: 0, w: 400, h: 900, open: true } }));
    expect(rectOf(chat().panelEl).h).toBe(700);
  };

  it('dragged off the toolbar and dropped at y 60', async () => {
    await dockedChat();
    const r = rectOf(chat().panelEl);
    H.drag(part(FLOATY_TITLE_BAR_ID), 500 - r.x, 60 - r.y);
    const after = rectOf(chat().panelEl);
    expect(after.h).toBe(760);
    onScreen(after);
  });

  it('its height limit follows the dock while it is held there', async () => {
    await dockedChat();
    H.drag(part(CHAT_CORNER), 0, 400);
    expect(rectOf(chat().panelEl).h).toBe(700);
  });

  it('an undocked resize and drag cannot leave the screen either', async () => {
    await mount();
    const s = login();
    s.reply(record({}, { 2: { x: 100, y: 100, w: 400, h: 300, open: true } }));
    H.drag(part(CHAT_CORNER), 3000, 3000);
    onScreen(rectOf(chat().panelEl));
    H.drag(part(FLOATY_TITLE_BAR_ID), 3000, 3000);
    onScreen(rectOf(chat().panelEl));
  });
});

describe('F2 and F3: a window shown after the layout arrived is at its dock', () => {
  const STORED = { x: 100, y: 100 };
  const panels = (show: boolean): void => {
    if (show) H.openPanels();
    else H.ui.setPanelsWindowPanel(H.ui.vitaePanel, false);
  };
  // The client builds a window before or after the layout reply arrives, so each is tried both ways.
  const cases: Array<{ name: string; id: number; build(): void; show(): HTMLElement }> = [
    { name: 'the panels window (no stored size)', id: 9, build: () => { panels(true); panels(false); }, show: () => H.openPanels() },
    { name: 'a closed floaty chat', id: 2, build: () => H.ui.renderFloatyChatWindows(), show: () => { H.ui.toggleFloatyChatWindow(1, true); return chat().panelEl; } },
    { name: 'the hidden power bar', id: 13, build: () => H.ui.renderPowerBar(), show: () => { H.ui.showPowerBar('jump'); return H.ui.powerBarContainer; } },
  ];
  for (const c of cases) {
    for (const order of ['before', 'after'] as const) {
      for (const [w, h] of [[1500, 800], [1280, 720]] as const) {
        it(`${c.name} built ${order} the reply opens at the bottom-right corner of a ${w}x${h} browser`, async () => {
          await mount(w, h);
          const s = H.login();
          wirings.push(s.wiring);
          H.ui.setServerChatWindowOptions(desktopBlob([]));
          if (order === 'before') c.build();
          s.reply(record({ [c.id]: CORNER_DOCK }, { [c.id]: c.id === 2 ? { ...STORED, open: false } : STORED }));
          if (order === 'after') c.build();
          expect(corner(rectOf(c.show()))).toEqual([w, h]);
          if (c.id !== 2) expect(saves()).toEqual([]);
        });
      }
    }
  }
});

describe('F8: the first copy docks a window that is closed at login', () => {
  const desktop = (): Any => desktopBlob([[9, { x: 1190, y: 0, w: 310, h: 1000 }], [2, { x: 1250, y: 696, w: 250, h: 104, visible: false }]]);
  // No record at all, and a record from before the web client kept rects: both make the first copy.
  for (const [name, json] of [['no record', null], ['a record without rects', '{"v":1,"windows":{}}']] as const) {
    it(`the panels window at the right edge opens flush right in a wider browser (${name})`, async () => {
      await mount();
      const s = login(desktop());
      s.reply(json);
      expect(saves().at(-1).windows['9']).toMatchObject({ h: 'right' });
      H.resizeScreen(1900, 1050);
      const r = rectOf(H.openPanels());
      expect(r.x + r.w).toBe(1900);
    });
  }

  it('a closed floaty chat in the bottom-right corner and the hidden power bar follow their edges', async () => {
    await mount();
    const s = login(desktopBlob([
      [2, { x: 1250, y: 696, w: 250, h: 104, visible: false }], [13, { x: 695, y: 775, w: 610, h: 25 }],
    ]));
    H.ui.renderPowerBar();
    s.reply(null);
    H.resizeScreen(1900, 1050);
    H.ui.toggleFloatyChatWindow(1, true);
    expect(corner(rectOf(chat().panelEl))).toEqual([1900, 1050]);
    H.ui.showPowerBar('jump');
    expect(corner(rectOf(H.ui.powerBarContainer))[1]).toBe(1050);
  });

  it('a closed window saved past the right edge of a larger screen docks to the right edge', async () => {
    await mount();
    const s = login(desktopBlob([[9, { x: 1700, y: 0, w: 310, h: 500 }]]));
    s.reply(null);
    expect(saves().at(-1).windows['9']).toMatchObject({ h: 'right', dx: 0 });
  });

  for (const [name, id, size] of [['Quests', QP, QP_DEFAULT_SIZE], ['Quest List', LOG, QUEST_LOG_DEFAULT_SIZE], ['Pins', PINS, PINS_WINDOW_DEFAULT_SIZE]] as const) {
    it(`a closed ${name} window copied flush right is docked at its own width`, async () => {
      await mount();
      const width = { [QP]: 340, [LOG]: 340, [PINS]: 310 }[id]!;
      expect(size?.w).toBe(width);
      saveFloatyWindowState(H.win.localStorage, SCOPE, id, { x: 1500 - width, y: 300 });
      pagePanels();
      const s = login();
      s.reply(null);
      expect(saves().at(-1).windows[String(id)]).toMatchObject({ h: 'right', dx: 0 });
    });
  }

  it('a window with no copied place keeps the default dock', async () => {
    await mount();
    const s = login(desktopBlob([]));
    s.reply(null);
    expect(saves().at(-1).windows['9']).toEqual({ to: '10', edge: 'top', align: 'right' });
  });
});

/** The three page panels, wired as main.ts wires them. */
function pagePanels(heightRev = QP_HEIGHT_REV): { quests: QuestsPinsPanel; list: QuestLogPanel; pins: PinsWindow } {
  const ui = H.ui;
  const doc = H.win.document as Document;
  const host = ui.hudContainer as HTMLElement;
  const size = (id: number) => { const g = ui.pageWindowGeometry(id); return g.w && g.h ? { w: g.w, h: g.h } : null; };
  const pos = (id: number) => { const g = ui.pageWindowGeometry(id); return g.x !== undefined && g.y !== undefined ? { x: g.x, y: g.y } : null; };
  const hooks = () => ui.windowSnap;
  const settled = (): void => ui.settleLayout();
  const quests = new QuestsPinsPanel(doc, host, qpDeps({
    loadUi: () => ({ ...DEFAULT_QP_UI, heightRev }),
    loadGeometry: () => { const g = ui.pageWindowGeometry(QP); return Object.keys(g).length ? g : null; },
    saveGeometry: (g) => ui.savePageWindowGeometry(QP, g),
    placeFor: (w, h) => ui.windowSnap?.placeFor(QP, w, h) ?? null, snapHooks: hooks,
    dropStoredHeight: () => ui.dropLocalPageHeight(QP), settled, holdDrag: (el, abort) => ui.holdWindowDrag(el, abort),
  }));
  const list = new QuestLogPanel(doc, host, {
    randomFiltered: () => false, supportsRandomFiltered: () => false, requestPage: () => true, track: () => {}, random: () => {},
    requestList: () => true, playerLevel: () => 50, isDisabled: () => false,
    holdDrag: (el, abort) => ui.holdWindowDrag(el, abort),
    loadPosition: () => pos(LOG), savePosition: (p) => ui.savePageWindowGeometry(LOG, p),
    loadSize: () => size(LOG), saveSize: (z) => ui.savePageWindowGeometry(LOG, z),
    placeFor: (w, h) => ui.windowSnap?.placeFor(LOG, w, h) ?? null, snapHooks: hooks, settled,
  });
  const pins = new PinsWindow(doc, host, {
    pinRequest: () => {}, selectedGuid: () => 0, say: () => {}, questPinHidden: () => false, setQuestPinHidden: () => {},
    holdDrag: (el, abort) => ui.holdWindowDrag(el, abort),
    loadOpen: () => true, saveOpen: () => {}, loadPosition: () => pos(PINS), savePosition: (p) => ui.savePageWindowGeometry(PINS, p),
    placeFor: (w, h) => ui.windowSnap?.placeFor(PINS, w, h) ?? null, snapHooks: hooks, settled,
  });
  ui.registerSnapPagePanel(QP, () => doc.getElementById('dw-quests-pins'),
    { reload: () => quests.reloadGeometry(), placed: () => quests.markPlaced(), beforeSeed: () => quests.prepare(), defaultSize: () => QP_DEFAULT_SIZE });
  ui.registerSnapPagePanel(LOG, () => doc.getElementById('dw-quest-log'), { reload: () => list.reloadGeometry(), defaultSize: () => QUEST_LOG_DEFAULT_SIZE });
  ui.registerSnapPagePanel(PINS, () => doc.getElementById('dw-pins-window'),
    { reload: () => pins.reloadGeometry(), placed: () => pins.markPlaced(), defaultSize: () => PINS_WINDOW_DEFAULT_SIZE });
  return { quests, list, pins };
}

/** What the Quests and Pins panels draw with nothing tracked. */
const empty = (): Any => ({ tracker: buildTrackerView(null, false, 0), pins: { rows: [], enabled: false } });
/** happy-dom does no layout: an element's box is its inline style, which the resize grips read. */
const boxed = (el: HTMLElement): HTMLElement => {
  el.getBoundingClientRect = () => {
    const r = { left: parseInt(el.style.left, 10) || 0, top: parseInt(el.style.top, 10) || 0, width: parseInt(el.style.width, 10) || 0, height: parseInt(el.style.height, 10) || 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  };
  return el;
};
const dialog = (cls: string): HTMLElement => H.ui.hudContainer.querySelector(cls).closest('[role="dialog"]') as HTMLElement;
const heightOf = (el: HTMLElement): number => parseInt(el.style.height, 10);

describe('the Quests, Quest List and Pins panels fit the browser', () => {
  const cases = [
    { name: 'Quests', id: QP, tall: 716, grip: '.dwqp-grip', open: (p: ReturnType<typeof pagePanels>) => { p.quests.open(); p.quests.update(1000, 1, 1, empty); } },
    { name: 'Quest List', id: LOG, tall: 760, grip: '.dwql-grip', open: (p: ReturnType<typeof pagePanels>) => p.list.open() },
  ];
  for (const c of cases) {
    const open = async (): Promise<HTMLElement> => {
      await mount();
      const panels = pagePanels();
      const s = login();
      s.reply(record({}, { [c.id]: { x: 10, y: 10, w: 340, h: 900 } }));
      c.open(panels);
      return boxed(dialog(c.grip));
    };

    // Quests is held by its top, 84 down the screen, so it has 716 of 800.
    it(`${c.name} opens no taller than 95% and keeps the stored height through a resize that leaves it alone`, async () => {
      const el = await open();
      expect(heightOf(el)).toBe(c.tall);
      H.drag(H.ui.hudContainer.querySelector(c.grip), 20, 0);
      expect(H.ui.pageWindowGeometry(c.id).h).toBe(900);
    });

    it(`${c.name} cannot be dragged taller than 95%`, async () => {
      const el = await open();
      H.drag(H.ui.hudContainer.querySelector(c.grip), 0, 900);
      expect(heightOf(el)).toBeLessThanOrEqual(760);
    });
  }

  it('Pins caps its height at 95%', async () => {
    await mount();
    const panels = pagePanels();
    const s = login();
    s.reply(record({}, { [PINS]: { x: 10, y: 0 } }));
    panels.pins.open();
    panels.pins.update(1000, 1, 1, empty);
    panels.pins.markPlaced();
    panels.pins.update(1000, 1, 1, empty);
    expect(parseInt(dialog('.dwqp-title').style.maxHeight, 10)).toBeLessThanOrEqual(760);
    expect(parseInt(dialog('.dwqp-title').style.maxHeight, 10)).toBeGreaterThan(0);
  });
});

describe('F4: the one-time Quests height drop leaves the web layout alone', () => {
  const local = (): Any => loadFloatyWindowStates(H.win.localStorage, SCOPE)[QP];
  const start = async (): Promise<ReturnType<typeof pagePanels>> => {
    await mount();
    saveFloatyWindowState(H.win.localStorage, SCOPE, QP, { x: 5, y: 6, w: 300, h: 444 });
    return pagePanels(0); // this browser has not dropped the old height yet
  };

  for (const order of ['before', 'after'] as const) {
    it(`a record's height is kept when the panel first loads ${order} the reply`, async () => {
      const p = await start();
      const s = login();
      if (order === 'before') p.quests.open();
      s.reply(record({}, { [QP]: { x: 10, y: 20, w: 400, h: 500 } }));
      if (order === 'after') p.quests.open();
      expect(H.ui.webRects.get(QP)).toMatchObject({ h: 500 });
      expect(saves()).toEqual([]);
    });

    it(`a first copy drops this browser's old height when the panel first loads ${order} the reply`, async () => {
      const p = await start();
      const s = login();
      if (order === 'before') p.quests.open();
      s.reply(null);
      if (order === 'after') p.quests.open();
      expect(saves().at(-1).rects[String(QP)]).toEqual({ x: 5, y: 6, w: 300 });
      expect(local().h).toBeUndefined();
    });
  }
});

describe('every fitted window takes the new browser size', () => {
  it('toolbar, vitals, power bar, radar and transaction dock shrink, stay on screen and grow back', async () => {
    await mount(1920, 1080);
    const s = login();
    const toolbar = H.toolbar();
    const vitals = H.win.document.createElement('div');
    Object.assign(vitals.style, { position: 'absolute', left: '0px', top: '0px', width: '160px', height: '58px' });
    H.ui.hudContainer.appendChild(vitals);
    H.ui.vitalsContainer = vitals;
    H.ui.refreshVitalsCluster = () => {};
    H.ui.renderPowerBar();
    H.ui.showPowerBar('jump');
    H.ui.buildSquareRadar();
    const dock = H.ui.createTransactionDockHost('vendor');
    H.ui.hudContainer.appendChild(dock);
    s.reply(record({}, {
      10: { x: 1610, y: 980 }, 11: { x: 1700, y: 1000 }, 13: { x: 1100, y: 1000, w: 810 }, 14: { x: 1600, y: 500, w: 310, h: 310 },
      6: { x: 900, y: 900, w: 1000, h: 120 },
    }));
    const all = (): Array<[string, HTMLElement]> => [
      ['toolbar', toolbar], ['vitals', vitals], ['power bar', H.ui.powerBarContainer], ['radar', H.ui.radarContainer], ['dock', dock],
    ];
    const big = all().map(([n, el]) => [n, rectOf(el)] as const);
    // 800x600 is the smallest screen the HUD lays out in (below it the HUD is drawn scaled down).
    H.resizeScreen(800, 600);
    const off = all().filter(([, el]) => { const r = rectOf(el); return r.x < 0 || r.y < 0 || r.x + r.w > 800 || r.y + r.h > 600; });
    expect(off.map(([n, el]) => [n, rectOf(el)])).toEqual([]);
    expect(rectOf(H.ui.powerBarContainer).w).toBe(800);
    expect(rectOf(dock).w).toBe(800);
    H.resizeScreen(1920, 1080);
    expect(all().map(([n, el]) => [n, rectOf(el)] as const)).toEqual(big);
    expect(saves()).toEqual([]);
  });
});

describe('a resize drag stops at what fits', () => {
  const press = (el: HTMLElement, dy: number): void => {
    const at = (type: string, y: number): Any => new H.win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 500, clientY: y });
    el.dispatchEvent(at('mousedown', 500));
    H.win.document.dispatchEvent(at('mousemove', 500 + dy));
  };
  const release = (dy: number): void => {
    H.win.document.dispatchEvent(new H.win.MouseEvent('mouseup', { bubbles: true, clientX: 500, clientY: 500 + dy }));
  };

  it('a floaty chat cannot be dragged past 95% of the screen', async () => {
    await mount();
    const s = login();
    s.reply(record({}, { 2: { x: 0, y: 0, w: 400, h: 300, visible: true } }));
    const el = chat().panelEl as HTMLElement;
    press(part(CHAT_CORNER), 900);
    expect(rectOf(el).h).toBe(760);
    release(900);
    expect(H.ui.storedFloatyWindowGeometry(2).h).toBe(760);
  });

  it('a window held 100 above the bottom cannot be dragged taller than the room above that', async () => {
    await mount();
    const s = login();
    s.reply(record({ 9: { h: 'left', v: 'bottom', dx: 0, dy: 100 } }, { 9: { x: 0, y: 50, w: 310, h: 650 } }));
    const panels = H.openPanels();
    expect(rectOf(panels)).toEqual({ x: 0, y: 50, w: 310, h: 650 });
    const grip = H.ui.panelsWindowFrameHandle.elements.get(PANELS_BOTTOM_BAR) as HTMLElement;
    press(grip, 900);
    expect(rectOf(panels).h).toBe(700);
    release(900);
    expect(H.ui.storedFloatyWindowGeometry(9).h).toBe(700);
  });

  it('a window held by a dock 150 down cannot be dragged past the room under it', async () => {
    await mount();
    const s = login();
    s.reply(record({ 9: { h: 'left', v: 'top', dx: 0, dy: 150 } }, { 9: { x: 0, y: 150, w: 310, h: 500 } }));
    const panels = H.openPanels();
    expect(rectOf(panels)).toEqual({ x: 0, y: 150, w: 310, h: 500 });
    const grip = H.ui.panelsWindowFrameHandle.elements.get(PANELS_BOTTOM_BAR) as HTMLElement;
    press(grip, 900);
    expect(rectOf(panels).h).toBe(650);
    release(900);
    expect(H.ui.storedFloatyWindowGeometry(9).h).toBe(650);
  });
});

describe('what a player did not change is not written', () => {
  it('a floaty resize of height alone keeps the wider stored width', async () => {
    await mount(1000, 800);
    const s = login();
    s.reply(record({}, { 2: { x: 0, y: 0, w: 1020, h: 300, open: true } }));
    expect(rectOf(chat().panelEl).w).toBe(1000);
    H.drag(part(CHAT_CORNER), 0, 100);
    expect(H.ui.storedFloatyWindowGeometry(2)).toMatchObject({ w: 1020, h: 400 });
    H.resizeScreen(1200, 800);
    expect(rectOf(chat().panelEl).w).toBe(1020);
  });

  it('moving a radar with no stored size writes its place alone', async () => {
    await mount();
    const s = login();
    H.ui.buildSquareRadar();
    s.reply(record({}, {}));
    H.drag(H.ui.squareRadar.moveButton, -200, 100);
    const rect = saves().at(-1).rects['14'];
    expect(Object.keys(rect).sort()).toEqual(['x', 'y']);
  });

  it('a floaty resize of one side keeps the other stored side for a bigger browser', async () => {
    await mount();
    const s = login();
    s.reply(record({}, { 2: { x: 0, y: 0, w: 400, h: 900, open: true } }));
    H.drag(part(CHAT_CORNER), 30, 0);
    H.resizeScreen(1500, 1200);
    expect(rectOf(chat().panelEl)).toMatchObject({ w: 430, h: 900 });
  });

  it('a maximized main chat fits the screen', async () => {
    await mount();
    H.mainChat();
    const s = login();
    s.reply(record({}, { 8: { x: 0, y: 150, w: 410, h: 650 } }));
    const bottom = rectOf(H.ui.chatContainer).y + rectOf(H.ui.chatContainer).h;
    H.ui.handleMainChatMaximize();
    const r = rectOf(H.ui.chatContainer);
    // 95% of the screen, the bottom edge staying, and that height is what the resize stores.
    expect([r.h, r.y + r.h]).toEqual([760, bottom]);
    expect(H.ui.storedFloatyWindowGeometry(8).h).toBe(760);
    onScreen(r);
  });

  it('a window under the pointer is left where the drag has it; the others are brought on screen', async () => {
    await mount();
    const s = login();
    s.reply(record({}, { 9: { x: 1100, y: 300, w: 310, h: 400 } }));
    H.openPanels();
    const title = H.ui.panelsWindowFrameHandle.elements.get(PANELS_TITLE_BAR) as HTMLElement;
    const at = (type: string, x: number): Any => new H.win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: 500 });
    title.dispatchEvent(at('mousedown', 500));
    H.win.document.dispatchEvent(at('mousemove', 520));
    const held = rectOf(H.ui.vitaePanel);
    H.win.happyDOM.setWindowSize({ width: 1000, height: 800 });
    H.ui.settleLayout();
    expect(rectOf(H.ui.vitaePanel)).toEqual(held);
    H.win.document.dispatchEvent(at('mouseup', 520));
  });

  it('main chat brought back on screen keeps its tab strip on it, and a window stuck to it goes too', async () => {
    await mount();
    H.mainChat();
    const s = login();
    s.reply(record({ 2: { to: '8', edge: 'right', align: 'top' } },
      { 8: { x: 100, y: 300, w: 410, h: 100 }, 2: { x: 0, y: 0, w: 300, h: 150, open: true } }));
    H.ui.mainChatMinTop = () => 30;
    H.ui.chatContainer.style.top = '0px';
    H.ui.settleLayout();
    expect([rectOf(H.ui.chatContainer).y, rectOf(chat().panelEl).y]).toEqual([30, 30]);
  });

  it('the panels window dropped after a drag stays on screen', async () => {
    await mount();
    const s = login();
    s.reply(record({}, {}));
    H.openPanels();
    H.drag(H.ui.panelsWindowFrameHandle.elements.get(PANELS_TITLE_BAR), 3000, 3000);
    onScreen(rectOf(H.ui.vitaePanel));
  });
});

/** A held drag: pressed and moved by (dx, dy), the button still down. */
const grab = (el: HTMLElement, dx: number, dy: number): (() => void) => {
  const at = (type: string, x: number, y: number): Any => new H.win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
  el.dispatchEvent(at('mousedown', 500, 500));
  H.win.document.dispatchEvent(at('mousemove', 500 + dx, 500 + dy));
  return () => { H.win.document.dispatchEvent(at('mouseup', 500 + dx, 500 + dy)); };
};

describe('R1: a layout settle waits until the drag ends', () => {
  interface Row { name: string; id: number; screen?: [number, number]; rect: Record<string, unknown>; setup?(): void; open(): { handle: HTMLElement; box(): HTMLElement }; by: [number, number]; want: { w: number; h: number } }
  /** The main chat's resize handles, wired as the HUD build wires them: one grip on its top-right corner. */
  const mainChatGrip = (): HTMLElement => {
    const grip = H.win.document.createElement('div') as HTMLElement;
    H.ui.chatContainer.appendChild(grip);
    const int = (valueInt: number): Any => ({ valueInt });
    const descs = new Map<number, Any>([
      [1, { properties: new Map([[63, int(100)], [62, int(60)], [61, int(900)], [60, int(700)]]) }],
      [2, { type: 9, states: new Map(), properties: new Map([[44, { valueBool: true }], [45, { valueBool: true }]]) }],
    ]);
    H.ui.wireFloatyWindowBorders({
      handle: { elements: new Map([[2, grip]]), descs, resizeSubtree() {} }, container: H.ui.chatContainer, windowId: 8, rootElId: 1, defaultW: 410, defaultH: 100,
    });
    return grip;
  };
  const page = (cls: string, open: (p: ReturnType<typeof pagePanels>) => void, panels: () => ReturnType<typeof pagePanels>): Row['open'] => () => {
    open(panels());
    const box = boxed(dialog(cls));
    return { handle: H.ui.hudContainer.querySelector(cls), box: () => box };
  };
  let panels: ReturnType<typeof pagePanels>;
  const rows: Row[] = [
    { name: 'a floaty chat', id: 2, rect: { x: 100, y: 100, w: 400, h: 300, open: true }, by: [100, 100], want: { w: 500, h: 400 },
      open: () => ({ handle: part(CHAT_CORNER), box: () => chat().panelEl }) },
    { name: 'the assess window', id: 7, rect: { x: 100, y: 40, w: 510, h: 600 }, by: [100, 100], want: { w: 610, h: 700 },
      open: () => { H.examine(); return { handle: H.ui.examinePanelHandle.elements.get(EXAMINE_CORNER), box: () => H.ui.examinePanel }; } },
    { name: 'the radar', id: 14, rect: { x: 1190, y: 0, w: 310, h: 310 }, by: [-80, 80], want: { w: 390, h: 390 },
      open: () => {
        H.ui.buildSquareRadar(); H.ui.settleLayout();
        const root = H.ui.squareRadar.element as HTMLElement;
        return { handle: root.querySelector('#radar-resize-grip') as HTMLElement, box: () => root };
      } },
    { name: 'the main chat', id: 8, rect: { x: 0, y: 500, w: 410, h: 100 }, setup: () => { H.mainChat(); }, by: [100, -100], want: { w: 510, h: 200 },
      open: () => ({ handle: mainChatGrip(), box: () => H.ui.chatContainer }) },
    { name: 'the Quest List', id: LOG, rect: { x: 100, y: 100, w: 340, h: 400 }, setup: () => { panels = pagePanels(); }, by: [100, 100], want: { w: 440, h: 500 },
      open: page('.dwql-grip', (p) => p.list.open(), () => panels) },
    { name: 'the Quests window', id: QP, rect: { x: 100, y: 100, w: 340, h: 300 }, setup: () => { panels = pagePanels(); }, by: [60, 100], want: { w: 400, h: 400 },
      open: page('.dwqp-grip', (p) => { p.quests.open(); p.quests.update(1000, 1, 1, empty); }, () => panels) },
  ];

  /** Floaty chat 3 pushed past the bottom edge: a settle that runs brings it back. */
  const other = (): HTMLElement => H.ui.floatyChatInstances.find((i: Any) => i.def.index === 2).panelEl;
  const settles = (): boolean => {
    other().style.top = '790px';
    H.ui.settleLayout();
    return rectOf(other()).y + rectOf(other()).h <= H.win.innerHeight;
  };
  const OTHER = { x: 600, y: 100, w: 300, h: 150, open: true };

  const start = async (row: Row, rects: Record<number, unknown> = {}): Promise<ReturnType<typeof login>> => {
    await mount(...(row.screen ?? [1500, 800]));
    row.setup?.();
    const s = login();
    H.ui.renderPowerBar();
    const dock = row.id === 2 || row.id === 7 ? {} : { [row.id]: { h: 'left', v: 'top', dx: row.rect.x, dy: row.rect.y } };
    s.reply(record({ 13: CORNER_DOCK, ...(row.id === 8 ? {} : dock) }, { [row.id]: row.rect, 3: OTHER, ...rects }));
    return s;
  };

  for (const row of rows) {
    for (const event of ['the power bar showing', 'a browser resize'] as const) {
      it(`${row.name} keeps the size being dragged through ${event}`, async () => {
        await start(row);
        const t = row.open();
        const release = grab(t.handle, ...row.by);
        expect(rectOf(t.box())).toMatchObject(row.want);
        if (event === 'a browser resize') H.resizeScreen(1600, 900);
        else H.ui.showPowerBar('jump');
        expect(rectOf(t.box())).toMatchObject(row.want);
        release();
        expect(rectOf(t.box())).toMatchObject(row.want);
        expect(H.ui.storedFloatyWindowGeometry(row.id)).toMatchObject(row.want);
        // The owed settle has run: what arrived during the drag is at its dock.
        if (event === 'the power bar showing') expect(corner(rectOf(H.ui.powerBarContainer))).toEqual([1500, 800]);
      });
    }

    it(`${row.name}: a resize cut off by the browser losing focus is undone, and settles run again`, async () => {
      await start(row);
      const t = row.open();
      const before = rectOf(t.box());
      const release = grab(t.handle, ...row.by);
      H.ui.showPowerBar('jump');
      H.win.dispatchEvent(new H.win.Event('blur'));
      expect(rectOf(t.box())).toEqual(before);
      expect(corner(rectOf(H.ui.powerBarContainer))).toEqual([1500, 800]);
      release();
      expect(rectOf(t.box())).toEqual(before);
      expect(settles()).toBe(true);
    });
  }

  // A move is a held drag too: the settle would re-place every other window under the player's hand.
  const moves: Array<{ name: string; rect?: number; handle(): HTMLElement }> = [
    { name: 'a floaty chat title', handle: () => part(FLOATY_TITLE_BAR_ID) },
    { name: 'a window border title (assess)', handle: () => { H.examine(); return H.ui.examinePanelHandle.elements.get(EXAMINATION_WINDOW.title); } },
    { name: 'the radar move button', handle: () => { H.ui.buildSquareRadar(); return H.ui.squareRadar.moveButton; } },
    { name: 'a page panel title', handle: () => { const p = pagePanels(); p.pins.open(); p.pins.update(1000, 1, 1, empty); boxed(dialog('.dwqp-title')); return H.ui.hudContainer.querySelector('.dwqp-title'); } },
  ];
  for (const m of moves) {
    it(`${m.name} holds settles until it is released`, async () => {
      await start(rows[0]!);
      const release = grab(m.handle(), -20, 20);
      expect(settles()).toBe(false);
      release();
      expect(settles()).toBe(true);
    });
  }

  it('a window taken away mid-drag does not hold settles', async () => {
    const row = rows[1]!;
    await start(row);
    const t = row.open();
    grab(t.handle, ...row.by);
    H.ui.hideExaminePanel();
    expect(settles()).toBe(true);
  });

  it('a teardown mid-drag undoes the resize and leaves nothing held for the next session', async () => {
    const row = rows[1]!; // the assess window: the next login does not build it again
    const s = await start(row);
    const t = row.open();
    const before = rectOf(t.box());
    grab(t.handle, ...row.by);
    expect(settles()).toBe(false);
    s.wiring.teardown();
    expect(rectOf(t.box())).toEqual(before);
    const next = login();
    next.reply(record({}, { 3: OTHER }));
    expect(settles()).toBe(true);
  });

  it('with two drags held, the settle waits for the second to end', () => {
    let runs = 0;
    const holds = createDragHolds(() => { runs++; });
    const doc = H.win.document as Document;
    const begin = (): ReturnType<typeof holds.begin> => holds.begin(doc, () => doc.body, () => {});
    const first = begin(), second = begin();
    expect(holds.defer()).toBe(true);
    first.end();
    expect(runs).toBe(0);
    second.end();
    second.end();
    expect(runs).toBe(1);
  });
});
