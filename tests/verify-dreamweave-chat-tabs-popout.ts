/**
 * DreamWeave chat tabs - pop-out + persistence (GameUI + chatTabs/popout.ts).
 *
 * Drives the real GameUI.renderHUD() with a layout-renderer double (the pattern of
 * verify-dreamweave-chat-tabs-host.ts) and a fresh happy-dom window per rig.
 *
 * Covered: pop out the active tab (next docked tab becomes active), the last docked tab refuses, Main pops out
 * into a fifth floaty-template panel, dock re-wraps the log at the dock width and clears the count, popped tabs
 * show no count, the close box and the title bar's Dock control dock, the 1-4 keys toggle pop-out, the options
 * round trip for tabs 1-4 (visible / x y w h / title) through the real codec, window 8 never gets `visible`,
 * a cleared title persists as cleared, windows open in retail start as popped tabs, Main's record round trip
 * (localStorage) and Main's name on window 8 (option 0x1000008d), lines of tabs 1-4 survive the re-render the
 * option blob causes, popped floaties keep their retail source window id, flag off = no fifth panel and no Dock.
 * Last: the REAL LayoutRenderer instantiates the floaty template five times (needs the dat files; skipped otherwise).
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { FLOATY_CHAT_WINDOWS } from '../packages/renderer/src/ui/FloatyChatModel.js';
import {
  CHAT_TAB_WINDOW_IDS, chatTabsStorageKey, parseChatTabsRecord,
} from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import {
  CHAT_TAB_LAST_DOCKED_NOTICE, MAIN_FLOATY_DEF, applyWindowStatuses, resolveMainName,
} from '../packages/renderer/src/dreamweave/ui/chatTabs/popout.js';
import { CommandSystem, type CoreCommandContext } from '../packages/renderer/src/chat/commands/CommandSystem.js';
import { TalkFocus } from '../packages/renderer/src/ui/ChatTalkFocus.js';
import { createChatTabsState } from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { setLiveWindowOptions } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { ChatMessageType } from '../packages/shared/src/enums/ChatMessageType.js';
import { serializeGameplayOptions, parseGameplayOptions, BinaryReader } from '@ac/network';
import type { GameplayOptionsData } from '@ac/network';
import { wireWindowSnap } from '../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';

const DOM_GLOBALS = [
  'window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event',
  'MouseEvent', 'KeyboardEvent', 'MutationObserver',
] as const;

const TEXT_EL = 0x10000011;
const CLOSE_BOX = 0x1000052a;
const LOG_WIDTH = 300;
const SCOPE = 'acct:PopChar';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type TabKey = 'main' | 1 | 2 | 3 | 4;
const TABS: readonly TabKey[] = ['main', 1, 2, 3, 4];

interface Rig {
  ui: Any;
  win: Any;
  sent: string[];
  frames: Array<() => void>;
  subtreeRenders: number[];
  handles: Any[];
  runFrames(): void;
  textEl(): HTMLElement;
  logOf(tab: TabKey): HTMLElement;
  inst(tab: TabKey): Any;
  labels(): string[];
  tabEl(id: string): HTMLElement;
  /** Re-install the layout-width model on the CURRENT logs (a re-render replaces tabs 1-4's). */
  fakeWidths(): void;
  /** Click handler the layout handle holds for `elementId` of the window of `tab`. */
  clickLayout(tab: TabKey, elementId: number): void;
  storedRecord(): ReturnType<typeof parseChatTabsRecord>;
  /** Extra handler for every line the UI sends (the real command system, in the talk-focus test). */
  onSend: ((msg: string) => void) | null;
}

await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
let domWindow: Any;
let installed = false;
const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};

async function buildRig(opts: {
  flag?: boolean;
  seed?: Record<string, string>;
  /** Server option blob applied after the first render (login's PlayerDescription). */
  server?: GameplayOptionsData;
} = {}): Promise<Rig> {
  domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  installed = true;
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  for (const [k, v] of Object.entries(opts.seed ?? {})) domWindow.localStorage.setItem(k, v);
  const sent: string[] = [];
  const handles: Any[] = [];
  const subtreeRenders: number[] = [];
  let onSendHook: ((msg: string) => void) | null = null;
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
    handles.push(handle);
    if (o?.subtreeElementId !== undefined) subtreeRenders.push(o.subtreeElementId);
    return handle;
  };
  const mod = await import('../packages/renderer/src/ui/GameUI.js');
  const container = domWindow.document.createElement('div');
  domWindow.document.body.appendChild(container);
  const ui: Any = new mod.GameUI(container, { onChatSend: (msg: string) => { sent.push(msg); onSendHook?.(msg); } });
  ui.getTexURL = (id: number) => `tex:0x${id.toString(16)}`;
  ui.layoutRenderer = {
    render: (layoutId: number, parent: HTMLElement, o?: { subtreeElementId?: number }) => makeHandle(layoutId, parent, o),
    renderPanel: (layoutId: number, parent: HTMLElement) => makeHandle(layoutId, parent),
    getTextureDataURLWithAlpha: () => null,
  };
  const frames: Array<() => void> = [];
  ui.chatTabsRequestFrame = (cb: () => void) => { frames.push(cb); };
  ui.chatTabsFlag = opts.flag ?? true;
  ui.setChatHistoryScope('acct', 'PopChar');
  ui.renderHUD();
  if (opts.server) ui.setServerChatWindowOptions(opts.server);

  const rig: Rig = {
    ui, win: domWindow, sent, frames, subtreeRenders, handles,
    runFrames() { const q = frames.splice(0); for (const f of q) f(); },
    textEl: () => ui.chatHandle.elements.get(TEXT_EL) as HTMLElement,
    logOf: (tab) => ui.chatLogForWindow(CHAT_TAB_WINDOW_IDS[String(tab)]) as HTMLElement,
    inst: (tab) => ui.chatTabInstance(tab),
    labels: () => [...domWindow.document.querySelectorAll('[data-chat-tab]')].map((e: HTMLElement) => e.dataset.chatTabLabel ?? ''),
    tabEl: (id) => domWindow.document.querySelector(`[data-chat-tab="${id}"]`) as HTMLElement,
    fakeWidths() {
      for (const tab of TABS) {
        const log = rig.logOf(tab);
        if ((log as Any).__widthFaked) continue;
        (log as Any).__widthFaked = true;
        let width = LOG_WIDTH;
        Object.defineProperty(log, 'clientWidth', {
          get: () => {
            // A log in a popped-out window is as wide as that window's panel (minus the scrollbar column).
            const panel = log.closest('[data-floaty-chat]') as HTMLElement | null;
            return panel ? Math.max(0, (parseInt(panel.style.width) || 0) - 40) : width;
          },
          configurable: true,
        });
        (log as Any).__setWidth = (w: number) => { width = w; };
      }
    },
    clickLayout(tab, elementId) {
      const panel = rig.inst(tab).panelEl as HTMLElement;
      const h = handles.find((x: Any) => panel.contains(x.root));
      h.clickHandlers.get(elementId)!();
    },
    storedRecord: () => parseChatTabsRecord(domWindow.localStorage.getItem(chatTabsStorageKey(SCOPE))),
    get onSend() { return onSendHook; },
    set onSend(fn) { onSendHook = fn; },
  };
  rig.fakeWidths();
  return rig;
}

const floatyRenders = (r: Rig): number =>
  r.subtreeRenders.filter((id) => FLOATY_CHAT_WINDOWS.some((d) => d.elementId === id)).length;
const text = (el: HTMLElement): string => el.textContent ?? '';
const wrapWidths = (log: HTMLElement): number[] =>
  [...log.querySelectorAll<HTMLElement>('[data-ac-wrap-text]')].map((e) => Number(e.dataset.acWrapWidth));

/** The options a server blob would carry, run through the real serializer and parser. */
function viaCodec(data: GameplayOptionsData): GameplayOptionsData {
  const parsed = parseGameplayOptions(new BinaryReader(serializeGameplayOptions(data), 0));
  expect(parsed).not.toBeNull();
  return parsed as GameplayOptionsData;
}

function blob(windows: Array<[number, Record<string, unknown>]>): GameplayOptionsData {
  return { chatWindows: new Map(windows) } as unknown as GameplayOptionsData;
}

afterEach(() => {
  resetEdition();
  if (!installed) return;
  installed = false;
  restoreDomGlobals(DOM_GLOBALS, saved);
});

describe('chat tabs pop-out - tabs 1-4', () => {
  it('popping out the ACTIVE tab moves its log into its panel and activates the next docked tab', async () => {
    const r = await buildRig();
    r.ui.selectChatTab(2);
    expect(r.ui.activeChatTab()).toBe(2);
    expect(r.ui.popOutChatTab(2)).toBe(true);
    expect(r.ui.isChatTabPoppedOut(2)).toBe(true);
    expect(r.ui.activeChatTab()).toBe(3); // next docked tab in strip order
    const inst = r.inst(2);
    expect(inst.panelEl.style.display).toBe('');
    expect(inst.logHostEl.contains(r.logOf(2))).toBe(true);
    expect(r.textEl().contains(r.logOf(2))).toBe(false);
    expect(r.logOf(2).style.visibility).toBe('visible'); // the only content of its window
    expect(r.logOf(3).style.visibility).toBe('visible');
    expect(r.logOf('main').style.visibility).toBe('hidden');
    // The strip lists docked tabs only.
    r.runFrames();
    expect(r.labels()).toEqual(['Main', '1', '3', '4']);
    expect(r.ui.isFloatyChatWindowOpen(2)).toBe(true);
  });

  it('refuses to pop out the last docked tab', async () => {
    const r = await buildRig();
    for (const t of [1, 2, 3, 4] as const) expect(r.ui.popOutChatTab(t)).toBe(true);
    expect(r.ui.popOutChatTab('main')).toBe(false); // Main is the last docked tab
    expect(r.ui.isChatTabPoppedOut('main')).toBe(false);
    expect(r.ui.activeChatTab()).toBe('main');
    // ...and popping out something already out is a no-op.
    expect(r.ui.popOutChatTab(1)).toBe(false);
    r.ui.dockChatTab(3);
    expect(r.ui.popOutChatTab('main')).toBe(true); // a second docked tab now exists
    expect(r.ui.activeChatTab()).toBe(3);
  });

  it('a popped-out tab shows no count; its lines still arrive; docking clears the count', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(3);
    r.ui.addSystemMessage('Fellow while out', '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(text(r.logOf(3))).toContain('Fellow while out'); // routed by its filter, in its own window
    expect(r.ui.chatTabsState.unseen['3']).toBeUndefined();
    expect(r.labels()).toEqual(['Main', '1', '2', '4']);
    r.ui.dockChatTab(3);
    r.ui.selectChatTab(1);
    r.ui.addSystemMessage('Fellow two', '#ffff00', ChatMessageType.Fellowship);
    r.runFrames();
    expect(r.labels()[3]).toBe('3 (1)');
    r.ui.popOutChatTab(3);
    r.ui.dockChatTab(3);
    expect(r.ui.chatTabsState.unseen['3']).toBeUndefined(); // dock clears
  });

  it('dock moves the log back into the main text area and re-wraps it at the dock width', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(2);
    r.ui.addSystemMessage('a fellowship line that must wrap when docked', '#ffff00', ChatMessageType.Fellowship, CHAT_TAB_WINDOW_IDS['2']);
    const log = r.logOf(2);
    const popped = wrapWidths(log);
    expect(popped.length).toBeGreaterThan(0);
    // The panel is 250 wide: the log lays out at 210 there, at 300 in the main window.
    for (const w of popped) expect(w).toBeLessThanOrEqual(210);
    expect(r.ui.dockChatTab(2)).toBe(true);
    expect(r.textEl().contains(log)).toBe(true);
    expect(r.inst(2).panelEl.style.display).toBe('none');
    const docked = wrapWidths(log);
    expect(docked.length).toBe(popped.length);
    for (const w of docked) expect(w).toBeGreaterThan(210);
    expect(log.style.visibility).toBe('hidden'); // docked and not active: hidden, never display:none
    expect(log.style.display).not.toBe('none');
    expect(r.ui.activeChatTab()).toBe('main'); // docking does not steal the active tab
    expect(r.ui.isFloatyChatWindowOpen(2)).toBe(false);
  });

  it('the close box and the title bar Dock control both dock; the 1-4 keys toggle pop-out', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(1);
    r.clickLayout(1, CLOSE_BOX);
    expect(r.ui.isChatTabPoppedOut(1)).toBe(false);
    expect(r.textEl().contains(r.logOf(1))).toBe(true); // closing never loses the tab
    r.ui.popOutChatTab(4);
    const dockBtn = r.inst(4).panelEl.querySelector('[data-chat-tab-dock="4"]') as HTMLElement;
    expect(dockBtn).toBeTruthy();
    expect(dockBtn.title).toBeTruthy();
    dockBtn.dispatchEvent(new r.win.MouseEvent('click', { bubbles: true }));
    expect(r.ui.isChatTabPoppedOut(4)).toBe(false);
    // The keyboard toggle (ActionDispatch -> toggleFloatyChatWindow) pops out, then docks.
    r.ui.toggleFloatyChatWindow(3);
    expect(r.ui.isChatTabPoppedOut(3)).toBe(true);
    r.ui.toggleFloatyChatWindow(3);
    expect(r.ui.isChatTabPoppedOut(3)).toBe(false);
    r.ui.toggleFloatyChatWindow(3, true);
    expect(r.ui.isChatTabPoppedOut(3)).toBe(true);
    r.ui.toggleFloatyChatWindow(3, false);
    expect(r.ui.isChatTabPoppedOut(3)).toBe(false);
  });

  it('a popped-out floaty keeps its retail source window id; the main entry keeps main talk focus', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(2);
    const input = r.inst(2).panelEl.querySelector('input') as HTMLInputElement;
    input.value = 'hello';
    input.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(r.ui.commandSourceWindowId).toBe(CHAT_TAB_WINDOW_IDS['2']);
    expect(r.sent).toEqual(['hello']);
    expect(r.ui.commandFromMainEntry).toBe(false); // retail: a floaty entry has no talk focus
    // Main's popped-out entry is still the main entry: source 8 and talk focus.
    r.ui.popOutChatTab('main');
    const mainInput = r.inst('main').panelEl.querySelector('input') as HTMLInputElement;
    mainInput.value = 'from main';
    mainInput.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(r.ui.commandSourceWindowId).toBe(8);
    expect(r.ui.commandFromMainEntry).toBe(true);
  });

  it("Main's pop-out record keeps the size chosen, not the one a small screen draws", async () => {
    const first = await buildRig();
    first.ui.popOutChatTab('main');
    const main = first.inst('main');
    main.w = 400; main.h = 900; // chosen on a bigger screen; this one draws less of it
    main.panelEl.style.height = '700px';
    first.ui.chatContainer.appendChild(first.ui.chatTabMainLog); // as a re-rendered main window holds it
    first.ui.mountChatTabs();
    first.ui.persistChatTabsRecord();
    expect(JSON.parse(domWindow.localStorage.getItem(chatTabsStorageKey(SCOPE))!).mainRect).toMatchObject({ h: 900 });
  });

  it("Main's pop-out keeps the size chosen through a move and a close on a small screen", async () => {
    const { ui } = await buildRig();
    expect(ui.popOutChatTab('main')).toBe(true);
    const main = ui.chatTabMainFloaty;
    main.w = 400; main.h = 900; // chosen on a larger screen; this one draws it 700 high
    main.panelEl.style.height = '700px';
    const saved = (): any => JSON.parse(domWindow.localStorage.getItem(chatTabsStorageKey(SCOPE))!).mainRect;
    ui.persistFloatyChatState(main.def.index, 'move'); // what the title bar drag does on release
    expect(saved()).toMatchObject({ w: 400, h: 900 });
    ui.dockChatTab('main'); // the close box
    expect(saved()).toMatchObject({ w: 400, h: 900 });
  });

  it('a tab popped out after the layout arrived is at its dock', async () => {
    const { ui } = await buildRig();
    const wiring = wireWindowSnap({ gameUI: ui, hudContainer: ui.hudContainer, send: () => {}, log: () => {} });
    wiring.onPlayerDescription();
    wiring.controller.onLayoutLoaded('{"v":1,"windows":{"2":{"h":"right","v":"bottom","dx":0,"dy":0}}}');
    expect(ui.popOutChatTab(1)).toBe(true);
    const el = ui.floatyChatInstances.find((i: any) => i.def.index === 1).panelEl as HTMLElement;
    const px = (v: string): number => parseInt(v, 10);
    expect([px(el.style.left) + px(el.style.width), px(el.style.top) + px(el.style.height)])
      .toEqual([ui.hudScreen().w, ui.hudScreen().h]);
    wiring.teardown();
  });

  it('options round trip through the real codec: visible, x/y/w/h and title of a popped-out tab', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(2);
    const inst = r.inst(2);
    inst.panelEl.style.left = '140px';
    inst.panelEl.style.top = '222px';
    inst.panelEl.style.width = '333px';
    inst.panelEl.style.height = '150px';
    inst.w = 333;
    inst.h = 150;
    inst.setTitle('Bargains');
    r.ui.persistFloatyChatState(2, 'move');
    r.ui.persistFloatyChatState(2, 'resize', { x: 140, y: 222, w: 300, h: 120 }); // as a drag from 300x120
    const data = r.ui.buildChatWindowOptionsData() as GameplayOptionsData;
    // DreamWeave: the title is a setting and goes to the PlayerModule; place, size and open go to the web layout.
    expect(data.chatWindows.get(3)).toMatchObject({ title: 'Bargains' });
    for (const k of ['visible', 'x', 'y', 'w', 'h'] as const) expect(data.chatWindows.get(3)![k]).toBeUndefined();
    const record = new Map(r.ui.webRects.entries());
    expect(record.get(3)).toEqual({ x: 140, y: 222, w: 333, h: 150, open: true });
    expect((record.get(2) as { open?: boolean } | undefined)?.open).not.toBe(true); // tab 1 stayed docked

    const r2 = await buildRig({ server: viaCodec(data) });
    r2.ui.webRects.replaceAll(record);
    r2.ui.applyWebLayout();
    expect(r2.ui.isChatTabPoppedOut(2)).toBe(true);
    expect(r2.ui.isChatTabPoppedOut(1)).toBe(false);
    expect(r2.ui.chatTabName(2)).toBe('Bargains');
    const p = r2.inst(2).panelEl as HTMLElement;
    expect([p.style.left, p.style.top, p.style.width, p.style.height]).toEqual(['140px', '222px', '333px', '150px']);
    expect(r2.inst(2).logHostEl.contains(r2.logOf(2))).toBe(true);
    // The strip shows docked tabs only; tab 2's tooltip is not needed, but a docked tab with a title shows it.
    r2.ui.dockChatTab(2);
    r2.runFrames();
    expect(r2.labels()).toEqual(['Main', '1', 'Bargains', '3', '4']);
  });

  it('/title renames the tab (the title is the name)', async () => {
    const r = await buildRig();
    r.ui.setChatWindowTitle(CHAT_TAB_WINDOW_IDS['4'], 'Trade');
    r.runFrames();
    expect(r.labels()).toEqual(['Main', '1', '2', '3', 'Trade']);
    expect(r.ui.buildChatWindowOptionsData().chatWindows.get(5).title).toBe('Trade');
  });

  it('clearing a name persists as cleared: live options, the saved blob, a re-login and the label', async () => {
    const r = await buildRig();
    r.ui.renameChatTab(2, 'Bargains');
    expect(r.ui.buildChatWindowOptionsData().chatWindows.get(3).title).toBe('Bargains');
    r.ui.renameChatTab(2, '');
    expect(r.ui.chatTabName(2)).toBe('2');
    expect(r.ui.serverChatOptions.chatWindows.get(3).title).toBeUndefined(); // the live module copy forgot it
    const data = r.ui.buildChatWindowOptionsData() as GameplayOptionsData;
    expect(data.chatWindows.get(3)!.title).toBeUndefined();
    const reparsed = viaCodec(data);
    expect(reparsed.chatWindows.get(3)!.title).toBeUndefined();
    const r2 = await buildRig({ server: reparsed });
    expect(r2.ui.chatTabName(2)).toBe('2');
    // The same-characters localStorage stand-in dropped it too (a fallback must not resurrect the old name).
    const r3 = await buildRig({ seed: {} });
    r3.ui.renameChatTab(2, 'Old');
    r3.ui.renameChatTab(2, '');
    r3.ui.renderFloatyChatWindows();
    expect(r3.ui.chatTabName(2)).toBe('2');
  });

  it('a window open in retail (server visible) starts as a popped-out tab; lines survive the re-render', async () => {
    const r = await buildRig();
    r.ui.addSystemMessage('Fellow earlier', '#ffff00', ChatMessageType.Fellowship, CHAT_TAB_WINDOW_IDS['3']);
    expect(text(r.logOf(3))).toContain('Fellow earlier');
    r.ui.setServerChatWindowOptions(blob([
      [2, { visible: true, x: 10, y: 20 }],
      [4, { visible: true, x: 30, y: 40, title: 'Fellows' }],
    ]));
    r.fakeWidths();
    expect(r.ui.isChatTabPoppedOut(1)).toBe(true);
    expect(r.ui.isChatTabPoppedOut(3)).toBe(true);
    expect(r.ui.isChatTabPoppedOut(2)).toBe(false);
    expect(r.ui.chatTabName(3)).toBe('Fellows');
    expect(r.ui.activeChatTab()).toBe('main');
    expect(r.inst(3).panelEl.style.display).toBe('');
    expect(r.inst(3).logHostEl.contains(r.logOf(3))).toBe(true);
    expect(text(r.logOf(3))).toContain('Fellow earlier'); // not lost by the re-render
  });

  it('every window open in retail plus Main popped still leaves one docked tab (Main docks)', async () => {
    const rec = { mainTitle: '', mainPoppedOut: true, mainRect: null, activeTab: 'main' };
    const r = await buildRig({
      seed: { [chatTabsStorageKey(SCOPE)]: JSON.stringify(rec) },
      server: blob([[2, { visible: true }], [3, { visible: true }], [4, { visible: true }], [5, { visible: true }]]),
    });
    expect(r.ui.isChatTabPoppedOut('main')).toBe(false);
    for (const t of [1, 2, 3, 4] as const) expect(r.ui.isChatTabPoppedOut(t)).toBe(true);
    expect(r.ui.activeChatTab()).toBe('main');
    expect(r.storedRecord().mainPoppedOut).toBe(false); // the record follows what normalize did
  });
});

describe('chat tabs pop-out - Main', () => {
  it('Main pops out into a fifth floaty-template panel: window id 8, the main log inside it, no 1-4 button', async () => {
    const r = await buildRig();
    // Four retail windows plus Main's: the same template subtree rendered five times.
    expect(floatyRenders(r)).toBe(5);
    expect(r.subtreeRenders.filter((id) => id === FLOATY_CHAT_WINDOWS[0].elementId).length).toBe(2);
    expect(MAIN_FLOATY_DEF.windowId).toBe(8);
    const mainLog = r.logOf('main');
    expect(mainLog.id).toBe('chat-messages');
    expect(r.ui.popOutChatTab('main')).toBe(true);
    expect(r.ui.activeChatTab()).toBe(1); // Main was active: the next docked tab
    const inst = r.inst('main');
    expect(inst.def.windowId).toBe(8);
    expect(inst.panelEl.style.display).toBe('');
    expect(inst.logHostEl.contains(mainLog)).toBe(true);
    expect(r.textEl().contains(mainLog)).toBe(false);
    expect(mainLog.style.visibility).toBe('visible');
    // Lines for Main still land in the (moved) main log.
    r.ui.addSystemMessage('hello main', '#ffffff', ChatMessageType.Speech, 8);
    expect(text(mainLog)).toContain('hello main');
    // Dock returns it.
    r.clickLayout('main', CLOSE_BOX);
    expect(r.ui.isChatTabPoppedOut('main')).toBe(false);
    expect(r.textEl().contains(mainLog)).toBe(true);
  });

  it('NEVER writes `visible` (or geometry) on window 8; the pop-out state lives in the localStorage record', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab('main');
    const p = r.inst('main').panelEl as HTMLElement;
    p.style.left = '400px'; p.style.top = '60px'; p.style.width = '280px'; p.style.height = '120px';
    r.ui.persistFloatyChatState(0);
    r.ui.flushChatOptionsSave();
    const data = r.ui.buildChatWindowOptionsData() as GameplayOptionsData;
    const w8 = data.chatWindows.get(8)!;
    expect(w8.visible).toBeUndefined();
    expect(w8.x).toBeUndefined();
    expect(w8.w).toBeUndefined();
    expect(viaCodec(data).chatWindows.get(8)!.visible).toBeUndefined();
    const rec = r.storedRecord();
    expect(rec.mainPoppedOut).toBe(true);
    expect(rec.mainRect).toEqual({ x: 400, y: 60, w: 280, h: 120 });
    expect(rec.activeTab).toBe(1);
  });

  it('Main record round trip: a fresh login restores the pop-out, its rect and the active tab', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab('main');
    const p = r.inst('main').panelEl as HTMLElement;
    p.style.left = '410px'; p.style.top = '70px'; p.style.width = '260px'; p.style.height = '130px';
    r.ui.persistFloatyChatState(0);
    r.ui.selectChatTab(3);
    const raw = r.win.localStorage.getItem(chatTabsStorageKey(SCOPE)) as string;
    expect(JSON.parse(raw)).toMatchObject({ mainPoppedOut: true, activeTab: 3 });

    const r2 = await buildRig({ seed: { [chatTabsStorageKey(SCOPE)]: raw } });
    expect(r2.ui.isChatTabPoppedOut('main')).toBe(true);
    expect(r2.ui.activeChatTab()).toBe(3);
    const p2 = r2.inst('main').panelEl as HTMLElement;
    expect([p2.style.left, p2.style.top, p2.style.width, p2.style.height]).toEqual(['410px', '70px', '260px', '130px']);
    expect(r2.inst('main').logHostEl.contains(r2.logOf('main'))).toBe(true);
    // A blob arriving afterwards (the re-render) keeps Main popped out and its log in its own window.
    r2.ui.setServerChatWindowOptions(blob([[8, { x: 5, y: 500, w: 410, h: 100 }]]));
    expect(r2.ui.isChatTabPoppedOut('main')).toBe(true);
    expect(r2.inst('main').logHostEl.contains(r2.logOf('main'))).toBe(true);
    expect((r2.inst('main').panelEl as HTMLElement).style.left).toBe('410px'); // not window 8's docked geometry
  });

  it('Main name: window 8 title option (retail never reads it for window 8) plus the record; clearing clears both', async () => {
    const r = await buildRig();
    r.ui.renameChatTab('main', 'Hub');
    expect(r.ui.chatTabName('main')).toBe('Hub');
    const data = r.ui.buildChatWindowOptionsData() as GameplayOptionsData;
    expect(data.chatWindows.get(8)!.title).toBe('Hub');
    expect(data.chatWindows.get(8)!.visible).toBeUndefined();
    expect(r.storedRecord().mainTitle).toBe('Hub');
    // Follows the character: a login with only the server blob (no localStorage) shows it.
    const r2 = await buildRig({ server: viaCodec(data) });
    expect(r2.ui.chatTabName('main')).toBe('Hub');
    // Cleared: gone from the blob, the record and the next login.
    r.ui.renameChatTab('main', '');
    const cleared = r.ui.buildChatWindowOptionsData() as GameplayOptionsData;
    expect(cleared.chatWindows.get(8)!.title).toBeUndefined();
    expect(r.storedRecord().mainTitle).toBe('');
    const r3 = await buildRig({ server: viaCodec(cleared) });
    expect(r3.ui.chatTabName('main')).toBe('Main');
  });

  it('bring-to-front includes Main\'s pop-out: either window can be raised above the other', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab('main');
    r.ui.popOutChatTab(2);
    const z = (t: TabKey): number => parseInt((r.inst(t).panelEl as HTMLElement).style.zIndex) || 0;
    const down = (t: TabKey): void => { (r.inst(t).panelEl as HTMLElement).dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true })); };
    down('main');
    down(2);
    expect(z(2)).toBeGreaterThan(z('main'));
    down('main');
    expect(z('main')).toBeGreaterThan(z(2));
    down(2);
    expect(z(2)).toBeGreaterThan(z('main'));
  });

  it('Main popped-out entry goes through the REAL command system with main talk focus (General), a floaty entry does not', async () => {
    const r = await buildRig();
    const turbine: number[] = [];
    const sentTypes: number[] = [];
    const ctx = new Proxy({
      print: () => {},
      send: (type: number) => { sentTypes.push(type); return true; },
      talkFocus: () => TalkFocus.General,
      lastSpeakableTarget: () => 0,
      usingTurbineChat: () => true,
      turbineRoom: () => 2,
      sendTurbineChat: (room: number) => { turbine.push(room); return true; },
      hearsAllegianceChat: () => true,
      isOlthoi: () => false,
      chatPose: () => null,
      nowSeconds: () => turbine.length * 10,
    } as unknown as CoreCommandContext, { get: (t, k) => (t as never)[k] ?? (() => undefined) });
    const sys = new CommandSystem(ctx, []);
    // The wiring main.ts gives the UI: the source window id and whether the line came from the main entry.
    r.onSend = (msg) => sys.onChatCommand(msg, r.ui.commandSourceWindowId, r.ui.commandFromMainEntry);
    const typeIn = (input: HTMLInputElement, msg: string): void => {
      input.value = msg;
      input.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    };
    r.ui.popOutChatTab('main');
    r.ui.popOutChatTab(2);
    typeIn(r.inst('main').panelEl.querySelector('input'), 'to general');
    expect(r.ui.commandSourceWindowId).toBe(8);
    expect(turbine).toEqual([2]); // routed by the General talk focus
    typeIn(r.inst(2).panelEl.querySelector('input'), 'to the floaty');
    expect(r.ui.commandSourceWindowId).toBe(CHAT_TAB_WINDOW_IDS['2']);
    expect(turbine).toEqual([2]); // a floaty entry has no talk focus: plain Talk, no turbine room
    expect(sentTypes.length).toBe(1);
  });

  it('Main\'s popped-out entry shares the docked main entry\'s history (one retail main history, no w0 buffer)', async () => {
    const r = await buildRig();
    const docked = r.win.document.getElementById('chat-input') as HTMLInputElement;
    docked.value = 'recall me';
    docked.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    r.ui.popOutChatTab('main');
    const popped = r.inst('main').panelEl.querySelector('input') as HTMLInputElement;
    popped.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(popped.value).toBe('recall me');
    // A line typed in the popped entry is recalled by the docked one after docking, and no w0 key exists.
    popped.value = 'typed popped';
    popped.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    r.ui.dockChatTab('main');
    docked.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(docked.value).toBe('typed popped');
    const keys = Array.from({ length: r.win.localStorage.length }, (_, i) => r.win.localStorage.key(i) as string);
    expect(keys.filter((k) => /:w0$/.test(k))).toEqual([]);
  });

  it('a key press that would leave no docked tab says so once, in the tab being read', async () => {
    const r = await buildRig();
    for (const t of ['main', 1, 2, 3] as const) expect(r.ui.popOutChatTab(t)).toBe(true);
    expect(r.ui.activeChatTab()).toBe(4);
    const count = (): number => text(r.logOf(4)).split(CHAT_TAB_LAST_DOCKED_NOTICE).length - 1;
    expect(count()).toBe(0);
    r.ui.toggleFloatyChatWindow(4);
    expect(r.ui.isChatTabPoppedOut(4)).toBe(false);
    expect(count()).toBe(1);
    // A key that can act (dock tab 1) shows nothing.
    r.ui.toggleFloatyChatWindow(1);
    expect(r.ui.isChatTabPoppedOut(1)).toBe(false);
    expect(count()).toBe(1);
  });

  it('unhosting (the failure fallback) puts popped-out tabs and Main back: retail layout, nothing lost', async () => {
    const r = await buildRig();
    r.ui.addSystemMessage('kept', '#ffffff', ChatMessageType.Speech, 8);
    r.ui.popOutChatTab(2);
    r.ui.popOutChatTab('main');
    const mainLog = r.logOf('main');
    const mainPanel = r.inst('main').panelEl as HTMLElement;
    r.ui.unhostChatTabs();
    expect(r.ui.chatTabsHosted).toBe(false);
    expect(r.ui.chatTabMainFloaty).toBeNull();
    expect(mainPanel.isConnected).toBe(false); // Main's fifth panel is not part of the retail layout
    expect(r.textEl().contains(mainLog)).toBe(true); // the main log is back in the main window
    expect(text(mainLog)).toContain('kept');
    expect(mainLog.style.visibility).toBe('');
    // The popped-out tab 2 is simply the retail window 3: open, its log in its own panel.
    const inst = r.inst(2);
    expect(inst.panelEl.style.display).toBe('');
    expect(inst.logHostEl.contains(r.logOf(2))).toBe(true);
    // A docked tab goes home too.
    expect(r.inst(3).logHostEl.contains(r.logOf(3))).toBe(true);
    expect(r.inst(3).panelEl.style.display).toBe('none');
    expect(r.win.document.getElementById('chat-tab-strip')).toBeNull();
    // Retail toggling works again.
    r.ui.toggleFloatyChatWindow(3);
    expect(r.ui.isFloatyChatWindowOpen(3)).toBe(true);
  });

  it('a re-render that cannot rebuild the windows unhosts with Main popped out', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab('main');
    const mainLog = r.logOf('main');
    r.ui.layoutRenderer = null;
    r.ui.setServerChatWindowOptions(blob([[8, { x: 5, y: 500 }]]));
    expect(r.ui.chatTabsHosted).toBe(false);
    expect(r.textEl().contains(mainLog)).toBe(true); // not stranded in the removed pop-out panel
  });

  it('the server is authoritative for Main\'s name once its blob arrived: a stale local record is not resurrected', async () => {
    const stale = JSON.stringify({ mainTitle: 'Old', mainPoppedOut: false, mainRect: null, activeTab: 'main' });
    const r = await buildRig({
      seed: { [chatTabsStorageKey(SCOPE)]: stale },
      server: blob([[8, { x: 5, y: 500, w: 410, h: 100 }]]), // a blob with no window-8 title
    });
    expect(r.ui.chatTabName('main')).toBe('Main');
    const built = r.ui.buildChatWindowOptionsData() as GameplayOptionsData;
    expect(built.chatWindows.get(8)!.title).toBeUndefined(); // not written back to the server
    // No blob (solo mode / a character with no server row): the record is the stand-in.
    const solo = await buildRig({ seed: { [chatTabsStorageKey(SCOPE)]: JSON.stringify({ mainTitle: 'Solo', mainPoppedOut: false, mainRect: null, activeTab: 'main' }) } });
    expect(solo.ui.chatTabName('main')).toBe('Solo');
    // ...and a blob that DOES carry the title wins over the record.
    const both = await buildRig({
      seed: { [chatTabsStorageKey(SCOPE)]: stale },
      server: blob([[8, { title: 'Fresh' }]]),
    });
    expect(both.ui.chatTabName('main')).toBe('Fresh');
  });

  it('flag off: no fifth panel, no Dock control, no window 8 title, the retail toggle unchanged', async () => {
    const r = await buildRig({ flag: false });
    expect(floatyRenders(r)).toBe(4);
    expect(r.ui.chatTabMainFloaty).toBeNull();
    expect(r.win.document.querySelector('[data-chat-tab-dock]')).toBeNull();
    expect(r.ui.popOutChatTab(1)).toBe(false);
    r.ui.toggleFloatyChatWindow(1);
    expect(r.ui.isFloatyChatWindowOpen(1)).toBe(true);
    r.ui.setChatWindowTitle(2, 'X');
    r.ui.setChatWindowTitle(2, 'Y');
    expect(r.ui.buildChatWindowOptionsData().chatWindows.get(2).title).toBe('Y');
    expect(r.ui.buildChatWindowOptionsData().chatWindows.get(8)?.title).toBeUndefined();
  });
});

describe('chat tabs pop-out - pure helpers', () => {
  it('applyWindowStatuses: open windows are popped tabs, titles are names, at least one tab stays docked', () => {
    const s0 = createChatTabsState();
    const s1 = applyWindowStatuses(s0, [
      { id: 1, open: true, title: 'Speech' },
      { id: 2, open: false },
      { id: 3, open: true },
      { id: 4, open: false, title: '4' }, // the default name is no name
    ]);
    expect(s1.tabs.map((t) => t.poppedOut)).toEqual([false, true, false, true, false]);
    expect(s1.tabs[1].name).toBe('Speech');
    expect(s1.tabs[4].name).toBeUndefined();
  });

  it('resolveMainName: the server title wins, the record is the fallback', () => {
    expect(resolveMainName('Hub', 'Old')).toBe('Hub');
    expect(resolveMainName(undefined, 'Old')).toBe('Old');
    expect(resolveMainName('', '')).toBe('');
    expect(resolveMainName(undefined, 'Old', true)).toBe(''); // the server blob is in: absent = no name
    expect(resolveMainName('Hub', 'Old', true)).toBe('Hub');
  });

  it('setLiveWindowOptions: an explicit undefined title clears it, an absent key keeps it', () => {
    const m = setLiveWindowOptions(null, 3, { x: 1, title: 'A' });
    setLiveWindowOptions(m, 3, { y: 2 });
    expect(m.chatWindows.get(3)).toMatchObject({ x: 1, y: 2, title: 'A' });
    setLiveWindowOptions(m, 3, { title: undefined });
    expect(m.chatWindows.get(3)!.title).toBeUndefined();
    expect('title' in m.chatWindows.get(3)!).toBe(false);
  });
});

const REPO = resolve(__dirname, '..');
const LANG_PATH = resolve(REPO, 'dat/client_local_English.dat');
const PORTAL_PATH = resolve(REPO, 'dat/client_portal.dat');
const hasDats = fs.existsSync(LANG_PATH) && fs.existsSync(PORTAL_PATH);

describe.skipIf(!hasDats)('chat tabs pop-out - the real LayoutRenderer instantiates the floaty template a fifth time', () => {
  it('five renders of the floaty subtree are independent windows with every element the pop-out code reads', async () => {
    const win: Any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    const g: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
    installDomGlobals(win, DOM_GLOBALS, g);
    try {
      const datMod = await import('@ac/dat-parser');
      const lrMod = await import('../packages/renderer/src/ui/LayoutRenderer.js');
      const model = await import('../packages/renderer/src/ui/FloatyChatModel.js');
      const portalBuf = fs.readFileSync(PORTAL_PATH);
      const portalDb = new datMod.DatDatabase(portalBuf.buffer.slice(portalBuf.byteOffset, portalBuf.byteOffset + portalBuf.byteLength));
      datMod.setMasterPropertyTypes(datMod.parseMasterProperty(new datMod.DatReader(portalDb.getFileData(0x39000001)!)));
      const langBuf = fs.readFileSync(LANG_PATH);
      const langDb = new datMod.DatDatabase(langBuf.buffer.slice(langBuf.byteOffset, langBuf.byteOffset + langBuf.byteLength));
      const loader = {
        getTextureDataURL: (id: number) => `data:tex-${id.toString(16)}`,
        getTextureDataURLWithAlpha: (id: number) => `data:tex-${id.toString(16)}`,
      } as unknown as import('../packages/renderer/src/ui/UITextureLoader.js').UITextureLoader;
      const renderer = new lrMod.LayoutRenderer(langDb, loader, null);
      const hud = win.document.createElement('div');
      win.document.body.appendChild(hud);

      const handles: Any[] = [];
      // The four retail windows, then Main's: the first window's subtree again.
      const ids = [...FLOATY_CHAT_WINDOWS.map((d) => d.elementId), MAIN_FLOATY_DEF.elementId];
      for (const id of ids) {
        const h = renderer.render(model.GAMEPLAY_LAYOUT_ID, hud, { subtreeElementId: id });
        expect(h, `render 0x${id.toString(16)}`).not.toBeNull();
        handles.push(h);
      }
      expect(handles.length).toBe(5);
      expect(new Set(handles.map((h) => h.root)).size).toBe(5);
      const needed = [
        model.FLOATY_TITLE_BAR_ID, model.FLOATY_TITLE_TEXT_ID, model.FLOATY_CLOSE_BOX_ID, model.FLOATY_LOG_TEXT_ID,
        model.FLOATY_SCROLLBAR_ID, model.FLOATY_ENTRY_ID, model.FLOATY_SEND_ID, model.FLOATY_NEW_TEXT_INDICATOR_ID,
        ...model.FLOATY_RESIZE_HANDLES.map((r: { elementId: number }) => r.elementId),
      ];
      for (const h of handles) {
        for (const id of needed) expect(h.elements.get(id), `element 0x${id.toString(16)}`).toBeTruthy();
      }
      // Separate DOM per instance: the Main window's log area is not the first window's.
      expect(handles[4].elements.get(model.FLOATY_LOG_TEXT_ID)).not.toBe(handles[0].elements.get(model.FLOATY_LOG_TEXT_ID));
      // Resizing one instance leaves the other untouched.
      handles[4].resizeSubtree(400, 200);
      expect(parseInt(handles[4].root.style.width)).toBe(400);
      expect(parseInt(handles[0].root.style.width)).toBe(250);
      for (const h of handles) h.destroy();
    } finally {
      restoreDomGlobals(DOM_GLOBALS, g);
    }
  });
});
