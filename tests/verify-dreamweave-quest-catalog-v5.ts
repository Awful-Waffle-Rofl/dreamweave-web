/**
 * DreamWeave quest tracker wire v5 (ACE Docs/WebClient/quest-tracker-v5.md): the goldens copied byte-exact from the contract, the season
 * tail (seasonKind 0/1/2 and the window), status bit7 (OutOfSeason), quest block bit7 (SeasonClosed), v4 left unchanged, the HUD view,
 * and the Quest List rows (phrase table, dim, no Track, sort, hide pref). All data below is synthetic.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  QUEST_TRACKER_WIRE_VERSION, buildSubscribe, parseQuestTrackerUpdate, readCatalogEntry, type LogEntry, type QuestTrackerCatalogChunk, type QuestTrackerCatalogState,
  type QuestTrackerStatus, type QuestTrackerTracker, type QuestTrackerUpdate,
} from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { catalogHashOf, mergeCatalogStatus, webCryptoDigest } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import {
  buildListView, parseListPrefs, pickFilteredRandom, seasonDateLabel, seasonPhase, seasonRowText, type ListOptions,
} from '../packages/renderer/src/dreamweave/quests/questListModel.js';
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
  it('the Subscribe carries version 5', () => {
    expect(QUEST_TRACKER_WIRE_VERSION).toBe(5);
    expect(Array.from(buildSubscribe(QUEST_TRACKER_WIRE_VERSION))).toEqual([5, 0, 0, 0, 0, 0, 0, 0]);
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
  it('seasonKind 0 is one byte and reads as all-year; an undefined kind byte is refused', () => {
    const chunk = Uint8Array.from(G.catalogChunk);
    const first = 12 + 14 + 2 + 0x97 - 1; // the first entry's last byte: its seasonKind
    expect(chunk[first]).toBe(1);
    chunk[first] = 0;
    expect((ok(chunk) as QuestTrackerCatalogChunk).entries[0].season).toBeUndefined();
    chunk[first] = 3;
    expect(parseQuestTrackerUpdate(chunk).ok).toBe(false);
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
  playerLevel: 50, serverNowUnix: SERVER_NOW, tab: 'permanent', hideAbove: false, showCompleted: true, search: '', ...over,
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
    expect(rowOf([e({ season: WIN, started: true })], 'q', { serverNowUnix: HOLIDAY_START + 86400 })!.subText).toBe('Ready to start');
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
    expect(buildListView(list, opts({ hideOutOfSeason: true })).groups.flatMap((g) => g.rows.map((r) => r.questId))).toEqual(['ok', 'done']);
    expect(buildListView(list, opts({ hideOutOfSeason: true, trackedId: 'oos' })).groups.flatMap((g) => g.rows.map((r) => r.questId))).toContain('oos');
    expect(buildListView(list, opts()).groups.flatMap((g) => g.rows.map((r) => r.questId))).toContain('oos');
  });
  it('the pref reads defensively and is absent unless on', () => {
    expect(parseListPrefs(JSON.stringify({ hideOutOfSeason: true })).hideOutOfSeason).toBe(true);
    expect(parseListPrefs(JSON.stringify({ hideOutOfSeason: 'yes' })).hideOutOfSeason).toBeUndefined();
    expect(parseListPrefs(null).hideOutOfSeason).toBeUndefined();
  });
});
