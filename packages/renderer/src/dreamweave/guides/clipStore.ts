/**
 * Guides & news: what this browser remembers about clips. The ids already offered are kept apart for new-player clips and
 * patch clips, so "Show new-player tips again" forgets the first without needing the clip set. Every access is wrapped:
 * corrupt or blocked storage reads as "nothing offered, patch clips on" and never throws into the game.
 */
export const CLIPS_STORE_KEY = 'dreamweave.clips.v1';

export interface ClipsState {
  v: 1;
  /** "Show what's new clips" is off. */
  patchOff: boolean;
  /** Patch clips already offered. */
  offered: string[];
  /** New-player clips already offered. */
  offeredNew: string[];
}

export function freshClipsState(): ClipsState {
  return { v: 1, patchOff: false, offered: [], offeredNew: [] };
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

export function loadClipsState(storage: () => Storage | null): ClipsState {
  try {
    const raw = storage()?.getItem(CLIPS_STORE_KEY);
    if (!raw) return freshClipsState();
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return freshClipsState();
    const r = o as { v?: unknown; patchOff?: unknown; offered?: unknown; offeredNew?: unknown };
    if (r.v !== 1) return freshClipsState();
    return { v: 1, patchOff: r.patchOff === true, offered: ids(r.offered), offeredNew: ids(r.offeredNew) };
  } catch {
    return freshClipsState();
  }
}

export function saveClipsState(storage: () => Storage | null, state: ClipsState): void {
  try { storage()?.setItem(CLIPS_STORE_KEY, JSON.stringify(state)); } catch { /* storage blocked: kept for this page only */ }
}
