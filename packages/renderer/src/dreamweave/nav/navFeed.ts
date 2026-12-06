/**
 * Nav-to feed: the session glue between the wire (navWire.ts) and the store (navStore.ts). Pure apart from the injected
 * `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeNav(): sends Subscribe once per session; reset() re-arms it (a disconnect or a teardown).
 *  - onConnectionEvent(): a 'direct' message with the NavRoute opcode is parsed and applied. A parse error keeps the
 *    state and is logged once per session. Only 'disconnected' ends the session.
 *  - startNav / stopNav: build and send one request. The client keeps no optimistic route; the server answers.
 *    A second Start for the indicator already awaiting an answer is dropped (double click).
 */
import { NAV_ROUTE, NavOp, buildNavRequestMessage, parseNavRoute } from './navWire.js';
import type { NavStore } from './navStore.js';

export interface NavFeedDeps {
  store: NavStore;
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

const SESSION_END_EVENTS = new Set(['disconnected']);

export class NavFeed {
  private subscribed = false;
  private errorLogged = false;
  /** The indicator whose Start has gone out and has not been answered yet; null when none. */
  private startInFlight: number | null = null;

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
    if (this.startInFlight === indicator) return false;
    if (!this.trySend(buildNavRequestMessage(NavOp.Start, indicator), 'start')) return false;
    this.startInFlight = indicator;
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
    // Any answer about the indicator ends the wait; Pending is the server acknowledging it, not the answer.
    if (msg.kind === 'disabled' || (msg.kind !== 'pending' && msg.indicator === this.startInFlight)) this.startInFlight = null;
    this.deps.store.apply(msg);
    return true;
  }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.startInFlight = null;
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
