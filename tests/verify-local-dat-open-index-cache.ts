/**
 * Local dat streaming: openLocalStreamingDats with the OPFS index cache (open.ts obtainIndex, indexCache.ts).
 * Fake files count every slice taken from them, fake readers count every eager read, and an in-memory OPFS root holds
 * the cache. Covers: a hit reads no directory and no eager file from the dat (only the one header slice that proves the
 * file is the one cached); a miss builds and saves in the background; a changed identity rebuilds; a corrupted cache file
 * and a header that disagrees rebuild; a failing save never fails the open; no identity means no cache.
 */
import { describe, expect, it } from 'vitest';
import { LocalGameFileError } from '../packages/renderer/src/dreamweave/files/localGameFileError.js';
import type { DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import {
  ITERATION_RECORD_ID, LOCAL_DAT_PHASE, type LocalDatRole, type LocalDatRoleConfig,
} from '../packages/renderer/src/dreamweave/localDats/config.js';
import { openLocalStreamingDats } from '../packages/renderer/src/dreamweave/localDats/open.js';
import { datIndexFileName, type IndexCacheDir } from '../packages/renderer/src/dreamweave/localDats/indexCache.js';
import { LocalDatStore } from '../packages/renderer/src/dreamweave/localDats/store.js';
import type { DatSlices, LocalChainReader, LocalDatDirectory, LocalDirEntry } from '../packages/renderer/src/dreamweave/localDats/types.js';

const FILE_SIZE = 1 << 20;

/* ---- fakes ---- */

function payloadOf(id: number, size: number): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (id + i * 7) & 0xff;
  return b;
}

function fakeDirectory(files: Array<{ id: number; size: number }>, header: Partial<LocalDatDirectory['header']> = {}): LocalDatDirectory {
  const sorted = [...files].sort((a, b) => a.id - b.id);
  const byId = new Map(sorted.map((f, i) => [f.id >>> 0, { id: f.id >>> 0, offset: 0x400 + i * 4096, size: f.size, bitFlags: 0 } as LocalDirEntry]));
  const ids = sorted.map((f) => f.id >>> 0);
  return {
    header: { blockSize: 0x100, fileSize: FILE_SIZE, dataSet: 2, dataSubset: 1, masterMapId: 0x25000000, bTreeRoot: 0x400, ...header },
    count: ids.length,
    find: (id) => byId.get(id >>> 0) ?? null,
    has: (id) => byId.has(id >>> 0),
    sizeOf: (id) => byId.get(id >>> 0)?.size ?? -1,
    listIds: (p) => (p === undefined ? [...ids] : ids.filter((id) => id >>> 24 === p)),
    idsInRange: (lo, hi) => ids.filter((id) => id >= lo && id <= hi),
    residentBytes: ids.length * 16,
  };
}

const lbId = (lb: number, low: number): number => ((lb << 16) | low) >>> 0;
const DIR_FILES: Record<LocalDatRole, Array<{ id: number; size: number }>> = {
  portal: [{ id: 0x02000001, size: 20 }, { id: 0x06000001, size: 20 }],
  local: [{ id: 0x21000001, size: 20 }],
  cell: [{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 40 }, { id: lbId(1, 0xfffe), size: 24 }, { id: lbId(1, 0x100), size: 100 }],
  highres: [{ id: 0x41000001, size: 20 }, { id: ITERATION_RECORD_ID, size: 16 }],
};

const allRanged: Record<LocalDatRole, LocalDatRoleConfig> = {
  portal: { mode: 'ranged', eager: { typePrefixes: [0x02] }, grouping: 'file' },
  local: { mode: 'ranged', eager: {}, grouping: 'file' },
  cell: { mode: 'ranged', eager: LOCAL_DAT_PHASE.cell.eager, grouping: 'landblock' },
  highres: { mode: 'ranged', eager: LOCAL_DAT_PHASE.highres.eager, grouping: 'file' },
};
const ROLES = Object.keys(allRanged) as DatRole[];

/** A dat file that counts the slices taken from it and answers the header read like a real dat. */
function fakeFile(role: DatRole, slices: Array<{ role: DatRole; a: number; b: number }>, header: { blockSize: number; fileSize: number }): DatSlices & { tag: DatRole } {
  return {
    tag: role,
    size: FILE_SIZE,
    slice: (a: number, b: number) => {
      slices.push({ role, a, b });
      const raw = new Uint8Array(Math.max(0, b - a));
      const dv = new DataView(raw.buffer);
      const at = (abs: number): number => abs - a;
      if (a === 0x12c && b === 0x1a0) {
        dv.setUint32(at(0x140), 0x5442, true);
        dv.setUint32(at(0x144), header.blockSize, true);
        dv.setUint32(at(0x148), header.fileSize, true);
        dv.setUint32(at(0x14c), 2, true);
        dv.setUint32(at(0x150), 1, true);
        dv.setUint32(at(0x160), 0x400, true);
        dv.setUint32(at(0x170), 0x25000000, true);
      }
      return { arrayBuffer: async () => raw.buffer as ArrayBuffer };
    },
  } as unknown as DatSlices & { tag: DatRole };
}

/** An in-memory OPFS root for the index cache (a directory tree of files, with the writable and move the cache uses). */
class MemFile {
  data = new Uint8Array(0);
  constructor(readonly dir: MemDir, public name: string) {}
  async getFile() { const d = this.data.slice(); return { arrayBuffer: async () => d.buffer as ArrayBuffer }; }
  async createWritable() {
    return {
      write: async (b: Uint8Array) => { if (this.dir.root.failWrites) throw new Error('QuotaExceededError'); this.data = b.slice(); },
      close: async () => {},
      abort: async () => {},
    };
  }
  async move(dest: MemDir, name: string) { this.dir.files.delete(this.name); this.name = name; dest.files.set(name, this); }
}
class MemDir implements IndexCacheDir {
  dirs = new Map<string, MemDir>();
  files = new Map<string, MemFile>();
  constructor(readonly root: { failWrites: boolean; failDirs: boolean }) {}
  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<IndexCacheDir> {
    if (this.root.failDirs) throw new Error('SecurityError');
    let d = this.dirs.get(name);
    if (!d) {
      if (!opts?.create) throw new Error('NotFoundError');
      d = new MemDir(this.root); this.dirs.set(name, d);
    }
    return d;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    let f = this.files.get(name);
    if (!f) {
      if (!opts?.create) throw new Error('NotFoundError');
      f = new MemFile(this, name); this.files.set(name, f);
    }
    return f as never;
  }
  async removeEntry(name: string): Promise<void> { this.files.delete(name); }
  async *entries(): AsyncIterable<[string, { kind: string }]> { for (const n of [...this.files.keys()]) yield [n, { kind: 'file' }]; }
}
const memRoot = (): { root: MemDir; opts: { failWrites: boolean; failDirs: boolean } } => {
  const opts = { failWrites: false, failDirs: false };
  return { root: new MemDir(opts), opts };
};
/** The cache files saved so far (the index dir is dreamweave/dat-index/v1). */
const cacheFiles = (root: MemDir): Map<string, MemFile> => root.dirs.get('dreamweave')?.dirs.get('dat-index')?.dirs.get('v1')?.files ?? new Map();
const waitFor = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for the cache saves');
    await new Promise((r) => setTimeout(r, 5));
  }
};

class FakeReader implements LocalChainReader {
  calls: number[][] = [];
  async readMany(entries: readonly LocalDirEntry[]): Promise<Map<number, ArrayBuffer>> {
    this.calls.push(entries.map((e) => e.id));
    const out = new Map<number, ArrayBuffer>();
    for (const e of entries) out.set(e.id, payloadOf(e.id, e.size).buffer as ArrayBuffer);
    return out;
  }
}

/** One open over the fakes; returns what it touched. */
async function run(opts: {
  indexRoot: IndexCacheDir;
  identity?: (role: DatRole) => string | null;
  header?: { blockSize: number; fileSize: number };
  dirFiles?: Partial<Record<LocalDatRole, Array<{ id: number; size: number }>>>;
}) {
  const slices: Array<{ role: DatRole; a: number; b: number }> = [];
  const built: DatRole[] = [];
  const readers: FakeReader[] = [];
  const header = opts.header ?? { blockSize: 0x100, fileSize: FILE_SIZE };
  const source = {
    kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true,
    identity: opts.identity ?? ((role: DatRole) => `folder:install:${FILE_SIZE}:1:${role}`),
    fileFor: async (role: DatRole) => fakeFile(role, slices, header),
  } as never;
  const sd = await openLocalStreamingDats({
    readWhole: async () => { throw new Error('every role is ranged here'); },
    phase: allRanged,
    deps: {
      source: async () => source,
      locks: null,
      indexRoot: opts.indexRoot,
      buildDirectory: async (f) => {
        const role = (f as unknown as { tag: DatRole }).tag;
        built.push(role);
        return fakeDirectory(opts.dirFiles?.[role] ?? DIR_FILES[role]);
      },
      createReader: () => { const r = new FakeReader(); readers.push(r); return r; },
    },
  });
  return { sd, slices, built, readers, eagerReads: () => readers.reduce((n, r) => n + r.calls.length, 0) };
}

describe('openLocalStreamingDats with the OPFS index cache', () => {
  it('a first open builds every directory, reads the eager files, and saves the indexes in the background', async () => {
    const { root } = memRoot();
    const r = await run({ indexRoot: root });
    expect([...r.built].sort()).toEqual([...ROLES].sort());
    expect(r.eagerReads()).toBeGreaterThan(0);
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    const names = [...cacheFiles(root).keys()].sort();
    expect(names).toEqual(ROLES.map((role) => datIndexFileName(role, `folder:install:${FILE_SIZE}:1:${role}`)).sort());
  });

  it('a second open with the same identity reads no directory and no eager file from the dat, and serves the same bytes', async () => {
    const { root } = memRoot();
    await run({ indexRoot: root });
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    const r = await run({ indexRoot: root });
    expect(r.built).toEqual([]); // no directory built
    expect(r.eagerReads()).toBe(0); // no eager file read through the chain reader
    // The only slices taken from the files are the one header read per role that proves the file is the cached one.
    expect(r.slices.length).toBe(ROLES.length);
    for (const s of r.slices) expect([s.a, s.b]).toEqual([0x12c, 0x1a0]);
    const cell = r.sd.cell;
    const terrain = lbId(1, 0xffff);
    expect(r.sd.store.isResident('cell', terrain)).toBe(true);
    expect([...new Uint8Array(cell.getFileData(terrain)!)]).toEqual([...payloadOf(terrain, 40)]);
    expect(r.sd.store.isResident('cell', lbId(1, 0x100))).toBe(false); // on-demand files are not in the cache
    expect(cell.hasFile(lbId(1, 0x100))).toBe(true); // but the cached directory knows them
    expect(r.sd.highres.hasFile(0x41000001)).toBe(true);
    expect(r.sd.store.stats.packBytes).toBeGreaterThan(0);
  });

  it('a changed identity rebuilds that role and replaces its cache file', async () => {
    const { root } = memRoot();
    await run({ indexRoot: root });
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    const oldCell = datIndexFileName('cell', `folder:install:${FILE_SIZE}:1:cell`);
    const newId = `folder:install:${FILE_SIZE}:2:cell`;
    const r = await run({ indexRoot: root, identity: (role) => (role === 'cell' ? newId : `folder:install:${FILE_SIZE}:1:${role}`) });
    expect(r.built).toEqual(['cell']);
    await waitFor(() => cacheFiles(root).has(datIndexFileName('cell', newId)));
    await waitFor(() => !cacheFiles(root).has(oldCell));
    expect(cacheFiles(root).size).toBe(ROLES.length);
  });

  it('a corrupted cache file is rebuilt (the other roles still hit) and the bad file is replaced', async () => {
    const { root } = memRoot();
    await run({ indexRoot: root });
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    const f = cacheFiles(root).get(datIndexFileName('cell', `folder:install:${FILE_SIZE}:1:cell`))!;
    f.data = f.data.slice();
    f.data[f.data.length >> 1] ^= 0xff;
    const r = await run({ indexRoot: root });
    expect(r.built).toEqual(['cell']);
    const c = r.sd.cell;
    expect([...new Uint8Array(c.getFileData(lbId(1, 0xffff))!)]).toEqual([...payloadOf(lbId(1, 0xffff), 40)]);
    await waitFor(() => {
      const again = cacheFiles(root).get(datIndexFileName('cell', `folder:install:${FILE_SIZE}:1:cell`));
      return !!again && again.data.length > 0 && again.data !== f.data;
    });
    const third = await run({ indexRoot: root });
    expect(third.built).toEqual([]); // the rebuilt save is a good one
  });

  it('a live header that disagrees with the cached directory (block size or file size) rebuilds', async () => {
    const { root } = memRoot();
    await run({ indexRoot: root });
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    const blk = await run({ indexRoot: root, header: { blockSize: 0x200, fileSize: FILE_SIZE } });
    expect([...blk.built].sort()).toEqual([...ROLES].sort());
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    const fsz = await run({ indexRoot: root, header: { blockSize: 0x100, fileSize: FILE_SIZE + 4096 } });
    expect(fsz.built.length).toBe(ROLES.length);
  });

  it('a save that fails (quota) does not fail the open, and a later open builds again', async () => {
    const { root, opts } = memRoot();
    opts.failWrites = true;
    const r = await run({ indexRoot: root });
    expect(r.sd.store.isResident('cell', lbId(1, 0xffff))).toBe(true);
    await new Promise((res) => setTimeout(res, 60));
    expect([...cacheFiles(root).values()].filter((f) => f.data.length > 0).length).toBe(0); // nothing half written survives as a cache
    const again = await run({ indexRoot: root });
    expect(again.built.length).toBe(ROLES.length);
  });

  it('an OPFS that cannot even open the cache directory does not fail the open either', async () => {
    const { root, opts } = memRoot();
    opts.failDirs = true;
    const r = await run({ indexRoot: root });
    expect(r.built.length).toBe(ROLES.length);
    await new Promise((res) => setTimeout(res, 40));
    expect((r.sd.store as LocalDatStore).failed).toBe(false);
  });

  it('with no identity there is no cache: the directory is built each time and nothing is saved', async () => {
    const { root } = memRoot();
    await run({ indexRoot: root, identity: () => null });
    await new Promise((res) => setTimeout(res, 60));
    expect(cacheFiles(root).size).toBe(0);
    const r = await run({ indexRoot: root, identity: () => null });
    expect(r.built.length).toBe(ROLES.length);
  });

  it('a file that is not a dat fails the open as before even when a cache entry exists for its identity', async () => {
    const { root } = memRoot();
    await run({ indexRoot: root });
    await waitFor(() => cacheFiles(root).size === ROLES.length);
    // Same identity, but the live file's header read yields no signature, and building then rejects like a non-dat.
    const slices: unknown[] = [];
    const source = {
      kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true,
      identity: (role: DatRole) => `folder:install:${FILE_SIZE}:1:${role}`,
      fileFor: async (role: DatRole) => ({ tag: role, size: FILE_SIZE, slice: (a: number, b: number) => { slices.push([a, b]); return { arrayBuffer: async () => new ArrayBuffer(Math.max(0, b - a)) }; } }) as never,
    } as never;
    await expect(openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); },
      phase: allRanged,
      deps: { source: async () => source, locks: null, indexRoot: root, buildDirectory: async () => { throw new Error('not a dat'); }, createReader: () => new FakeReader() },
    })).rejects.toBeInstanceOf(LocalGameFileError);
  });
});

describe('LocalDatStore eagerBytes', () => {
  it('installs the eager ids it is given without reading them, and reads the eager ids it was not given', async () => {
    const dir = fakeDirectory(DIR_FILES.cell);
    const reader = new FakeReader();
    const terrain = lbId(1, 0xffff), info = lbId(1, 0xfffe);
    const store = await LocalDatStore.open({
      ranged: {
        cell: {
          directory: dir, reader, grouping: 'landblock',
          eager: [ITERATION_RECORD_ID, terrain, info],
          eagerBytes: new Map<number, ArrayBuffer>([[terrain, payloadOf(terrain, 40).buffer as ArrayBuffer], [lbId(1, 0x100), new ArrayBuffer(8)]]),
        },
      },
    });
    expect(reader.calls.flat().sort()).toEqual([ITERATION_RECORD_ID, info].sort()); // only the two it was not given
    expect(store.isResident('cell', terrain)).toBe(true);
    expect([...store.peek('cell', terrain)!]).toEqual([...payloadOf(terrain, 40)]);
    expect(store.isResident('cell', lbId(1, 0x100))).toBe(false); // bytes for an id outside `eager` are ignored
    expect(store.stats.packBytes).toBe(40 + 16 + 24);
    const snap = store.eagerSnapshot('cell');
    expect([...snap.keys()].sort()).toEqual([ITERATION_RECORD_ID, terrain, info].sort());
    new Uint8Array(snap.get(terrain)!).fill(0); // a snapshot is a copy: the store's own bytes are untouched
    expect([...store.peek('cell', terrain)!]).toEqual([...payloadOf(terrain, 40)]);
  });
});
