/**
 * DreamWeave: the web client keeps its own window layout and never changes the desktop client's. Real GameUI, real
 * layout session and snap controller, fake timers; the PlayerModule options go through the wire format and back.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { saveFloatyWindowState } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { FLOATY_TITLE_BAR_ID } from '../packages/renderer/src/ui/FloatyChatModel.js';
import type { WindowSnapWiring } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';
import {
  mountLayout, desktopBlob, wireBlob, rectOf, EXAMINE_CORNER, PANELS_BOTTOM_BAR, PANELS_TITLE_BAR, CHAT_CORNER,
  type LayoutFixture,
} from './_harness/windowLayout.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DRAWN = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17];
/** A window id this client draws nothing for. */
const UNDRAWN = 18;
const GEO = ['x', 'y', 'w', 'h', 'visible'] as const;

const desktop = (shift = 0): Any => desktopBlob([...DRAWN, UNDRAWN].map((id) => [id, {
  x: 40 + 7 * id + shift, y: 30 + 5 * id + shift, w: 300 + id + shift, h: 200 + id + shift, visible: id % 2 === 0,
}]));

/** Every window's place, size and visibility, by id; a window with none of them is left out. */
function geometry(blob: Any): Array<[number, Any]> {
  const out: Array<[number, Any]> = [];
  for (const [id, w] of [...blob.chatWindows].sort((a: Any, b: Any) => a[0] - b[0])) {
    const g = Object.fromEntries(GEO.filter((k) => w[k] !== undefined).map((k) => [k, w[k]]));
    if (Object.keys(g).length > 0) out.push([id, g]);
  }
  return out;
}

const SCOPE = 'acct:Fitter';

let H: LayoutFixture;
let wirings: WindowSnapWiring[] = [];
afterEach(() => {
  for (const w of wirings) w.teardown();
  wirings = [];
  vi.useRealTimers();
  H.teardown();
  resetEdition();
});

async function mount(w = 1920, h = 1080): Promise<void> {
  H = await mountLayout({ w, h });
  vi.useFakeTimers();
  H.mainChat();
}

/** The order main.ts runs at login: the layout is asked for, then the options arrive, the HUD is built, the reply comes. */
function login(blob: Any): { wiring: WindowSnapWiring; reply(json: string | null, version?: number): void } {
  const s = H.login();
  wirings.push(s.wiring);
  H.ui.setServerChatWindowOptions(blob);
  H.ui.renderFloatyChatWindows();
  return s;
}

const settle = (): void => { vi.advanceTimersByTime(10_000); };
const saves = (): Any[] => { settle(); return H.saves(); };
const chat = (index: number): Any => H.ui.floatyChatInstances.find((i: Any) => i.def.index === index);
const part = (index: number, id: number): HTMLElement => chat(index).panelEl.querySelector(`[data-desc-id="${id}"]`);
const panelsTitle = (): HTMLElement => H.ui.panelsWindowFrameHandle.elements.get(PANELS_TITLE_BAR);

/** Everything a player can do to a window's place or size. */
function useEveryWindow(wiring: WindowSnapWiring): void {
  H.toolbar();
  H.openPanels();
  H.examine();
  H.drag(panelsTitle(), -200, 40);
  H.drag(H.ui.panelsWindowFrameHandle.elements.get(PANELS_BOTTOM_BAR), 0, -50);
  H.drag(H.ui.examinePanelHandle.elements.get(EXAMINE_CORNER), 20, 20);
  H.ui.toggleFloatyChatWindow(1, true);
  H.drag(part(1, FLOATY_TITLE_BAR_ID), 15, 10);
  H.drag(part(1, CHAT_CORNER), 30, 30);
  const small = rectOf(H.ui.chatContainer);
  H.ui.handleMainChatMaximize();
  expect(rectOf(H.ui.chatContainer).h).toBeGreaterThan(small.h);
  H.ui.toggleFloatyChatWindow(1, false);
  H.ui.toggleFloatyChatWindow(1, true);
  // Dock the panels window onto the toolbar's top edge.
  const panels = rectOf(H.ui.vitaePanel);
  H.drag(panelsTitle(), H.win.innerWidth - 310 - panels.x, H.win.innerHeight - 100 - panels.h - panels.y);
  H.resizeScreen(1280, 720);
  H.resizeScreen(2560, 1440);
  wiring.controller.resetLayout();
}

describe('the desktop layout is read and never changed', () => {
  it('every window keeps the x, y, w, h and visible it was received with; filters and tab names still save', async () => {
    await mount();
    const blob = desktop();
    const received = geometry(wireBlob(blob));
    const s = login(blob);
    s.reply(null);
    expect(saves().length).toBe(1);
    useEveryWindow(s.wiring);
    // The web's own layout did change, and nothing so far has saved the options.
    expect(saves().length).toBeGreaterThan(1);
    expect(H.blobs).toEqual([]);

    chat(1).setTitle('Trade');
    H.ui.optionsSettings.chatWindow1Gameplay = true;
    H.ui.markChatOptionsDirty();
    H.ui.flushChatOptionsSave();
    expect(H.blobs.length).toBeGreaterThan(0);
    for (const b of H.blobs) expect(geometry(b)).toEqual(received);
    expect(H.blobs.at(-1).chatWindows.get(2).title).toBe('Trade');
    expect(H.blobs.at(-1).chatWindows.get(2).filter).not.toBe(desktop().chatWindows.get(2).filter);
  });

  it('a character with no desktop layout gets none written', async () => {
    await mount();
    const s = login(desktopBlob([]));
    s.reply(null);
    useEveryWindow(s.wiring);
    chat(1).setTitle('Trade');
    H.ui.markChatOptionsDirty();
    H.ui.flushChatOptionsSave();
    expect(H.blobs.length).toBeGreaterThan(0);
    for (const b of H.blobs) expect(geometry(b)).toEqual([]);
  });

  it('moving a window that shows fitted keeps the stored size', async () => {
    await mount(1500, 800);
    const s = login(desktopBlob([[9, { x: 1100, y: 0, w: 310, h: 1000 }], [2, { x: 10, y: 10, w: 1024, h: 928, visible: true }]]));
    s.reply(null);
    // A first copy is fitted; the record the move test starts from is a bigger browser's.
    H.ui.webRects.patch(9, { h: 1000 });
    H.ui.webRects.patch(2, { w: 1024, h: 928 });
    H.ui.applyWebLayout();
    H.openPanels();
    expect(rectOf(H.ui.vitaePanel).h).toBe(760);
    H.drag(panelsTitle(), -100, 20);
    H.drag(part(1, FLOATY_TITLE_BAR_ID), 40, 5);
    const rects = saves().at(-1).rects;
    expect(rects['9']).toMatchObject({ x: 1000, h: 1000, w: 310 });
    expect(rects['2']).toMatchObject({ x: 50, w: 1024, h: 928 });
  });
});

const DOCKED = JSON.stringify({
  v: 2,
  windows: {
    9: { h: 'right', v: 'bottom', dx: 0, dy: 0 },
    21: { h: 'left', v: 'top', dx: 8, dy: 84 }, 23: { to: '14', edge: 'bottom', align: 'right' },
  },
  // A stored place nowhere near the dock's.
  rects: { 9: { x: 200, y: 50, w: 310, h: 1000 }, 2: { x: 100, y: 100, w: 400, h: 200, open: true } },
});

describe('the web layout is the web client\'s own', () => {
  it('the first login copies the desktop layout and saves once; the next one ignores a changed desktop layout', async () => {
    await mount();
    const first = login(desktop());
    first.reply(null);
    const copied = saves();
    expect(copied.length).toBe(1);
    expect(copied[0].rects['9']).toEqual({ x: 103, y: 75, w: 309, h: 209 });
    expect(copied[0].rects['4']).toMatchObject({ open: true });
    expect(copied[0].rects['3']).toMatchObject({ open: false });
    first.wiring.teardown();

    H.sent.length = 0;
    const second = login(desktop(100));
    second.reply(JSON.stringify(copied[0]));
    H.openPanels();
    expect(rectOf(H.ui.vitaePanel)).toMatchObject({ x: 103, y: 75 });
    expect(saves()).toEqual([]);
    expect(H.blobs).toEqual([]);
  });

  it('a docked window is placed by its dock in any browser; logging in and resizing save nothing', async () => {
    for (const [w, h, drawnH] of [[1280, 720, 684], [2560, 1440, 1000]] as const) {
      await mount(w, h);
      const s = login(desktop());
      H.openPanels();
      s.reply(DOCKED);
      const r = rectOf(H.ui.vitaePanel);
      expect([r.x + r.w, r.y + r.h, r.h]).toEqual([w, h, drawnH]);
      expect(H.ui.floatyChatInstances[0].panelEl.style.display).not.toBe('none');
      H.resizeScreen(1920, 1080);
      const again = rectOf(H.ui.vitaePanel);
      expect([again.x + again.w, again.y + again.h, again.h]).toEqual([1920, 1080, 1000]);
      H.resizeScreen(w, h);
      expect(saves()).toEqual([]);
      expect(H.blobs).toEqual([]);
      expect(H.ui.webRects.get(9)).toEqual({ x: 200, y: 50, w: 310, h: 1000 });
      if (w === 1280) { s.wiring.teardown(); wirings = []; H.teardown(); }
    }
  });

  it('a docked window that was closed while the browser changed size opens at its dock', async () => {
    await mount();
    const s = login(desktop());
    s.reply(DOCKED);
    H.openPanels();
    H.ui.vitaePanelVisible = false;
    H.ui.renderVitaePanel();
    H.resizeScreen(2560, 1440);
    const r = rectOf(H.openPanels());
    expect([r.x + r.w, r.y + r.h]).toEqual([2560, 1440]);
    expect(saves()).toEqual([]);
  });

  it('what the player moves before the reply wins; the rest comes from the record', async () => {
    await mount();
    const s = login(desktop());
    H.openPanels();
    H.drag(panelsTitle(), 200, -50);
    const moved = rectOf(H.ui.vitaePanel);
    s.reply(DOCKED.replace('"9":{"h":"right","v":"bottom","dx":0,"dy":0},', ''));
    expect(rectOf(H.ui.vitaePanel)).toMatchObject({ x: moved.x, y: moved.y });
    const sentRecords = saves();
    expect(sentRecords.length).toBe(1);
    expect(sentRecords[0].rects['9']).toEqual({ x: moved.x, y: moved.y, w: 310, h: 1000 });
    expect(sentRecords[0].rects['2']).toEqual({ x: 100, y: 100, w: 400, h: 200, open: true });
    expect(H.blobs).toEqual([]);
  });

  it('opening, closing and resizing a floaty chat go to the web layout alone', async () => {
    await mount();
    const s = login(desktop());
    s.reply(null);
    H.sent.length = 0;
    H.ui.toggleFloatyChatWindow(1, false);
    expect(saves().at(-1).rects['2']).toMatchObject({ open: false });
    H.ui.toggleFloatyChatWindow(1, true);
    const before = rectOf(chat(1).panelEl);
    H.drag(part(1, CHAT_CORNER), 25, 35);
    expect(saves().at(-1).rects['2']).toMatchObject({ open: true, w: before.w + 25, h: before.h + 35 });
    expect(H.blobs).toEqual([]);
  });

  it('a switch of character without a page load carries no rect across', async () => {
    await mount();
    const a = login(desktop());
    a.reply(null);
    H.openPanels();
    H.drag(panelsTitle(), 300, 200);
    a.wiring.teardown();

    H.sent.length = 0;
    H.ui.setChatHistoryScope('acct', 'Other');
    const b = login(desktopBlob([[10, { x: 11, y: 12 }]]));
    b.reply(null);
    expect(Object.keys(saves()[0].rects)).toEqual(['10']);
  });

  it('the Quests, Quest List and Pins places come from this browser once and never enter the PlayerModule', async () => {
    await mount();
    saveFloatyWindowState(H.win.localStorage, SCOPE, 21, { x: 5, y: 6, w: 300, h: 400 });
    const s = login(desktop());
    s.reply(null);
    expect(saves()[0].rects['21']).toEqual({ x: 5, y: 6, w: 300, h: 400 });
    H.ui.savePageWindowGeometry(21, { x: 9, y: 9, w: undefined, h: undefined });
    expect(H.ui.pageWindowGeometry(21)).toEqual({ x: 9, y: 9 });
    expect(saves().at(-1).rects['21']).toEqual({ x: 9, y: 9 });
    H.ui.markChatOptionsDirty();
    H.ui.flushChatOptionsSave();
    expect([21, 22, 23].filter((id) => H.blobs.at(-1).chatWindows.get(id)?.x !== undefined)).toEqual([]);
  });
});
