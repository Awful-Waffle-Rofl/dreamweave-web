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

/** Exactly one of the keys: a whole state object is a type error. */
type Change<K extends string, V> = { [P in K]: V } & { [P in Exclude<'v' | 'offered' | 'offeredNew' | 'patchOff' | 'resetNew', K>]?: never };

/** One thing that happened, to be merged into what is stored: another tab may have written since this page read it. */
export type ClipsChange =
  | Change<'offered', string>
  | Change<'offeredNew', string>
  /** Only the option's own switch changes it. */
  | Change<'patchOff', boolean>
  /** "Show new-player tips again", the only thing that empties a list. */
  | Change<'resetNew', true>;

export function saveClipsState(storage: () => Storage | null, change: ClipsChange): void {
  const state = loadClipsState(storage);
  const add = (list: string[], id: string): void => { if (!list.includes(id)) list.push(id); };
  if (change.offered !== undefined) add(state.offered, change.offered);
  else if (change.offeredNew !== undefined) add(state.offeredNew, change.offeredNew);
  else if (change.patchOff !== undefined) state.patchOff = change.patchOff;
  else state.offeredNew = [];
  try { storage()?.setItem(CLIPS_STORE_KEY, JSON.stringify(state)); } catch { /* storage blocked: kept for this page only */ }
}
