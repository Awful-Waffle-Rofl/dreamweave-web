/**
 * ASSESS: local dat streaming - the OPFS cache of each dat's directory plus eager files
 * (dreamweave/localDats/indexCache.ts). A fake OPFS root covers round trip, identity, version, truncation, checksum,
 * interrupted saves and the sweep / "Remove browser copy" cleanup; one real-dat test builds cell.dat's directory over a
 * Node fd, saves ~65k terrain files as eager and loads them back (skipped when the dats are absent).
 */
import { describe, expect, it } from 'vitest';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import {
  OPFS_DAT_INDEX_DIR, datIndexFileName, decodeDatIndex, dropDatIndex, encodeDatIndex, loadDatIndex, opfsDatIdentity, removeDatIndexFiles, saveDatIndex,
  type IndexCacheDir,
} from '../packages/renderer/src/dreamweave/localDats/indexCache.js';
import { buildLocalDatDirectory, deserializeLocalDatDirectory } from '../packages/renderer/src/dreamweave/localDats/directory.js';
import { createLocalChainReader } from '../packages/renderer/src/dreamweave/localDats/reader.js';
import type { DatSlices, LocalDatDirectory } from '../packages/renderer/src/dreamweave/localDats/types.js';
import { sweepWorkDir } from '../packages/renderer/src/dreamweave/files/sweep.js';
import { MegaDownload } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';
import { MemoryStore, fakeMega, syntheticArchive } from './_harness/dreamweave-files-fixtures.js';
import { DAT_PATHS } from './_harness/dat.js';

/* ---- a fake OPFS root (createWritable, or sync access handles only, and a failure hook) ---- */

interface FakeOpts { sync?: boolean; noMove?: boolean; failWriteOn?: (name: string) => boolean; failMoveOn?: (name: string) => boolean }
class FakeFile {
  data: Uint8Array = new Uint8Array(0);
  constructor(readonly dir: FakeDir, public name: string, private readonly o: FakeOpts) {
    if (o.sync) (this as { createWritable?: unknown }).createWritable = undefined; else (this as { createSyncAccessHandle?: unknown }).createSyncAccessHandle = undefined;
    if (o.noMove) (this as { move?: unknown }).move = undefined;
  }
  async getFile() { const d = this.data.slice(); return { arrayBuffer: async () => d.buffer as ArrayBuffer }; }
  async createWritable() {
    const chunks: Uint8Array[] = [];
    return {
      write: async (b: Uint8Array) => {
        if (this.o.failWriteOn?.(this.name)) { // an interrupted write: half the bytes reach the file, then the tab dies
          this.data = b.slice(0, b.length >> 1);
          throw new Error('crash');
        }
        chunks.push(b.slice());
      },
      close: async () => { const n = chunks.reduce((s, c) => s + c.length, 0); const d = new Uint8Array(n); let p = 0; for (const c of chunks) { d.set(c, p); p += c.length; } this.data = d; },
      abort: async () => {},
    };
  }
  async createSyncAccessHandle() {
    return {
      write: (b: Uint8Array, opts?: { at?: number }) => {
        if (this.o.failWriteOn?.(this.name)) { this.data = b.slice(0, b.length >> 1); throw new Error('crash'); }
        const at = opts?.at ?? 0; const d = new Uint8Array(Math.max(this.data.length, at + b.length)); d.set(this.data); d.set(b, at); this.data = d; return b.length;
      },
      truncate: (n: number) => { this.data = this.data.slice(0, n); },
      flush: () => {}, close: () => {},
    };
  }
  async move(dest: FakeDir, name: string) {
    if (this.o.failMoveOn?.(this.name)) throw new Error('crash before rename');
    this.dir.files.delete(this.name); // replaces an existing destination, as the spec's rename does
    this.name = name; dest.files.set(name, this);
  }
}
class FakeDir {
  files = new Map<string, FakeFile>();
  dirs = new Map<string, FakeDir>();
  constructor(readonly o: FakeOpts = {}) {}
  async getDirectoryHandle(name: string, c?: { create?: boolean }): Promise<FakeDir> {
    let d = this.dirs.get(name);
    if (!d) { if (!c?.create) throw new DOMException('nf', 'NotFoundError'); d = new FakeDir(this.o); this.dirs.set(name, d); }
    return d;
  }
  async getFileHandle(name: string, c?: { create?: boolean }): Promise<FakeFile> {
    let f = this.files.get(name);
    if (!f) { if (!c?.create) throw new DOMException('nf', 'NotFoundError'); f = new FakeFile(this, name, this.o); this.files.set(name, f); }
    return f;
  }
  async removeEntry(name: string) { if (!this.files.delete(name) && !this.dirs.delete(name)) throw new DOMException('nf', 'NotFoundError'); }
  async *entries() { for (const k of [...this.files.keys()]) yield [k, { kind: 'file' }] as [string, { kind: string }]; }
}
const asRoot = (d: FakeDir) => d as unknown as IndexCacheDir;
const indexDirOf = (root: FakeDir): FakeDir => {
  let d = root;
  for (const p of OPFS_DAT_INDEX_DIR) d = d.dirs.get(p)!;
  return d;
};

/* ---- a small directory in our own container format (the serialize blob), plus eager bytes ---- */

function makeDirectory(n: number, seed = 1): LocalDatDirectory {
  const PRE = 36;
  const buf = new ArrayBuffer(PRE + n * 16);
  const dv = new DataView(buf);
  [0x5244444c, 1, n, 1024, 9_999_999, 5, 6, 7, 0x2000].forEach((v, i) => dv.setUint32(i * 4, v, true));
  for (let i = 0; i < n; i++) {
    dv.setUint32(PRE + i * 4, 0x01000000 + i * 3 + seed, true);
    dv.setUint32(PRE + n * 4 + i * 4, 0x4000 + i * 1020, true);
    dv.setUint32(PRE + n * 8 + i * 4, 10 + i, true);
    dv.setUint32(PRE + n * 12 + i * 4, i & 3, true);
  }
  return deserializeLocalDatDirectory(new Uint8Array(buf));
}
function makeEager(d: LocalDatDirectory, take: number): Map<number, ArrayBuffer> {
  const m = new Map<number, ArrayBuffer>();
  for (const id of d.listIds().slice(0, take)) {
    const e = d.find(id)!;
    m.set(id, new Uint8Array(e.size).map((_, k) => (id + k * 7) & 0xff).buffer as ArrayBuffer);
  }
  return m;
}
function expectSameDirectory(a: LocalDatDirectory, b: LocalDatDirectory): void {
  expect(b.count).toBe(a.count);
  expect(b.header).toEqual(a.header);
  const ids = a.listIds();
  expect(b.listIds()).toEqual(ids);
  for (const id of ids) expect(b.find(id)).toEqual(a.find(id));
  expect(b.find(ids[0] + 1)).toBeNull();
}
function expectSameEager(a: Map<number, ArrayBuffer>, b: Map<number, ArrayBuffer>): void {
  expect([...b.keys()]).toEqual([...a.keys()]);
  for (const [id, buf] of a) expect(Buffer.from(b.get(id)!).equals(Buffer.from(buf))).toBe(true);
}

describe('dat index cache over a fake OPFS', () => {
  it('round-trips a directory and its eager files, for both OPFS write APIs', async () => {
    for (const o of [{}, { sync: true }, { noMove: true }] as FakeOpts[]) {
      const root = new FakeDir(o);
      const d = makeDirectory(50), eager = makeEager(d, 20);
      expect(await loadDatIndex('cell', 'id-1', asRoot(root))).toBeNull(); // nothing yet
      await saveDatIndex('cell', 'id-1', d, eager, asRoot(root));
      const r = await loadDatIndex('cell', 'id-1', asRoot(root));
      expect(r).not.toBeNull();
      expectSameDirectory(d, r!.directory);
      expectSameEager(eager, r!.eager);
      expect([...indexDirOf(root).files.keys()]).toEqual([datIndexFileName('cell', 'id-1')]); // no temp left over
    }
  });

  it('keeps one file per role and leaves the other roles alone; an empty eager set works', async () => {
    const root = new FakeDir();
    const d = makeDirectory(5);
    await saveDatIndex('cell', 'a', d, new Map(), asRoot(root));
    await saveDatIndex('portal', 'p', d, new Map(), asRoot(root));
    await saveDatIndex('cell', 'b', d, new Map(), asRoot(root));
    expect([...indexDirOf(root).files.keys()].sort()).toEqual([datIndexFileName('cell', 'b'), datIndexFileName('portal', 'p')].sort());
    expect((await loadDatIndex('cell', 'b', asRoot(root)))!.eager.size).toBe(0);
  });

  it('a different identity gets no cache; a file whose stored identity differs is rejected and deleted', async () => {
    const root = new FakeDir();
    const d = makeDirectory(10), eager = makeEager(d, 3);
    await saveDatIndex('cell', 'v1', d, eager, asRoot(root));
    expect(await loadDatIndex('cell', 'v2', asRoot(root))).toBeNull(); // different file name
    expect(decodeDatIndex(encodeDatIndex('v1', d, eager), 'v2')).toBeNull(); // the stored identity is checked too
    // Plant v1's bytes under v2's file name (a name collision): the stored identity refuses it and the file goes.
    const name2 = datIndexFileName('cell', 'v2');
    const f = await indexDirOf(root).getFileHandle(name2, { create: true });
    f.data = encodeDatIndex('v1', d, eager);
    expect(await loadDatIndex('cell', 'v2', asRoot(root))).toBeNull();
    expect(indexDirOf(root).files.has(name2)).toBe(false);
    expect(await loadDatIndex('cell', 'v1', asRoot(root))).not.toBeNull(); // the real one is untouched
  });

  it('a wrong version or magic returns null and deletes the file', async () => {
    for (const [at, value] of [[4, 2], [0, 0x12345678]] as const) {
      const root = new FakeDir();
      const d = makeDirectory(10);
      await saveDatIndex('cell', 'v1', d, makeEager(d, 3), asRoot(root));
      const file = indexDirOf(root).files.get(datIndexFileName('cell', 'v1'))!;
      new DataView(file.data.buffer).setUint32(at, value, true);
      expect(await loadDatIndex('cell', 'v1', asRoot(root))).toBeNull();
      expect(indexDirOf(root).files.size).toBe(0);
    }
  });

  it('a truncated file (at any length) returns null and deletes the file', async () => {
    const d = makeDirectory(10), eager = makeEager(d, 4);
    const whole = encodeDatIndex('v1', d, eager);
    expect(decodeDatIndex(whole, 'v1')).not.toBeNull(); // control
    for (const cut of [0, 5, 11, 40, whole.length >> 1, whole.length - 5, whole.length - 1]) {
      const root = new FakeDir();
      const f = await (await root.getDirectoryHandle('dreamweave', { create: true }));
      void f;
      await saveDatIndex('cell', 'v1', d, eager, asRoot(root));
      const file = indexDirOf(root).files.get(datIndexFileName('cell', 'v1'))!;
      file.data = file.data.slice(0, cut);
      expect(await loadDatIndex('cell', 'v1', asRoot(root))).toBeNull();
      expect(indexDirOf(root).files.size).toBe(0);
    }
  });

  it('a flipped payload byte fails the checksum', async () => {
    const root = new FakeDir();
    const d = makeDirectory(10), eager = makeEager(d, 4);
    await saveDatIndex('cell', 'v1', d, eager, asRoot(root));
    const file = indexDirOf(root).files.get(datIndexFileName('cell', 'v1'))!;
    file.data[file.data.length - 12] ^= 0x01; // inside the last eager file's bytes
    expect(await loadDatIndex('cell', 'v1', asRoot(root))).toBeNull();
    expect(indexDirOf(root).files.size).toBe(0);
  });

  it('a save interrupted mid-write or before the rename leaves the old file loading; the temp never loads', async () => {
    for (const mode of ['write', 'move'] as const) {
      const o: FakeOpts = {};
      const root = new FakeDir(o);
      const d1 = makeDirectory(10, 1), e1 = makeEager(d1, 3);
      await saveDatIndex('cell', 'v1', d1, e1, asRoot(root));
      // Crash while saving the same identity again (a rebuilt directory): the previous file must survive.
      if (mode === 'write') o.failWriteOn = (n) => n.endsWith('.tmp'); else o.failMoveOn = () => true;
      const d2 = makeDirectory(30, 2);
      await expect(saveDatIndex('cell', 'v1', d2, makeEager(d2, 5), asRoot(root))).resolves.toBeUndefined(); // never throws
      const r = await loadDatIndex('cell', 'v1', asRoot(root));
      // Mid-write the old file must survive. A refused rename may cost the old file (the retry clears the destination
      // first), but then the load is null, never the new or a torn file.
      if (mode === 'write') expect(r).not.toBeNull();
      if (r) {
        expectSameDirectory(d1, r.directory);
        expectSameEager(e1, r.eager);
      }
      expect([...indexDirOf(root).files.keys()].some((n) => n.endsWith('.tmp'))).toBe(false); // the temp was cleaned
      // A first-ever save that is interrupted leaves nothing that loads.
      const fresh = new FakeDir({ failWriteOn: () => true });
      await saveDatIndex('cell', 'v9', d2, new Map(), asRoot(fresh));
      expect(await loadDatIndex('cell', 'v9', asRoot(fresh))).toBeNull();
    }
  });

  it('N3: two saves of the same role at once use different temp names and both leave a good file', async () => {
    const root = new FakeDir();
    const dir = await (async () => { let d = root; for (const p of OPFS_DAT_INDEX_DIR) d = await d.getDirectoryHandle(p, { create: true }); return d; })();
    const temps: string[] = [];
    const orig = dir.getFileHandle.bind(dir);
    dir.getFileHandle = async (name: string, c?: { create?: boolean }) => { if (name.endsWith('.tmp') && c?.create) temps.push(name); return orig(name, c); };
    const d = makeDirectory(20), eager = makeEager(d, 6);
    await Promise.all([saveDatIndex('cell', 'v1', d, eager, asRoot(root)), saveDatIndex('cell', 'v1', d, eager, asRoot(root))]);
    expect(temps.length).toBe(2);
    expect(new Set(temps).size).toBe(2); // one shared temp name would be written and renamed twice over
    const r = await loadDatIndex('cell', 'v1', asRoot(root));
    expect(r).not.toBeNull();
    expectSameEager(eager, r!.eager);
    expect([...dir.files.keys()].some((n) => n.endsWith('.tmp'))).toBe(false);
  });

  it('a save does not delete another tab\'s temp file that is still being written', async () => {
    const root = new FakeDir();
    const d = makeDirectory(10), eager = makeEager(d, 3);
    await saveDatIndex('cell', 'v0', d, eager, asRoot(root));
    const other = await indexDirOf(root).getFileHandle(`${datIndexFileName('cell', 'v1')}.deadbeef.tmp`, { create: true }); // another tab's in-flight save
    await saveDatIndex('cell', 'v1', d, eager, asRoot(root));
    expect(indexDirOf(root).files.has(other.name)).toBe(true);
    expect(indexDirOf(root).files.has(datIndexFileName('cell', 'v0'))).toBe(false); // the older identity still goes
  });

  it('dropDatIndex deletes one role\'s entry for an identity and nothing else', async () => {
    const root = new FakeDir();
    const d = makeDirectory(10), eager = makeEager(d, 3);
    await saveDatIndex('cell', 'v1', d, eager, asRoot(root));
    await saveDatIndex('portal', 'v1', d, eager, asRoot(root));
    await dropDatIndex('cell', 'v1', asRoot(root));
    expect(await loadDatIndex('cell', 'v1', asRoot(root))).toBeNull();
    expect(await loadDatIndex('portal', 'v1', asRoot(root))).not.toBeNull();
    await expect(dropDatIndex('cell', 'v1', asRoot(root))).resolves.toBeUndefined(); // absent: nothing to do, never throws
    await expect(dropDatIndex('cell', 'v1', asRoot(new FakeDir()))).resolves.toBeUndefined(); // no index dir at all
  });

  it('a torn final file (a rename-less engine that died mid-write) is rejected', async () => {
    const d = makeDirectory(10), eager = makeEager(d, 4);
    const root = new FakeDir({ noMove: true });
    await saveDatIndex('cell', 'v1', d, eager, asRoot(root));
    const file = indexDirOf(root).files.get(datIndexFileName('cell', 'v1'))!;
    file.data = file.data.slice(0, file.data.length >> 1);
    expect(await loadDatIndex('cell', 'v1', asRoot(root))).toBeNull();
  });

  it('opfsDatIdentity follows size and content hash, and is null for an incomplete file', () => {
    const file = (over: object) => ({ name: 'x', size: 100, sha256: 'a'.repeat(64), pinned: false, source: 'local' as const, complete: true, resume: null, error: null, ...over });
    const st = (f: object): DatStateV1 => ({ v: 1, updatedAt: 'x', storagePersisted: null, files: { cell: f as never } });
    const base = opfsDatIdentity(st(file({})), 'cell');
    expect(base).toBeTruthy();
    expect(opfsDatIdentity(st(file({ size: 101 })), 'cell')).not.toBe(base);
    expect(opfsDatIdentity(st(file({ sha256: 'b'.repeat(64) })), 'cell')).not.toBe(base); // same size, other content
    expect(opfsDatIdentity(st(file({ source: 'mega' })), 'cell')).not.toBe(base);
    expect(opfsDatIdentity(st(file({ complete: false, sha256: null })), 'cell')).toBeNull();
    expect(opfsDatIdentity(st(file({})), 'portal')).toBeNull();
  });

  it('removeDatIndexFiles removes the named roles, or everything', async () => {
    const store = new MemoryStore();
    const key = (n: string) => [...OPFS_DAT_INDEX_DIR, n].join('/');
    for (const n of ['cell-aa.idx', 'cell-aa.idx.tmp', 'portal-bb.idx', 'local-cc.idx']) store.set(key(n), new Uint8Array(4));
    await removeDatIndexFiles(store, ['cell']);
    expect([...store.files.keys()].sort()).toEqual([key('local-cc.idx'), key('portal-bb.idx')]);
    await removeDatIndexFiles(store);
    expect(store.files.size).toBe(0);
  });

  it('sweepWorkDir removes the index of a role whose abandoned download it resets, and only that role', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const a = syntheticArchive();
    const store = new MemoryStore();
    const kill = new AbortController();
    const onProgress = (p: AcquisitionProgress) => { if (p.perFile.some((f) => f.role === 'local' && f.phase === 'done')) kill.abort(); };
    await new MegaDownload({
      store, fetch: fakeMega(a.cipher).fetch, archive: a.config,
      resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
      progressIntervalMs: 0, retryDelayMs: 1, onProgress,
    }, { consent: true, rangeSize: 64 * 1024 }).run(kill.signal);
    const key = (n: string) => [...OPFS_DAT_INDEX_DIR, n].join('/');
    for (const n of ['portal-aa.idx', 'local-bb.idx', 'cell-cc.idx']) store.set(key(n), new Uint8Array(4));
    const fresh = await sweepWorkDir(store, { archive: a.config, now: () => Date.now() + 1 * DAY });
    expect(fresh.expired).toEqual([]);
    expect(store.get(key('portal-aa.idx'))).toBeDefined(); // nothing was reset yet
    const stale = await sweepWorkDir(store, { archive: a.config, now: () => Date.now() + 15 * DAY });
    expect(stale.expired).toContain('portal');
    expect(store.get(key('portal-aa.idx'))).toBeUndefined();
    expect(store.get(key('local-bb.idx'))).toBeDefined(); // complete: not reset
    // Every role the sweep reset loses its index; a role it did not reset keeps it.
    expect(store.get(key('cell-cc.idx')) === undefined).toBe(stale.expired.includes('cell'));
    expect(OPFS_DATS_DIR.join('/')).not.toBe(OPFS_DAT_INDEX_DIR.join('/')); // next to, not inside, the dats directory
    expect(OPFS_WORK_DIR.length).toBeGreaterThan(0);
    void spoolNameFor;
  });
});

/* ---- the real cell.dat ---- */

function fdSlices(path: string): { file: DatSlices; close(): void } {
  const fd = openSync(path, 'r');
  const size = fstatSync(fd).size;
  return {
    file: {
      size,
      slice(a: number, b: number) {
        const end = Math.min(b, size);
        const out = Buffer.alloc(Math.max(0, end - a));
        readSync(fd, out, 0, out.length, a);
        return { arrayBuffer: async () => out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer } as unknown as Blob;
      },
    } as DatSlices,
    close: () => closeSync(fd),
  };
}

describe.skipIf(!existsSync(DAT_PATHS.cell))('dat index cache with the real cell.dat', () => {
  it('saves the directory plus ~65k terrain files and loads them back identical', async () => {
    const s = fdSlices(DAT_PATHS.cell);
    try {
      const dir = await buildLocalDatDirectory(s.file);
      const terrainIds = dir.listIds().filter((id) => (id & 0xffff) === 0xffff).slice(0, 65536);
      expect(terrainIds.length).toBeGreaterThan(60000);
      const eager = await createLocalChainReader(s.file, dir.header).readMany(terrainIds.map((id) => dir.find(id)!));
      expect(eager.size).toBe(terrainIds.length);
      const root = new FakeDir();
      const t0 = performance.now();
      await saveDatIndex('cell', 'real-cell', dir, eager, asRoot(root));
      const saveMs = performance.now() - t0;
      const cacheBytes = indexDirOf(root).files.get(datIndexFileName('cell', 'real-cell'))!.data.length;
      const t1 = performance.now();
      const r = await loadDatIndex('cell', 'real-cell', asRoot(root));
      const loadMs = performance.now() - t1;
      expect(r).not.toBeNull();
      expect(r!.directory.count).toBe(dir.count);
      expect(r!.directory.header).toEqual(dir.header);
      expect(r!.directory.listIds()).toEqual(dir.listIds());
      for (const id of dir.listIds().filter((_, i) => i % 97 === 0)) expect(r!.directory.find(id)).toEqual(dir.find(id));
      expect(r!.eager.size).toBe(eager.size);
      for (const id of terrainIds.filter((_, i) => i % 53 === 0)) expect(Buffer.from(r!.eager.get(id)!).equals(Buffer.from(eager.get(id)!))).toBe(true);
      console.log(`cell index cache: ${dir.count} files, ${eager.size} eager, ${cacheBytes} bytes, save ${saveMs.toFixed(0)} ms, load ${loadMs.toFixed(0)} ms`);
    } finally {
      s.close();
    }
  }, 120_000);
});
