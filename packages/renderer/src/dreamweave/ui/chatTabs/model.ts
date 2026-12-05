/**
 * Chat tabs - pure model (no DOM, no globals). The tab -> chat window id
 * table lives ONLY here (CHAT_TAB_WINDOW_IDS); every other module reads it
 * through this file.
 *
 * Main = chat window 8, tabs 1-4 = chat windows 2-5 (the retail floaty
 * ChatInterface window ids, see FLOATY_CHAT_WINDOWS).
 */
import {
  FLOATY_CHAT_WINDOWS,
  MAIN_CHAT_DEFAULT_FILTER,
  MAIN_CHAT_WINDOW_ID,
} from '../../../ui/FloatyChatModel.js';

export type ChatTabId = 'main' | 1 | 2 | 3 | 4;

/** Strip order. */
export const CHAT_TAB_IDS: readonly ChatTabId[] = ['main', 1, 2, 3, 4];

/** The ONLY tab -> chat window id table. */
export const CHAT_TAB_WINDOW_IDS: Readonly<Record<string, number>> = {
  main: MAIN_CHAT_WINDOW_ID,
  1: FLOATY_CHAT_WINDOWS[0].windowId,
  2: FLOATY_CHAT_WINDOWS[1].windowId,
  3: FLOATY_CHAT_WINDOWS[2].windowId,
  4: FLOATY_CHAT_WINDOWS[3].windowId,
};

export const CHAT_TAB_NAME_MAX = 16;
export const CHAT_TAB_UNSEEN_CAP = 99;

export interface ChatTabRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ChatTab {
  id: ChatTabId;
  windowId: number;
  /** Custom name; absent = default name. */
  name?: string;
  poppedOut: boolean;
  rect?: ChatTabRect;
}

export interface ChatTabsState {
  /** Always CHAT_TAB_IDS order. */
  tabs: readonly ChatTab[];
  activeTab: ChatTabId;
  /** Unseen line counts for docked, non-active tabs only (absent = 0). */
  unseen: Readonly<Partial<Record<string, number>>>;
}

export function chatTabWindowId(id: ChatTabId): number {
  return CHAT_TAB_WINDOW_IDS[String(id)];
}

export function defaultTabName(id: ChatTabId): string {
  return id === 'main' ? 'Main' : String(id);
}

/** Default text-type filter (low dword) for a tab; imported, never copied. */
export function defaultTabFilter(id: ChatTabId): number {
  return id === 'main' ? MAIN_CHAT_DEFAULT_FILTER : FLOATY_CHAT_WINDOWS[id - 1].defaultFilter;
}

export function tabDisplayName(tab: ChatTab): string {
  return tab.name ? tab.name : defaultTabName(tab.id);
}

function getTab(state: ChatTabsState, id: ChatTabId): ChatTab | undefined {
  return state.tabs.find((t) => t.id === id);
}

function withUnseen(
  unseen: ChatTabsState['unseen'],
  id: ChatTabId,
  n: number,
): ChatTabsState['unseen'] {
  const next: Partial<Record<string, number>> = { ...unseen };
  if (n > 0) next[String(id)] = n;
  else delete next[String(id)];
  return next;
}

/** Initial state: all docked, Main active, no counts. */
export function createChatTabsState(): ChatTabsState {
  return {
    tabs: CHAT_TAB_IDS.map((id) => ({
      id,
      windowId: chatTabWindowId(id),
      poppedOut: false,
    })),
    activeTab: 'main',
    unseen: {},
  };
}

/**
 * Invariants: at least one docked tab (all popped -> dock Main); the active
 * tab is docked (else next docked tab in strip order, wrapping); popped-out
 * tabs carry no unseen count.
 */
export function normalizeTabs(state: ChatTabsState): ChatTabsState {
  let tabs = state.tabs;
  if (tabs.every((t) => t.poppedOut)) {
    tabs = tabs.map((t) => (t.id === 'main' ? { ...t, poppedOut: false } : t));
  }
  const isDocked = (id: ChatTabId): boolean => tabs.some((t) => t.id === id && !t.poppedOut);
  let active = state.activeTab;
  if (!isDocked(active)) {
    const start = Math.max(0, CHAT_TAB_IDS.indexOf(active));
    for (let i = 1; i <= CHAT_TAB_IDS.length; i++) {
      const cand = CHAT_TAB_IDS[(start + i) % CHAT_TAB_IDS.length];
      if (isDocked(cand)) {
        active = cand;
        break;
      }
    }
  }
  const unseen: Partial<Record<string, number>> = {};
  for (const t of tabs) {
    const n = state.unseen[String(t.id)];
    if (!t.poppedOut && t.id !== active && typeof n === 'number' && n > 0) {
      unseen[String(t.id)] = Math.floor(n);
    }
  }
  return { tabs, activeTab: active, unseen };
}

export function selectTab(state: ChatTabsState, id: ChatTabId): ChatTabsState {
  const tab = getTab(state, id);
  if (!tab || tab.poppedOut) return state;
  return {
    ...state,
    activeTab: id,
    unseen: withUnseen(state.unseen, id, 0),
  };
}

/** Pop a tab out. Refused (state returned unchanged) if it would leave zero docked. */
export function popOut(state: ChatTabsState, id: ChatTabId, rect?: ChatTabRect): ChatTabsState {
  const tab = getTab(state, id);
  if (!tab || tab.poppedOut) return state;
  const dockedCount = state.tabs.filter((t) => !t.poppedOut).length;
  if (dockedCount <= 1) return state;
  const tabs = state.tabs.map((t) =>
    t.id === id ? { ...t, poppedOut: true, ...(rect ? { rect } : {}) } : t,
  );
  return normalizeTabs({ ...state, tabs, unseen: withUnseen(state.unseen, id, 0) });
}

/** Return a popped-out tab to the strip; clears its count. Does not change the active tab. */
export function dock(state: ChatTabsState, id: ChatTabId): ChatTabsState {
  const tab = getTab(state, id);
  if (!tab || !tab.poppedOut) return state;
  const tabs = state.tabs.map((t) => (t.id === id ? { ...t, poppedOut: false } : t));
  return { ...state, tabs, unseen: withUnseen(state.unseen, id, 0) };
}

/** Remember a floating tab's rect (any tab). */
export function setTabRect(state: ChatTabsState, id: ChatTabId, rect: ChatTabRect | undefined): ChatTabsState {
  if (!getTab(state, id)) return state;
  const tabs = state.tabs.map((t) => {
    if (t.id !== id) return t;
    const { rect: _old, ...rest } = t;
    return rect ? { ...rest, rect } : rest;
  });
  return { ...state, tabs };
}

/** Strip control chars, trim, cap at 16 code points, empty -> default name (stored as no name). */
export function normalizeTabName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return Array.from(clean).slice(0, CHAT_TAB_NAME_MAX).join('').trim();
}

export function rename(state: ChatTabsState, id: ChatTabId, raw: string): ChatTabsState {
  if (!getTab(state, id)) return state;
  const name = normalizeTabName(typeof raw === 'string' ? raw : '');
  const tabs = state.tabs.map((t) => {
    if (t.id !== id) return t;
    const { name: _old, ...rest } = t;
    return name && name !== defaultTabName(id) ? { ...rest, name } : rest;
  });
  return { ...state, tabs };
}

/**
 * A line was displayed in `id`'s log. Counts only while the tab is docked
 * and not active.
 */
export function onLineDisplayed(state: ChatTabsState, id: ChatTabId): ChatTabsState {
  const tab = getTab(state, id);
  if (!tab || tab.poppedOut || id === state.activeTab) return state;
  const n = (state.unseen[String(id)] ?? 0) + 1;
  return { ...state, unseen: withUnseen(state.unseen, id, n) };
}

/** Count to show for a tab; popped-out and active tabs report 0. */
export function unseenCount(state: ChatTabsState, id: ChatTabId): number {
  const tab = getTab(state, id);
  if (!tab || tab.poppedOut || id === state.activeTab) return 0;
  return state.unseen[String(id)] ?? 0;
}

export interface ChatTabLabel {
  text: string;
  /** Gold "has unseen" look. */
  hasUnseen: boolean;
}

/** `Name` or `Name (N)`; `99+` above 99; the active tab never shows a count. */
export function tabLabel(name: string, unseen: number, isActive: boolean): ChatTabLabel {
  if (isActive || !(unseen > 0)) return { text: name, hasUnseen: false };
  const n = unseen > CHAT_TAB_UNSEEN_CAP ? `${CHAT_TAB_UNSEEN_CAP}+` : String(Math.floor(unseen));
  return { text: `${name} (${n})`, hasUnseen: true };
}

// ---------------------------------------------------------------------------
// localStorage record
// ---------------------------------------------------------------------------

export interface ChatTabsRecord {
  /** '' = default title. */
  mainTitle: string;
  mainPoppedOut: boolean;
  mainRect: ChatTabRect | null;
  activeTab: ChatTabId;
}

/** Injected storage (a subset of Storage) so tests need no global. */
export interface ChatTabsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function chatTabsStorageKey(scope: string): string {
  return `ac_chat_tabs_v1:${scope}`;
}

export function defaultChatTabsRecord(): ChatTabsRecord {
  return { mainTitle: '', mainPoppedOut: false, mainRect: null, activeTab: 'main' };
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function parseRect(v: unknown): ChatTabRect | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (!isFiniteNum(r.x) || !isFiniteNum(r.y) || !isFiniteNum(r.w) || !isFiniteNum(r.h)) return null;
  if (r.w <= 0 || r.h <= 0) return null;
  return { x: r.x, y: r.y, w: r.w, h: r.h };
}

/** Defensive parse: bad JSON / missing / wrong types fall back to defaults per field. */
export function parseChatTabsRecord(raw: string | null | undefined): ChatTabsRecord {
  const out = defaultChatTabsRecord();
  if (typeof raw !== 'string') return out;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  const d = data as Record<string, unknown>;
  if (typeof d.mainTitle === 'string') out.mainTitle = normalizeTabName(d.mainTitle);
  if (typeof d.mainPoppedOut === 'boolean') out.mainPoppedOut = d.mainPoppedOut;
  out.mainRect = parseRect(d.mainRect);
  if (typeof d.activeTab === 'string' || typeof d.activeTab === 'number') {
    const found = CHAT_TAB_IDS.find((id) => id === d.activeTab);
    if (found !== undefined) out.activeTab = found;
  }
  return out;
}

export function loadChatTabsRecord(storage: ChatTabsStorage | null | undefined, scope: string): ChatTabsRecord {
  if (!storage) return defaultChatTabsRecord();
  try {
    return parseChatTabsRecord(storage.getItem(chatTabsStorageKey(scope)));
  } catch {
    return defaultChatTabsRecord();
  }
}

/** Returns false if the write failed (quota, private mode). */
export function saveChatTabsRecord(
  storage: ChatTabsStorage | null | undefined,
  scope: string,
  record: ChatTabsRecord,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(chatTabsStorageKey(scope), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/** Project the persisted fields out of live state. */
export function recordFromState(state: ChatTabsState): ChatTabsRecord {
  const main = getTab(state, 'main');
  return {
    mainTitle: main?.name ?? '',
    mainPoppedOut: main?.poppedOut ?? false,
    mainRect: main?.rect ?? null,
    activeTab: state.activeTab,
  };
}

/** Apply a stored record onto a state (Main fields + active tab), normalized. */
export function applyRecord(state: ChatTabsState, record: ChatTabsRecord): ChatTabsState {
  const tabs = state.tabs.map((t) => {
    if (t.id !== 'main') return t;
    const { name: _n, rect: _r, ...rest } = t;
    return {
      ...rest,
      poppedOut: record.mainPoppedOut,
      ...(record.mainTitle ? { name: record.mainTitle } : {}),
      ...(record.mainRect ? { rect: record.mainRect } : {}),
    };
  });
  return normalizeTabs({ ...state, tabs, activeTab: record.activeTab });
}
