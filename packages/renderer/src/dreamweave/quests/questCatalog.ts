/**
 * DreamWeave quest catalog client (wire v3 to v5, ACE Docs/WebClient/quest-tracker-v3.md to quest-tracker-v5.md): downloads the static guide catalog once per
 * hash, verifies it, caches it (questCatalogCache.ts) and keeps the per-character status next to it. Pure apart from the injected
 * senders, clock, digest, cache and timer, so tests drive it with fakes.
 *
 * Rules held here (from the contract):
 *  - the catalog is wanted only once the Quest List has been opened (`open()`); a CatalogState before that is only remembered;
 *  - op 9 carries the held hash (none: 0); the held copy stays until a new one has all its chunks AND its SHA-256 matches the hash;
 *  - chunks are kept per hash; chunk 0 of a newer hash drops any other partial set; a chunk of a stale hash is dropped;
 *  - a request is not repeated sooner than 6 s after the last send: a CatalogState for a hash already asked for means "retry later",
 *    and chunks that never complete, or fail the hash, are asked for again once the 6 s are up (at most 3 asks in a row, a hash that
 *    failed verification twice is given up on);
 *  - op 10 (status) at most once per second; a status for another hash than the held catalog is ignored and re-requests the catalog;
 *  - op 13 (amounts, v11) only while the list is open and sorted by an amount (setAmounts), at most once per second.
 */
import {
  NO_HASH, readCatalogEntry,
  type CatalogEntry, type LogEntry, type QuestAmounts, type QuestTrackerAmounts, type QuestTrackerCatalogChunk, type QuestTrackerCatalogState, type QuestTrackerStatus, type StatusRecord,
} from './questTracker.js';
import type { CatalogCache } from './questCatalogCache.js';
import { Sha256 } from '../files/sha256.js';

/** The server floor between two full sends of one catalog is 5 s; the client waits 6 s. */
export const CATALOG_RETRY_MS = 6000;
/** Asks in a row for one wanted catalog (the first plus retries) before the client gives up until the next CatalogState or open. */
export const CATALOG_MAX_ASKS = 3;
/** Hash verification failures of one hash before it is given up on. */
export const CATALOG_MAX_VERIFY_FAILURES = 2;
export const STATUS_MIN_INTERVAL_MS = 1000;
/** A cache that has not answered by now counts as holding nothing, so a hung IndexedDB cannot block the download. */
export const CACHE_LOAD_TIMEOUT_MS = 3000;

export type Digest = (data: Uint8Array) => Promise<Uint8Array>;

/** SHA-256 through WebCrypto; the repo's pure-JS hasher when the page has no `crypto.subtle` (a plain-http page is not a secure context). */
export const webCryptoDigest: Digest = async (data) => {
  const subtle = (globalThis.crypto as Crypto | undefined)?.subtle;
  if (!subtle) return new Sha256().update(data).digest();
  const copy = new Uint8Array(data.length);
  copy.set(data);
  return new Uint8Array(await subtle.digest('SHA-256', copy));
};

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/** The catalog hash of `raw` (every entry as sent, in order): the first 8 SHA-256 bytes as hex; an all-zero result becomes 0100000000000000. */
export async function catalogHashOf(digest: Digest, raw: readonly Uint8Array[]): Promise<string> {
  const d = await digest(concat(raw));
  const b = d.slice(0, 8);
  if (b.every((x) => x === 0)) b[0] = 1;
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export interface HeldCatalog { hash: string; entries: CatalogEntry[] }
export interface HeldStatus { hash: string; records: StatusRecord[]; serverNowUnix: number }

export interface QuestCatalogDeps {
  cache: CatalogCache;
  digest: Digest;
  nowMs: () => number;
  /** Sends op 9 with the held hash; false when it was not sent (rate limit, not v3, not subscribed). */
  sendCatalogRequest(knownHash: string): boolean;
  /** Sends op 10 with the held catalog hash; false when it was not sent. */
  sendStatusRequest(hash: string): boolean;
  /** Sends op 13 with the held catalog hash; false when it was not sent. Absent: amounts are never asked for. */
  sendAmountsRequest?(hash: string): boolean;
  /** A merged list changed: the catalog and a status of the same hash are both held. */
  onEntries(entries: LogEntry[]): void;
  /** The client gave up on the catalog (the cap of asks, or two failed verifications): the UI shows a Retry. `open()` starts over. */
  onFailed(): void;
  log(text: string): void;
  /** One-shot timer; returns its canceller. */
  schedule(fn: () => void, ms: number): () => void;
}

interface Pending { hash: string | null; at: number; asks: number }
/** v6 to v8 send the v5 catalog entries byte for byte; v9 to v11 append recommendedMax, which the entry reader detects by length: all are held and cached as v5. */
const catalogWire = (v: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11): 3 | 4 | 5 => (v === 6 || v === 7 || v === 8 || v === 9 || v === 10 || v === 11 ? 5 : v);
interface ChunkSet { chunkCount: number; totalGuides: number; wire: 3 | 4 | 5 | 6; parts: Map<number, QuestTrackerCatalogChunk> }
interface AmountsBuffer { hash: string; total: number; records: (QuestAmounts | undefined)[]; filled: number }
interface StatusBuffer { hash: string; total: number; records: (StatusRecord | undefined)[]; filled: number; serverNowUnix: number }

export class QuestCatalogClient {
  private held: HeldCatalog | null = null;
  private heldStatus: HeldStatus | null = null;
  private ready: Promise<void> | null = null;
  private loaded = false;
  private wanted = false;
  /** The hash the server last said it holds (CatalogState), or null. */
  private serverHash: string | null = null;
  /** The newest hash seen in a CatalogState or a chunk 0: chunks of any other hash are stale. */
  private latestHash: string | null = null;
  private pending: Pending | null = null;
  private readonly sets = new Map<string, ChunkSet>();
  private readonly verifyFailures = new Map<string, number>();
  private statusBuffer: StatusBuffer | null = null;
  private statusDirty = false;
  private lastStatusMs = -Infinity;
  private heldAmounts: { hash: string; records: QuestAmounts[] } | null = null;
  private amountsBuffer: AmountsBuffer | null = null;
  private amountsWanted = false;
  private amountsLevel = 0;
  private amountsDirty = false;
  private lastAmountsMs = -Infinity;
  private cancelTimer: (() => void) | null = null;
  private epoch = 0;
  /** Hashes ('*' = no hash known yet) given up on. Only open() (an explicit user action or the Retry button) clears them, so a CatalogState or a status round trip cannot restart the asks. */
  private readonly gaveUp = new Set<string>();
  /** Hashes whose chunk set is complete and being verified: further chunks of them are duplicates. */
  private readonly verifying = new Set<string>();

  constructor(private readonly deps: QuestCatalogDeps) {}

  get catalog(): HeldCatalog | null { return this.held; }
  get status(): HeldStatus | null { return this.heldStatus; }
  get isWanted(): boolean { return this.wanted; }

  /** The Quest List opened: load the cache (once), then ask for the catalog with the held hash and for the status. */
  async open(): Promise<void> {
    this.wanted = true;
    // An explicit open (or Retry) starts over: forget earlier give-ups and failed verifications.
    this.gaveUp.clear();
    this.verifyFailures.clear();
    this.pending = null;
    const epoch = this.epoch;
    await this.load();
    if (epoch !== this.epoch || !this.wanted) return; // the session ended, or the window closed, while the cache was loading
    if (this.held) this.requestStatus();
    if (!this.pending) this.ask(this.serverHash, this.deps.nowMs());
    this.arm();
  }

  /** The session ended: forget the status and any transfer; the verified catalog and its cache stay. */
  reset(): void {
    this.epoch++;
    this.wanted = false;
    this.serverHash = null;
    this.latestHash = null;
    this.pending = null;
    this.sets.clear();
    this.verifyFailures.clear();
    this.statusBuffer = null;
    this.statusDirty = false;
    this.lastStatusMs = -Infinity;
    this.heldStatus = null;
    this.stopAmounts();
    this.heldAmounts = null;
    this.lastAmountsMs = -Infinity;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** The Quest List closed: no more status refreshes or retries; the verified catalog and its cache stay, and open() starts again. */
  pause(): void {
    this.wanted = false;
    this.pending = null;
    this.statusDirty = false;
    this.sets.clear();
    this.statusBuffer = null;
    this.stopAmounts();
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** The Disabled update: the list state goes, the cached catalog stays. */
  disable(): void {
    this.wanted = false;
    this.pending = null;
    this.sets.clear();
    this.statusBuffer = null;
    this.statusDirty = false;
    this.heldStatus = null;
    this.stopAmounts();
  }

  /**
   * The list's say on amounts, called freely: they are asked for when it starts wanting them and when the player's level moves (and, in here,
   * when the catalog or a complete or cooldown flag changes). Not wanting them sends nothing.
   */
  setAmounts(wanted: boolean, playerLevel: number): void {
    if (!wanted) { if (this.amountsWanted) this.stopAmounts(); return; }
    const changed = !this.amountsWanted || playerLevel !== this.amountsLevel;
    this.amountsWanted = true;
    this.amountsLevel = playerLevel;
    if (changed) this.requestAmounts();
  }

  private stopAmounts(): void {
    this.amountsWanted = false;
    this.amountsDirty = false;
    this.amountsBuffer = null;
  }

  private requestAmounts(): void {
    if (!this.amountsWanted) return;
    this.amountsDirty = true;
    this.flushAmounts();
    this.arm();
  }

  private flushAmounts(): void {
    if (!this.amountsDirty || !this.wanted || !this.held || this.gaveUp.size > 0) return;
    const now = this.deps.nowMs();
    if (now - this.lastAmountsMs < STATUS_MIN_INTERVAL_MS) return;
    if (this.deps.sendAmountsRequest?.(this.held.hash)) {
      this.lastAmountsMs = now;
      this.amountsDirty = false;
    } else this.lastAmountsMs = now - STATUS_MIN_INTERVAL_MS + 250; // refused: retry shortly
  }

  onAmounts(msg: QuestTrackerAmounts): void {
    if (!this.wanted || !this.amountsWanted) return;
    if (!this.held || msg.hash !== this.held.hash) { this.noteServerHash(msg.hash, false); return; }
    const total = this.held.entries.length;
    if (msg.total !== total) return;
    let buf = this.amountsBuffer;
    if (msg.firstIndex === 0 || !buf || buf.hash !== msg.hash || buf.total !== msg.total) {
      buf = { hash: msg.hash, total, records: new Array<QuestAmounts | undefined>(total).fill(undefined), filled: 0 };
      this.amountsBuffer = buf;
    }
    msg.records.forEach((r, i) => {
      const at = msg.firstIndex + i;
      if (at >= total) return;
      if (buf!.records[at] === undefined) buf!.filled++;
      buf!.records[at] = r;
    });
    if (buf.filled < total) return;
    this.amountsBuffer = null;
    this.heldAmounts = { hash: buf.hash, records: buf.records as QuestAmounts[] };
    this.publish();
  }

  /** Asks for the status (op 10) at most once per second; a request inside the second is sent when it is due. Needs a held catalog. */
  requestStatus(): void {
    if (!this.wanted || !this.held || this.gaveUp.size > 0) return; // after a give-up the held catalog is stale: a status for it only makes the server say so
    this.statusDirty = true;
    this.flushStatus();
    this.arm();
  }

  onCatalogState(msg: QuestTrackerCatalogState): void {
    this.serverHash = msg.hash;
    this.noteServerHash(msg.hash, true);
  }

  onStatus(msg: QuestTrackerStatus): void {
    if (!this.wanted) return;
    if (!this.held || msg.hash !== this.held.hash) {
      this.noteServerHash(msg.hash, false); // computed against a catalog this client does not hold: ignore it, fetch the right one
      return;
    }
    const total = this.held.entries.length;
    if (msg.total !== total) return;
    let buf = this.statusBuffer;
    if (msg.firstIndex === 0 || !buf || buf.hash !== msg.hash || buf.total !== msg.total) {
      buf = { hash: msg.hash, total, records: new Array<StatusRecord | undefined>(total).fill(undefined), filled: 0, serverNowUnix: msg.serverNowUnix };
      this.statusBuffer = buf;
    }
    msg.records.forEach((r, i) => {
      const at = msg.firstIndex + i;
      if (at >= total) return;
      if (buf!.records[at] === undefined) buf!.filled++;
      buf!.records[at] = r;
    });
    if (buf.filled < total) return;
    this.statusBuffer = null;
    const before = this.heldStatus?.hash === buf.hash ? this.heldStatus.records : null;
    const records = buf.records as StatusRecord[];
    this.heldStatus = { hash: buf.hash, records, serverNowUnix: msg.serverNowUnix };
    this.publish();
    // A quest finished, or a cooldown started or ended: what the quests pay may have moved.
    if (before?.some((r, i) => r.complete !== records[i].complete || r.cooldown !== records[i].cooldown)) this.requestAmounts();
  }

  onChunk(msg: QuestTrackerCatalogChunk): void {
    if (!this.wanted) return;
    if (this.held && msg.hash === this.held.hash) return; // already held and verified
    if (this.verifying.has(msg.hash)) return; // a duplicate send overlapping the verification of the same hash
    if (msg.chunkIndex === 0) {
      this.latestHash = msg.hash;
      for (const h of [...this.sets.keys()]) if (h !== msg.hash) this.sets.delete(h); // a newer hash's chunk 0 drops a partial set
    } else if (this.latestHash !== null && msg.hash !== this.latestHash) return; // a stale hash
    else if (this.latestHash === null) this.latestHash = msg.hash;
    let set = this.sets.get(msg.hash);
    if (set && (set.chunkCount !== msg.chunkCount || set.totalGuides !== msg.totalGuides || set.wire !== catalogWire(msg.version))) { this.sets.delete(msg.hash); set = undefined; }
    if (!set) { set = { chunkCount: msg.chunkCount, totalGuides: msg.totalGuides, wire: catalogWire(msg.version), parts: new Map() }; this.sets.set(msg.hash, set); }
    set.parts.set(msg.chunkIndex, msg);
    // A download that is making progress is not re-requested: the 6 s count from the last chunk.
    if (this.pending && (this.pending.hash === null || this.pending.hash === msg.hash)) { this.pending.hash = msg.hash; this.pending.at = this.deps.nowMs(); this.arm(); }
    if (set.parts.size < set.chunkCount) return;
    this.sets.delete(msg.hash);
    this.verifying.add(msg.hash);
    void this.verifyAndInstall(msg.hash, set).finally(() => { this.verifying.delete(msg.hash); });
  }

  /** Runs due retries; called by the timer and by tests. */
  tick(): void {
    this.cancelTimer = null;
    const now = this.deps.nowMs();
    const p = this.pending;
    if (this.wanted && p && now - p.at >= CATALOG_RETRY_MS && !(this.held && this.held.hash === (this.serverHash ?? p.hash))) {
      if (p.asks >= CATALOG_MAX_ASKS) this.giveUp(this.serverHash ?? p.hash);
      else this.ask(this.serverHash ?? p.hash, now, p.asks);
    }
    this.flushStatus();
    this.flushAmounts();
    this.arm();
  }

  // ---- internals

  private load(): Promise<void> {
    return (this.ready ??= (async () => {
      try {
        let cancel = (): void => {};
        const timeout = new Promise<'timeout'>((res) => { cancel = this.deps.schedule(() => res('timeout'), CACHE_LOAD_TIMEOUT_MS); });
        const c = await Promise.race([this.deps.cache.load(), timeout]);
        cancel();
        if (c === 'timeout') this.deps.log('quest catalog cache: load timed out; downloading without it');
        else if (c) {
          const parsed = parseRaw(c.raw, c.wire);
          if (parsed && (await catalogHashOf(this.deps.digest, parsed.raw)) === c.hash) this.held = { hash: c.hash, entries: parsed.entries };
          else this.deps.log('quest catalog cache: the cached copy did not verify; it is ignored');
        }
      } catch (e) {
        this.deps.log(`quest catalog cache: load failed (${e instanceof Error ? e.message : String(e)})`);
      }
      this.loaded = true;
    })());
  }

  /**
   * Any sign of the server's hash (a CatalogState, or a status for a hash we do not hold): ask for the catalog unless it is held,
   * already asked for inside the last 6 s (then the retry timer decides), or given up on.
   */
  private noteServerHash(hash: string, fromState: boolean): void {
    if (!this.wanted || !this.loaded) return; // before open() finishes loading, open() itself sends the one request
    if (hash === NO_HASH) return;
    if (this.gaveUp.has(hash) || this.gaveUp.has('*')) return; // given up on: only open() / Retry asks again
    if (this.held && this.held.hash === hash) { // unchanged: nothing to download
      this.pending = null;
      if (fromState) this.requestStatusIfNeeded();
      return;
    }
    if ((this.verifyFailures.get(hash) ?? 0) >= CATALOG_MAX_VERIFY_FAILURES) return;
    const now = this.deps.nowMs();
    const p = this.pending;
    if (p && (p.hash === null || p.hash === hash)) {
      p.hash = hash;
      if (now - p.at < CATALOG_RETRY_MS) { this.arm(); return; } // "retry later", not "ask again now"
    } else if (this.sets.has(hash)) { return; }
    this.ask(hash, now, p && p.hash === hash ? p.asks : 0);
    this.arm();
  }

  private requestStatusIfNeeded(): void {
    if (!this.heldStatus || this.heldStatus.hash !== this.held?.hash) this.requestStatus();
  }

  /** Sends op 9 with the held hash. A refused send (rate limit) leaves `pending` null, so the next state or tick tries again. */
  private ask(forHash: string | null, now: number, asksSoFar = 0): void {
    if (!this.deps.sendCatalogRequest(this.held?.hash ?? NO_HASH)) {
      this.pending = { hash: forHash, at: now - CATALOG_RETRY_MS + 1000, asks: asksSoFar }; // try again in a second
      return;
    }
    this.pending = { hash: forHash, at: now, asks: asksSoFar + 1 };
  }

  private flushStatus(): void {
    if (!this.statusDirty || !this.wanted || !this.held) return;
    const now = this.deps.nowMs();
    if (now - this.lastStatusMs < STATUS_MIN_INTERVAL_MS) return;
    if (this.deps.sendStatusRequest(this.held.hash)) {
      this.lastStatusMs = now;
      this.statusDirty = false;
    } else this.lastStatusMs = now - STATUS_MIN_INTERVAL_MS + 250; // refused: retry shortly
  }

  private async verifyAndInstall(hash: string, set: ChunkSet): Promise<void> {
    const epoch = this.epoch;
    const parts = [...set.parts.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
    const raw = parts.flatMap((p) => p.raw);
    const entries = parts.flatMap((p) => p.entries);
    let ok = entries.length === set.totalGuides;
    if (ok) {
      try { ok = (await catalogHashOf(this.deps.digest, raw)) === hash; } catch { ok = false; }
    }
    if (epoch !== this.epoch) return;
    if (!ok) {
      const n = (this.verifyFailures.get(hash) ?? 0) + 1;
      this.verifyFailures.set(hash, n);
      this.deps.log(`quest catalog: the downloaded catalog did not verify (attempt ${n}); the held copy is kept`);
      // Ask again no sooner than 6 s after the last full send (the pending record still carries that time), unless given up on.
      if (n < CATALOG_MAX_VERIFY_FAILURES) this.pending = { hash, at: this.pending?.at ?? this.deps.nowMs(), asks: Math.min(this.pending?.asks ?? 1, CATALOG_MAX_ASKS - 1) };
      else this.giveUp(hash);
      this.arm();
      return;
    }
    if (this.latestHash !== null && this.latestHash !== hash) return; // a newer catalog started arriving while this one was verified
    this.held = { hash, entries };
    this.gaveUp.clear(); // a verified install ends the failed episode: status and publishing work again
    this.sets.delete(hash);
    // A CatalogState for a newer hash may have been asked for while this one was verified: its record stays.
    if (this.serverHash === null || this.serverHash === hash) this.pending = null;
    this.heldStatus = null; // a status of the previous catalog does not fit the new positions
    this.statusBuffer = null;
    this.verifyFailures.delete(hash);
    try { await this.deps.cache.save({ hash, guideCount: entries.length, raw: concat(raw), wire: set.wire }); }
    catch (e) { this.deps.log(`quest catalog cache: save failed (${e instanceof Error ? e.message : String(e)})`); }
    if (epoch !== this.epoch) return;
    this.requestStatus();
    this.requestAmounts();
  }

  /** Ends the asks for `hash` (null: no hash known yet) until the next open(); the UI is told so it can offer Retry. */
  private giveUp(hash: string | null): void {
    this.pending = null;
    this.gaveUp.add(hash ?? '*');
    this.deps.log(`quest catalog: giving up on the catalog download until the list is opened again`);
    this.deps.onFailed();
  }

  private publish(): void {
    if (this.held && this.heldStatus && this.heldStatus.hash === this.held.hash) this.deps.onEntries(mergeCatalogStatus(this.held, this.heldStatus, this.heldAmounts?.hash === this.held.hash ? this.heldAmounts.records : undefined));
  }

  /** Arms one timer for the earliest due action (a catalog retry or a deferred status request). */
  private arm(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (!this.wanted) return;
    const now = this.deps.nowMs();
    let due = Infinity;
    if (this.pending && !(this.held && this.held.hash === (this.serverHash ?? this.pending.hash))) due = Math.min(due, this.pending.at + CATALOG_RETRY_MS);
    if (this.statusDirty && this.held) due = Math.min(due, this.lastStatusMs + STATUS_MIN_INTERVAL_MS);
    if (this.amountsDirty && this.held && this.gaveUp.size === 0) due = Math.min(due, this.lastAmountsMs + STATUS_MIN_INTERVAL_MS);
    if (due === Infinity) return;
    this.cancelTimer = this.deps.schedule(() => this.tick(), Math.max(50, due - now));
  }
}

/**
 * Reads a cached entry run (every entry as sent) back into entries; null when it does not parse. `wire` is the version the record was saved
 * under (v4 entries carry the tail, v3 entries never do); a record from before the version was stored detects the tail per entry.
 */
function parseRaw(raw: Uint8Array, wire?: 3 | 4 | 5 | 6): { entries: CatalogEntry[]; raw: Uint8Array[] } | null {
  try {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const entries: CatalogEntry[] = [];
    const parts: Uint8Array[] = [];
    let pos = 0;
    while (pos < raw.length) {
      const r = readCatalogEntry(dv, raw, pos, `cached entry ${entries.length}`, wire === 4 || wire === 5 ? true : wire === 3 ? false : 'ifPresent', wire === 5);
      entries.push(r.entry);
      parts.push(r.raw);
      pos = r.next;
    }
    return { entries, raw: parts };
  } catch {
    return null;
  }
}

/** Catalog entry i plus status record i (and amounts record i, when held), as the Log entry shape the Quest List model reads. Records beyond the catalog are ignored. */
export function mergeCatalogStatus(catalog: HeldCatalog, status: HeldStatus, amounts?: readonly QuestAmounts[]): LogEntry[] {
  return catalog.entries.map((c, i): LogEntry => {
    const s = status.records[i];
    return {
      primary: s?.primary ?? false, started: s?.started ?? false, complete: s?.complete ?? false, cooldown: s?.cooldown ?? false,
      exclusive: c.exclusive, eligible: s?.eligible ?? false, tier: c.tier, levelMin: c.levelMin, levelMax: c.levelMax,
      availableAtUnix: s?.availableAtUnix ?? 0, questId: c.questId, title: c.title, kind: s?.kind ?? 'unknown', maxSolvesReached: s?.maxSolvesReached ?? false,
      reward: c.reward, categories: c.categories, giverName: c.giverName, levelRec: c.levelRec, levelRecMax: c.levelRecMax, group: s?.group,
      ...(s?.completedAtUnix !== undefined ? { completedAtUnix: s.completedAtUnix } : {}), ...(amounts?.[i] ? { amounts: amounts[i] } : {}), ...(s?.locked !== undefined ? { locked: s.locked } : {}), ...(c.requiresGuides ? { requiresGuides: c.requiresGuides } : {}),
      ...(c.season ? { season: c.season } : {}), ...(s?.outOfSeason !== undefined ? { outOfSeason: s.outOfSeason } : {}),
    };
  });
}

