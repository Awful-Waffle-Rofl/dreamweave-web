/**
 * DreamWeave combat overlay settings: persistence for the three toggles (debuff icons over enemies, floating combat
 * text, health bars over creatures). One browser-local key shared by every character in this browser. The first two
 * default ON and health bars default OFF; a missing, corrupt or blocked store (or field) reads as the default and
 * never throws into the game.
 */
export const COMBAT_OVERLAY_STORE_KEY = 'dreamweave.combatOverlay.v1';
export const DEBUFF_ICONS_OPTION_KEY = 'dwDebuffIcons';
export const DEBUFF_ICONS_OPTION_LABEL = 'Debuff icons over enemies';
export const COMBAT_TEXT_OPTION_KEY = 'dwCombatText';
export const COMBAT_TEXT_OPTION_LABEL = 'Floating combat text';
export const HEALTH_BARS_OPTION_KEY = 'dwHealthBars';
export const HEALTH_BARS_OPTION_LABEL = 'Health bars over creatures';

export interface CombatOverlayToggles { debuffIcons: boolean; combatText: boolean; healthBars: boolean }

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** The stored toggles; each reads as its default when storage is missing, blocked, corrupt, of another version, or the field is not a boolean. */
export function readCombatOverlayToggles(): CombatOverlayToggles {
  const defaults: CombatOverlayToggles = { debuffIcons: true, combatText: true, healthBars: false };
  try {
    const raw = browserStorage()?.getItem(COMBAT_OVERLAY_STORE_KEY);
    if (!raw) return defaults;
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return defaults;
    const r = o as { v?: unknown; debuffIcons?: unknown; combatText?: unknown; healthBars?: unknown };
    if (r.v !== 1) return defaults;
    return {
      debuffIcons: typeof r.debuffIcons === 'boolean' ? r.debuffIcons : true,
      combatText: typeof r.combatText === 'boolean' ? r.combatText : true,
      healthBars: r.healthBars === true,
    };
  } catch {
    return defaults;
  }
}

const listeners = new Set<(t: CombatOverlayToggles) => void>();

/** Set only while the store cannot hold a write: the page's current toggles, so the next setter builds on them, not on the stored defaults. */
let unpersisted: CombatOverlayToggles | null = null;

/** The toggles in force on this page: the stored ones, or what was last set while storage could not hold it. */
export const currentCombatOverlayToggles = (): CombatOverlayToggles => unpersisted ?? readCombatOverlayToggles();

function storeAndNotify(t: CombatOverlayToggles): void {
  try {
    const s = browserStorage();
    if (!s) throw new Error('no storage');
    s.setItem(COMBAT_OVERLAY_STORE_KEY, JSON.stringify({ v: 1, debuffIcons: t.debuffIcons, combatText: t.combatText, healthBars: t.healthBars }));
    unpersisted = null;
  } catch { unpersisted = { debuffIcons: t.debuffIcons, combatText: t.combatText, healthBars: t.healthBars }; /* storage blocked: the change holds for this page only */ }
  for (const fn of [...listeners]) {
    try { fn(t); } catch { /* a listener must not break the Options row */ }
  }
}

export function setDebuffIconsEnabled(on: boolean): void {
  storeAndNotify({ ...currentCombatOverlayToggles(), debuffIcons: on });
}

export function setCombatTextEnabled(on: boolean): void {
  storeAndNotify({ ...currentCombatOverlayToggles(), combatText: on });
}

export function setHealthBarsEnabled(on: boolean): void {
  storeAndNotify({ ...currentCombatOverlayToggles(), healthBars: on });
}

/** Call `fn` with every toggle whenever one is set. Returns the unsubscribe function. */
export function onCombatOverlayChange(fn: (t: CombatOverlayToggles) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** How many onCombatOverlayChange listeners are live (tests pin that a closed panel leaves none). */
export function listenerCount(): number { return listeners.size; }
