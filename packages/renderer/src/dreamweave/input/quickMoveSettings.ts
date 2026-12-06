/**
 * DreamWeave ctrl+click quick move setting: one browser-local on/off toggle shared by every character in this browser.
 * Default ON; a missing, corrupt or blocked store reads as ON and never throws into the game. Modelled on
 * combat/combatOverlaySettings.ts.
 */
export const QUICK_MOVE_STORE_KEY = 'dreamweave.quickMove.v1';
export const QUICK_MOVE_OPTION_KEY = 'dwQuickMove';
export const QUICK_MOVE_OPTION_LABEL = 'Ctrl+click quick move';

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Set only while the store cannot hold a write: the page's current value. */
let unpersisted: boolean | null = null;

/** The stored toggle; ON when storage is missing, blocked, corrupt, of another version, or the field is not a boolean. */
export function readQuickMoveEnabled(): boolean {
  if (unpersisted !== null) return unpersisted;
  try {
    const raw = browserStorage()?.getItem(QUICK_MOVE_STORE_KEY);
    if (!raw) return true;
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return true;
    const r = o as { v?: unknown; enabled?: unknown };
    if (r.v !== 1) return true;
    return typeof r.enabled === 'boolean' ? r.enabled : true;
  } catch {
    return true;
  }
}

export function setQuickMoveEnabled(on: boolean): void {
  try {
    const s = browserStorage();
    if (!s) throw new Error('no storage');
    s.setItem(QUICK_MOVE_STORE_KEY, JSON.stringify({ v: 1, enabled: on }));
    unpersisted = null;
  } catch { unpersisted = on; /* storage blocked: the change holds for this page only */ }
}
