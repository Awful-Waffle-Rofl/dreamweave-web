/**
 * The local dat streaming batched reader (localDats/reader.ts): byte equality with DatDatabase.getFileData on real
 * dats, merge behaviour, the in-flight cap, and the broken-chain error. Real-dat cases skip when the dats are absent.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { createLocalChainReader } from '../packages/renderer/src/dreamweave/localDats/reader.js';
import type { LocalDirEntry } from '../packages/renderer/src/dreamweave/localDats/types.js';
import { DAT_PATHS } from './_harness/dat.js';

interface Adapter {
  size: number;
  slice(a: number, b: number): { arrayBuffer(): Promise<ArrayBuffer> };
  calls: number;
  bytes: number;
  inFlight: number;
  maxInFlight: number;
  ranges: Array<[number, number]>;
  close(): void;
}

/** A slice adapter over a file descriptor; `delayMs` holds each read open so concurrency is observable. */
function fdAdapter(path: string, delayMs = 0): Adapter {
  const fd = openSync(path, 'r');
  const a: Adapter = {
    size: fstatSync(fd).size, calls: 0, bytes: 0, inFlight: 0, maxInFlight: 0, ranges: [],
    slice(start: number, end: number) {
      a.calls++;
      a.ranges.push([start, end]);
      return {
        arrayBuffer: async () => {
          a.inFlight++;
          a.maxInFlight = Math.max(a.maxInFlight, a.inFlight);
          try {
            if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
            const n = Math.max(0, Math.min(end, a.size) - start);
            const buf = new Uint8Array(n);
            let done = 0;
            while (done < n) {
              const got = readSync(fd, buf, done, n - done, start + done);
              if (got <= 0) break;
              done += got;
            }
            a.bytes += n;
            return buf.buffer;
          } finally { a.inFlight--; }
        },
      };
    },
    close: () => closeSync(fd),
  };
  return a;
}

/** mulberry32: a seeded PRNG (the suite forbids the unseeded one in tests). */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Loaded { db: DatDatabase; entries: LocalDirEntry[]; blockSize: number; fileSize: number }

function load(path: string): Loaded {
  const buf = readBuffer(path);
  const db = new DatDatabase(buf);
  const entries: LocalDirEntry[] = db.listFileIds().map((id) => {
    const e = db.getFileEntry(id)!;
    return { id, offset: e.fileOffset, size: e.fileSize, bitFlags: e.bitFlags };
  });
  const head = new DataView(buf, 0x140, 12);
  return { db, entries, blockSize: head.getUint32(4, true), fileSize: head.getUint32(8, true) };
}

function readBuffer(path: string): ArrayBuffer {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const out = new Uint8Array(size);
    let done = 0;
    while (done < size) {
      const n = readSync(fd, out, done, Math.min(size - done, 1 << 30), done);
      if (n <= 0) throw new Error('short read');
      done += n;
    }
    return out.buffer;
  } finally { closeSync(fd); }
}

/** A chain whose sectors are not one consecutive run (reads the next pointers straight from the buffer). */
function fragmented(buf: ArrayBuffer, e: LocalDirEntry, bs: number): boolean {
  const v = new DataView(buf);
  let pos = e.offset;
  let remaining = e.size;
  while (remaining > bs - 4) {
    const next = v.getUint32(pos, true);
    if (next === 0) return true; // the contiguous-tail form
    if (next !== pos + bs) return true;
    pos = next;
    remaining -= bs - 4;
  }
  return false;
}

function same(a: ArrayBuffer, b: ArrayBuffer | null): boolean {
  if (!b || a.byteLength !== b.byteLength) return false;
  return Buffer.compare(new Uint8Array(a), new Uint8Array(b)) === 0;
}

async function checkAgainstDb(l: Loaded, ad: Adapter, picks: LocalDirEntry[], batch: number, opts = {}): Promise<string[]> {
  const reader = createLocalChainReader(ad, { blockSize: l.blockSize, fileSize: l.fileSize }, opts);
  const bad: string[] = [];
  for (let i = 0; i < picks.length; i += batch) {
    const part = picks.slice(i, i + batch);
    const got = await reader.readMany(part);
    for (const e of part) {
      const g = got.get(e.id);
      if (!g || !same(g, l.db.getFileData(e.id))) bad.push(`0x${e.id.toString(16)}@${e.offset}`);
    }
  }
  return bad;
}

const have = (p: string): boolean => existsSync(p);
const stats: string[] = [];
afterAll(() => { for (const s of stats) console.log(s); });

describe.each([['portal', DAT_PATHS.portal], ['cell', DAT_PATHS.cell]] as const)('local dat reader on %s', (name, path) => {
  it.skipIf(!have(path))('matches getFileData for every fragmented chain and a seeded sample, in batches of 1, 17 and 500', async () => {
    const l = load(path);
    const buf = readBuffer(path);
    const frag = l.entries.filter((e) => fragmented(buf, e, l.blockSize));
    const rnd = prng(0xd47 + name.length);
    const sample = Array.from({ length: 5000 }, () => l.entries[Math.floor(rnd() * l.entries.length)]);
    expect(frag.length).toBeGreaterThan(0);
    const ad = fdAdapter(path);
    const bad: string[] = [];
    for (const batch of [1, 17, 500]) bad.push(...await checkAgainstDb(l, ad, frag, batch));
    for (const batch of [1, 17, 500]) bad.push(...await checkAgainstDb(l, ad, sample, batch));
    expect(bad.slice(0, 10)).toEqual([]);
    // Timing: 1000 random files, merged (default) versus effectively unmerged (maxGap -1, maxRun 1).
    const t1000 = sample.slice(0, 1000);
    const merged = fdAdapter(path);
    let t = performance.now();
    await createLocalChainReader(merged, l, {}).readMany(t1000);
    const mergedMs = performance.now() - t;
    const unmerged = fdAdapter(path);
    t = performance.now();
    await createLocalChainReader(unmerged, l, { maxGap: -1, maxRun: 1 }).readMany(t1000);
    const unmergedMs = performance.now() - t;
    stats.push(`${name}: ${l.entries.length} files, ${frag.length} fragmented; 1000 random: merged ${merged.calls} slices ${mergedMs.toFixed(0)} ms, unmerged ${unmerged.calls} slices ${unmergedMs.toFixed(0)} ms; peak RSS ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
    ad.close(); merged.close(); unmerged.close();
  }, 600_000);
});

describe.each([['highres', DAT_PATHS.highres], ['local_English', DAT_PATHS.local]] as const)('local dat reader on %s', (name, path) => {
  it.skipIf(!have(path))('matches getFileData for every file', async () => {
    const l = load(path);
    const ad = fdAdapter(path);
    const bad = await checkAgainstDb(l, ad, l.entries, 500);
    expect(bad.slice(0, 10)).toEqual([]);
    stats.push(`${name}: ${l.entries.length} files all equal, ${ad.calls} slices`);
    ad.close();
  }, 600_000);
});

/** A synthetic dat body: blockSize 64 (60 payload bytes), sectors laid out by `next`; payload byte = sector index. */
function synth(sectors: number, next: (i: number) => number): { bytes: Uint8Array; slices: Adapter } {
  const bs = 64;
  const bytes = new Uint8Array(sectors * bs);
  const v = new DataView(bytes.buffer);
  for (let i = 0; i < sectors; i++) {
    v.setUint32(i * bs, next(i), true);
    bytes.fill(i & 0xff, i * bs + 4, (i + 1) * bs);
  }
  const a: Adapter = {
    size: bytes.length, calls: 0, bytes: 0, inFlight: 0, maxInFlight: 0, ranges: [], close: () => undefined,
    slice(s: number, e: number) {
      a.calls++;
      a.ranges.push([s, e]);
      return {
        arrayBuffer: async () => {
          a.inFlight++;
          a.maxInFlight = Math.max(a.maxInFlight, a.inFlight);
          await new Promise((r) => setTimeout(r, 2));
          a.inFlight--;
          return bytes.slice(s, e).buffer;
        },
      };
    },
  };
  return { bytes, slices: a };
}
const SH = { blockSize: 64, fileSize: 64 * 400 };

describe('local dat reader (synthetic dat)', () => {
  const entry = (id: number, sector: number, size: number): LocalDirEntry => ({ id, offset: sector * 64, size, bitFlags: 0 });
  const consecutive = (i: number): number => ((i + 1) % 10 === 0 ? 0 : (i + 1) * 64); // chains of 10 sectors

  it('empty input resolves to an empty map without touching the file', async () => {
    const { slices } = synth(400, consecutive);
    const got = await createLocalChainReader(slices, SH).readMany([]);
    expect(got.size).toBe(0);
    expect(slices.calls).toBe(0);
  });

  it('merges neighbouring small files into far fewer slice calls and returns each payload', async () => {
    const { bytes, slices } = synth(400, (i) => (i % 2 === 0 ? (i + 1) * 64 : 0));
    const es = Array.from({ length: 100 }, (_, i) => entry(i + 1, i * 2, 100)); // two sectors each, 100 bytes
    const got = await createLocalChainReader(slices, SH).readMany(es);
    expect(got.size).toBe(100);
    expect(slices.calls).toBe(1);
    for (const e of es) {
      const a = new Uint8Array(got.get(e.id)!);
      expect(a.length).toBe(100);
      expect(a[0]).toBe(e.offset / 64 & 0xff);
      expect(Array.from(a.subarray(0, 60))).toEqual(Array.from(bytes.subarray(e.offset + 4, e.offset + 64)));
    }
  });

  it('keeps runs apart when the gap exceeds maxGap, and caps a run at maxRun', async () => {
    const { slices } = synth(400, () => 0);
    const es = [entry(1, 0, 10), entry(2, 4, 10), entry(3, 40, 10)]; // ends 64, 4*64 .. ; gap 192 then 2112
    await createLocalChainReader(slices, SH, { maxGap: 192 }).readMany(es);
    expect(slices.ranges).toEqual([[0, 5 * 64], [40 * 64, 41 * 64]]); // 0..64 and 256..320 merge at the 192 gap; 3 is far
    const s2 = synth(400, () => 0).slices;
    await createLocalChainReader(s2, SH, { maxGap: 191 }).readMany(es);
    expect(s2.calls).toBe(3);
    const s3 = synth(400, () => 0).slices;
    await createLocalChainReader(s3, SH, { maxGap: 1 << 20, maxRun: 5 * 64 }).readMany(es);
    expect(s3.ranges).toEqual([[0, 5 * 64], [40 * 64, 41 * 64]]);
    const s4 = synth(400, () => 0).slices;
    await createLocalChainReader(s4, SH, { maxGap: 1 << 20, maxRun: 5 * 64 - 1 }).readMany(es);
    expect(s4.calls).toBe(3);
  });

  it('never has more slice reads in flight than maxInFlight', async () => {
    const { slices } = synth(400, () => 0);
    const es = Array.from({ length: 40 }, (_, i) => entry(i + 1, i * 10, 10));
    const got = await createLocalChainReader(slices, SH, { maxGap: 0, maxInFlight: 3 }).readMany(es);
    expect(got.size).toBe(40);
    expect(slices.calls).toBe(40);
    expect(slices.maxInFlight).toBe(3);
  });

  it('reads duplicate ids once', async () => {
    const { slices } = synth(400, () => 0);
    const e = entry(7, 3, 30);
    const got = await createLocalChainReader(slices, SH).readMany([e, e, { ...e }]);
    expect(got.size).toBe(1);
    expect(slices.calls).toBe(1);
  });

  it('finishes a chain that leaves its run with a slice read', async () => {
    // Sector 0 -> sector 30 -> end; the entry's run covers sectors 0..1 only.
    const { slices, bytes } = synth(400, (i) => (i === 0 ? 30 * 64 : 0));
    const got = await createLocalChainReader(slices, SH).readMany([entry(1, 0, 100)]);
    const a = new Uint8Array(got.get(1)!);
    expect(a.length).toBe(100);
    expect(Array.from(a.subarray(60))).toEqual(Array.from(bytes.subarray(30 * 64 + 4, 30 * 64 + 44)));
    expect(slices.ranges.length).toBe(2);
    expect(slices.ranges[1][0]).toBe(30 * 64);
  });

  it('rejects a chain that ends early, naming the dat offset', async () => {
    const { slices } = synth(400, () => 0); // every sector ends the chain
    await expect(createLocalChainReader(slices, SH).readMany([entry(9, 5, 300)])).rejects.toThrow(/offset 320\b/);
  });

  it('rejects a chain that runs past the end of the file, naming the dat offset', async () => {
    const { slices } = synth(400, () => 0);
    await expect(createLocalChainReader(slices, SH).readMany([entry(9, 399, 300)])).rejects.toThrow(/offset 25536\b/);
  });

  it('passes an IO error from slice through unchanged', async () => {
    const boom = new Error('disk gone');
    const file = { size: 64 * 400, slice: () => ({ arrayBuffer: () => Promise.reject(boom) }) };
    await expect(createLocalChainReader(file, SH).readMany([entry(1, 0, 10)])).rejects.toBe(boom);
  });
});
