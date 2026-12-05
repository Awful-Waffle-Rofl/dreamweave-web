/**
 * DreamWeave quest tracker feed: the session glue between the wire (questTracker.ts) and the store
 * (questTrackerStore.ts). Pure apart from the injected `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeOnce(): sends QuestTrackerSubscribe (opcode + buildSubscribe(1)) once per session; reset() re-arms it
 *    (a disconnect or a teardown), so a reconnect or a relog subscribes again.
 *  - onConnectionEvent(): feed it messages IN SESSION ORDER; a generic 'message' event with the 0x4457000D opcode is
 *    parsed and applied. A parse error keeps the state and is logged once per session. A disconnect resets.
 *  - track / untrack / random / log: Requests. The server drops a Request from an unsubscribed session and rate limits
 *    to 8 per rolling 2 s, so each helper returns false (and sends nothing) before the Subscribe has gone out.
 */
import {
  OP_LOG, OP_RANDOM, OP_TRACK, OP_UNTRACK, QUEST_TRACKER_REQUEST, QUEST_TRACKER_SUBSCRIBE, QUEST_TRACKER_UPDATE, QUEST_TRACKER_VERSION,
  buildRequest, buildSubscribe, parseQuestTrackerUpdate, type QuestTrackerOp,
} from './questTracker.js';
import type { QuestTrackerStore } from './questTrackerStore.js';

export interface QuestTrackerFeedDeps {
  store: QuestTrackerStore;
  /** Sends one whole game message (opcode included). Throwing leaves the feed unsubscribed / the request unsent. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

const withOpcode = (opcode: number, body: Uint8Array): Uint8Array => {
  const b = new Uint8Array(4 + body.length);
  new DataView(b.buffer).setUint32(0, opcode, true);
  b.set(body, 4);
  return b;
};

/** The full C2S Subscribe message: u32 opcode, then the 8-byte body. */
export function buildSubscribeMessage(version = QUEST_TRACKER_VERSION): Uint8Array {
  return withOpcode(QUEST_TRACKER_SUBSCRIBE, buildSubscribe(version));
}

/** The full C2S Request message: u32 opcode, then the request body. */
export function buildRequestMessage(op: QuestTrackerOp, page = 0, questId = ''): Uint8Array {
  return withOpcode(QUEST_TRACKER_REQUEST, buildRequest(op, page, questId));
}

// Only 'disconnected': serverTimeout and error are transient (the session carries on after a stall).
const SESSION_END_EVENTS = new Set(['disconnected']);

export class QuestTrackerFeed {
  private subscribed = false;
  private errorLogged = false;

  constructor(private readonly deps: QuestTrackerFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeOnce(): boolean {
    if (this.subscribed) return false;
    try {
      this.deps.send(buildSubscribeMessage());
    } catch (e) {
      this.deps.log(`quest tracker: subscribe failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.subscribed = true;
    return true;
  }

  /** Feed every connection event here; returns whether it was a quest tracker update. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (SESSION_END_EVENTS.has(e.type)) { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== QUEST_TRACKER_UPDATE) return false;
    if (!this.subscribed) return true; // an update we did not ask for (or from before a reset) is ignored
    const r = parseQuestTrackerUpdate(m.payload as Uint8Array);
    if (r.ok) this.deps.store.apply(r.msg);
    else if (!this.errorLogged) {
      this.errorLogged = true;
      this.deps.log(`quest tracker: update ignored (${r.error.reason}: ${r.error.detail})`);
    }
    return true;
  }

  /** Track a quest by guide id (or a title prefix). The reply is a Tracker update. */
  track(questId: string): boolean { return this.request(OP_TRACK, 0, questId); }
  /** Stop tracking the primary quest. The reply is a Tracker update. */
  untrack(): boolean { return this.request(OP_UNTRACK, 0, ''); }
  /** Ask the server to pick a quest. The reply is a Tracker update. */
  random(): boolean { return this.request(OP_RANDOM, 0, ''); }
  /** Ask for a zero-based page of the quest log. The reply is a Log update. */
  log(page = 0): boolean { return this.request(OP_LOG, page, ''); }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.deps.store.clear();
  }

  private request(op: QuestTrackerOp, page: number, questId: string): boolean {
    if (!this.subscribed) return false;
    try {
      this.deps.send(buildRequestMessage(op, page, questId));
    } catch (e) {
      this.deps.log(`quest tracker: request ${op} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    return true;
  }
}
