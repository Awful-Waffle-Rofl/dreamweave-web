/**
 * DreamWeave fork, auto-travel: the route follower's executor (the Auto Fight controller's shape, for a Nav-to route).
 *
 * It walks a route the server planned (dreamweave/nav): walk legs, portals, talk-to-teleport NPCs, recalls and held gems. What to
 * do next is navFollow.ts's pure decision; this class owns what that cannot: time, the in-flight action, a new route arriving,
 * retries' bookkeeping and the typed outcome. The server answers each request once; the trip watch (navWatch.ts, behind the
 * store) advances the route on a landing and asks again when the trip goes wrong.
 *
 *  - `start(indicator)` sends the Nav Start (deps.startRoute) and follows the answer; `follow()` follows a route already held.
 *    Either resolves with ONE outcome, never throws: `arrived`, or `failed` with a typed reason (navFollow.ts TRAVEL_FAIL_REASONS).
 *  - A change of step, a Cleared, or a cleared store stops the running action (its ActionControl.alive() turns false) and the
 *    loop decides afresh. A Pending (a new route being asked for) does not stop it: the trip waits and goes on with the new route.
 *  - Arrival is the trip's own: the final walk succeeding on the target's floor, or ending within the use range of a thing at
 *    the target. A jump step is done when the route advances.
 *  - Time: each step has a deadline (a walk's by its distance, any other step's flat), the wait for a plan has one, and the whole
 *    trip has one (the caller's `budgetMs`, a HARD CEILING); an uncooperative host is cut off ABORT_GRACE_MS after its deadline.
 *  - Progress: a trip is not cut at a fixed length, it is cut when it stops getting anywhere. Every completed route step, a replan
 *    (the server sending a different route), and (inside a step) every MONOTONE measurable move grants a fresh `progressMs` window:
 *    a walk getting PROGRESS_MIN_M closer to its goal than its best so far; any other step's character getting PROGRESS_MIN_M farther
 *    from where the step began than it has been, or PROGRESS_MIN_M closer to the step's point (portal, NPC) than its best; a jump of
 *    PROGRESS_JUMP_M between two samples (a teleport). Pacing back and forth inside a few metres therefore earns nothing past the first
 *    metres. A step that goes a whole window with none of those fails `timeout` at once ("made no progress"), whatever its own
 *    deadline says. The ceiling still caps a trip that keeps progressing forever.
 *    CAVEAT: a walk's progress trusts the STRAIGHT-LINE distance to its goal. A detour that takes the character farther from the goal
 *    for longer than a whole window (a wall to go round for more than 90 s) is cut as no progress; the step's own deadline never
 *    gets the chance to matter. Widen `progressMs` for content like that.
 *  - Cancelling (`cancel()`, for a player taking over or a logout) ends the trip with `cancelled` and drops the route (on the client).
 *
 * There is no player entry point: nothing in the UI constructs or calls this. It touches no agent global and imports nothing from
 * tools/. The host (travelHost.ts) is the only part that reaches the headless agent runtime.
 */
import { NavClearReason, NavStepKind, type NavStep } from '../nav/navWire.js';
import type { NavState } from '../nav/navStore.js';
import {
  decideFollow, distanceTo, stepElevated, stepKey, stepPoint,
  type FollowAction, type FollowActionKind, type FollowLast, type FollowMe, type FollowResult, type TravelFailReason,
} from '../nav/navFollow.js';

export type WalkAction = Extract<FollowAction, { kind: 'walk' }>;
export type PortalAction = Extract<FollowAction, { kind: 'usePortal' }>;
export type TalkAction = Extract<FollowAction, { kind: 'talk' }>;
export type RecallAction = Extract<FollowAction, { kind: 'recall' }>;
export type GemAction = Extract<FollowAction, { kind: 'useGem' }>;

/** What a host action came to. `message` is for logs. */
/** `reason`: a walk that ended stuck at a door says which and why (a lever-only door, or a locked one nothing carried opens), so the caller can act on it. */
/** `final`: the host has already done its own retry of this step, so a failure ends the trip (no second attempt). */
export interface HostResult { result: FollowResult; message: string; reason?: TravelBlocker; final?: boolean }

/** The door a step ended stuck at, as data (guid and name, not text): a lever-only door the walk found no other way round, or a locked one nothing carried opens. */
export interface TravelBlocker { kind: 'lever-only' | 'locked-door'; doors: Array<{ guid: number; name: string }>; missing?: string }

/** Handed to every host action: it must end soon after `alive()` turns false (the route moved on, a deadline passed, a cancel). */
export interface ActionControl {
  alive(): boolean;
  /** Milliseconds left of this action's deadline (a host that spends it in parts, a walk that may hop a portal, asks before each part). Absent in tests that do not time it. */
  remainingMs?(): number;
  /**
   * The host is about to stand still on purpose for up to `ms` (an item's cooldown): the progress window starts after it. `0` ends the declared stand
   * (it ran out early, was stopped or threw): the window starts now. The deadlines still apply.
   */
  expectIdle?(ms: number): void;
  /**
   * The host saw this action's doorway route get shorter than ever: the progress window starts again and the action's deadline is at least
   * `walkBaseMs` from now. The caller's trip budget still holds. Only ever called for a new best, so it cannot go on for ever.
   */
  gained?(): void;
  /** The host is about to spend up to `ms` on something the action's deadline did not count (a fight with what holds the body): the deadline moves that much later. The trip's budget still holds. */
  extend?(ms: number): void;
  /** What the host is doing that the trip's log and status should say (a wait). */
  note?(text: string): void;
}

/** The one thing between the controller and the game: execute one navFollow action and say how it went. */
export interface TravelHost {
  /** Where the character stands (agent global metres), or null when unknown (not in the world). */
  position(): FollowMe | null;
  walk(a: WalkAction, ctl: ActionControl): Promise<HostResult>;
  usePortal(a: PortalAction, ctl: ActionControl): Promise<HostResult>;
  talk(a: TalkAction, ctl: ActionControl): Promise<HostResult>;
  recall(a: RecallAction, ctl: ActionControl): Promise<HostResult>;
  useGem(a: GemAction, ctl: ActionControl): Promise<HostResult>;
  /** The terrain's height (agent global metres) under a point, or null: tells a step at a height of its own (a roof) from one on the ground (navFollow stepElevated). */
  groundZ?(x: number, y: number): number | null;
  /** Whether a thing in view standing at this point can be used from where the character stands. Absent: nothing can. */
  inUseRange?(at: { cell: number; x: number; y: number; z: number }): boolean;
  /** Stops any movement; called when a trip ends. */
  halt?(): void;
  /** False while the character is between places (portal space). Absent: taken as true. */
  inWorld?(): boolean;
  /** The landblock id (the cell's top 16 bits, `0x01E2`) the character stands in, or null when unknown. Absent: a trip with `arriveIn` never ends inside a set. */
  landblock?(): number | null;
}

export interface TravelLimits {
  /** The whole trip. */
  routeMs: number;
  /** How long to wait for a route (being asked for, or not there yet) before giving up: a backstop behind the trip watch's own give-ups. */
  planWaitMs: number;
  /** How long the character may stay out of the world after a jump before the trip gives up. */
  portalWaitMs: number;
  /** A walk step: base plus per metre of its straight-line distance, capped. */
  walkBaseMs: number;
  walkPerMeterMs: number;
  walkMaxMs: number;
  /** A portal, talk, recall or gem step (includes its walk to the place and the portal-space trip). */
  jumpStepMs: number;
  /** The progress window: a step with no measurable progress (see the header) for this long fails `timeout`. Infinity turns the check off. */
  progressMs: number;
  /** Added to an INDOOR walk's deadline: a dungeon's rooms are often joined only by a portal, and the host's hop (approach, use, trip, walk on) needs its own time. */
  walkIndoorExtraMs: number;
}

export const DEFAULT_TRAVEL_LIMITS: Readonly<TravelLimits> = {
  routeMs: 30 * 60_000,
  // The watch gives up on silence and on "not ready" after about 20 s each, and may see both in turn.
  planWaitMs: 60_000,
  // Longer than the client itself can hold portal space over a load: the streaming gate's longest hold, 240 s
  // (PortalSpaceGate.ts DEFAULT_GATE_MAX_HOLD_MS), then up to 30 s of warm hold (PortalSpaceModel.ts
  // TELEPORT_ANIM_WARM_HOLD_MAX_TIME) and the tunnel's tail. The slowest gate measured is 21 s (docs/dat-streaming.md 6.7).
  portalWaitMs: 280_000,
  walkBaseMs: 60_000,
  walkPerMeterMs: 500,
  walkMaxMs: 15 * 60_000,
  jumpStepMs: 6 * 60_000,
  progressMs: 90_000,
  walkIndoorExtraMs: 60_000,
};

/** A host action is waited for this long past its deadline, or after it was told to stop, before it is abandoned. */
export const ABORT_GRACE_MS = 3000;
/** How often a running step's progress is sampled (ms). */
export const PROGRESS_POLL_MS = 1000;
/** Metres a walk must get closer to its goal (or any other step's character farther from its start, or closer to its point) to count as progress. */
export const PROGRESS_MIN_M = 3;
/** A move this long between two samples is a teleport (a portal, a recall): progress, and the walk's goal distance starts over. */
export const PROGRESS_JUMP_M = 50;
/** A Start follows the previous Start by at least this long (the server takes no more than 8 per rolling 2 s). */
export const START_GAP_MS = 250;
/** How often a short wait looks again (it is also woken by every store change). */
export const CONFIRM_POLL_MS = 250;

/** A place a trip is for: a full cell id and the point in it (landblock-local metres). */
export interface TripGoal { cell: number; x: number; y: number; z: number; within?: number }

/** What a caller says about one trip. */
export interface TripOptions {
  /** The caller cancels the trip this many ms after it begins: an action asks `remainingMs()` for the lesser of its own deadline and this. */
  budgetMs?: number;
  /**
   * Landblock ids the trip is FOR (an "enter an area" step): the trip is `arrived` as soon as the character stands in a cell of one of them, after a portal step
   * or part of the way through a walk step, instead of walking on to the spot the server's route ends at. Needs the host's `landblock()`.
   * Only for a trip with NO exact target: a route that ends in a walk to a known cell and point (a step with a cell) arrives at that point, never at
   * the landblock edge it crosses on the way. A portal, recall, gem or talk step that lands inside the set still ends the trip there.
   */
  arriveIn?: readonly number[];
  /**
   * The trip's own exact target (the next action's place, say), in place of the one the server's route ends at: the route's LAST step, when it is a walk, goes to
   * this cell and point instead of the server's, as one walk with no stop at the landblock edge on the way. The trip is `arrived` when that walk arrives, not when the
   * server clears the route (the server's own goal can be a spot well off the way). Portal, recall, gem and talk steps are done as the route says, and a route that
   * does not end in a walk is unchanged. `within` (metres, default 3) is how close counts.
   */
  goal?: TripGoal;
  /** The route goes to a target the caller set itself (`/test navto`): no pin is read for this trip. */
  testTarget?: boolean;
}

export interface TravelStepInfo { index: number; kind: FollowActionKind; label: string }

export type TravelOutcome = {
  /** What the trip's walks fought to get on (blockerFight.ts), one line each; absent when nothing. */
  cleared?: string[];
  /** The monsters those fights killed. */
  killed?: Array<{ name: string; guid: number; wcid?: number; corpse?: number }> } & (
  | { result: 'arrived'; reason: null; stepsDone: number; elapsedMs: number; lastStep: TravelStepInfo | null; detail: string }
  | { result: 'failed'; reason: TravelFailReason; stepsDone: number; elapsedMs: number; lastStep: TravelStepInfo | null; detail: string;
      /** Set when the LAST step ended at a door (HostResult.reason of that step): the runner reads `doors[].guid` here, not the `detail` text. */
      blocker?: TravelBlocker });

/** The facts a running trip can be asked for (a HUD, a runner's status). */
export interface TravelProgress {
  indicator: number | null;
  /** The step index the character is on, and the route's length; null before any route landed. */
  current: number | null;
  total: number | null;
  elapsedMs: number;
}

export interface TravelDeps {
  /** The nav store's read side (navStore.ts NavStore). */
  store: { readonly state: NavState; subscribe(fn: () => void): () => void };
  host: TravelHost;
  /** Milliseconds on any monotonic clock. */
  now(): number;
  /** Schedules `fn` after `ms`; returns the cancel. */
  after(fn: () => void, ms: number): () => void;
  /** Sends the Nav Start for an indicator, as a trip that arrives by its own walk (navFeed.ts startNav); false: nothing went out. Without it only follow() works. */
  startRoute?(indicator: number, testTarget: boolean): boolean;
  /** Drops the held route, on the client only (navFeed.ts stopNav). */
  clearRoute?(): void;
  /** A held route started elsewhere is this trip's from now on (navFeed.ts takeOver). */
  takeOver?(): void;
  /** The final walk succeeded: the trip watch ends the route, or says why it is not over yet (navFeed.ts walkArrived). */
  walkArrived?(): void;
  /** The current step's portal would not take: the trip watch asks for a new route; true: it already did, so the step has failed (navFeed.ts portalRefused). */
  portalRefused?(): boolean;
  log?(text: string): void;
  limits?: Partial<TravelLimits>;
}

interface Inflight {
  key: string;
  /** Why it was told to stop (null while it may run). */
  why: 'superseded' | 'timeout' | 'stalled' | 'cancelled' | 'inset' | null;
  trip(why: 'superseded' | 'timeout' | 'stalled' | 'cancelled' | 'inset'): void;
}

interface Attempt { key: string; step: number; action: FollowActionKind; result: FollowResult; tries: number; endedAt: number; final?: boolean }

/** What the store is taken to have held before a Start that joined a request already on its way. */
const NONE: NavState = { kind: 'none' };

class Finish extends Error {
  constructor(readonly outcome: TravelOutcome) { super('finish'); }
}

export class TravelController {
  private active = false;
  private cancelled = false;
  private inflight: Inflight | null = null;
  private wake: (() => void) | null = null;
  private t0 = 0;
  private indicatorNow: number | null = null;
  private maxCurrent = 0;
  private total: number | null = null;
  private lastCurrent: number | null = null;
  private lastStep: TravelStepInfo | null = null;
  /** Where the trip is right now, for a cancel's detail (a trip cut off by its caller's budget would otherwise say only that): the step, and what the host or the wait last said. */
  private whereNow = '';
  /** The last step result's door reason (HostResult.reason), cleared by any step that ended without one. */
  private blocker: TravelBlocker | undefined;
  /** When the caller will cancel this trip (its budget), or null when it has no such limit. */
  private tripEndsAt: number | null = null;
  /** The landblocks this trip is for (TripOptions.arriveIn), or null. */
  private arriveIn: ReadonlySet<number> | null = null;
  /** The landblock the character was found in when the trip ended inside the set. */
  private inSetAt: number | null = null;
  /** A portal, recall, gem or talk step has just ended and the loop has not yet looked at where it landed (that look may end an `arriveIn` trip even before a known-target walk). */
  private justJumped = false;
  /** The held route's step to walk is its last and a walk to a known cell and point (see isKnownTargetWalk): the trip's exact target. */
  private targetWalk = false;
  /** TripOptions.goal of the running trip, or null. */
  private goal: TripGoal | null = null;
  private testTarget = false;
  /** The running trip's indicator. */
  private indicator = -1;
  private readonly limits: TravelLimits;
  /** When the trip last made progress (a step completed, the character moved: see the header), and what the sampler last saw. */
  private progressAt = 0;
  private lastPos: FollowMe | null = null;
  private anchorPos: FollowMe | null = null;
  private bestGoalM: number | null = null;
  /** The farthest the character has been from where the current step began (m). */
  private farthestM = 0;
  /** The held route's identity (its steps) and the highest step seen in THAT route: a replan is a new identity, and its steps count from 0 again. */
  private routeSig: string | null = null;
  private seenCurrent = 0;
  /** Why the last step was cut for want of progress (for the failure's detail). */
  private stallWhy = '';
  /** When the last Start went out (any trip), for the START_GAP_MS throttle. */
  private lastStartAt: number | null = null;
  /** The outcome of the most recent finished trip. */
  lastOutcome: TravelOutcome | null = null;

  constructor(private readonly deps: TravelDeps) {
    this.limits = { ...DEFAULT_TRAVEL_LIMITS, ...deps.limits };
  }

  get running(): boolean { return this.active; }

  get progress(): TravelProgress | null {
    if (!this.active) return null;
    return { indicator: this.indicatorNow, current: this.lastCurrent, total: this.total, elapsedMs: this.deps.now() - this.t0 };
  }

  /** Asks the server for a route to the indicator (0 the quest pin, 1 to 5 a pin slot) and follows it. */
  start(indicator: number, trip: TripOptions = {}): Promise<TravelOutcome> {
    return this.begin('start', indicator, trip);
  }

  /** Follows the route the store holds now (one started elsewhere). Fails `noroute` when none is held. */
  follow(trip: TripOptions = {}): Promise<TravelOutcome> {
    return this.begin('follow', null, trip);
  }

  /** Ends the running trip with `cancelled` and drops the route. A no-op when idle. */
  cancel(): void {
    if (!this.active || this.cancelled) return;
    this.cancelled = true;
    this.inflight?.trip('cancelled');
    this.wake?.();
  }

  private begin(mode: 'start' | 'follow', indicator: number | null, trip: TripOptions): Promise<TravelOutcome> {
    if (this.active) {
      return Promise.resolve(this.outcome('failed', 'busy', 'a trip is already running', 0, null, 0));
    }
    this.active = true;
    this.cancelled = false;
    this.inflight = null;
    this.t0 = this.deps.now();
    this.indicatorNow = indicator;
    this.maxCurrent = 0;
    this.total = null;
    this.lastCurrent = null;
    this.lastStep = null;
    this.whereNow = 'before any step';
    this.blocker = undefined;
    this.progressAt = this.t0;
    this.lastPos = null;
    this.anchorPos = null;
    this.bestGoalM = null;
    this.farthestM = 0;
    this.routeSig = null;
    this.seenCurrent = 0;
    // This call's own time limit (the caller cancels the trip then): never carried to the next trip.
    this.tripEndsAt = trip.budgetMs !== undefined && trip.budgetMs > 0 ? this.t0 + trip.budgetMs : null;
    this.arriveIn = trip.arriveIn !== undefined && trip.arriveIn.length > 0 ? new Set(trip.arriveIn) : null;
    this.inSetAt = null;
    this.justJumped = false;
    this.targetWalk = false;
    const g = trip.goal;
    this.testTarget = trip.testTarget === true;
    this.goal = g !== undefined && [g.cell, g.x, g.y, g.z].every((n) => Number.isFinite(n)) && g.cell > 0 ? g : null;
    return this.run(mode, indicator).then((o) => { this.lastOutcome = o; return o; });
  }

  private outcome(result: 'arrived' | 'failed', reason: TravelFailReason | null, detail: string, stepsDone: number, lastStep: TravelStepInfo | null, elapsedMs: number): TravelOutcome {
    return result === 'arrived'
      ? { result, reason: null, stepsDone, elapsedMs, lastStep, detail }
      : { result, reason: reason ?? 'noroute', stepsDone, elapsedMs, lastStep, detail, ...(this.blocker ? { blocker: this.blocker } : {}) };
  }

  private fail(reason: TravelFailReason, detail: string): Finish {
    const said = reason === 'cancelled' && this.whereNow !== '' ? `${detail} (${this.whereNow})` : detail;
    return new Finish(this.outcome('failed', reason, said, this.maxCurrent, this.lastStep, this.deps.now() - this.t0));
  }

  /**
   * A failure inside the loop (a stall, a step that failed, no server advance, a server clear such as NoRoute, the route timeout, the plan-wait timeout, another route replacing this one) on an `arriveIn` trip whose body
   * is already in the set: being in the set is the floor for success (the server's spot can sit behind doors that later steps open), so the trip ends arrived.
   * A cancellation stays cancelled.
   */
  private failUnlessInSet(reason: TravelFailReason, detail: string): Finish {
    const lb = reason === 'cancelled' ? null : this.insideSet();
    return lb !== null ? this.arrivedInSet(lb) : this.fail(reason, detail);
  }

  private arrived(): Finish {
    return new Finish(this.outcome('arrived', null, 'arrived', this.total ?? this.maxCurrent, this.lastStep, this.deps.now() - this.t0));
  }

  /**
   * True when `step` of the held route is its last step and a walk to a known cell and point: the trip's exact target. A walk that crosses the landblock
   * seam on its way there has not arrived (the 2026-12-20 Castle walk ended at the entry arch, 20 m short of its room, and the next step planned afresh).
   */
  private isKnownTargetWalk(steps: readonly { kind: NavStepKind; cell: number }[], step: number): boolean {
    const s = steps[step];
    return s !== undefined && step === steps.length - 1 && s.kind === NavStepKind.Walk && (s.cell !== 0 || this.goal !== null);
  }

  /** The route's last walk step as a walk to the trip's own goal (TripOptions.goal). */
  private goalWalkAction(w: WalkAction, goal: TripGoal): WalkAction {
    const point = stepPoint({ cell: goal.cell, x: goal.x, y: goal.y, z: goal.z } as NavStep);
    const me = this.deps.host.position();
    const indoor = (goal.cell & 0xffff) >= 0x100;
    const { host } = this.deps;
    const elevated = !indoor && host.groundZ !== undefined
      && stepElevated({ cell: goal.cell, x: goal.x, y: goal.y, z: goal.z } as NavStep, (x, y) => host.groundZ!(x, y));
    // A walk retried because it ended off the target's floor keeps carrying the height.
    return { ...w, label: 'Walk to the trip goal', point, cell: goal.cell, within: goal.within ?? 3, indoor, elevated: elevated || (!indoor && w.elevated === true), distanceM: me ? distanceTo(me, point) : w.distanceM };
  }

  /** Drops this trip's route, if it is still the one held (another indicator's is somebody else's). */
  private clearRoute(): void {
    const st = this.deps.store.state;
    if ((st.kind !== 'route' && st.kind !== 'pending') || st.indicator !== this.indicator) return;
    try { this.deps.clearRoute?.(); } catch { /* best effort */ }
  }

  /** The landblock the character stands in when it is one of the trip's `arriveIn` set, else null. */
  private insideSet(): number | null {
    if (this.arriveIn === null) return null;
    const lb = this.deps.host.landblock?.() ?? null;
    return lb !== null && this.arriveIn.has(lb) ? lb : null;
  }

  /** The trip's end when the character stands inside its set: the held route is dropped (the walk on to its spot is not wanted). */
  private arrivedInSet(lb: number): Finish {
    this.clearRoute();
    return new Finish(this.outcome('arrived', null, `inside set (landblock 0x${lb.toString(16).toUpperCase().padStart(4, '0')})`, this.maxCurrent, this.lastStep, this.deps.now() - this.t0));
  }

  private log(text: string): void { this.deps.log?.(`travel: ${text}`); }

  private onStoreChange = (): void => {
    const f = this.inflight;
    if (f && !f.why) {
      const st = this.deps.store.state;
      // A new route being asked for (Pending) does not stop the step being walked; a different step, a Cleared or an empty store does.
      if (st.kind !== 'pending' && stepKey(st) !== f.key) f.trip('superseded');
    }
    this.wake?.();
  };

  private async run(mode: 'start' | 'follow', want: number | null): Promise<TravelOutcome> {
    const { store } = this.deps;
    const unsub = store.subscribe(this.onStoreChange);
    try {
      let entry = store.state;
      let indicator = want;
      if (mode === 'follow') {
        if (entry.kind === 'route' || entry.kind === 'pending') indicator = entry.indicator;
        else if (entry.kind === 'disabled') throw this.fail('disabled', 'Nav is turned off');
        else throw this.fail('noroute', 'no route is held to follow');
        this.indicator = indicator;
        this.deps.takeOver?.();
      } else {
        if (entry.kind === 'disabled') throw this.fail('disabled', 'Nav is turned off');
        // The server refuses Starts past 8 per rolling 2 s: a Start follows the previous one by START_GAP_MS at least.
        // waitChange also returns on any store change, so wait in a loop until the gap has really elapsed (a route re-send during it must not cut it short).
        for (;;) {
          const gap = this.lastStartAt === null ? 0 : START_GAP_MS - (this.deps.now() - this.lastStartAt);
          if (gap <= 0) break;
          await this.waitChange(gap);
          if (this.cancelled) throw this.fail('cancelled', 'cancelled');
        }
        entry = store.state;
        this.lastStartAt = this.deps.now();
        this.indicator = want ?? -1;
        if (!this.deps.startRoute) throw this.fail('noroute', 'no way to send a route request');
        if (!this.deps.startRoute(want ?? -1, this.testTarget)) {
          // Nothing went out. A request for this very target already on its way is as good as ours: the trip follows its answer.
          const held: NavState = store.state;
          if (held.kind !== 'pending' || held.indicator !== want) throw this.fail('busy', 'the route request did not go out');
          entry = NONE;
        }
      }
      this.indicatorNow = indicator;
      await this.loop(mode, indicator, entry);
      throw this.fail('noroute', 'unreachable');
    } catch (e) {
      const out = e instanceof Finish ? e.outcome : this.outcome('failed', 'unknown-step', `unexpected: ${e instanceof Error ? e.message : String(e)}`, this.maxCurrent, this.lastStep, this.deps.now() - this.t0);
      // 'busy' is a refused second trip or a Start that did not go out: neither may drop a route somebody else holds.
      if (out.result === 'failed' && out.reason !== 'busy') this.clearRoute();
      this.log(`${out.result}${out.reason ? ` (${out.reason})` : ''} after ${Math.round(out.elapsedMs / 1000)} s, ${out.stepsDone} step(s) done: ${out.detail}`);
      return out;
    } finally {
      unsub();
      this.inflight = null;
      try { this.deps.host.halt?.(); } catch { /* best effort */ }
      this.active = false;
      this.cancelled = false;
    }
  }

  /** The decide-act loop. Only ever leaves by throwing Finish. */
  private async loop(mode: 'start' | 'follow', indicator: number | null, entry: NavState): Promise<never> {
    const { store, now } = this.deps;
    let sawOwn = mode === 'follow';
    let planWaitSince: number | null = null;
    let portalSince: number | null = null;
    let attempt: Attempt | null = null;
    for (;;) {
      if (this.cancelled) throw this.fail('cancelled', 'cancelled');
      if (now() - this.t0 >= this.limits.routeMs) throw this.failUnlessInSet('timeout', `the trip took longer than ${Math.round(this.limits.routeMs / 1000)} s`);
      // An `arriveIn` trip is done the moment the character stands in its set (a portal landed there, or a walk entered it): before the next step is decided.
      // Not while the step to walk is the route's last, a walk to a known cell and point (that trip arrives at the point), unless a jump has just landed the body in the set.
      const state = store.state;
      // Only a session that ended empties the store once this trip's route was asked for: nothing will fill it again.
      if (sawOwn && state.kind === 'none') throw this.failUnlessInSet('stopped', 'the connection was lost: the session ended');
      // The latch follows the held route (this trip's indicator) and stays put through the Cleared that ends it, so the server's Arrived is not pre-empted by the set.
      if (state.kind === 'route' && (indicator === null || state.indicator === indicator)) this.targetWalk = this.isKnownTargetWalk(state.steps, state.current);
      const inSet = this.insideSet();
      if (inSet !== null && (!this.targetWalk || this.justJumped)) throw this.arrivedInSet(inSet);
      if (state.kind === 'route') {
        this.total = state.steps.length;
        this.lastCurrent = state.current;
        // A completed step (the server moved the route on in the SAME route) and a replan (a different route) are progress: a fresh window.
        // maxCurrent is only the count of steps done reported in the outcome: after a replan it is not what a step is compared with.
        const sig = `${state.indicator}|${state.steps.map((st) => `${st.kind}:${st.cell}:${st.x}:${st.y}:${st.z}:${st.toCell}`).join('|')}`;
        if (sig !== this.routeSig) {
          if (this.routeSig !== null) this.progressAt = now();
          this.routeSig = sig;
        } else if (state.current > this.seenCurrent) this.progressAt = now();
        this.seenCurrent = state.current;
        this.maxCurrent = Math.max(this.maxCurrent, state.current);
      }
      // The state held before the Start is not this trip's answer (the feed publishes the new request as Pending at once).
      let action: FollowAction;
      if (!sawOwn && state === entry) {
        action = { kind: 'wait', why: 'pending' };
      } else {
        if ((state.kind === 'pending' || state.kind === 'route') && state.indicator === indicator) sawOwn = true;
        const key = stepKey(state);
        const last: FollowLast | null = attempt && key !== null && attempt.key === key
          ? { step: attempt.step, action: attempt.action, result: attempt.result, tries: attempt.tries, waitedMs: now() - attempt.endedAt, ...(attempt.final ? { final: true } : {}) }
          : null;
        const groundZ = this.deps.host.groundZ;
        action = decideFollow({ state, indicator, me: this.deps.host.position(), last, ...(groundZ ? { groundAt: (x: number, y: number) => groundZ.call(this.deps.host, x, y) } : {}),
          ...(this.goal !== null ? { target: this.goal } : {}),
          ...(this.deps.host.inUseRange ? { inUseRange: (at: { cell: number; x: number; y: number; z: number }) => this.deps.host.inUseRange!(at) } : {}) });
      }
      // The trip's own goal replaces the route's end: its last walk step walks there.
      if (this.goal !== null && action.kind === 'walk' && state.kind === 'route' && action.step === state.steps.length - 1) {
        action = this.goalWalkAction(action, this.goal);
      }

      switch (action.kind) {
        case 'done': {
          if (state.kind !== 'route') throw this.arrived();
          // The trip's own goal was reached: whatever the route still says.
          if (this.goal !== null) {
            this.clearRoute();
            throw new Finish(this.outcome('arrived', null, 'arrived at the trip goal', this.total ?? this.maxCurrent, this.lastStep, this.deps.now() - this.t0));
          }
          this.deps.walkArrived?.();
          const after: NavState = store.state;
          if (!this.deps.walkArrived || (after.kind === 'cleared' && after.reason === NavClearReason.Arrived)) throw this.arrived();
          // Not over (the pin moved, or it is in another realm): the watch is about to say what next.
          const since: number = planWaitSince ?? now();
          planWaitSince = since;
          this.whereNow = 'walk done, the route not yet over';
          if (now() - since >= this.limits.planWaitMs) throw this.failUnlessInSet('timeout', 'the final walk arrived but the trip did not end');
          await this.waitChange(CONFIRM_POLL_MS);
          break;
        }
        case 'failed': throw this.failUnlessInSet(action.reason, action.detail);
        case 'wait': {
          this.whereNow = `waiting (${action.why}) after step ${this.lastStep ? this.lastStep.index + 1 : 0}${this.lastStep ? ` ${this.lastStep.kind}` : ''} of ${this.total ?? '?'}`;
          if (action.why === 'confirm-jump') {
            planWaitSince = null;
            await this.waitChange(CONFIRM_POLL_MS);
            break;
          }
          if (action.why === 'foreign' && sawOwn) throw this.failUnlessInSet('stopped', 'another route replaced this one');
          const since: number = planWaitSince ?? now();
          planWaitSince = since;
          const left = this.limits.planWaitMs - (now() - since);
          if (left <= 0) throw this.failUnlessInSet('timeout', `no route within ${Math.round(this.limits.planWaitMs / 1000)} s`);
          await this.waitChange(Math.min(left, 1000));
          break;
        }
        default: {
          // A landing advances the route while the world is still changing: nothing is done until the character is in it.
          if (this.justJumped && this.deps.host.inWorld && !this.deps.host.inWorld()) {
            portalSince ??= now();
            if (now() - portalSince >= this.limits.portalWaitMs) throw this.failUnlessInSet('timeout', `still in portal space ${Math.round(this.limits.portalWaitMs / 1000)} s after a jump`);
            await this.waitChange(CONFIRM_POLL_MS);
            break;
          }
          portalSince = null;
          planWaitSince = null;
          const key = stepKey(state)!;
          const res = await this.execute(action, key);
          // Even when the route moved on under the step ('superseded'): that is how a landing portal is usually seen.
          this.justJumped = action.kind !== 'walk';
          if (res === 'superseded') break;
          if (res === 'cancelled') throw this.fail('cancelled', 'cancelled');
          if (res === 'inset') throw this.arrivedInSet(this.inSetAt ?? this.insideSet() ?? 0);
          if (res === 'stalled') throw this.failUnlessInSet('timeout', this.stallWhy);
          const tries: number = attempt && attempt.key === key && attempt.action === action.kind ? attempt.tries + 1 : 1;
          attempt = { key, step: action.step, action: action.kind, result: res.result, tries, endedAt: now(), ...(res.final ? { final: true } : {}) };
          this.blocker = res.reason;
          this.log(`step ${action.step + 1} ${action.kind}: ${res.result} (${res.message})`);
          this.whereNow = `step ${action.step + 1} of ${this.total ?? '?'} ${action.kind} ended ${res.result}: ${res.message.slice(0, 120)}`;
          // A portal that would not take: a new route once, then the step has failed.
          if (action.kind === 'usePortal' && res.result === 'refused' && this.deps.portalRefused?.()) {
            throw this.failUnlessInSet('portal', `step ${action.step + 1} was refused again after a new route: ${res.message.slice(0, 120)}`);
          }
        }
      }
    }
  }

  /** Runs one host action under its deadline. 'superseded': the route moved on under it (no result to record). */
  private async execute(action: Exclude<FollowAction, { kind: 'wait' | 'done' | 'failed' }>, key: string): Promise<HostResult | 'superseded' | 'stalled' | 'cancelled' | 'inset'> {
    const { after } = this.deps;
    this.lastStep = { index: action.step, kind: action.kind, label: action.label };
    this.whereNow = `step ${action.step + 1} of ${this.total ?? '?'} ${action.kind} still running${action.kind === 'walk' && action.distanceM != null ? ` (${Math.round(action.distanceM)} m)` : ''}`;
    let trip: Inflight['trip'] = () => {};
    const stopped = new Promise<void>((resolve) => {
      trip = (why) => { if (!f.why) { f.why = why; resolve(); } };
    });
    const f: Inflight = { key, why: null, trip: (why) => trip(why) };
    this.inflight = f;
    const budget = this.timeoutFor(action);
    let endsAt = this.deps.now() + budget;
    let cancelDeadline: () => void = () => {};
    // The action's own deadline, or the caller's trip budget when that comes first: a hop must not start in time the trip will not have.
    const ctl: ActionControl = { alive: () => f.why === null && !this.cancelled, remainingMs: () => Math.min(endsAt, this.tripEndsAt ?? Number.POSITIVE_INFINITY) - this.deps.now(),
      gained: () => {
        if (f.why !== null) return;
        const now = this.deps.now();
        this.progressAt = Math.max(this.progressAt, now);
        const till = now + this.limits.walkBaseMs;
        if (till <= endsAt) return;
        endsAt = till;
        cancelDeadline();
        cancelDeadline = after(() => f.trip('timeout'), till - now);
      },
      extend: (ms: number) => {
        if (f.why !== null || !(ms > 0)) return;
        endsAt += ms;
        cancelDeadline();
        cancelDeadline = after(() => f.trip('timeout'), endsAt - this.deps.now());
      },
      expectIdle: (ms: number) => {
        if (ms <= 0) this.progressAt = Math.min(this.progressAt, this.deps.now());
        else if (f.why === null) this.progressAt = Math.max(this.progressAt, this.deps.now() + ms);
      },
      note: (text: string) => {
        if (f.why !== null) return;
        this.whereNow = `step ${action.step + 1} of ${this.total ?? '?'} ${action.kind} ${text}`;
        this.log(`step ${action.step + 1} ${action.kind}: ${text}`);
      } };
    cancelDeadline = after(() => f.trip('timeout'), budget);
    // The progress watch: samples the character each PROGRESS_POLL_MS, and cuts the step when a whole window passes with no progress.
    this.lastPos = null;
    this.anchorPos = null;
    this.bestGoalM = null;
    this.farthestM = 0;
    let cancelWatch: () => void = () => {};
    const watch = (): void => {
      if (f.why) return;
      // An `arriveIn` trip ends when a step takes the character into its set, even part of the way through a walk.
      // A walk to the route's known target does not end at the set's edge: it goes on to the point.
      const lb = action.kind === 'walk' && this.targetWalk ? null : this.insideSet();
      if (lb !== null) { this.inSetAt = lb; f.trip('inset'); return; }
      this.sampleProgress(action);
      const quiet = this.deps.now() - this.progressAt;
      if (Number.isFinite(this.limits.progressMs) && quiet >= this.limits.progressMs) {
        this.stallWhy = `step ${action.step + 1} of ${this.total ?? '?'} ${action.kind} made no progress for ${Math.round(quiet / 1000)} s`;
        f.trip('stalled');
        return;
      }
      cancelWatch = after(watch, PROGRESS_POLL_MS);
    };
    if (Number.isFinite(this.limits.progressMs) || this.arriveIn !== null) cancelWatch = after(watch, PROGRESS_POLL_MS);
    const box: { r: HostResult | null } = { r: null };
    try {
      const hostDone = Promise.resolve().then(() => this.invoke(action, ctl)).then((r) => { box.r = r; }, (e: unknown) => {
        box.r = { result: 'refused', message: `host error: ${e instanceof Error ? e.message : String(e)}` };
      });
      await Promise.race([hostDone, stopped]);
      // A trip that is over (cancelled, or the route cleared: arrival) need not wait for the host: halt() runs as it ends.
      const over = f.why === 'cancelled' || f.why === 'inset' || this.cancelled || (f.why === 'superseded' && (this.deps.store.state.kind === 'cleared' || this.deps.store.state.kind === 'disabled'));
      if (box.r === null && !over) {
        // Told to stop (route moved on, deadline) while the host was still going: give it a moment to wind down.
        let cancelGrace: () => void = () => {};
        await Promise.race([hostDone, new Promise<void>((resolve) => { cancelGrace = after(resolve, ABORT_GRACE_MS); })]);
        cancelGrace();
      }
    } finally {
      cancelDeadline();
      cancelWatch();
      this.inflight = null;
    }
    if (f.why === 'cancelled' || this.cancelled) return 'cancelled';
    if (f.why === 'inset') return 'inset';
    if (f.why === 'superseded') return 'superseded';
    if (f.why === 'stalled') return 'stalled';
    if (f.why === 'timeout') return { result: 'timeout', message: `step ${action.step + 1} ran past its time` };
    return box.r ?? { result: 'refused', message: 'no answer' };
  }

  /** One progress sample while `action` runs: see the header for what grants a fresh window (monotone moves only). */
  private sampleProgress(action: Exclude<FollowAction, { kind: 'wait' | 'done' | 'failed' }>): void {
    const at = this.deps.host.position();
    if (at === null) return;
    const me = { ...at }; // a copy: a host may hand out one mutable object
    const goalM = 'point' in action ? distanceTo(me, action.point) : null;
    const prev = this.lastPos;
    this.lastPos = me;
    if (prev === null || this.anchorPos === null) {
      this.anchorPos = me; // where the step began, as far as the sampler knows
      this.bestGoalM = goalM;
      this.farthestM = 0;
      return;
    }
    if (Math.hypot(me.x - prev.x, me.y - prev.y, me.z - prev.z) >= PROGRESS_JUMP_M) {
      this.anchorPos = me;
      this.bestGoalM = goalM;
      this.farthestM = 0;
      this.progressAt = this.deps.now();
      return;
    }
    let progressed = false;
    if (goalM !== null) {
      if (this.bestGoalM === null) this.bestGoalM = goalM;
      else if (goalM <= this.bestGoalM - PROGRESS_MIN_M) { this.bestGoalM = goalM; progressed = true; }
    }
    if (action.kind !== 'walk') {
      const far = Math.hypot(me.x - this.anchorPos.x, me.y - this.anchorPos.y, me.z - this.anchorPos.z);
      if (far >= this.farthestM + PROGRESS_MIN_M) { this.farthestM = far; progressed = true; }
    }
    if (progressed) this.progressAt = this.deps.now();
  }

  private invoke(action: Exclude<FollowAction, { kind: 'wait' | 'done' | 'failed' }>, ctl: ActionControl): Promise<HostResult> {
    const { host } = this.deps;
    switch (action.kind) {
      case 'walk': return host.walk(action, ctl);
      case 'usePortal': return host.usePortal(action, ctl);
      case 'talk': return host.talk(action, ctl);
      case 'recall': return host.recall(action, ctl);
      case 'useGem': return host.useGem(action, ctl);
    }
  }

  private timeoutFor(action: Exclude<FollowAction, { kind: 'wait' | 'done' | 'failed' }>): number {
    const L = this.limits;
    if (action.kind === 'walk') {
      const d = action.distanceM ?? 0;
      const base = Math.min(L.walkMaxMs, L.walkBaseMs + d * L.walkPerMeterMs);
      // The indoor allowance is for a portal hop: no more of it than the caller's trip will still have after the walk's own time.
      const tripLeft = this.tripEndsAt === null ? Number.POSITIVE_INFINITY : this.tripEndsAt - this.deps.now();
      return base + (action.indoor ? Math.min(L.walkIndoorExtraMs, Math.max(0, tripLeft - base)) : 0);
    }
    return L.jumpStepMs;
  }

  /** Resolves on the next store change, a cancel, or after `ms`. */
  private waitChange(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let cancelTimer: () => void = () => {};
      const done = (): void => { cancelTimer(); this.wake = null; resolve(); };
      this.wake = done;
      cancelTimer = this.deps.after(done, ms);
    });
  }
}
