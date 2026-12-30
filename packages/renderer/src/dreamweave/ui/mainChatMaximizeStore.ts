/**
 * Keeps the main chat window's maximized flag, and the place and height it goes back to, across sessions. Retail's
 * m_Maximized lives for the session only while the grown size is saved as the window's size (PlayerModule options
 * 0x10000086-89 have no slot for the flag), so after a login one more click grew the window again.
 * The record is per character and per browser. It names the height it belongs to: a window that comes back at another
 * height was resized elsewhere since, and that size is its normal one.
 */
import type { MainChatMaximizeState } from '../../ui/FloatyChatModel.js';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const storageKey = (scope: string): string => `dw_main_chat_maximized_v1:${scope}`;

/** `height` is the window's height as saved with its geometry. Not maximized = no record. */
export function saveMainChatMaximize(storage: StorageLike, scope: string, state: Readonly<MainChatMaximizeState>, height: number): void {
  try {
    if (!state.maximized) storage.removeItem(storageKey(scope));
    else storage.setItem(storageKey(scope), JSON.stringify({ h: height, oldY: state.oldY, oldHeight: state.oldHeight }));
  } catch {
    /* quota / disabled: the window comes back not maximized, as in retail */
  }
}

/** The state of a window restored at `height`; null when it is not maximized. */
export function loadMainChatMaximize(storage: StorageLike, scope: string, height: number): MainChatMaximizeState | null {
  try {
    const r = JSON.parse(storage.getItem(storageKey(scope)) ?? 'null') as { h?: unknown; oldY?: unknown; oldHeight?: unknown } | null;
    if (!r || r.h !== Math.round(height) || !Number.isFinite(r.oldY) || !Number.isFinite(r.oldHeight)) return null;
    return { maximized: true, oldY: r.oldY as number, oldHeight: r.oldHeight as number };
  } catch {
    return null;
  }
}
