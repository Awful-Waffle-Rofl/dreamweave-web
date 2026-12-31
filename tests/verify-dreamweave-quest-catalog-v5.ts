/**
 * DreamWeave quest tracker wire v5 (ACE Docs/WebClient/quest-tracker-v5.md): the goldens copied byte-exact from the contract, the season
 * tail (seasonKind 0/1/2 and the window), status bit7 (OutOfSeason), quest block bit7 (SeasonClosed), v4 left unchanged, the HUD view,
 * and the Quest List rows (phrase table, dim, no Track, sort, hide pref). All data below is synthetic.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  QUEST_TRACKER_UPDATE, QUEST_TRACKER_WIRE_VERSION, buildSubscribe, parseQuestTrackerUpdate, readCatalogEntry, type LogEntry, type QuestTrackerCatalogChunk, type QuestTrackerCatalogState,
  type QuestTrackerStatus, type QuestTrackerTracker, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { catalogHashOf, mergeCatalogStatus, webCryptoDigest } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import {
  DEFAULT_LIST_PREFS, buildListView, parseListPrefs, pickFilteredRandom, seasonDateLabel, seasonPhase, seasonRowText, type ListOptions,
} from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { createIndexedDbCatalogCache, createMemoryCatalogCache, type CatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel, type ListSource } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { loadDomWindow } from './_harness/dom.js';
import { TRACKER_SEASON_CLOSED_TEXT, buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v5-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = fromHex(m[2]);
}
const GOLDEN_HASH = '44ddad69faceed68';
const SERVER_NOW = 1795000000;
const HOLIDAY_START = 1796360460; // 2026-12-04T05:01Z
const HOLIDAY_END = 1798865940; // 2027-01-02T04:59Z

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};

describe('v5 goldens (byte-exact from the contract)', () => {
  it('the Subscribe carries the current wire version (v5 stays parsed)', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(11);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([11, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('CatalogState parses with header version 5', () => {
    expect(ok(G.catalogState) as QuestTrackerCatalogState).toMatchObject({ version: 5, kind: 'catalogState', hash: GOLDEN_HASH, guideCount: 2, rewardsPending: true });
  });
  it('the chunk parses both season tails and hashes to the v5 contract hash', async () => {
    const m = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    expect(m).toMatchObject({ version: 5, kind: 'catalogChunk', hash: GOLDEN_HASH, chunkIndex: 0, chunkCount: 1, totalGuides: 2 });
    expect(m.entries.map((x) => x.questId)).toEqual(['TrainingAcademy', 'Mite_Maze']);
    expect(m.entries.map((x) => x.requiresGuides)).toEqual([[], ['TrainingAcademy']]);
    expect(m.entries[0].season).toEqual({}); // seasonKind 1: seasonal, no window
    expect(m.entries[1].season).toEqual({ window: { startUnix: HOLIDAY_START, endUnix: HOLIDAY_END } }); // seasonKind 2
    expect(m.raw.map((r) => r.length)).toEqual([0x97 + 2, 0x46 + 2]);
    expect(await catalogHashOf(webCryptoDigest, m.raw)).toBe(GOLDEN_HASH);
    expect(toHex(Uint8Array.from(m.raw.flatMap((r) => Array.from(r))))).toBe(toHex(G.entries));
  });
  it('the status parses bit7: OutOfSeason with Locked on record 1, neither on the Complete and Cooldown record 2', () => {
    const m = ok(G.status) as QuestTrackerStatus;
    expect(m).toMatchObject({ version: 5, kind: 'status', hash: GOLDEN_HASH, firstIndex: 0, total: 2 });
    expect(m.records[0]).toMatchObject({ locked: true, outOfSeason: true, started: false, complete: false, kind: 'once', group: 'notStarted' });
    expect(m.records[1]).toMatchObject({ locked: false, outOfSeason: false, complete: true, cooldown: true, kind: 'daily', group: 'repeatable', availableAtUnix: 1795003600 });
  });
  it('the tracker update parses quest block bit7 as seasonClosed, with the rest of the block intact', () => {
    const m = ok(G.tracker) as QuestTrackerTracker;
    expect(m).toMatchObject({ version: 5, kind: 'tracker', serverNowUnix: SERVER_NOW });
    expect(m.quest).toMatchObject({ hasQuest: true, complete: false, seasonClosed: true, questId: 'HollyQuest', title: 'Holly Jolly Helper', kind: 'once' });
    expect(m.steps.map((s) => [s.state, s.text])).toEqual([['current', 'Find Santa']]);
    expect(m.pin).toBeNull();
  });
  it('merging puts season and outOfSeason on the list entries', () => {
    const chunk = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    const status = ok(G.status) as QuestTrackerStatus;
    const merged = mergeCatalogStatus({ hash: GOLDEN_HASH, entries: chunk.entries }, { hash: GOLDEN_HASH, records: status.records, serverNowUnix: SERVER_NOW });
    expect(merged.map((x) => [x.questId, x.season, x.outOfSeason])).toEqual([
      ['TrainingAcademy', {}, true], ['Mite_Maze', { window: { startUnix: HOLIDAY_START, endUnix: HOLIDAY_END } }, false],
    ]);
  });
  it('the request goldens are the unchanged hash-tail requests, carrying the v5 hash', () => {
    expect(toHex(G.requestCatalog)).toBe('0100000009000000000044ddad69faceed68');
    expect(toHex(G.requestStatus)).toBe('010000000a000000000044ddad69faceed68');
  });
  it('a cached v5 run reads back with readCatalogEntry (season tail on), and a v4 reader of the same bytes sees no season', () => {
    const dv = new DataView(G.entries.buffer, G.entries.byteOffset, G.entries.byteLength);
    const a = readCatalogEntry(dv, G.entries, 0, 'e0', true, true);
    const b = readCatalogEntry(dv, G.entries, a.next, 'e1', true, true);
    expect([a.entry.season, b.entry.season?.window?.endUnix, b.next]).toEqual([{}, HOLIDAY_END, G.entries.length]);
    const v4 = readCatalogEntry(dv, G.entries, 0, 'e0', true, false);
    expect(v4.entry.season).toBeUndefined();
    expect(v4.next).toBe(a.next); // the entry is skipped by its length either way
  });
  it('seasonKind 0 is one byte and reads as all-year; an unknown kind byte is no season and the entry is skipped by its length', () => {
    const chunk = Uint8Array.from(G.catalogChunk);
    const first = 12 + 14 + 2 + 0x97 - 1; // the first entry's last byte: its seasonKind
    expect(chunk[first]).toBe(1);
    chunk[first] = 0;
    expect((ok(chunk) as QuestTrackerCatalogChunk).entries[0].season).toBeUndefined();
    chunk[first] = 3;
    const m = ok(chunk) as QuestTrackerCatalogChunk; // does not throw: the chunk still parses
    expect(m.entries.map((x) => x.questId)).toEqual(['TrainingAcademy', 'Mite_Maze']);
    expect(m.entries[0].season).toBeUndefined();
    expect(m.entries[1].season).toEqual({ window: { startUnix: HOLIDAY_START, endUnix: HOLIDAY_END } }); // the next entry is intact
  });
  it('v4 headers on the same bytes never read the tail or bit7 (a v4 server does not set them)', () => {
    const status = Uint8Array.from(G.status);
    status[0] = 4;
    expect((ok(status) as QuestTrackerStatus).records.every((r) => r.outOfSeason === undefined)).toBe(true);
    const tracker = Uint8Array.from(G.tracker);
    tracker[0] = 4;
    expect((ok(tracker) as QuestTrackerTracker).quest.seasonClosed).toBeUndefined();
    const chunk = Uint8Array.from(G.catalogChunk);
    chunk[0] = 4;
    expect((ok(chunk) as QuestTrackerCatalogChunk).entries.every((x) => x.season === undefined)).toBe(true);
  });
  it('the v4 goldens still parse unchanged', () => {
    const v4 = readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v4-golden.hex'), 'utf8');
    const m = ok(fromHex(/status: ([0-9a-f]+)/.exec(v4)![1])) as QuestTrackerStatus;
    expect(m.version).toBe(4);
    expect(m.records[0]).toMatchObject({ locked: true });
    expect(m.records.every((r) => r.outOfSeason === undefined)).toBe(true);
  });
});

describe('season phrases (the v5 doc table and goldens)', () => {
  const win = { startUnix: HOLIDAY_START, endUnix: HOLIDAY_END };
  it('date labels use a fixed UTC-5 offset and English months', () => {
    expect(seasonDateLabel(HOLIDAY_START)).toBe('Dec 4');
    expect(seasonDateLabel(HOLIDAY_END)).toBe('Jan 1');
    expect(seasonDateLabel(1790830860)).toBe('Oct 1');
    expect(seasonDateLabel(1793595540)).toBe('Nov 1');
    expect(seasonDateLabel(1775019660)).toBe('Apr 1');
    expect(seasonDateLabel(1777697940)).toBe('May 1');
    expect(seasonDateLabel(1798761600)).toBe('Dec 31');
    expect(seasonDateLabel(1801562340)).toBe('Feb 2');
    expect(seasonDateLabel(1796360399)).toBe('Dec 3'); // 04:59:59Z is still the previous Eastern day
    expect(seasonDateLabel(1796360400)).toBe('Dec 4'); // 05:00:00Z is Eastern midnight
  });
  it('phase boundaries for the holiday window', () => {
    expect([1796360459, 1796360460, 1798865940, 1798865941].map((n) => seasonPhase(n, win))).toEqual(['upcoming', 'open', 'open', 'ended']);
    expect(seasonPhase(SERVER_NOW, undefined)).toBe('none');
  });
  it('every row phrase of the golden table', () => {
    const t = (season: { window?: typeof win }, out: boolean, now: number): string => seasonRowText(season, out, now);
    expect(t({ window: win }, true, HOLIDAY_START - 86400)).toBe('Out of season - returns Dec 4');
    expect(t({ window: win }, true, HOLIDAY_START + 86400)).toBe('Out of season - event not running');
    expect(t({ window: win }, true, HOLIDAY_END + 86400)).toBe('Out of season - not scheduled');
    expect(t({}, true, HOLIDAY_START)).toBe('Out of season - not scheduled');
    expect(t({ window: win }, false, HOLIDAY_START + 86400)).toBe('Seasonal until Jan 1');
    expect(t({}, false, HOLIDAY_START)).toBe('Seasonal');
    expect(t({ window: win }, false, HOLIDAY_END + 86400)).toBe('Seasonal');
  });
});

describe('HUD view', () => {
  const state = (q: Partial<QuestTrackerTracker['quest']>) => {
    const m = ok(G.tracker) as QuestTrackerTracker;
    return { quest: { ...m.quest, ...q }, steps: m.steps, pin: null, serverNowUnix: SERVER_NOW, skewSec: 0 };
  };
  it('seasonClosed reaches the view while not complete, and never on a complete quest or below v5', () => {
    expect(buildTrackerView(state({}), false, SERVER_NOW * 1000).seasonClosed).toBe(true);
    expect(buildTrackerView(state({ complete: true }), false, SERVER_NOW * 1000).seasonClosed).toBe(false);
    expect(buildTrackerView(state({ seasonClosed: undefined }), false, SERVER_NOW * 1000).seasonClosed).toBe(false);
    expect(TRACKER_SEASON_CLOSED_TEXT).toBe("Out of season: this quest's NPCs are gone until the event returns.");
  });
});

// ---- the list
function e(over: Partial<LogEntry> = {}): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId: 'q', title: 'Quest', kind: 'once', maxSolvesReached: false, ...over,
  };
}
const opts = (over: Partial<ListOptions> = {}): ListOptions => ({
  playerLevel: 50, serverNowUnix: SERVER_NOW, hideAbove: false, search: '', ...over,
});
const rowOf = (entries: LogEntry[], id: string, o: Partial<ListOptions> = {}) =>
  buildListView(entries, opts(o)).groups.flatMap((g) => g.rows).find((r) => r.questId === id);
const WIN = { window: { startUnix: HOLIDAY_START, endUnix: HOLIDAY_END } };

describe('season rows in the list model', () => {
  it('an out-of-season row shows its phrase from the window and the header clock, is dimmed, and has no Track', () => {
    const up = rowOf([e({ season: WIN, outOfSeason: true, eligible: false })], 'q', { serverNowUnix: HOLIDAY_START - 86400 })!;
    expect(up).toMatchObject({ subText: 'Out of season - returns Dec 4', dim: true, canTrack: false, outOfSeason: true, locked: false });
    expect(rowOf([e({ season: WIN, outOfSeason: true })], 'q', { serverNowUnix: HOLIDAY_START + 86400 })!.subText).toBe('Out of season - event not running');
    expect(rowOf([e({ season: WIN, outOfSeason: true })], 'q', { serverNowUnix: HOLIDAY_END + 86400 })!.subText).toBe('Out of season - not scheduled');
    expect(rowOf([e({ season: {}, outOfSeason: true })], 'q')!.subText).toBe('Out of season - not scheduled');
  });
  it('an in-season row reads Seasonal / Seasonal until and stays trackable and undimmed', () => {
    expect(rowOf([e({ season: WIN, outOfSeason: false })], 'q', { serverNowUnix: HOLIDAY_START + 86400 })).toMatchObject({ subText: 'Seasonal until Jan 1', dim: false, canTrack: true, outOfSeason: false });
    expect(rowOf([e({ season: {}, outOfSeason: false })], 'q')!.subText).toBe('Seasonal');
    expect(rowOf([e({ season: WIN, outOfSeason: false })], 'q', { serverNowUnix: HOLIDAY_END + 86400 })!.subText).toBe('Seasonal');
  });
  it('a started row keeps its usual text and a Complete row shows no season text', () => {
    expect(rowOf([e({ season: WIN, started: true })], 'q', { serverNowUnix: HOLIDAY_START + 86400 })!.subText).toBe('In progress, one-time');
    expect(rowOf([e()], 'q')!.subText).toBe('Ready to start, one-time');
    expect(rowOf([e({ season: WIN, complete: true, outOfSeason: true })], 'q')).toMatchObject({ subText: 'Completed', dim: false, outOfSeason: false });
  });
  it('Locked wins over OutOfSeason for the text; both dim and neither can be tracked', () => {
    const r = rowOf([e({ questId: 'a', title: 'Alpha' }), e({ questId: 'q', season: WIN, outOfSeason: true, locked: true, requiresGuides: ['a'] })], 'q')!;
    expect(r).toMatchObject({ subText: 'Requires: Alpha', dim: true, canTrack: false, locked: true, outOfSeason: true });
  });
  it('out-of-season rows sort with the locked ones, after open rows', () => {
    const v = buildListView([
      e({ questId: 'oos', title: 'A out', outOfSeason: true, season: {} }), e({ questId: 'lock', title: 'B locked', locked: true }),
      e({ questId: 'open', title: 'Z open' }), e({ questId: 'open2', title: 'Y open', levelMin: 5 }),
    ], opts());
    expect(v.groups[0].rows.map((r) => r.questId)).toEqual(['open', 'open2', 'oos', 'lock']);
  });
  it('the client random never picks an out-of-season row (canTrack, not Eligible)', () => {
    const list = [e({ questId: 'oos', outOfSeason: true, season: {}, eligible: true }), e({ questId: 'ok', title: 'Fine' })];
    for (const r of [0, 0.5, 0.99]) expect(pickFilteredRandom(list, opts(), () => r)).toBe('ok');
    expect(pickFilteredRandom([list[0]], opts())).toBeNull();
  });
  it('hideOutOfSeason leaves the row out but keeps the tracked one and Complete ones', () => {
    const list = [e({ questId: 'oos', outOfSeason: true, season: {} }), e({ questId: 'ok', title: 'Fine' }), e({ questId: 'done', complete: true, outOfSeason: true, season: {} })];
    expect(buildListView(list, opts({ hideOutOfSeason: true })).groups.flatMap((g) => g.rows.map((r) => r.questId))).toEqual(['done', 'ok']); // Complete is above Not started
    expect(buildListView(list, opts({ hideOutOfSeason: true, trackedId: 'oos' })).groups.flatMap((g) => g.rows.map((r) => r.questId))).toContain('oos');
    expect(buildListView(list, opts()).groups.flatMap((g) => g.rows.map((r) => r.questId))).toContain('oos');
  });
  it('the pref reads defensively and is absent unless on', () => {
    expect(parseListPrefs(JSON.stringify({ v: 2, hideOutOfSeason: false })).hideOutOfSeason).toBe(false);
    expect(parseListPrefs(JSON.stringify({ v: 2, hideOutOfSeason: 'no' })).hideOutOfSeason).toBe(true);
    expect(parseListPrefs(null).hideOutOfSeason).toBe(true);
  });
});

// ---- the feed and the catalog cache on a v5 session (the v4 rig of verify-dreamweave-quest-catalog-v4.ts, wire 5)
function rig(opts: { wire: 4 | 5; cache?: CatalogCache }) {
  const sent: Uint8Array[] = [];
  const store = new QuestTrackerStore(() => 1_000_000);
  const cache = opts.cache ?? createMemoryCatalogCache();
  const feed = new QuestTrackerFeed({
    store, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => 1_000_000, catalogCache: cache,
    schedule: () => () => {},
  });
  feed.subscribeOnce();
  sent.length = 0;
  store.noteWireVersion(opts.wire);
  const deliver = (payload: Uint8Array): void => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); };
  return { feed, store, sent, deliver, cache };
}
const settle = async (cond: () => boolean): Promise<void> => { await vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, { timeout: 5000, interval: 5 }); };
const seasons = (r: ReturnType<typeof rig>) => r.feed.catalog.catalog!.entries.map((x) => x.season);
const HOLIDAY = { window: { startUnix: HOLIDAY_START, endUnix: HOLIDAY_END } };

/** A hand-rolled IndexedDB (one object store keyed by `hash`), the shape verify-dreamweave-quest-catalog-v3.ts uses for the F11 cases. */
function fakeIdb() {
  const rows = new Map<string, Record<string, unknown>>();
  const req = <T>(result: T): IDBRequest<T> => { const r = { result } as unknown as IDBRequest<T>; setTimeout(() => r.onsuccess?.({} as Event), 0); return r; };
  const factory = {
    open: () => {
      const db = {
        createObjectStore: () => {},
        transaction: () => {
          const t = {} as Record<string, unknown> & { oncomplete?: () => void };
          const store = {
            getAll: () => req([...rows.values()]), getAllKeys: () => req([...rows.keys()]),
            put: (v: Record<string, unknown>) => { rows.set(v.hash as string, v); }, delete: (k: string) => { rows.delete(k); },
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

describe('the v5 feed and the catalog cache', () => {
  it('a v5 session loads the list through op 9 and op 10, and the held entries carry the season', async () => {
    const r = rig({ wire: 5 });
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    expect(r.sent.map((m) => m[8])).toEqual([9]);
    r.deliver(G.catalogChunk);
    await settle(() => r.feed.catalog.catalog?.hash === GOLDEN_HASH);
    expect(seasons(r)).toEqual([{}, HOLIDAY]);
    await settle(() => r.sent.some((m) => m[8] === 10));
    expect(r.sent.some((m) => m[8] === 4 || m[8] === 8)).toBe(false);
  });
  it('a verified v5 download is cached with its wire version', async () => {
    const r = rig({ wire: 5 });
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    r.deliver(G.catalogChunk);
    await settle(() => r.feed.catalog.catalog?.hash === GOLDEN_HASH);
    await vi.waitFor(async () => { if ((await r.cache.load()) === null) throw new Error('not yet'); }, { timeout: 5000, interval: 5 });
    expect(await r.cache.load()).toMatchObject({ hash: GOLDEN_HASH, wire: 5 });
  });
  it('a cached v5 catalog reads back with its season tails (a record saved with wire 5)', async () => {
    const cache = createMemoryCatalogCache();
    await cache.save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries, wire: 5 });
    const r = rig({ wire: 5, cache });
    void r.feed.requestList();
    await settle(() => r.feed.catalog.catalog !== null);
    expect(seasons(r)).toEqual([{}, HOLIDAY]);
    expect(r.feed.catalog.catalog!.entries.map((x) => x.requiresGuides)).toEqual([[], ['TrainingAcademy']]);
    expect(toHex(r.sent[0].subarray(14))).toBe(GOLDEN_HASH); // op 9 presents the held hash
  });
  it('wire 5 survives a save and a load through the IndexedDB cache, and the loaded run keeps its season', async () => {
    const { factory } = fakeIdb();
    await createIndexedDbCatalogCache(factory).save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries, wire: 5 });
    const loaded = await createIndexedDbCatalogCache(factory).load();
    expect(loaded).toMatchObject({ hash: GOLDEN_HASH, wire: 5 });
    const r = rig({ wire: 5, cache: createIndexedDbCatalogCache(factory) });
    void r.feed.requestList();
    await settle(() => r.feed.catalog.catalog !== null);
    expect(seasons(r)).toEqual([{}, HOLIDAY]);
  });
});

// ---- the panel (DOM): the Track button and the Hide out of season checkbox
describe('out-of-season rows in the panel (DOM)', () => {
  async function make(over: { loadPrefs?: () => ReturnType<typeof parseListPrefs> } = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const prefs: unknown[] = [];
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: () => {}, random: () => {}, requestList: () => true, playerLevel: () => 50,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false, savePrefs: (p) => prefs.push(p),
      loadPrefs: () => ({ ...DEFAULT_LIST_PREFS, hideAbove: false, hideLocked: false, hideOutOfSeason: false }), ...over,
    });
    const root = () => doc.getElementById(QUEST_LOG_ROOT_ID)!;
    const src = (entries: LogEntry[]): (() => ListSource | null) => () => ({ entries, serverNowUnix: HOLIDAY_START - 86400 });
    const none = () => buildLogView(null, 0);
    return { win, panel, prefs, root, src, none };
  }
  const row = (root: HTMLElement, id: string) => root.querySelector(`[data-quest-id="${id}"]`) as HTMLElement | null;
  const list = (): LogEntry[] => [e({ questId: 'oos', title: 'Holly', season: WIN, outOfSeason: true }), e({ questId: 'open', title: 'Open quest' })];
  const box = (root: HTMLElement): HTMLInputElement =>
    [...root.querySelectorAll('label.dwql-check')].find((l) => l.textContent === 'Hide out of season')!.querySelector('input') as HTMLInputElement;

  it('an out-of-season row is dimmed, shows its phrase and has no Track button; the open row has one', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list()));
    const oos = row(root(), 'oos')!;
    expect(oos.className).toContain('dwql-dim');
    expect(oos.querySelector('.dwql-subtext')!.textContent).toBe('Out of season - returns Dec 4');
    expect(oos.querySelector('button')).toBeNull();
    expect(row(root(), 'open')!.querySelector('button')).toBeTruthy();
  });
  it('Hide out of season removes the row when ticked and is saved', async () => {
    const { win, panel, prefs, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(list()));
    expect(box(root()).checked).toBe(false);
    expect(row(root(), 'oos')).toBeTruthy();
    box(root()).checked = true;
    box(root()).dispatchEvent(new (win as Window & typeof globalThis).Event('change'));
    expect(row(root(), 'oos')).toBeNull();
    expect(row(root(), 'open')).toBeTruthy();
    expect(prefs.at(-1)).toEqual({ hideAbove: false, hideLocked: false, hideOutOfSeason: true, cooldownFolded: false, rewardMask: 0 });
  });
  it('a saved Hide out of season is restored on open', async () => {
    const { panel, root, src, none } = await make({ loadPrefs: () => parseListPrefs('{"v":2,"hideOutOfSeason":true}') });
    panel.open();
    panel.update(0, 1, none, false, src(list()));
    expect(row(root(), 'oos')).toBeNull();
    expect(box(root()).checked).toBe(true);
  });
});
