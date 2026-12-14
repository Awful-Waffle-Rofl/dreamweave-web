/**
 * Quest markers over NPCs: which objects get a marker this tick. Pure (no DOM, no three).
 *
 * main.ts offers the rendered objects the store knows (a guid with no rendered object is simply not offered),
 * and this picks the ones within range of the player, nearest first, at most `max`, with the store's effective
 * status (flip applied at `nowMs`). A None status never gets a marker.
 */
import { QuestStatus } from './questStatus.js';
import type { QuestStatusStore } from './questStatusStore.js';
import { nametagHeight } from '../../scene/Nametags.js';

/** At most this many markers at once (the nearest). */
export const QUEST_MARKER_MAX = 64;
/** Metres; the same as the nametags' default MaxRange (UB Nametags.MaxRange 35). */
export const QUEST_MARKER_RANGE = 35;
/** Metres between the top of the object's tag anchor (or its nametag stack) and the glyph's bottom. */
export const QUEST_MARKER_GAP = 0.1;
/** The glyph's height in metres. */
export const QUEST_MARKER_SIZE = 0.5;
/** The marker of the current quest step's NPC (the NPC hint) is drawn this many times larger. */
export const QUEST_MARKER_HINT_SCALE = 1.6;

/** Glyph colours (CSS). */
export const QUEST_MARKER_COLORS = { available: '#F2C94C', inProgress: '#A0A0A0', turnIn: '#2E9B4E' } as const;

export interface QuestMarkerObject {
  /** The object's drawn position in the render world (y up). */
  x: number; y: number; z: number;
  /** Its height, as the nametags measure it (nametagObjectHeight). */
  height: number;
  heritage?: number;
  /** Metres a shown nametag takes above its anchor (tag line plus ticker line); 0 or absent when none is shown. */
  nametagStack?: number;
}

export interface QuestMarkerChoice {
  guid: number;
  status: QuestStatus;
  /** Metres above the object's origin to the glyph's bottom. */
  lift: number;
  dist: number;
}

/** The part of QuestStatusStore the selection reads. */
export type QuestMarkerSource = Pick<QuestStatusStore, 'guids' | 'markerFor'>;

/**
 * Adds a marker (Available style, drawn enlarged by the overlay) for each hinted NPC that has none of its own: `hinted` holds the
 * objects the tracker's current step names, in range and shown. Objects already in `choices` are left alone (their marker is enlarged by
 * the overlay's hint). The hinted ones are kept when `max` cuts the list.
 */
export function addHintMarkers(
  choices: readonly QuestMarkerChoice[],
  hinted: ReadonlyMap<number, QuestMarkerObject>,
  me: { x: number; y: number; z: number },
  max: number = QUEST_MARKER_MAX,
  range: number = QUEST_MARKER_RANGE,
): QuestMarkerChoice[] {
  const have = new Set(choices.map((c) => c.guid));
  const extra: QuestMarkerChoice[] = [];
  const r2 = range * range;
  for (const [guid, o] of hinted) {
    if (have.has(guid)) continue;
    const dx = o.x - me.x, dy = o.y - me.y, dz = o.z - me.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > r2) continue;
    extra.push({ guid, status: QuestStatus.Available, lift: nametagHeight(o.height, o.heritage) + (o.nametagStack ?? 0) + QUEST_MARKER_GAP, dist: Math.sqrt(d2) });
  }
  if (extra.length === 0) return choices.slice();
  extra.sort((a, b) => a.dist - b.dist || a.guid - b.guid);
  const room = Math.max(0, max - extra.length);
  return [...choices.slice(0, room), ...extra];
}

/** Whether the marker pass runs: DreamWeave in a started, visible world, with quest statuses to show or an NPC hint. */
export function questMarkersActive(g: {
  isDreamWeave: boolean; gameStarted: boolean; hasObjects: boolean; statusCount: number; hintWcid: number | null;
  worldHiddenByPortalSpace: boolean; teleportBusy: boolean;
}): boolean {
  return g.isDreamWeave && g.gameStarted && g.hasObjects && (g.statusCount > 0 || g.hintWcid !== null)
    && !g.worldHiddenByPortalSpace && !g.teleportBusy;
}

/** The part of a server object the hint scan reads. */
export interface HintScanObject { guid: number; weenieClassId: number; wielderId?: number; mesh?: unknown; record?: { drawn: boolean } }

/** The objects that may carry the NPC hint: the hinted wcid, drawn (record `drawn`) and not wielded. Range is the caller's, since it measures the position. */
export function hintCandidates<T extends HintScanObject>(objects: Iterable<T>, wcid: number): T[] {
  const out: T[] = [];
  for (const o of objects) {
    if (o.weenieClassId >>> 0 !== wcid || !o.mesh || !o.record?.drawn || o.wielderId) continue;
    out.push(o);
  }
  return out;
}

export function chooseQuestMarkers(
  store: QuestMarkerSource,
  objects: ReadonlyMap<number, QuestMarkerObject>,
  me: { x: number; y: number; z: number },
  nowMs: number,
  max: number = QUEST_MARKER_MAX,
  range: number = QUEST_MARKER_RANGE,
): QuestMarkerChoice[] {
  const out: QuestMarkerChoice[] = [];
  const r2 = range * range;
  for (const guid of store.guids()) {
    const o = objects.get(guid);
    if (!o) continue;
    const status = store.markerFor(guid, nowMs);
    if (status === QuestStatus.None) continue;
    const dx = o.x - me.x, dy = o.y - me.y, dz = o.z - me.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > r2) continue;
    out.push({ guid, status, lift: nametagHeight(o.height, o.heritage) + (o.nametagStack ?? 0) + QUEST_MARKER_GAP, dist: Math.sqrt(d2) });
  }
  out.sort((a, b) => a.dist - b.dist || a.guid - b.guid);
  if (out.length > max) out.length = Math.max(0, max);
  return out;
}
