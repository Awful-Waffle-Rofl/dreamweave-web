/**
 * DreamWeave quest Directions: the route to the quest pin's target, built locally under the quest step that has the pin. No DOM, no
 * three. It rides the existing Nav-to plumbing (nav/, indicator 0 = the quest pin) and adds nothing to the wire:
 *
 *  - the leg -> sub-step model: "2a", "2b", "2c" under step 2, one per route leg, the current leg highlighted, finished legs struck;
 *  - QuestDirections: the local toggle and its resets (the step changed or completed, the route ended, another route took over);
 *  - the gold quest pin's target while Directions are active: the current leg's waypoint instead of the step target, advancing leg by
 *    leg as the nav store's current index advances, and the step target again once the route ends, the step completes or Directions
 *    are toggled off.
 *
 * The gray Nav-to marker (beam, radar ring) is for PLAYER pin routes only: navWaypoint.ts grayWaypoint returns nothing for a quest or kill task route.
 */
import type { TrackerPin } from './questTracker.js';
import type { TrackerState } from './questTrackerStore.js';
import type { NavState } from '../nav/navStore.js';
import { NavStepFlag, NavStepKind } from '../nav/navWire.js';
import { formatDistance, stepLine } from '../nav/navStepText.js';
import { QUEST_NAV_INDICATOR, nextWaypoint, type NavWaypoint } from '../nav/navWaypoint.js';
import { START_WAIT_MS } from '../nav/navFeed.js';
import { NAV_PENDING_TEXT, legLetter, navClearedText } from './questsPinsModel.js';


// ---------------------------------------------------------------- legs -> sub-steps

export { legLetter };

const KIND_NAME: Record<number, string> = {
  [NavStepKind.Walk]: 'Walk', [NavStepKind.Portal]: 'Portal', [NavStepKind.Talk]: 'Talk', [NavStepKind.Recall]: 'Recall', [NavStepKind.Gem]: 'Gem',
};

export interface LegRow {
  /** "2a": the step's number and the leg's letter. */
  label: string;
  /** The server's leg text, shown as text only. */
  text: string;
  /** "40 m" / "2.3 km", or '' under 1 m. */
  distance: string;
  /** The whole display line ("2/3 Take Portal to Holtburg (10 m)"), with the leg kind, for the row's tooltip. */
  title: string;
  state: 'done' | 'current' | 'ahead';
  locked: boolean;
}

export type LegBoxView =
  | { kind: 'pending'; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'route'; rows: LegRow[] };

/**
 * What sits under the quest row labelled `stepLabel` ("2" for a step, "3b" for a wrapped step's sub-row) for the held nav state: the legs, the
 * planning line or a no-route note; null when nothing does. 'letter' labels legs "2a", "2b"; 'number' labels them "3b.1", "3b.2" so a leg
 * label never collides with a sub-step label.
 */
export function buildLegBox(stepLabel: string, state: NavState, legStyle: 'letter' | 'number' = 'letter', indicator: number = QUEST_NAV_INDICATOR): LegBoxView | null {
  if (state.kind === 'none' || state.kind === 'disabled' || state.indicator !== indicator) return null;
  if (state.kind === 'pending') return { kind: 'pending', text: NAV_PENDING_TEXT };
  if (state.kind === 'cleared') {
    const text = navClearedText(state.reason);
    return text === null ? null : { kind: 'note', text };
  }
  const total = state.steps.length;
  const rows = state.steps.map((s, i): LegRow => ({
    label: legStyle === 'number' ? `${stepLabel}.${i + 1}` : `${stepLabel}${legLetter(i)}`,
    text: s.label,
    distance: s.distance >= 1 ? formatDistance(s.distance) : '',
    title: `${KIND_NAME[s.kind] ?? 'Step'}: ${stepLine(i, total, s.label, s.distance)}`,
    state: i < state.current ? 'done' : i === state.current ? 'current' : 'ahead',
    locked: (s.flags & NavStepFlag.Locked) !== 0,
  }));
  return { kind: 'route', rows };
}

// ---------------------------------------------------------------- the gold pin's target

/** True while the held state is a pending or active route for the quest pin. */
export function isQuestRoute(state: NavState): boolean {
  return (state.kind === 'pending' || state.kind === 'route') && state.indicator === QUEST_NAV_INDICATOR;
}

/** A quest or kill task pin standing at a route's leg. Mode 'indoor' is a dungeon's, as in the server's own pin: a leg inside a building is a beam. */
export function legPin(w: NavWaypoint): TrackerPin {
  return {
    mode: w.dungeon ? 'indoor' : 'beam', gated: false, routeWaypoint: true, otherRealm: false,
    cellId: w.cell >>> 0, x: w.x, y: w.y, z: w.z, realmId: w.step.realm, label: w.step.label, place: '',
    ...(w.beyond > 0 ? { beyondM: w.beyond } : {}), // only at a walk's bend
  };
}

export const samePin = (a: TrackerPin, b: TrackerPin): boolean =>
  a.mode === b.mode && a.cellId === b.cellId && a.x === b.x && a.y === b.y && a.z === b.z && a.realmId === b.realmId && a.label === b.label && (a.beyondM ?? 0) === (b.beyondM ?? 0);

// ---------------------------------------------------------------- the local toggle

export interface QuestDirectionsDeps {
  /** The held nav state. */
  nav(): NavState;
  /** Starts the route to the quest pin (nav indicator 0); false when no Start went out (a debounced repeat, a send failure, no session). */
  start(): boolean;
  /** Drops the held route (on the client: the server keeps none). */
  stop(): void;
  /** Milliseconds on any monotonic clock. */
  now(): number;
  /**
   * True while the route follower (autoplay/travelController.ts) is running a trip. The route it follows is the follower's, not Directions':
   * while this holds, a cancel does not stop it (a stopped route reads as Cleared(Stopped), which the follower takes as the trip's failure).
   */
  tripRunning(): boolean;
  /** Asks the server to make a part of an any-order step the current one; false when nothing went out. */
  choosePart?(stepIndex: number, partIndex: number, questId: string): boolean;
}

interface DirectionsRequest {
  questId: string; stepIndex: number; subIndex: number; sentMs: number; seen: boolean; stateAtSend: NavState;
  /** A part was chosen and the tracker does not yet say it is current: no route has been started. */
  waiting: boolean;
}

/**
 * Directions for the tracked quest's current step: local state only (no wire field). `request` is the toggle's "on", with the step it was
 * asked for; every later `sync` (the pin watch calls it each frame with the tracker's current step) ends it when the step or quest changed,
 * the route ended or was replaced by another indicator's, or the server never answered. `version` bumps on every change, so a panel can
 * tell a redraw is due. A press on a part of an any-order step that is not current (`pressPart`) first chooses it and WAITS: the route
 * starts on the first sync whose current sub-step is that part.
 */
export class QuestDirections {
  version = 0;
  private req: DirectionsRequest | null = null;
  private lastPin: TrackerPin | null = null;
  /** The waypoint `lastPin` was read from (legPin copies nothing else). */
  private lastWaypoint: NavWaypoint | null = null;
  constructor(private readonly deps: QuestDirectionsDeps) {}

  /** Directions are on (asked for and not yet ended). Off at once when another route took over, before any sync has run. */
  get active(): boolean { return this.req !== null && !this.takenOver(); }
  /** The step Directions were asked for, or null. */
  get step(): { questId: string; stepIndex: number; subIndex: number } | null {
    return this.req && !this.takenOver() ? { questId: this.req.questId, stepIndex: this.req.stepIndex, subIndex: this.req.subIndex } : null;
  }

  /** The part whose choice is awaiting the tracker, or null. */
  get waitingFor(): { questId: string; stepIndex: number; subIndex: number } | null {
    return this.req?.waiting ? this.step : null;
  }

  /** The held route is another indicator's, asked for since this request (a player pin's, or a kill task's). */
  private takenOver(): boolean {
    const r = this.req;
    if (!r) return false;
    const nav = this.deps.nav();
    if (!((nav.kind === 'route' || nav.kind === 'pending') && nav.indicator !== QUEST_NAV_INDICATOR && nav !== r.stateAtSend)) return false;
    // While waiting, a route held since before the press is still held and still moves: only a new request, or another indicator's, takes over.
    const before = r.stateAtSend;
    return !(r.waiting && nav.kind === 'route' && (before.kind === 'route' || before.kind === 'pending') && before.indicator === nav.indicator);
  }

  /** The Directions button: on starts the route to the quest pin for this step, on again turns it off and stops the route. */
  toggle(questId: string, stepIndex: number, subIndex = -1): void {
    if (this.takenOver()) this.cancel(false); // the button reads off: this press asks for the quest's route
    if (this.req) { this.cancel(true); return; }
    const sentMs = this.deps.now();
    const stateAtSend = this.deps.nav();
    if (!this.deps.start()) return; // nothing went out (a debounced repeat or a failed send): the button stays off
    this.req = { questId, stepIndex, subIndex, sentMs, seen: false, stateAtSend, waiting: false };
    this.version++;
  }

  /**
   * The Directions button of a part of an any-order step. On the part already asked for: off. Else the old route is dropped, and the
   * current part starts at once while another part is chosen first (`waiting`). `current`: the tracker says this part is current.
   * While another part's choice is on its way, a press on the current part does nothing: a choice sent is not taken back.
   */
  pressPart(questId: string, stepIndex: number, partIndex: number, current: boolean): void {
    if (this.takenOver()) this.cancel(false);
    const r = this.req;
    const here = !!r && r.questId === questId && r.stepIndex === stepIndex;
    if (current && here && r!.waiting) return;
    if (r) {
      this.cancel(true);
      if (here && r.subIndex === partIndex) return;
    }
    if (current) { this.toggle(questId, stepIndex, partIndex); return; }
    const sentMs = this.deps.now();
    const stateAtSend = this.deps.nav();
    if (!this.deps.choosePart?.(stepIndex, partIndex, questId)) return;
    this.req = { questId, stepIndex, subIndex: partIndex, sentMs, seen: false, stateAtSend, waiting: true };
    this.version++;
  }

  /**
   * Ends Directions; `dropRoute` also drops the quest's route when it is held OR its request has gone out and not been answered. Nothing is
   * dropped when another route has taken over, or while a trip runs (the route is the follower's).
   */
  cancel(dropRoute: boolean): void {
    const r = this.req;
    if (!r) return;
    const live = isQuestRoute(this.deps.nav());
    const unanswered = !r.seen && !live && !this.takenOver();
    const waiting = r.waiting; // no route was started for it
    this.req = null;
    this.lastPin = null;
    this.version++;
    if (!dropRoute || waiting || !(live || unanswered)) return;
    if (this.deps.tripRunning()) return;
    this.deps.stop();
  }

  /**
   * Drops the request when it no longer holds. `questId` '' and `stepIndex` -1 mean no tracked quest or no current step. Positional so a
   * frame builds no argument object. `subIndex` is the current sub-step of a wrapped step (-1 none); a change of it ends a request like a step change.
   */
  sync(questId: string, stepIndex: number, subIndex = -1): void {
    const r = this.req;
    if (!r) return;
    if (questId !== r.questId || stepIndex !== r.stepIndex) { this.cancel(true); return; } // the step completed, or another quest is tracked
    if (r.waiting) { this.syncWaiting(r, subIndex); return; }
    if (subIndex !== r.subIndex) { this.cancel(true); return; }
    const nav = this.deps.nav();
    if (isQuestRoute(nav)) { r.seen = true; return; }
    // Not (or no longer) the quest's route: another route took over, the feature went off, the route ended, or the answer never came.
    // The state held when we asked is the OLD route until the server answers, so only a different one means another route took over.
    if (nav.kind === 'disabled' || ((nav.kind === 'route' || nav.kind === 'pending') && nav !== r.stateAtSend)) { this.cancel(false); return; }
    if (r.seen) { this.cancel(false); return; } // arrived or stopped
    if (nav !== r.stateAtSend && nav.kind === 'cleared') { this.cancel(false); return; } // the server refused it outright (the note stays in the store)
    if (this.deps.now() - r.sentMs >= START_WAIT_MS) this.cancel(false);
  }

  /** A chosen part: the route starts once the tracker says it is current; no such update within START_WAIT_MS ends the request. */
  private syncWaiting(r: DirectionsRequest, subIndex: number): void {
    if (this.takenOver() || this.deps.nav().kind === 'disabled') { this.cancel(false); return; }
    if (subIndex !== r.subIndex) {
      if (this.deps.now() - r.sentMs >= START_WAIT_MS) this.cancel(false);
      return;
    }
    const sentMs = this.deps.now();
    const stateAtSend = this.deps.nav();
    if (!this.deps.start()) { this.cancel(false); return; }
    this.req = { ...r, sentMs, stateAtSend, waiting: false };
    this.version++;
  }

  /**
   * The quest pin the world, radar, map and direction marker should show: `base` (the step's pin, or null when hidden or disabled; a base
   * flagged otherRealm counts as null unless a route leg replaces it), or while Directions are on and a route is held the current leg's
   * waypoint. A leg with no waypoint (a recall) keeps the step target; an absent base, or an unreachable one that is not in another realm, is never replaced. The result is the
   * SAME object while the leg does not change.
   */
  pinFor(base: TrackerPin | null, questId: string, stepIndex: number, subIndex = -1): TrackerPin | null {
    this.sync(questId, stepIndex, subIndex);
    if (!base) return base;
    // A target in another realm has no pin of its own (the server sends it as mode 'unreachable' + otherRealm); only a route leg can show it.
    const shown = base.otherRealm ? null : base;
    // Any other unreachable pin (no route, "use a portal gem or recall") is never replaced.
    // While a part's choice is awaited the pin stays on the server's.
    if (!this.req || this.req.waiting || (base.mode === 'unreachable' && !base.otherRealm)) return shown;
    const nav = this.deps.nav();
    // The server re-plans with a Pending (a teleport off the route): keep the gold pin on the last known leg until the new route lands.
    if (nav.kind === 'pending' && nav.indicator === QUEST_NAV_INDICATOR && this.lastPin) return this.lastPin;
    if (nav.kind !== 'route' || nav.indicator !== QUEST_NAV_INDICATOR) return shown;
    const w = nextWaypoint(nav);
    if (!w) { this.lastPin = null; return shown; }
    if (w === this.lastWaypoint && this.lastPin) return this.lastPin; // a frame builds nothing while the marker stays
    this.lastWaypoint = w;
    const next = legPin(w);
    if (this.lastPin && samePin(this.lastPin, next)) return this.lastPin;
    this.lastPin = next;
    return next;
  }
}
