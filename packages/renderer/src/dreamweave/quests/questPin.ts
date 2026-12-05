/**
 * DreamWeave quest tracker: the Quest Pin's pure render decisions (no DOM, no three). The server sends one pin for the
 * current step (questTracker.ts TrackerPin); this file says where it shows (beam, indoor marker, radar, map, tracker line),
 * which pin counts at all (edition, Disabled, untracked, the player's local hide, another realm) and which visible NPC the
 * current step's hint belongs to.
 */
import type { TrackerPin } from './questTracker.js';
import type { TrackerState } from './questTrackerStore.js';

/** The quest pin's colour on the beam, radar and map (gold, never one of the five player slot colours). */
export const QUEST_PIN_COLOR = '#ffd24a';
/** The tracker overlay's line for an Unreachable pin. */
export const QUEST_PIN_UNREACHABLE_TEXT = 'Not reachable from here';
/** Indoor marker column height in metres. */
export const QUEST_PIN_INDOOR_COLUMN = 3;

/** The saved Pin show/hide choice is the string "1" when hidden. Anything else is shown. */
export function parsePinHidden(raw: string | null | undefined): boolean {
  return raw === '1';
}

/**
 * The pin to draw in the world, on the radar and on the map, or null. Null when the server said Disabled, no quest is tracked,
 * the player hid the pin, or the pin's position is in another realm.
 */
export function effectiveQuestPin(state: TrackerState | null, disabled: boolean, hidden: boolean): TrackerPin | null {
  if (disabled || hidden || !state || !state.quest.hasQuest) return null;
  const p = state.pin;
  if (!p || p.otherRealm) return null;
  return p;
}

/** The tracker overlay's pin line: the unreachable text, the pin's label, or null with no pin. Independent of the hide choice. */
export function questPinLine(state: TrackerState | null, disabled: boolean): { text: string; unreachable: boolean } | null {
  if (disabled || !state || !state.quest.hasQuest || !state.pin) return null;
  if (state.pin.mode === 'unreachable') return { text: QUEST_PIN_UNREACHABLE_TEXT, unreachable: true };
  return { text: state.pin.label ? `Pin: ${state.pin.label}` : 'Pin', unreachable: false };
}

export type QuestPinMapKind = 'dot' | 'x';

export interface QuestPinDecision {
  /** The tall light beam (outdoors, mode Beam). */
  beam: boolean;
  /** Ring, short column and label (mode IndoorMarker, viewer indoors in the pin's landblock). */
  indoorMarker: boolean;
  radar: boolean;
  /** A gold diamond at the pin, an X at an unreachable target, or nothing. */
  map: QuestPinMapKind | null;
}

const NONE: QuestPinDecision = { beam: false, indoorMarker: false, radar: false, map: null };

/** The viewer's landblock-form id: a cell id's high 16 bits. Same-landblock test of the pins server rule (Player_Pins). */
const sameLandblock = (a: number, b: number): boolean => (a >>> 16) === (b >>> 16);

/**
 * Where an effective pin shows. `viewerIndoors` and `viewerCellId` are the radar's own (pinViewerIndoors and the dungeon or surface cell id),
 * so the beam, marker and radar agree. Radar rule is the player pins' rule: an indoor pin only while the viewer is indoors in the same
 * landblock, and no dot when either side is indoors and the landblocks differ. Unreachable draws only the map X.
 */
export function questPinDecision(pin: TrackerPin | null, viewerIndoors: boolean, viewerCellId: number): QuestPinDecision {
  if (!pin) return NONE;
  if (pin.mode === 'unreachable') return { beam: false, indoorMarker: false, radar: false, map: pin.cellId !== 0 ? 'x' : null };
  const pinIndoor = pin.mode === 'indoor';
  const lbOk = sameLandblock(pin.cellId, viewerCellId);
  return {
    beam: pin.mode === 'beam' && !viewerIndoors,
    indoorMarker: pinIndoor && viewerIndoors && lbOk,
    radar: !((pinIndoor || viewerIndoors) && !lbOk) && !(pinIndoor && !viewerIndoors),
    map: 'dot',
  };
}

/** The wcid of the current step's NPC, or null when that step has no Npc flag (or no current step). A Hidden step carries none. */
export function currentStepNpcWcid(state: TrackerState | null, disabled: boolean): number | null {
  if (disabled || !state || !state.quest.hasQuest || state.quest.complete) return null;
  let i = state.steps.findIndex((s) => s.state === 'current');
  if (i < 0 && state.quest.currentStep !== null) i = state.quest.currentStep;
  const s = state.steps[i];
  if (!s || s.state === 'hidden' || s.state === 'done' || s.npcWcid === null || s.npcWcid === 0) return null;
  return s.npcWcid >>> 0;
}

/** The guids among `objects` ([guid, wcid] pairs) that are the hinted NPC. Empty with no hint. */
export function npcHintGuids(wcid: number | null, objects: Iterable<readonly [number, number]>): Set<number> {
  const out = new Set<number>();
  if (wcid === null) return out;
  for (const [guid, w] of objects) if ((w >>> 0) === wcid) out.add(guid);
  return out;
}
