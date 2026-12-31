/**
 * DreamWeave Kill Tasks: what the tab keeps in the browser, per character. Pure apart from the storage handed in; reads are
 * defensive and writes never throw.
 */
import type { KtHiddenChoice } from './killTasksModel.js';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export const KT_HIDDEN_PREFIX = 'dw-kill-tasks-hidden:';
export const KT_CLOSED_PREFIX = 'dw-kill-tasks-closed:';
export const KT_TAB_PREFIX = 'dw-qp-kill-tab:';
/** More than a character can hold; a longer list is not ours. */
const MAX_HIDDEN = 512;

export function loadKillTasksHidden(storage: StorageLike, scope: string): KtHiddenChoice[] {
  try {
    const raw: unknown = JSON.parse(storage.getItem(KT_HIDDEN_PREFIX + scope) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, MAX_HIDDEN).flatMap((h: unknown) => {
      const o = h as { id?: unknown; turnedInAtUnix?: unknown } | null;
      if (!o || typeof o.id !== 'string') return [];
      return [{ id: o.id, turnedInAtUnix: typeof o.turnedInAtUnix === 'number' ? o.turnedInAtUnix : 0 }];
    });
  } catch {
    return [];
  }
}

export function saveKillTasksHidden(storage: StorageLike, scope: string, hidden: readonly KtHiddenChoice[]): void {
  try { storage.setItem(KT_HIDDEN_PREFIX + scope, JSON.stringify(hidden)); } catch { /* storage disabled: the choice lasts the session */ }
}

/** The choice the old Kill Tasks window saved: on screen unless the player had closed it. Only read now. */
export function loadKillTasksWanted(storage: StorageLike, scope: string): boolean {
  try { return storage.getItem(KT_CLOSED_PREFIX + scope) !== '1'; } catch { return true; }
}

/** The character has had its first kill task list since hunts moved into the Quests window. */
export function loadKillTabSeen(storage: StorageLike, scope: string): boolean {
  try { return storage.getItem(KT_TAB_PREFIX + scope) === '1'; } catch { return false; }
}

export function saveKillTabSeen(storage: StorageLike, scope: string): void {
  try { storage.setItem(KT_TAB_PREFIX + scope, '1'); } catch { /* storage disabled: asked again next session */ }
}
