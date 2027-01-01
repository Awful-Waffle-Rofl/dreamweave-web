/** Guides & news: what the player has already seen or put away, and the patch dates' display. */
import type { GuideList, GuideVideo } from './contract.js';
import { readStored, writeStored } from './storage.js';

export const PATCH_SEEN_KEY = 'dreamweave.guides.patchSeen.v1';
export const CARD_HIDDEN_KEY = 'dreamweave.guides.cardHidden.v1';
/** A patch older than this gets no line on character select. */
export const PATCH_LINE_MAX_DAYS = 30;

const listeners = new Set<() => void>();
/** Told when a patch has just been marked seen (the select screen drops its line). */
export function onPatchSeen(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Tests only: how many are listening. */
export function patchSeenListeners(): number { return listeners.size; }

export function newestPatch(list: GuideList | null): GuideVideo | null {
  const videos = list?.series.find((s) => s.id === 'patches')?.videos ?? [];
  return videos.reduce<GuideVideo | null>((best, v) => (!best || v.date > best.date ? v : best), null);
}

export function patchSeen(id: string): boolean { return readStored(PATCH_SEEN_KEY) === id; }

export function markPatchSeen(id: string): void {
  if (patchSeen(id)) return;
  writeStored(PATCH_SEEN_KEY, id);
  for (const fn of [...listeners]) { try { fn(); } catch { /* one view's bug must not stop the others */ } }
}

export function cardHidden(): boolean { return readStored(CARD_HIDDEN_KEY) === '1'; }
export function hideCard(): void { writeStored(CARD_HIDDEN_KEY, '1'); }

/** The patch the select screen's line is about, or null: the newest, unseen, at most 30 days old. */
export function patchForLine(list: GuideList | null, now: Date): GuideVideo | null {
  const patch = newestPatch(list);
  if (!patch || patchSeen(patch.id)) return null;
  const [y, m, d] = patch.date.split('-').map(Number);
  const days = (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(y, m - 1, d)) / 86_400_000;
  return days <= PATCH_LINE_MAX_DAYS ? patch : null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Dec 27", from yyyy-mm-dd, with no time zone in the way. */
export function patchDate(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${MONTHS[m - 1] ?? ''} ${d}`.trim();
}
