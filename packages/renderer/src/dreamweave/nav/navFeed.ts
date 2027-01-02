/**
 * Nav-to feed: the host of the trip watch (navWatch.ts), between the wire (navWire.ts) and the store (navStore.ts). The server
 * answers one request with one route and nothing more; the watch is the only judge of the trip. Pure apart from the injected
 * `send`, `log`, clock and timers.
 *
 *  - subscribeNav(): sends Subscribe once per session (the on/off check); reset() re-arms it.
 *  - onConnectionEvent(): a 'direct' message with the NavRoute opcode is parsed and given to the watch, which takes only the
 *    answer it is waiting for. A parse error keeps the state and is logged once per session. 'disconnected' ends the session.
 *  - startNav sends the request the watch asks for (false for a bad indicator, a repeat press while the same one is awaited, or a
 *    failed send). stopNav is local: nothing goes out.
 *  - startGuide is startNav for a kill task (op 3, indicator 6): no pin is read for it, and the watch's re-asks name the task.
 *  - An Auto Play trip (startNav `autoPlay`, or takeOver) ends by its own walk: walkArrived and portalRefused are the follower's words.
 *  - landing / pinsChanged / trackerChanged: what the watch judges the trip by (wireNav.ts connects them).
 *  - While a trip is held the feed looks every POLL_MS at where the player is (`sample`) and at the watch's next deadline.
 *    A look that changes nothing allocates and publishes nothing.
 *  - A Cleared note ("You have arrived.") expires CLEARED_NOTE_MS after it appeared: the store goes back to empty.
 */
import { KILL_TASK_NAV_INDICATOR, NAV_ROUTE, NavOp, buildNavRequestMessage, isSendableGuideId, parseNavRoute } from './navWire.js';
import {
  NOTE_TARGET_GONE, initialWatchState, positionMatters, watchDeadline, watchStep,
  type WatchInput, type WatchPin, type WatchPos, type WatchRequest, type WatchResult, type WatchState,
} from './navWatch.js';
import type { NavState, NavStore } from './navStore.js';
import { trackBends } from './navBends.js';
import { LANDBLOCK_M } from './navFollow.js';

export interface NavFeedDeps {
  store: NavStore;
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  /** Milliseconds on any monotonic clock (default: performance.now). */
  now?: () => number;
  /** Schedules `fn` after `ms` and returns the cancel (default: setTimeout). */
  after?: (fn: () => void, ms: number) => () => void;
  /** Calls `fn` every `ms` and returns the cancel (default: setInterval). */
  every?: (fn: () => void, ms: number) => () => void;
  /** Writes where the player is into `out`; false while the player is not in the world (portal space, a teleport in flight). */
  sample?: (out: WatchPos) => boolean;
  /** The outdoor ground height at a world point, or null while not loaded: the height of a walk's bend (navBends.ts). */
  groundAt?: (x: number, y: number) => number | null;
  /** The trip pin of an indicator: null when it is not there, undefined when not known yet. */
  pinFor?: (indicator: number) => WatchPin | null | undefined;
  /** Shows a line in chat: only for a notice no panel row is left to carry. */
  say?: (text: string) => void;
}

/** A Start with no route or refusal for this long is given up by Directions (questDirections.ts). */
export const START_WAIT_MS = 5000;
/** A Cleared note is shown this long. */
export const CLEARED_NOTE_MS = 8000;
/** How often a held trip looks at the player and the clock: four looks as a runner crosses the 10 m arrival circle. */
export const POLL_MS = 250;

const defaultAfter = (fn: () => void, ms: number): (() => void) => { const t = setTimeout(fn, ms); return () => { clearTimeout(t); }; };
const defaultEvery = (fn: () => void, ms: number): (() => void) => { const t = setInterval(fn, ms); return () => { clearInterval(t); }; };

const SESSION_END_EVENTS = new Set(['disconnected']);

/** One request the feed was asked to send (a playtest's travel trace reads these, so a stop nobody expected names who asked). */
export interface NavSendEvent {
  op: 'subscribe' | 'start' | 'stop';
  /** The caller's tag (`travel`, `questDirections`, ...); `watch:<reason>` for the watch's own asks; `unknown` for none. */
  from: string;
  /** The indicator a Start asked for; null for the other requests. */
  indicator: number | null;
  /** Whether a request went out; false: nothing went out (`why`). */
  sent: boolean;
  /** `local`: a stop, which is the client's own business now. */
  why?: 'bad-indicator' | 'debounced' | 'send-failed' | 'local';
}

export class NavFeed {
  private subscribed = false;
  private errorLogged = false;
  private watch: WatchState = initialWatchState();
  /** The last sampled place, reused so that looking costs nothing. */
  private readonly me: WatchPos = { cell: 0, x: 0, y: 0, z: 0 };
  private meKnown = false;
  /** The server has echoed a request id: it is the one that answers once and no longer chats about a trip. */
  private echoesIds = false;
  private cancelPoll: (() => void) | null = null;
  private cancelNote: (() => void) | null = null;
  /** Called after every subscribe, start and stop request, sent or not. Left null in a player build; the agent TEST build's travel trace sets it. */
  onSend: ((e: NavSendEvent) => void) | null = null;

  constructor(private readonly deps: NavFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeNav(): boolean {
    if (this.subscribed) return false;
    const sent = this.trySend(buildNavRequestMessage(NavOp.Subscribe), 'subscribe');
    this.report({ op: 'subscribe', from: 'session', indicator: null, sent, ...(sent ? {} : { why: 'send-failed' as const }) });
    if (!sent) return false;
    this.subscribed = true;
    return true;
  }

  /** Whether a Start went out. `autoPlay`: a follower walks this trip and says when it has arrived. */
  startNav(indicator: number, from = 'unknown', autoPlay = false, testTarget = false): boolean {
    if (!Number.isInteger(indicator) || indicator < 0 || indicator > 5) { this.report({ op: 'start', from, indicator, sent: false, why: 'bad-indicator' }); return false; }
    const pin = this.deps.pinFor?.(indicator);
    return this.ask(indicator, from, { type: 'start', indicator, autoPlay, testTarget, ...(pin !== undefined ? { pin } : {}), now: this.now() });
  }

  /** Whether a StartGuide went out: the route to one kill task's next NPC. False for an id the wire cannot carry. */
  startGuide(guideId: string, from = 'unknown'): boolean {
    const indicator = KILL_TASK_NAV_INDICATOR;
    if (!isSendableGuideId(guideId)) { this.report({ op: 'start', from, indicator, sent: false, why: 'bad-indicator' }); return false; }
    return this.ask(indicator, from, { type: 'start', indicator, guideId, autoPlay: false, now: this.now() });
  }

  private ask(indicator: number, from: string, input: WatchInput): boolean {
    const r = watchStep(this.watch, input);
    // A repeat press sends nothing, but the trip it joins takes the caller's way of arriving.
    if (!r.send) { this.commit(r); this.report({ op: 'start', from, indicator, sent: false, why: 'debounced' }); return false; }
    const sent = this.sendRequest(r.send);
    this.report({ op: 'start', from, indicator, sent, ...(sent ? {} : { why: 'send-failed' as const }) });
    // Nothing went out: nothing is kept.
    if (!sent) return false;
    this.commit(r);
    return true;
  }

  /** Drops the trip. Nothing is sent: the server holds no route. */
  stopNav(from = 'unknown'): boolean {
    this.report({ op: 'stop', from, indicator: null, sent: false, why: 'local' });
    this.dispatch({ type: 'stop', now: this.now() });
    return true;
  }

  /** The held route is a follower's from now on: it arrives by the follower's walk, not by where the player stands. */
  takeOver(): void {
    if (this.watch.trip) this.dispatch({ type: 'autoPlay', on: true, now: this.now() });
  }

  /** The follower's final walk succeeded. */
  walkArrived(): void {
    this.dispatch({ type: 'walkArrived', now: this.now() });
  }

  /** The follower's portal would not take. True: a new route was already asked for because of it, so the step has failed. */
  portalRefused(): boolean {
    return this.dispatch({ type: 'portalRefused', now: this.now() }).stepFailed;
  }

  /** The server's teleport message: its own full cell id and landblock-local point. */
  landing(cell: number, x: number, y: number, z: number): void {
    const from = this.meKnown ? { ...this.me } : null;
    // Until it is seen again the player is at the landing: a second teleport is measured from there.
    this.me.cell = cell >>> 0; this.me.x = x; this.me.y = y; this.me.z = z;
    this.meKnown = true;
    this.dispatch({ type: 'landing', at: { ...this.me }, from, now: this.now() });
  }

  /** A pin feed or the quest tracker changed: the trip's pin may have. `questMovedOn`: the tracked quest is on another step. */
  pinsChanged(questMovedOn = false): void {
    const t = this.watch.trip;
    if (!t || t.guideId !== undefined) return;
    const pin = this.deps.pinFor?.(t.indicator);
    if (pin === undefined) return;
    this.look();
    this.dispatch({ type: 'pin', indicator: t.indicator, pin, ...(questMovedOn && t.indicator === 0 ? { movedOn: true } : {}), ...(this.meKnown ? { me: { ...this.me } } : {}), now: this.now() });
  }

  /** The quest tracker's message changed. */
  trackerChanged(): void {
    if (this.watch.trip) this.dispatch({ type: 'tracker', now: this.now() });
  }

  /** Feed every connection event here; returns whether it was a nav route message. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (SESSION_END_EVENTS.has(e.type)) { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== NAV_ROUTE) return false;
    if (!this.subscribed) return true; // a message we did not ask for (or from before a reset) is ignored
    const r = parseNavRoute(m.payload as Uint8Array);
    if (!r.ok) {
      if (!this.errorLogged) {
        this.errorLogged = true;
        this.deps.log(`nav: route message ignored (${r.error.reason}: ${r.error.detail})`);
      }
      return true;
    }
    if (r.msg.requestId !== 0) this.echoesIds = true;
    // Positions are fed only when they matter, so the watch may hold an old one: a route is judged from where the player is now.
    this.look();
    this.dispatch({ type: 'answer', msg: r.msg, requestId: r.msg.requestId, ...(this.meKnown ? { me: { ...this.me } } : {}), now: this.now() });
    return true;
  }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.echoesIds = false;
    this.meKnown = false;
    this.watch = watchStep(this.watch, { type: 'reset', now: this.now() }).state;
    this.cancelPoll?.();
    this.cancelPoll = null;
    this.cancelNote?.();
    this.cancelNote = null;
    this.deps.store.clear();
  }

  private now(): number { return this.deps.now ? this.deps.now() : performance.now(); }

  /** Refreshes the sampled place, if the player is in the world. */
  private look(): boolean {
    if (!this.deps.sample?.(this.me)) return false;
    this.meKnown = true;
    return true;
  }

  /**
   * Moves the current leg's bends on from the sampled place (navBends.ts): only what is drawn, never an input to the watch. Only
   * from an outdoor cell: a dungeon's coordinates mean nothing on the map. True when the marker or the map legs changed.
   */
  private followBends(route: NavState): boolean {
    const me = this.me;
    if (!this.meKnown || (me.cell & 0xffff) >= 0x100) return false;
    return trackBends(route, ((me.cell >>> 24) & 0xff) * LANDBLOCK_M + me.x, ((me.cell >>> 16) & 0xff) * LANDBLOCK_M + me.y, me.z, this.deps.groundAt);
  }

  private judgePosition(): void {
    if (!positionMatters(this.watch, this.me)) return;
    this.dispatch({ type: 'position', at: { ...this.me }, now: this.now() });
  }

  private readonly poll = (): void => {
    if (this.look()) {
      if (this.followBends(this.deps.store.state)) this.deps.store.touch();
      this.judgePosition();
    }
    const at = watchDeadline(this.watch);
    if (at !== null && this.now() >= at) this.dispatch({ type: 'tick', now: this.now() });
  };

  private dispatch(input: WatchInput): WatchResult {
    const trip = this.watch.trip;
    const r = watchStep(this.watch, input);
    if (r.send) {
      const sent = this.sendRequest(r.send);
      this.report({ op: 'start', from: `watch:${r.send.reason}`, indicator: r.send.indicator, sent, ...(sent ? {} : { why: 'send-failed' as const }) });
    }
    this.commit(r);
    // A vanished player pin takes its panel row with it, so the note has nowhere to show. An old server says it in chat itself.
    if (r.note === NOTE_TARGET_GONE && trip && trip.indicator > 0 && trip.guideId === undefined && this.echoesIds) this.deps.say?.(r.note);
    return r;
  }

  private commit(r: WatchResult): void {
    const was = this.watch.route;
    this.watch = r.state;
    if (r.state.trip && !this.cancelPoll) this.cancelPoll = (this.deps.every ?? defaultEvery)(this.poll, POLL_MS);
    // A trip still in portal space has nothing to look for once it is over.
    if (!r.state.trip && this.cancelPoll) { this.cancelPoll(); this.cancelPoll = null; }
    // Publish only what the watch changed: a note that expired out of the store must not come back.
    if (r.state.route === was) return;
    this.followBends(r.state.route); // before it is published, so its readers see the right bend at once
    const held = this.deps.store.state;
    this.deps.store.take(r.state.route);
    if (this.deps.store.state === held) return;
    this.cancelNote?.();
    this.cancelNote = null;
    this.scheduleNoteExpiry();
  }

  /** Drops the Cleared state just published after CLEARED_NOTE_MS, unless something replaced it first. */
  private scheduleNoteExpiry(): void {
    const held = this.deps.store.state;
    if (held.kind !== 'cleared') return;
    this.cancelNote = (this.deps.after ?? defaultAfter)(() => {
      this.cancelNote = null;
      if (this.deps.store.state === held) this.deps.store.clear();
    }, CLEARED_NOTE_MS);
  }

  private sendRequest(q: WatchRequest): boolean {
    const op = q.guideId === undefined ? NavOp.Start : NavOp.StartGuide;
    return this.trySend(buildNavRequestMessage(op, q.indicator, q.requestId, q.guideId), 'start');
  }

  private report(e: NavSendEvent): void {
    try { this.onSend?.(e); } catch { /* a trace must never break a request */ }
  }

  private trySend(bytes: Uint8Array, what: string): boolean {
    try {
      this.deps.send(bytes);
      return true;
    } catch (err) {
      this.deps.log(`nav: ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
