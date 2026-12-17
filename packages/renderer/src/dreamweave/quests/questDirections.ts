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
 * The gray Nav-to marker (beam, radar ring) is for PLAYER pin routes only: navWaypoint.ts grayWaypoint returns nothing for a quest route.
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
export function buildLegBox(stepLabel: string, state: NavState, legStyle: 'letter' | 'number' = 'letter'): LegBoxView | null {
  if (state.kind === 'none' || state.kind === 'disabled' || state.indicator !== QUEST_NAV_INDICATOR) return null;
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

function legPin(w: NavWaypoint): TrackerPin {
  return {
    mode: w.indoor ? 'indoor' : 'beam', gated: false, routeWaypoint: true, otherRealm: false,
    cellId: w.cell >>> 0, x: w.x, y: w.y, z: w.z, realmId: w.step.realm, label: w.step.label, place: '',
  };
}

const samePin = (a: TrackerPin, b: TrackerPin): boolean =>
  a.mode === b.mode && a.cellId === b.cellId && a.x === b.x && a.y === b.y && a.z === b.z && a.realmId === b.realmId && a.label === b.label;

// ---------------------------------------------------------------- the local toggle

export interface QuestDirectionsDeps {
  /** The held nav state. */
  nav(): NavState;
  /** Starts the route to the quest pin (nav indicator 0); false when no Start went out (a debounced repeat, a send failure, no session). */
  start(): boolean;
  /** Stops the held route. */
  stop(): void;
  /** Milliseconds on any monotonic clock. */
  now(): number;
  /**
   * True while the route follower (autoplay/travelController.ts) is running a trip. The route it follows is the follower's, not Directions':
   * while this holds, `sync` adopts no route and a cancel sends no Stop (the server answers a Stop with Cleared(Stopped), which the follower
   * reads as the trip's failure).
   */
  tripRunning(): boolean;
}

/** After a Stop goes out, a quest route still held (or about to be answered) is not adopted again for this long. */
const ADOPT_BLACKOUT_MS = 2000;

/**
 * Directions for the tracked quest's current step: local state only (no wire field). `request` is the toggle's "on", with the step it was
 * asked for; every later `sync` (the pin watch calls it each frame with the tracker's current step) ends it when the step or quest changed,
 * the route ended or was replaced by another indicator's, or the server never answered. `version` bumps on every change, so a panel can
 * tell a redraw is due.
 *
 * A quest route (indicator 0) that appears with no request behind it is ADOPTED rather than left ownerless: a Start whose answer came after
 * the wait ran out, or one the player typed as `/navto quest`. Adopting gives it the gold pin, the Directions button state and the legs.
 * Nothing is adopted just after our own Stop (the old route is still held until its Cleared arrives), nor while a trip runs (deps.tripRunning).
 */
export class QuestDirections {
  version = 0;
  /** `started`: the Directions button sent this request's Start; false for a route only adopted. Only a started request may send Stop. */
  private req: { questId: string; stepIndex: number; subIndex: number; sentMs: number; seen: boolean; stateAtSend: NavState; started: boolean } | null = null;
  private lastPin: TrackerPin | null = null;
  /** No adoption before this time (set when a Stop goes out): the secondary guard, for an answer to our own just-stopped Start. */
  private noAdoptUntil = 0;
  /**
   * The exact nav state object of a quest route that is no longer ours to adopt: the one we stopped, or the one held when the tracked step
   * changed. A slow or dropped Stop leaves it held; a route that arrives later is a NEW object (the store builds one per change) and is adopted.
   * Dropped once the store is seen holding no quest route.
   */
  private ignoreNav: NavState | null = null;
  /** The quest and step last passed to sync ('' / -1: none), to tell when the tracked step changed under a held route. */
  private keyQuest = '';
  private keyStep = -1;
  private keySub = -1;

  constructor(private readonly deps: QuestDirectionsDeps) {}

  /** Directions are on (asked for and not yet ended). */
  get active(): boolean { return this.req !== null; }
  /** The step Directions were asked for, or null. */
  get step(): { questId: string; stepIndex: number; subIndex: number } | null {
    return this.req ? { questId: this.req.questId, stepIndex: this.req.stepIndex, subIndex: this.req.subIndex } : null;
  }

  /** The Directions button: on starts the route to the quest pin for this step, on again turns it off and stops the route. */
  toggle(questId: string, stepIndex: number, subIndex = -1): void {
    if (this.req) { this.cancel(true); return; }
    const sentMs = this.deps.now();
    const stateAtSend = this.deps.nav();
    if (!this.deps.start()) return; // nothing went out (a debounced repeat or a failed send): the button stays off
    this.req = { questId, stepIndex, subIndex, sentMs, seen: false, stateAtSend, started: true };
    this.version++;
  }

  /**
   * Ends Directions; `stopRoute` also sends Stop when the quest's route is held OR its Start has gone out and not been answered (the server's
   * Pending or route for it is still on its way, and would otherwise run with nobody to follow it). No Stop goes out while a trip runs (the
   * route is the follower's) or for a request that only adopted a route someone else started; the held route is then just not adopted again.
   */
  cancel(stopRoute: boolean): void {
    const r = this.req;
    if (!r) return;
    const live = isQuestRoute(this.deps.nav());
    const unanswered = !r.seen && !live;
    this.req = null;
    this.lastPin = null;
    this.version++;
    if (!stopRoute) return;
    if (live) this.ignoreNav = this.deps.nav();
    if (!r.started || this.deps.tripRunning()) return;
    if (live || unanswered) {
      this.noAdoptUntil = this.deps.now() + ADOPT_BLACKOUT_MS;
      this.deps.stop();
    }
  }

  /**
   * Drops the request when it no longer holds. `questId` '' and `stepIndex` -1 mean no tracked quest or no current step. Positional so a
   * frame builds no argument object. `subIndex` is the current sub-step of a wrapped step (-1 none); a change of it ends a request like a step change.
   */
  sync(questId: string, stepIndex: number, subIndex = -1): void {
    const r = this.req;
    const nav0 = this.deps.nav();
    if (!isQuestRoute(nav0)) this.ignoreNav = null;
    // The tracked step moved on while a quest route was held and nobody owns it: that route belongs to the old step, so it is not adopted.
    else if (!r && this.keyQuest !== '' && this.keyStep >= 0 && (questId !== this.keyQuest || stepIndex !== this.keyStep || subIndex !== this.keySub)) this.ignoreNav = nav0;
    this.keyQuest = questId;
    this.keyStep = stepIndex;
    this.keySub = subIndex;
    if (!r) { this.adopt(questId, stepIndex, subIndex); return; }
    if (questId !== r.questId || stepIndex !== r.stepIndex || subIndex !== r.subIndex) { this.cancel(true); return; } // the step completed, or another quest is tracked
    const nav = this.deps.nav();
    if (isQuestRoute(nav)) { r.seen = true; return; }
    // Not (or no longer) the quest's route: another route took over, the feature went off, the route ended, or the answer never came.
    // The state held when we asked is the OLD route until the server answers, so only a different one means another route took over.
    if (nav.kind === 'disabled' || ((nav.kind === 'route' || nav.kind === 'pending') && nav !== r.stateAtSend)) { this.cancel(false); return; }
    if (r.seen) { this.cancel(false); return; } // arrived or stopped
    if (nav !== r.stateAtSend && nav.kind === 'cleared') { this.cancel(false); return; } // the server refused it outright (the note stays in the store)
    if (this.deps.now() - r.sentMs >= START_WAIT_MS) this.cancel(false);
  }

  private adopt(questId: string, stepIndex: number, subIndex: number): void {
    if (questId === '' || stepIndex < 0) return;
    const nav = this.deps.nav();
    if (!isQuestRoute(nav) || nav === this.ignoreNav || this.deps.now() < this.noAdoptUntil || this.deps.tripRunning()) return;
    this.req = { questId, stepIndex, subIndex, sentMs: this.deps.now(), seen: true, stateAtSend: nav, started: false };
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
    if (!this.req || (base.mode === 'unreachable' && !base.otherRealm)) return shown;
    const nav = this.deps.nav();
    // The server re-plans with a Pending (a teleport off the route): keep the gold pin on the last known leg until the new route lands.
    if (nav.kind === 'pending' && nav.indicator === QUEST_NAV_INDICATOR && this.lastPin) return this.lastPin;
    if (nav.kind !== 'route' || nav.indicator !== QUEST_NAV_INDICATOR) return shown;
    const w = nextWaypoint(nav);
    if (!w) { this.lastPin = null; return shown; }
    const next = legPin(w);
    if (this.lastPin && samePin(this.lastPin, next)) return this.lastPin;
    this.lastPin = next;
    return next;
  }
}
