/**
 * A game file in a bound folder must be the DAT VERSION DreamWeave needs (pins.ts DAT_ITERATIONS), or the folder is not
 * used (datSource.ts status 'version'): the server refuses a client whose DAT iterations differ ("update required, but
 * DAT patching is disabled"), and the old check (header + sample fingerprint only) accepted any unpinned file.
 *
 * - datIteration.ts finds the 0xFFFF0001 record through the B-tree with bounded slices: right on synthetic one- and
 *   two-level trees, and on the real dats (equal to dat-parser's own totalIterations, a few KB read).
 * - quickCheck: an unpinned wrong-version file is 'version' (never ok), an unpinned right-version one is ok, a pinned one
 *   reads no version, a record stored before versions were checked is re-read once, a stored version is trusted at tier i.
 * - A wrong-version folder falls back to the browser's own OPFS copy for every role (the source is all-or-nothing); with no
 *   OPFS copy the boot gate shows the front door's folder notice, whose text names the file and both versions.
 */
import { existsSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDatIteration } from '../packages/renderer/src/dreamweave/files/datIteration.js';
import { validateDatHeader, DAT_HEADER_PROBE_BYTES } from '../packages/renderer/src/dreamweave/files/datHeader.js';
import {
  memoryFolderBackend, parseFolderBinding, setFolderBinding, setFolderBindingBackend, FOLDER_BINDING_KEY,
  type FolderBindingV1, type FolderDirHandle, type FolderFile, type FolderFileRecord,
} from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { folderFilesReady, folderProblemText, quickCheck, resolveActiveSource, versionVerdict } from '../packages/renderer/src/dreamweave/files/datSource.js';
import { bindPickedFolder, detectFolderScreen, FOLDER_COPY, folderCheckLine } from '../packages/renderer/src/dreamweave/files/folderRoute.js';
import { LocalGameFileError, readLocalDat, type LocalDatDir } from '../packages/renderer/src/dreamweave/files/localSource.js';
import { runBootGate } from '../packages/renderer/src/dreamweave/files/bootGate.js';
import { DAT_FILE_NAMES, DAT_ITERATIONS, DAT_SAMPLE_PINS, OPFS_DATS_DIR, STATE_FILE_NAME, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, serializeDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { sampleFingerprint } from '../packages/renderer/src/dreamweave/files/sampleFingerprint.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { syntheticDat, writeChain } from './_harness/dreamweave-files-fixtures.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

afterEach(() => { setFolderBindingBackend(null); vi.restoreAllMocks(); });

// -- a fake folder that records every slice --
interface Entry { bytes: Uint8Array; lastModified: number }
const domErr = (name: string) => new DOMException(name, name);

function fakeFolder(entries: Record<string, Entry>, name = 'Old Install') {
  const log = { bytesRead: 0, slices: [] as Array<[number, number]> };
  const fileOf = (e: Entry): FolderFile => ({
    size: e.bytes.length,
    lastModified: e.lastModified,
    slice: (s, end) => ({
      arrayBuffer: async () => { const b = e.bytes.slice(s, end); log.bytesRead += b.length; log.slices.push([s, end]); return b.buffer as ArrayBuffer; },
    }),
    arrayBuffer: async () => { log.bytesRead += e.bytes.length; return e.bytes.slice().buffer as ArrayBuffer; },
  });
  const handle: FolderDirHandle = {
    kind: 'directory',
    name,
    queryPermission: async () => 'granted',
    async getFileHandle(n: string) {
      const e = entries[n];
      if (!e) throw domErr('NotFoundError');
      return { getFile: async () => fileOf(e) };
    },
  };
  return { handle, log, entries };
}

const SIZES: Record<DatRole, number> = { portal: 2 * 1024 * 1024 + 4096, cell: 1536 * 1024, local: 300_000, highres: 1024 * 1024 };
const MTIME = 1_700_000_000_000;
const entry = (role: DatRole, iteration?: number | null, seed = 11): Entry =>
  ({ bytes: syntheticDat(role, SIZES[role], seed, iteration === undefined ? {} : { iteration }), lastModified: MTIME });
const required = (over: Partial<Record<DatRole, Entry>> = {}): Record<string, Entry> => ({
  [DAT_FILE_NAMES.portal]: over.portal ?? entry('portal'),
  [DAT_FILE_NAMES.cell]: over.cell ?? entry('cell'),
  [DAT_FILE_NAMES.local]: over.local ?? entry('local'),
});
const bindingOf = (handle: FolderDirHandle, files: FolderBindingV1['files'] = {}): FolderBindingV1 => ({ v: 1, mode: 'install', handle, boundAt: MTIME, files });
async function bound(binding: FolderBindingV1) {
  const backend = memoryFolderBackend();
  setFolderBindingBackend(backend);
  await setFolderBinding(binding);
  return backend;
}
const storedFiles = (backend: ReturnType<typeof memoryFolderBackend>) => (backend.data.get(FOLDER_BINDING_KEY) as FolderBindingV1).files;

// The version DreamWeave's own stage server saw from the player in the bug report: portal and cell right, language file old.
const OLD_LOCAL = 493;
const wrongLocal = () => required({ local: entry('local', OLD_LOCAL) });

describe('datIteration: the version record through the B-tree, with bounded slices', () => {
  async function read(role: DatRole, bytes: Uint8Array) {
    const f = fakeFolder({ x: { bytes, lastModified: 1 } });
    const file = await (await f.handle.getFileHandle('x')).getFile();
    const h = validateDatHeader(new Uint8Array(await file.slice(0, DAT_HEADER_PROBE_BYTES).arrayBuffer()), file.size, role);
    if (!h.ok) throw new Error(h.error);
    f.log.bytesRead = 0; f.log.slices.length = 0;
    return { result: await readDatIteration(file, h.header), log: f.log, blockSize: h.header.blockSize };
  }

  it.each(['portal', 'cell', 'local'] as const)('%s: a one-node tree gives the version, reading a few KB in block-sized slices', async (role) => {
    for (const version of [DAT_ITERATIONS[role], 493, 1]) {
      const { result, log, blockSize } = await read(role, syntheticDat(role, SIZES[role], 5, { iteration: version }));
      expect(result).toEqual({ ok: true, iteration: version });
      expect(log.bytesRead).toBeLessThan(16 * 1024);
      for (const [s, e] of log.slices) expect(e - s).toBeLessThanOrEqual(blockSize);
    }
  });

  /** One directory node (62 branches, entries of [objectId, fileOffset, fileSize]) in the layout the game files use. */
  const node = (branches: number[], entries: Array<[number, number, number]>): Uint8Array => {
    const n = new Uint8Array(1716);
    const dv = new DataView(n.buffer);
    branches.forEach((b, i) => dv.setUint32(i * 4, b, true));
    dv.setUint32(62 * 4, entries.length, true);
    entries.forEach(([id, off, size], i) => { const e = 62 * 4 + 4 + i * 24; dv.setUint32(e + 4, id, true); dv.setUint32(e + 8, off, true); dv.setUint32(e + 12, size, true); });
    return n;
  };
  const versionRecord = (v: number): Uint8Array => { const r = new Uint8Array(8); new DataView(r.buffer).setInt32(0, v, true); return r; };

  it('a two-level tree: the walk goes down the branch whose ids hold 0xFFFF0001, not the first leaf', async () => {
    const bs = 0x400;
    const bytes = syntheticDat('portal', 64 * 1024, 5, { iteration: null });
    // root (at 0x400): one entry, id 0x10000000; branch 0 -> leaf A (an unrelated entry), branch 1 -> leaf B (the version).
    const leafA = 0x2000, leafB = 0x3000, rec = 0x4000, rootAt = 0x400;
    writeChain(bytes, rootAt, bs, node([leafA, leafB], [[0x10000000, 0, 0]]));
    writeChain(bytes, leafA, bs, node([], [[0x01000001, 0, 0]]));
    writeChain(bytes, leafB, bs, node([], [[0x20000000, 0, 0], [0xffff0001, rec, 8]]));
    writeChain(bytes, rec, bs, versionRecord(777));
    new DataView(bytes.buffer).setUint32(0x160, rootAt, true);
    expect((await read('portal', bytes)).result).toEqual({ ok: true, iteration: 777 });
  });

  it('a node whose branches point at itself ends at the depth cap with { ok: false }, reading a bounded number of slices', async () => {
    const bs = 0x400;
    const bytes = syntheticDat('portal', 64 * 1024, 5, { iteration: null });
    writeChain(bytes, 0x400, bs, node(new Array(62).fill(0x400), [[0x10000000, 0, 0]])); // every id below the target: always descend, into itself
    const r = await read('portal', bytes);
    expect(r.result).toMatchObject({ ok: false, error: expect.stringContaining('too deep') });
    expect(r.log.slices.length).toBeLessThan(100);
  });

  it('a leaf whose 62 branches are the 0xCDCDCDCD fill (Dark Destiny style): the record is found when present, refused (not thrown) when absent', async () => {
    const bs = 0x400;
    const rec = 0x4000;
    const fill = new Array(62).fill(0xcdcdcdcd);
    const present = syntheticDat('portal', 64 * 1024, 5, { iteration: null });
    writeChain(present, 0x400, bs, node(fill, [[0x01000000, 0, 0], [0xffff0001, rec, 8]]));
    writeChain(present, rec, bs, versionRecord(2072));
    expect((await read('portal', present)).result).toEqual({ ok: true, iteration: 2072 });
    const absent = syntheticDat('portal', 64 * 1024, 5, { iteration: null });
    writeChain(absent, 0x400, bs, node(fill, [[0x01000000, 0, 0], [0x02000000, 0, 0]]));
    expect((await read('portal', absent)).result).toMatchObject({ ok: false, error: expect.stringContaining('outside the file') });
  });

  it('no version record, an empty or non-positive one, and a pointer outside the file are { ok: false }, never a throw', async () => {
    expect((await read('local', syntheticDat('local', SIZES.local, 5, { iteration: null }))).result).toMatchObject({ ok: false });
    expect((await read('local', syntheticDat('local', SIZES.local, 5, { iteration: -3 }))).result).toMatchObject({ ok: false });
    const bad = syntheticDat('local', SIZES.local, 5);
    new DataView(bad.buffer).setUint32(0x160, 0x7fff0000, true); // BTreeRoot far past the end
    const f = fakeFolder({ x: { bytes: bad, lastModified: 1 } });
    const file = await (await f.handle.getFileHandle('x')).getFile();
    expect(await readDatIteration(file, { blockSize: 0x400, bTreeRoot: 0x7fff0000 })).toMatchObject({ ok: false });
  });

  const real = (role: DatRole) => existsSync(DAT_PATHS[role]);
  describe.skipIf(!real('portal') || !real('cell') || !real('local'))('the real dats (ACJS_DAT_DIR)', () => {
    it.each(['portal', 'cell', 'local'] as const)('%s: the bounded reader equals dat-parser\'s totalIterations and DAT_ITERATIONS, reading under 64 KB', async (role) => {
      const fd = openSync(DAT_PATHS[role], 'r');
      try {
        const size = fstatSync(fd).size;
        let bytes = 0;
        const slice = (s: number, e: number) => ({ arrayBuffer: async () => { const b = Buffer.alloc(e - s); readSync(fd, b, 0, e - s, s); bytes += e - s; return b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer; } });
        const file: FolderFile = { size, lastModified: 0, slice, arrayBuffer: async () => { throw new Error('whole-file read'); } };
        const h = validateDatHeader(new Uint8Array(await slice(0, DAT_HEADER_PROBE_BYTES).arrayBuffer()), size, role);
        if (!h.ok) throw new Error(h.error);
        bytes = 0;
        const r = await readDatIteration(file, h.header);
        expect(r).toEqual({ ok: true, iteration: DAT_ITERATIONS[role as Exclude<DatRole, 'highres'>] });
        expect(r.ok && r.iteration).toBe(openDat(DAT_PATHS[role]).totalIterations);
        expect(bytes).toBeLessThan(64 * 1024);
      } finally { closeSync(fd); }
    });
  });
});

describe('versionVerdict: a record that carries no version is never accepted', () => {
  const rec = (over: Partial<FolderFileRecord> = {}): FolderFileRecord => ({ size: 5, lastModified: 1, sample: 'a'.repeat(64), pinned: false, ...over });

  it('an unpinned record of a versioned role with no iteration is a refusal at either tier; with the right one it is ok; with another it is "version"', () => {
    for (const tier of [1, 2] as const) {
      for (const role of ['portal', 'cell', 'local'] as const) {
        expect(versionVerdict(role, tier, rec())).toMatchObject({ role, status: 'invalid', error: expect.stringContaining('version was not read') });
        expect(versionVerdict(role, tier, rec({ iteration: DAT_ITERATIONS[role] }))).toMatchObject({ status: 'ok', tier, pinned: false });
        expect(versionVerdict(role, tier, rec({ iteration: DAT_ITERATIONS[role] - 1 }))).toMatchObject({ status: 'version', found: DAT_ITERATIONS[role] - 1, expected: DAT_ITERATIONS[role] });
      }
    }
  });

  it('a pinned record and an unpinned highres record need no version', () => {
    expect(versionVerdict('local', 1, rec({ pinned: true }))).toMatchObject({ status: 'ok', pinned: true });
    expect(versionVerdict('highres', 1, rec())).toMatchObject({ status: 'ok', pinned: false });
  });
});

describe('quickCheck: the DAT version decides', () => {
  it('an unpinned file of the wrong version is status "version" with both numbers, and the check is not ok', async () => {
    const f = fakeFolder(wrongLocal());
    const r = await quickCheck(bindingOf(f.handle));
    expect(r.ok).toBe(false);
    expect(r.roles.local).toMatchObject({ status: 'version', tier: 2, found: OLD_LOCAL, expected: DAT_ITERATIONS.local });
    expect(r.roles.portal).toMatchObject({ status: 'ok' });
    expect(r.roles.cell).toMatchObject({ status: 'ok' });
    // The wrong-version record is kept for the next boot, with the version it read.
    expect(r.refreshed.local).toMatchObject({ pinned: false, iteration: OLD_LOCAL });
  });

  it('a newer file is as wrong as an older one', async () => {
    const r = await quickCheck(bindingOf(fakeFolder(required({ cell: entry('cell', DAT_ITERATIONS.cell + 1) })).handle));
    expect(r.roles.cell).toMatchObject({ status: 'version', found: DAT_ITERATIONS.cell + 1, expected: DAT_ITERATIONS.cell });
  });

  it('an unpinned file of the right version is ok, and its version is stored', async () => {
    const r = await quickCheck(bindingOf(fakeFolder(required()).handle));
    expect(r.ok).toBe(true);
    expect(r.refreshed.local).toMatchObject({ iteration: DAT_ITERATIONS.local });
    expect(r.refreshed.portal).toMatchObject({ iteration: DAT_ITERATIONS.portal });
  });

  it('a file with no readable version record is invalid, not accepted', async () => {
    const r = await quickCheck(bindingOf(fakeFolder(required({ local: entry('local', null) })).handle));
    expect(r.ok).toBe(false);
    expect(r.roles.local).toMatchObject({ status: 'invalid', error: expect.stringContaining('client_local_English.dat') });
  });

  it('highres has no expected version: an unpinned highres is ok and nothing reads a version for it', async () => {
    const e = required();
    e[DAT_FILE_NAMES.highres] = entry('highres', 4242);
    const f = fakeFolder(e);
    const r = await quickCheck(bindingOf(f.handle));
    expect(r.roles.highres).toMatchObject({ status: 'ok', tier: 2 });
    expect(r.refreshed.highres!.iteration).toBeUndefined();
  });

  it('a PINNED file needs no version read: only the header and the sample are read, and no version is stored', async () => {
    const local = entry('local', OLD_LOCAL); // its version would be wrong, but a pinned file is known-good
    const sample = await sampleFingerprint(new Blob([local.bytes as Uint8Array<ArrayBuffer>]));
    const only = (): Record<string, Entry> => ({ [DAT_FILE_NAMES.local]: local });
    const pinnedRun = fakeFolder(only());
    const r = await quickCheck(bindingOf(pinnedRun.handle), { ...DAT_SAMPLE_PINS, local: sample });
    expect(r.roles.local).toMatchObject({ status: 'ok', tier: 2, pinned: true });
    expect(r.refreshed.local!.iteration).toBeUndefined();
    // The 300 KB file is sampled whole: the header plus every byte, and nothing else.
    expect(pinnedRun.log.bytesRead).toBe(DAT_HEADER_PROBE_BYTES + SIZES.local);
    // The same file unpinned also reads its directory, and is then refused for its version.
    const unpinnedRun = fakeFolder(only());
    const u = await quickCheck(bindingOf(unpinnedRun.handle));
    expect(u.roles.local).toMatchObject({ status: 'version' });
    expect(unpinnedRun.log.bytesRead).toBeGreaterThan(pinnedRun.log.bytesRead);
  });

  it('the real language file is pinned, so it stores no version (real dats, if present)', async () => {
    if (!existsSync(DAT_PATHS.local)) return;
    const { readFileSync } = await import('node:fs');
    const bytes = new Uint8Array(readFileSync(DAT_PATHS.local));
    const f = fakeFolder(required({ local: { bytes, lastModified: 3 } }));
    const r = await quickCheck(bindingOf(f.handle));
    expect(r.roles.local).toMatchObject({ status: 'ok', pinned: true });
    expect(r.refreshed.local!.iteration).toBeUndefined();
  });

  it('tier i: a stored record with its version is trusted with no read; a stored wrong version is "version" with no read', async () => {
    const f = fakeFolder(wrongLocal());
    const backend = await bound(bindingOf(f.handle));
    const first = await resolveActiveSource();
    expect(first.kind).toBe('opfs');
    expect(storedFiles(backend).local).toMatchObject({ iteration: OLD_LOCAL }); // saved though the folder is not used
    f.log.bytesRead = 0;
    const second = await resolveActiveSource();
    if (second.kind !== 'opfs' || second.folder?.status !== 'files') throw new Error('expected the folder problem');
    expect(second.folder.check.roles.local).toMatchObject({ status: 'version', tier: 1, found: OLD_LOCAL });
    expect(second.folder.check.roles.portal).toMatchObject({ status: 'ok', tier: 1 });
    expect(f.log.bytesRead).toBe(0);
  });

  it('a record stored by the previous release (unpinned, no version) is re-checked once at tier ii, not trusted', async () => {
    const f = fakeFolder(wrongLocal());
    const old = async (role: DatRole): Promise<FolderFileRecord> => ({
      size: SIZES[role], lastModified: MTIME, sample: await sampleFingerprint(new Blob([f.entries[DAT_FILE_NAMES[role]].bytes as Uint8Array<ArrayBuffer>])), pinned: false,
    });
    const files = { portal: await old('portal'), cell: await old('cell'), local: await old('local') };
    const r = await quickCheck(bindingOf(f.handle, files));
    expect(r.roles.local).toMatchObject({ status: 'version', tier: 2, found: OLD_LOCAL });
    expect(r.roles.portal).toMatchObject({ status: 'ok', tier: 2 }); // re-read too: it carries no version either
    expect(r.refreshed.portal).toMatchObject({ iteration: DAT_ITERATIONS.portal });
    // After the re-check is stored, the next check is tier i.
    const again = await quickCheck(bindingOf(f.handle, { ...files, ...r.refreshed }));
    expect(again.roles.portal).toMatchObject({ status: 'ok', tier: 1 });
  });

  it('a pinned record with no version stays tier i (a pinned file never needs one)', async () => {
    const f = fakeFolder(required());
    const rec = (role: DatRole): FolderFileRecord => ({ size: SIZES[role], lastModified: MTIME, sample: 'c'.repeat(64), pinned: true });
    const r = await quickCheck(bindingOf(f.handle, { portal: rec('portal'), cell: rec('cell'), local: rec('local') }));
    expect(r.ok).toBe(true);
    expect(r.roles.local).toMatchObject({ status: 'ok', tier: 1 });
    expect(f.log.bytesRead).toBe(0);
  });

  it('the stored record keeps its version through the binding validator; a nonsense version drops the record', () => {
    const h = fakeFolder({}).handle;
    const rec = { size: 5, lastModified: 1, sample: 'a'.repeat(64), pinned: false };
    expect(parseFolderBinding({ v: 1, mode: 'install', handle: h, boundAt: 1, files: { local: { ...rec, iteration: 994 } } })!.files.local).toEqual({ ...rec, iteration: 994 });
    expect(parseFolderBinding({ v: 1, mode: 'install', handle: h, boundAt: 1, files: { local: rec } })!.files.local).toEqual(rec);
    for (const bad of [0, -1, 1.5, '994', null]) expect(parseFolderBinding({ v: 1, mode: 'install', handle: h, boundAt: 1, files: { local: { ...rec, iteration: bad } } })!.files.local).toBeUndefined();
  });
});

describe('a wrong-version folder is not the source; OPFS stands in for every role', () => {
  const NAME = 'Old Install';
  const stateOf = (roles: DatRole[]): DatStateV1 => ({
    ...emptyState(),
    files: Object.fromEntries(roles.map((r) => [r, { name: DAT_FILE_NAMES[r], size: 7, sha256: 'b'.repeat(64), pinned: false, source: 'local', complete: true, resume: null, error: null, iteration: DAT_ITERATIONS[r as 'portal'] }])) as DatStateV1['files'], // version already checked: these 7-byte files are not DATs
  });
  function opfsWith(state: DatStateV1, bytes: Partial<Record<DatRole, Uint8Array>>): LocalDatDir {
    const file = (b: Uint8Array) => ({ size: b.length, text: async () => '', arrayBuffer: async () => b.slice().buffer as ArrayBuffer });
    const dir = (depth: number): LocalDatDir => ({
      async getDirectoryHandle(n) { if (n !== OPFS_DATS_DIR[depth]) throw domErr('NotFoundError'); return dir(depth + 1); },
      async getFileHandle(n) {
        if (depth !== OPFS_DATS_DIR.length) throw domErr('NotFoundError');
        if (n === STATE_FILE_NAME) { const t = serializeDatState(state); return { getFile: async () => ({ size: t.length, text: async () => t, arrayBuffer: async () => new TextEncoder().encode(t).buffer as ArrayBuffer }) }; }
        const role = (Object.keys(DAT_FILE_NAMES) as DatRole[]).find((r) => DAT_FILE_NAMES[r] === n);
        const b = role && bytes[role];
        if (!b) throw domErr('NotFoundError');
        return { getFile: async () => file(b) };
      },
    });
    return dir(0);
  }

  it('the browser\'s own copy is read for every role, including the roles whose folder file is fine', async () => {
    await bound(bindingOf(fakeFolder(wrongLocal()).handle));
    const all = ['portal', 'cell', 'local'] as DatRole[];
    const bytes = { portal: new Uint8Array(7).fill(1), cell: new Uint8Array(7).fill(2), local: new Uint8Array(7).fill(3) };
    const root = opfsWith(stateOf(all), bytes);
    for (const role of all) expect(new Uint8Array(await readLocalDat(role, root, null))).toEqual(bytes[role as 'portal']);
  });

  it('with no OPFS copy the read is refused, and the refusal names the file, both versions and the folder', async () => {
    await bound(bindingOf(fakeFolder(wrongLocal()).handle));
    const err = await readLocalDat('portal', opfsWith(emptyState(), {}), null).catch((e) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect(err.message).toContain(`the game folder "${NAME}" is not used: client_local_English.dat is version ${OLD_LOCAL}; DreamWeave needs version ${DAT_ITERATIONS.local}`);
  });

  it('the boot gate: folder wrong + OPFS complete = ready with no first-run; folder wrong + no OPFS copy = the first-run screen', async () => {
    await bound(bindingOf(fakeFolder(wrongLocal()).handle));
    const folderReady = () => folderFilesReady();
    expect(await folderReady()).toBe(false);
    const ready = stateOf(['portal', 'cell', 'local']);
    const showFirstRun = vi.fn(async () => undefined);
    expect(await runBootGate({ sweep: async () => ({ ok: true }), readState: async () => ready, verifyFiles: async () => [], showFirstRun, folderReady })).toEqual({ firstRun: false });
    expect(showFirstRun).not.toHaveBeenCalled();
    // No OPFS copy: the gate shows the first-run screen (this one never finishes, so the gate stays there).
    const shown = vi.fn(async () => { throw new Error('first-run screen shown'); });
    await expect(runBootGate({ sweep: async () => ({ ok: true }), readState: async () => null, verifyFiles: async () => [], showFirstRun: shown, folderReady })).rejects.toThrow('first-run screen shown');
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it('the console line says which file and both versions', async () => {
    await bound(bindingOf(fakeFolder(wrongLocal()).handle));
    const s = await resolveActiveSource();
    if (s.kind !== 'opfs' || !s.folder) throw new Error('expected a folder problem');
    expect(folderProblemText(s.folder)).toBe(`the game folder "${NAME}" is not used: client_local_English.dat is version ${OLD_LOCAL}; DreamWeave needs version ${DAT_ITERATIONS.local}`);
  });

  describe('the message the player sees, before any connection', () => {
    const EXPECTED = `client_local_English.dat in the folder "${NAME}" is version ${OLD_LOCAL}; DreamWeave needs version ${DAT_ITERATIONS.local}. Replace that file with the current one, or download the game files instead.`;

    it('detectFolderScreen (the front door and the first-run screen) says it', async () => {
      await bound(bindingOf(fakeFolder(wrongLocal()).handle));
      expect(await detectFolderScreen()).toEqual({ kind: 'problem', folderName: NAME, text: EXPECTED });
      expect(FOLDER_COPY.versionProblemText).toContain('{file} in the folder "{name}" is version {found}; DreamWeave needs version {need}');
    });

    it('choosing such a folder says it, and binds nothing', async () => {
      const save = vi.fn(async () => undefined);
      const saveSession = vi.fn();
      const out = await bindPickedFolder({ kind: 'files', folderName: NAME, dir: fakeFolder(wrongLocal()).handle, files: [], highres: null } as never, { save, saveSession });
      expect(out).toEqual({ kind: 'problem', folderName: NAME, text: EXPECTED });
      expect(save).not.toHaveBeenCalled();
      expect(saveSession).not.toHaveBeenCalled();
    });

    it('other failures keep the generic line, and a version file listed after a missing one does not hide it', async () => {
      const r = await quickCheck(bindingOf(fakeFolder((() => { const e = wrongLocal(); delete e[DAT_FILE_NAMES.cell]; return e; })()).handle));
      expect(folderCheckLine(NAME, r)).toBe(`The game files in "${NAME}" could not be used: client_cell_1.dat is missing. Choose the folder again, or get the game files another way.`);
    });

    it('the front door does not say "ready": a wrong-version folder and no OPFS copy leaves the files step on its folder notice', async () => {
      await bound(bindingOf(fakeFolder(wrongLocal()).handle));
      const store = createStore();
      const client = { start: vi.fn(), cancel: vi.fn(), readState: vi.fn(async () => null), onProgress: () => () => undefined };
      const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
      flow.needed();
      await vi.waitFor(() => expect(store.get().files).toMatchObject({ kind: 'choose', folder: { phase: 'problem', folderName: NAME, text: EXPECTED } }));
      expect(store.get().files.kind).not.toBe('ready');
      flow.dispose();
    });
  });
});
