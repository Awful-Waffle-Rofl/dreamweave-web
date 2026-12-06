/**
 * DreamWeave quest tracker feed: the session glue between the wire (questTracker.ts) and the store
 * (questTrackerStore.ts). Pure apart from the injected `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeOnce(): sends QuestTrackerSubscribe (opcode + buildSubscribe(2), the highest version this client parses) once per session; reset() re-arms it
 *    (a disconnect or a teardown), so a reconnect or a relog subscribes again.
 *  - onConnectionEvent(): feed it messages IN SESSION ORDER; a generic 'message' event with the 0x4457000D opcode is
 *    parsed and applied. A parse error keeps the state and is logged once per session. A disconnect resets.
 *  - track / untrack / random / log: Requests. The server drops a Request from an unsubscribed session and rate limits
 *    to 8 per rolling 2 s, so each helper returns false (and sends nothing) before the Subscribe has gone out, and
 *    when the request would be the 9th inside 2 s.
 *  - wireQuestTrackerSession(): the main.ts call sites (login complete, teardown, events) behind the edition gate.
 */
import {
  OP_DONE, OP_LIST, OP_LOG, OP_MARK_STEP, OP_RANDOM, OP_TRACK, OP_UNMARK_STEP, OP_UNTRACK, QUEST_TRACKER_REQUEST, QUEST_TRACKER_SUBSCRIBE, QUEST_TRACKER_UPDATE, QUEST_TRACKER_VERSION, QUEST_TRACKER_WIRE_VERSION,
  buildRequest, buildSubscribe, parseQuestTrackerUpdate, type LogEntry, type QuestTrackerOp,
} from './questTracker.js';
import { buildOpcodeMessage } from './feedMessage.js';
import type { QuestTrackerStore } from './questTrackerStore.js';

export interface QuestTrackerFeedDeps {
  store: QuestTrackerStore;
  /** Sends one whole game message (opcode included). Throwing leaves the feed unsubscribed / the request unsent. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  /** The local clock in ms, for the request limiter. Defaults to Date.now. */
  nowMs?: () => number;
}

/** The server drops a Request over 8 per rolling 2 s without an answer, so the client holds the same line. */
export const REQUEST_LIMIT = 8;
export const REQUEST_WINDOW_MS = 2000;

/** The full C2S Subscribe message: u32 opcode, then the 8-byte body. */
export function buildSubscribeMessage(version = QUEST_TRACKER_VERSION): Uint8Array {
  return buildOpcodeMessage(QUEST_TRACKER_SUBSCRIBE, buildSubscribe(version));
}

/** The full C2S Request message: u32 opcode, then the request body. */
export function buildRequestMessage(op: QuestTrackerOp, page = 0, questId = ''): Uint8Array {
  return buildOpcodeMessage(QUEST_TRACKER_REQUEST, buildRequest(op, page, questId));
}

// Only 'disconnected': serverTimeout and error are transient (the session carries on after a stall).
const SESSION_END_EVENTS = new Set(['disconnected']);

export class QuestTrackerFeed {
  private subscribed = false;
  private errorLogged = false;
  private readonly sentAt: number[] = [];
  /** An in-flight requestList: 'v2' waits for the single op 8 reply; a paged assembly holds the pages so far. */
  private listing: { mode: 'v2' } | { mode: 'paged'; next: number; entries: LogEntry[] } | null = null;

  constructor(private readonly deps: QuestTrackerFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeOnce(): boolean {
    if (this.subscribed) return false;
    try {
      this.deps.send(buildSubscribeMessage(QUEST_TRACKER_WIRE_VERSION));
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
    if (r.ok) {
      this.deps.store.apply(r.msg);
      if (r.msg.kind === 'log') this.onLogReply(r.msg.page, r.msg.pages, r.msg.entries);
    } else if (!this.errorLogged) {
      this.errorLogged = true;
      this.deps.log(`quest tracker: update ignored (${r.error.reason}: ${r.error.detail})`);
    }
    return true;
  }

  /** Track a quest by guide id (or a title prefix). The reply is a Tracker update. */
  track(questId: string): boolean { return this.request(OP_TRACK, 0, questId); }
  /** Stop tracking the primary quest. The reply is a Tracker update. */
  untrack(): boolean { return this.request(OP_UNTRACK, 0, ''); }
  /** Finish the tracked guide by hand (op 5). Only while the quest's ManualFinish flag is set. The reply is a Tracker update. */
  done(): boolean { return this.request(OP_DONE, 0, ''); }
  /** Mark one step done by hand (op 6; `stepIndex` is the zero-based step). Only for a step whose Markable flag is set. The reply is a Tracker update. */
  markStep(stepIndex: number, questId: string): boolean { return this.request(OP_MARK_STEP, stepIndex, questId); }
  /** Take the player's mark off one step (op 7). Only for a step whose Marked flag is set. The reply is a Tracker update. */
  unmarkStep(stepIndex: number, questId: string): boolean { return this.request(OP_UNMARK_STEP, stepIndex, questId); }
  /** Ask the server to pick a quest. The reply is a Tracker update. */
  random(): boolean { return this.request(OP_RANDOM, 0, ''); }
  /** Ask for a zero-based page of the quest log. The reply is a Log update. */
  log(page = 0): boolean { return this.request(OP_LOG, page, ''); }

  /**
   * Asks for the WHOLE quest log; the result lands in `store.fullLog`. Sends op 8 only when the last header was version 2
   * (an old server drops op 8); otherwise it walks the paged op 4 requests, asking for the next page as each one arrives,
   * and assembles them. Returns whether the first request went out. A paged walk the rate limiter cuts short is
   * abandoned (fullLog keeps its previous value), and the next requestList starts over.
   */
  requestList(): boolean {
    const v2 = this.deps.store.wireVersion === 2;
    const sent = v2 ? this.request(OP_LIST, 0, '') : this.request(OP_LOG, 0, '');
    this.listing = sent ? (v2 ? { mode: 'v2' } : { mode: 'paged', next: 0, entries: [] }) : null;
    return sent;
  }

  private onLogReply(page: number, pages: number, entries: LogEntry[]): void {
    const l = this.listing;
    if (!l) return;
    if (l.mode === 'v2') {
      this.listing = null;
      this.deps.store.setFullLog(entries);
      return;
    }
    if (page !== l.next) return; // a stray page (the panel's own paging): not part of this walk
    l.entries.push(...entries);
    l.next = page + 1;
    if (l.next >= pages) {
      this.listing = null;
      this.deps.store.setFullLog(l.entries);
    } else if (!this.request(OP_LOG, l.next, '')) {
      this.listing = null;
    }
  }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.sentAt.length = 0;
    this.listing = null;
    this.deps.store.clear();
  }

  private request(op: QuestTrackerOp, page: number, questId: string): boolean {
    if (!this.subscribed) return false;
    const now = (this.deps.nowMs ?? Date.now)();
    while (this.sentAt.length > 0 && now - this.sentAt[0] >= REQUEST_WINDOW_MS) this.sentAt.shift();
    if (this.sentAt.length >= REQUEST_LIMIT) return false;
    try {
      this.deps.send(buildRequestMessage(op, page, questId));
    } catch (e) {
      this.deps.log(`quest tracker: request ${op} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.sentAt.push(now);
    return true;
  }
}

export interface QuestTrackerSession {
  onLoginComplete(): void;
  /** The world session ended (teardown). */
  onTeardown(): void;
  /** Every connection event, in session order. */
  onEvent(e: { type: string; data?: unknown }): void;
}

/** The session call sites main.ts needs, behind the DreamWeave gate: with `enabled()` false nothing is ever sent. */
export function wireQuestTrackerSession(feed: QuestTrackerFeed, enabled: () => boolean): QuestTrackerSession {
  return {
    onLoginComplete: () => { if (enabled()) feed.subscribeOnce(); },
    onTeardown: () => { if (enabled()) feed.reset(); },
    onEvent: (e) => { if (enabled()) feed.onConnectionEvent(e); },
  };
}
