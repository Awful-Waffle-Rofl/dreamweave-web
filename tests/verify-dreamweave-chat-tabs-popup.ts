/**
 * DreamWeave chat tabs - the right-click "Tab settings" popup and its sync with the Options panel's Chat tab.
 *
 * Drives the real GameUI.renderHUD() with a layout-renderer double (pattern of verify-dreamweave-chat-tabs-popout.ts)
 * and the real renderOptionsPanel. Covered: right click opens at the tab and stays on screen; the popup's rows;
 * rename (tabs 1-4 -> server title, Main -> window 8 title), empty reverts, Enter/Escape close; a channel toggle
 * changes the routing of the NEXT line, the Options panel row and buildChatWindowOptionsData().chatWindows filter;
 * an Options panel click shows in an open popup; Reset; Pop out / Dock and its disabled state; outside click
 * closes; "N of 13 channels"; swatch colours are the retail chat colours; the Options page labels sections by tab
 * name with a Main Gameplay row; the server blob loader maps Main's Gameplay; flag off = no popup, retail options page.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  CHAT_TAB_WINDOW_IDS, chatTabsStorageKey, parseChatTabsRecord,
} from '../packages/renderer/src/dreamweave/ui/chatTabs/model.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { ChatMessageType, RETAIL_CHAT_COLORS, chatColorFor } from '../packages/shared/src/enums/ChatMessageType.js';
import { CHAT_FILTER_CHANNELS, GAMEPLAY_FILTER_MASK, computeChatWindowFilter } from '../packages/renderer/src/ui/FloatyChatModel.js';
import { serializeGameplayOptions, parseGameplayOptions, BinaryReader } from '@ac/network';
import type { GameplayOptionsData } from '@ac/network';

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
const stubbedRaf: string[] = [];
const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};

async function buildRig(opts: {
  flag?: boolean;
  /** Leave the edition at its default (not DreamWeave). */
  retail?: boolean;
  seed?: Record<string, string>;
  /** Server option blob applied after the first render (login's PlayerDescription). */
  server?: GameplayOptionsData;
} = {}): Promise<Rig> {
  domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  // The options page's scrollbar sync wants rAF; happy-dom's global scope has none here (removed again in afterEach).
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame'] as const) {
    if ((globalThis as Any)[name] === undefined) { (globalThis as Any)[name] = () => 0; stubbedRaf.push(name); }
  }
  if (opts.retail) resetEdition();
  else setEdition({ edition: 'dreamweave', features: { automation: false } });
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
      setState: () => {}, onClick: () => {},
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


afterEach(() => {
  resetEdition();
  restoreDomGlobals(DOM_GLOBALS, saved);
  for (const name of stubbedRaf.splice(0)) delete (globalThis as Any)[name];
});

const text = (el: HTMLElement): string => el.textContent ?? '';

/** The options a server blob would carry, run through the real serializer and parser. */
function viaCodec(data: GameplayOptionsData): GameplayOptionsData {
  const parsed = parseGameplayOptions(new BinaryReader(serializeGameplayOptions(data), 0));
  expect(parsed).not.toBeNull();
  return parsed as GameplayOptionsData;
}

function blob(windows: Array<[number, Record<string, unknown>]>): GameplayOptionsData {
  return { chatWindows: new Map(windows) } as unknown as GameplayOptionsData;
}

const doc = (): Document => domWindow.document as Document;
const popupEl = (): HTMLElement | null => doc().querySelector('[data-chat-tab-popup]');
const ctxMenu = (r: Rig, tab: string, x = 300, y = 700): void => {
  r.runFrames();
  r.tabEl(tab).dispatchEvent(new r.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
};
const box = (suffix: string): HTMLElement => doc().querySelector(`[data-chat-popup-box="${suffix}"]`) as HTMLElement;
const row = (suffix: string): HTMLElement => doc().querySelector(`[data-chat-popup-channel="${suffix}"]`) as HTMLElement;
const checked = (suffix: string): boolean => box(suffix).dataset.checked === '1';
const click = (r: Rig, el: Element): void => { el.dispatchEvent(new r.win.MouseEvent('click', { bubbles: true, cancelable: true })); };
const action = (name: string): HTMLElement => doc().querySelector(`[data-chat-popup-action="${name}"]`) as HTMLElement;
const nameField = (): HTMLInputElement => doc().querySelector('[data-chat-popup-name]') as HTMLInputElement;
const countText = (): string => (doc().querySelector('[data-chat-popup-count]') as HTMLElement).dataset.count ?? '';
const key = (r: Rig, el: Element, k: string): void => { el.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); };
const openOptionsChat = (r: Rig): void => {
  r.ui.optionsTab = 'chat';
  if (!r.ui.optionsPanelVisible) r.ui.toggleOptionsPanel();
  else r.ui.renderOptionsPanel();
};
const optRow = (key: string): HTMLElement | null => doc().querySelector(`.option-toggle-row[data-option-key="${key}"]`);
const optOn = (key: string): boolean => optRow(key)!.dataset.optionOn === '1';
const filterOf = (r: Rig, windowId: number): bigint => (r.ui.buildChatWindowOptionsData() as GameplayOptionsData).chatWindows.get(windowId)!.filter as bigint;

describe('chat tabs popup - open, content, close', () => {
  it('a right click on a tab opens the popup for THAT tab, on screen; the browser menu is suppressed', async () => {
    const r = await buildRig();
    expect(popupEl()).toBeNull();
    r.runFrames();
    const ev = new r.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 700 });
    r.tabEl('2').dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    const p = popupEl()!;
    expect(p.dataset.chatTabPopup).toBe('2');
    expect(nameField().value).toBe('2');
    const left = parseInt(p.style.left);
    const top = parseInt(p.style.top);
    expect(left).toBe(300); // at the pointer's x
    expect(top).toBeLessThan(700); // a tab at the bottom of the screen: the popup opens upwards
    expect(top).toBeGreaterThanOrEqual(8);
    // Near the right and bottom edges it is pushed back on screen.
    ctxMenu(r, '3', 1020, 767);
    expect(popupEl()!.dataset.chatTabPopup).toBe('3');
    expect(parseInt(popupEl()!.style.left)).toBeLessThanOrEqual(1024 - 320 - 8);
    expect(parseInt(popupEl()!.style.top) + 330).toBeLessThanOrEqual(768);
    expect(doc().querySelectorAll('[data-chat-tab-popup]').length).toBe(1);
  });

  it('lists the 13 channels in the approved order with their retail chat colours; "N of 13 channels"', async () => {
    const r = await buildRig();
    ctxMenu(r, 'main');
    const rows = [...doc().querySelectorAll('[data-chat-popup-channel]')].map((e) => (e as HTMLElement).dataset.chatPopupChannel);
    expect(rows).toEqual(['AreaChat', 'Tells', 'Fellowship', 'Allegiance', 'General', 'Trade', 'LFG', 'Roleplay', 'Society', 'Combat', 'Magic', 'Gameplay', 'Errors']);
    // Every popup suffix is a real filter checkbox (the 12 + Gameplay).
    expect(rows.filter((s) => s !== 'Gameplay').sort()).toEqual(CHAT_FILTER_CHANNELS.map((c) => c.suffix).sort());
    const swatch = (s: string): string => (row(s).querySelector('[data-chat-popup-swatch]') as HTMLElement).dataset.chatPopupSwatch!;
    expect(swatch('AreaChat')).toBe(chatColorFor(ChatMessageType.Speech));
    expect(swatch('Tells')).toBe(chatColorFor(ChatMessageType.Tell));
    expect(swatch('Combat')).toBe(chatColorFor(ChatMessageType.Combat));
    expect(swatch('Magic')).toBe(chatColorFor(ChatMessageType.Magic));
    expect(swatch('Allegiance')).toBe(chatColorFor(ChatMessageType.Allegiance));
    expect(swatch('Errors')).toBe(RETAIL_CHAT_COLORS.brightRed);
    expect(swatch('General')).toBe(RETAIL_CHAT_COLORS.blueGrey);
    // Main: everything on except Society and Errors.
    expect(countText()).toBe('11 of 13 channels');
    expect(checked('Society')).toBe(false);
    expect(checked('Errors')).toBe(false);
    expect(checked('Gameplay')).toBe(true);
    // Tab 1 starts on Area chat + Tells only.
    ctxMenu(r, '1');
    expect(countText()).toBe('2 of 13 channels');
    expect(checked('AreaChat') && checked('Tells')).toBe(true);
    expect(checked('Combat')).toBe(false);
  });

  it('Done, Enter and Escape in the name field, and a click outside close it; a click inside does not', async () => {
    const r = await buildRig();
    ctxMenu(r, '1');
    click(r, row('Combat').querySelector('[data-chat-popup-box]')!);
    doc().body.dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true }));
    expect(popupEl()).toBeNull(); // outside
    ctxMenu(r, '1');
    popupEl()!.dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true }));
    row('Combat').dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true }));
    expect(popupEl()).not.toBeNull(); // inside
    click(r, action('done'));
    expect(popupEl()).toBeNull();
    ctxMenu(r, '1');
    key(r, nameField(), 'Enter');
    expect(popupEl()).toBeNull();
    ctxMenu(r, '1');
    key(r, nameField(), 'Escape');
    expect(popupEl()).toBeNull();
    // Typing in the field never reaches the game's key handlers.
    ctxMenu(r, '1');
    let seen = 0;
    const spy = (): void => { seen++; };
    doc().addEventListener('keydown', spy);
    key(r, nameField(), 'a');
    doc().removeEventListener('keydown', spy);
    expect(seen).toBe(0);
    // The talk-focus invariant: the popup never touches the source window id or main-entry flag.
    expect(r.ui.commandSourceWindowId).toBe(8);
    expect(r.ui.commandFromMainEntry).toBe(true);
  });

  it('flag off: a right click opens nothing (there is no strip), upstream options page unchanged', async () => {
    const r = await buildRig({ flag: false });
    expect(r.tabEl('1')).toBeNull();
    r.ui.openChatTabPopup(1, 10, 10);
    expect(popupEl()).toBeNull();
    openOptionsChat(r);
    expect(optRow('chatMainWindowGameplay')).toBeNull();
    expect(doc().body.textContent).toContain('Chat Window 1');
  });
});

describe('chat tabs popup - rename', () => {
  it('tab 2 renames to its window title and persists it in the server options; the strip follows', async () => {
    const r = await buildRig();
    ctxMenu(r, '2');
    nameField().value = 'Bargains';
    key(r, nameField(), 'Enter');
    r.runFrames();
    expect(r.ui.chatTabName(2)).toBe('Bargains');
    expect(r.labels()).toEqual(['Main', '1', 'Bargains', '3', '4']);
    expect((r.ui.buildChatWindowOptionsData() as GameplayOptionsData).chatWindows.get(3)!.title).toBe('Bargains');
    expect(r.inst(2).title).toBe('Bargains');
  });

  it('an over-long name is cut to 16 characters; the field also limits typing to 16', async () => {
    const r = await buildRig();
    ctxMenu(r, '3');
    expect(nameField().maxLength).toBe(16);
    nameField().value = 'A name that is far too long';
    key(r, nameField(), 'Enter');
    expect(r.ui.chatTabName(3)).toBe('A name that is f');
  });

  it('Main renames too: window 8 title option and the localStorage record', async () => {
    const r = await buildRig();
    ctxMenu(r, 'main');
    nameField().value = 'Hub';
    click(r, action('done'));
    r.runFrames();
    expect(r.labels()[0]).toBe('Hub');
    expect((r.ui.buildChatWindowOptionsData() as GameplayOptionsData).chatWindows.get(8)!.title).toBe('Hub');
    expect(r.ui.chatTabName('main')).toBe('Hub');
  });

  it('an empty name reverts to the default (and clears the persisted title)', async () => {
    const r = await buildRig();
    r.ui.renameChatTab(2, 'Bargains');
    ctxMenu(r, '2');
    expect(nameField().value).toBe('Bargains');
    nameField().value = '   ';
    key(r, nameField(), 'Enter');
    r.runFrames();
    expect(r.ui.chatTabName(2)).toBe('2');
    expect((r.ui.buildChatWindowOptionsData() as GameplayOptionsData).chatWindows.get(3)!.title).toBeUndefined();
    ctxMenu(r, 'main');
    nameField().value = 'Hub';
    key(r, nameField(), 'Enter');
    ctxMenu(r, 'main');
    nameField().value = '';
    key(r, nameField(), 'Enter');
    expect(r.ui.chatTabName('main')).toBe('Main');
    expect((r.ui.buildChatWindowOptionsData() as GameplayOptionsData).chatWindows.get(8)!.title).toBeUndefined();
  });
});

describe('chat tabs popup - channels and the single setter', () => {
  it('a popup toggle changes the NEXT line routing, the stored filter and the Options panel', async () => {
    const r = await buildRig();
    ctxMenu(r, '1');
    expect(checked('Combat')).toBe(false);
    r.ui.addSystemMessage('combat before', '#fff', ChatMessageType.Combat);
    expect(text(r.logOf(1))).not.toContain('combat before');
    expect(text(r.logOf('main'))).toContain('combat before');
    click(r, row('Combat'));
    expect(checked('Combat')).toBe(true);
    expect(countText()).toBe('3 of 13 channels');
    r.ui.addSystemMessage('combat after', '#fff', ChatMessageType.Combat);
    expect(text(r.logOf(1))).toContain('combat after'); // immediately, for new lines
    expect(text(r.logOf(1))).not.toContain('combat before'); // old lines are not re-routed
    // The persisted filter the server blob carries (window 2 = tab 1).
    expect((filterOf(r, 2) & 0x600040n)).toBe(0x600040n);
    // ... and the Options panel's row for that window.
    openOptionsChat(r);
    expect(optOn('chatWindow1Combat')).toBe(true);
    // Toggling off stops routing again.
    click(r, row('Combat'));
    r.ui.addSystemMessage('combat third', '#fff', ChatMessageType.Combat);
    expect(text(r.logOf(1))).not.toContain('combat third');
    expect(filterOf(r, 2) & 0x600040n).toBe(0n);
  });

  it('Main fully editable: Gameplay off stops Broadcast lines in the main log and clears the blob bits', async () => {
    const r = await buildRig();
    ctxMenu(r, 'main');
    r.ui.addSystemMessage('bcast one', '#fff', ChatMessageType.Broadcast);
    expect(text(r.logOf('main'))).toContain('bcast one');
    click(r, row('Gameplay'));
    expect(checked('Gameplay')).toBe(false);
    r.ui.addSystemMessage('bcast two', '#fff', ChatMessageType.Broadcast);
    expect(text(r.logOf('main'))).not.toContain('bcast two');
    expect(filterOf(r, 8) & GAMEPLAY_FILTER_MASK).toBe(0n);
    // Main's Tells off: the filter loses 0x18.
    click(r, row('Tells'));
    expect(filterOf(r, 8) & 0x18n).toBe(0n);
  });

  it('every popup change marks the chat options dirty (the save callback fires on flush) and saves the settings', async () => {
    const r = await buildRig();
    const saves: GameplayOptionsData[] = [];
    r.ui.callbacks.onSaveChatWindowOptions = (d: GameplayOptionsData) => { saves.push(d); };
    ctxMenu(r, '4');
    click(r, row('Society'));
    r.ui.flushChatOptionsSave();
    expect(saves.length).toBe(1);
    expect(saves[0].chatWindows.get(5)!.filter! & 0x100000000n).toBe(0x100000000n);
    const stored = JSON.parse(domWindow.localStorage.getItem([...Object.keys(domWindow.localStorage)].find((k) => /option/i.test(k)) ?? '') ?? '{}');
    expect(JSON.stringify(stored)).toContain('chatWindow4Society');
  });

  it('an Options panel click shows in an open popup, and a popup click shows in the open Options panel', async () => {
    const r = await buildRig();
    openOptionsChat(r);
    ctxMenu(r, '2');
    expect(checked('Combat')).toBe(false);
    click(r, optRow('chatWindow2Combat')!);
    expect(checked('Combat')).toBe(true);
    expect(countText()).toBe('2 of 13 channels'); // Allegiance + Combat
    expect(optOn('chatWindow2Combat')).toBe(true);
    // Popup -> panel (the panel re-rendered underneath).
    click(r, row('Trade'));
    expect(optOn('chatWindow2Trade')).toBe(true);
    // The Options click went through the one setter: the blob filter follows too.
    expect(filterOf(r, 3) & 0x600040n).toBe(0x600040n);
    r.ui.addSystemMessage('combat via options', '#fff', ChatMessageType.Combat);
    expect(text(r.logOf(2))).toContain('combat via options');
  });

  it('Reset puts the name and the channels back to the window defaults (Main included)', async () => {
    const r = await buildRig();
    r.ui.renameChatTab(1, 'Mine');
    ctxMenu(r, '1');
    click(r, row('Combat'));
    click(r, row('Tells'));
    click(r, row('Gameplay'));
    expect(countText()).toBe('3 of 13 channels'); // AreaChat + Combat + Gameplay
    click(r, action('reset'));
    expect(r.ui.chatTabName(1)).toBe('1');
    expect(nameField().value).toBe('1');
    expect(countText()).toBe('2 of 13 channels');
    expect(checked('Tells') && checked('AreaChat')).toBe(true);
    expect(checked('Combat') || checked('Gameplay')).toBe(false);
    expect(filterOf(r, 2)).toBe(computeChatWindowFilter(() => undefined, 1));
    // Main: Society on, Tells off, then Reset = the main default filter.
    ctxMenu(r, 'main');
    click(r, row('Society'));
    click(r, row('Tells'));
    click(r, row('Gameplay'));
    click(r, action('reset'));
    expect(filterOf(r, 8)).toBe(computeChatWindowFilter(() => undefined, 'main'));
    expect(countText()).toBe('11 of 13 channels');
  });
});

describe('chat tabs popup - Pop out / Dock', () => {
  it('the button flips between Pop out and Dock and moves the tab', async () => {
    const r = await buildRig();
    ctxMenu(r, '2');
    expect(action('pop').dataset.chatPopupPop).toBe('pop-out');
    click(r, action('pop'));
    expect(r.ui.isChatTabPoppedOut(2)).toBe(true);
    expect(popupEl()).not.toBeNull(); // stays open, label flipped
    expect(action('pop').dataset.chatPopupPop).toBe('dock');
    click(r, action('pop'));
    expect(r.ui.isChatTabPoppedOut(2)).toBe(false);
    expect(action('pop').dataset.chatPopupPop).toBe('pop-out');
  });

  it('is disabled (and does nothing) when popping out would leave no docked tab; Dock is never disabled', async () => {
    const r = await buildRig();
    for (const t of [1, 2, 3, 4] as const) r.ui.popOutChatTab(t);
    ctxMenu(r, 'main');
    expect(action('pop').dataset.disabled).toBe('1');
    click(r, action('pop'));
    expect(r.ui.isChatTabPoppedOut('main')).toBe(false);
    r.ui.dockChatTab(2);
    click(r, action('done'));
    ctxMenu(r, 'main');
    expect(action('pop').dataset.disabled).toBe('0');
    // A popped-out tab can always dock, even with one docked tab left.
    click(r, action('done'));
    r.ui.openChatTabPopup(3, 100, 100);
    expect(action('pop').dataset.chatPopupPop).toBe('dock');
    expect(action('pop').dataset.disabled).toBe('0');
  });
});

describe('chat tabs popup - a popped-out window reaches its settings', () => {
  const TITLE_BAR = '[data-element-id="0x10000529"]';
  const gear = (r: Rig, tab: TabKey): HTMLElement | null => (r.inst(tab).panelEl as HTMLElement).querySelector('[data-chat-tab-settings]');
  const titleBar = (r: Rig, tab: TabKey): HTMLElement => (r.inst(tab).panelEl as HTMLElement).querySelector(TITLE_BAR) as HTMLElement;

  it('the title bar has a settings button beside Dock; clicking it opens that tab\'s popup at the pointer', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(2);
    const g = gear(r, 2)!;
    expect(g).toBeTruthy();
    expect(g.dataset.chatTabSettings).toBe('2');
    expect(g.title).toBeTruthy();
    expect(g.querySelector('svg')).toBeTruthy(); // the inline stroke icon
    expect((r.inst(2).panelEl as HTMLElement).querySelector('[data-chat-tab-dock="2"]')).toBeTruthy();
    expect(popupEl()).toBeNull();
    g.dispatchEvent(new r.win.MouseEvent('click', { bubbles: true, cancelable: true, clientX: 420, clientY: 200 }));
    const p = popupEl()!;
    expect(p.dataset.chatTabPopup).toBe('2');
    expect(parseInt(p.style.left)).toBe(420);
    expect(action('pop').dataset.chatPopupPop).toBe('dock'); // it is the popped-out tab's popup
    expect(nameField().value).toBe('2');
  });

  it('a right click on the title bar opens the same popup (and the browser menu is suppressed)', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(3);
    const ev = new r.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 150 });
    titleBar(r, 3).dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    const p = popupEl()!;
    expect(p.dataset.chatTabPopup).toBe('3');
    expect(parseInt(p.style.left)).toBe(500);
  });

  it('Main popped out has both: its own gear and title bar open Main\'s popup', async () => {
    const r = await buildRig();
    expect(r.ui.popOutChatTab('main')).toBe(true);
    const g = gear(r, 'main')!;
    expect(g.dataset.chatTabSettings).toBe('main');
    g.dispatchEvent(new r.win.MouseEvent('click', { bubbles: true, cancelable: true, clientX: 300, clientY: 120 }));
    expect(popupEl()!.dataset.chatTabPopup).toBe('main');
    expect(nameField().value).toBe('Main');
    click(r, action('done'));
    expect(popupEl()).toBeNull();
    titleBar(r, 'main').dispatchEvent(new r.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 310, clientY: 130 }));
    expect(popupEl()!.dataset.chatTabPopup).toBe('main');
  });

  it('the settings are the live ones: a channel toggled from a popped-out window\'s popup routes the next line there', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(2);
    titleBar(r, 2).dispatchEvent(new r.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 100 }));
    expect(checked('Combat')).toBe(false);
    r.ui.addSystemMessage('combat before', '#fff', ChatMessageType.Combat);
    expect(text(r.logOf(2))).not.toContain('combat before'); // control: the log shows lines (below) and not this one yet
    click(r, box('Combat'));
    expect(checked('Combat')).toBe(true);
    r.ui.addSystemMessage('combat after', '#fff', ChatMessageType.Combat);
    expect(text(r.logOf(2))).toContain('combat after');
  });

  it('chat tabs off (flag off, or retail): no settings button and no title bar menu', async () => {
    for (const opts of [{ flag: false }, { retail: true }]) {
      const r = await buildRig(opts);
      // With tabs off the retail window 2 is a plain floaty window; open it and look.
      r.ui.toggleFloatyChatWindow(1, true);
      expect(gear(r, 1)).toBeNull();
      const ev = new r.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 100 });
      titleBar(r, 1).dispatchEvent(ev);
      expect(popupEl()).toBeNull();
      expect(ev.defaultPrevented).toBe(false);
    }
  });
});

describe('chat tabs popup - the log readers are not vacuous', () => {
  it('text() sees a shown line in every rig variant (tabs on, flag off, retail), so a `not.toContain` on a log can fail', async () => {
    for (const opts of [{}, { flag: false }, { retail: true }] as const) {
      const r = await buildRig(opts);
      r.ui.addSystemMessage('probe line', '#fff', ChatMessageType.Broadcast);
      const mainEl = doc().querySelector('#chat-messages') as HTMLElement;
      // The rig draws no bitmap font, so a line is a span with real text. If a rig ever gets a ready font renderer a
      // line becomes a canvas (textContent empty) and this fails first, instead of every negative below going vacuous;
      // the canvas form is read through data-ac-chat-text / innerHTML.
      expect(text(mainEl)).toContain('probe line');
      expect(mainEl.innerHTML).toContain('probe line');
    }
  });
});

describe('chat tabs - Options panel Chat tab (DreamWeave)', () => {
  it('sections are labelled by tab name; Main gets a Gameplay row; a rename updates an open page', async () => {
    const r = await buildRig();
    r.ui.renameChatTab(1, 'Social');
    r.ui.renameChatTab('main', 'Hub');
    openOptionsChat(r);
    const t = doc().body.textContent ?? '';
    expect(t).toContain('Social');
    expect(t).toContain('Hub');
    expect(t).not.toContain('Main Chat Window');
    expect(t).not.toContain('Chat Window 1');
    expect(optRow('chatMainWindowGameplay')).not.toBeNull();
    expect(optOn('chatMainWindowGameplay')).toBe(true);
    r.ui.renameChatTab(1, 'Banter');
    expect(doc().body.textContent).toContain('Banter'); // re-rendered while open
    expect(doc().body.textContent).not.toContain('Social');
  });

  it('the server blob maps Main\'s Gameplay bits to its key (and not when chat tabs are off)', async () => {
    const mainDefault = computeChatWindowFilter(() => undefined, 'main');
    const r = await buildRig({ server: blob([[8, { filter: mainDefault & ~GAMEPLAY_FILTER_MASK }]]) });
    expect(r.ui.optionsSettings.chatMainWindowGameplay).toBe(false);
    expect(r.ui.chatChannelOn('main', 'Gameplay')).toBe(false);
    expect(filterOf(r, 8) & GAMEPLAY_FILTER_MASK).toBe(0n);
    // Round trip through the codec and a fresh login.
    const r2 = await buildRig({ server: viaCodec(r.ui.buildChatWindowOptionsData()) });
    expect(r2.ui.chatChannelOn('main', 'Gameplay')).toBe(false);
    // Flag off: retail never reads the key, the main window keeps those bits always on.
    const r3 = await buildRig({ flag: false, server: blob([[8, { filter: mainDefault & ~GAMEPLAY_FILTER_MASK }]]) });
    expect(r3.ui.optionsSettings.chatMainWindowGameplay).toBe(true);
    expect(filterOf(r3, 8)).toBe(mainDefault);
  });
});

describe('chat tabs popup - review fixes', () => {
  it('open + Done writes nothing: no dirty flag, no save; a stale field never overwrites a newer /title', async () => {
    const r = await buildRig();
    const saves: GameplayOptionsData[] = [];
    r.ui.callbacks.onSaveChatWindowOptions = (d: GameplayOptionsData) => { saves.push(d); };
    for (const tab of ['1', '3', 'main']) {
      ctxMenu(r, tab);
      click(r, action('done'));
    }
    expect(r.ui.chatOptionsDirty).toBe(false);
    r.ui.flushChatOptionsSave();
    expect(saves.length).toBe(0);
    // /title while the popup is open: the field follows, and closing keeps the new title.
    ctxMenu(r, '3');
    r.ui.setChatWindowTitle(CHAT_TAB_WINDOW_IDS['3'], 'Bob');
    expect(nameField().value).toBe('Bob');
    doc().body.dispatchEvent(new r.win.MouseEvent('mousedown', { bubbles: true }));
    expect(r.ui.chatTabName(3)).toBe('Bob');
    // A field the player is mid-edit in is left alone.
    ctxMenu(r, '3');
    nameField().value = 'Zed';
    r.ui.setChatWindowTitle(CHAT_TAB_WINDOW_IDS['3'], 'Carol');
    expect(nameField().value).toBe('Zed');
    key(r, nameField(), 'Enter');
    expect(r.ui.chatTabName(3)).toBe('Zed');
  });

  it('an empty field on an unrenamed tab is also a no-op (empty means the default name)', async () => {
    const r = await buildRig();
    ctxMenu(r, '2');
    nameField().value = '';
    click(r, action('done'));
    expect(r.ui.chatOptionsDirty).toBe(false);
  });

  it('pop-out / dock from elsewhere (keys, window Dock) refreshes the open popup: label and disabled state', async () => {
    const r = await buildRig();
    ctxMenu(r, '2');
    expect(action('pop').dataset.chatPopupPop).toBe('pop-out');
    r.ui.toggleFloatyChatWindow(2); // the 2 key: tab 2 pops out
    expect(action('pop').dataset.chatPopupPop).toBe('dock');
    r.ui.dockChatTab(2);
    expect(action('pop').dataset.chatPopupPop).toBe('pop-out');
    click(r, action('done'));
    ctxMenu(r, 'main');
    expect(action('pop').dataset.disabled).toBe('0');
    for (const n of [1, 2, 3, 4]) r.ui.toggleFloatyChatWindow(n, true); // every other tab out: Main is the last docked
    expect(action('pop').dataset.disabled).toBe('1');
    r.ui.toggleFloatyChatWindow(3, false);
    expect(action('pop').dataset.disabled).toBe('0');
  });

  it('Escape closes from the body and from the field, is consumed (the game\'s document key router never sees it), and cancels a name edit; Enter commits', async () => {
    const r = await buildRig();
    // The game's router: a bubble-phase keydown listener on the document (main.ts).
    const routed: string[] = [];
    const router = (e: Event): void => { routed.push((e as KeyboardEvent).key); };
    doc().addEventListener('keydown', router);
    ctxMenu(r, '2');
    nameField().value = 'Zed';
    const esc = new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    doc().body.dispatchEvent(esc);
    expect(popupEl()).toBeNull();
    expect(r.ui.chatTabName(2)).toBe('2'); // cancelled
    expect(routed).toEqual([]); // consumed: the router did not see the Escape
    expect(esc.defaultPrevented).toBe(true);
    ctxMenu(r, '2');
    nameField().value = 'Zed';
    key(r, nameField(), 'Escape'); // in the field: cancels too, also consumed
    expect(popupEl()).toBeNull();
    expect(r.ui.chatTabName(2)).toBe('2');
    expect(routed).toEqual([]);
    // A modified Escape is not ours either: Shift+Escape (End Character Session) goes on to the game and the popup stays.
    ctxMenu(r, '2');
    for (const mod of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey'] as const) {
      routed.length = 0;
      const ev = new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, [mod]: true });
      doc().body.dispatchEvent(ev);
      expect(routed).toEqual(['Escape']);
      expect(ev.defaultPrevented).toBe(false);
      expect(popupEl()).not.toBeNull();
    }
    routed.length = 0;
    click(r, action('done'));
    // Only Escape is taken: another key with the popup open still reaches the game's router (control for the checks above).
    ctxMenu(r, '2');
    doc().body.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'F3', bubbles: true, cancelable: true }));
    expect(routed).toEqual(['F3']);
    expect(popupEl()).not.toBeNull();
    click(r, action('done'));
    doc().removeEventListener('keydown', router);
    ctxMenu(r, '2');
    nameField().value = 'Zed';
    key(r, nameField(), 'Enter');
    expect(r.ui.chatTabName(2)).toBe('Zed');
    // Nothing is listening for Escape once closed: it is not consumed any more.
    let late = 0;
    const lateSpy = (): void => { late++; };
    doc().addEventListener('keydown', lateSpy);
    doc().body.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    doc().removeEventListener('keydown', lateSpy);
    expect(late).toBe(1);
    expect(popupEl()).toBeNull();
  });

  it('closing hands focus back to the chat entry the player had when it would fall to the body', async () => {
    const r = await buildRig();
    const entry = doc().createElement('input');
    doc().body.appendChild(entry);
    entry.focus();
    expect(doc().activeElement).toBe(entry);
    ctxMenu(r, '2');
    nameField().focus();
    expect(doc().activeElement).toBe(nameField());
    key(r, nameField(), 'Enter');
    expect(popupEl()).toBeNull();
    expect(doc().activeElement).toBe(entry);
    // Focus the player moved elsewhere on purpose is not taken back.
    const other = doc().createElement('input');
    doc().body.appendChild(other);
    ctxMenu(r, '2');
    other.focus();
    click(r, action('done'));
    expect(doc().activeElement).toBe(other);
  });

  it('a server option blob applied while the popup and the Options page are open updates both', async () => {
    const r = await buildRig();
    openOptionsChat(r);
    ctxMenu(r, 'main');
    expect(checked('Gameplay')).toBe(true);
    expect(optOn('chatMainWindowGameplay')).toBe(true);
    r.ui.setServerChatWindowOptions(blob([[8, { filter: computeChatWindowFilter(() => undefined, 'main') & ~GAMEPLAY_FILTER_MASK }]]));
    expect(checked('Gameplay')).toBe(false);
    expect(countText()).toBe('10 of 13 channels');
    expect(optOn('chatMainWindowGameplay')).toBe(false);
  });

  it('not DreamWeave (flag on): no strip, no popup, the retail options page, the blob loader leaves Main Gameplay alone', async () => {
    const mainDefault = computeChatWindowFilter(() => undefined, 'main');
    const r = await buildRig({ retail: true, server: blob([[8, { filter: mainDefault & ~GAMEPLAY_FILTER_MASK }]]) });
    expect(r.tabEl('1')).toBeNull();
    r.ui.openChatTabPopup(1, 10, 10);
    expect(popupEl()).toBeNull();
    openOptionsChat(r);
    expect(optRow('chatMainWindowGameplay')).toBeNull();
    expect(doc().body.textContent).toContain('Chat Window 1');
    expect(r.ui.optionsSettings.chatMainWindowGameplay).toBe(true);
  });

  it('the popup goes with a HUD rebuild and with unhosting', async () => {
    const r = await buildRig();
    ctxMenu(r, '1');
    expect(popupEl()).not.toBeNull();
    r.ui.renderHUD();
    expect(popupEl()).toBeNull();
    const r2 = await buildRig();
    ctxMenu(r2, '1');
    expect(popupEl()).not.toBeNull();
    r2.ui.layoutRenderer = null; // renderFloatyChatWindows with nothing to host: back to the retail layout
    r2.ui.renderFloatyChatWindows();
    expect(popupEl()).toBeNull();
  });

  it('renaming a popped-out tab (also from the popup) updates its floaty window title', async () => {
    const r = await buildRig();
    r.ui.popOutChatTab(2);
    const titleOf = (): string | undefined => {
      const panel = r.inst(2).panelEl as HTMLElement;
      return r.handles.find((h: Any) => panel.contains(h.root))?.texts.get(0x100004d9);
    };
    r.ui.renameChatTab(2, 'Bargains');
    expect(titleOf()).toBe('Bargains');
    r.ui.openChatTabPopup(2, 100, 100); // a popped-out tab has no strip entry: reached through the hook directly
    expect(nameField().value).toBe('Bargains');
    nameField().value = 'Haggle';
    key(r, nameField(), 'Enter');
    expect(titleOf()).toBe('Haggle');
    expect((r.ui.buildChatWindowOptionsData() as GameplayOptionsData).chatWindows.get(3)!.title).toBe('Haggle');
  });

  it('the Main Gameplay key counts only while chat tabs are wanted: a rollback cannot leave Main filtered', async () => {
    const mainDefault = computeChatWindowFilter(() => undefined, 'main');
    for (const opts of [{ flag: false }, { retail: true }] as const) {
      const r = await buildRig(opts);
      r.ui.optionsSettings.chatMainWindowGameplay = false; // left behind by a session with chat tabs on
      r.ui.addSystemMessage('bcast kept', '#fff', ChatMessageType.Broadcast);
      expect((doc().querySelector('#chat-messages') as HTMLElement).innerHTML).toContain('bcast kept');
      expect(filterOf(r, 8)).toBe(mainDefault);
      expect(r.ui.chatChannelOn('main', 'Gameplay')).toBe(true);
    }
    const on = await buildRig();
    const mainHtml = (): string => (doc().querySelector('#chat-messages') as HTMLElement).innerHTML;
    on.ui.addSystemMessage('bcast shown', '#fff', ChatMessageType.Broadcast);
    expect(mainHtml()).toContain('bcast shown'); // positive control: this log renders lines in this rig
    on.ui.optionsSettings.chatMainWindowGameplay = false;
    on.ui.addSystemMessage('bcast hidden', '#fff', ChatMessageType.Broadcast);
    expect(mainHtml()).not.toContain('bcast hidden');
  });
});
