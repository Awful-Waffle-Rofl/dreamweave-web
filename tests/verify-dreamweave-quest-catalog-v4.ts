/**
 * DreamWeave quest tracker wire v4 (ACE Docs/WebClient/quest-tracker-v4.md): the goldens copied byte-exact from the contract, the entry
 * tail (requiresGuides) and status bit6 (Locked), v3 left unchanged, and the Quest List rows for a locked quest (dimmed, reason, no Track,
 * Hide locked, sorted after open rows, Complete wins over bit6, the row cache redrawing on a lock change).
 * All data below is synthetic; the real catalog is fetched from the server and never committed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  QUEST_TRACKER_WIRE_VERSION, buildSubscribe, parseQuestTrackerUpdate, type CatalogEntry, type LogEntry, type QuestTrackerCatalogChunk, type QuestTrackerCatalogState,
  type QuestTrackerStatus, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { catalogHashOf, mergeCatalogStatus, webCryptoDigest } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import { DEFAULT_LIST_PREFS, buildListView, lockedReason, parseListPrefs, type ListOptions } from '../packages/renderer/src/dreamweave/quests/questListModel.js';
import { QUEST_LOG_ROOT_ID, QuestLogPanel, type ListSource } from '../packages/renderer/src/dreamweave/quests/QuestLogPanel.js';
import { buildLogView } from '../packages/renderer/src/dreamweave/quests/questLogPanelModel.js';
import { createMemoryCatalogCache, type CatalogCache, type CachedCatalog } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { QUEST_TRACKER_UPDATE } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { loadDomWindow } from './_harness/dom.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v4-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = fromHex(m[2]);
}
const GOLDEN_HASH = '5341c8a83a20f5d2';
const SERVER_NOW = 1795000000;

const ok = (b: Uint8Array): QuestTrackerUpdate => {
  const r = parseQuestTrackerUpdate(b);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg;
};

describe('v4 goldens (byte-exact from the contract)', () => {
  it('the Subscribe carries the current wire version (v4 stays parsed)', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(11);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([11, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('CatalogState parses with header version 4', () => {
    const m = ok(G.catalogState) as QuestTrackerCatalogState;
    expect(m).toMatchObject({ version: 4, kind: 'catalogState', hash: GOLDEN_HASH, guideCount: 2, rewardsPending: true });
  });
  it('the chunk parses both entries, their tails, and hashes to the v4 contract hash', async () => {
    const m = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    expect(m).toMatchObject({ version: 4, kind: 'catalogChunk', hash: GOLDEN_HASH, chunkIndex: 0, chunkCount: 1, totalGuides: 2 });
    expect(m.entries.map((x) => x.questId)).toEqual(['TrainingAcademy', 'Mite_Maze']);
    expect(m.entries.map((x) => x.requiresGuides)).toEqual([[], ['TrainingAcademy']]);
    expect(m.raw.map((r) => r.length)).toEqual([0x96 + 2, 0x3d + 2]);
    expect(await catalogHashOf(webCryptoDigest, m.raw)).toBe(GOLDEN_HASH);
    expect(toHex(Uint8Array.from(m.raw.flatMap((r) => Array.from(r))))).toBe(toHex(G.entries));
  });
  it('the status parses bit6: Locked on record 1, not on the Complete and Cooldown record 2', () => {
    const m = ok(G.status) as QuestTrackerStatus;
    expect(m).toMatchObject({ version: 4, kind: 'status', hash: GOLDEN_HASH, firstIndex: 0, total: 2 });
    expect(m.records[0]).toMatchObject({ locked: true, started: false, complete: false, kind: 'once', group: 'notStarted' });
    expect(m.records[1]).toMatchObject({ locked: false, complete: true, cooldown: true, kind: 'daily', group: 'repeatable', availableAtUnix: 1795003600 });
  });
  it('merging puts locked and requiresGuides on the list entries', () => {
    const chunk = ok(G.catalogChunk) as QuestTrackerCatalogChunk;
    const status = ok(G.status) as QuestTrackerStatus;
    const merged = mergeCatalogStatus({ hash: GOLDEN_HASH, entries: chunk.entries }, { hash: GOLDEN_HASH, records: status.records, serverNowUnix: SERVER_NOW });
    expect(merged.map((x) => [x.questId, x.locked, x.requiresGuides])).toEqual([['TrainingAcademy', true, []], ['Mite_Maze', false, ['TrainingAcademy']]]);
  });
  it('the request goldens are the unchanged v3 hash-tail requests', () => {
    expect(toHex(G.requestCatalog)).toBe(`010000000900000000005341c8a83a20f5d2`);
    expect(toHex(G.requestStatus)).toBe(`010000000a00000000005341c8a83a20f5d2`);
  });
  it('a v3 header on the same status bytes never reads bit6 (a v3 server does not set it)', () => {
    const b = Uint8Array.from(G.status);
    b[0] = 3;
    const m = ok(b) as QuestTrackerStatus;
    expect(m.version).toBe(3);
    expect(m.records.every((r) => r.locked === undefined)).toBe(true);
  });
  it('a v3 header on a v3 entry has no tail; an over-long requiresCount is refused', () => {
    const v3 = readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v3-golden.hex'), 'utf8');
    const chunk = /catalogChunk: ([0-9a-f]+)/.exec(v3)![1];
    const m = ok(fromHex(chunk)) as QuestTrackerCatalogChunk;
    expect(m.version).toBe(3);
    expect(m.entries.every((x) => x.requiresGuides === undefined)).toBe(true);
    const bad = Uint8Array.from(G.catalogChunk);
    // The first entry's tail count byte is the last byte of the first entry: offset 12 + 14 + 2 + 0x96 - 1.
    const at = 12 + 14 + 2 + 0x96 - 1;
    expect(bad[at]).toBe(0);
    bad[at] = 5;
    expect(parseQuestTrackerUpdate(bad).ok).toBe(false);
  });
});

// ---- the list: a Hoshino-style chain A <- B <- C <- D (each requires the one before it), file order
function e(over: Partial<LogEntry> = {}): LogEntry {
  return {
    primary: false, started: false, complete: false, cooldown: false, exclusive: false, eligible: true, tier: 1,
    levelMin: 0, levelMax: 0, availableAtUnix: 0, questId: 'q', title: 'Quest', kind: 'once', maxSolvesReached: false, ...over,
  };
}
const opts = (over: Partial<ListOptions> = {}): ListOptions => ({
  playerLevel: 50, serverNowUnix: SERVER_NOW, hideAbove: false, search: '', ...over,
});
const chain = (over: Record<string, Partial<LogEntry>> = {}): LogEntry[] => [
  e({ questId: 'a', title: 'Alpha', ...over.a }),
  e({ questId: 'b', title: 'Bravo', requiresGuides: ['a'], locked: true, ...over.b }),
  e({ questId: 'c', title: 'Charlie', requiresGuides: ['b'], locked: true, ...over.c }),
  e({ questId: 'd', title: 'Delta', ...over.d }),
];
const rowOf = (entries: LogEntry[], id: string, o: Partial<ListOptions> = {}) =>
  buildListView(entries, opts(o)).groups.flatMap((g) => g.rows).find((r) => r.questId === id);

describe('locked rows in the list model', () => {
  it('a locked row names its direct prerequisite, is dimmed and has no Track', () => {
    expect(rowOf(chain(), 'b')).toMatchObject({ locked: true, dim: true, canTrack: false, subText: 'Requires: Alpha' });
  });
  it('adds "start with" when the first open link is further back than the direct one', () => {
    expect(rowOf(chain(), 'c')).toMatchObject({ locked: true, subText: 'Requires: Bravo - start with Alpha' });
  });
  it('an open row keeps its Track button and no reason', () => {
    expect(rowOf(chain(), 'a')).toMatchObject({ locked: false, dim: false, canTrack: true, subText: 'Ready to start, one-time' });
  });
  it('the walk skips Complete links, recurses into Locked ones, and uses file order', () => {
    // Alpha done: Bravo is no longer locked on the wire, so it is the first open link for Charlie and also its direct one.
    const done = chain({ a: { complete: true }, b: { locked: false } });
    expect(rowOf(done, 'c')!.subText).toBe('Requires: Bravo');
    // Both links complete: direct falls back to the first one in the catalog.
    const all = chain({ a: { complete: true }, b: { complete: true } });
    expect(rowOf(all, 'c')!.subText).toBe('Requires: Bravo');
    // Two links in file order: the first is complete, so the second is the direct one.
    const two = [e({ questId: 'x', title: 'X', complete: true }), e({ questId: 'y', title: 'Y' }), e({ questId: 'z', title: 'Z', locked: true, requiresGuides: ['x', 'y'] })];
    expect(rowOf(two, 'z')!.subText).toBe('Requires: Y');
  });
  it('a missing id is skipped; no link in the catalog reads Locked; ids match without case', () => {
    expect(rowOf([e({ questId: 'k', title: 'K', locked: true, requiresGuides: ['gone'] })], 'k')!.subText).toBe('Locked');
    expect(rowOf([e({ questId: 'k', title: 'K', locked: true, requiresGuides: ['gone', 'ALPHA'] }), e({ questId: 'Alpha', title: 'Alpha' })], 'k')!.subText).toBe('Requires: Alpha');
  });
  it('a cycle and the depth cap end the walk instead of looping', () => {
    const loop = [e({ questId: 'p', title: 'P', locked: true, requiresGuides: ['q'] }), e({ questId: 'q', title: 'Q', locked: true, requiresGuides: ['p'] })];
    expect(rowOf(loop, 'p')!.subText).toBe('Requires: Q');
    const long = Array.from({ length: 12 }, (_, i) => e({ questId: `n${i}`, title: `N${i}`, locked: i > 0, requiresGuides: i > 0 ? [`n${i - 1}`] : [] }));
    const byId = new Map(long.map((x) => [x.questId, x]));
    expect(lockedReason(long[11], byId)).toBe('Requires: N10'); // N0 is 11 links back: past the cap of 8, so no "start with"
    expect(lockedReason(long[8], byId)).toBe('Requires: N7 - start with N0'); // exactly 8 links back is reachable
  });
  it('Complete wins over bit6: a finished quest shows as done, not locked, and keeps its Complete group', () => {
    const view = buildListView(chain({ b: { complete: true, locked: true } }), opts());
    const r = view.groups.flatMap((g) => g.rows).find((x) => x.questId === 'b')!;
    expect(r).toMatchObject({ locked: false, dim: false, subText: 'Completed' });
    expect(view.groups.find((g) => g.rows.includes(r))!.id).toBe('complete');
    const rep = rowOf([e({ questId: 'r', title: 'R', complete: true, locked: true, kind: 'repeatable', group: 'repeatable', requiresGuides: ['a'] }), e({ questId: 'a', title: 'A' })], 'r')!;
    expect(rep).toMatchObject({ locked: false, dim: false, subText: 'Completed' });
  });
  it('Hide locked removes locked rows from the counts; off keeps them; Complete+bit6 stays', () => {
    const list = chain({ d: { complete: true, locked: true } });
    const off = buildListView(list, opts());
    const on = buildListView(list, opts({ hideLocked: true }));
    expect(off.groups.flatMap((g) => g.rows.map((r) => r.questId)).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(on.groups.flatMap((g) => g.rows.map((r) => r.questId)).sort()).toEqual(['a', 'd']);
    expect(on.groups.reduce((n, g) => n + g.count, 0)).toBe(2);
    // The reason still names a hidden or searched-out prerequisite: the walk reads the whole catalog.
    expect(rowOf(chain(), 'c', { search: 'charlie' })!.subText).toBe('Requires: Bravo - start with Alpha');
  });
  it('locked rows sort after open rows inside their group (title order within each)', () => {
    const list = [e({ questId: 'l', title: 'AAA locked', locked: true, requiresGuides: ['o'] }), e({ questId: 'o', title: 'ZZZ open' }), e({ questId: 'o2', title: 'MMM open' })];
    expect(buildListView(list, opts()).groups[0].rows.map((r) => r.questId)).toEqual(['o2', 'o', 'l']);
  });
  it('an in-progress quest that is not flagged locked is an ordinary row (the client never infers a lock)', () => {
    expect(rowOf([e({ questId: 's', title: 'S', started: true, requiresGuides: ['a'] }), e({ questId: 'a', title: 'A' })], 's')).toMatchObject({ locked: false, subText: 'In progress, one-time' });
    expect(rowOf([e({ questId: 's', title: 'S' })], 's')!.subText).toBe('Ready to start, one-time');
  });
  it('the Hide locked pref is read defensively and defaults off', () => {
    expect(parseListPrefs(null).hideLocked).toBe(true);
    expect(parseListPrefs('{"v":2,"hideLocked":false}').hideLocked).toBe(false);
    expect(parseListPrefs('{"v":2,"hideLocked":"no"}').hideLocked).toBe(true);
  });
});

describe('locked rows in the panel (DOM)', () => {
  async function make(over: { loadPrefs?: () => ReturnType<typeof parseListPrefs> } = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const prefs: unknown[] = [];
    const tracked: string[] = [];
    const panel = new QuestLogPanel(doc, doc.body, {
      randomFiltered: () => false, supportsRandomFiltered: () => false,
      requestPage: () => true, track: (id) => tracked.push(id), random: () => {}, requestList: () => true, playerLevel: () => 50,
      loadPosition: () => null, savePosition: () => {}, isDisabled: () => false, savePrefs: (p) => prefs.push(p),
      loadPrefs: () => ({ ...DEFAULT_LIST_PREFS, hideAbove: false, hideLocked: false, hideOutOfSeason: false }), ...over,
    });
    const root = () => doc.getElementById(QUEST_LOG_ROOT_ID)!;
    const src = (entries: LogEntry[]): (() => ListSource | null) => () => ({ entries, serverNowUnix: SERVER_NOW });
    const none = () => buildLogView(null, 0);
    return { win, panel, prefs, tracked, root, src, none };
  }
  const row = (root: HTMLElement, id: string) => root.querySelector(`[data-quest-id="${id}"]`) as HTMLElement | null;

  it('a locked row is dimmed, shows its reason, has no Track button; the open row has one', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(chain()));
    const c = row(root(), 'c')!;
    expect(c.className).toContain('dwql-dim');
    expect(c.querySelector('.dwql-subtext')!.textContent).toBe('Requires: Bravo - start with Alpha');
    expect(c.querySelector('button')).toBeNull();
    expect(row(root(), 'a')!.querySelector('button')).toBeTruthy();
  });
  it('Hide locked is off by default, removes the locked rows when ticked and is saved', async () => {
    const { win, panel, prefs, root, src, none } = await make();
    panel.open();
    panel.update(0, 1, none, false, src(chain()));
    const box = [...root().querySelectorAll('label.dwql-check')].find((l) => l.textContent === 'Hide locked')!.querySelector('input') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(row(root(), 'b')).toBeTruthy();
    box.checked = true;
    box.dispatchEvent(new (win as Window & typeof globalThis).Event('change'));
    expect(row(root(), 'b')).toBeNull();
    expect(row(root(), 'c')).toBeNull();
    expect(row(root(), 'a')).toBeTruthy();
    expect(prefs.at(-1)).toEqual({ hideAbove: false, hideLocked: true, hideOutOfSeason: false, cooldownFolded: false, rewardMask: 0 });
  });
  it('a saved Hide locked is restored on open', async () => {
    const { panel, root, src, none } = await make({ loadPrefs: () => ({ ...DEFAULT_LIST_PREFS, hideAbove: false, hideLocked: true }) });
    panel.open();
    panel.update(0, 1, none, false, src(chain()));
    expect(row(root(), 'b')).toBeNull();
    const box = [...root().querySelectorAll('label.dwql-check')].find((l) => l.textContent === 'Hide locked')!.querySelector('input') as HTMLInputElement;
    expect(box.checked).toBe(true);
  });
  it('the row cache redraws a row when it locks, when its reason changes, and when it unlocks', async () => {
    const { panel, root, src, none } = await make();
    panel.open();
    const open = [e({ questId: 'a', title: 'Alpha' }), e({ questId: 'b', title: 'Bravo', requiresGuides: ['a'] })];
    panel.update(0, 1, none, false, src(open));
    const before = row(root(), 'b')!;
    expect(before.className).not.toContain('dwql-dim');
    expect(before.querySelector('button')).toBeTruthy();
    // The same quest locks (the status changed, nothing else): the row must be rebuilt.
    const locked = [open[0], { ...open[1], locked: true }];
    panel.update(0, 2, none, false, src(locked));
    const after = row(root(), 'b')!;
    expect(after).not.toBe(before);
    expect(after.className).toContain('dwql-dim');
    expect(after.querySelector('.dwql-subtext')!.textContent).toBe('Requires: Alpha');
    expect(after.querySelector('button')).toBeNull();
    // Only the reason text changes (the prerequisite's title is renamed in a new catalog): the row must be rebuilt again.
    const renamed = [{ ...open[0], title: 'Alpha Prime' }, locked[1]];
    panel.update(0, 3, none, false, src(renamed));
    expect(row(root(), 'b')!.querySelector('.dwql-subtext')!.textContent).toBe('Requires: Alpha Prime');
    // And it unlocks again.
    panel.update(0, 4, none, false, src(open));
    const back = row(root(), 'b')!;
    expect(back.className).not.toContain('dwql-dim');
    expect(back.querySelector('button')).toBeTruthy();
  });
});

// ---- the feed and the catalog cache on a v4 session
function rig(opts: { wire: 3 | 4; cache?: CatalogCache }) {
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
const V3_HEX = readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-tracker-v3-golden.hex'), 'utf8');
const V3_ENTRIES = fromHex(/entries: ([0-9a-f]+)/.exec(V3_HEX)![1]);
const V3_HASH = '8d3c0b9c4ca092b4';
const tails = (r: ReturnType<typeof rig>): Array<string[] | undefined> => r.feed.catalog.catalog!.entries.map((x) => x.requiresGuides);

describe('the v4 feed and the catalog cache', () => {
  it('a v4 session loads the list through op 9 and op 10 (not op 8 or the paged log)', async () => {
    const r = rig({ wire: 4 });
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    expect(r.sent.map((m) => m[8])).toEqual([9]);
    r.deliver(G.catalogChunk);
    await settle(() => r.feed.catalog.catalog?.hash === GOLDEN_HASH);
    await settle(() => r.sent.some((m) => m[8] === 10));
    const status = r.sent.find((m) => m[8] === 10)!;
    expect(toHex(status.subarray(14))).toBe(GOLDEN_HASH);
    expect(r.sent.some((m) => m[8] === 4 || m[8] === 8)).toBe(false);
  });
  it('a verified v4 download is cached with its wire version', async () => {
    const r = rig({ wire: 4 });
    void r.feed.requestList();
    await settle(() => r.sent.length >= 1);
    r.deliver(G.catalogChunk);
    await settle(() => r.feed.catalog.catalog?.hash === GOLDEN_HASH);
    await vi.waitFor(async () => { if ((await r.cache.load()) === null) throw new Error('not yet'); }, { timeout: 5000, interval: 5 });
    expect(await r.cache.load()).toMatchObject({ hash: GOLDEN_HASH, wire: 4 });
  });
  it('a cached v4 catalog reads back with requiresGuides (a record saved with wire 4)', async () => {
    const cache = createMemoryCatalogCache();
    await cache.save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries, wire: 4 });
    const r = rig({ wire: 4, cache });
    void r.feed.requestList();
    await settle(() => r.feed.catalog.catalog !== null);
    expect(tails(r)).toEqual([[], ['TrainingAcademy']]);
    expect(toHex(r.sent[0].subarray(14))).toBe(GOLDEN_HASH); // op 9 presents the held hash
  });
  it('a cached record from before the wire field (no wire) still reads the tail per entry', async () => {
    const cache = createMemoryCatalogCache();
    await cache.save({ hash: GOLDEN_HASH, guideCount: 2, raw: G.entries });
    const r = rig({ wire: 4, cache });
    void r.feed.requestList();
    await settle(() => r.feed.catalog.catalog !== null);
    expect(tails(r)).toEqual([[], ['TrainingAcademy']]);
  });
  it('a cached v3 catalog has no tail; a stray trailing byte in a v3 entry is not read as one', async () => {
    const cache = createMemoryCatalogCache();
    await cache.save({ hash: V3_HASH, guideCount: 2, raw: V3_ENTRIES, wire: 3 });
    const r = rig({ wire: 3, cache });
    void r.feed.requestList();
    await settle(() => r.feed.catalog.catalog !== null);
    expect(tails(r)).toEqual([undefined, undefined]);
    // The first v3 entry with one extra byte appended (length 0x95 -> 0x96): the same bytes as the v4 first entry's length, but wire 3 says no tail.
    const stray = Uint8Array.from([0x96, 0, ...V3_ENTRIES.subarray(2, 2 + 0x95), 0x09]);
    const hash = await catalogHashOf(webCryptoDigest, [stray]);
    const cache2 = createMemoryCatalogCache();
    await cache2.save({ hash, guideCount: 1, raw: stray, wire: 3 });
    const r2 = rig({ wire: 3, cache: cache2 });
    void r2.feed.requestList();
    await settle(() => r2.feed.catalog.catalog !== null);
    expect(tails(r2)).toEqual([undefined]);
  });
  it('a requiresGuides id over 48 bytes is refused; 48 is accepted', () => {
    const u16 = (n: number): number[] => [n & 255, n >> 8];
    const str = (t: string): number[] => [...u16(t.length), ...Array.from(new TextEncoder().encode(t))];
    const entry = (id: string): number[] => {
      const body = [0, 1, ...u16(0), ...u16(0), ...u16(0), 0, 0, 0, 0, ...str('g'), ...str('G'), ...str(''), 2, 0, 0, 0, 0, 0, 0, 1, ...str(id)];
      return [...u16(body.length), ...body];
    };
    const chunk = (id: string): Uint8Array => Uint8Array.from([4, 0, 0, 0, 6, 0, 1, 0, 0xc0, 0x86, 0xfd, 0x6a, ...Array.from(fromHex(GOLDEN_HASH)), 0, 0, 1, 0, 1, 0, ...entry(id)]);
    expect(ok(chunk('a'.repeat(48)))).toMatchObject({ kind: 'catalogChunk' });
    expect(parseQuestTrackerUpdate(chunk('a'.repeat(49))).ok).toBe(false);
  });
});

describe('list rules from the review round', () => {
  it('a tracked quest stays visible under Hide locked, even when locked', () => {
    const list = chain();
    const v = buildListView(list, opts({ hideLocked: true, trackedId: 'c' }));
    const rows = v.groups.flatMap((g) => g.rows);
    expect(rows.map((r) => r.questId).sort()).toEqual(['a', 'c', 'd']);
    expect(rows.find((r) => r.questId === 'c')).toMatchObject({ tracked: true, locked: true, canTrack: false });
    expect(v.groups.reduce((n, g) => n + g.count, 0)).toBe(3);
  });
  it('a Complete repeatable that re-locked keeps its Track button (the server refuses it with a chat line)', () => {
    const r = rowOf([e({ questId: 'r', title: 'R', complete: true, locked: true, kind: 'repeatable', group: 'repeatable', requiresGuides: ['a'] }), e({ questId: 'a', title: 'A' })], 'r')!;
    expect(r).toMatchObject({ locked: false, dim: false, subText: 'Completed', canTrack: true });
  });
});
