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

/** The saved Pin show/hide choice is the string "1" when hidden. Anything else is shown. */
export function parsePinHidden(raw: string | null | undefined): boolean {
  return raw === '1';
}

/**
 * The pin to draw in the world, on the radar and on the map, or null. Null when the server said Disabled, no quest is tracked,
 * the player hid the pin, or the pin's position is in another realm.
 */
export function effectiveQuestPin(state: TrackerState | null, disabled: boolean, hidden: boolean): TrackerPin | null {
  const p = questPinIncludingOtherRealm(state, disabled, hidden);
  return p && !p.otherRealm ? p : null;
}

/**
 * Like effectiveQuestPin, but a pin in another realm is returned too (flagged otherRealm). Only Directions use it: a route can cross
 * realms, so while one is live the gold pin follows its current leg even though the step's target is in another realm.
 */
export function questPinIncludingOtherRealm(state: TrackerState | null, disabled: boolean, hidden: boolean): TrackerPin | null {
  if (disabled || hidden || !state || !state.quest.hasQuest) return null;
  return state.pin ?? null;
}

/** The tracker overlay's pin line: the unreachable text, the pin's label, or null with no pin. Independent of the hide choice. */
export function questPinLine(state: TrackerState | null, disabled: boolean): { text: string; unreachable: boolean } | null {
  if (disabled || !state || !state.quest.hasQuest || !state.pin) return null;
  // The server's reason ("Use a portal gem or recall", "In another realm") when it sent one, else the generic line.
  if (state.pin.mode === 'unreachable') return { text: state.pin.label || QUEST_PIN_UNREACHABLE_TEXT, unreachable: true };
  return { text: state.pin.label ? `Pin: ${state.pin.label}` : 'Pin', unreachable: false };
}

export type QuestPinMapKind = 'dot' | 'x';

export interface QuestPinDecision {
  /** The tall light beam (outdoors, mode Beam). */
  beam: boolean;
  /** Ground pool only, no column (mode IndoorMarker, viewer indoors in the pin's landblock). */
  indoorMarker: boolean;
  radar: boolean;
  /** A gold diamond at the pin, an X at an unreachable target, or nothing. */
  map: QuestPinMapKind | null;
}

/** The decisions are shared frozen objects (one per reachable combination), so the per-frame callers allocate nothing. */
const DECISIONS = new Map<number, QuestPinDecision>();
function decision(beam: boolean, indoorMarker: boolean, radar: boolean, map: QuestPinMapKind | null): QuestPinDecision {
  const key = (beam ? 1 : 0) | (indoorMarker ? 2 : 0) | (radar ? 4 : 0) | (map === 'dot' ? 8 : map === 'x' ? 16 : 0);
  let d = DECISIONS.get(key);
  if (!d) { d = Object.freeze({ beam, indoorMarker, radar, map }); DECISIONS.set(key, d); }
  return d;
}
const NONE = decision(false, false, false, null);

/** The viewer's landblock-form id: a cell id's high 16 bits. Same-landblock test of the pins server rule (Player_Pins). */
const sameLandblock = (a: number, b: number): boolean => (a >>> 16) === (b >>> 16);

/**
 * Where an effective pin shows. `viewerIndoors` and `viewerCellId` are the radar's own (pinViewerIndoors and the dungeon or surface cell id),
 * so the beam, marker and radar agree. Radar rule is the player pins' rule: an indoor pin only while the viewer is indoors in the same
 * landblock, and no dot when either side is indoors and the landblocks differ. Unreachable draws only the map X.
 */
export function questPinDecision(pin: TrackerPin | null, viewerIndoors: boolean, viewerCellId: number): QuestPinDecision {
  if (!pin) return NONE;
  if (pin.mode === 'unreachable') return decision(false, false, false, pin.cellId !== 0 ? 'x' : null);
  const pinIndoor = pin.mode === 'indoor';
  const lbOk = sameLandblock(pin.cellId, viewerCellId);
  return decision(
    pin.mode === 'beam' && !viewerIndoors,
    pinIndoor && viewerIndoors && lbOk,
    !((pinIndoor || viewerIndoors) && !lbOk) && !(pinIndoor && !viewerIndoors),
    'dot',
  );
}

/**
 * Whether the screen-space direction marker shows for an effective pin. Not the radar's rule: the marker answers "which way do I go
 * even behind a wall", so it shows for an indoor pin seen from OUTSIDE in the same landblock (an NPC inside a building you stand
 * outside of) and for a beam pin seen from inside a building (not a dungeon) in a different landblock. The one thing that must hold is
 * a shared coordinate frame: a dungeon viewer only sees pins in its own landblock, and an indoor pin in another landblock is a
 * dungeon-frame position that means nothing from here. Unreachable pins never show (disabled, hidden and untracked never reach here:
 * effectiveQuestPin returns null; an other-realm target shows only as the current route leg while Directions are on).
 */
export function questDirectionMarkerVisible(pin: TrackerPin | null, playerInDungeon: boolean, viewerCellId: number): boolean {
  if (!pin || pin.mode === 'unreachable') return false;
  const lbOk = sameLandblock(pin.cellId, viewerCellId);
  if (playerInDungeon) return lbOk;
  return pin.mode === 'indoor' ? lbOk : true;
}

/**
 * Whether the quest pin has a dot on the world map (and the map panel) for a viewer at `viewerCellId` (the radar's viewer cell). An indoor
 * pin's dot would sit at its dungeon landblock's "outside" cell, which is no place on the world map, so it has one only while the viewer
 * is in that landblock; every other pin kind is placed by its own cell and is not affected.
 */
export function questPinMapVisible(pin: TrackerPin, viewerCellId: number): boolean {
  return pin.mode !== 'indoor' || sameLandblock(pin.cellId, viewerCellId);
}

/** What main.ts hands the watch: the edition test and the two stores' state. `pinHidden` is read ONLY while a tracker exists. */
export interface QuestPinWatchDeps {
  isDreamWeave(): boolean;
  store: { readonly tracker: TrackerState | null; readonly disabled: boolean };
  /** The tracker panel: its `pinHidden` getter loads the saved UI state, which needs the character's scope, so it is not touched without a tracker. */
  panel: { readonly pinHidden: boolean };
  /** Directions (questDirections.ts): while on, the pin it returns is the current leg's waypoint instead of the step's target. */
  directions?: { pinFor(base: TrackerPin | null, questId: string, stepIndex: number, subIndex?: number): TrackerPin | null };
  /**
   * A kill task's route (killTaskDirections.ts). While it owns the gold marker, its pin (or nothing) is shown instead of the quest's,
   * so every reader of this watch draws one gold marker. The player's hide choice for the quest pin does not hide it.
   */
  goldClaim?: { ownsGoldPin(): boolean; goldPin(): TrackerPin | null };
}

/**
 * The effective quest pin for the world, radar and map, with a `version` that moves only when the pin itself changes (a different pin
 * object, or it appearing or going), so the maps redraw on a pin change and not on every Log reply. A tracker only exists in a session,
 * after the character's scope is set, so no saved choice is read before then (a read too early would pin the previous character's choice).
 */
export class QuestPinWatch {
  version = 0;
  private last: TrackerPin | null = null;
  constructor(private readonly deps: QuestPinWatchDeps) {}

  get(): TrackerPin | null {
    const t = this.deps.store.tracker;
    const dw = this.deps.isDreamWeave() && !!t;
    // With Directions wired the other-realm pin is passed through (flagged), and pinFor returns null for it unless a route leg replaces it.
    const base = !dw ? null
      : this.deps.directions ? questPinIncludingOtherRealm(t, this.deps.store.disabled, this.deps.panel.pinHidden)
      : effectiveQuestPin(t, this.deps.store.disabled, this.deps.panel.pinHidden);
    // The directions see the tracked quest and its current step on every call, even with no pin to show, so a step change always ends them.
    const dir = this.deps.directions;
    const tracked = !!t && !this.deps.store.disabled && t.quest.hasQuest;
    const quest = dir ? dir.pinFor(base, tracked ? t.quest.questId : '', tracked ? currentStepIndexOfState(t) : -1, tracked ? currentSubIndexOfState(t) : -1) : base;
    const claim = this.deps.goldClaim;
    const pin = claim?.ownsGoldPin() ? claim.goldPin() : quest;
    if (pin !== this.last) { this.last = pin; this.version++; }
    return pin;
  }
}

/**
 * The index of the step the quest pin belongs to (the current step), or -1: the server marks one current; else the quest block's index
 * (a step it left Todo); else, in an unfinished quest, the first step not done. The same rule buildTrackerView + buildStepsView apply, so the
 * panel's Directions button and the pin watch name the same step.
 */
export function currentStepIndexOfState(state: TrackerState | null): number {
  if (!state || !state.quest.hasQuest) return -1;
  const q = state.quest;
  const steps = state.steps;
  const cur = steps.findIndex((s, i) => s.state === 'current' || (s.state === 'todo' && q.currentStep === i && !q.complete));
  if (cur >= 0) return cur;
  return q.complete ? -1 : steps.findIndex((s) => s.state === 'todo');
}

/**
 * The index of the current sub-step of the wrapped current step, or -1 (no sub-steps, no current sub-step, or the block is not under the
 * current step). The server's Current mark wins; else the block's currentSub. The same rule buildTrackerView applies to the sub-rows.
 */
export function currentSubIndexOfState(state: TrackerState | null): number {
  const b = state?.subSteps;
  if (!state || !b || !state.quest.hasQuest || state.quest.complete || b.parentStep !== currentStepIndexOfState(state)) return -1;
  const cur = b.steps.findIndex((s, i) => s.state === 'current' || (s.state === 'todo' && b.currentSub === i));
  return cur;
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
