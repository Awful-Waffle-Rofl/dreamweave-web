/**
 * DreamWeave Kill Tasks: directions to a task's next NPC. No DOM, no three. It rides the Nav-to plumbing on indicator 6 (op 3,
 * navFeed.ts startGuide); the trip watch re-asks by itself and judges arrival by the route alone.
 *
 *  - which task's route runs, or whose refusal note shows: the held id, believed only while the nav store says the same;
 *  - the trip ends silently when the task's row leaves the state it was started in, or disappears (a new list included), and
 *    through stop() when the window takes the way to stop it off the screen (the row hidden, the Quests window closed);
 *  - the notes under an NPC are the route's own, worded for a click on the name (killTaskClearedText);
 *  - the cyan pin (pin()): the route's current leg while a pending or active route is on indicator 6. It stands beside the gold quest pin,
 *    and the player's hide choice for the quest pin does not hide it.
 *
 * Nothing is sent before a kill task list has arrived this session (`store.supported`): an older server has no op 3.
 */
import { buildLegBox, legPin, samePin, type LegBoxView } from './questDirections.js';
import { navClearedText } from './questsPinsModel.js';
import type { KillTaskRow, KillTaskState, TrackerPin } from './questTracker.js';
import type { NavState } from '../nav/navStore.js';
import { CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST, KILL_TASK_NAV_INDICATOR, NavClearReason } from '../nav/navWire.js';
import { nextWaypoint, routeEnd, type NavWaypoint } from '../nav/navWaypoint.js';

export interface KillTaskDirectionsDeps {
  /** The kill task rows (killTaskStore.ts). */
  store: { readonly supported: boolean; readonly rows: ReadonlyMap<string, KillTaskRow>; subscribe(fn: () => void): () => void };
  /** The nav session (nav/wireNav.ts), or null before there is one. */
  nav(): { store: { readonly state: NavState }; feed: { startGuide(guideId: string, from?: string): boolean; stopNav(from?: string): unknown } } | null;
  /** True while the route follower (autoplay/travelController.ts) runs a trip: the route is the follower's, so it is not dropped. */
  tripRunning(): boolean;
}

const NONE: NavState = { kind: 'none' };

/** Where the quest panel's words (navClearedText) name a pin or the Directions button: under an NPC there is neither. */
const NOT_READY_NOTE = 'The route planner is not ready. Click the name to try again.';
const KILL_TASK_NOTES: Readonly<Record<number, string>> = {
  [NavClearReason.OtherRealm]: 'This place is in another world.',
  [NavClearReason.NotReady]: NOT_READY_NOTE,
  [NavClearReason.TooSoon]: NOT_READY_NOTE,
  [CLIENT_ROUTE_LOST]: 'Route lost. Click the name to try again.',
  [CLIENT_NO_ANSWER]: 'No answer from the server. Click the name to try again.',
};

/** The note under a task's NPC for a Cleared reason, or null when there is nothing to say. */
export const killTaskClearedText = (reason: number): string | null => KILL_TASK_NOTES[reason] ?? navClearedText(reason);

/** A pending or active route on the kill task indicator. */
const isKillTaskRoute = (s: NavState): boolean => (s.kind === 'pending' || s.kind === 'route') && s.indicator === KILL_TASK_NAV_INDICATOR;

export class KillTaskDirections {
  private held: { id: string; state: KillTaskState } | null = null;
  private changes = 0;
  private seen: NavState = NONE;
  /** The route state `leg` was read from. */
  private legFor: NavState | null = null;
  /** The waypoint `leg` was read from: it moves on along a walk's bends while the route state does not. */
  private legAt: NavWaypoint | null = null;
  private leg: TrackerPin | null = null;
  private lastPin: TrackerPin | null = null;
  private box: LegBoxView | null = null;
  private boxFor: NavState | null = null;

  /** Moves only when pin() returns another pin, so the maps redraw on that and not on every frame. */
  pinVersion = 0;

  constructor(private readonly deps: KillTaskDirectionsDeps) {
    deps.store.subscribe(() => this.onRows());
  }

  /** Bumps whenever activeId() or legs() may have changed. */
  version(): number {
    const s = this.state();
    if (s !== this.seen) { this.seen = s; this.changes++; }
    return this.changes;
  }

  /** The task whose route runs, or whose note shows (legs() then has kind 'note' and nothing runs); else null. */
  activeId(): string | null {
    return this.mine() ? this.held!.id : null;
  }

  /** What goes under that task's NPC: the planning line, the legs ("a", "b", ...) or a note for 8 s; else null. */
  legs(): LegBoxView | null {
    const s = this.mine();
    if (!s) return null;
    if (s !== this.boxFor) {
      this.boxFor = s;
      // mine() lets a Cleared state through only when it has something to say.
      this.box = s.kind === 'cleared' ? { kind: 'note', text: killTaskClearedText(s.reason)! } : buildLegBox('', s, 'letter', KILL_TASK_NAV_INDICATOR);
    }
    return this.box;
  }

  /** The NPC button: stops this task's running route, else asks for one (replacing whatever route is held). */
  toggle(id: string): void {
    const s = this.mine();
    if (s && s.kind !== 'cleared' && this.held!.id === id) { this.stop(); return; }
    const row = this.deps.store.rows.get(id);
    const nav = this.deps.nav();
    if (!nav || !this.deps.store.supported || !row?.directions) return;
    if (!nav.feed.startGuide(id, 'killTasks')) return;
    this.held = { id, state: row.state };
    this.legFor = null;
    this.leg = null;
    this.changes++;
  }

  /**
   * The route's pin, or null with no route: the current leg's waypoint, the route's end on a leg with none (a recall or a gem), and
   * the last one while a new route is planned. The same object while it does not change.
   */
  pin(): TrackerPin | null {
    const s = this.state();
    if (s.kind === 'route' && isKillTaskRoute(s)) {
      const at = nextWaypoint(s);
      if (s !== this.legFor || at !== this.legAt) {
        this.legFor = s;
        this.legAt = at;
        const w = at ?? routeEnd(s);
        const next = w ? legPin(w) : null;
        if (!next || !this.leg || !samePin(this.leg, next)) this.leg = next;
      }
    }
    const pin = isKillTaskRoute(s) ? this.leg : null;
    if (pin !== this.lastPin) { this.lastPin = pin; this.pinVersion++; }
    return pin;
  }

  /** The session ended. Nothing is sent. */
  reset(): void {
    this.held = null;
    this.legFor = null;
    this.leg = null;
    this.box = null;
    this.boxFor = null;
    this.changes++;
  }

  private state(): NavState { return this.deps.nav()?.store.state ?? NONE; }

  /** The nav state that belongs to the held task, or null. Another route, a stop, the note running out or the session's end drop the task. */
  private mine(): NavState | null {
    if (!this.held) return null;
    const s = this.state();
    if (isKillTaskRoute(s) || (s.kind === 'cleared' && s.indicator === KILL_TASK_NAV_INDICATOR && navClearedText(s.reason) !== null)) return s;
    this.held = null;
    return null;
  }

  private onRows(): void {
    const h = this.held;
    if (h && (!this.deps.store.supported || this.deps.store.rows.get(h.id)?.state !== h.state)) this.stop();
  }

  /** Forgets the task and drops its running route (or its note). While a trip runs the route stays the follower's. */
  stop(): void {
    const s = this.mine();
    if (!this.held) return;
    this.held = null;
    this.changes++;
    if (s && s.kind !== 'cleared' && !this.deps.tripRunning()) this.deps.nav()?.feed.stopNav('killTasks');
  }
}
