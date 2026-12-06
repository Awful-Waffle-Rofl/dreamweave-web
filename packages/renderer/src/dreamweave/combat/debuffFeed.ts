/**
 * DreamWeave debuff feed: the session glue between the wire (debuffWire.ts) and the store (debuffStore.ts).
 * Mirrors quests/questStatusFeed.ts. Pure apart from the injected `send`, `log` and `now`.
 *
 *  - subscribeOnce(): sends DebuffSubscribe once per session; reset() re-arms it.
 *  - onConnectionEvent(): feed it messages IN SESSION ORDER; a 'direct' message with the 0x44570013 opcode is parsed
 *    and applied. A parse error keeps the state and is logged once per session. A disconnect resets.
 *  - forgetObject(): DeleteObject drops the guid.
 */
import { DEBUFF_UPDATE, buildDebuffSubscribeMessage, parseDebuffUpdate } from './debuffWire.js';
import type { DebuffStore } from './debuffStore.js';

export interface DebuffFeedDeps {
  store: DebuffStore;
  /** Sends one whole game message (opcode included). Throwing leaves the feed unsubscribed. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  now: () => number;
}

// Only 'disconnected': serverTimeout and error are transient (the session carries on after a stall).
const SESSION_END_EVENTS = new Set(['disconnected']);

export class DebuffFeed {
  private subscribed = false;
  private errorLogged = false;

  constructor(private readonly deps: DebuffFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeOnce(): boolean {
    if (this.subscribed) return false;
    try {
      this.deps.send(buildDebuffSubscribeMessage());
    } catch (e) {
      this.deps.log(`debuff feed: subscribe failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.subscribed = true;
    return true;
  }

  /** Feed every connection event here; returns whether it was a debuff update. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (SESSION_END_EVENTS.has(e.type)) { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== DEBUFF_UPDATE) return false;
    if (!this.subscribed) return true; // an update we did not ask for (or from before a reset) is ignored
    const r = parseDebuffUpdate(m.payload as Uint8Array);
    if (r.ok) this.deps.store.apply(r.msg, this.deps.now());
    else if (!this.errorLogged) {
      this.errorLogged = true;
      this.deps.log(`debuff feed: update ignored (${r.error.reason}: ${r.error.detail})`);
    }
    return true;
  }

  /** DeleteObject. */
  forgetObject(guid: number): void { this.deps.store.forget(guid); }

  /** The session ended: clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.deps.store.clear();
  }
}
