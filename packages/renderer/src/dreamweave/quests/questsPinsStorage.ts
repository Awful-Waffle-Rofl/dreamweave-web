/**
 * DreamWeave Quests & Pins window: saved-state housekeeping that touches storage. Pure apart from the storage handed in.
 */
import { loadFloatyWindowStates, saveFloatyWindowState, QUEST_TRACKER_WINDOW_ID } from '../../ui/FloatyWindowModel.js';
import { withoutLegacyPosition } from './questsPinsModel.js';

type StorageLike = Parameters<typeof loadFloatyWindowStates>[0];
const FLAG_PREFIX = 'dw-qp-geometry-v2:';

/**
 * The old quest tracker overlay saved a right-docked position under window id 21, the id the Quests & Pins window now uses. Kept, that
 * position would count as "the player placed it" and keep the window from its default dock above the chat. Drops the stored x and y
 * (never a size) once per character; later saves are the new window's own. Never throws.
 */
export function dropLegacyTrackerPosition(storage: StorageLike, scope: string): boolean {
  try {
    const flag = `${FLAG_PREFIX}${scope}`;
    if (storage.getItem(flag)) return false;
    const cur = loadFloatyWindowStates(storage, scope)[QUEST_TRACKER_WINDOW_ID];
    if (cur && (typeof cur.x === 'number' || typeof cur.y === 'number')) saveFloatyWindowState(storage, scope, QUEST_TRACKER_WINDOW_ID, withoutLegacyPosition(cur));
    storage.setItem(flag, '1');
    return true;
  } catch {
    return false;
  }
}
