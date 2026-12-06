/**
 * DreamWeave item hover popover settings: persistence for the on/off switch and the dwell time. One browser-local key
 * shared by every character in this browser. Defaults are ON and 250 ms; a missing, corrupt or blocked store (or field)
 * reads as the default and never throws into the game.
 */
export const ITEM_POPOVER_STORE_KEY = 'dreamweave.itemPopover.v1';
export const ITEM_POPOVER_ENABLED_OPTION_KEY = 'dwItemPopover';
export const ITEM_POPOVER_ENABLED_OPTION_LABEL = 'Item details on hover';
export const ITEM_POPOVER_DWELL_OPTION_KEY = 'dwItemPopoverDwell';
export const ITEM_POPOVER_DWELL_OPTION_LABEL = 'Item details delay';
export const ITEM_POPOVER_DEFAULT_ENABLED = true;
export const ITEM_POPOVER_DEFAULT_DWELL_MS = 250;
export const ITEM_POPOVER_MIN_DWELL_MS = 100;
export const ITEM_POPOVER_MAX_DWELL_MS = 1000;

export interface ItemPopoverSettings { enabled: boolean; dwellMs: number }

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Round to a whole millisecond and clamp into 100..1000; anything that is not a finite number reads as the default. */
export function clampDwellMs(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return ITEM_POPOVER_DEFAULT_DWELL_MS;
  return Math.max(ITEM_POPOVER_MIN_DWELL_MS, Math.min(ITEM_POPOVER_MAX_DWELL_MS, Math.round(v)));
}

const defaults = (): ItemPopoverSettings => ({ enabled: ITEM_POPOVER_DEFAULT_ENABLED, dwellMs: ITEM_POPOVER_DEFAULT_DWELL_MS });

/** The stored settings; each field reads its default when storage is missing, blocked, corrupt, of another version, or the field is the wrong type. */
export function readItemPopoverSettings(): ItemPopoverSettings {
  const d = defaults();
  try {
    const raw = browserStorage()?.getItem(ITEM_POPOVER_STORE_KEY);
    if (!raw) return d;
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return d;
    const r = o as { v?: unknown; enabled?: unknown; dwellMs?: unknown };
    if (r.v !== 1) return d;
    return {
      enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
      dwellMs: clampDwellMs(r.dwellMs),
    };
  } catch {
    return d;
  }
}

const listeners = new Set<(s: ItemPopoverSettings) => void>();

/** Set only while the store cannot hold a write: the page's current settings, so the next setter builds on them, not on the stored defaults. */
let unpersisted: ItemPopoverSettings | null = null;

const currentSettings = (): ItemPopoverSettings => unpersisted ?? readItemPopoverSettings();

function storeAndNotify(s: ItemPopoverSettings): void {
  try {
    const st = browserStorage();
    if (!st) throw new Error('no storage');
    st.setItem(ITEM_POPOVER_STORE_KEY, JSON.stringify({ v: 1, enabled: s.enabled, dwellMs: s.dwellMs }));
    unpersisted = null;
  } catch { unpersisted = { enabled: s.enabled, dwellMs: s.dwellMs }; /* storage blocked: the change holds for this page only */ }
  for (const fn of [...listeners]) {
    try { fn(s); } catch { /* a listener must not break the Options row */ }
  }
}

/** The settings as this page currently holds them: the stored value, or the page-only value after a blocked write. Seed UI from this, not from readItemPopoverSettings. */
export const getItemPopoverSettings = (): ItemPopoverSettings => currentSettings();

export function setItemPopoverEnabled(on: boolean): void {
  storeAndNotify({ ...currentSettings(), enabled: on });
}

export function setItemPopoverDwellMs(ms: number): void {
  storeAndNotify({ ...currentSettings(), dwellMs: clampDwellMs(ms) });
}

/** Call `fn` with both settings whenever either is set. Returns the unsubscribe function. */
export function onItemPopoverChange(fn: (s: ItemPopoverSettings) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** How many onItemPopoverChange listeners are live (tests pin that a closed panel leaves none). */
export function itemPopoverListenerCount(): number { return listeners.size; }
