/**
 * Hover highlight settings: one browser-local key, `dw.hoverHighlight`. The look is tuned from the console (the gfx debug values in hoverHighlightHost.ts); the choice
 * is kept here. Style is 0 (off) or 1 (tint, the only look that ships); any other stored style reads as off. A missing, blocked or corrupt store, or a bad field, reads as that field's default and never throws.
 *
 * ON or OFF follows the graphics preset until the player chooses (owner ruling): tint is on for Low, Medium and High and off for Classic. `explicit` marks a choice made
 * through the Options toggle or the console `hoverStyle` switch; only then does the stored `style` count. A blob without `explicit` (the prototype's) reads as no choice.
 */
import type { HoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';
import type { GfxPreset } from '../gfx/contract.js';

export const HOVER_HIGHLIGHT_STORE_KEY = 'dw.hoverHighlight';
export const HOVER_HIGHLIGHT_OPTION_KEY = 'dwHoverHighlight';
export const HOVER_HIGHLIGHT_OPTION_LABEL = 'Highlight objects under the mouse';

export interface HoverHighlightSettings {
  style: number;
  strength: number;
  r: number;
  g: number;
  b: number;
  pulseHz: number;
  withHeld: boolean;
  /** The player chose on or off (`style` counts only then); false follows the preset. */
  explicit: boolean;
}

export const HOVER_HIGHLIGHT_DEFAULTS: Readonly<HoverHighlightSettings> = Object.freeze({ explicit: false, style: 0, strength: 0.35, r: 1, g: 0.85, b: 0.2, pulseHz: 0, withHeld: false });

const STRENGTH_MAX = 4;
const PULSE_MAX = 20;

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

const inRange = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** The style in force: the player's choice when there is one, else 1 for an Enhanced preset (Low, Medium, High) and 0 for Classic. */
export function effectiveHoverStyle(preset: GfxPreset, s: Pick<HoverHighlightSettings, 'style' | 'explicit'>): number {
  if (s.explicit) return s.style;
  return preset === 'classic' ? 0 : 1;
}

/** The stored settings; each field that is missing or out of range reads as its default. */
export function readHoverHighlightSettings(): HoverHighlightSettings {
  const d = HOVER_HIGHLIGHT_DEFAULTS;
  try {
    if (unpersisted) return { ...unpersisted };
    const raw = browserStorage()?.getItem(HOVER_HIGHLIGHT_STORE_KEY);
    if (!raw) return { ...d };
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return { ...d };
    const s = o as Record<string, unknown>;
    const explicit = s.explicit === true;
    return {
      explicit,
      style: typeof s.style === 'number' && Number.isInteger(s.style) && s.style >= 0 && s.style <= 1 ? s.style : d.style,
      strength: inRange(s.strength, 0, STRENGTH_MAX) ? s.strength : d.strength,
      r: inRange(s.r, 0, 1) ? s.r : d.r,
      g: inRange(s.g, 0, 1) ? s.g : d.g,
      b: inRange(s.b, 0, 1) ? s.b : d.b,
      pulseHz: inRange(s.pulseHz, 0, PULSE_MAX) ? s.pulseHz : d.pulseHz,
      withHeld: typeof s.withHeld === 'boolean' ? s.withHeld : d.withHeld,
    };
  } catch {
    return { ...d };
  }
}

/** Set only while the store cannot hold a write: this page's settings, so a later read (and a preset change) sees the player's choice. */
let unpersisted: HoverHighlightSettings | null = null;

/** Test hook: forget the page-only copy a blocked store left. */
export function resetHoverHighlightMemory(): void { unpersisted = null; }

const listeners = new Set<() => void>();

/** Call `fn` whenever the Options toggle stores a choice. Returns the unsubscribe function. */
export function onHoverHighlightChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Store the settings. A blocked store keeps the change for this page only. */
export function writeHoverHighlightSettings(s: HoverHighlightSettings): void {
  try {
    const st = browserStorage();
    if (!st) throw new Error('no storage');
    st.setItem(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify(s));
    unpersisted = null;
  } catch { unpersisted = { ...s }; /* storage blocked */ }
}

/** The player's choice from the Options toggle: stored as explicit, wins over the preset on every preset. */
export function setHoverHighlightEnabled(on: boolean): void {
  restoreHoverHighlightChoice({ explicit: true, style: on ? 1 : 0 });
}

function notifyChange(): void {
  for (const fn of [...listeners]) {
    try { fn(); } catch { /* a listener must not break the Options row */ }
  }
}

/** The stored choice (for Reset to put back). */
export function hoverHighlightChoice(): { explicit: boolean; style: number } {
  const { explicit, style } = readHoverHighlightSettings();
  return { explicit, style };
}

/** Put a choice back as it was (Reset). */
export function restoreHoverHighlightChoice(c: { explicit: boolean; style: number }): void {
  writeHoverHighlightSettings({ ...readHoverHighlightSettings(), explicit: c.explicit, style: c.style });
  notifyChange();
}

/** Back to following the preset (Options Defaults): no explicit choice, so Classic is off and Low, Medium and High are on. */
export function clearHoverHighlightChoice(): void {
  restoreHoverHighlightChoice({ explicit: false, style: HOVER_HIGHLIGHT_DEFAULTS.style });
}

/** What the Options toggle shows: whether the highlight is in force under this preset. */
export function isHoverHighlightEnabled(preset: GfxPreset): boolean {
  return effectiveHoverStyle(preset, readHoverHighlightSettings()) === 1;
}

/** The stored settings with the record's look fields (strength, colour, pulse, withHeld) laid over them; style and explicit stay as stored. */
export function settingsOfRecord(rec: HoverHighlightRecord): HoverHighlightSettings {
  return { ...readHoverHighlightSettings(), strength: rec.strength, r: rec.r, g: rec.g, b: rec.b, pulseHz: rec.pulseHz, withHeld: rec.withHeld };
}

/** Lay the stored look on the record. The style is the effective one for `preset`. */
export function applySettingsToRecord(rec: HoverHighlightRecord, s: HoverHighlightSettings, preset: GfxPreset): void {
  rec.style = effectiveHoverStyle(preset, s); rec.strength = s.strength; rec.r = s.r; rec.g = s.g; rec.b = s.b; rec.pulseHz = s.pulseHz; rec.withHeld = s.withHeld;
}
