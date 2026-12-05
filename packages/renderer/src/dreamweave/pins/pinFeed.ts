/**
 * World pins feed: the session glue between the wire (pinWire.ts) and the store (pinStore.ts). Pure apart from the
 * injected `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeOnce(): sends PinSubscribe once per session; reset() re-arms it (a disconnect or a teardown).
 *  - onConnectionEvent(): a generic 'message' event of type 'direct' with the PinUpdate opcode is parsed and applied.
 *    A parse error keeps the state and is logged once per session. Only 'disconnected' ends the session.
 *  - request(): builds and sends one PinRequest. The client keeps no optimistic state; the server answers with a snapshot.
 */
import { PIN_UPDATE, buildPinRequestMessage, buildPinSubscribeMessage, parsePinUpdate, type PinRequestArgs } from './pinWire.js';
import type { PinStore } from './pinStore.js';

export interface PinFeedDeps {
  store: PinStore;
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

// Only 'disconnected': serverTimeout and error are transient (the session carries on after a stall).
const SESSION_END_EVENTS = new Set(['disconnected']);

export class PinFeed {
  private subscribed = false;
  private errorLogged = false;

  constructor(private readonly deps: PinFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeOnce(): boolean {
    if (this.subscribed) return false;
    try {
      this.deps.send(buildPinSubscribeMessage());
    } catch (e) {
      this.deps.log(`pins: subscribe failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.subscribed = true;
    return true;
  }

  /** Feed every connection event here; returns whether it was a pin update. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (SESSION_END_EVENTS.has(e.type)) { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== PIN_UPDATE) return false;
    if (!this.subscribed) return true; // an update we did not ask for (or from before a reset) is ignored
    const r = parsePinUpdate(m.payload as Uint8Array);
    if (r.ok) this.deps.store.apply(r.msg);
    else if (!this.errorLogged) {
      this.errorLogged = true;
      this.deps.log(`pins: update ignored (${r.error.reason}: ${r.error.detail})`);
    }
    return true;
  }

  /** Sends one PinRequest; a send failure is logged, never thrown. */
  request(req: PinRequestArgs): void {
    try {
      this.deps.send(buildPinRequestMessage(req));
    } catch (e) {
      this.deps.log(`pins: request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.deps.store.clear();
  }
}
