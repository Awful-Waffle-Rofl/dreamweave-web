/**
 * DreamWeave chat tabs - T5, clickable player names and coordinates in chat (GameUI + chatLinks.ts + chatLinkClicks.ts).
 *
 * Drives the real GameUI.renderHUD() (layout-renderer double, the pattern of verify-dreamweave-chat-tabs-host.ts) with
 * a synthetic ready bitmap font on the chat renderer and a recording 2D context, so a line is a real canvas with a real
 * layout pass: the underline is a recorded fillRect, the hit rectangles are the ones the layout reported, a click is a
 * MouseEvent dispatched on the canvas at a point read off those rectangles (and cross-checked against measureText).
 *
 * Covered: a name drawn as an underlined link on a tell, say, fellowship and allegiance line, none on your own line or an
 * NPC's; coordinates; a name click fills "/t Name, " in the right entry (main entry docked, a floaty's own entry when its
 * log is not docked) with focus and the caret at the end and sends nothing; a coordinate click reaches the settable hook
 * (and does nothing without one); clicks off a link keep today's behaviour (not prevented, still bubble); the pointer
 * cursor over links only; links survive a rewrap (resize) and a refont; links work with the tabs on or off; the upstream
 * edition draws no links and listens to nothing.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadDomWindow, installDomGlobals } from './_harness/dom.js';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.js';
import type { ACFont, FontCharDesc } from '../packages/dat-parser/src/file-types/ACFont.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { CHAT_TAB_WINDOW_IDS } from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { channelLinkSender, coordLinks } from '../packages/renderer/src/dreamweave/ui/chatLinks.js';
import { canvasPoint, chatLinkRects, setChatCoordClickHandler, type ChatCoordClick } from '../packages/renderer/src/dreamweave/ui/chatLinkClicks.js';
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
  return [...log.querySelectorAll<HTMLCanvasElement>('canvas')].filter((c) => (c.dataset.acChatText ?? '').includes(needle));
}
const rowOf = (log: HTMLElement, needle: string): HTMLCanvasElement => {
  const rows = rowsOf(log, needle);
  expect(rows.length).toBe(1);
  return rows[0];
};
const linksOf = (c: HTMLElement): Array<{ kind: string; start: number; length: number; value: string }> => JSON.parse(c.dataset.acLinks ?? '[]');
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

const TELL = { kind: 'tell' as const, sender: 'Ossin', message: 'hi there', senderClass: 'player' as const };
const SAY = { kind: 'say' as const, sender: 'Ossin', message: 'hello', senderClass: 'player' as const };

describe('chat links - drawing', () => {
  it('a tell: the sender is an underlined link, in the line colour, with the link stored on the canvas', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ff8800', ChatMessageType.Tell, 0, TELL);
    const row = rowOf(r.logOf('main'), 'Ossin tells you');
    expect(linksOf(row)).toEqual([{ kind: 'name', start: 0, length: 5, value: 'Ossin' }]);
    const u = underlines(r, row);
    expect(u).toHaveLength(1);
    expect(u[0].x).toBe(0);
    expect(u[0].w).toBe(r.renderer.measureText('Ossin'));
    expect(u[0].style).toBe('#ff8800'); // underline only: the line's own colour
    expect(chatLinkRects(row)).toHaveLength(1);
  });

  it('a say line draws the same', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin says, "hello"', '#ffffff', ChatMessageType.Speech, 0, SAY);
    const row = rowOf(r.logOf('main'), 'Ossin says');
    expect(linksOf(row)).toEqual([{ kind: 'name', start: 0, length: 5, value: 'Ossin' }]);
    expect(underlines(r, row)).toHaveLength(1);
  });

  it('a fellowship line (sender in its own argument, not in speech) links the name after "[Fellowship] "', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const lineFilterSeen: unknown[] = [];
    r.ui.chatLineFilter = (l: { speech?: unknown }) => { lineFilterSeen.push(l.speech); return false; };
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    const row = rowOf(r.logOf('main'), '[Fellowship] Ossin');
    expect(linksOf(row)).toEqual([{ kind: 'name', start: 13, length: 5, value: 'Ossin' }]);
    expect(underlines(r, row)).toHaveLength(1);
    expect(lineFilterSeen).toEqual([null]); // Mag-Tools' filters still see no speech on a channel line
  });

  it('an allegiance line links the name after "Your vassal "', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Your vassal Ossin says to you, "yes"', '#ffffff', ChatMessageType.Social, 0, null, null, { sender: 'Ossin' });
    const row = rowOf(r.logOf('main'), 'Your vassal');
    expect(linksOf(row)).toEqual([{ kind: 'name', start: 12, length: 5, value: 'Ossin' }]);
  });

  it('your own line has no link; neither has an NPC, a vendor or a monster', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('You say, "hello"', '#ffffff', ChatMessageType.Speech, 0, { ...SAY, sender: 'Me', self: true });
    r.ui.addSystemMessage('Old Gus says, "welcome"', '#ffffff', ChatMessageType.Speech, 0, { ...SAY, sender: 'Old Gus', senderClass: 'npc' });
    r.ui.addSystemMessage('Merchant Pol says, "buy"', '#ffffff', ChatMessageType.Speech, 0, { ...SAY, sender: 'Merchant Pol', senderClass: 'vendor' });
    for (const needle of ['You say', 'Old Gus says', 'Merchant Pol says']) {
      const row = rowOf(r.logOf('main'), needle);
      expect(row.dataset.acLinks).toBeUndefined();
      expect(chatLinkRects(row)).toBeUndefined();
      expect(r.fills(row)).toEqual([]);
    }
  });

  it('coordinates in any line are a link (value is the matched text), apart from a name link on the same line', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin says, "meet 12.3N, 45.6E"', '#ffffff', ChatMessageType.Speech, 0, SAY);
    const row = rowOf(r.logOf('main'), 'meet');
    expect(linksOf(row)).toEqual([
      { kind: 'name', start: 0, length: 5, value: 'Ossin' },
      { kind: 'coords', start: 18, length: 12, value: '12.3N, 45.6E' },
    ]);
    expect(underlines(r, row)).toHaveLength(2);
    r.ui.addSystemMessage('You are at 1.5S, 2.5W', '#ffffff', ChatMessageType.Broadcast);
    expect(linksOf(rowOf(r.logOf('main'), 'You are at'))).toEqual([{ kind: 'coords', start: 11, length: 10, value: '1.5S, 2.5W' }]);
  });

  it('a multi-line message links per row (name on the first, coordinates on any)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "x"\nsecond 3.0N, 4.0E', '#ffffff', ChatMessageType.Tell, 0, TELL);
    expect(linksOf(rowOf(r.logOf('main'), 'Ossin tells'))).toHaveLength(1);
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

describe('chat links - the channel sender argument', () => {
  it('is the bare name, never a speech object; an empty name (your own echo) is no sender', () => {
    expect(channelLinkSender('Ossin')).toEqual({ sender: 'Ossin' });
    expect(channelLinkSender('')).toBeNull();
    expect(channelLinkSender(undefined)).toBeNull();
    expect(channelLinkSender('Ossin')).not.toHaveProperty('kind'); // a MtChatSpeech has one; Mag-Tools keys off it
  });
});

describe('chat links - clicks', () => {
  it('a name click fills "/t Name, " in the main entry, focuses it, caret at the end, prevents and stops the click, sends nothing', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const log = r.logOf('main');
    const row = rowOf(log, 'Ossin tells you');
    let bubbled = false;
    log.parentElement!.addEventListener('click', () => { bubbled = true; });
    const p = centre(row);
    const ev = clickAt(row, p.x, p.y);
    const entry = r.entry();
    expect(entry.value).toBe('/t Ossin, ');
    expect(domWindow.document.activeElement).toBe(entry);
    expect(entry.selectionStart).toBe(entry.value.length);
    expect(entry.selectionEnd).toBe(entry.value.length);
    expect(ev.defaultPrevented).toBe(true);
    expect(bubbled).toBe(false);
    expect(r.sent).toEqual([]); // fill only
  });

  it('the name rectangle is where measureText puts the name, and only there', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const row = rowOf(r.logOf('main'), 'Ossin tells you');
    const w = r.renderer.measureText('Ossin');
    const rect = chatLinkRects(row)![0];
    expect([rect.x, rect.y, rect.w, rect.h]).toEqual([0, 0, w, 10]);
    expect(clickAt(row, w - 1, 5).defaultPrevented).toBe(true);
    r.entry().value = '';
    expect(clickAt(row, w + 1, 5).defaultPrevented).toBe(false); // the space after the name
    expect(clickAt(row, 2, 15).defaultPrevented).toBe(false); // below the line
    expect(r.entry().value).toBe('');
  });

  it('after the name click the normal send path works: Enter sends the line as a main-entry line', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const row = rowOf(r.logOf('main'), 'Ossin tells you');
    const p = centre(row);
    clickAt(row, p.x, p.y);
    r.entry().value += 'on my way';
    r.entry().dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(r.sent).toEqual(['/t Ossin, on my way']);
    expect(r.ui.commandFromMainEntry).toBe(true); // the talk-focus gate still reads the main entry
  });

  it('a name click in a docked tab (tab 3, selected) fills the MAIN entry, whatever the active tab', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    r.ui.selectChatTab(3);
    const row = rowOf(r.logOf(3), 'Ossin says');
    const p = centre(row);
    clickAt(row, p.x, p.y);
    expect(r.entry().value).toBe('/t Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.entry());
    expect(r.floatyEntry(3).value).toBe('');
  });

  it('tabs on, tab 3 popped out: a click in its log fills that window\'s OWN entry, not the main one', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    expect(r.ui.popOutChatTab(3)).toBe(true);
    const row = rowOf(r.logOf(3), 'Ossin says');
    const p = centre(row);
    clickAt(row, p.x, p.y);
    expect(r.floatyEntry(3).value).toBe('/t Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.floatyEntry(3));
    expect(r.entry().value).toBe('');
    // A docked tab's log still resolves to the main entry.
    r.ui.addSystemMessage('Ossin says, "hi"', '#ffffff', ChatMessageType.Speech, 0, SAY);
    const mainRow = rowOf(r.logOf('main'), 'Ossin says, "hi"');
    const q = centre(mainRow);
    clickAt(mainRow, q.x, q.y);
    expect(r.entry().value).toBe('/t Ossin, ');
  });

  it('Main popped out: a click in the main log (now in its own window) fills THAT window\'s entry; docked again, the main entry', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin says, "hi"', '#ffffff', ChatMessageType.Speech, 0, SAY);
    expect(r.ui.popOutChatTab('main')).toBe(true);
    const mainPopped = r.ui.chatTabMainFloaty.panelEl.querySelector('input') as HTMLInputElement;
    expect(mainPopped).toBeTruthy();
    expect(mainPopped).not.toBe(r.entry());
    expect(r.ui.chatTabMainFloaty.panelEl.contains(r.logOf('main'))).toBe(true);
    let row = rowOf(r.logOf('main'), 'Ossin says, "hi"');
    let p = centre(row);
    clickAt(row, p.x, p.y);
    expect(mainPopped.value).toBe('/t Ossin, ');
    expect(domWindow.document.activeElement).toBe(mainPopped);
    expect(r.entry().value).toBe('');
    mainPopped.value = '';
    expect(r.ui.dockChatTab('main')).toBe(true);
    row = rowOf(r.logOf('main'), 'Ossin says, "hi"');
    p = centre(row);
    clickAt(row, p.x, p.y);
    expect(r.entry().value).toBe('/t Ossin, ');
    expect(mainPopped.value).toBe('');
  });

  it('tabs off: a click in a floaty window fills THAT window\'s own entry, and the main log\'s fills the main entry', async () => {
    const r = await buildRig({ flag: false, edition: 'dreamweave' });
    expect(r.ui.chatTabsHosted).toBe(false);
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    const floatyRow = rowOf(r.logOf(3), 'Ossin says');
    expect(floatyRow.dataset.acLinks).toBeTruthy(); // links do not depend on the tab host
    let p = centre(floatyRow);
    clickAt(floatyRow, p.x, p.y);
    expect(r.floatyEntry(3).value).toBe('/t Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.floatyEntry(3));
    expect(r.entry().value).toBe('');
    const mainRow = rowOf(r.logOf('main'), 'Ossin says');
    p = centre(mainRow);
    clickAt(mainRow, p.x, p.y);
    expect(r.entry().value).toBe('/t Ossin, ');
    expect(domWindow.document.activeElement).toBe(r.entry());
  });

  it('a coordinate click calls the hook with the text, the parsed position and the modifiers', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    r.ui.addSystemMessage('meet at 12.3N, 45.6E soon', '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const p = centre(row);
    const ev = clickAt(row, p.x, p.y, { shift: true });
    expect(got).toEqual([{ value: '12.3N, 45.6E', coords: { ns: 12.3, ew: 45.6 }, modifiers: { shift: true, ctrl: false, alt: false, meta: false } }]);
    expect(ev.defaultPrevented).toBe(true);
    expect(r.entry().value).toBe(''); // a coordinate click does not touch the entry
    setChatCoordClickHandler(null);
    clickAt(row, p.x, p.y);
    expect(got).toHaveLength(1);
  });

  it('with no hook a coordinate click does not throw (and is still a swallowed link click)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('meet at 12.3N, 45.6E soon', '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const p = centre(row);
    expect(() => clickAt(row, p.x, p.y)).not.toThrow();
  });

  it('a throwing hook does not break the click', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setChatCoordClickHandler(() => { throw new Error('pins broke'); });
    r.ui.addSystemMessage('meet at 12.3N, 45.6E soon', '#ffffff', ChatMessageType.Broadcast);
    const row = rowOf(r.logOf('main'), 'meet at');
    const p = centre(row);
    expect(() => clickAt(row, p.x, p.y)).not.toThrow();
  });

  it('a click off a link keeps today\'s behaviour: not prevented, and it still bubbles', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    r.ui.addSystemMessage('plain system line', '#ffffff', ChatMessageType.Broadcast);
    const log = r.logOf('main');
    let bubbled = 0;
    log.parentElement!.addEventListener('click', () => { bubbled++; });
    const linkRow = rowOf(log, 'Ossin tells you');
    const plainRow = rowOf(log, 'plain system');
    const offLink = clickAt(linkRow, chatLinkRects(linkRow)![0].w + 20, 5);
    const plain = clickAt(plainRow, 3, 3);
    const onLog = clickAt(log, 3, 3);
    expect([offLink.defaultPrevented, plain.defaultPrevented, onLog.defaultPrevented]).toEqual([false, false, false]);
    expect(bubbled).toBe(3);
    expect(r.entry().value).toBe('');
  });

  it('the pointer cursor shows over a link only, and goes away off it and on leaving', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const log = r.logOf('main');
    const row = rowOf(log, 'Ossin tells you');
    const w = chatLinkRects(row)![0].w;
    expect(log.style.cursor).toBe('');
    moveAt(row, w / 2, 5);
    expect(log.style.cursor).toBe('pointer');
    moveAt(row, w + 30, 5);
    expect(log.style.cursor).toBe('');
    moveAt(row, 1, 5);
    expect(log.style.cursor).toBe('pointer');
    log.dispatchEvent(new domWindow.MouseEvent('mouseleave'));
    expect(log.style.cursor).toBe('');
  });

  it('a scroll of the log drops a stale pointer cursor (no mousemove follows when the text moves under a still pointer)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "hi there"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const log = r.logOf('main');
    const row = rowOf(log, 'Ossin tells you');
    moveAt(row, 2, 5);
    expect(log.style.cursor).toBe('pointer');
    log.dispatchEvent(new domWindow.Event('scroll'));
    expect(log.style.cursor).toBe('');
    moveAt(row, 2, 5); // the pointer is still over a link after the scroll: the next move shows it again
    expect(log.style.cursor).toBe('pointer');
  });

  it('one click, one mousemove and one mouseleave listener per log (all five), added at build, none per line', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    expect(r.logListeners()).toEqual(Array.from({ length: 5 }, () => ({ click: 1, mousemove: 1, mouseleave: 1 })));
    const log = r.logOf('main');
    const add = vi.spyOn(log, 'addEventListener');
    const rowAdd = vi.spyOn(HTMLElement.prototype, 'addEventListener');
    for (let i = 0; i < 20; i++) r.ui.addSystemMessage(`Ossin tells you, "line ${i} 1.0N, 2.0E"`, '#ffffff', ChatMessageType.Tell, 0, TELL);
    expect(add).not.toHaveBeenCalled();
    expect(rowAdd).not.toHaveBeenCalled();
    expect(rowsOf(log, 'Ossin tells you')).toHaveLength(20);
  });
});

describe('chat links - rewrap and refont', () => {
  const LONG = 'Ossin says, "come to 12.3N, 45.6E quickly before the drudges get there please friend"';

  it('a rewrap (the log resized) draws the links again from the new layout, and they still click', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage(LONG, '#ffffff', ChatMessageType.Speech, 0, SAY);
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
      [{ text: 'Ossin' }, { text: ' says, "come to ' }, { text: '12.3N, 45.6E' }, { text: ' quickly before the drudges get there please friend"' }], r.ui.constructor.chatLogWrapWidth(log), 2, { scale: 1 });
    expect(rects.map((x) => [x.link.kind, x.x, x.y, x.w, x.h])).toEqual([
      ['name', ...[fresh.rects[0][0]].map((q) => [q.x, q.y, q.w, q.h]).flat()],
      ...fresh.rects[2].map((q) => ['coords', q.x, q.y, q.w, q.h]),
    ]);
    expect(rects.filter((x) => x.link.kind === 'coords').length).toBeGreaterThan(1); // the pair wrapped: one rect per line
    // Underlines were redrawn for the new layout too (one per link rect).
    expect(underlines(r, after)).toHaveLength(rects.length);
    // A click on the SECOND row of the wrapped coordinates reaches the hook.
    const got: ChatCoordClick[] = [];
    setChatCoordClickHandler((c) => got.push(c));
    const second = rects.filter((x) => x.link.kind === 'coords')[1];
    clickAt(after, second.x + second.w / 2, second.y + second.h / 2);
    expect(got.map((g) => g.value)).toEqual(['12.3N, 45.6E']);
    // ...and the name still fills the entry.
    const n = rects.find((x) => x.link.kind === 'name')!;
    clickAt(after, n.x + 1, n.y + 1);
    expect(r.entry().value).toBe('/t Ossin, ');
  });

  it('a rewrap in a hidden-tab log keeps its links (hidden logs still wrap)', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    const log = r.logOf(3);
    expect(log.style.visibility).toBe('hidden');
    (log as Any).__setWidth(120);
    r.ui.rewrapChatLog(log);
    const row = rowOf(log, 'Ossin says');
    expect(linksOf(row)).toHaveLength(1);
    expect(chatLinkRects(row)).toHaveLength(1);
  });

  it('a refont (the chat font changed) draws the links again with the new font, hit rectangles included', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('Ossin tells you, "go 12.3N, 45.6E"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const log = r.logOf('main');
    const before = rowOf(log, 'Ossin tells you');
    const wideFont = readyRenderer(2);
    r.ui.chatFontRenderer = wideFont;
    expect(r.ui.refontChatLog(log)).toBeGreaterThan(0);
    const after = rowOf(log, 'Ossin tells you');
    expect(after).not.toBe(before);
    expect(linksOf(after)).toEqual(linksOf(before));
    const rects = chatLinkRects(after)!;
    expect(rects).toHaveLength(2);
    expect(rects[0].w).toBe(wideFont.measureText('Ossin'));
    expect(rects[0].w).toBeGreaterThan(chatLinkRects(before)![0].w);
    expect(underlines(r, after)).toHaveLength(2);
    // The new rectangles are the ones that click.
    clickAt(after, rects[0].w - 1, 5);
    expect(r.entry().value).toBe('/t Ossin, ');
  });

  it('applyChatFont-style refont of EVERY chat log keeps the links of floaty logs too', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    r.ui.chatFontRenderer = readyRenderer(1);
    for (const log of r.ui.chatLogElements()) r.ui.refontChatLog(log);
    for (const tab of ['main', 3] as const) {
      const row = rowOf(r.logOf(tab), 'Ossin says');
      expect(chatLinkRects(row)).toHaveLength(1);
      expect(chatLinkRects(row)![0].w).toBe(readyRenderer(1).measureText('Ossin'));
    }
  });
});

describe('chat links - the upstream edition', () => {
  it('draws no links and listens to nothing', async () => {
    const r = await buildRig({ flag: false, edition: 'webac' });
    const log = r.logOf('main');
    r.ui.addSystemMessage('Ossin tells you, "go 12.3N, 45.6E"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    r.ui.addSystemMessage('[Fellowship] Ossin says, "go"', '#00ff00', ChatMessageType.Fellowship, 0, null, null, { sender: 'Ossin' });
    for (const row of rowsOf(log, 'Ossin')) {
      expect(row.dataset.acLinks).toBeUndefined();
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
    for (const x of rowsOf(log, 'Ossin')) expect(x.dataset.acLinks).toBeUndefined();
  });

  it('the line text and drawn runs are the retail ones: one plain canvas row per line, no per-link segment', async () => {
    const r = await buildRig({ flag: false, edition: 'webac' });
    r.ui.addSystemMessage('Ossin tells you, "go"', '#ffffff', ChatMessageType.Tell, 0, TELL);
    const row = rowOf(r.logOf('main'), 'Ossin tells you');
    expect(row.dataset.acChatText).toBe('Ossin tells you, "go"');
    expect(r.fills(row)).toEqual([]);
  });
});
