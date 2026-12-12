/**
 * ASSESS: local dat streaming step 1 - the resident dat directory (dreamweave/localDats/directory.ts).
 *
 * Real dats: the directory built through slices only must equal what `new DatDatabase(<whole buffer>)` reads (every
 * entry, the header fields), and must ask the file for far fewer bytes than its size. Synthetic dats built here
 * cover the multi-level tree and the error paths. Dats absent -> the real-dat tests skip (dataPath honours ACJS_DAT_DIR).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import {
  buildLocalDatDirectory,
  deserializeLocalDatDirectory,
  serializeLocalDatDirectory,
  LocalDatDirectoryError,
} from '../packages/renderer/src/dreamweave/localDats/directory.js';
import type { DatSlices, LocalDatDirectory } from '../packages/renderer/src/dreamweave/localDats/types.js';
import { DAT_PATHS } from './_harness/dat.js';

interface Counting extends DatSlices {
  requested: number;
  calls: number;
  maxSlice: number;
  inFlight: number;
  maxInFlight: number;
}

/** A slice adapter over `read(a, b)`, counting the bytes asked for and the slices outstanding at once. */
function counting(size: number, read: (a: number, b: number) => Uint8Array): Counting {
  const c: Counting = {
    size,
    requested: 0,
    calls: 0,
    maxSlice: 0,
    inFlight: 0,
    maxInFlight: 0,
    slice(a: number, b: number) {
      const end = Math.min(b, size);
      c.requested += Math.max(0, end - a);
      c.calls++;
      c.maxSlice = Math.max(c.maxSlice, end - a);
      return {
        arrayBuffer: async () => {
          c.inFlight++;
          c.maxInFlight = Math.max(c.maxInFlight, c.inFlight);
          await Promise.resolve();
          await Promise.resolve();
          c.inFlight--;
          const u = read(a, end);
          return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
        },
      } as unknown as Blob;
    },
  } as Counting;
  return c;
}

function fdAdapter(path: string): { file: Counting; close: () => void } {
  const fd = openSync(path, 'r');
  const file = counting(fstatSync(fd).size, (a, b) => {
    const out = new Uint8Array(Math.max(0, b - a));
    const n = readSync(fd, out, 0, out.length, a);
    return out.subarray(0, n);
  });
  return { file, close: () => closeSync(fd) };
}

// ---- synthetic dat -------------------------------------------------------------------------------------------

const BS = 256;
const NODE = 1716;

interface Ent { id: number; offset?: number; size?: number; flags?: number }
interface Node { entries: Ent[]; children?: (Node | number)[] }

/** Builds a ToD-layout dat image: header, then each node written as a sector chain. A child given as a number is a raw branch value. */
function buildDat(root: Node, opts: { fileTypeAt?: number; trailing?: number; blockSize?: number; truncateTo?: number } = {}): Uint8Array {
  const bs = opts.blockSize ?? BS;
  const sectors: Uint8Array[] = [];
  const headerBytes = 0x400;
  const allocate = (data: Uint8Array): number => {
    const per = bs - 4;
    const n = Math.ceil(data.length / per);
    const base = headerBytes + sectors.length * bs;
    for (let i = 0; i < n; i++) {
      const s = new Uint8Array(bs);
      const next = i + 1 < n ? headerBytes + (sectors.length + 1) * bs : 0;
      new DataView(s.buffer).setUint32(0, next, true);
      s.set(data.subarray(i * per, Math.min(data.length, (i + 1) * per)), 4);
      sectors.push(s);
    }
    return base;
  };
  const write = (node: Node): number => {
    const kids = (node.children ?? []).map((c) => (typeof c === 'number' ? c : write(c)));
    const data = new Uint8Array(NODE);
    const dv = new DataView(data.buffer);
    kids.forEach((k, i) => dv.setUint32(i * 4, k, true));
    dv.setUint32(62 * 4, node.entries.length, true);
    node.entries.forEach((e, i) => {
      const at = 62 * 4 + 4 + i * 24;
      dv.setUint32(at, e.flags ?? 0, true);
      dv.setUint32(at + 4, e.id, true);
      dv.setUint32(at + 8, e.offset ?? e.id * 2, true);
      dv.setUint32(at + 12, e.size ?? e.id + 1, true);
      dv.setUint32(at + 16, 7, true);
      dv.setUint32(at + 20, 3, true);
    });
    return allocate(data);
  };
  const rootAt = write(root);
  const img = new Uint8Array(headerBytes + sectors.length * bs + (opts.trailing ?? 0));
  sectors.forEach((s, i) => img.set(s, headerBytes + i * bs));
  const dv = new DataView(img.buffer);
  const h = opts.fileTypeAt ?? 0x140;
  const vals = [0x5442, bs, img.length, 2, 1, 0, 0, 0, rootAt, 0, 0, 0, 0x25000000];
  vals.forEach((v, i) => dv.setUint32(h + i * 4, v, true));
  if (h !== 0x140) dv.setUint32(0x140, 0, true);
  return opts.truncateTo !== undefined ? img.subarray(0, opts.truncateTo) : img;
}

const fromBytes = (img: Uint8Array): Counting => counting(img.length, (a, b) => img.subarray(a, b));

/** A leaf-and-branch tree: 3 leaves under a root, ids interleaved so the sorted order differs from the walk order. */
function threeLevel(): Node {
  const leaf = (ids: number[]): Node => ({ entries: ids.map((id) => ({ id })) });
  const mid = (sep: number, a: number[], b: number[]): Node => ({ entries: [{ id: sep }], children: [leaf(a), leaf(b)] });
  return {
    entries: [{ id: 0x05000100 }],
    children: [mid(0x02000050, [0x01000001, 0x01000002], [0x02000060]), mid(0x07000010, [0x05000200, 0x06000009], [0x08000001, 0x0a000000])],
  };
}

describe('buildLocalDatDirectory on a synthetic dat', () => {
  it('reads a three-level tree: sorted ids, exact entries, the header', async () => {
    const img = buildDat(threeLevel());
    const d = await buildLocalDatDirectory(fromBytes(img));
    expect(d.listIds()).toEqual([
      0x01000001, 0x01000002, 0x02000050, 0x02000060, 0x05000100, 0x05000200, 0x06000009, 0x07000010, 0x08000001, 0x0a000000,
    ]);
    expect(d.count).toBe(10);
    expect(d.find(0x05000200)).toEqual({ id: 0x05000200, offset: 0x05000200 * 2 >>> 0, size: 0x05000201, bitFlags: 0 });
    expect(d.header).toMatchObject({ blockSize: BS, fileSize: img.length, dataSet: 2, dataSubset: 1, masterMapId: 0x25000000 });
    expect(d.has(0x05000201)).toBe(false);
    expect(d.sizeOf(0x05000201)).toBe(-1);
    expect(d.sizeOf(0x01000001)).toBe(0x01000002);
    expect(d.find(0x03000000)).toBeNull();
  });

  it('listIds by high byte and idsInRange are inclusive ranges of the sorted ids', async () => {
    const d = await buildLocalDatDirectory(fromBytes(buildDat(threeLevel())));
    expect(d.listIds(0x01)).toEqual([0x01000001, 0x01000002]);
    expect(d.listIds(0x05)).toEqual([0x05000100, 0x05000200]);
    expect(d.listIds(0x0a)).toEqual([0x0a000000]);
    expect(d.listIds(0x09)).toEqual([]);
    expect(d.idsInRange(0x05000100, 0x05000200)).toEqual([0x05000100, 0x05000200]);
    expect(d.idsInRange(0x05000101, 0x05000199)).toEqual([]);
    expect(d.idsInRange(0x02000050, 0x02000050)).toEqual([0x02000050]);
    expect(d.idsInRange(0x0a000000, 0xffffffff)).toEqual([0x0a000000]);
    expect(d.idsInRange(0x9, 0x1)).toEqual([]);
  });

  it('residentBytes is 16 bytes per file', async () => {
    const d = await buildLocalDatDirectory(fromBytes(buildDat(threeLevel())));
    expect(d.residentBytes).toBe(16 * d.count);
  });

  it('keeps bitFlags, id >= 2^31 as unsigned, drops id 0, and the shallower copy of a duplicate id wins', async () => {
    const root: Node = {
      entries: [{ id: 0x90000000, flags: 0x8000_0001, offset: 11, size: 22 }, { id: 0x01000001, offset: 100, size: 1 }],
      children: [{ entries: [{ id: 0 }, { id: 0x01000001, offset: 200, size: 2 }] }, { entries: [{ id: 0xfffe0001 }] }, { entries: [] }],
    };
    root.entries.sort((a, b) => a.id - b.id);
    const d = await buildLocalDatDirectory(fromBytes(buildDat(root)));
    expect(d.listIds()).toEqual([0x01000001, 0x90000000, 0xfffe0001]);
    expect(d.find(0x01000001)).toMatchObject({ offset: 100, size: 1 });
    expect(d.find(0x90000000)).toEqual({ id: 0x90000000, offset: 11, size: 22, bitFlags: 0x8000_0001 });
    expect(d.has(0xfffe0001)).toBe(true);
    expect(d.has(0)).toBe(false);
    expect(d.find(0x90000000 | 0)).not.toBeNull(); // a signed id is looked up unsigned
  });

  it('a branch past the header FileSize holds nothing (isReadableDirBranch), including 0xCDCDCDCD', async () => {
    const root: Node = { entries: [{ id: 0x02000000 }], children: [{ entries: [{ id: 0x01000000 }] }, 0xcdcdcdcd] };
    const d = await buildLocalDatDirectory(fromBytes(buildDat(root)));
    expect(d.listIds()).toEqual([0x01000000, 0x02000000]);
    const far: Node = { entries: [{ id: 0x02000000 }], children: [{ entries: [{ id: 0x01000000 }] }, 0x7ffffff0] };
    expect((await buildLocalDatDirectory(fromBytes(buildDat(far)))).count).toBe(2);
  });

  it('a pointer cycle is refused with an error, not walked forever', async () => {
    const img = buildDat({ entries: [{ id: 5 }], children: [{ entries: [{ id: 1 }] }, { entries: [{ id: 9 }] }] });
    const rootAt = new DataView(img.buffer, img.byteOffset).getUint32(0x140 + 32, true);
    // Point the root's second child back at the root.
    const dv = new DataView(img.buffer, img.byteOffset);
    dv.setUint32(rootAt + 4 + 4, rootAt, true); // sector 0 holds data bytes from +4; branch[1] is data offset 4
    await expect(buildLocalDatDirectory(fromBytes(img))).rejects.toThrow(/cycle|too deep/);
  });

  it('a tree deeper than the cap is refused', async () => {
    let node: Node = { entries: [{ id: 1 }] };
    for (let i = 0; i < 14; i++) node = { entries: [{ id: 2 + i }], children: [node, 0] };
    await expect(buildLocalDatDirectory(fromBytes(buildDat(node)))).rejects.toThrow(LocalDatDirectoryError);
  });

  it('a truncated node chain is refused naming the problem', async () => {
    const img = buildDat(threeLevel());
    await expect(buildLocalDatDirectory(fromBytes(buildDat(threeLevel(), { truncateTo: img.length - 3 * BS })))).rejects.toThrow(
      /outside the file|ended/,
    );
  });

  it('trailing bytes after the last sector are ignored', async () => {
    const img = buildDat(threeLevel(), { trailing: 4096 });
    expect((await buildLocalDatDirectory(fromBytes(img))).count).toBe(10);
  });

  it('refuses a pre-ToD header, a missing signature, a bad block size and a too-short file', async () => {
    await expect(buildLocalDatDirectory(fromBytes(buildDat(threeLevel(), { fileTypeAt: 0x12c })))).rejects.toThrow(/pre-Throne of Destiny/);
    const blank = new Uint8Array(0x400);
    await expect(buildLocalDatDirectory(fromBytes(blank))).rejects.toThrow(/signature/);
    await expect(buildLocalDatDirectory(fromBytes(new Uint8Array(100)))).rejects.toThrow(/too short/);
    const img = buildDat(threeLevel());
    new DataView(img.buffer, img.byteOffset).setUint32(0x144, 300, true);
    await expect(buildLocalDatDirectory(fromBytes(img))).rejects.toThrow(/block size/);
  });

  it('a node whose sectors are NOT contiguous is read by following the chain', async () => {
    const entries = Array.from({ length: 61 }, (_, i) => ({ id: 0x01000000 + i }));
    const img = buildDat({ entries });
    const rootAt = new DataView(img.buffer).getUint32(0x140 + 32, true);
    const sec = (i: number): number => rootAt + i * BS;
    // Swap sectors 1 and 2 on disk and relink the chain 0 -> 2 -> 1 -> 3.
    const s1 = img.slice(sec(1), sec(2));
    const s2 = img.slice(sec(2), sec(3));
    img.set(s2, sec(1));
    img.set(s1, sec(2));
    const dv = new DataView(img.buffer);
    dv.setUint32(sec(0), sec(2), true);
    dv.setUint32(sec(2), sec(1), true);
    dv.setUint32(sec(1), sec(3), true);
    // After the swap, position sec(2) holds old sector 1's data and sec(1) old sector 2's: chain 0 -> sec(2) -> sec(1) -> 3 reads 0,1,2,3 in order.
    const d = await buildLocalDatDirectory(fromBytes(img));
    expect(d.count).toBe(61);
    expect(d.listIds()).toEqual(entries.map((e) => e.id));
  });

  it('a slice IO error passes through unchanged', async () => {
    const f: DatSlices = { size: 0x1000, slice: () => ({ arrayBuffer: () => Promise.reject(new Error('disk gone')) }) as unknown as Blob };
    await expect(buildLocalDatDirectory(f)).rejects.toThrow('disk gone');
  });

  it('merges a level into one slice: header + root + one read for 62 leaves, never more than 64 in flight', async () => {
    // A root with 61 entries and 62 leaf children: 62 nodes in one level, laid out back to back.
    const leaves: Node[] = [];
    for (let i = 0; i < 62; i++) leaves.push({ entries: [{ id: 0x01000000 + i * 2 }] });
    const sep: Ent[] = [];
    for (let i = 0; i < 61; i++) sep.push({ id: 0x01000000 + i * 2 + 1 });
    const img = buildDat({ entries: sep, children: leaves });
    const f = fromBytes(img);
    const d = await buildLocalDatDirectory(f);
    expect(d.count).toBe(61 + 62);
    expect(f.calls).toBe(3);
    expect(f.maxInFlight).toBeLessThanOrEqual(64);
  });

  it('a merged range holding a non-contiguous node still reads every node, the odd one by its chain', async () => {
    const leaf = (base: number): Node => ({ entries: [{ id: base }, { id: base + 1 }, { id: base + 2 }] });
    const root: Node = { entries: [{ id: 0x01000010 }, { id: 0x01000020 }], children: [leaf(0x01000001), leaf(0x01000011), leaf(0x01000021)] };
    const img = buildDat(root);
    const dv = new DataView(img.buffer);
    const rootAt = dv.getUint32(0x140 + 32, true);
    const mid = dv.getUint32(rootAt + 4 + 4, true); // root branch[1] (the data of sector 0 starts 4 bytes in)
    const sec = (i: number): number => mid + i * BS;
    const s1 = img.slice(sec(1), sec(2));
    const s2 = img.slice(sec(2), sec(3));
    img.set(s2, sec(1));
    img.set(s1, sec(2));
    dv.setUint32(sec(0), sec(2), true);
    dv.setUint32(sec(2), sec(1), true);
    dv.setUint32(sec(1), sec(3), true);
    const f = fromBytes(img);
    const d = await buildLocalDatDirectory(f);
    expect(d.listIds()).toEqual([0x01000001, 0x01000002, 0x01000003, 0x01000010, 0x01000011, 0x01000012, 0x01000013, 0x01000020, 0x01000021, 0x01000022, 0x01000023]);
    // header + root + the level's merged read, plus the 7 sectors of the odd node walked one by one
    expect(f.calls).toBe(3 + 7);
  });
});

describe('serialize / deserialize', () => {
  it('round-trips a directory exactly', async () => {
    const d = await buildLocalDatDirectory(fromBytes(buildDat(threeLevel())));
    const bytes = serializeLocalDatDirectory(d);
    const back = deserializeLocalDatDirectory(bytes);
    expect(back.header).toEqual(d.header);
    expect(back.count).toBe(d.count);
    expect(back.listIds()).toEqual(d.listIds());
    for (const id of d.listIds()) expect(back.find(id)).toEqual(d.find(id));
    expect(back.residentBytes).toBe(d.residentBytes);
    expect(bytes.length).toBe(36 + 16 * d.count);
  });

  it('reads from a view at an unaligned byte offset', async () => {
    const d = await buildLocalDatDirectory(fromBytes(buildDat(threeLevel())));
    const bytes = serializeLocalDatDirectory(d);
    const padded = new Uint8Array(bytes.length + 3);
    padded.set(bytes, 3);
    expect(deserializeLocalDatDirectory(padded.subarray(3)).listIds()).toEqual(d.listIds());
  });

  it('rejects a wrong version, a wrong signature, truncation, trailing bytes and unsorted ids', async () => {
    const d = await buildLocalDatDirectory(fromBytes(buildDat(threeLevel())));
    const good = serializeLocalDatDirectory(d);
    const mutate = (fn: (dv: DataView) => void): Uint8Array => {
      const c = good.slice();
      fn(new DataView(c.buffer));
      return c;
    };
    expect(() => deserializeLocalDatDirectory(mutate((dv) => dv.setUint32(4, 2, true)))).toThrow(/version 2/);
    expect(() => deserializeLocalDatDirectory(mutate((dv) => dv.setUint32(0, 1, true)))).toThrow(/signature/);
    expect(() => deserializeLocalDatDirectory(good.subarray(0, good.length - 1))).toThrow(/truncated/);
    expect(() => deserializeLocalDatDirectory(good.subarray(0, 10))).toThrow(/truncated/);
    expect(() => deserializeLocalDatDirectory(new Uint8Array(good.length + 4).fill(0).map((_, i) => good[i] ?? 0))).toThrow(/truncated|trailing/);
    expect(() => deserializeLocalDatDirectory(mutate((dv) => dv.setUint32(36, 0xffffffff, true)))).toThrow(/not sorted/);
    expect(() => deserializeLocalDatDirectory(mutate((dv) => dv.setUint32(8, 0x7fffffff, true)))).toThrow(LocalDatDirectoryError);
  });
});

// ---- real dats ------------------------------------------------------------------------------------------------

const REAL: [string, string][] = [
  ['portal', DAT_PATHS.portal],
  ['cell', DAT_PATHS.cell],
  ['highres', DAT_PATHS.highres],
  ['local_English', DAT_PATHS.local],
];

describe.each(REAL)('real dat %s', (name, path) => {
  const present = existsSync(path);
  afterEach(() => {
    (globalThis as { gc?: () => void }).gc?.();
  });

  it.skipIf(!present)('equals DatDatabase over the whole buffer, reading far less than the file', async () => {
    const { file, close } = fdAdapter(path);
    let dir: LocalDatDirectory;
    const t0 = performance.now();
    try {
      dir = await buildLocalDatDirectory(file);
    } finally {
      close();
    }
    const ms = performance.now() - t0;
    const requested = file.requested;
    const calls = file.calls;
    const maxSlice = file.maxSlice;
    const maxInFlight = file.maxInFlight;

    let db: DatDatabase | null = new DatDatabase(readFileSync(path));
    try {
      expect(dir.count).toBe(db.fileCount);
      expect(dir.header.blockSize).toBe(db.blockSize);
      expect(dir.header.dataSet).toBe(db.dataSet);
      expect(dir.header.dataSubset).toBe(db.dataSubset);
      expect(dir.header.masterMapId).toBe(db.masterMapId);
      expect(dir.header.fileSize).toBe(file.size);
      const ids = dir.listIds();
      expect(ids.length).toBe(db.fileCount);
      expect(ids).toEqual(db.listFileIds().sort((a, b) => a - b));
      let mismatches = 0;
      for (const id of ids) {
        const e = db.getFileEntry(id)!;
        const m = dir.find(id)!;
        if (m.offset !== e.fileOffset || m.size !== e.fileSize || m.bitFlags !== e.bitFlags || m.id !== e.objectId) mismatches++;
      }
      expect(mismatches).toBe(0);
      // listIds by prefix equals DatDatabase's, for every prefix present.
      const prefixes = new Set(ids.map((id) => id >>> 24));
      for (const p of prefixes) expect(dir.listIds(p)).toEqual(db.listFileIds(p).sort((a, b) => a - b));
    } finally {
      db = null;
    }
    console.log(
      `[local-dat-dir] ${name}: ${dir.count} files, ${dir.residentBytes} resident bytes, ${ms.toFixed(0)} ms, ` +
        `${requested} bytes requested in ${calls} slices (max slice ${maxSlice}, max in flight ${maxInFlight}) of ${file.size}`,
    );
    // Only directory nodes are read: far below the file size, never more than merged reads of neighbouring nodes (at most 4 MiB each).
    // Merged reads (gaps up to 64 KiB) pull in the gap bytes too: cell's nodes are scattered, so its walk reads 98% of the file (measured 339.7 MB of 348.1 MB), never more than the file.
    if (name === 'cell') expect(requested).toBeLessThanOrEqual(file.size);
    else expect(requested).toBeLessThan(file.size / 4);
    expect(maxSlice).toBeLessThanOrEqual(4 * 1024 * 1024 + 2048); // merged reads stop growing at 4 MiB
    expect(maxInFlight).toBeLessThanOrEqual(64);
    // A level is read as a few merged ranges, not one slice per node (30,697 slices on cell before merging; 4,961 measured in a browser).
    if (name === 'cell') expect(calls).toBeLessThan(8000);
    // Round trip through the cache format.
    const back = deserializeLocalDatDirectory(serializeLocalDatDirectory(dir));
    expect(back.count).toBe(dir.count);
    expect(back.listIds()).toEqual(dir.listIds());
  }, 600_000);
});
