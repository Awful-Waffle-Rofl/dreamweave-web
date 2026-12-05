/**
 * DreamWeave chat tabs - clickable player names and coordinates in chat (GameUI + chatLinks.ts + chatLinkClicks.ts).
 *
 * Drives the real GameUI.renderHUD() (layout-renderer double, the pattern of verify-dreamweave-chat-tabs-host.ts) with
 * a synthetic ready bitmap font on the chat renderer and a recording 2D context, so a line is a real canvas with a real
 * layout pass: the underline is a recorded fillRect, the hit rectangles are the ones the layout reported, a click is a
 * MouseEvent dispatched on the canvas at a point read off those rectangles (and cross-checked against measureText).
 *
 * Covered: coordinates drawn as underlined links; a player's name is the selectable text layer's /tell link (chatTextLayer.ts),
 * and its click fills "/tell Name, " in the right entry (main entry docked, a floaty's own entry when its log is not docked)
 * with focus and the caret at the end and sends nothing; a coordinate click, on the canvas or on the text layer's spans above
 * it, reaches the settable hook (and does nothing without one); clicks off a link keep today's behaviour (not prevented, still
 * bubble); the pointer cursor over links only; links survive a rewrap (resize) and a refont; links work with the tabs on or
 * off; the upstream edition draws no links and listens to nothing.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadDomWindow, installDomGlobals } from './_harness/dom.js';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.js';
import type { ACFont, FontCharDesc } from '../packages/dat-parser/src/file-types/ACFont.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { CHAT_TAB_WINDOW_IDS } from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { coordLinks } from '../packages/renderer/src/dreamweave/ui/chatLinks.js';
import { CHAT_LINK_HOVER_CLASS, canvasPoint, chatLinkRects, clientRect, setChatCoordClickHandler, type ChatCoordClick } from '../packages/renderer/src/dreamweave/ui/chatLinkClicks.js';
import { ChatMessageType } from '../packages/shared/src/enums/ChatMessageType.js';

const DOM_GLOBALS = [
  'window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event',
  'MouseEvent', 'KeyboardEvent', 'MutationObserver',
] as const;

const LOG_WIDTH = 300;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Synthetic font: printable ASCII, glyph widths 5-7 px (by code point, shifted by `bump`), 10 px rows. */
function font(bump = 0): ACFont {
  const charDescs: FontCharDesc[] = [];
  for (let c = 32; c < 127; c++) charDescs.push({ unicode: c, offsetX: 0, offsetY: 0, width: 5 + bump + (c % 3), height: 10, horizontalOffsetBefore: 0, horizontalOffsetAfter: 0, verticalOffsetBefore: 0 });
  return { charDescs, maxCharHeight: 10, foregroundSurfaceDataId: 0, backgroundSurfaceDataId: 0 } as unknown as ACFont;
}

function readyRenderer(bump = 0): ACFontRenderer {
  const r = new ACFontRenderer(font(bump));
  (r as unknown as { spritesheetCanvas: unknown }).spritesheetCanvas = {};
  (r as Any).renderToCanvas = (_c: unknown, t: string) => r.layoutText(t);
  return r;
}

// Warm happy-dom's module cache while the real globals are untouched; later windows are built fresh per rig.
await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });

interface Rig {
  ui: Any;
  win: Any;
  sent: string[];
  renderer: ACFontRenderer;
  /** Every fillRect a canvas's context received, in order. */
  fills(canvas: HTMLElement): Array<{ x: number; y: number; w: number; h: number; style: string }>;
  logOf(tab: 'main' | 1 | 2 | 3 | 4): HTMLElement;
  /** The click / mousemove / mouseleave listeners the HUD build put on each chat log (main + the four floaties). */
  logListeners(): Array<{ click: number; mousemove: number; mouseleave: number }>;
  entry(): HTMLInputElement;
  floatyEntry(windowIndex: number): HTMLInputElement;
}

let domWindow: Any;
let installed = false;
/** happy-dom shares its canvas prototype between windows: put the real getContext back after each test. */
let restoreGetContext: (() => void) | null = null;
const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};

async function buildRig(opts: { flag: boolean; edition: 'dreamweave' | 'webac' }): Promise<Rig> {
  domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  installed = true;
  setEdition({ edition: opts.edition, features: { automation: opts.edition === 'webac' } });
  const sent: string[] = [];
  const fillsByCanvas = new WeakMap<object, Array<{ x: number; y: number; w: number; h: number; style: string }>>();
  const makeHandle = (layoutId: number, parent: HTMLElement) => {
    const root = domWindow.document.createElement('div') as HTMLElement;
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const getOrCreate = (id: number): HTMLElement => {
      let el = elements.get(id);
      if (!el) {
        el = domWindow.document.createElement('div') as HTMLElement;
        el.setAttribute('data-element-id', `0x${id.toString(16)}`);
        root.appendChild(el);
        elements.set(id, el);
      }
      return el;
    };
    return {
      root, layoutId,
      elements: { get: (id: number) => getOrCreate(id), set: () => {} },
      setText() {}, setInteractive() {}, setVisible: (id: number, v: boolean) => { getOrCreate(id).style.display = v ? '' : 'none'; },
      setState: () => {}, setFill: () => {}, setPalette: () => {}, setTexture: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => { root.remove(); }, destroy: () => { root.remove(); },
    };
  };
  const mod = await import('../packages/renderer/src/ui/GameUI.js');
  const container = domWindow.document.createElement('div');
  domWindow.document.body.appendChild(container);
  const ui: Any = new mod.GameUI(container, { onChatSend: (msg: string) => sent.push(msg) });
  ui.getTexURL = (id: number) => `tex:0x${id.toString(16)}`;
  ui.layoutRenderer = {
    render: (layoutId: number, parent: HTMLElement) => makeHandle(layoutId, parent),
    renderPanel: (layoutId: number, parent: HTMLElement) => makeHandle(layoutId, parent),
    getTextureDataURLWithAlpha: () => null,
  };
  ui.chatTabsRequestFrame = () => {};
  ui.hudHitTest = () => null; // a mousemove schedules a HUD re-hit-test timer that would outlive the DOM globals
  ui.chatTabsFlag = opts.flag;
  ui.setChatHistoryScope('acct', 'LinkChar');
  // Record every listener the HUD build puts on an element, to see what a chat log is given.
  const added: Array<{ el: unknown; type: string }> = [];
  const elProto = domWindow.HTMLElement.prototype;
  const origAdd = elProto.addEventListener;
  elProto.addEventListener = function (this: unknown, type: string, ...rest: unknown[]) { added.push({ el: this, type }); return origAdd.call(this, type, ...rest); };
  try { ui.renderHUD(); } finally { elProto.addEventListener = origAdd; }
  // Only the chat draws with this renderer and this context (installed after the HUD build, so no other canvas is affected).
  const canvasProto = domWindow.HTMLCanvasElement.prototype;
  if (!restoreGetContext) { const orig = canvasProto.getContext; restoreGetContext = () => { canvasProto.getContext = orig; }; }
  canvasProto.getContext = function (this: HTMLCanvasElement) {
    let fills = fillsByCanvas.get(this);
    if (!fills) { fills = []; fillsByCanvas.set(this, fills); }
    const list = fills;
    let style = '';
    return {
      scale() {}, clearRect() {}, drawImage() {},
      set fillStyle(v: string) { style = v; },
      get fillStyle() { return style; },
      fillRect(x: number, y: number, w: number, h: number) { list.push({ x, y, w, h, style }); },
    };
  };
  const renderer = readyRenderer();
  ui.chatFontRenderer = renderer;

  const rig: Rig = {
    ui, win: domWindow, sent, renderer,
    fills: (canvas) => {
      // Touch the context once so a canvas that drew nothing reads as an empty list, not undefined.
      (canvas as HTMLCanvasElement).getContext('2d');
      return fillsByCanvas.get(canvas) ?? [];
    },
    logOf: (tab) => ui.chatLogForWindow(CHAT_TAB_WINDOW_IDS[String(tab)]) as HTMLElement,
    logListeners: () => [rig.logOf('main'), ...ui.floatyChatInstances.map((i: Any) => i.logEl as HTMLElement)].map((log) => ({
      click: added.filter((a) => a.el === log && a.type === 'click').length,
      mousemove: added.filter((a) => a.el === log && a.type === 'mousemove').length,
      mouseleave: added.filter((a) => a.el === log && a.type === 'mouseleave').length,
    })),
    entry: () => domWindow.document.getElementById('chat-input') as HTMLInputElement,
    floatyEntry: (i) => ui.floatyChatInstances[i - 1].panelEl.querySelector('input') as HTMLInputElement,
  };
  const logs = [rig.logOf('main'), ...ui.floatyChatInstances.map((i: Any) => i.logEl as HTMLElement)];
  for (const log of logs) {
    let width = LOG_WIDTH;
    Object.defineProperty(log, 'clientWidth', { get: () => (log.style.display === 'none' ? 0 : width), configurable: true });
    (log as Any).__setWidth = (w: number) => { width = w; };
  }
  return rig;
}

afterEach(() => {
  setChatCoordClickHandler(null);
  restoreGetContext?.();
  restoreGetContext = null;
  resetEdition();
  vi.restoreAllMocks();
  if (!installed) return;
  installed = false;
  const g = globalThis as Record<string, unknown>;
  for (const key of DOM_GLOBALS) g[key] = saved[key];
});

/** The drawn row canvases of a log whose source text contains `needle`. */
function rowsOf(log: HTMLElement, needle: string): HTMLCanvasElement[] {
  // DreamWeave wraps each drawn run (data-ac-chat-*) in a text-layer div; the upstream edition's run is the canvas itself.
  return [...log.querySelectorAll<HTMLElement>('[data-ac-chat-text]')]
    .filter((e) => (e.dataset.acChatText ?? '').includes(needle))
    .map((e) => (e.tagName === 'CANVAS' ? e : e.querySelector('canvas')) as HTMLCanvasElement);
}
/** The node that carries a canvas's run keys: its text-layer wrapper, else the canvas. */
const runOf = (c: HTMLElement): HTMLElement => (c.closest('.dw-chat-run') as HTMLElement | null) ?? c;
/** The /tell name links (text-layer spans) in the rows of `log` whose source text contains `needle`. */
const nameSpans = (log: HTMLElement, needle: string): HTMLElement[] =>
  [...log.querySelectorAll<HTMLElement>('[data-ac-chat-text]')]
    .filter((e) => (e.dataset.acChatText ?? '').includes(needle))
    .flatMap((e) => [...e.querySelectorAll<HTMLElement>('.dw-chat-name')]);
function clickSpan(el: HTMLElement): Event {
  const ev = new domWindow.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(ev);
  return ev;
}
const rowOf = (log: HTMLElement, needle: string): HTMLCanvasElement => {
  const rows = rowsOf(log, needle);
  expect(rows.length).toBe(1);
  return rows[0];
};
const linksOf = (c: HTMLElement): Array<{ kind: string; start: number; length: number; value: string }> => JSON.parse(runOf(c).dataset.acLinks ?? '[]');
/** Underline fills: 1 px tall, on the baseline row of a 10 px line. */
const underlines = (r: Rig, c: HTMLElement) => r.fills(c).filter((f) => f.h === 1);

interface PointerOpts { shift?: boolean }
/** Dispatch a click on `el` at canvas point (x, y) (happy-dom has no layout, so the canvas box is at 0,0 and 1:1). */
function clickAt(el: HTMLElement, x: number, y: number, o: PointerOpts = {}): Event {
  const ev = new domWindow.MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y, shiftKey: !!o.shift });
  el.dispatchEvent(ev);
  return ev;
}
function moveAt(el: HTMLElement, x: number, y: number): void {
  el.dispatchEvent(new domWindow.MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
}
const centre = (c: HTMLElement, i = 0): { x: number; y: number } => {
  const r = chatLinkRects(c)![i];
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
};

/** The sender argument of addSystemMessage (7th): a player (guid in the player range), and a channel broadcast's name only. */
const OSSIN = { name: 'Ossin', guid: 0x50000001 };
const OSSIN_CHANNEL = { name: 'Ossin', guid: 0, guidUnknown: true };

describe('chat links - drawing', () => {
  it('coordinates in any line are an underlined link (value is the matched text); the link is stored on the run', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('You are at 1.5S, 2.5W', '#ff8800', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'You are at');
    expect(linksOf(row)).toEqual([{ kind: 'coords', start: 11, length: 10, value: '1.5S, 2.5W' }]);
    const u = underlines(r, row);
    expect(u).toHaveLength(1);
    expect(u[0].x).toBe(r.renderer.measureText('You are at '));
    expect(u[0].w).toBe(r.renderer.measureText('1.5S, 2.5W'));
    expect(u[0].style).toBe('#ff8800'); // underline only: the line's own colour
    expect(chatLinkRects(row)).toHaveLength(1);
  });

  it('a player\'s name is NOT a canvas link: it is the text layer\'s /tell span (one source for names), beside any coordinate link', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin says, "meet 12.3N, 45.6E"', '#ffffff', ChatMessageType.Speech, 0, null, null, OSSIN);
    const row = rowOf(r.logOf('main'), 'meet');
    expect(linksOf(row)).toEqual([{ kind: 'coords', start: 18, length: 12, value: '12.3N, 45.6E' }]);
    expect(underlines(r, row)).toHaveLength(1); // the coordinates only
    expect(nameSpans(r.logOf('main'), 'meet').map((n) => n.textContent)).toEqual(['Ossin']);
  });

  it('names are /tell spans for a say, a tell, a channel line and an allegiance line; none for your own line or an NPC', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const log = r.logOf('main');
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    r.ui.addSystemMessage('You say, "hello"', '#ffffff', ChatMessageType.Speech, 0, null, null, { ...OSSIN, name: 'Me', self: true });
    r.ui.addSystemMessage('Old Gus says, "welcome"', '#ffffff', ChatMessageType.Speech, 0, null, null, { name: 'Old Gus', guid: 0x7a000001 });
    expect(nameSpans(log, 'Ossin tells you').map((n) => n.textContent)).toEqual(['Ossin']);
    expect(nameSpans(log, '[Fellowship]').map((n) => n.textContent)).toEqual(['Ossin']);
    expect(nameSpans(log, 'You say')).toEqual([]);
    expect(nameSpans(log, 'Old Gus')).toEqual([]);
  });

  it('a multi-line message links coordinates per row', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "x"\nsecond 3.0N, 4.0E', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    expect(linksOf(rowOf(r.logOf('main'), 'Ossin tells'))).toEqual([]);
    expect(linksOf(rowOf(r.logOf('main'), 'second'))).toEqual([{ kind: 'coords', start: 7, length: 10, value: '3.0N, 4.0E' }]);
  });
});

describe('chat links - canvas point', () => {
  it('maps a client point to canvas pixels through the on-screen box (a HUD scaled to half size)', () => {
    // 300x10 canvas shown 150x5 at (100, 50): client (175, 52.5) is 75 px right, 2.5 px down = canvas (150, 5).
    expect(canvasPoint({ left: 100, top: 50, width: 150, height: 5 }, 300, 10, 175, 52.5)).toEqual({ x: 150, y: 5 });
    // Shown at its pixel size: just the offset.
    expect(canvasPoint({ left: 100, top: 50, width: 300, height: 10 }, 300, 10, 175, 52.5)).toEqual({ x: 75, y: 2.5 });
    // No layout (a zero box): 1:1 from the origin.
    expect(canvasPoint({ left: 0, top: 0, width: 0, height: 0 }, 300, 10, 7, 3)).toEqual({ x: 7, y: 3 });
  });
});

describe('chat links - client rectangle', () => {
  it('is the inverse of canvasPoint through the on-screen box (a half-size HUD, a full-size one, no layout)', () => {
    const half = { left: 100, top: 50, width: 150, height: 5 };
    expect(clientRect(half, 300, 10, { x: 40, y: 2, w: 60, h: 10 })).toEqual({ left: 120, top: 51, width: 30, height: 5 });
    const full = { left: 100, top: 50, width: 300, height: 10 };
    expect(clientRect(full, 300, 10, { x: 40, y: 2, w: 60, h: 10 })).toEqual({ left: 140, top: 52, width: 60, height: 10 });
    expect(clientRect({ left: 0, top: 0, width: 0, height: 0 }, 300, 10, { x: 7, y: 3, w: 4, h: 5 })).toEqual({ left: 7, top: 3, width: 4, height: 5 });
    // Round trip: a canvas point inside the rectangle maps to a client point inside the client rectangle, and back.
    const rc = clientRect(half, 300, 10, { x: 40, y: 2, w: 60, h: 10 });
    const back = canvasPoint(half, 300, 10, rc.left + rc.width / 2, rc.top + rc.height / 2);
    expect(back).toEqual({ x: 70, y: 7 });
  });
});

describe('chat links - coordinate matches', () => {
  it('links real pairs, however punctuated, but not one glued to a following letter or digit', () => {
    const values = (t: string): string[] => coordLinks(t).map((l) => l.value);
    expect(values('meet at 12.3N, 45.6E')).toEqual(['12.3N, 45.6E']);
    expect(values('at 0.5S 33.1W now')).toEqual(['0.5S 33.1W']);
    expect(values('(12.3N, 45.6E).')).toEqual(['12.3N, 45.6E']);
    expect(values('go 12.3N, 45.6E, then')).toEqual(['12.3N, 45.6E']);
    // No trailing word boundary in the pattern: the East of "2.5East" would otherwise be a link end.
    expect(values('Cooldown 1.5s 2e remaining')).toEqual([]);
    expect(values('at 12.3N, 45E')).toEqual([]);
    expect(values('1.5N, 2.5East')).toEqual([]);
    expect(values('1.5N, 2.5Ex')).toEqual([]);
    expect(values('1.5N, 2.5E2')).toEqual([]);
  });
});

describe('chat links - name clicks (the text layer\'s /tell span, routed to the hosting window\'s entry)', () => {
  it('fills "/tell Name, " in the main entry, focuses it, caret at the end, sends nothing', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    clickSpan(nameSpans(r.logOf('main'), 'Ossin tells you')[0]);
    const entry = r.entry();
    expect(entry.value).toBe('/tell Ossin, ');
    expect(domWindow.document.activeElement).toBe(entry);
    expect(entry.selectionStart).toBe(entry.value.length);
    expect(entry.selectionEnd).toBe(entry.value.length);
    expect(r.sent).toEqual([]); // fill only
  });

  it('a name click in the main entry refreshes the command list like the upstream prefill does; a floaty\'s own entry does not', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    let refreshed = 0;
    r.ui.chatSuggest = { refresh: () => { refreshed++; } };
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    clickSpan(nameSpans(r.logOf('main'), 'Ossin says')[0]);
    expect(refreshed).toBe(1);
    r.ui.popOutChatTab(3);
    clickSpan(nameSpans(r.logOf(3), 'Ossin says')[0]);
    expect(refreshed).toBe(1); // the popped window's entry has no command list
    expect(r.floatyEntry(3).value).toBe('/tell Ossin, ');
  });

  it('after the name click the normal send path works: Enter sends the line as a main-entry line', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    clickSpan(nameSpans(r.logOf('main'), 'Ossin tells you')[0]);
    r.entry().value += 'on my way';
    r.entry().dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(r.sent).toEqual(['/tell Ossin, on my way']);
    expect(r.ui.commandFromMainEntry).toBe(true); // the talk-focus gate still reads the main entry
  });

  it('a click in a docked tab (tab 3, selected) fills the MAIN entry, whatever the active tab', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    r.ui.selectChatTab(3);
    clickSpan(nameSpans(r.logOf(3), 'Ossin says')[0]);
    expect(r.entry().value).toBe('/tell Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.entry());
    expect(r.floatyEntry(3).value).toBe('');
  });

  it('tabs on, tab 3 popped out: a click in its log fills that window\'s OWN entry, not the main one', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    expect(r.ui.popOutChatTab(3)).toBe(true);
    clickSpan(nameSpans(r.logOf(3), 'Ossin says')[0]);
    expect(r.floatyEntry(3).value).toBe('/tell Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.floatyEntry(3));
    expect(r.entry().value).toBe('');
    // A docked tab's log still resolves to the main entry.
    r.ui.addSystemMessage('Ossin says, "hi"', '#ffffff', ChatMessageType.Speech, 0, null, null, OSSIN);
    clickSpan(nameSpans(r.logOf('main'), 'Ossin says, "hi"')[0]);
    expect(r.entry().value).toBe('/tell Ossin, ');
  });

  it('Main popped out: a click in the main log (now in its own window) fills THAT window\'s entry; docked again, the main entry', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin says, "hi"', '#ffffff', ChatMessageType.Speech, 0, null, null, OSSIN);
    expect(r.ui.popOutChatTab('main')).toBe(true);
    const mainPopped = r.ui.chatTabMainFloaty.panelEl.querySelector('input') as HTMLInputElement;
    expect(mainPopped).toBeTruthy();
    expect(mainPopped).not.toBe(r.entry());
    expect(r.ui.chatTabMainFloaty.panelEl.contains(r.logOf('main'))).toBe(true);
    clickSpan(nameSpans(r.logOf('main'), 'Ossin says, "hi"')[0]);
    expect(mainPopped.value).toBe('/tell Ossin, ');
    expect(domWindow.document.activeElement).toBe(mainPopped);
    expect(r.entry().value).toBe('');
    mainPopped.value = '';
    expect(r.ui.dockChatTab('main')).toBe(true);
    clickSpan(nameSpans(r.logOf('main'), 'Ossin says, "hi"')[0]);
    expect(r.entry().value).toBe('/tell Ossin, ');
    expect(mainPopped.value).toBe('');
  });

  it('tabs off: a click in a floaty window fills THAT window\'s own entry, and the main log\'s fills the main entry', async () => {
    const r = await buildRig({ flag: false, edition: 'dreamweave' });
    expect(r.ui.chatTabsHosted).toBe(false);
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    clickSpan(nameSpans(r.logOf(3), 'Ossin says')[0]);
    expect(r.floatyEntry(3).value).toBe('/tell Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.floatyEntry(3));
    expect(r.entry().value).toBe('');
    clickSpan(nameSpans(r.logOf('main'), 'Ossin says')[0]);
    expect(r.entry().value).toBe('/tell Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.entry());
  });
});

describe('chat links - coordinate clicks', () => {
  const COORD_LINE = 'meet at 12.3N, 45.6E soon';

  it('a coordinate click calls the hook with the text, the parsed position and the modifiers', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const p = centre(row);
    const ev = clickAt(row, p.x, p.y, { shift: true });
    const rect = chatLinkRects(row)![0];
    // No layout in happy-dom (a zero box): the client rectangle is the canvas rectangle, 1:1.
    expect(got).toEqual([{
      value: '12.3N, 45.6E', coords: { ns: 12.3, ew: 45.6 }, modifiers: { shift: true, ctrl: false, alt: false, meta: false },
      clientX: p.x, clientY: p.y, rect: { left: rect.x, top: rect.y, width: rect.w, height: rect.h },
    }]);
    expect(ev.defaultPrevented).toBe(true);
    expect(r.entry().value).toBe(''); // a coordinate click does not touch the entry
    setChatCoordClickHandler(null);
    clickAt(row, p.x, p.y);
    expect(got).toHaveLength(1);
  });

  it('the hook gets the click position and the link\'s box in CLIENT pixels, mapped back through a scaled canvas box', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    // A HUD scaled to half size: the canvas (wrap width x one 10 px row) is shown at half that size at (100, 50).
    expect(row.height).toBe(10);
    const shown = { left: 100, top: 50, width: row.width / 2, height: 5 };
    row.getBoundingClientRect = () => ({ ...shown, right: shown.left + shown.width, bottom: 55, x: 100, y: 50, toJSON() {} }) as DOMRect;
    const rect = chatLinkRects(row)![0];
    // The pointer in the middle of the link: canvas (cx, 5) is client (100 + cx / 2, 50 + 5 / 2).
    const cx = rect.x + rect.w / 2;
    clickAt(row, 100 + cx / 2, 52.5);
    expect(got).toHaveLength(1);
    expect(got[0].clientX).toBe(100 + cx / 2);
    expect(got[0].clientY).toBe(52.5);
    expect(got[0].rect).toEqual({ left: 100 + rect.x / 2, top: 50, width: rect.w / 2, height: 5 });
  });

  it('on a scaled HUD, a click on the wrapper\'s text-layer span (where the pointer lands) gets the same client box', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const wrapper = runOf(row);
    expect(wrapper.classList.contains('dw-chat-run')).toBe(true);
    const span = wrapper.querySelector<HTMLElement>('.dw-tl-p')!;
    expect(span).toBeTruthy();
    const box = { left: 100, top: 50, width: row.width / 2, height: 5 };
    row.getBoundingClientRect = () => ({ ...box, right: box.left + box.width, bottom: 55, x: 100, y: 50, toJSON() {} }) as DOMRect;
    const rect = chatLinkRects(row)![0];
    const cx = rect.x + rect.w / 2;
    clickAt(span, 100 + cx / 2, 52.5); // the target is the span, not the canvas
    expect(got).toHaveLength(1);
    expect(got[0].value).toBe('12.3N, 45.6E');
    expect(got[0].clientX).toBe(100 + cx / 2);
    expect(got[0].rect).toEqual({ left: 100 + rect.x / 2, top: 50, width: rect.w / 2, height: 5 });
  });

  it('a coordinate pair wrapped over two lines: clicking each segment gives its own, different box', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    const log = r.logOf('main');
    r.ui.addSystemMessage('Ossin says, "come to 12.3N, 45.6E quickly before the drudges get there please friend"', '#ffffff', ChatMessageType.Speech, 0, null, null, OSSIN);
    (log as Any).__setWidth(100); // narrow: the pair breaks across two rows
    r.ui.rewrapChatLog(log);
    const row = rowOf(log, 'come to');
    const rects = chatLinkRects(row)!;
    expect(rects.length).toBeGreaterThan(1);
    // A half-size HUD, so the boxes are client pixels and not just the canvas ones.
    const box = { left: 30, top: 10, width: row.width / 2, height: row.height / 2 };
    row.getBoundingClientRect = () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height, x: 30, y: 10, toJSON() {} }) as DOMRect;
    const span = runOf(row).querySelector<HTMLElement>('.dw-tl-p')!;
    for (const rc of rects) clickAt(span, box.left + (rc.x + rc.w / 2) / 2, box.top + (rc.y + rc.h / 2) / 2);
    expect(got).toHaveLength(rects.length);
    expect(got.map((g) => g.value)).toEqual(rects.map(() => '12.3N, 45.6E'));
    got.forEach((g, i) => expect(g.rect).toEqual({ left: box.left + rects[i].x / 2, top: box.top + rects[i].y / 2, width: rects[i].w / 2, height: rects[i].h / 2 }));
    expect(got[0].rect).not.toEqual(got[1].rect);
    expect(got[0].rect.top).not.toBe(got[1].rect.top); // two rows
  });

  it('a click on the text layer\'s span above the canvas (where the pointer really lands) reaches the hook too', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const span = runOf(row).querySelector<HTMLElement>('.dw-tl-p')!;
    expect(span).toBeTruthy();
    expect(span.parentElement!.parentElement).toBe(runOf(row)); // the span is NOT inside the canvas's own subtree
    const p = centre(row);
    const ev = clickAt(span, p.x, p.y);
    expect(got.map((g) => g.value)).toEqual(['12.3N, 45.6E']);
    expect(ev.defaultPrevented).toBe(true);
    clickAt(span, 1, 5); // off the link on the same span: nothing
    expect(got).toHaveLength(1);
  });

  it('a click that ends a text selection keeps the selection: no coordinate hook', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const span = runOf(row).querySelector<HTMLElement>('.dw-tl-p')!;
    const sel = { isCollapsed: false, toString: () => 'meet' };
    vi.spyOn(domWindow.document, 'getSelection').mockReturnValue(sel as unknown as Selection);
    const p = centre(row);
    const ev = clickAt(span, p.x, p.y);
    expect(got).toEqual([]);
    expect(ev.defaultPrevented).toBe(false);
  });

  it('with no hook a coordinate click does not throw (and is still a swallowed link click)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const p = centre(row);
    expect(() => clickAt(row, p.x, p.y)).not.toThrow();
  });

  it('a throwing hook does not break the click', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setChatCoordClickHandler(() => { throw new Error('pins broke'); });
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const p = centre(row);
    expect(() => clickAt(row, p.x, p.y)).not.toThrow();
  });

  it('the coordinate rectangle is where measureText puts the pair, and only there', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const x0 = r.renderer.measureText('meet at ');
    const w = r.renderer.measureText('12.3N, 45.6E');
    const rect = chatLinkRects(row)![0];
    expect([rect.x, rect.y, rect.w, rect.h]).toEqual([x0, 0, w, 10]);
    setChatCoordClickHandler(() => {});
    expect(clickAt(row, x0 + w - 1, 5).defaultPrevented).toBe(true);
    expect(clickAt(row, x0 + w + 1, 5).defaultPrevented).toBe(false); // the space after the pair
    expect(clickAt(row, x0 + 2, 15).defaultPrevented).toBe(false); // below the line
  });

  it('a click off a link keeps today\'s behaviour: not prevented, and it still bubbles', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    r.ui.addSystemMessage('plain system line', '#ffffff', ChatMessageType.Broadcast);
    const log = r.logOf('main');
    let bubbled = 0;
    log.parentElement!.addEventListener('click', () => { bubbled++; });
    const linkRow = rowOf(log, 'meet at');
    const plainRow = rowOf(log, 'plain system');
    const offLink = clickAt(linkRow, 2, 5);
    const plain = clickAt(plainRow, 3, 3);
    const onLog = clickAt(log, 3, 3);
    expect([offLink.defaultPrevented, plain.defaultPrevented, onLog.defaultPrevented]).toEqual([false, false, false]);
    expect(bubbled).toBe(3);
    expect(r.entry().value).toBe('');
  });

  it('the pointer cursor shows over a link only (and the text layer\'s spans follow), and goes away off it and on leaving', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const log = r.logOf('main');
    const row = rowOf(log, 'meet at');
    const rect = chatLinkRects(row)![0];
    expect(log.style.cursor).toBe('');
    expect(log.classList.contains(CHAT_LINK_HOVER_CLASS)).toBe(false);
    moveAt(row, rect.x + rect.w / 2, 5);
    expect(log.style.cursor).toBe('pointer');
    expect(log.classList.contains(CHAT_LINK_HOVER_CLASS)).toBe(true); // the CSS rule that turns the spans' text cursor into a pointer
    moveAt(row, rect.x + rect.w + 30, 5);
    expect(log.style.cursor).toBe('');
    expect(log.classList.contains(CHAT_LINK_HOVER_CLASS)).toBe(false);
    moveAt(row, rect.x + 1, 5);
    expect(log.style.cursor).toBe('pointer');
    log.dispatchEvent(new domWindow.MouseEvent('mouseleave'));
    expect(log.style.cursor).toBe('');
  });

  it('a scroll of the log drops a stale pointer cursor (no mousemove follows when the text moves under a still pointer)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(COORD_LINE, '#ffffff', ChatMessageType.Broadcast);
    const log = r.logOf('main');
    const row = rowOf(log, 'meet at');
    const rect = chatLinkRects(row)![0];
    moveAt(row, rect.x + 2, 5);
    expect(log.style.cursor).toBe('pointer');
    log.dispatchEvent(new domWindow.Event('scroll'));
    expect(log.style.cursor).toBe('');
    moveAt(row, rect.x + 2, 5); // the pointer is still over a link after the scroll: the next move shows it again
    expect(log.style.cursor).toBe('pointer');
  });

  it('one click, one mousemove and one mouseleave listener per log (all five), added at build, none per line', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    expect(r.logListeners()).toEqual(Array.from({ length: 5 }, () => ({ click: 1, mousemove: 1, mouseleave: 1 })));
    const log = r.logOf('main');
    const add = vi.spyOn(log, 'addEventListener');
    const rowAdd = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    for (let i = 0; i < 20; i++) r.ui.addSystemMessage(`line ${i} 1.0N, 2.0E`, '#ffffff', ChatMessageType.Broadcast);
    expect(add).not.toHaveBeenCalled();
    expect(rowAdd).not.toHaveBeenCalled();
    expect(rowsOf(log, 'line ')).toHaveLength(20);
  });
});

describe('chat links - rewrap and refont', () => {
  const LONG = 'Ossin says, "come to 12.3N, 45.6E quickly before the drudges get there please friend"';

  it('a rewrap (the log resized) draws the links again from the new layout, and they still click', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(LONG, '#ffffff', ChatMessageType.Speech, 0, null, null, OSSIN);
    const log = r.logOf('main');
    const before = rowOf(log, 'come to');
    const beforeRects = chatLinkRects(before)!;
    // Narrow enough that the line wraps into several rows and the coordinate pair breaks across two.
    (log as Any).__setWidth(100);
    expect(r.ui.rewrapChatLog(log)).toBeGreaterThan(0);
    const after = rowOf(log, 'come to');
    expect(after).not.toBe(before);
    expect(after.height).toBeGreaterThan(before.height);
    expect(linksOf(after)).toEqual(linksOf(before));
    const rects = chatLinkRects(after)!;
    expect(rects).not.toBe(beforeRects);
    // The rectangles are the layout pass's, for the new width: the same ones a fresh layout of the same runs gives.
    const fresh = r.renderer.layoutWrappedRuns(
      [{ text: 'Ossin says, "come to ' }, { text: '12.3N, 45.6E' }, { text: ' quickly before the drudges get there please friend"' }], r.ui.constructor.chatLogWrapWidth(log), 2, { scale: 1 });
    expect(rects.map((x) => [x.link.kind, x.x, x.y, x.w, x.h])).toEqual(fresh.rects[1].map((q) => ['coords', q.x, q.y, q.w, q.h]));
    expect(rects.length).toBeGreaterThan(1); // the pair wrapped: one rect per line
    // Underlines were redrawn for the new layout too (one per link rect).
    expect(underlines(r, after)).toHaveLength(rects.length);
    // A click on the SECOND row of the wrapped coordinates reaches the hook.
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    const second = rects[1];
    clickAt(after, second.x + second.w / 2, second.y + second.h / 2);
    expect(got.map((g) => g.value)).toEqual(['12.3N, 45.6E']);
    // The box is the clicked line's segment of the pair, not the whole wrapped link.
    expect(got[0].rect).toEqual({ left: second.x, top: second.y, width: second.w, height: second.h });
    expect(got[0].rect).not.toEqual({ left: rects[0].x, top: rects[0].y, width: rects[0].w, height: rects[0].h });
    // ...and the name span of the rewrapped run still fills the entry.
    clickSpan(nameSpans(log, 'come to')[0]);
    expect(r.entry().value).toBe('/tell Ossin, ');
  });

  it('a rewrap in a hidden-tab log keeps its links (hidden logs still wrap)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go to 1.0N, 2.0E"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    const log = r.logOf(3);
    expect(log.style.visibility).toBe('hidden');
    (log as Any).__setWidth(120);
    r.ui.rewrapChatLog(log);
    const row = rowOf(log, 'Ossin says');
    expect(linksOf(row)).toHaveLength(1);
    expect(chatLinkRects(row)!.length).toBeGreaterThan(0);
    expect(nameSpans(log, 'Ossin says')).not.toEqual([]); // and the text layer's name link
  });

  it('a refont (the chat font changed) draws the links again with the new font, hit rectangles included', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "go 12.3N, 45.6E"', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    const log = r.logOf('main');
    const before = rowOf(log, 'Ossin tells you');
    const wideFont = readyRenderer(2);
    r.ui.chatFontRenderer = wideFont;
    expect(r.ui.refontChatLog(log)).toBeGreaterThan(0);
    const after = rowOf(log, 'Ossin tells you');
    expect(after).not.toBe(before);
    expect(linksOf(after)).toEqual(linksOf(before));
    const rects = chatLinkRects(after)!;
    expect(rects).toHaveLength(1);
    expect(rects[0].w).toBe(wideFont.measureText('12.3N, 45.6E'));
    expect(rects[0].w).toBeGreaterThan(chatLinkRects(before)![0].w);
    expect(underlines(r, after)).toHaveLength(1);
    // The new rectangles are the ones that click.
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    clickAt(after, rects[0].x + rects[0].w - 1, 5);
    expect(got.map((g) => g.value)).toEqual(['12.3N, 45.6E']);
    // The name span survives the refont and still fills the entry.
    clickSpan(nameSpans(log, 'Ossin tells you')[0]);
    expect(r.entry().value).toBe('/tell Ossin, ');
  });

  it('applyChatFont-style refont of EVERY chat log keeps the links of floaty logs too', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go 1.0N, 2.0E"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    r.ui.chatFontRenderer = readyRenderer(1);
    for (const log of r.ui.chatLogElements()) r.ui.refontChatLog(log);
    for (const tab of ['main', 3] as const) {
      const row = rowOf(r.logOf(tab), 'Ossin says');
      expect(chatLinkRects(row)).toHaveLength(1);
      expect(chatLinkRects(row)![0].w).toBe(readyRenderer(1).measureText('1.0N, 2.0E'));
    }
  });
});

describe('chat links - the upstream edition', () => {
  it('draws no links and listens to nothing', async () => {
    const r = await buildRig({ flag: false, edition: 'webac' });
    const log = r.logOf('main');
    r.ui.addSystemMessage('Ossin tells you, "go 12.3N, 45.6E"', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, OSSIN_CHANNEL);
    for (const row of rowsOf(log, 'Ossin')) {
      expect(runOf(row).dataset.acLinks).toBeUndefined();
      expect(chatLinkRects(row)).toBeUndefined();
      expect(underlines(r, row)).toEqual([]);
    }
    expect(rowsOf(log, 'Ossin').length).toBe(2);
    expect(r.logListeners()).toEqual(Array.from({ length: 5 }, () => ({ click: 0, mousemove: 0, mouseleave: 0 })));
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    const row = rowOf(log, 'Ossin tells you');
    const ev = clickAt(row, 3, 5);
    moveAt(row, 3, 5);
    expect(ev.defaultPrevented).toBe(false);
    expect(r.entry().value).toBe('');
    expect(log.style.cursor).toBe('');
    expect(got).toEqual([]);
    // Rewrap and refont in the upstream edition leave no link state behind either.
    (log as Any).__setWidth(80);
    r.ui.rewrapChatLog(log);
    r.ui.refontChatLog(log);
    for (const x of rowsOf(log, 'Ossin')) expect(runOf(x).dataset.acLinks).toBeUndefined();
  });

  it('the line text and drawn runs are the retail ones: one plain canvas row per line, no per-link segment', async () => {
    const r = await buildRig({ flag: false, edition: 'webac' });
    r.ui.addSystemMessage('Ossin tells you, "go"', '#ffffff', ChatMessageType.Tell, 0, null, null, OSSIN);
    const row = rowOf(r.logOf('main'), 'Ossin tells you');
    expect(row.dataset.acChatText).toBe('Ossin tells you, "go"');
    expect(r.fills(row)).toEqual([]);
  });
});
