/**
 * DreamWeave Kill Tasks: directions to a task's next NPC. No DOM, no three. It rides the Nav-to plumbing on indicator 6 (op 3,
 * navFeed.ts startGuide); the trip watch re-asks by itself and judges arrival by the route alone.
 *
 *  - which task's route runs, or whose refusal note shows: the held id, believed only while the nav store says the same;
 *  - the trip ends silently when the task's row leaves the state it was started in, or disappears (a new list included);
 *  - the gold marker: while a pending or active route is on indicator 6, this owns the quest pin (questPin.ts QuestPinWatch).
 *
 * Nothing is sent before a kill task list has arrived this session (`store.supported`): an older server has no op 3.
 */
import { buildLegBox, legPin, samePin, type LegBoxView } from './questDirections.js';
import { navClearedText } from './questsPinsModel.js';
import type { KillTaskRow, KillTaskState, TrackerPin } from './questTracker.js';
import type { NavState } from '../nav/navStore.js';
import { KILL_TASK_NAV_INDICATOR } from '../nav/navWire.js';
import { nextWaypoint, type NavWaypoint } from '../nav/navWaypoint.js';

export interface KillTaskDirectionsDeps {
  /** The kill task rows (killTaskStore.ts). */
  store: { readonly supported: boolean; readonly rows: ReadonlyMap<string, KillTaskRow>; subscribe(fn: () => void): () => void };
  /** The nav session (nav/wireNav.ts), or null before there is one. */
  nav(): { store: { readonly state: NavState }; feed: { startGuide(guideId: string, from?: string): boolean; stopNav(from?: string): unknown } } | null;
  /** True while the route follower (autoplay/travelController.ts) runs a trip: the route is the follower's, so it is not dropped. */
  tripRunning(): boolean;
}

const NONE: NavState = { kind: 'none' };

/** A pending or active route on the kill task indicator. */
const isKillTaskRoute = (s: NavState): boolean => (s.kind === 'pending' || s.kind === 'route') && s.indicator === KILL_TASK_NAV_INDICATOR;

export class KillTaskDirections {
  private held: { id: string; state: KillTaskState } | null = null;
  private changes = 0;
  private seen: NavState = NONE;
  private leg: NavWaypoint | null = null;
  private pin: TrackerPin | null = null;
  private box: LegBoxView | null = null;
  private boxFor: NavState | null = null;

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
    if (s !== this.boxFor) { this.boxFor = s; this.box = buildLegBox('', s, 'letter', KILL_TASK_NAV_INDICATOR); }
    return this.box;
  }

  /** The NPC button: stops this task's running route, else asks for one (replacing whatever route is held). */
  toggle(id: string): void {
    const s = this.mine();
    if (s && s.kind !== 'cleared' && this.held!.id === id) { this.end(); return; }
    const row = this.deps.store.rows.get(id);
    const nav = this.deps.nav();
    if (!nav || !this.deps.store.supported || !row?.directions) return;
    if (!nav.feed.startGuide(id, 'killTasks')) return;
    this.held = { id, state: row.state };
    this.leg = null;
    this.pin = null;
    this.changes++;
  }

  /** While true the gold marker is this route's: goldPin(), even when that is nothing, and never the quest's pin. */
  ownsGoldPin(): boolean { return isKillTaskRoute(this.state()); }

  /** The current leg's waypoint; the last one while a new route is planned; null before the first and on a leg with none (a recall). */
  goldPin(): TrackerPin | null {
    const s = this.state();
    if (s.kind === 'pending') return this.pin;
    const w = isKillTaskRoute(s) ? nextWaypoint(s) : null;
    if (w !== this.leg) {
      this.leg = w;
      const next = w ? legPin(w) : null;
      if (!next || !this.pin || !samePin(this.pin, next)) this.pin = next;
    }
    return this.pin;
  }

  /** The session ended. Nothing is sent. */
  reset(): void {
    this.held = null;
    this.leg = null;
    this.pin = null;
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
    if (h && (!this.deps.store.supported || this.deps.store.rows.get(h.id)?.state !== h.state)) this.end();
  }

  /** Forgets the task and drops its running route. */
  private end(): void {
    const s = this.mine();
    if (!this.held) return;
    this.held = null;
    this.changes++;
    if (s && s.kind !== 'cleared' && !this.deps.tripRunning()) this.deps.nav()?.feed.stopNav('killTasks');
  }
}
