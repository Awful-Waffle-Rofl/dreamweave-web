/**
 * DreamWeave "Enhanced map" setting: persistence and the availability gate.
 * One browser-local key shared by every character in this browser. Default ON; missing, corrupt or blocked
 * storage reads as ON and never throws into the game.
 */
import { isDreamWeave } from '../edition.js';
import { EOR_ERA_ID } from '../../era/EraProfiles.js';

export const MAP_STORE_KEY = 'dreamweave.map.v1';
export const MAP_OPTION_KEY = 'dwEnhancedMap';
export const MAP_OPTION_LABEL = 'Enhanced map';

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** The stored switch; ON when storage is missing, blocked, corrupt or of another version. */
export function isEnhancedMapEnabled(): boolean {
  try {
    const raw = browserStorage()?.getItem(MAP_STORE_KEY);
    if (!raw) return true;
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return true;
    const r = o as { v?: unknown; enabled?: unknown };
    if (r.v !== 1 || typeof r.enabled !== 'boolean') return true;
    return r.enabled;
  } catch {
    return true;
  }
}

const listeners = new Set<(enabled: boolean) => void>();

/** Keep `enabled` and tell the listeners. A failed write leaves the change for this page only. */
export function setEnhancedMapEnabled(enabled: boolean): void {
  try { browserStorage()?.setItem(MAP_STORE_KEY, JSON.stringify({ v: 1, enabled })); } catch { /* storage blocked */ }
  for (const fn of [...listeners]) {
    try { fn(enabled); } catch { /* a listener must not break the Options row */ }
  }
}

/** Call `fn` whenever the setting is set. Returns the unsubscribe function. */
export function onEnhancedMapChange(fn: (enabled: boolean) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** How many onEnhancedMapChange listeners are live (tests pin that a closed panel leaves none). */
export function listenerCount(): number { return listeners.size; }

export interface EnhancedMapContext {
  /** The active era id (GameUI's options era); null when not known yet. */
  era: string | null;
  /** False when the map image could not be loaded; anything else (true, undefined) counts as available. */
  imageAvailable?: boolean;
}

/** The enhanced map shows only in the DreamWeave edition, on the EoR era, with the setting on and its image loaded. */
export function enhancedMapActive(ctx: EnhancedMapContext): boolean {
  return isDreamWeave() && ctx.era === EOR_ERA_ID && isEnhancedMapEnabled() && ctx.imageAvailable !== false;
}
