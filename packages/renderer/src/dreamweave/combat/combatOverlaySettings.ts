/**
 * DreamWeave combat overlay settings: persistence for the two toggles (debuff icons over enemies, floating combat
 * text). One browser-local key shared by every character in this browser. Both default ON; a missing, corrupt or
 * blocked store (or field) reads as ON and never throws into the game.
 */
export const COMBAT_OVERLAY_STORE_KEY = 'dreamweave.combatOverlay.v1';
export const DEBUFF_ICONS_OPTION_KEY = 'dwDebuffIcons';
export const DEBUFF_ICONS_OPTION_LABEL = 'Debuff icons over enemies';
export const COMBAT_TEXT_OPTION_KEY = 'dwCombatText';
export const COMBAT_TEXT_OPTION_LABEL = 'Floating combat text';

export interface CombatOverlayToggles { debuffIcons: boolean; combatText: boolean }

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** The stored toggles; each reads ON when storage is missing, blocked, corrupt, of another version, or the field is not a boolean. */
export function readCombatOverlayToggles(): CombatOverlayToggles {
  const on: CombatOverlayToggles = { debuffIcons: true, combatText: true };
  try {
    const raw = browserStorage()?.getItem(COMBAT_OVERLAY_STORE_KEY);
    if (!raw) return on;
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return on;
    const r = o as { v?: unknown; debuffIcons?: unknown; combatText?: unknown };
    if (r.v !== 1) return on;
    return {
      debuffIcons: typeof r.debuffIcons === 'boolean' ? r.debuffIcons : true,
      combatText: typeof r.combatText === 'boolean' ? r.combatText : true,
    };
  } catch {
    return on;
  }
}

const listeners = new Set<(t: CombatOverlayToggles) => void>();

/** Set only while the store cannot hold a write: the page's current toggles, so the next setter builds on them, not on the stored defaults. */
let unpersisted: CombatOverlayToggles | null = null;

const currentToggles = (): CombatOverlayToggles => unpersisted ?? readCombatOverlayToggles();

function storeAndNotify(t: CombatOverlayToggles): void {
  try {
    const s = browserStorage();
    if (!s) throw new Error('no storage');
    s.setItem(COMBAT_OVERLAY_STORE_KEY, JSON.stringify({ v: 1, debuffIcons: t.debuffIcons, combatText: t.combatText }));
    unpersisted = null;
  } catch { unpersisted = { debuffIcons: t.debuffIcons, combatText: t.combatText }; /* storage blocked: the change holds for this page only */ }
  for (const fn of [...listeners]) {
    try { fn(t); } catch { /* a listener must not break the Options row */ }
  }
}

export function setDebuffIconsEnabled(on: boolean): void {
  storeAndNotify({ ...currentToggles(), debuffIcons: on });
}

export function setCombatTextEnabled(on: boolean): void {
  storeAndNotify({ ...currentToggles(), combatText: on });
}

/** Call `fn` with both toggles whenever either is set. Returns the unsubscribe function. */
export function onCombatOverlayChange(fn: (t: CombatOverlayToggles) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** How many onCombatOverlayChange listeners are live (tests pin that a closed panel leaves none). */
export function listenerCount(): number { return listeners.size; }
