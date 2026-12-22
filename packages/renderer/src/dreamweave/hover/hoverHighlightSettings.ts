/**
 * Hover highlight settings: one browser-local key, `dw.hoverHighlight`. The owner picks a look from the console (the gfx debug values in hoverHighlightHost.ts); the choice
 * is kept here. Style is 0 (off, the default until the owner picks) or 1 (tint, the only look that ships); any other stored style reads as off. A missing, blocked or corrupt store, or a bad field, reads as that field's default and never throws.
 */
import type { HoverHighlightRecord } from '@ac/world-geom/records/hoverHighlight.js';

export const HOVER_HIGHLIGHT_STORE_KEY = 'dw.hoverHighlight';

export interface HoverHighlightSettings {
  style: number;
  strength: number;
  r: number;
  g: number;
  b: number;
  pulseHz: number;
  withHeld: boolean;
}

export const HOVER_HIGHLIGHT_DEFAULTS: Readonly<HoverHighlightSettings> = Object.freeze({ style: 0, strength: 0.35, r: 1, g: 0.85, b: 0.2, pulseHz: 0, withHeld: false });

const STRENGTH_MAX = 4;
const PULSE_MAX = 20;

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

const inRange = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** The stored settings; each field that is missing or out of range reads as its default. */
export function readHoverHighlightSettings(): HoverHighlightSettings {
  const d = HOVER_HIGHLIGHT_DEFAULTS;
  try {
    const raw = browserStorage()?.getItem(HOVER_HIGHLIGHT_STORE_KEY);
    if (!raw) return { ...d };
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return { ...d };
    const s = o as Record<string, unknown>;
    return {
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

/** Store the settings. A blocked store keeps the change for this page only (the record holds it). */
export function writeHoverHighlightSettings(s: HoverHighlightSettings): void {
  try { browserStorage()?.setItem(HOVER_HIGHLIGHT_STORE_KEY, JSON.stringify(s)); } catch { /* storage blocked */ }
}

/** The look fields of the record (not its guid). */
export function settingsOfRecord(rec: HoverHighlightRecord): HoverHighlightSettings {
  return { style: rec.style, strength: rec.strength, r: rec.r, g: rec.g, b: rec.b, pulseHz: rec.pulseHz, withHeld: rec.withHeld };
}

export function applySettingsToRecord(rec: HoverHighlightRecord, s: HoverHighlightSettings): void {
  rec.style = s.style; rec.strength = s.strength; rec.r = s.r; rec.g = s.g; rec.b = s.b; rec.pulseHz = s.pulseHz; rec.withHeld = s.withHeld;
}
