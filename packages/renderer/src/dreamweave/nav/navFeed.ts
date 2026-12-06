/**
 * Nav-to feed: the session glue between the wire (navWire.ts) and the store (navStore.ts). Pure apart from the injected
 * `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeNav(): sends Subscribe once per session; reset() re-arms it (a disconnect or a teardown).
 *  - onConnectionEvent(): a 'direct' message with the NavRoute opcode is parsed and applied. A parse error keeps the
 *    state and is logged once per session. Only 'disconnected' ends the session.
 *  - startNav / stopNav: build and send one request. The client keeps no optimistic route; the server answers.
 *    A second Start for the indicator already awaiting an answer is dropped (double click). Any route message for another indicator, or any answer,
 *    ends that wait (the server handles one route at a time), and so does START_WAIT_MS without an answer: a Start the server's rate
 *    gate dropped must not wedge the button.
 *  - A Cleared note ("You have arrived.") expires CLEARED_NOTE_MS after it arrived: the store goes back to empty.
 */
import { NAV_ROUTE, NavOp, buildNavRequestMessage, parseNavRoute } from './navWire.js';
import type { NavStore } from './navStore.js';

export interface NavFeedDeps {
  store: NavStore;
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  /** Milliseconds on any monotonic clock (default: performance.now). */
  now?: () => number;
  /** Schedules `fn` after `ms` and returns the cancel (default: setTimeout). */
  after?: (fn: () => void, ms: number) => () => void;
}

/** A Start with no answer for this long is forgotten, so the same indicator can be started again. */
export const START_WAIT_MS = 5000;
/** A Cleared note is shown this long. */
export const CLEARED_NOTE_MS = 8000;

const defaultAfter = (fn: () => void, ms: number): (() => void) => { const t = setTimeout(fn, ms); return () => { clearTimeout(t); }; };

const SESSION_END_EVENTS = new Set(['disconnected']);

export class NavFeed {
  private subscribed = false;
  private errorLogged = false;
  /** The indicator whose Start has gone out and has not been answered yet; null when none. */
  private startInFlight: number | null = null;
  private startSentAt = 0;
  private cancelNote: (() => void) | null = null;

  constructor(private readonly deps: NavFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeNav(): boolean {
    if (this.subscribed) return false;
    if (!this.trySend(buildNavRequestMessage(NavOp.Subscribe), 'subscribe')) return false;
    this.subscribed = true;
    return true;
  }

  /** Whether a Start went out (false for a bad indicator, a debounced repeat, or a send failure). */
  startNav(indicator: number): boolean {
    if (!Number.isInteger(indicator) || indicator < 0 || indicator > 5) return false;
    const now = this.now();
    if (this.startInFlight === indicator && now - this.startSentAt < START_WAIT_MS) return false;
    if (!this.trySend(buildNavRequestMessage(NavOp.Start, indicator), 'start')) return false;
    this.startInFlight = indicator;
    this.startSentAt = now;
    return true;
  }

  /** Drops the route (the server answers Cleared, Stopped). */
  stopNav(): boolean {
    this.startInFlight = null;
    return this.trySend(buildNavRequestMessage(NavOp.Stop), 'stop');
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
    const msg = r.msg;
    // Any route message ends the wait, for any indicator: the server handles one route at a time, and a Start it dropped never gets its own answer.
    // The one exception is the server's Pending for the very indicator waited on: that is the acknowledgement, still not the answer.
    if (!(msg.kind === 'pending' && msg.indicator === this.startInFlight)) this.startInFlight = null;
    this.cancelNote?.();
    this.cancelNote = null;
    this.deps.store.apply(msg);
    if (msg.kind === 'cleared') this.scheduleNoteExpiry();
    return true;
  }

  private now(): number { return (this.deps.now ?? (() => performance.now()))(); }

  /** Drops the Cleared state just applied after CLEARED_NOTE_MS, unless something replaced it first. */
  private scheduleNoteExpiry(): void {
    const held = this.deps.store.state;
    if (held.kind !== 'cleared') return;
    this.cancelNote = (this.deps.after ?? defaultAfter)(() => {
      this.cancelNote = null;
      if (this.deps.store.state === held) this.deps.store.clear();
    }, CLEARED_NOTE_MS);
  }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.startInFlight = null;
    this.cancelNote?.();
    this.cancelNote = null;
    this.deps.store.clear();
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
