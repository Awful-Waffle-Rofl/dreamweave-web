/**
 * DreamWeave quest tracker wire v3 (ACE Docs/WebClient/quest-tracker-v3.md): the goldens copied byte-exact from the contract, the catalog
 * client (chunk assembly, SHA-256 check, cache, retry rule, status by position), v2 negotiation, and the Quest List rows with reward lines.
 * All data below is synthetic; the real catalog is fetched from the server and never committed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  NO_HASH, OP_CATALOG, OP_STATUS, QUEST_TRACKER_REQUEST, QUEST_TRACKER_UPDATE, QUEST_TRACKER_WIRE_VERSION, buildHashRequest, buildSubscribe, parseQuestTrackerUpdate,
  type CatalogEntry, type QuestTrackerCatalogChunk, type QuestTrackerCatalogState, type QuestTrackerStatus, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { CACHE_LOAD_TIMEOUT_MS, CATALOG_RETRY_MS, STATUS_MIN_INTERVAL_MS, catalogHashOf, mergeCatalogStatus, webCryptoDigest } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import { createCatalogCache, createIndexedDbCatalogCache, createMemoryCatalogCache, type CachedCatalog, type CatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { loadDomWindow } from './_harness/dom.js';
import { LIST_PAGE_ROWS, QUEST_LOG_ROOT_ID, QuestLogPanel, SEARCH_DEBOUNCE_MS } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { DEFAULT_FOLDS, DEFAULT_LIST_PREFS, buildListView, rewardHintOf } from '../packages/renderer/src/dreamweave/quests/questListModel.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v3-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = fromHex(m[2]);
}
const GOLDEN_HASH = '8d3c0b9c4ca092b4';
const NOW = 1795000000;

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};
const reason = (b: Uint8Array): string => { const r = parseQuestTrackerUpdate(b); return r.ok ? 'ok' : r.error.reason; };

// ---- a small encoder for synthetic catalogs (the shape of the contract's entry table)
const u16 = (n: number): number[] => [n & 255, n >> 8];
const u32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const str = (s: string): number[] => { const e = Array.from(new TextEncoder().encode(s)); return [...u16(e.length), ...e]; };
interface Spec { id: string; title: string; levelMin?: number; lines?: string[]; rflags?: number; rstatus?: number; exclusive?: boolean }
const entryBytes = (s: Spec): Uint8Array => {
  const lines = s.lines ?? [];
  const body = [s.exclusive ? 1 : 0, 1, ...u16(s.levelMin ?? 0), ...u16(0), ...u16(0), ...u32(0), ...str(s.id), ...str(s.title), ...str(''), s.rstatus ?? (lines.length ? 1 : 2), s.rflags ?? 0, ...u32(0), lines.length, ...lines.flatMap(str)];
  return Uint8Array.from([...u16(body.length), ...body]);
};
const hex16 = (h: string): number[] => Array.from(fromHex(h));
const chunkBytes = (hash: string, idx: number, count: number, total: number, entries: Uint8Array[]): Uint8Array =>
  Uint8Array.from([3, 0, 0, 0, 6, 0, ...u16(entries.length), ...u32(NOW), ...hex16(hash), ...u16(idx), ...u16(count), ...u16(total), ...entries.flatMap((e) => Array.from(e))]);
const stateBytes = (hash: string, n: number): Uint8Array => Uint8Array.from([3, 0, 0, 0, 5, 0, 0, 0, ...u32(NOW), ...hex16(hash), ...u16(n), 0]);
const statusBytes = (hash: string, first: number, total: number, recs: Array<[number, number, number]>): Uint8Array =>
  Uint8Array.from([3, 0, 0, 0, 7, 0, ...u16(recs.length), ...u32(NOW), ...hex16(hash), ...u16(first), ...u16(total), 6, ...recs.flatMap(([f, kg, at]) => [f, kg, ...u32(at)])]);
const specs = (n: number, tag = 'g'): Spec[] => Array.from({ length: n }, (_, i) => ({ id: `${tag}${String(i).padStart(4, '0')}`, title: `Quest ${tag} ${i}`, levelMin: i % 50, lines: [`${i} XP`, 'Plus 5 pyreals'] }));
const catalogOf = async (ss: Spec[]): Promise<{ raws: Uint8Array[]; hash: string }> => {
  const raws = ss.map(entryBytes);
  return { raws, hash: await catalogHashOf(webCryptoDigest, raws) };
};

// ---- a feed with a fake wire
function rig(opts: { wire?: 1 | 2 | 3 | null; cache?: CatalogCache } = {}) {
  const sent: Uint8Array[] = [];
  const timers: Array<{ fn: () => void; at: number }> = [];
  let now = 1_000_000;
  const store = new QuestTrackerStore(() => now);
  const cache = opts.cache ?? createMemoryCatalogCache();
  const feed = new QuestTrackerFeed({
    store, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => now, catalogCache: cache,
    schedule: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return () => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); }; },
  });
  feed.subscribeOnce();
  sent.length = 0;
  const deliver = (payload: Uint8Array): void => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); };
  // The negotiated version, as a header would have set it.
  // wire: undefined = v3, a number = that version noted directly, null = nothing noted (a test delivers a real header instead).
  const wire = opts.wire === undefined ? 3 : opts.wire;
  if (wire !== null) store.noteWireVersion(wire);
  const advance = (ms: number): void => {
    now += ms;
    for (const t of [...timers]) if (t.at <= now) { timers.splice(timers.indexOf(t), 1); t.fn(); }
  };
  return { feed, store, sent, deliver, advance, cache, get now() { return now; } };
}
const settle = async (cond: () => boolean): Promise<void> => { await vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, { timeout: 5000, interval: 5 }); };

describe('v3 goldens (byte-exact from the contract)', () => {
  it('the Subscribe carries the current wire version (v3 stays parsed)', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(11);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([11, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(buildSubscribe(3))).toEqual([3, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('the two sample entries hash to the contract hash', async () => {
    const chunk = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    expect(await catalogHashOf(webCryptoDigest, chunk.raw)).toBe(GOLDEN_HASH);
    expect(toHex(Uint8Array.from(chunk.raw.flatMap((r) => Array.from(r))))).toBe(toHex(G.entries));
  });
  it('the empty catalog hashes to e3b0c44298fc1c14', async () => {
    expect(await catalogHashOf(webCryptoDigest, [])).toBe('e3b0c44298fc1c14');
  });
  it('an all-zero digest prefix becomes hash 1', async () => {
    expect(await catalogHashOf(async () => new Uint8Array(32), [])).toBe('0100000000000000');
  });
  it('kind 5 CatalogState', () => {
    const m = ok(G.catalogState) as QuestTrackerCatalogState;
    expect(m).toEqual({ version: 3, kind: 'catalogState', serverNowUnix: NOW, hash: GOLDEN_HASH, guideCount: 2, rewardsPending: true });
  });
  it('kind 6 CatalogChunk: both entries, reward tail and categories', () => {
    const m = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    expect([m.hash, m.chunkIndex, m.chunkCount, m.totalGuides, m.entries.length]).toEqual([GOLDEN_HASH, 0, 1, 2, 2]);
    const [a, b] = m.entries as [CatalogEntry, CatalogEntry];
    expect(a).toEqual({
      exclusive: false, hasCooldown: false, hasReset: false, tier: 1, levelMin: 1, levelRec: 10, levelRecMax: 0, levelMax: 15, giverWcid: 30991, questId: 'TrainingAcademy', title: 'Training Academy',
      giverName: 'Society Greeter', categories: 0x00108000,
      reward: { status: 'derived', random: true, varies: false, partial: false, lines: ['30,000,000 XP', 'Ring of Might', 'One of 2: Black Robe, Red Robe', 'Plus 5 pyreals'] },
    });
    expect(b).toMatchObject({ exclusive: true, hasCooldown: true, hasReset: false, tier: 2, levelMin: 40, levelRec: 0, levelMax: 60, giverWcid: 0, questId: 'Mite_Maze', title: 'Mite Maze', giverName: '', categories: 0 });
    expect(b.reward).toEqual({ status: 'pending', random: false, varies: false, partial: false, lines: [] });
  });
  it('kind 7 Status: records by position', () => {
    const m = ok(G.status) as QuestTrackerStatus;
    expect([m.hash, m.firstIndex, m.total]).toEqual([GOLDEN_HASH, 0, 2]);
    expect(m.records[0]).toEqual({ primary: true, started: true, complete: false, cooldown: false, eligible: false, maxSolvesReached: false, kind: 'once', group: 'progress', availableAtUnix: 0 });
    expect(m.records[1]).toEqual({ primary: false, started: false, complete: true, cooldown: true, eligible: false, maxSolvesReached: false, kind: 'daily', group: 'repeatable', availableAtUnix: 1795003600 });
  });
  it('request ops 9 and 10', () => {
    expect(toHex(buildHashRequest(OP_CATALOG, GOLDEN_HASH))).toBe(toHex(G.requestOp9Hash));
    expect(toHex(buildHashRequest(OP_CATALOG, NO_HASH).subarray(0, 10))).toBe(toHex(G.requestOp9None)); // the no-hash form of the doc has the 8-byte tail absent; ours sends 0s
    expect(toHex(buildHashRequest(OP_STATUS, GOLDEN_HASH))).toBe(toHex(G.requestOp10));
    expect(Array.from(buildHashRequest(OP_CATALOG, NO_HASH).subarray(10))).toEqual(new Array(8).fill(0));
    expect(Array.from(buildHashRequest(OP_CATALOG, 'junk').subarray(10))).toEqual(new Array(8).fill(0));
  });
  it('kinds 5 to 7 are refused on a v1 or v2 header, and a v3 header is accepted for every older kind', () => {
    for (const v of [1, 2]) for (const k of [5, 6, 7]) {
      const b = Uint8Array.from(G.catalogState); b[0] = v; b[4] = k;
      expect(reason(b)).toBe('kind');
    }
    expect(reason(Uint8Array.from([3, 0, 0, 0, 2, 0, 0, 0, ...u32(NOW)]))).toBe('ok'); // Disabled at version 3
  });
  it('truncated and malformed v3 bodies are typed errors, never throws', () => {
    expect(reason(G.catalogState.subarray(0, 20))).toBe('truncated');
    expect(reason(G.catalogChunk.subarray(0, G.catalogChunk.length - 3))).toBe('truncated');
    expect(reason(G.status.subarray(0, G.status.length - 1))).toBe('truncated');
    const zeroLen = Uint8Array.from(G.status); zeroLen[12 + 12] = 3; // recordLength below 6
    expect(reason(zeroLen)).toBe('entry');
  });
  it('a status record longer than 6 bytes is stepped by recordLength', () => {
    const b = Uint8Array.from([3, 0, 0, 0, 7, 0, ...u16(2), ...u32(NOW), ...hex16(GOLDEN_HASH), ...u16(0), ...u16(2), 8, 2, 0, ...u32(0), 9, 9, 4, 0, ...u32(0), 7, 7]);
    const m = ok(b) as QuestTrackerStatus;
    expect(m.records.map((r) => r.started)).toEqual([true, false]);
    expect(m.records.map((r) => r.complete)).toEqual([false, true]);
  });
  it('the header version of a Started or Stamps message on a v3 session is 3, so the store does not fall back to 2', () => {
    const started = Uint8Array.from([3, 0, 0, 0, 3, 0, 0, 0, ...u32(NOW), ...u16(2 + 1 + 2 + 1 + 2 + 1), ...str('q'), ...str('t'), ...u16(0), 0]);
    const m = ok(started);
    expect(m.kind === 'started' && m.version).toBe(3);
  });
});

describe('catalog client: assembly, verification, cache', () => {
  it('assembles out-of-order chunks, verifies the hash, installs and saves the catalog, then asks for the status', async () => {
    const r = rig();
    const { raws, hash } = await catalogOf(specs(6));
    const part = (i: number) => chunkBytes(hash, i, 3, 6, raws.slice(i * 2, i * 2 + 2));
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    expect(r.sent[0][8]).toBe(9);
    expect(toHex(r.sent[0].subarray(14))).toBe(NO_HASH); // nothing held: 0
    r.deliver(stateBytes(hash, 6));
    r.deliver(part(2)); r.deliver(part(0));
    expect(r.feed.catalog.catalog).toBeNull(); // not complete yet
    r.deliver(part(1));
    await settle(() => r.feed.catalog.catalog !== null);
    expect(r.feed.catalog.catalog!.hash).toBe(hash);
    expect(r.feed.catalog.catalog!.entries.map((e) => e.questId)).toEqual(specs(6).map((s) => s.id));
    await settle(() => r.sent.some((m) => m[8] === 10));
    expect(toHex(r.sent.find((m) => m[8] === 10)!.subarray(14))).toBe(hash);
    expect((await r.cache.load())?.hash).toBe(hash);
  });

  it('a chunk of a stale hash is dropped, and chunk 0 of a newer hash discards the partial older set', async () => {
    const r = rig();
    const a = await catalogOf(specs(4, 'a'));
    const b = await catalogOf(specs(4, 'b'));
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    r.deliver(chunkBytes(a.hash, 0, 2, 4, a.raws.slice(0, 2)));
    r.deliver(chunkBytes(b.hash, 0, 2, 4, b.raws.slice(0, 2))); // newer: A's partial set goes
    r.deliver(chunkBytes(a.hash, 1, 2, 4, a.raws.slice(2))); // stale: dropped
    await new Promise((res) => setTimeout(res, 30));
    expect(r.feed.catalog.catalog).toBeNull();
    r.deliver(chunkBytes(b.hash, 1, 2, 4, b.raws.slice(2)));
    await settle(() => r.feed.catalog.catalog !== null);
    expect(r.feed.catalog.catalog!.hash).toBe(b.hash);
  });

  it('a SHA mismatch keeps the old catalog and its cache, and asks once more after 6 s', async () => {
    const r = rig();
    const good = await catalogOf(specs(3, 'k'));
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    r.deliver(chunkBytes(good.hash, 0, 1, 3, good.raws));
    await settle(() => r.feed.catalog.catalog !== null);
    await settle(() => r.sent.some((m) => m[8] === 10)); // the install (and its cache save) is done once the status was asked for
    const held = r.feed.catalog.catalog;
    // A catalog whose chunks do not hash to the hash they claim.
    const other = await catalogOf(specs(3, 'z'));
    const claimed = '1122334455667788';
    r.sent.length = 0;
    r.deliver(stateBytes(claimed, 3));
    await settle(() => r.sent.length === 1);
    expect(r.sent[0][8]).toBe(9);
    expect(toHex(r.sent[0].subarray(14))).toBe(good.hash); // op 9 carries the held hash
    r.deliver(chunkBytes(claimed, 0, 1, 3, other.raws));
    await new Promise((res) => setTimeout(res, 30));
    expect(r.feed.catalog.catalog).toBe(held); // untouched
    expect((await r.cache.load())?.hash).toBe(good.hash);
    r.advance(CATALOG_RETRY_MS - 1000);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(1); // not yet
    r.advance(1500);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(2); // one more ask
    r.deliver(chunkBytes(claimed, 0, 1, 3, other.raws)); // fails again: given up
    await new Promise((res) => setTimeout(res, 30));
    r.advance(60_000);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(2);
    expect(r.feed.catalog.catalog).toBe(held);
  });

  it('a chunk set whose entry count disagrees with totalGuides does not install', async () => {
    const r = rig();
    const c = await catalogOf(specs(3));
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    r.deliver(chunkBytes(c.hash, 0, 1, 5, c.raws)); // claims 5 guides, carries 3
    await new Promise((res) => setTimeout(res, 30));
    expect(r.feed.catalog.catalog).toBeNull();
  });

  it('the second open finds the cached catalog: op 9 carries its hash, an unchanged CatalogState means no download', async () => {
    const cache = createMemoryCatalogCache();
    const c = await catalogOf(specs(5));
    await cache.save({ hash: c.hash, guideCount: 5, raw: Uint8Array.from(c.raws.flatMap((x) => Array.from(x))) });
    const r = rig({ cache });
    void r.feed.requestList();
    await settle(() => r.sent.some((m) => m[8] === 9));
    expect(r.feed.catalog.catalog!.hash).toBe(c.hash);
    expect(toHex(r.sent.find((m) => m[8] === 9)!.subarray(14))).toBe(c.hash);
    expect(r.sent.some((m) => m[8] === 10)).toBe(true); // status for the held hash goes with it
    r.sent.length = 0;
    r.deliver(stateBytes(c.hash, 5)); // "unchanged"
    r.advance(30_000);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(0); // nothing more asked
    // the status arrives: the list is available straight away
    r.deliver(statusBytes(c.hash, 0, 5, Array.from({ length: 5 }, () => [0, 4, 0] as [number, number, number])));
    expect(r.store.fullLog?.length).toBe(5);
    expect(r.store.fullLog![0].reward?.lines).toEqual(['0 XP', 'Plus 5 pyreals']);
  });

  it('a corrupt cached copy is ignored and the catalog is downloaded', async () => {
    const cache = createMemoryCatalogCache();
    const c = await catalogOf(specs(2));
    const bad: CachedCatalog = { hash: '0badc0de0badc0de', guideCount: 2, raw: Uint8Array.from(c.raws.flatMap((x) => Array.from(x))) };
    await cache.save(bad);
    const r = rig({ cache });
    void r.feed.requestList();
    await settle(() => r.sent.some((m) => m[8] === 9));
    expect(r.feed.catalog.catalog).toBeNull();
    expect(toHex(r.sent.find((m) => m[8] === 9)!.subarray(14))).toBe(NO_HASH);
  });

  it('a pushed CatalogState with a new hash re-requests with the held hash; chunks replace the old copy only after they verify', async () => {
    const r = rig();
    const a = await catalogOf(specs(2, 'a'));
    const b = await catalogOf(specs(3, 'b'));
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    r.deliver(chunkBytes(a.hash, 0, 1, 2, a.raws));
    await settle(() => r.feed.catalog.catalog?.hash === a.hash);
    r.sent.length = 0;
    r.advance(10_000);
    r.deliver(stateBytes(b.hash, 3));
    expect(r.sent.filter((m) => m[8] === 9).map((m) => toHex(m.subarray(14)))).toEqual([a.hash]);
    expect(r.feed.catalog.catalog!.hash).toBe(a.hash); // still the old one while the new one is on its way
    r.deliver(chunkBytes(b.hash, 0, 1, 3, b.raws));
    await settle(() => r.feed.catalog.catalog?.hash === b.hash);
    expect((await r.cache.load())?.hash).toBe(b.hash);
  });

  it('the retry rule: a CatalogState for a hash already asked for inside 6 s is not a reason to ask again; one more ask after the 6 s', async () => {
    const r = rig();
    const a = await catalogOf(specs(2, 'a'));
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(1);
    r.deliver(stateBytes(a.hash, 2)); // the server's answer to our own request or the post-Subscribe push: chunks are on their way
    r.advance(2000);
    r.deliver(stateBytes(a.hash, 2)); // "retry later"
    r.advance(3000);
    r.deliver(stateBytes(a.hash, 2));
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(1);
    r.advance(1500); // 6.5 s after the ask, no chunks ever came
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(2);
    r.advance(CATALOG_RETRY_MS + 100);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(3);
    r.advance(CATALOG_RETRY_MS + 100);
    expect(r.sent.filter((m) => m[8] === 9).length).toBe(3); // three asks in a row, then it stops
  });

  it('a CatalogState before the list was ever opened only records the hash: nothing is downloaded', async () => {
    const r = rig();
    r.deliver(stateBytes('aabbccddeeff0011', 9));
    r.advance(30_000);
    expect(r.sent.length).toBe(0);
  });
});

describe('status by catalog position', () => {
  it('applies each record to the guide at its position, ignores another hash and re-requests the catalog', async () => {
    const cache = createMemoryCatalogCache();
    const c = await catalogOf(specs(3));
    await cache.save({ hash: c.hash, guideCount: 3, raw: Uint8Array.from(c.raws.flatMap((x) => Array.from(x))) });
    const r = rig({ cache });
    void r.feed.requestList();
    await settle(() => r.sent.some((m) => m[8] === 10));
    r.sent.length = 0;
    // flags: Started=2; Complete=4 + Cooldown=8; kindGroup: Once(1)+group InProgress(0); Daily(2)+Complete repeatable(2<<2)
    r.deliver(statusBytes(c.hash, 0, 3, [[0, 1 << 2, 0], [2, 1, 0], [4 | 8, 2 | (2 << 2), NOW + 3600]]));
    const list = r.store.fullLog!;
    expect(list.map((e) => [e.questId, e.started, e.complete, e.group, e.kind])).toEqual([
      ['g0000', false, false, 'notStarted', 'unknown'], ['g0001', true, false, 'progress', 'once'], ['g0002', false, true, 'repeatable', 'daily'],
    ]);
    expect(list[2].cooldown).toBe(true);
    expect(list[2].availableAtUnix).toBe(NOW + 3600);
    const before = r.store.fullLog;
    r.deliver(stateBytes(c.hash, 3)); // the server confirmed the held catalog: the open-time ask is settled
    r.deliver(statusBytes('ffeeddccbbaa9988', 0, 3, [[2, 0, 0], [2, 0, 0], [2, 0, 0]])); // computed against another catalog
    expect(r.store.fullLog).toBe(before);
    expect(r.sent.filter((m) => m[8] === 9).map((m) => toHex(m.subarray(14)))).toEqual([c.hash]);
  });

  it('a status split in two messages publishes once it is complete', async () => {
    const cache = createMemoryCatalogCache();
    const c = await catalogOf(specs(4));
    await cache.save({ hash: c.hash, guideCount: 4, raw: Uint8Array.from(c.raws.flatMap((x) => Array.from(x))) });
    const r = rig({ cache });
    void r.feed.requestList();
    await settle(() => r.sent.some((m) => m[8] === 10));
    r.deliver(statusBytes(c.hash, 0, 4, [[0, 4, 0], [0, 4, 0]]));
    expect(r.store.fullLog).toBeNull();
    r.deliver(statusBytes(c.hash, 2, 4, [[2, 4, 0], [2, 4, 0]]));
    expect(r.store.fullLog?.length).toBe(4);
  });

  it('op 10 goes out at most once per second, on a Tracker or QuestStarted update', async () => {
    const cache = createMemoryCatalogCache();
    const c = await catalogOf(specs(2));
    await cache.save({ hash: c.hash, guideCount: 2, raw: Uint8Array.from(c.raws.flatMap((x) => Array.from(x))) });
    const r = rig({ cache });
    void r.feed.requestList();
    await settle(() => r.sent.some((m) => m[8] === 10));
    const count = (): number => r.sent.filter((m) => m[8] === 10).length;
    expect(count()).toBe(1);
    const disabledFree = Uint8Array.from([3, 0, 0, 0, 3, 0, 0, 0, ...u32(NOW), ...u16(2 + 1 + 2 + 1 + 2 + 1), ...str('q'), ...str('t'), ...u16(0), 0]); // kind 3 QuestStarted
    r.deliver(disabledFree);
    r.deliver(disabledFree);
    r.deliver(disabledFree);
    expect(count()).toBe(1); // the burst waits
    r.advance(STATUS_MIN_INTERVAL_MS + 10);
    expect(count()).toBe(2); // one request for the whole burst
    r.advance(10_000);
    expect(count()).toBe(2);
  });
});

describe('version negotiation', () => {
  it('a v2 session never sends op 9 or 10, whatever arrives', async () => {
    const r = rig({ wire: 2 });
    r.feed.requestList();
    r.deliver(Uint8Array.from([2, 0, 0, 0, 3, 0, 0, 0, ...u32(NOW), ...u16(2 + 1 + 2 + 1 + 2 + 1), ...str('q'), ...str('t'), ...u16(0), 0]));
    r.advance(30_000);
    r.feed.catalog.requestStatus();
    await new Promise((res) => setTimeout(res, 20));
    const ops = r.sent.map((m) => m[8]);
    expect(ops).toEqual([8]); // only the v2 op 8 List
    expect(ops.some((o) => o === 9 || o === 10)).toBe(false);
  });
  it('a v1 session pages with op 4 and sends no op 9 or 10', async () => {
    const r = rig({ wire: 1 });
    r.feed.requestList();
    await new Promise((res) => setTimeout(res, 20));
    expect(r.sent.map((m) => m[8])).toEqual([4]);
  });
  it('the request opcode is the v1 one and the request version field stays 1', async () => {
    const r = rig();
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    expect(Array.from(r.sent[0].subarray(0, 4))).toEqual([0x0e, 0, 0x57, 0x44]);
    expect(QUEST_TRACKER_REQUEST).toBe(0x4457000e);
    expect(Array.from(r.sent[0].subarray(4, 8))).toEqual([1, 0, 0, 0]);
  });
});

describe('catalog cache', () => {
  it('without indexedDB the memory cache is used and round-trips', async () => {
    const c = createCatalogCache();
    expect(await c.load()).toBeNull();
    await c.save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries });
    expect((await c.load())?.hash).toBe(GOLDEN_HASH);
  });
  it('an indexedDB that fails falls back to memory without throwing', async () => {
    const factory = { open: () => { throw new Error('blocked'); } } as unknown as IDBFactory;
    const c = createIndexedDbCatalogCache(factory);
    expect(await c.load()).toBeNull();
    await c.save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries });
    expect((await c.load())?.hash).toBe(GOLDEN_HASH);
  });
});

describe('Quest List rows show the reward lines', () => {
  const opts = { playerLevel: 100, serverNowUnix: NOW, search: '' };
  it('all four lines and the hint come from the catalog, search runs over the catalog titles', () => {
    const chunk = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    const status = ok(G.status) as QuestTrackerStatus;
    const entries = mergeCatalogStatus({ hash: GOLDEN_HASH, entries: chunk.entries }, { hash: GOLDEN_HASH, records: status.records, serverNowUnix: NOW });
    const v = buildListView(entries, opts);
    const row = v.groups.flatMap((g) => g.rows).find((r) => r.questId === 'TrainingAcademy')!;
    expect(row.rewardLines).toEqual(['30,000,000 XP', 'Ring of Might', 'One of 2: Black Robe, Red Robe', 'Plus 5 pyreals']);
    expect(row.rewardHint).toBe('Chance · Pick one'); // Random and a pick-list line: both hints show
    const pending = buildListView(entries, opts).groups.flatMap((g) => g.rows).find((r) => r.questId === 'Mite_Maze')!;
    expect(pending.rewardLines).toEqual([]);
    expect(pending.rewardNote).toBe('Reward being worked out');
    expect(buildListView(entries, { ...opts, search: 'mite' }).groups.flatMap((g) => g.rows.map((r) => r.questId))).toEqual(['Mite_Maze']);
  });
  it('hints: chance, pick one, varies, partial', () => {
    const base = { status: 'derived' as const, random: false, varies: false, partial: false, lines: ['A'] };
    expect(rewardHintOf({ ...base, random: true })).toBe('Chance');
    expect(rewardHintOf({ ...base, random: true, lines: ['One of 2: A, B'] })).toBe('Chance · Pick one');
    expect(rewardHintOf({ ...base, lines: ['One of 2: A, B'] })).toBe('Pick one');
    expect(rewardHintOf({ ...base, varies: true, partial: true })).toBe('Varies by player · May give more');
    expect(rewardHintOf({ ...base })).toBeNull();
    expect(rewardHintOf({ ...base, status: 'pending', random: true })).toBeNull();
  });
});

describe('list build cost at catalog scale', () => {
  it('builds the list view of 1,200 entries well inside a frame', () => {
    const entries = mergeCatalogStatus(
      { hash: GOLDEN_HASH, entries: Array.from({ length: 1200 }, (_, i): CatalogEntry => ({
        exclusive: i % 7 === 0, hasCooldown: false, hasReset: false, tier: 1, levelMin: i % 120, levelRec: 0, levelRecMax: 0, levelMax: 0, giverWcid: 0, questId: `quest_${i}`, title: `Synthetic Quest ${i}`, giverName: 'Giver', categories: 0,
        reward: { status: 'derived', random: i % 3 === 0, varies: false, partial: false, lines: ['1,000 XP', 'A Sword of Testing', 'One of 3: A, B, C', 'Plus 5 pyreals'] },
      })) },
      { hash: GOLDEN_HASH, serverNowUnix: NOW, records: Array.from({ length: 1200 }, (_, i) => ({ primary: i === 5, started: i % 11 === 0, complete: i % 5 === 0, cooldown: false, eligible: true, maxSolvesReached: false, kind: 'once' as const, group: (i % 5 === 0 ? 'complete' : i % 11 === 0 ? 'progress' : 'notStarted') as 'complete' | 'progress' | 'notStarted', availableAtUnix: 0 })) },
    );
    const o = { playerLevel: 60, serverNowUnix: NOW, search: '' };
    buildListView(entries, o); // warm up
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const v = buildListView(entries, o);
      JSON.stringify(v); // the panel's redraw signature
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    console.log(`list build + signature, 1,200 entries: median ${times[10].toFixed(2)} ms, max ${times[19].toFixed(2)} ms`);
    expect(times[10]).toBeLessThan(200);
  });
});

describe('QuestLogPanel rows (DOM) from catalog + status', () => {
  it('shows all four reward lines and the hint under each row, and searches the whole cached catalog', async () => {
    const chunk = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    const status = ok(G.status) as QuestTrackerStatus;
    const entries = mergeCatalogStatus({ hash: GOLDEN_HASH, entries: chunk.entries }, { hash: GOLDEN_HASH, records: status.records, serverNowUnix: NOW });
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 50,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    });
    panel.open();
    panel.update(0, 1, () => buildLogView(null, 0), false, () => ({ entries, serverNowUnix: NOW }));
    const root = doc.getElementById(QUEST_LOG_ROOT_ID)!;
    const row = root.querySelector('[data-quest-id="TrainingAcademy"]')!;
    expect([...row.querySelectorAll('.dwql-reward')].map((x) => x.textContent)).toEqual(['30,000,000 XP', 'Ring of Might', 'One of 2: Black Robe, Red Robe', 'Plus 5 pyreals']);
    expect(row.querySelector('.dwql-reward-hint')!.textContent).toBe('Chance · Pick one');
    const search = root.querySelector('.dwql-search') as HTMLInputElement;
    search.value = 'zzz';
    search.dispatchEvent(new win.Event('input'));
    search.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter' }));
    expect(root.querySelector('[data-quest-id="TrainingAcademy"]')).toBeNull();
    search.value = 'academy';
    search.dispatchEvent(new win.Event('input'));
    search.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter' }));
    expect(root.querySelector('[data-quest-id="TrainingAcademy"]')).toBeTruthy();
  });
});

// ---- review round 1 (F1 to F11)

/** A Tracker update (kind 0) at the given header version, with no steps and no pin. */
const trackerBytes = (version: 1 | 2 | 3): Uint8Array => {
  const tail = version >= 2 ? [...u16(0), ...u16(0), 0, 2, 0, 0] : [];
  const body = [1, 1, 0, 0, ...u32(0), ...str('q'), ...str('T'), ...str(''), ...str(''), ...tail];
  return Uint8Array.from([version, 0, 0, 0, 0, 0, 0, 0, ...u32(NOW), ...u16(body.length), ...body, ...u16(0)]);
};
const cachedRig = async (n: number, tag = 'g') => {
  const cache = createMemoryCatalogCache();
  const c = await catalogOf(specs(n, tag));
  await cache.save({ hash: c.hash, guideCount: n, raw: Uint8Array.from(c.raws.flatMap((x) => Array.from(x))) });
  return { c, r: rig({ cache }), cache };
};
const count = (r: { sent: Uint8Array[] }, op: number): number => r.sent.filter((m) => m[8] === op).length;

describe('F1: every give-up ends in a visible Retry', () => {
  const none = () => buildLogView(null, 0);
  async function panelOver(r: ReturnType<typeof rig>) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => r.feed.requestList(), playerLevel: () => 50,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false, onClose: () => r.feed.closeList(),
    });
    let rev = 1;
    const draw = (): void => panel.update(rev, rev++, none, false, () => null, r.store.listStalled);
    return { panel, doc, draw, root: () => doc.getElementById(QUEST_LOG_ROOT_ID)! };
  }
  it('three unanswered asks end in the stalled text with a Retry that asks again', async () => {
    const r = rig();
    const h = await panelOver(r);
    h.panel.open();
    await settle(() => count(r, 9) === 1);
    r.deliver(stateBytes('aabbccddeeff0011', 4));
    r.advance(CATALOG_RETRY_MS + 100);
    r.advance(CATALOG_RETRY_MS + 100);
    expect(count(r, 9)).toBe(3);
    expect(r.store.listStalled).toBe(false);
    r.advance(CATALOG_RETRY_MS + 100); // the cap: no fourth ask, the UI is told
    expect(count(r, 9)).toBe(3);
    expect(r.store.listStalled).toBe(true);
    h.draw();
    expect(h.root().textContent).toContain('Still loading');
    const retry = h.root().querySelector('.dwql-retry') as HTMLElement;
    expect(retry).toBeTruthy();
    retry.click();
    await settle(() => count(r, 9) === 4);
    expect(r.store.listStalled).toBe(false);
  });
  it('two failed verifications end in the same visible state', async () => {
    const r = rig();
    const h = await panelOver(r);
    h.panel.open();
    await settle(() => count(r, 9) === 1);
    const other = await catalogOf(specs(2, 'z'));
    const claimed = '1122334455667788';
    r.deliver(chunkBytes(claimed, 0, 1, 2, other.raws));
    await settle(() => r.store.listStalled === false && count(r, 9) === 1);
    await new Promise((res) => setTimeout(res, 30));
    r.advance(CATALOG_RETRY_MS + 100); // second ask
    r.deliver(chunkBytes(claimed, 0, 1, 2, other.raws));
    await settle(() => r.store.listStalled);
    h.draw();
    expect(h.root().querySelector('.dwql-retry')).toBeTruthy();
  });
});

describe('F2: the ask cap cannot be reset by round trips', () => {
  it('stale cache + a download that never completes: op 9 stays at 3 over a simulated minute of Tracker updates and CatalogStates', async () => {
    const { c, r } = await cachedRig(3);
    const h2 = '99aabbccddeeff00';
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    expect(toHex(r.sent.find((m) => m[8] === 9)!.subarray(14))).toBe(c.hash);
    r.deliver(stateBytes(h2, 4));
    let tenAtGiveUp = -1;
    for (let t = 0; t < 59_000; t += 1100) {
      r.advance(1100);
      r.deliver(trackerBytes(3)); // asks for a status (op 10) while it still may
      r.deliver(stateBytes(h2, 4)); // the server's answer to a stale op 10, or a push
      if (r.store.listStalled && tenAtGiveUp < 0) tenAtGiveUp = count(r, 10);
    }
    expect(count(r, 9)).toBe(3);
    expect(r.store.listStalled).toBe(true);
    expect(count(r, 10)).toBe(tenAtGiveUp); // no status refreshes against a stale catalog after the give-up
  });
  it('an explicit open (Retry) starts over', async () => {
    const { r } = await cachedRig(2);
    const h2 = '99aabbccddeeff00';
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    r.deliver(stateBytes(h2, 4));
    for (let i = 0; i < 4; i++) r.advance(CATALOG_RETRY_MS + 100);
    expect(count(r, 9)).toBe(3);
    void r.feed.requestList();
    await settle(() => count(r, 9) === 4);
  });
});

describe('F3: closing the window stops status refreshes', () => {
  it('no op 10 after closeList; reopening asks again', async () => {
    const { r } = await cachedRig(2);
    void r.feed.requestList();
    await settle(() => count(r, 10) === 1);
    r.feed.closeList();
    const t = count(r, 10);
    for (let i = 0; i < 3; i++) { r.advance(2000); r.deliver(trackerBytes(3)); }
    r.advance(10_000);
    expect(count(r, 10)).toBe(t);
    const nine = count(r, 9);
    void r.feed.requestList();
    await settle(() => count(r, 9) === nine + 1);
    expect(count(r, 10)).toBeGreaterThan(t);
  });
  it('the panel tells the feed when it closes', async () => {
    const win = await loadDomWindow();
    let closed = 0;
    const panel = new QuestLogPanel(win.document, win.document.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, loadPosition: () => null, savePosition: () => {}, isDisabled: () => false, onClose: () => { closed++; },
    });
    panel.close(); // not open: nothing to report
    panel.open();
    panel.close();
    panel.close();
    expect(closed).toBe(1);
  });
});

describe('F4: SHA-256 without crypto.subtle', () => {
  it('the pure-JS hasher reproduces the golden hash when the page has no WebCrypto', async () => {
    const chunk = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    vi.stubGlobal('crypto', {});
    try {
      expect(await catalogHashOf(webCryptoDigest, chunk.raw)).toBe(GOLDEN_HASH);
      expect(await catalogHashOf(webCryptoDigest, [])).toBe('e3b0c44298fc1c14');
    } finally { vi.unstubAllGlobals(); }
    expect(await catalogHashOf(webCryptoDigest, chunk.raw)).toBe(GOLDEN_HASH); // the WebCrypto path, same answer
  });
});

describe('F5: a hung cache does not block the download', () => {
  it('a load that never answers counts as empty after the timeout', async () => {
    const hung: CatalogCache = { load: () => new Promise(() => {}), save: async () => {} };
    const r = rig({ cache: hung });
    void r.feed.requestList();
    await new Promise((res) => setTimeout(res, 20));
    expect(r.sent.length).toBe(0);
    r.advance(CACHE_LOAD_TIMEOUT_MS + 100);
    await settle(() => count(r, 9) === 1);
    expect(toHex(r.sent[0].subarray(14))).toBe(NO_HASH);
  });
  it('an indexedDB open that never calls back falls back to memory', async () => {
    vi.useFakeTimers();
    try {
      const factory = { open: () => ({}) } as unknown as IDBFactory;
      const c = createIndexedDbCatalogCache(factory);
      const loaded = c.load();
      await vi.advanceTimersByTimeAsync(3100);
      expect(await loaded).toBeNull();
      await c.save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries });
      expect((await c.load())?.hash).toBe(GOLDEN_HASH);
    } finally { vi.useRealTimers(); }
  });
});

describe('F7 to F9: transfer corners', () => {
  it('F7: installing H1 keeps the pending ask for the newer H2, so a repeat CatalogState(H2) is not a second ask', async () => {
    const r = rig();
    const a = await catalogOf(specs(2, 'a'));
    const h2 = '99aabbccddeeff00';
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    r.deliver(chunkBytes(a.hash, 0, 1, 2, a.raws)); // verification starts (async)
    r.deliver(stateBytes(h2, 3)); // a newer catalog is announced while H1 verifies: asked for at once
    await settle(() => r.feed.catalog.catalog?.hash === a.hash);
    await settle(() => count(r, 10) >= 1);
    r.deliver(stateBytes(h2, 3)); // the answer to our op 10
    expect(count(r, 9)).toBe(2);
  });
  it('F8: a download that keeps making progress is not asked for again', async () => {
    const r = rig();
    const c = await catalogOf(specs(6));
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    r.deliver(stateBytes(c.hash, 6));
    for (let i = 0; i < 5; i++) { r.advance(4000); r.deliver(chunkBytes(c.hash, i, 6, 6, [c.raws[i]])); }
    expect(count(r, 9)).toBe(1);
    r.advance(4000);
    r.deliver(chunkBytes(c.hash, 5, 6, 6, [c.raws[5]]));
    await settle(() => r.feed.catalog.catalog?.hash === c.hash);
    expect(count(r, 9)).toBe(1);
  });
  it('F9: a duplicate send overlapping the verification installs and saves once', async () => {
    let saves = 0;
    const inner = createMemoryCatalogCache();
    const cache: CatalogCache = { load: inner.load, save: async (x) => { saves++; await inner.save(x); } };
    const r = rig({ cache });
    const c = await catalogOf(specs(3));
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    r.deliver(chunkBytes(c.hash, 0, 1, 3, c.raws));
    r.deliver(chunkBytes(c.hash, 0, 1, 3, c.raws)); // the same send again, before the first verify finished
    await settle(() => r.feed.catalog.catalog !== null);
    await new Promise((res) => setTimeout(res, 40));
    expect(saves).toBe(1);
  });
});

/** A hand-rolled IndexedDB: one object store keyed by `hash`, async callbacks, optional write failures. */
function fakeIdb(failPut: (hash: string) => boolean = () => false) {
  const rows = new Map<string, Record<string, unknown>>();
  const req = <T>(result: T): IDBRequest<T> => { const r = { result } as unknown as IDBRequest<T>; setTimeout(() => r.onsuccess?.({} as Event), 0); return r; };
  const factory = {
    open: () => {
      const db = {
        createObjectStore: () => {},
        transaction: () => {
          const t = {} as Record<string, unknown> & { oncomplete?: () => void; onabort?: () => void; error?: unknown };
          const store = {
            getAll: () => req([...rows.values()]),
            getAllKeys: () => req([...rows.keys()]),
            put: (v: Record<string, unknown>) => {
              if (failPut(v.hash as string)) { setTimeout(() => { t.error = new Error('quota'); t.onabort?.(); }, 0); return; }
              rows.set(v.hash as string, v);
            },
            delete: (k: string) => { rows.delete(k); },
          };
          t.objectStore = () => store;
          setTimeout(() => t.oncomplete?.(), 5);
          return t;
        },
      };
      const r = { result: db } as unknown as IDBOpenDBRequest;
      setTimeout(() => { r.onupgradeneeded?.({} as IDBVersionChangeEvent); r.onsuccess?.({} as Event); }, 0);
      return r;
    },
  } as unknown as IDBFactory;
  return { factory, rows };
}

describe('F11: the IndexedDB cache against a fake IndexedDB', () => {
  const rec = (hash: string): CachedCatalog => ({ hash, guideCount: 2, raw: G.entries });
  it('stores one record: saving a newer hash evicts the old one', async () => {
    const { factory, rows } = fakeIdb();
    let t = 1;
    const c = createIndexedDbCatalogCache(factory, () => t++);
    await c.save(rec('1111111111111111'));
    await c.save(rec('2222222222222222'));
    expect([...rows.keys()]).toEqual(['2222222222222222']);
    expect((await createIndexedDbCatalogCache(factory).load())?.hash).toBe('2222222222222222');
  });
  it('the old copy stays until the new one is stored: a failed write keeps it', async () => {
    const { factory, rows } = fakeIdb((h) => h === '2222222222222222');
    const c = createIndexedDbCatalogCache(factory);
    await c.save(rec('1111111111111111'));
    await c.save(rec('2222222222222222'));
    expect([...rows.keys()]).toEqual(['1111111111111111']);
    expect((await createIndexedDbCatalogCache(factory).load())?.hash).toBe('1111111111111111');
  });
  it('F6: two overlapping saves end with only the newer one', async () => {
    const { factory, rows } = fakeIdb();
    const c = createIndexedDbCatalogCache(factory);
    await Promise.all([c.save(rec('1111111111111111')), c.save(rec('2222222222222222'))]);
    expect([...rows.keys()]).toEqual(['2222222222222222']);
  });
  it('load takes the newest record by savedAt and ignores malformed rows', async () => {
    const { factory, rows } = fakeIdb();
    rows.set('junk', { hash: 'junk' });
    rows.set('1111111111111111', { ...rec('1111111111111111'), savedAt: 5 });
    rows.set('2222222222222222', { ...rec('2222222222222222'), savedAt: 9 });
    expect((await createIndexedDbCatalogCache(factory).load())?.hash).toBe('2222222222222222');
  });
});

describe('F11: negotiation through a real header, and the remaining paths', () => {
  it('a real version-3 Tracker enables ops 9 and 10; a version-2 Tracker sends only op 8; a version-1 Tracker only op 4', async () => {
    for (const [v, expected] of [[3, [9]], [2, [8]], [1, [4]]] as const) {
      const r = rig({ wire: null });
      r.deliver(trackerBytes(v));
      expect(r.store.wireVersion).toBe(v);
      void r.feed.requestList();
      await new Promise((res) => setTimeout(res, 30));
      r.deliver(trackerBytes(v));
      r.advance(10_000);
      const ops = r.sent.map((m) => m[8]);
      expect(ops.filter((o) => o === 9 || o === 10 || o === 8 || o === 4)[0]).toBe(expected[0]);
      if (v < 3) expect(ops.some((o) => o === 9 || o === 10)).toBe(false);
    }
  });
  it('a Tracker update (not only QuestStarted) asks for a status while the list is in use', async () => {
    const { r } = await cachedRig(2);
    void r.feed.requestList();
    await settle(() => count(r, 10) === 1);
    r.deliver(trackerBytes(3));
    r.advance(STATUS_MIN_INTERVAL_MS + 10);
    expect(count(r, 10)).toBe(2);
  });
  it('a status for a catalog that is not held does not publish and does not trigger an immediate second ask', async () => {
    const r = rig();
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    r.deliver(statusBytes('ffeeddccbbaa9988', 0, 2, [[0, 4, 0], [0, 4, 0]]));
    expect(r.store.fullLog).toBeNull();
    expect(count(r, 9)).toBe(1); // the open-time ask is inside its 6 s
    r.advance(CATALOG_RETRY_MS + 100);
    expect(count(r, 9)).toBe(2);
  });
  it('an ask refused by the request limiter is tried again a second later', async () => {
    const r = rig();
    for (let i = 0; i < 8; i++) r.feed.track('x');
    void r.feed.requestList();
    await new Promise((res) => setTimeout(res, 30));
    expect(count(r, 9)).toBe(0);
    r.advance(2100);
    await settle(() => count(r, 9) === 1);
  });
});

describe('F11: DOM build of 1,200 rows (happy-dom number)', () => {
  it('measures one full render of the list', async () => {
    const entries = mergeCatalogStatus(
      { hash: GOLDEN_HASH, entries: Array.from({ length: 1200 }, (_, i): CatalogEntry => ({
        exclusive: i % 7 === 0, hasCooldown: false, hasReset: false, tier: 1, levelMin: i % 120, levelRec: 0, levelRecMax: 0, levelMax: 0, giverWcid: 0, questId: `quest_${i}`, title: `Synthetic Quest ${i}`, giverName: 'Giver', categories: 0,
        reward: { status: 'derived', random: i % 3 === 0, varies: false, partial: false, lines: ['1,000 XP', 'A Sword of Testing', 'One of 3: A, B, C', 'Plus 5 pyreals'] },
      })) },
      { hash: GOLDEN_HASH, serverNowUnix: NOW, records: Array.from({ length: 1200 }, () => ({ primary: false, started: false, complete: false, cooldown: false, eligible: true, maxSolvesReached: false, kind: 'once' as const, group: 'notStarted' as const, availableAtUnix: 0 })) },
    );
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 60,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    });
    panel.open();
    const src = () => ({ entries, serverNowUnix: NOW });
    const t0 = performance.now();
    panel.update(1, 1, () => buildLogView(null, 0), false, src);
    const first = performance.now() - t0;
    const search = doc.querySelector('.dwql-search') as HTMLInputElement;
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      search.value = i % 2 ? 'quest' : 'Quest 1';
      const t1 = performance.now();
      search.dispatchEvent(new win.Event('input'));
      search.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter' })); // the debounce is bypassed so the rebuild itself is timed
      times.push(performance.now() - t1);
    }
    expect(doc.querySelectorAll('.dwql-row').length).toBeGreaterThan(0);
    // A status refresh: the same catalog, a few records changed, as a new array.
    search.value = '';
    search.dispatchEvent(new win.Event('input'));
    const refreshed = entries.map((e, i) => (i % 97 === 0 ? { ...e, started: !e.started, group: e.started ? 'notStarted' as const : 'progress' as const } : e));
    const t2 = performance.now();
    panel.update(2, 2, () => buildLogView(null, 0), false, () => ({ entries: refreshed, serverNowUnix: NOW }));
    const statusMs = performance.now() - t2;
    console.log(`DOM build, 1,200 rows with 4 reward lines each, happy-dom: first render ${first.toFixed(1)} ms; search redraws ${times.map((x) => x.toFixed(1)).join(', ')} ms; status redraw ${statusMs.toFixed(1)} ms`);
    expect(first).toBeLessThan(30_000);
  });
});

describe('Quest List: debounced search and incremental rows (happy-dom)', () => {
  const mkEntries = (n: number, started: (i: number) => boolean = () => false): ReturnType<typeof mergeCatalogStatus> => mergeCatalogStatus(
    { hash: GOLDEN_HASH, entries: Array.from({ length: n }, (_, i): CatalogEntry => ({
      exclusive: false, hasCooldown: false, hasReset: false, tier: 1, levelMin: i % 40, levelRec: 0, levelRecMax: 0, levelMax: 0, giverWcid: 0, questId: `quest_${i}`, title: `Synthetic Quest ${i}`, giverName: '', categories: 0,
      reward: { status: 'derived', random: false, varies: false, partial: false, lines: ['1,000 XP', 'A Sword', 'One of 2: A, B', 'Plus 5 pyreals'] },
    })) },
    { hash: GOLDEN_HASH, serverNowUnix: NOW, records: Array.from({ length: n }, (_, i) => ({ primary: false, started: started(i), complete: false, cooldown: false, eligible: true, maxSolvesReached: false, kind: 'once' as const, group: (started(i) ? 'progress' : 'notStarted') as 'progress' | 'notStarted', availableAtUnix: 0 })) },
  );
  async function mountList(entriesRef: { v: ReturnType<typeof mkEntries>; tracked?: string }) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 100,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
    });
    panel.open();
    let rev = 1;
    const update = (): void => panel.update(rev * 1000, rev++, () => buildLogView(null, 0), false, () => ({ entries: entriesRef.v, serverNowUnix: NOW, trackedId: entriesRef.tracked }));
    update();
    const body = doc.querySelector('.dwql-body') as HTMLElement;
    const search = doc.querySelector('.dwql-search') as HTMLInputElement;
    const rows = (): HTMLElement[] => [...doc.querySelectorAll<HTMLElement>('.dwql-row')];
    const type = (v: string): void => { search.value = v; search.dispatchEvent(new win.Event('input')); };
    return { win, doc, panel, update, body, search, rows, type };
  }

  it('draws one page of rows, not the whole catalog, and a keystroke redraw stays inside that page', async () => {
    vi.useFakeTimers();
    try {
      const ref = { v: mkEntries(1200) };
      const m = await mountList(ref);
      expect(m.rows().length).toBe(LIST_PAGE_ROWS);
      m.type('quest 1');
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 5);
      expect(m.rows().length).toBeLessThanOrEqual(LIST_PAGE_ROWS);
      expect(m.rows().length).toBeGreaterThan(0);
      expect(m.rows().every((r) => /^Synthetic Quest 1/.test(r.querySelector('.dwql-name')!.textContent!))).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  /** happy-dom has no layout: give an element scroll geometry the test controls. */
  const geometry = (el: HTMLElement, g: { scrollHeight: number; clientHeight: number; scrollTop: number }): void => {
    Object.defineProperty(el, 'scrollHeight', { get: () => g.scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { get: () => g.clientHeight, configurable: true });
    Object.defineProperty(el, 'scrollTop', { get: () => g.scrollTop, set: (v: number) => { g.scrollTop = v; }, configurable: true });
  };

  it('scrolling near the end reveals the next page; a scroll far from the end does not; drawn rows are kept', async () => {
    const ref = { v: mkEntries(1200) };
    const m = await mountList(ref);
    const g = { scrollHeight: 6000, clientHeight: 400, scrollTop: 0 };
    geometry(m.body, g);
    const first = m.rows()[0];
    m.body.dispatchEvent(new m.win.Event('scroll')); // at the top: 5,200 px from the end
    expect(m.rows().length).toBe(LIST_PAGE_ROWS);
    g.scrollTop = 5000; // 600 px from the end: still outside the margin
    m.body.dispatchEvent(new m.win.Event('scroll'));
    expect(m.rows().length).toBe(LIST_PAGE_ROWS);
    g.scrollTop = 5400; // within 300 px of the end
    m.body.dispatchEvent(new m.win.Event('scroll'));
    expect(m.rows().length).toBe(LIST_PAGE_ROWS * 2);
    expect(m.rows()[0]).toBe(first);
  });

  it('a page that does not overflow the box is followed by the next page until it does', async () => {
    const ref = { v: mkEntries(200) };
    const m = await mountList(ref);
    // Rows are short and the window tall: 500 px of content in a 400 px box never scrolls, so no scroll event could ask for more.
    geometry(m.body, { scrollHeight: 500, clientHeight: 400, scrollTop: 0 });
    m.update();
    m.type('quest'); m.search.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'Enter' }));
    expect(m.rows().length).toBe(200); // the stubbed geometry never grows, so every page was appended
  });

  it('End draws every remaining page and jumps to the last match', async () => {
    const ref = { v: mkEntries(500) };
    const m = await mountList(ref);
    const g = { scrollHeight: 90_000, clientHeight: 400, scrollTop: 0 };
    geometry(m.body, g);
    expect(m.rows().length).toBe(LIST_PAGE_ROWS);
    m.rows()[0].querySelector('button')!.focus();
    m.body.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(m.rows().length).toBe(500);
    expect(m.rows().at(-1)!.dataset.questId).toBe('quest_79'); // the last match in list order (level, then title)
    expect(g.scrollTop).toBe(90_000);
  });

  it('the tracked quest stays drawn even when it falls past the first page, with its group header', async () => {
    const ref = { v: mkEntries(500, (i) => i === 400), tracked: 'quest_400' };
    const m = await mountList(ref);
    expect(m.rows().length).toBe(LIST_PAGE_ROWS); // the tracked row sorts first in its group, so the page is full of it plus 59
    const ids = m.rows().map((r) => r.dataset.questId);
    expect(ids).toContain('quest_400');
    const ref2 = { v: mkEntries(500), tracked: 'quest_450' }; // tracked sorts first in the only group: it is on the first page
    const m2 = await mountList(ref2);
    expect(m2.rows()[0].dataset.questId).toBe('quest_450');
    // A tracked row that would sort beyond the page: another group's rows fill the page first.
    const ref3 = { v: mkEntries(500, (i) => i < 100), tracked: 'quest_450' };
    const m3 = await mountList(ref3);
    const ids3 = m3.rows().map((r) => r.dataset.questId);
    expect(ids3.length).toBe(LIST_PAGE_ROWS + 1);
    expect(ids3.at(-1)).toBe('quest_450');
    const headers = [...m3.doc.querySelectorAll('.dwql-group')].map((x) => x.textContent);
    expect(headers).toEqual(['In progress  100', 'Not started  400']); // the tracked row's group has its header
    expect(m3.doc.querySelector('.dwql-tracked')!.textContent).toBe('Synthetic Quest 450');
  });

  it('typing then closing and reopening within the debounce leaves no stale filter', async () => {
    vi.useFakeTimers();
    try {
      const ref = { v: mkEntries(300) };
      const m = await mountList(ref);
      m.type('quest 2'); // timer pending
      m.panel.close();
      m.panel.open();
      m.update();
      const body = m.doc.querySelector('.dwql-body') as HTMLElement;
      const rebuild = vi.spyOn(m.panel as unknown as { placeNodes(): void }, 'placeNodes');
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 5);
      expect(rebuild).not.toHaveBeenCalled(); // the old timer never fired
      expect((m.doc.querySelector('.dwql-search') as HTMLInputElement).value).toBe('');
      expect(m.rows().length).toBe(LIST_PAGE_ROWS); // unfiltered
    } finally { vi.useRealTimers(); }
  });

  it('5 fast keystrokes cause one rebuild; Enter and an emptied box apply at once', async () => {
    vi.useFakeTimers();
    try {
      const ref = { v: mkEntries(300) };
      const m = await mountList(ref);
      const rebuild = vi.spyOn(m.panel as unknown as { placeNodes(): void }, 'placeNodes');
      for (const v of ['q', 'qu', 'que', 'ques', 'quest 2']) { m.type(v); vi.advanceTimersByTime(30); }
      expect(rebuild).toHaveBeenCalledTimes(0);
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 5);
      expect(rebuild).toHaveBeenCalledTimes(1);
      m.type('quest 3');
      m.search.dispatchEvent(new m.win.KeyboardEvent('keydown', { key: 'Enter' }));
      expect(rebuild).toHaveBeenCalledTimes(2); // Enter: at once
      vi.advanceTimersByTime(500);
      expect(rebuild).toHaveBeenCalledTimes(2); // and the pending timer is gone
      m.type('');
      expect(rebuild).toHaveBeenCalledTimes(3); // cleared: at once
    } finally { vi.useRealTimers(); }
  });

  it('group headers, the tracked highlight and focus survive a status redraw, and unchanged rows are not rebuilt', async () => {
    const ref = { v: mkEntries(200, (i) => i % 10 === 0), tracked: 'quest_20' };
    const m = await mountList(ref);
    const headers = (): string[] => [...m.doc.querySelectorAll('.dwql-group')].map((g) => g.textContent!);
    expect(headers()).toEqual(['In progress  20', 'Not started  180']);
    expect(m.doc.querySelector('.dwql-tracked')!.textContent).toBe('Synthetic Quest 20');
    const before = new Map(m.rows().map((r) => [r.dataset.questId!, r]));
    const focused = m.rows().find((r) => r.dataset.questId === 'quest_10')!.querySelector('button') as HTMLElement;
    focused.focus();
    // quest_30 stops and quest_1 starts: two records change.
    ref.v = mkEntries(200, (i) => (i % 10 === 0 && i !== 30) || i === 1);
    m.update();
    expect(headers()).toEqual(['In progress  20', 'Not started  180']);
    expect(m.doc.querySelector('.dwql-tracked')!.textContent).toBe('Synthetic Quest 20');
    const after = new Map(m.rows().map((r) => [r.dataset.questId!, r]));
    expect(after.get('quest_10')).toBe(before.get('quest_10')); // unchanged: the same element
    expect(after.get('quest_20')).toBe(before.get('quest_20'));
    expect(m.doc.activeElement).toBe(focused);
    const inProgress = m.rows().slice(0, 20).map((r) => r.dataset.questId); // the first group is In progress (20 rows)
    expect(inProgress).toContain('quest_1'); // quest_1 moved into it
    expect(inProgress).not.toContain('quest_30'); // quest_30 left it
    expect(after.get('quest_1')).not.toBe(before.get('quest_1')); // its row text changed with the start, so it is rebuilt
    expect(after.get('quest_1')!.querySelector('.dwql-subtext')!.textContent).toBe('In progress, one-time');
  });
});

describe('Quest List: row cache and focus', () => {
  const entry = (i: number, over: Partial<CatalogEntry['reward']> = {}): CatalogEntry => ({
    exclusive: false, hasCooldown: false, hasReset: false, tier: 1, levelMin: 0, levelRec: 0, levelRecMax: 0, levelMax: 0, giverWcid: 0, questId: `q${i}`, title: `Quest ${i}`, giverName: '', categories: 0,
    reward: { status: 'derived', random: false, varies: false, partial: false, lines: ['100 XP', 'A Ring'], ...over },
  });
  const status = (n: number) => Array.from({ length: n }, () => ({ primary: false, started: false, complete: false, cooldown: false, eligible: true, maxSolvesReached: false, kind: 'once' as const, group: 'notStarted' as const, availableAtUnix: 0 }));
  const build = (cats: CatalogEntry[]) => mergeCatalogStatus({ hash: GOLDEN_HASH, entries: cats }, { hash: GOLDEN_HASH, serverNowUnix: NOW, records: status(cats.length) });
  async function listOf(initial: CatalogEntry[]) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 100,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false,
      loadPrefs: () => ({ ...DEFAULT_LIST_PREFS, folded: { ...DEFAULT_FOLDS, unavailable: false } }), // a row is raised above the player's level below
    });
    panel.open();
    let rev = 1;
    const state = { entries: build(initial), tracked: undefined as string | undefined };
    const update = (): void => panel.update(rev * 1000, rev++, () => buildLogView(null, 0), false, () => ({ entries: state.entries, serverNowUnix: NOW, trackedId: state.tracked }));
    update();
    const row = (id: string): HTMLElement => [...doc.querySelectorAll<HTMLElement>('.dwql-row')].find((r) => r.dataset.questId === id)!;
    return { doc, panel, state, update, row };
  }

  it('a row whose content changed is rebuilt with the new text; a sibling stays the same element', async () => {
    const m = await listOf([entry(1), entry(2)]);
    const sibling = m.row('q2');
    const expectChanged = (id: string, text: string, before: HTMLElement): HTMLElement => {
      const now = m.row(id);
      expect(now).not.toBe(before);
      expect(now.textContent).toContain(text);
      expect(m.row('q2')).toBe(sibling);
      return now;
    };
    let r1 = m.row('q1');
    m.state.entries = build([entry(1, { lines: ['100 XP', 'A Brand New Ring'] }), entry(2)]);
    m.update();
    r1 = expectChanged('q1', 'A Brand New Ring', r1);
    m.state.entries = build([entry(1, { lines: ['100 XP', 'A Brand New Ring'], random: true }), entry(2)]);
    m.update();
    r1 = expectChanged('q1', 'Chance', r1);
    m.state.tracked = 'q1';
    m.update();
    r1 = expectChanged('q1', 'Tracking', r1);
    expect(r1.querySelector('.dwql-tracked')).toBeTruthy();
    m.state.entries = build([{ ...entry(1, { lines: ['100 XP', 'A Brand New Ring'], random: true }), levelMin: 150 }, entry(2)]);
    m.update();
    expectChanged('q1', 'Lv 150+', r1);
  });

  it('focus moves to the matching control when the focused row is rebuilt', async () => {
    const m = await listOf([entry(1), entry(2)]);
    const btn = m.row('q1').querySelector('button') as HTMLElement;
    btn.focus();
    expect(m.doc.activeElement).toBe(btn);
    m.state.entries = build([entry(1, { lines: ['changed'] }), entry(2)]);
    m.update();
    const rebuilt = m.row('q1').querySelector('button') as HTMLElement;
    expect(rebuilt).not.toBe(btn);
    expect(m.doc.activeElement).toBe(rebuilt);
  });

  it('close drops the row cache (no detached rows stay referenced)', async () => {
    const m = await listOf([entry(1), entry(2)]);
    const cache = (m.panel as unknown as { rowCache: Map<string, unknown> }).rowCache;
    expect(cache.size).toBe(2);
    m.panel.close();
    expect(cache.size).toBe(0);
  });
});

describe('F-A: a late install after a give-up recovers on its own', () => {
  it('chunks arriving after the cap still install, ask for the status, and publish the list', async () => {
    const r = rig();
    const c = await catalogOf(specs(3));
    void r.feed.requestList();
    await settle(() => count(r, 9) === 1);
    r.deliver(stateBytes(c.hash, 3));
    for (let i = 0; i < 3; i++) r.advance(CATALOG_RETRY_MS + 100);
    expect(r.store.listStalled).toBe(true);
    r.deliver(chunkBytes(c.hash, 0, 1, 3, c.raws)); // the server's chunks finally arrive
    await settle(() => r.feed.catalog.catalog !== null);
    await settle(() => count(r, 10) >= 1);
    r.deliver(statusBytes(c.hash, 0, 3, [[0, 4, 0], [0, 4, 0], [0, 4, 0]]));
    expect(r.store.fullLog?.length).toBe(3);
    expect(r.store.listStalled).toBe(false);
    r.advance(1500);
    r.deliver(trackerBytes(3));
    r.advance(1500);
    expect(count(r, 10)).toBeGreaterThanOrEqual(2); // later Tracker updates ask again
  });
});
