/**
 * Local dat streaming, the store's pinned set and its read priority (dreamweave/localDats/store.ts).
 *
 * Pinned: the portal prefetch's files (phase 2) are one-shot consumers' inputs, so the LRU must never take them, and their
 * bytes count INSIDE the cap (pinned + evictable <= cap; only the evictable ones are evicted).
 * Priority: Critical and Prefetch reads go first in one batch; a Background read never rides in a batch with a more urgent
 * one and never starts while a foreground batch is running.
 */
import { describe, expect, it } from 'vitest';
import { FetchPriority, fileKey } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { LocalDatStore } from '../packages/renderer/src/dreamweave/localDats/store.js';
import type { LocalChainReader, LocalDatDirectory, LocalDirEntry } from '../packages/renderer/src/dreamweave/localDats/types.js';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const SIZE = 100;
const idOf = (n: number): number => 0x06000000 + n;

function fakeDirectory(count: number): LocalDatDirectory {
  const ids = Array.from({ length: count }, (_, i) => idOf(i));
  const byId = new Map(ids.map((id, i) => [id, { id, offset: 0x400 + i * 4096, size: SIZE, bitFlags: 0 } as LocalDirEntry]));
  return {
    header: { blockSize: 0x100, fileSize: 1 << 20, dataSet: 2, dataSubset: 1, masterMapId: 0x25000000, bTreeRoot: 0x400 },
    count: ids.length,
    find: (id) => byId.get(id >>> 0) ?? null,
    has: (id) => byId.has(id >>> 0),
    sizeOf: (id) => byId.get(id >>> 0)?.size ?? -1,
    listIds: (p) => (p === undefined ? [...ids] : ids.filter((id) => id >>> 24 === p)),
    idsInRange: (lo, hi) => ids.filter((id) => id >= lo && id <= hi),
    residentBytes: ids.length * 16,
  };
}

class FakeReader implements LocalChainReader {
  calls: number[][] = [];
  /** While set, a call waits for it (a read in flight). */
  gate: Promise<void> | null = null;
  async readMany(entries: readonly LocalDirEntry[]): Promise<Map<number, ArrayBuffer>> {
    this.calls.push(entries.map((e) => e.id));
    if (this.gate) await this.gate;
    const out = new Map<number, ArrayBuffer>();
    for (const e of entries) out.set(e.id, new Uint8Array(e.size).fill(e.id & 0xff).buffer as ArrayBuffer);
    return out;
  }
}

async function rig(opts: { files?: number; cap?: number; minAge?: number } = {}) {
  const dir = fakeDirectory(opts.files ?? 60);
  const reader = new FakeReader();
  const clock = { t: 1_000_000 };
  const store = await LocalDatStore.open({
    ranged: { portal: { directory: dir, reader, eager: [], grouping: 'file' } },
    residentCapBytes: opts.cap ?? 1000,
    minResidentAgeMs: opts.minAge ?? 10,
    now: () => clock.t,
  });
  return { store, reader, clock };
}
const keys = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => fileKey('portal', idOf(from + i)));

describe('pinned files', () => {
  it('survive an overfill past the cap and the minimum age; the same files unpinned are evicted', async () => {
    const r = await rig({ cap: 1000 });
    await r.store.ensure([...keys(0, 5), ...keys(5, 5)]); // 10 files, 1000 B: at the cap, none pinned yet
    r.store.pin(keys(0, 5));
    expect(r.store.stats.pinnedBytes).toBe(500);
    expect(r.store.stats.evictableBytes).toBe(500);
    r.clock.t += 1000; // every file is older than minResidentAge
    for (let at = 10; at < 40; at += 5) { await r.store.ensure(keys(at, 5)); r.clock.t += 1000; }
    for (let n = 0; n < 5; n++) expect(r.store.isResident('portal', idOf(n)), `pinned file ${n}`).toBe(true);
    expect(r.store.isResident('portal', idOf(5))).toBe(false); // the control: an old unpinned file went
    expect(r.store.stats.evictions).toBeGreaterThan(0);
    expect(r.store.stats.pinnedBytes).toBe(500);
    expect(r.store.stats.pinnedBytes + r.store.stats.evictableBytes).toBeLessThanOrEqual(1000);
  });

  it('count inside the cap: pinned bytes shrink what the evictable files may hold', async () => {
    const r = await rig({ cap: 1000 });
    await r.store.ensure(keys(0, 6));
    r.store.pin(keys(0, 6)); // 600 B pinned
    r.clock.t += 1000;
    await r.store.ensure(keys(10, 6)); // 1200 B held: over the cap, so the evictable side comes down to 0.85 * 1000 - 600
    r.clock.t += 1000;
    await r.store.ensure(keys(20, 1)); // one more read runs the eviction check again
    expect(r.store.stats.pinnedBytes + r.store.stats.evictableBytes).toBeLessThanOrEqual(850 + SIZE);
    expect(r.store.stats.pinnedBytes).toBe(600);
  });

  it('pinned bytes past the cap still leave a usable evictable cache: the floor is 15% of the cap', async () => {
    const r = await rig({ cap: 2000 });
    await r.store.ensure(keys(0, 22)); // 2200 B, all pinned: more than the whole cap
    r.store.pin(keys(0, 22));
    expect(r.store.stats.pinnedBytes).toBe(2200);
    r.clock.t += 1000;
    await r.store.ensure(keys(30, 3)); // three on-demand files: 300 B, exactly the floor (0.15 * 2000)
    r.clock.t += 1000; // all three are now older than minResidentAge
    await r.store.ensure(keys(33, 1)); // a fourth, young one: 400 B evictable, over the floor
    expect(r.store.isResident('portal', idOf(30))).toBe(false); // the oldest went ...
    for (const n of [31, 32, 33]) expect(r.store.isResident('portal', idOf(n)), `evictable file ${n}`).toBe(true); // ... and the cache did NOT empty
    expect(r.store.stats.evictableBytes).toBe(300);
    expect(r.store.stats.pinnedBytes).toBe(2200);
  });

  it('a file pinned BEFORE it lands is pinned when it does, and the bytes move from evictable to pinned', async () => {
    const r = await rig({ cap: 1000 });
    r.store.pin(keys(0, 3));
    expect(r.store.stats.pinnedBytes).toBe(0);
    await r.store.ensure(keys(0, 3));
    expect(r.store.stats.pinnedBytes).toBe(300);
    expect(r.store.stats.evictableBytes).toBe(0);
    expect(r.store.stats.residentBytes).toBe(300);
    r.clock.t += 1000;
    for (let at = 10; at < 40; at += 5) { await r.store.ensure(keys(at, 5)); r.clock.t += 1000; }
    for (let n = 0; n < 3; n++) expect(r.store.isResident('portal', idOf(n))).toBe(true);
  });

  it('pinning an eager or an unknown file changes nothing', async () => {
    const dir = fakeDirectory(4);
    const store = await LocalDatStore.open({ ranged: { portal: { directory: dir, reader: new FakeReader(), eager: [idOf(0)], grouping: 'file' } } });
    store.pin([fileKey('portal', idOf(0)), fileKey('cell', idOf(1))]);
    expect(store.stats.pinnedBytes).toBe(0);
    expect(store.isResident('portal', idOf(0))).toBe(true);
  });
});

describe('read priority', () => {
  it('1 Critical + N Background in one tick: the first readMany holds the Critical read and no Background one', async () => {
    const r = await rig();
    const bg = Array.from({ length: 6 }, (_, i) => r.store.request('portal', idOf(10 + i), FetchPriority.Background));
    const crit = r.store.request('portal', idOf(1), FetchPriority.Critical);
    await Promise.all([crit, ...bg]);
    expect(r.reader.calls).toHaveLength(2);
    expect(r.reader.calls[0]).toEqual([idOf(1)]);
    expect(r.reader.calls[1].slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 6 }, (_, i) => idOf(10 + i)));
    expect(r.store.counters.batches).toBe(2);
  });

  it('inside a batch the reads go in priority order (Critical, then Prefetch), whatever order they were asked in', async () => {
    const r = await rig();
    const ps = [
      r.store.request('portal', idOf(3), FetchPriority.Prefetch),
      r.store.request('portal', idOf(4), FetchPriority.Critical),
      r.store.request('portal', idOf(5), FetchPriority.Prefetch),
      r.store.request('portal', idOf(6), FetchPriority.Critical),
    ];
    await Promise.all(ps);
    expect(r.reader.calls).toEqual([[idOf(4), idOf(6), idOf(3), idOf(5)]]);
  });

  it('a Background read does not START while a foreground batch is running, and goes right after it', async () => {
    const r = await rig();
    let release!: () => void;
    r.reader.gate = new Promise<void>((res) => { release = res; });
    const fg = r.store.request('portal', idOf(1), FetchPriority.Critical);
    await tick(); // the foreground batch is in flight
    const bg = r.store.request('portal', idOf(2), FetchPriority.Background);
    await tick();
    expect(r.reader.calls).toEqual([[idOf(1)]]); // the Background read is held
    r.reader.gate = null;
    release();
    await Promise.all([fg, bg]);
    expect(r.reader.calls).toEqual([[idOf(1)], [idOf(2)]]);
  });

  it('Background reads alone run as one batch, and a Critical request for a queued Background file raises it', async () => {
    const r = await rig();
    await Promise.all([10, 11, 12].map((n) => r.store.request('portal', idOf(n), FetchPriority.Background)));
    expect(r.reader.calls).toEqual([[idOf(10), idOf(11), idOf(12)]]);
    r.reader.calls.length = 0;
    const slow = r.store.request('portal', idOf(20), FetchPriority.Background);
    const other = r.store.request('portal', idOf(21), FetchPriority.Prefetch);
    const raised = r.store.request('portal', idOf(20), FetchPriority.Critical); // the same file, asked again urgently
    await Promise.all([slow, other, raised]);
    expect(r.reader.calls).toEqual([[idOf(20), idOf(21)]]); // 20 rode in the foreground batch (Critical first)
  });

  it('ensure() carries its priority to every key', async () => {
    const r = await rig();
    const bg = r.store.ensure(keys(30, 4), FetchPriority.Background);
    const fg = r.store.ensure(keys(40, 4), FetchPriority.Prefetch);
    await Promise.all([bg, fg]);
    expect(r.reader.calls[0].slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 4 }, (_, i) => idOf(40 + i)));
    expect(r.reader.calls[1].slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 4 }, (_, i) => idOf(30 + i)));
  });

  it('a closed store rejects a held Background read instead of leaving it queued', async () => {
    const r = await rig();
    let release!: () => void;
    r.reader.gate = new Promise<void>((res) => { release = res; });
    const fg = r.store.request('portal', idOf(1), FetchPriority.Critical);
    await tick();
    const bg = r.store.request('portal', idOf(2), FetchPriority.Background);
    const failed = bg.then(() => 'ok', () => 'rejected');
    r.store.close();
    expect(await failed).toBe('rejected');
    release();
    await fg.catch(() => undefined);
  });
});
