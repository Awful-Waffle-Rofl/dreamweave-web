/**
 * DreamWeave quest direction marker setting: one browser-local on/off toggle shared by every character in this browser.
 * Default ON; a missing, corrupt or blocked store reads as ON and never throws into the game. Modelled on
 * input/quickMoveSettings.ts, plus an in-memory cache because the marker reads it every frame.
 */
export const QUEST_DIRECTION_STORE_KEY = 'dreamweave.questDirectionMarker.v1';
export const QUEST_DIRECTION_OPTION_KEY = 'dwQuestDirectionMarker';
export const QUEST_DIRECTION_OPTION_LABEL = 'Quest direction marker';

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** The value in force (null until first read). Set by a write, so a blocked store still holds the page's choice. */
let cached: boolean | null = null;

function readStored(): boolean {
  try {
    const raw = browserStorage()?.getItem(QUEST_DIRECTION_STORE_KEY);
    if (!raw) return true;
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return true;
    const r = o as { v?: unknown; enabled?: unknown };
    if (r.v !== 1) return true;
    return typeof r.enabled === 'boolean' ? r.enabled : true;
  } catch {
    return true;
  }
}

/** The toggle; ON when storage is missing, blocked, corrupt, of another version, or the field is not a boolean. Cached after the first read. */
export function readQuestDirectionEnabled(): boolean {
  if (cached === null) cached = readStored();
  return cached;
}

export function setQuestDirectionEnabled(on: boolean): void {
  cached = on;
  try {
    const s = browserStorage();
    if (!s) throw new Error('no storage');
    s.setItem(QUEST_DIRECTION_STORE_KEY, JSON.stringify({ v: 1, enabled: on }));
  } catch { /* storage blocked: the change holds for this page only (the cache) */ }
}

/** Tests: forget the cache so the next read hits storage again. */
export function resetQuestDirectionCache(): void { cached = null; }
