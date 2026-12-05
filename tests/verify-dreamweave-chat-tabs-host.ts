/**
 * DreamWeave chat tabs - the docked tab host (GameUI + chatTabs/strip.ts).
 *
 * Drives the real GameUI.renderHUD() with a layout-renderer double (the pattern of
 * verify-floaty-chat-windows.ts). A fresh happy-dom window and GameUI per test, so the code flag,
 * the edition and the strip never leak between cases.
 *
 * Covered: flag off / non-DreamWeave edition = the retail 1-4 buttons and floaty windows, no strip;
 * flag on = a five-tab strip above the window, the five logs stacked in the main text element
 * (inactive ones visibility:hidden, never display:none), the 1-4 buttons hidden; per-tab unseen
 * counts for untargeted (every window whose filter passes) and targeted (one window) lines;
 * selecting clears; one redraw per frame; hidden logs keep wrapping; the typed-line source window,
 * /title and /clear follow the visible tab; PgUp/PgDn, the scrollbar and the new-text indicator
 * follow it too; the main window cannot be moved above the strip.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadDomWindow, installDomGlobals } from './_harness/dom.js';
import { FLOATY_CHAT_WINDOWS, MAIN_CHAT_WINDOW } from '../packages/renderer/src/ui/FloatyChatModel.js';
import { CHAT_TAB_WINDOW_IDS } from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { CHAT_TAB_STRIP_HEIGHT } from '../packages/renderer/src/dreamweave/ui/chatTabs/strip.js';
import { CHAT_TABS_ENABLED } from '../packages/renderer/src/dreamweave/ui/chatTabs/flag.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { ChatMessageType } from '../packages/shared/src/enums/ChatMessageType.js';

const DOM_GLOBALS = [
  'window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event',
  'MouseEvent', 'KeyboardEvent', 'MutationObserver',
] as const;

const BTN_IDS = FLOATY_CHAT_WINDOWS.map((d) => d.buttonElementId);
const TEXT_EL = 0x10000011;
const LOG_WIDTH = 300;
/** The main chat window's test resize grip (right edge). */
const GRIP_ID = 0x7fff0001;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Rig {
  ui: Any;
  win: Any;
  sent: string[];
  frames: Array<() => void>;
  /** Run every queued animation frame. */
  runFrames(): void;
  /** The main chat handle's text element 0x10000011. */
  textEl(): HTMLElement;
  logOf(tab: 'main' | 1 | 2 | 3 | 4): HTMLElement;
  strip(): HTMLElement | null;
  tabEl(id: string): HTMLElement;
  labels(): string[];
  btn(i: number): HTMLElement;
  /** Floaty subtree element ids whose render returns null (a layout that failed to build). */
  failSubtrees: Set<number>;
  /** The options each window passed to wireFloatyWindowBorders, by WindowID (the main chat's resize-drag callbacks). */
  borderOpts: Map<number, Any>;
}

// Warm happy-dom's module cache while the real globals are untouched; later windows are built fresh per rig.
await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
let domWindow: Any;
let installed = false;
const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};

async function buildRig(opts: { flag?: boolean; edition: 'dreamweave' | 'webac'; failSubtrees?: number[] }): Promise<Rig> {
  const failSubtrees = new Set<number>(opts.failSubtrees ?? []);
  domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  installed = true;
  setEdition({ edition: opts.edition, features: { automation: opts.edition === 'webac' } });
  const sent: string[] = [];
  const handles: Any[] = [];
  const makeHandle = (layoutId: number, parent: HTMLElement, o?: { subtreeElementId?: number }) => {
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
    const handle = {
      root, layoutId, subtreeElementId: o?.subtreeElementId,
      texts: new Map<number, string>(),
      clickHandlers: new Map<number, () => void>(),
      elements: { get: (id: number) => getOrCreate(id), set: () => {} },
      setText(id: number, text: string) { handle.texts.set(id, text); },
      setInteractive(id: number, cb?: () => void) { if (cb) handle.clickHandlers.set(id, cb); },
      setVisible(id: number, visible: boolean) { getOrCreate(id).style.display = visible ? '' : 'none'; },
      setState: () => {},
      setFill: () => {}, setPalette: () => {}, setTexture: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => { root.remove(); },
      destroy: () => { root.remove(); },
    };
    // The main chat window gets a right-edge resize grip (a type-9 desc), so a drag can be driven through the real
    // wireFloatyWindowBorders; the root carries the p63/p62/p61/p60 size bounds the wiring reads.
    if (o?.subtreeElementId === MAIN_CHAT_WINDOW.rootElementId) {
      (handle as Any).descs = new Map<number, Any>([
        [MAIN_CHAT_WINDOW.rootElementId, { type: 0, properties: new Map([[63, { valueInt: 300 }], [61, { valueInt: 2000 }], [62, { valueInt: 100 }], [60, { valueInt: 2000 }]]) }],
        [GRIP_ID, { type: 9, properties: new Map([[44, { valueBool: true }]]), states: new Map() }],
      ]);
    }
    handles.push(handle);
    return handle;
  };
  const mod = await import('../packages/renderer/src/ui/GameUI.js');
  const container = domWindow.document.createElement('div');
  domWindow.document.body.appendChild(container);
  const ui: Any = new mod.GameUI(container, { onChatSend: (msg: string) => sent.push(msg) });
  ui.getTexURL = (id: number) => `tex:0x${id.toString(16)}`;
  ui.layoutRenderer = {
    render: (layoutId: number, parent: HTMLElement, o?: { subtreeElementId?: number }) =>
      (o?.subtreeElementId !== undefined && failSubtrees.has(o.subtreeElementId) ? null : makeHandle(layoutId, parent, o)),
    renderPanel: (layoutId: number, parent: HTMLElement) => makeHandle(layoutId, parent),
    getTextureDataURLWithAlpha: () => null,
  };
  const frames: Array<() => void> = [];
  ui.chatTabsRequestFrame = (cb: () => void) => { frames.push(cb); };
  if (opts.flag !== undefined) ui.chatTabsFlag = opts.flag; // undefined: the shipped code flag, untouched
  ui.setChatHistoryScope('acct', 'TabsChar');
  const borderOpts = new Map<number, Any>();
  const wireBorders = ui.wireFloatyWindowBorders.bind(ui);
  ui.wireFloatyWindowBorders = (o: Any) => { borderOpts.set(o.windowId, o); return wireBorders(o); };
  ui.renderHUD();

  const rig: Rig = {
    ui, win: domWindow, sent, frames, failSubtrees, borderOpts,
    runFrames() { const q = frames.splice(0); for (const f of q) f(); },
    textEl: () => ui.chatHandle.elements.get(TEXT_EL) as HTMLElement,
    logOf(tab) {
      return ui.chatLogForWindow(CHAT_TAB_WINDOW_IDS[String(tab)]) as HTMLElement;
    },
    strip: () => domWindow.document.getElementById('chat-tab-strip'),
    tabEl: (id) => domWindow.document.querySelector(`[data-chat-tab="${id}"]`) as HTMLElement,
    labels: () => [...domWindow.document.querySelectorAll('[data-chat-tab]')].map((e: HTMLElement) => e.dataset.chatTabLabel ?? ''),
    btn: (i) => ui.chatHandle.elements.get(BTN_IDS[i]) as HTMLElement,
  };
  // A real layout gives a log its width unless it is display:none - model that, so a log hidden the
  // wrong way would lay its lines out unwrapped (chatLogWrapWidth returns undefined at width 0).
  for (const tab of ['main', 1, 2, 3, 4] as const) {
    const log = rig.logOf(tab);
    if (!log) continue;
    let width = LOG_WIDTH;
    Object.defineProperty(log, 'clientWidth', { get: () => (log.style.display === 'none' ? 0 : width), configurable: true });
    (log as Any).__setWidth = (w: number) => { width = w; };
  }
  return rig;
}

function fakeScroll(log: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop = 0): void {
  let top = scrollTop;
  Object.defineProperty(log, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  Object.defineProperty(log, 'clientHeight', { get: () => clientHeight, configurable: true });
  Object.defineProperty(log, 'scrollTop', { get: () => top, set: (v: number) => { top = v; }, configurable: true });
}

const click = (el: HTMLElement): void => {
  el.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
};
const text = (el: HTMLElement): string => el.textContent ?? '';

afterEach(() => {
  resetEdition();
  if (!installed) return;
  installed = false;
  const g = globalThis as Record<string, unknown>;
  for (const key of DOM_GLOBALS) g[key] = saved[key];
});

describe('chat tabs host - the switch', () => {
  it('the shipped code flag is on: a fresh DreamWeave GameUI hosts the tabs, any other edition keeps the retail windows', async () => {
    expect(CHAT_TABS_ENABLED).toBe(true);
    const dw = await buildRig({ edition: 'dreamweave' }); // no flag override: the shipped constant
    expect(dw.ui.chatTabsFlag).toBe(true);
    expect(dw.strip()).toBeTruthy();
    expect(dw.ui.chatTabsHosted).toBe(true);
    for (let i = 0; i < 4; i++) expect(dw.btn(i).style.display).toBe('none');
    const upstream = await buildRig({ edition: 'webac' });
    expect(upstream.ui.chatTabsFlag).toBe(true); // the constant is on...
    expect(upstream.strip()).toBeNull(); // ...but isDreamWeave() keeps every other edition retail
    expect(upstream.ui.chatTabsHosted).toBe(false);
    for (let i = 0; i < 4; i++) expect(upstream.btn(i).style.display).not.toBe('none');
  });

  it('flag off (DreamWeave): the 1-4 buttons are live, floaty windows keep their own logs, no strip', async () => {
    const r = await buildRig({ flag: false, edition: 'dreamweave' });
    expect(r.strip()).toBeNull();
    for (let i = 0; i < 4; i++) expect(r.btn(i).style.display).not.toBe('none');
    expect(r.ui.chatTabsHosted).toBe(false);
    // Each floaty log still sits inside its own panel, not in the main text element.
    for (const inst of r.ui.floatyChatInstances) {
      expect(r.textEl().contains(inst.logEl)).toBe(false);
      expect(inst.panelEl.contains(inst.logEl)).toBe(true);
    }
    expect(r.textEl().children.length).toBe(1); // only #chat-messages
    // The retail toggle still opens the window.
    r.btn(0).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(r.ui.isFloatyChatWindowOpen(1)).toBe(true);
    // Retail routing, as today: a Fellowship line is in window 3's log and in main, no counts anywhere.
    r.ui.addSystemMessage('Fellow line', '#ffff00', ChatMessageType.Fellowship);
    expect(text(r.logOf(3))).toContain('Fellow line');
    expect(text(r.logOf('main'))).toContain('Fellow line');
  });

  it('flag on but the webac edition: still retail (the isDreamWeave gate)', async () => {
    const r = await buildRig({ flag: true, edition: 'webac' });
    expect(r.strip()).toBeNull();
    for (let i = 0; i < 4; i++) expect(r.btn(i).style.display).not.toBe('none');
    expect(r.ui.chatTabsHosted).toBe(false);
  });
});

describe('chat tabs host - the mounted strip and logs', () => {
  let r: Rig;
  beforeEach(async () => { r = await buildRig({ flag: true, edition: 'dreamweave' }); });

  it('mounts a five-tab strip in #hud-chat, above the window frame', () => {
    const strip = r.strip()!;
    expect(strip).toBeTruthy();
    expect(strip.parentElement!.id).toBe('hud-chat');
    expect(strip.style.top).toBe(`${-CHAT_TAB_STRIP_HEIGHT}px`);
    expect(r.labels()).toEqual(['Main', '1', '2', '3', '4']);
    expect(r.tabEl('main').dataset.chatTabActive).toBe('1');
    expect(r.tabEl('3').dataset.chatTabActive).toBe('0');
    // Retail window titles as tooltips (the default title of window N).
    expect(r.tabEl('1').title).toBe(FLOATY_CHAT_WINDOWS[0].defaultTitle);
    expect(r.tabEl('4').title).toBe(FLOATY_CHAT_WINDOWS[3].defaultTitle);
  });

  it('hides the 1-4 buttons and keeps windows 2..5 closed', () => {
    for (let i = 0; i < 4; i++) expect(r.btn(i).style.display).toBe('none');
    for (const inst of r.ui.floatyChatInstances) expect(inst.panelEl.style.display).toBe('none');
    // (The keyboard toggle pops a tab out: see verify-dreamweave-chat-tabs-popout.ts.)
  });

  it('stacks all five logs as siblings in 0x10000011; only the active one is visible (never display:none)', () => {
    const logs = (['main', 1, 2, 3, 4] as const).map((t) => r.logOf(t));
    expect(r.textEl().children.length).toBe(5);
    for (const log of logs) expect(log.parentElement).toBe(r.textEl());
    expect(logs[0].style.visibility).toBe('visible');
    for (const log of logs.slice(1)) expect(log.style.visibility).toBe('hidden');
    for (const log of logs) expect(log.style.display).not.toBe('none');
  });

  it('a fellowship line lands in tab 3 and bumps its count while tab 1 is active', () => {
    r.ui.addSystemMessage('Fellow line', '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(text(r.logOf(3))).toContain('Fellow line');
    expect(r.labels()).toEqual(['Main', '1', '2', '3 (1)', '4']);
    expect(r.tabEl('3').querySelector('[data-chat-tab-dot]')!.getAttribute('style')).toContain('display: block');
    r.ui.addSystemMessage('Fellow two', '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(r.labels()[3]).toBe('3 (2)');
  });

  it('selecting a tab clears its count and shows its log', () => {
    r.ui.addSystemMessage('Fellow line', '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(r.labels()[3]).toBe('3 (1)');
    click(r.tabEl('3'));
    expect(r.ui.activeChatTab()).toBe(3);
    expect(r.labels()).toEqual(['Main', '1', '2', '3', '4']); // flushed at once, no frame needed
    expect(r.logOf(3).style.visibility).toBe('visible');
    expect(r.logOf('main').style.visibility).toBe('hidden');
    // Lines arriving in the visible tab no longer count.
    r.ui.addSystemMessage('Fellow three', '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(r.labels()[3]).toBe('3');
    // ...and the tab we left now counts (Fellowship is also in Main's filter).
    expect(r.labels()[0]).toBe('Main (1)');
  });

  it('an untargeted line shown in several tabs counts in each non-active one', () => {
    r.ui.optionsSettings.chatWindow2AreaChat = true; // window 3 (tab 2) now also takes Speech
    r.ui.addSystemMessage('Bob says, "hi"', '#ffffff', ChatMessageType.Speech);
    r.runFrames();
    expect(text(r.logOf('main'))).toContain('Bob says'); // active tab: shown, not counted
    expect(text(r.logOf(1))).toContain('Bob says');
    expect(text(r.logOf(2))).toContain('Bob says');
    expect(text(r.logOf(3))).not.toContain('Bob says');
    expect(r.labels()).toEqual(['Main', '1 (1)', '2 (1)', '3', '4']);
  });

  it('a targeted line shows in its window only and counts only there', () => {
    r.ui.addSystemMessage('only here', '#ffffff', ChatMessageType.Speech, CHAT_TAB_WINDOW_IDS['2']);
    r.runFrames();
    expect(text(r.logOf(2))).toContain('only here');
    for (const t of ['main', 1, 3, 4] as const) expect(text(r.logOf(t))).not.toContain('only here');
    expect(r.labels()).toEqual(['Main', '1', '2 (1)', '3', '4']);
  });

  it('caps the label at 99+', () => {
    for (let i = 0; i < 100; i++) r.ui.addSystemMessage(`f${i}`, '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(r.labels()[3]).toBe('3 (99+)');
  });

  it('coalesces label redraws: many lines in one frame cost one flush and one label draw', () => {
    const strip = r.ui.chatTabStrip;
    r.runFrames();
    const flushes = strip.flushCount;
    const draws = strip.labelDrawCount;
    r.frames.length = 0;
    for (let i = 0; i < 25; i++) r.ui.addSystemMessage(`f${i}`, '#ffff00', ChatMessageType.Fellowship);
    expect(r.frames.length).toBe(1); // one frame request for 25 lines
    expect(strip.flushCount).toBe(flushes); // nothing redrawn yet
    r.runFrames();
    expect(strip.flushCount).toBe(flushes + 1);
    expect(strip.labelDrawCount).toBe(draws + 1); // only tab 3's label changed ("3 (25)")
    expect(r.labels()[3]).toBe('3 (25)');
    // A frame with no new lines does no work.
    r.runFrames();
    expect(strip.flushCount).toBe(flushes + 1);
  });

  it('hidden logs still wrap at the dock width, and re-wrap when the window is resized', () => {
    const wrapOf = (log: HTMLElement): number[] =>
      [...log.querySelectorAll<HTMLElement>('[data-ac-wrap-text]')].map((e) => Number(e.dataset.acWrapWidth));
    r.ui.addSystemMessage('a fellowship line that must wrap', '#ffff00', ChatMessageType.Fellowship);
    const hidden = r.logOf(3);
    expect(hidden.style.visibility).toBe('hidden');
    const before = wrapOf(hidden);
    expect(before.length).toBeGreaterThan(0);
    for (const w of before) expect(w).toBeGreaterThan(0); // wrapped, not left unwrapped
    // The window shrinks: every docked log re-wraps, not only the visible one.
    for (const t of ['main', 1, 2, 3, 4] as const) (r.logOf(t) as Any).__setWidth(180);
    r.ui.onMainChatResized();
    const after = wrapOf(hidden);
    expect(after.length).toBe(before.length);
    for (let i = 0; i < after.length; i++) expect(after[i]).toBeLessThan(before[i]);
  });

  it('a line typed in the main entry belongs to the visible tab (source window for /title and /clear)', () => {
    const type = (msg: string) => {
      const input = domWindow.document.getElementById('chat-input') as HTMLInputElement;
      input.value = msg;
      input.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    };
    type('hello');
    expect(r.ui.commandSourceWindowId).toBe(CHAT_TAB_WINDOW_IDS.main);
    click(r.tabEl('2'));
    type('hello again');
    expect(r.ui.commandSourceWindowId).toBe(CHAT_TAB_WINDOW_IDS['2']);
    // Source 3 is not a talk-focus window id, but the entry is the main one: the focus must still apply.
    expect(r.ui.commandFromMainEntry).toBe(true);
    expect(r.sent).toEqual(['hello', 'hello again']);
  });

  it('/clear clears the visible tab only; /title retitles the visible tab', () => {
    for (const t of ['main', 1, 2, 3, 4] as const) r.ui.addSystemMessage(`line-${t}`, '#ffffff', ChatMessageType.Speech, CHAT_TAB_WINDOW_IDS[String(t)]);
    click(r.tabEl('2'));
    const input = domWindow.document.getElementById('chat-input') as HTMLInputElement;
    input.value = '/clear';
    input.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    // main.ts hands the command's source window to the clear / title notices.
    r.ui.clearChatWindow(r.ui.commandSourceWindowId);
    r.ui.setChatWindowTitle(r.ui.commandSourceWindowId, 'Bargains');
    expect(r.logOf(2).children.length).toBe(0);
    for (const t of ['main', 1, 3, 4] as const) expect(text(r.logOf(t))).toContain(`line-${t}`);
    r.runFrames();
    expect(r.tabEl('2').title).toBe('Bargains');
    expect(r.tabEl('1').title).toBe(FLOATY_CHAT_WINDOWS[0].defaultTitle);
  });

  it('PgUp/PgDn, the scrollbar and the new-text indicator follow the visible tab', () => {
    const calls: Array<[HTMLElement, HTMLElement]> = [];
    const orig = r.ui.bindDatScrollbarWidget.bind(r.ui);
    r.ui.bindDatScrollbarWidget = (col: HTMLElement, vp: HTMLElement, ...rest: unknown[]) => { calls.push([col, vp]); return orig(col, vp, ...rest); };
    for (const t of ['main', 3] as const) fakeScroll(r.logOf(t), 1000, 100, 0);
    const indicator = r.ui.chatNewTextIndicator as HTMLElement;
    expect(indicator.style.display).toBe('none');

    // Text arrives in hidden tab 3 while it is scrolled up: the shared indicator stays off the visible log.
    r.ui.addSystemMessage('late fellowship', '#ffff00', ChatMessageType.Fellowship, CHAT_TAB_WINDOW_IDS['3']); // targeted: tab 3 only
    expect(indicator.style.display).toBe('none');

    // Page keys scroll the visible (Main) log only.
    r.ui.scrollChatPanel(1);
    expect(r.logOf('main').scrollTop).toBe(90);
    expect(r.logOf(3).scrollTop).toBe(0);

    // Selecting tab 3: the bar is re-bound to its log, the indicator shows (it has unseen-below text), keys follow.
    click(r.tabEl('3'));
    expect(calls.at(-1)![1]).toBe(r.logOf(3));
    expect(calls.at(-1)![0]).toBe(r.ui.chatHandle.elements.get(0x10000012));
    expect(indicator.style.display).toBe('');
    r.ui.scrollChatPanel(1);
    expect(r.logOf(3).scrollTop).toBe(90);
    expect(r.logOf('main').scrollTop).toBe(90);
    // Clicking the indicator scrolls the VISIBLE log to its end.
    click(indicator);
    expect(r.logOf(3).scrollTop).toBe(1000);
    expect(indicator.style.display).toBe('none');
    expect(r.logOf('main').scrollTop).toBe(90);
  });

  it('a server option re-render while tab 3 is active re-points the scrollbar at the new tab-3 log', () => {
    click(r.tabEl('3'));
    const calls: HTMLElement[] = [];
    const orig = r.ui.bindDatScrollbarWidget.bind(r.ui);
    r.ui.bindDatScrollbarWidget = (col: HTMLElement, vp: HTMLElement, ...rest: unknown[]) => { calls.push(vp); return orig(col, vp, ...rest); };
    r.ui.setServerChatWindowOptions({ chatWindows: new Map() });
    expect(r.ui.activeChatTab()).toBe(3);
    expect(calls.at(-1)).toBe(r.logOf(3));
    expect(r.logOf(3).style.visibility).toBe('visible');
    expect(r.logOf('main').style.visibility).toBe('hidden');
    expect(r.textEl().children.length).toBe(5);
  });

  it('/clear all (and a targeted clear) drops the cleared tabs\' unseen counts and new-text flags', () => {
    r.ui.addSystemMessage('f1', '#ffff00', ChatMessageType.Fellowship);
    r.ui.addSystemMessage('a1', '#ffff00', ChatMessageType.Speech, CHAT_TAB_WINDOW_IDS['1']);
    r.runFrames();
    expect(r.labels()).toEqual(['Main', '1 (1)', '2', '3 (1)', '4']);
    r.ui.clearChatWindow(CHAT_TAB_WINDOW_IDS['3']); // targeted: tab 3 only
    r.runFrames();
    expect(r.labels()).toEqual(['Main', '1 (1)', '2', '3', '4']);
    r.ui.clearChatWindow(0); // /clear all
    r.runFrames();
    expect(r.labels()).toEqual(['Main', '1', '2', '3', '4']);
    expect(r.ui.chatTabNewText.size).toBe(0);
  });

  it('the login option re-render keeps each tab\'s lines, its count and its new-text flag', () => {
    const fake = (t: 'main' | 1 | 2 | 3 | 4) => fakeScroll(r.logOf(t), 1000, 100, 0);
    fake(3);
    r.ui.addSystemMessage('kept line', '#ffff00', ChatMessageType.Fellowship, CHAT_TAB_WINDOW_IDS['3']);
    r.runFrames();
    expect(r.labels()[3]).toBe('3 (1)');
    const oldLog = r.logOf(3);
    expect(r.ui.chatTabNewText.has(oldLog)).toBe(true);
    r.ui.setServerChatWindowOptions({ chatWindows: new Map() });
    const newLog = r.logOf(3);
    expect(newLog).not.toBe(oldLog);
    expect(text(newLog)).toContain('kept line');
    expect(r.labels()[3]).toBe('3 (1)');
    expect(r.ui.chatTabNewText.has(newLog)).toBe(true);
    expect(r.ui.chatTabNewText.has(oldLog)).toBe(false);
    expect(r.textEl().children.length).toBe(5);
  });

  it('lines for the active tab request no strip frame (nothing to redraw)', () => {
    r.runFrames();
    r.frames.length = 0;
    r.ui.addSystemMessage('to main', '#ffffff', ChatMessageType.Broadcast, CHAT_TAB_WINDOW_IDS.main);
    expect(r.frames.length).toBe(0);
    r.ui.addSystemMessage('to tab 3', '#ffffff', ChatMessageType.Broadcast, CHAT_TAB_WINDOW_IDS['3']);
    expect(r.frames.length).toBe(1);
  });

  it('a mousedown on a tab is default-prevented, so the chat entry keeps its focus', () => {
    const ev = new domWindow.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    r.tabEl('2').dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('a resize leaves a scrolled-up hidden log where the reader left it, and keeps an at-end one pinned', () => {
    fakeScroll(r.logOf(2), 1000, 100, 0); // scrolled up
    fakeScroll(r.logOf(3), 1000, 100, 900); // at its end
    r.ui.onMainChatResized();
    expect(r.logOf(2).scrollTop).toBe(0);
    expect(r.logOf(3).scrollTop).toBe(1000);
  });

  it('a resize re-pins the hidden docked Main log too (a rewrap that grows the text keeps an at-end log at its end)', () => {
    click(r.tabEl('3')); // Main is now the hidden log
    expect(r.logOf('main').style.visibility).toBe('hidden');
    const heights = new Map<HTMLElement, number>();
    const grow = (log: HTMLElement, h: number): void => {
      heights.set(log, h);
      Object.defineProperty(log, 'scrollHeight', { get: () => heights.get(log), configurable: true });
    };
    for (const t of ['main', 2, 3] as const) fakeScroll(r.logOf(t), 1000, 100, t === 2 ? 0 : 900);
    // The rewrap changes the layout: every log gets taller.
    const orig = r.ui.rewrapChatLog.bind(r.ui);
    r.ui.rewrapChatLog = (log: HTMLElement) => { grow(log, 1500); return orig(log); };
    r.ui.onMainChatResized();
    expect(r.logOf('main').scrollTop).toBe(1500); // hidden Main, at its end: re-pinned
    expect(r.logOf(3).scrollTop).toBe(1500); // the visible log
    expect(r.logOf(2).scrollTop).toBe(0); // scrolled up: keeps its place
  });

  it('a resize does not re-wrap or re-pin a Main that is popped out (its own window does that)', () => {
    r.ui.popOutChatTab('main');
    expect(r.ui.isChatTabPoppedOut('main')).toBe(true);
    const wrapped: HTMLElement[] = [];
    const orig = r.ui.rewrapChatLog.bind(r.ui);
    r.ui.rewrapChatLog = (log: HTMLElement) => { wrapped.push(log); return orig(log); };
    r.ui.onMainChatResized();
    expect(wrapped).not.toContain(r.logOf('main'));
    expect(wrapped.length).toBeGreaterThan(0); // the docked tabs still re-wrap
  });

  it('a width-resize drag re-wraps only the visible log on each move; the other docked logs re-wrap once when it ends', () => {
    click(r.tabEl('3'));
    const opts = r.borderOpts.get(8)!;
    expect(opts).toBeTruthy();
    const wrapped: HTMLElement[] = [];
    const orig = r.ui.rewrapChatLog.bind(r.ui);
    r.ui.rewrapChatLog = (log: HTMLElement) => { wrapped.push(log); return orig(log); };
    const heights = new Map<HTMLElement, number>();
    for (const t of ['main', 1, 2, 3, 4] as const) {
      const log = r.logOf(t);
      fakeScroll(log, 1000, 100, t === 2 ? 0 : 900); // 2 scrolled up, the rest at their end
      heights.set(log, 1000);
      Object.defineProperty(log, 'scrollHeight', { get: () => heights.get(log), configurable: true });
    }
    opts.onResizeStart();
    // Each move: only the visible (tab 3) log, three moves.
    for (let i = 0; i < 3; i++) {
      for (const log of heights.keys()) heights.set(log, 1500);
      opts.onResize(300 + i, 100);
    }
    expect(wrapped).toEqual([r.logOf(3), r.logOf(3), r.logOf(3)]);
    expect(r.logOf('main').scrollTop).toBe(900); // not touched yet
    // The drag ends: every OTHER docked log re-wraps once, still pinned or placed as before.
    wrapped.length = 0;
    opts.onResizeEnd(302, 100);
    expect(wrapped.length).toBe(4);
    expect(new Set(wrapped)).toEqual(new Set([r.logOf('main'), r.logOf(1), r.logOf(2), r.logOf(4)]));
    expect(r.logOf('main').scrollTop).toBe(1500);
    expect(r.logOf(1).scrollTop).toBe(1500);
    expect(r.logOf(4).scrollTop).toBe(1500);
    expect(r.logOf(2).scrollTop).toBe(0);
  });

  it('five 16-character names with (99+) counts still fit the window: names cut with "...", full text in the tooltip, padding shrinks', () => {
    const names = { main: 'MainMainMainMain1', 1: 'OneOneOneOneOne12', 2: 'TwoTwoTwoTwoTwo12', 3: 'ThreeThreeThree12', 4: 'FourFourFourFour1' } as const;
    for (const [t, n] of Object.entries(names)) r.ui.renameChatTab(t === 'main' ? 'main' : Number(t), n);
    for (const t of [1, 2, 3, 4] as const) {
      for (let i = 0; i < 100; i++) r.ui.addSystemMessage(`line ${i}`, '#ffff00', ChatMessageType.Fellowship, CHAT_TAB_WINDOW_IDS[String(t)]);
    }
    r.runFrames();
    const tabs = [...r.win.document.querySelectorAll('[data-chat-tab]')] as HTMLElement[];
    expect(tabs.length).toBe(5);
    // The widths the strip lays out (the rig has no bitmap font: 6 px per character, as the strip's own fallback).
    const avail = r.ui.mainChatRect().w;
    let total = tabs.length - 1;
    for (const el of tabs) {
      const shown = el.dataset.chatTabShown!;
      const pad = parseInt(el.style.padding.split(' ')[1]);
      total += Math.max(22, shown.length * 6 + 2 * pad + 2 + (el.dataset.chatTabLabel!.includes('(') ? 7 : 0));
    }
    expect(total).toBeLessThanOrEqual(avail);
    // Control: the unfitted strip (full labels, 8 px padding) is far wider than the window.
    let unfitted = tabs.length - 1;
    for (const el of tabs) unfitted += el.dataset.chatTabLabel!.length * 6 + 16 + 2;
    expect(unfitted).toBeGreaterThan(avail);
    for (const el of tabs) {
      const full = el.dataset.chatTabLabel!;
      const shown = el.dataset.chatTabShown!;
      if (shown !== full) {
        expect(shown).toContain('...');
        expect(el.title).toContain(full); // the full name and count in the tooltip
      }
      if (full.includes('(99+)')) expect(shown.endsWith(' (99+)')).toBe(true); // the count is never cut
    }
    expect(tabs.some((el) => el.dataset.chatTabShown !== el.dataset.chatTabLabel)).toBe(true);
    // The strip is clipped at the window width as a last resort.
    expect(r.strip()!.style.maxWidth).toBe('100%');
  });

  it('the tabs refit when the window is resized narrower', () => {
    const shownLen = (): number => [...r.win.document.querySelectorAll('[data-chat-tab]')]
      .reduce((n: number, el: HTMLElement) => n + el.dataset.chatTabShown!.length, 0);
    r.ui.renameChatTab(1, 'AVeryLongTabName123');
    r.ui.renameChatTab(2, 'AVeryLongTabName123');
    r.ui.renameChatTab(3, 'AVeryLongTabName123');
    r.ui.renameChatTab(4, 'AVeryLongTabName123');
    r.runFrames();
    const wide = shownLen();
    r.ui.chatContainer.style.width = '200px';
    r.ui.onMainChatResized();
    r.runFrames();
    expect(shownLen()).toBeLessThan(wide);
  });

  describe('a real resize drag on the main chat window grip', () => {
    /** Mousedown on the grip, one mousemove per clientX, mouseup on the document; returns the log of what happened. */
    const drag = (moves: number[]): string[] => {
      click(r.tabEl('3')); // tab 3 is the visible log
      const c = r.ui.chatContainer as HTMLElement;
      Object.assign(c.style, { left: '10px', top: '300px', width: '410px', height: '100px', bottom: '', right: '' });
      const events: string[] = [];
      const name = (log: HTMLElement): string => (['main', 1, 2, 3, 4] as const).find((t) => r.logOf(t) === log)!.toString();
      const capture = r.ui.captureDockedLogEnds.bind(r.ui);
      r.ui.captureDockedLogEnds = () => { events.push('start'); return capture(); };
      const rewrap = r.ui.rewrapChatLog.bind(r.ui);
      r.ui.rewrapChatLog = (log: HTMLElement) => { events.push(`wrap:${name(log)}`); return rewrap(log); };
      const doc = r.win.document;
      const mouse = (type: string, x: number) => new r.win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 0 });
      (r.ui.chatHandle.elements.get(GRIP_ID) as HTMLElement).dispatchEvent(mouse('mousedown', 100));
      for (const x of moves) { events.push('move'); doc.dispatchEvent(mouse('mousemove', x)); }
      events.push('up');
      doc.dispatchEvent(mouse('mouseup', moves[moves.length - 1]));
      return events;
    };

    it('start, then only the visible log per move, then every other docked log once at the end', () => {
      const ev = drag([120, 140, 160]);
      expect(ev.slice(0, 7)).toEqual(['start', 'move', 'wrap:3', 'move', 'wrap:3', 'move', 'wrap:3']);
      expect(ev[7]).toBe('up');
      expect(ev.slice(8).sort()).toEqual(['wrap:1', 'wrap:2', 'wrap:4', 'wrap:main']); // each hidden log exactly once
      expect(parseInt(r.ui.chatContainer.style.width)).toBe(470);
    });

    it('a drag that ends at its start size rewraps no hidden log (and no stale at-end state is kept)', () => {
      const ev = drag([100, 100]); // back at the start size
      expect(ev).toEqual(['start', 'move', 'wrap:3', 'move', 'wrap:3', 'up']);
      expect(parseInt(r.ui.chatContainer.style.width)).toBe(410);
    });
  });

  it('a right click suppresses the browser menu and calls the replaceable context-menu hook (the tab settings popup by default)', () => {
    const seen: Array<[string | number, number, number]> = [];
    const noop = new domWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 });
    r.tabEl('2').dispatchEvent(noop);
    expect(noop.defaultPrevented).toBe(true); // the browser menu is suppressed whatever the hook does
    r.ui.onChatTabContextMenu = (id: string | number, x: number, y: number) => { seen.push([id, x, y]); };
    r.tabEl('3').dispatchEvent(new domWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 11, clientY: 22 }));
    expect(seen).toEqual([[3, 11, 22]]);
    expect(r.ui.activeChatTab()).toBe('main'); // a right click never selects
  });

  it('the main window cannot be moved or maximised above the strip', () => {
    const chatWindows = new Map<number, Record<string, unknown>>();
    chatWindows.set(8, { x: 0, y: 0, w: 410, h: 100, filter: 0xfbffffffn });
    r.ui.setServerChatWindowOptions({ chatWindows }); // UpdateFromPlayerModule: MoveTo(0, 0)
    expect(parseInt(r.ui.chatContainer.style.top)).toBe(CHAT_TAB_STRIP_HEIGHT);
    r.ui.handleMainChatMaximize();
    expect(parseInt(r.ui.chatContainer.style.top)).toBeGreaterThanOrEqual(CHAT_TAB_STRIP_HEIGHT);
    r.ui.handleMainChatMaximize(); // restore
    expect(parseInt(r.ui.chatContainer.style.top)).toBeGreaterThanOrEqual(CHAT_TAB_STRIP_HEIGHT);
    // The server option blob re-renders the floaty windows: the host re-mounts cleanly, one strip, five logs.
    expect(domWindow.document.querySelectorAll('#chat-tab-strip').length).toBe(1);
    expect(r.textEl().children.length).toBe(5);
    expect(r.ui.chatTabsHosted).toBe(true);
  });
});

describe('chat tabs host - a screen-size re-clamp keeps the strip on screen', () => {
  const put = (r: Rig, y: number): void => {
    const c = r.ui.chatContainer as HTMLElement;
    Object.assign(c.style, { left: '10px', top: `${y}px`, width: '410px', height: '100px', bottom: '', right: '' });
    r.ui.floatyWindowGeometry.set(8, { x: 10, y, w: 410, h: 100 });
  };

  it('the main chat window is clamped to the strip height, not to 0', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    put(r, 0);
    r.ui.reclampFloatyWindowsToScreen();
    expect(parseInt(r.ui.chatContainer.style.top)).toBe(CHAT_TAB_STRIP_HEIGHT);
    put(r, 300);
    r.ui.reclampFloatyWindowsToScreen();
    expect(parseInt(r.ui.chatContainer.style.top)).toBe(300); // a window already below the strip stays
  });

  it('flag off: the main chat window may sit at 0 (retail clamp)', async () => {
    const r = await buildRig({ flag: false, edition: 'dreamweave' });
    put(r, 0);
    r.ui.reclampFloatyWindowsToScreen();
    expect(parseInt(r.ui.chatContainer.style.top)).toBe(0);
  });
});

describe('chat tabs host - the main window geometry is untouched with the flag off', () => {
  it('restore at y=0 stays at 0 and maximise may reach the screen top', async () => {
    const r = await buildRig({ flag: false, edition: 'dreamweave' });
    const chatWindows = new Map<number, Record<string, unknown>>();
    chatWindows.set(8, { x: 0, y: 0, w: 410, h: 100, filter: 0xfbffffffn });
    r.ui.setServerChatWindowOptions({ chatWindows });
    expect(parseInt(r.ui.chatContainer.style.top)).toBe(0);
  });
});

describe('chat tabs host - failure paths fall back to the retail layout', () => {
  it('a floaty window that fails to build at login: no strip, working 1-4 buttons, every log where retail has it', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave', failSubtrees: [FLOATY_CHAT_WINDOWS[2].elementId] });
    expect(r.ui.chatTabsHosted).toBe(false);
    expect(r.strip()).toBeNull();
    expect(r.textEl().children.length).toBe(1);
    expect(r.logOf('main').style.visibility).toBe('');
    for (let i = 0; i < 4; i++) expect(r.btn(i).style.display).not.toBe('none');
    // The buttons are wired, not just visible.
    r.btn(0).dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(r.ui.isFloatyChatWindowOpen(1)).toBe(true);
    // Lines still land in the main log.
    r.ui.addSystemMessage('hello', '#ffffff', ChatMessageType.Speech);
    expect(text(r.logOf('main'))).toContain('hello');
  });

  it('a re-render that cannot build a window un-hosts: strip gone, main log visible (even from tab 3), buttons back', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    click(r.tabEl('3'));
    expect(r.logOf('main').style.visibility).toBe('hidden');
    r.failSubtrees.add(FLOATY_CHAT_WINDOWS[0].elementId);
    r.ui.setServerChatWindowOptions({ chatWindows: new Map() });
    expect(r.ui.chatTabsHosted).toBe(false);
    expect(r.strip()).toBeNull();
    expect(r.logOf('main').style.visibility).toBe('');
    for (let i = 0; i < 4; i++) expect(r.btn(i).style.display).not.toBe('none');
    r.ui.addSystemMessage('after', '#ffffff', ChatMessageType.Speech);
    expect(text(r.logOf('main'))).toContain('after');
    // The three windows that did build are back in their own (closed) panels, not stranded in the main text area.
    for (const inst of r.ui.floatyChatInstances) {
      expect(r.textEl().contains(inst.logEl)).toBe(false);
      expect(inst.panelEl.contains(inst.logEl)).toBe(true);
    }
  });

  it('a re-render with no layout renderer leaves nothing hosted and lines still reach the main log', async () => {
    const r = await buildRig({ flag: true, edition: 'dreamweave' });
    r.ui.layoutRenderer = null;
    r.ui.setServerChatWindowOptions({ chatWindows: new Map() });
    expect(r.ui.chatTabsHosted).toBe(false);
    expect(r.strip()).toBeNull();
    r.ui.addSystemMessage('still here', '#ffffff', ChatMessageType.Speech);
    expect(text(r.logOf('main'))).toContain('still here');
  });
});
