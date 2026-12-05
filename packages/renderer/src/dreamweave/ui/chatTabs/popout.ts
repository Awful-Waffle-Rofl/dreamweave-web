/**
 * Chat tabs - pop-out helpers (pure, no DOM). GameUI owns the DOM moves; this
 * file owns what a popped-out Main window is made of and how persisted window
 * options turn into tab state.
 *
 * Tabs 1-4 are floaty chat windows 2-5: poppedOut <-> server option visible
 * (0x1000008A), rect <-> x/y/w/h (0x10000086-89), name <-> title (0x1000008D).
 *
 * Main (window 8) is different. NEVER write `visible` on window 8: the retail
 * client reads 0x1000008A for it (gmFloatyMainChatUI::UpdateFromPlayerModule
 * @ 004d2970), so a retail client sharing the character would hide its main
 * chat. Main's pop-out state and rect therefore live in the localStorage
 * record (model.ts), and only its NAME rides the server as option 0x1000008D
 * on window 8: no window-8 reader ever looks at that option (only
 * gmFloatyChatUI::UpdateFromPlayerModule @ 004ce3f0 reads it, and only
 * gmFloatyChatUI::SetWindowTitle @ 004ceaa0 writes it), so retail carries it
 * through untouched and it follows the character.
 */
import {
  FLOATY_CHAT_WINDOWS,
  MAIN_CHAT_DEFAULT_FILTER,
  type FloatyChatWindowDef,
} from '../../../ui/FloatyChatModel.js';
import {
  CHAT_TAB_WINDOW_IDS,
  defaultTabName,
  normalizeTabName,
  normalizeTabs,
  type ChatTab,
  type ChatTabId,
  type ChatTabRect,
  type ChatTabsState,
} from './model.js';

/** A floaty window definition; index 0 is the popped-out Main window. */
export type ChatFloatyDef = Omit<FloatyChatWindowDef, 'index'> & { index: 0 | 1 | 2 | 3 | 4 };

/**
 * Main's pop-out is the SAME floaty template instantiated a fifth time (the
 * subtree of the first floaty window's element), so it shares that window's
 * element id and differs only in what it is attached to: window id 8, no 1-4
 * button, Main's default filter and title.
 */
export const MAIN_FLOATY_DEF: ChatFloatyDef = {
  ...FLOATY_CHAT_WINDOWS[0],
  index: 0,
  buttonElementId: 0,
  commandId: 0,
  windowId: CHAT_TAB_WINDOW_IDS.main,
  defaultFilter: MAIN_CHAT_DEFAULT_FILTER,
  defaultTitle: defaultTabName('main'),
  // Beside the stack of four default floaty rects (x 0..250 on the left edge).
  defaultRect: { x: 260, y: 35, w: 250, h: 104 },
};

/** The floaty window definition of a tab (Main = MAIN_FLOATY_DEF). */
export function floatyDefForTab(id: ChatTabId): ChatFloatyDef {
  return id === 'main' ? MAIN_FLOATY_DEF : FLOATY_CHAT_WINDOWS[id - 1];
}

/** The tab a floaty definition index belongs to (0 = Main). */
export function tabIdForFloatyIndex(index: number): ChatTabId {
  return index === 0 ? 'main' : (index as 1 | 2 | 3 | 4);
}

export interface FloatyWindowStatus {
  /** Tab id 1-4. */
  id: 1 | 2 | 3 | 4;
  /** The window is open (server option visible, else the localStorage stand-in). */
  open: boolean;
  /** Custom title, if any. */
  title?: string;
}

/**
 * Tabs 1-4 take their pop-out state and name from the floaty windows: an open window is a popped-out
 * tab, a custom title is the tab's name. Main is left alone. The result is normalized (a docked tab
 * stays active, at least one tab is docked).
 */
export function applyWindowStatuses(
  state: ChatTabsState,
  statuses: readonly FloatyWindowStatus[],
): ChatTabsState {
  const tabs = state.tabs.map((t): ChatTab => {
    const s = statuses.find((w) => w.id === t.id);
    if (!s) return t;
    const { name: _n, ...rest } = t;
    const name = typeof s.title === 'string' ? normalizeTabName(s.title) : '';
    return { ...rest, poppedOut: s.open, ...(name && name !== defaultTabName(t.id) ? { name } : {}) };
  });
  return normalizeTabs({ ...state, tabs });
}

/**
 * Main's name. Once the server's blob has arrived it is authoritative, an ABSENT title included (a name
 * cleared on another browser must not come back from this browser's stale record and be written to the
 * server again); the localStorage record is the fallback only for characters with no server blob (solo).
 */
export function resolveMainName(
  serverTitle: string | undefined,
  recordTitle: string,
  serverAuthoritative = false,
): string {
  const fromServer = typeof serverTitle === 'string' ? normalizeTabName(serverTitle) : '';
  if (serverAuthoritative) return fromServer;
  return fromServer || normalizeTabName(recordTitle);
}

/** The one system line shown when a pop-out would leave no docked tab. */
export const CHAT_TAB_LAST_DOCKED_NOTICE = 'At least one chat tab must stay in the chat bar.';

/** Rect of a floaty panel from its style values, or null when they are not numbers. */
export function rectFromPanel(left: string, top: string, width: string, height: string): ChatTabRect | null {
  const x = parseInt(left, 10);
  const y = parseInt(top, 10);
  const w = parseInt(width, 10);
  const h = parseInt(height, 10);
  if (![x, y, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}
