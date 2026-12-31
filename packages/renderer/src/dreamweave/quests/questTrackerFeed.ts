/**
 * DreamWeave quest tracker feed: the session glue between the wire (questTracker.ts) and the store
 * (questTrackerStore.ts). Pure apart from the injected `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeOnce(): sends QuestTrackerSubscribe (opcode + buildSubscribe(QUEST_TRACKER_WIRE_VERSION), the highest version this client parses) once per session; reset() re-arms it
 *    (a disconnect or a teardown), so a reconnect or a relog subscribes again.
 *  - onConnectionEvent(): feed it messages IN SESSION ORDER; a generic 'message' event with the 0x4457000D opcode is
 *    parsed and applied. A parse error keeps the state and is logged once per session. A disconnect resets.
 *  - track / untrack / random / log: Requests. The server drops a Request from an unsubscribed session and rate limits
 *    to 8 per rolling 2 s, so each helper returns false (and sends nothing) before the Subscribe has gone out, and
 *    when the request would be the 9th inside 2 s.
 *  - randomFiltered: op 11, only on a version 7 session (supportsRandomFiltered); same limiter.
 *  - wireQuestTrackerSession(): the main.ts call sites (login complete, teardown, events) behind the edition gate.
 */
import {
  OP_AMOUNTS, OP_CATALOG, OP_CHOOSE_PART, OP_DONE, OP_LIST, OP_LOG, OP_MARK_STEP, OP_RANDOM, OP_RANDOM_FILTERED, OP_STATUS, OP_TRACK, OP_UNMARK_STEP, OP_UNTRACK, QUEST_TRACKER_REQUEST, QUEST_TRACKER_SUBSCRIBE, QUEST_TRACKER_UPDATE, QUEST_TRACKER_VERSION, QUEST_TRACKER_WIRE_VERSION,
  buildHashRequest, buildRandomFilteredRequest, buildRequest, buildSubscribe, parseQuestTrackerUpdate, subStepPage, type LogEntry, type QuestTrackerOp,
} from './questTracker.js';
import { buildOpcodeMessage } from './feedMessage.js';
import type { QuestTrackerStore } from './questTrackerStore.js';
import type { KillTaskStore } from './killTaskStore.js';
import { QuestCatalogClient, webCryptoDigest, type Digest } from './questCatalog.js';
import { createCatalogCache, type CatalogCache } from './questCatalogCache.js';

export interface QuestTrackerFeedDeps {
  store: QuestTrackerStore;
  /** v8: where the kill task rows go. Without it they are dropped. */
  killTasks?: KillTaskStore;
  /** Sends one whole game message (opcode included). Throwing leaves the feed unsubscribed / the request unsent. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
  /** The local clock in ms, for the request limiter. Defaults to Date.now. */
  nowMs?: () => number;
  /** Schedules a one-shot callback and returns its canceller. Defaults to setTimeout; tests inject a fake. Used to resume a stalled paged list. */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Where the verified v3 catalog is kept between visits. Defaults to IndexedDB (memory when the page has none). */
  catalogCache?: CatalogCache;
  /** SHA-256 for the catalog hash check. Defaults to WebCrypto. */
  digest?: Digest;
}

/** A paged list walk the limiter cuts short waits for the window and tries again this many times before it gives up (still reported stalled). */
export const LIST_RETRY_LIMIT = 5;

/** The first wire version whose server reads the quest id on op 2. */
export const FINISHED_UNTRACK_WIRE_VERSION = 8;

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

interface PagedListing { mode: 'paged'; next: number; entries: LogEntry[]; retries: number }

export class QuestTrackerFeed {
  private subscribed = false;
  private errorLogged = false;
  private readonly sentAt: number[] = [];
  /** An in-flight requestList: 'v2' waits for the single op 8 reply; a paged assembly holds the pages so far. */
  private listing: { mode: 'v2' } | PagedListing | null = null;
  private cancelResume: (() => void) | null = null;
  /** The v3 catalog and status client (idle until the Quest List is opened on a version 3 session). */
  readonly catalog: QuestCatalogClient;

  constructor(private readonly deps: QuestTrackerFeedDeps) {
    this.catalog = new QuestCatalogClient({
      cache: deps.catalogCache ?? createCatalogCache(deps.log),
      digest: deps.digest ?? webCryptoDigest,
      nowMs: () => (deps.nowMs ?? Date.now)(),
      sendCatalogRequest: (hash) => this.requestHash(OP_CATALOG, hash),
      sendStatusRequest: (hash) => this.requestHash(OP_STATUS, hash),
      sendAmountsRequest: (hash) => this.requestHash(OP_AMOUNTS, hash),
      onEntries: (entries) => { deps.store.setListStalled(false); deps.store.setFullLog(entries); },
      onFailed: () => deps.store.setListStalled(true),
      log: deps.log,
      schedule: (fn, ms) => (deps.schedule ?? scheduleTimeout)(fn, ms),
    });
  }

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
      const msg = r.msg;
      if (msg.kind === 'catalogState' || msg.kind === 'catalogChunk' || msg.kind === 'status' || msg.kind === 'amounts') {
        this.deps.store.noteWireVersion(msg.version);
        if (msg.kind === 'catalogState') this.catalog.onCatalogState(msg);
        else if (msg.kind === 'catalogChunk') this.catalog.onChunk(msg);
        else if (msg.kind === 'status') this.catalog.onStatus(msg);
        else this.catalog.onAmounts(msg);
        return true;
      }
      if (msg.kind === 'killTasks') {
        this.deps.store.noteWireVersion(msg.version);
        this.deps.killTasks?.apply(msg);
        return true;
      }
      // An op 8 reply is the whole catalog as page 0 of 1: it goes to fullLog only and never replaces the paged log state.
      if (msg.kind === 'log' && this.listing?.mode === 'v2' && isWholeCatalog(msg.page, msg.pages)) this.onLogReply(msg.page, msg.pages, msg.entries);
      else {
        this.deps.store.apply(msg);
        if (msg.kind === 'log') this.onLogReply(msg.page, msg.pages, msg.entries);
        else if (msg.kind === 'disabled') { this.dropList(); this.catalog.disable(); this.deps.killTasks?.clear(); }
        // The character's state moved: the v3 list asks for a fresh status (at most once a second).
        else if ((msg.kind === 'tracker' || msg.kind === 'started') && msg.version >= 3) this.catalog.requestStatus();
      }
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
  /**
   * Op 2 with the id: "this finished quest may go". The server clears it only if it is still the tracked one, complete and with
   * nothing to hand on to. Version 8 up only: an older server ignores the id and always clears, so nothing is sent there.
   */
  untrackFinished(questId: string): boolean {
    if (!questId || (this.deps.store.wireVersion ?? 0) < FINISHED_UNTRACK_WIRE_VERSION) return false;
    return this.request(OP_UNTRACK, 0, questId);
  }
  /** Finish the tracked guide by hand (op 5). Only while the quest's ManualFinish flag is set. The reply is a Tracker update. */
  done(): boolean { return this.request(OP_DONE, 0, ''); }
  /** Mark one step done by hand (op 6; `stepIndex` is the zero-based step). Only for a step whose Markable flag is set. The reply is a Tracker update. */
  markStep(stepIndex: number, questId: string): boolean { return this.request(OP_MARK_STEP, stepIndex, questId); }
  /** Take the player's mark off one step (op 7). Only for a step whose Marked flag is set. The reply is a Tracker update. */
  unmarkStep(stepIndex: number, questId: string): boolean { return this.request(OP_UNMARK_STEP, stepIndex, questId); }
  /** Choose the current part of an any-order step (op 12; both indexes zero-based). Version 10 up only: an older server has no parts to choose. The reply is a Tracker update. */
  choosePart(stepIndex: number, partIndex: number, questId: string): boolean {
    if ((this.deps.store.wireVersion ?? 0) < 10) return false;
    return this.request(OP_CHOOSE_PART, subStepPage(stepIndex, partIndex), questId);
  }
  /** Ask the server to pick a quest. The reply is a Tracker update; from v9 a pick also comes as a RandomOffer and the tracked quest stays. */
  random(): boolean { return this.request(OP_RANDOM, 0, ''); }
  /** Whether the server picks a filtered Random itself (op 11): subscribed, and the last header was version 7 or more. */
  get supportsRandomFiltered(): boolean { return this.subscribed && (this.deps.store.wireVersion ?? 0) >= 7; }
  /** Ask the server for a random quest under the list's search text and reward mask. False when unsupported or not sent. The reply is a Tracker update. */
  randomFiltered(search: string, rewardMask: number): boolean {
    if (!this.supportsRandomFiltered) return false;
    return this.sendLimited(buildOpcodeMessage(QUEST_TRACKER_REQUEST, buildRandomFilteredRequest(search, rewardMask)), OP_RANDOM_FILTERED);
  }
  /** Ask for a zero-based page of the quest log. The reply is a Log update. */
  log(page = 0): boolean { return this.request(OP_LOG, page, ''); }

  /**
   * Asks for the WHOLE quest log; the result lands in `store.fullLog`. Sends op 8 only when the last header was version 2
   * (an old server drops op 8); otherwise it walks the paged op 4 requests, asking for the next page as each one arrives,
   * and assembles them. Returns whether the first request went out. A paged walk the rate limiter cuts short is
   * abandoned (fullLog keeps its previous value), and the next requestList starts over.
   */
  requestList(): boolean {
    const w = this.deps.store.wireVersion;
    if (w !== null && w >= 3) {
      // v3: the catalog comes from the cache and the server (op 9), the status from op 10; both through the catalog client.
      if (!this.subscribed) return false;
      this.dropList(); // clears listStalled: a Retry shows "Loading" again
      void this.catalog.open();
      return true;
    }
    const v2 = this.deps.store.wireVersion === 2;
    this.dropList();
    const sent = v2 ? this.request(OP_LIST, 0, '') : this.request(OP_LOG, 0, '');
    this.listing = sent ? (v2 ? { mode: 'v2' } : { mode: 'paged', next: 0, entries: [], retries: 0 }) : null;
    return sent;
  }

  private onLogReply(page: number, pages: number, entries: LogEntry[]): void {
    const l = this.listing;
    if (!l) return;
    if (l.mode === 'v2') {
      if (!isWholeCatalog(page, pages)) return; // an op 4 page of a longer log: not the op 8 reply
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
    } else {
      l.retries = 0;
      this.sendNextPage(l);
    }
  }

  /**
   * Sends the next page of a paged walk. When the limiter refuses (the catalog needs one request per page, and 8 per 2 s
   * is all the server takes), the walk is NOT dropped: the store reports `listStalled`, and a timer resumes it once the
   * window has room. After LIST_RETRY_LIMIT refusals in a row the walk ends but the store keeps reporting stalled, until
   * the next requestList.
   */
  private sendNextPage(l: PagedListing): void {
    if (this.request(OP_LOG, l.next, '')) {
      this.deps.store.setListStalled(false);
      return;
    }
    this.deps.store.setListStalled(true);
    if (l.retries >= LIST_RETRY_LIMIT) {
      this.listing = null;
      return;
    }
    l.retries++;
    const now = (this.deps.nowMs ?? Date.now)();
    const wait = Math.max(50, this.sentAt.length > 0 ? this.sentAt[0] + REQUEST_WINDOW_MS - now + 1 : 50);
    this.cancelResume = (this.deps.schedule ?? scheduleTimeout)(() => {
      this.cancelResume = null;
      if (this.listing === l) this.sendNextPage(l);
    }, wait);
  }

  /** Forgets an in-flight list (a new requestList, a Disabled update, a reset). */
  private dropList(): void {
    this.listing = null;
    this.cancelResume?.();
    this.cancelResume = null;
    this.deps.store.setListStalled(false);
  }

  /** Whether the server can say what quests pay (op 13): subscribed, and the last header was version 11 or more. */
  get supportsAmounts(): boolean { return this.subscribed && (this.deps.store.wireVersion ?? 0) >= 11; }
  /** The list wants amounts (open and sorted by one) or not; the catalog client decides when to ask. */
  setAmounts(wanted: boolean, playerLevel: number): void { this.catalog.setAmounts(wanted && this.supportsAmounts, playerLevel); }

  /** The Quest List window closed: stop status refreshes and retries (the verified catalog stays cached). */
  closeList(): void { this.catalog.pause(); }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.sentAt.length = 0;
    this.dropList();
    this.catalog.reset();
    this.deps.store.clear();
    this.deps.killTasks?.clear();
  }

  /** Op 9, 10 or 13 with a hash tail. Never sent below the version that has the op (3, 11 for 13): an older server drops them. */
  private requestHash(op: typeof OP_CATALOG | typeof OP_STATUS | typeof OP_AMOUNTS, hash: string): boolean {
    if (!this.subscribed || (this.deps.store.wireVersion ?? 0) < (op === OP_AMOUNTS ? 11 : 3)) return false;
    return this.sendLimited(buildOpcodeMessage(QUEST_TRACKER_REQUEST, buildHashRequest(op, hash)), op);
  }

  private request(op: QuestTrackerOp, page: number, questId: string): boolean {
    if (!this.subscribed) return false;
    return this.sendLimited(buildRequestMessage(op, page, questId), op);
  }

  private sendLimited(message: Uint8Array, op: QuestTrackerOp): boolean {
    const now = (this.deps.nowMs ?? Date.now)();
    while (this.sentAt.length > 0 && now - this.sentAt[0] >= REQUEST_WINDOW_MS) this.sentAt.shift();
    if (this.sentAt.length >= REQUEST_LIMIT) return false;
    try {
      this.deps.send(message);
    } catch (e) {
      this.deps.log(`quest tracker: request ${op} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.sentAt.push(now);
    return true;
  }
}

const isWholeCatalog = (page: number, pages: number): boolean => page === 0 && pages <= 1;
const scheduleTimeout = (fn: () => void, ms: number): (() => void) => {
  const h = setTimeout(fn, ms);
  return () => clearTimeout(h);
};

export interface QuestTrackerSession {
  onLoginComplete(): void;
  /** The world session ended (teardown). */
  onTeardown(): void;
  /** Every connection event, in session order. */
  onEvent(e: { type: string; data?: unknown }): void;
}

/** The Quest List panel's filtered Random deps (main.ts). `reveal` opens the tracker, only when the request was sent. */
export function filteredRandomDeps(feed: QuestTrackerFeed, reveal: () => void): { randomFiltered(search: string, rewardMask: number): boolean; supportsRandomFiltered(): boolean } {
  return {
    randomFiltered: (search, rewardMask) => { const sent = feed.randomFiltered(search, rewardMask); if (sent) reveal(); return sent; },
    supportsRandomFiltered: () => feed.supportsRandomFiltered,
  };
}

/** The session call sites main.ts needs, behind the DreamWeave gate: with `enabled()` false nothing is ever sent. */
export function wireQuestTrackerSession(feed: QuestTrackerFeed, enabled: () => boolean): QuestTrackerSession {
  return {
    onLoginComplete: () => { if (enabled()) feed.subscribeOnce(); },
    onTeardown: () => { if (enabled()) feed.reset(); },
    onEvent: (e) => { if (enabled()) feed.onConnectionEvent(e); },
  };
}
