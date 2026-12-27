/**
 * DreamWeave quest catalog, wire v9 (ACE Docs/WebClient/quest-tracker-v9.md, "v9 catalog"): the recommendedMax u16 after the season tail.
 * The chunk golden is copied byte-exact from the contract; every other entry is made up.
 */
import { describe, expect, it, vi } from 'vitest';
import { parseQuestTrackerUpdate, readCatalogEntry, type QuestTrackerCatalogChunk } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { catalogHashOf, mergeCatalogStatus, webCryptoDigest } from '../packages/renderer/src/dreamweave/quests/questCatalog.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { QuestTrackerFeed } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN = fromHex('0900000006000200c086fd6a5f73769c754254180000010002009900000101000a000f000f7900000f00547261696e696e6741636164656d791000547261696e696e672041636164656d790f00536f63696574792047726565746572010100801000040d0033302c3030302c3030302058500d0052696e67206f66204d696768741e004f6e65206f6620323a20426c61636b20526f62652c2052656420526f62650e00506c757320352070797265616c7300010f0048000302280000003c000000000009004d6974655f4d617a6509004d697465204d617a65000000000000000000010f00547261696e696e6741636164656d79020c49126b1484386b0000');
const GOLDEN_HASH = '5f73769c75425418';

const chunkOf = (bytes: Uint8Array): QuestTrackerCatalogChunk => {
  const r = parseQuestTrackerUpdate(bytes);
  if (!r.ok) throw new Error(`${r.error.reason}: ${r.error.detail}`);
  return r.msg as QuestTrackerCatalogChunk;
};

const u16 = (n: number): number[] => [n & 255, n >> 8];
const str = (s: string): number[] => [...u16(s.length), ...Array.from(s, (c) => c.charCodeAt(0))];
/** A made-up v6 entry (levelRec 20, no reward lines); `tail` starts at requiresCount (0), then the season kind and whatever follows. */
const entry = (tail: number[]): Uint8Array => {
  const body = [0, 1, ...u16(10), ...u16(20), ...u16(0), 7, 0, 0, 0, ...str('MadeUp'), ...str('Made Up'), ...str(''), 0, 0, 0, 0, 0, 0, 0, ...tail];
  return Uint8Array.from([...u16(body.length), ...body]);
};
const read = (bytes: Uint8Array, season = true) => readCatalogEntry(new DataView(bytes.buffer), bytes, 0, 'e', true, season);

describe('v9 catalog: recommendedMax', () => {
  it('the contract golden: 15 on the first entry, 0 on the second, and the hash covers the longer entries', async () => {
    const m = chunkOf(GOLDEN);
    expect(m).toMatchObject({ version: 9, hash: GOLDEN_HASH, chunkIndex: 0, chunkCount: 1, totalGuides: 2 });
    expect(m.entries.map((x) => [x.questId, x.levelRec, x.levelRecMax])).toEqual([['TrainingAcademy', 10, 15], ['Mite_Maze', 0, 0]]);
    expect(m.entries[0]!.season).toEqual({});
    expect(await catalogHashOf(webCryptoDigest, m.raw)).toBe(GOLDEN_HASH);
    const merged = mergeCatalogStatus({ hash: GOLDEN_HASH, entries: m.entries }, { hash: GOLDEN_HASH, records: [], serverNowUnix: 0 });
    expect(merged.map((x) => [x.levelRec, x.levelRecMax])).toEqual([[10, 15], [0, 0]]);
  });
  it('a v10 session is sent the v9 entries: the same chunk under header version 10 reads recommendedMax', () => {
    const v10 = Uint8Array.from(GOLDEN);
    v10[0] = 10;
    expect(chunkOf(v10).entries.map((x) => x.levelRecMax)).toEqual([15, 0]);
  });
  it('is read after each known season kind', () => {
    for (const tail of [[0, 0], [0, 1], [0, 2, 1, 0, 0, 0, 2, 0, 0, 0]]) expect(read(entry([...tail, ...u16(300)])).entry.levelRecMax).toBe(300);
  });
  it('an entry without the field, or with only one byte left, reads 0', () => {
    for (const tail of [[0, 0], [0, 1], [0, 0, 80]]) {
      const bytes = entry(tail);
      const r = read(bytes);
      expect([r.entry.levelRecMax, r.next, r.raw.length]).toEqual([0, bytes.length, bytes.length]);
    }
  });
  it('bytes after the field are skipped and stay in the raw entry', () => {
    const bytes = entry([0, 0, ...u16(80), 9, 9, 9]);
    const r = read(bytes);
    expect([r.entry.levelRecMax, r.next, Array.from(r.raw)]).toEqual([80, bytes.length, Array.from(bytes)]);
  });
  it('an unknown season kind reads nothing more', () => {
    const bytes = entry([0, 3, ...u16(80)]);
    const r = read(bytes);
    expect([r.entry.levelRecMax, r.entry.season, r.next]).toEqual([0, undefined, bytes.length]);
  });
  it('an entry read without a season tail (below v5) never reads it', () => {
    expect(read(entry([0, 0, ...u16(80)]), false).entry.levelRecMax).toBe(0);
  });
});

describe('v9 catalog: a cached run', () => {
  async function fromCache(raw: Uint8Array) {
    const hash = await catalogHashOf(webCryptoDigest, [raw]);
    const cache = createMemoryCatalogCache();
    await cache.save({ hash, guideCount: 1, raw, wire: 5 });
    const store = new QuestTrackerStore(() => 1_000_000);
    const feed = new QuestTrackerFeed({
      store, send: () => {}, log: () => {}, nowMs: () => 1_000_000, catalogCache: cache, schedule: () => () => {},
    });
    feed.subscribeOnce();
    store.noteWireVersion(9);
    void feed.requestList();
    await vi.waitFor(() => { if (feed.catalog.catalog === null) throw new Error('not yet'); }, { timeout: 5000, interval: 5 });
    return feed.catalog.catalog!.entries.map((x) => [x.questId, x.levelRec, x.levelRecMax]);
  }
  it('saved with the field reads it back', async () => {
    expect(await fromCache(entry([0, 0, ...u16(80)]))).toEqual([['MadeUp', 20, 80]]);
  });
  it('saved before the field existed still loads, with 0', async () => {
    expect(await fromCache(entry([0, 0]))).toEqual([['MadeUp', 20, 0]]);
  });
});
