/**
 * Game files this browser already holds, recorded by a release that did not check DAT versions (storedVersion.ts).
 *
 * An unpinned, complete record of a versioned role (portal, cell, local) with no `iteration` has its version read ONCE from
 * the stored file (a few KB), and the verdict is saved in state.json by the worker's read-state, so the boot gate and the
 * front door's poll (both read the state through that message) see a wrong-version file as not complete:
 * - right version: the record gains `iteration`, stays complete;
 * - wrong version / no readable version: incomplete, `error` = "<file> is version N; DreamWeave needs version M.";
 * - read failure: incomplete in the answer only, nothing saved;
 * - pinned records, highres, and records that already carry a version are never read;
 * - the verdict is saved, so the next read-state reads nothing; where the lock is held elsewhere the answer still applies
 *   and is remembered, but state.json is not written.
 * The import writes the version into the records it creates, and readLocalDat applies the same check on the window side.
 */
import { describe, expect, it, vi } from 'vitest';
import { createWorkerCore, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { needsVersionCheck, recheckStoredVersions, storedFileSlices, versionMessage, versionNotice, type VersionCache } from '../packages/renderer/src/dreamweave/files/storedVersion.js';
import { importLocalFiles } from '../packages/renderer/src/dreamweave/files/localImport.js';
import { LocalGameFileError, readLocalDat, type LocalDatDir } from '../packages/renderer/src/dreamweave/files/localSource.js';
import { bootReadiness, emptyState, parseDatState, serializeDatState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { DAT_FILE_NAMES, DAT_ITERATIONS, DAT_PINS, OPFS_DATS_DIR, STATE_FILE_NAME, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { FromWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import { MemoryStore, sha256Hex, syntheticDat } from './_harness/dreamweave-files-fixtures.js';
import { loadDomWindow } from './_harness/dom.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { showFirstRunScreen } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import type { GameFilesClient } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';

const REQ = ['portal', 'cell', 'local'] as const;
const SIZES: Record<DatRole, number> = { portal: 300_000, cell: 200_000, local: 50_000, highres: 90_000 };
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const stateFile = dat(STATE_FILE_NAME);

/** A record as the previous release wrote it: unpinned, complete, no `iteration`. */
const oldRecord = (role: DatRole, bytes: Uint8Array): DatFileStateV1 => ({
  name: DAT_FILE_NAMES[role], size: bytes.length, sha256: sha256Hex(bytes), pinned: false, source: 'local', complete: true, resume: null, error: null,
});

function setup(versions: Partial<Record<DatRole, number | null>> = {}) {
  const store = new MemoryStore();
  const state: DatStateV1 = emptyState();
  for (const role of [...REQ, 'highres'] as DatRole[]) {
    const iteration = role in versions ? versions[role] : undefined; // undefined: the right version (syntheticDat's default)
    const bytes = syntheticDat(role, SIZES[role], 7, iteration === undefined ? {} : { iteration });
    store.set(dat(DAT_FILE_NAMES[role]), bytes);
    state.files[role] = oldRecord(role, bytes);
  }
  store.set(stateFile, new TextEncoder().encode(serializeDatState(state)));
  return { store, state };
}

const stateOnDisk = (store: MemoryStore): DatStateV1 => {
  const r = parseDatState(new TextDecoder().decode(store.get(stateFile)!));
  if (!r.ok) throw new Error(r.error);
  return r.state;
};

/** A worker core over `store`; `locked`: another tab holds the files lock. Counts every file the version check opened. */
function worker(store: MemoryStore, o: { locked?: boolean; cache?: VersionCache } = {}) {
  const out: FromWorker[] = [];
  const opened: string[] = [];
  const realOpen = store.open.bind(store);
  store.open = async (dir, name) => { if (dir.join('/') === OPFS_DATS_DIR.join('/')) opened.push(name); return realOpen(dir, name); };
  const locks: LockManagerLike = { request: (_n, _o, cb) => cb(o.locked ? null : {}) };
  const handle = createWorkerCore({
    openStore: async () => store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null, locks,
    readState: async () => { const t = store.get(stateFile); const p = t ? parseDatState(new TextDecoder().decode(t)) : null; return p?.ok ? p.state : null; },
    post: (m) => out.push(m), versionCache: o.cache ?? new Map(),
  });
  const readState = async (): Promise<DatStateV1 | null> => {
    const id = out.length + 1;
    await handle({ type: 'read-state', id });
    return (out.at(-1) as { type: 'state'; state: DatStateV1 | null }).state;
  };
  return { readState, opened };
}

describe('recheckStoredVersions (pure)', () => {
  const openFrom = (store: MemoryStore, log: DatRole[] = []) => async (role: DatRole) => {
    log.push(role);
    const f = await store.open(OPFS_DATS_DIR, DAT_FILE_NAMES[role]);
    return { file: storedFileSlices(f, await f.getSize()), close: () => f.close() };
  };

  it('right version: the record gains the iteration and stays complete; the verdict is to be saved', async () => {
    const { store, state } = setup();
    const r = await recheckStoredVersions(state, openFrom(store), new Map());
    for (const role of REQ) expect(r.view.files[role]).toMatchObject({ complete: true, iteration: DAT_ITERATIONS[role], error: null });
    expect(r.persist).not.toBeNull();
    expect(r.view.files.highres!.iteration).toBeUndefined(); // highres untouched
    expect(bootReadiness(r.view).ready).toBe(true);
  });

  it('wrong version: the record is incomplete with the player wording; the file is not touched', async () => {
    const { store, state } = setup({ local: 493 });
    const r = await recheckStoredVersions(state, openFrom(store), new Map());
    expect(r.view.files.local).toMatchObject({ complete: false, error: 'client_local_English.dat is version 493; DreamWeave needs version 994.' });
    expect(r.view.files.local!.error).toBe(versionMessage('local', 493));
    expect(r.persist!.files.local).toMatchObject({ complete: false });
    expect(r.view.files.portal).toMatchObject({ complete: true, iteration: 2072 });
    expect(bootReadiness(r.view)).toMatchObject({ ready: false, missing: ['local'] });
    expect(store.get(dat('client_local_English.dat'))).toBeDefined();
  });

  it('no readable version record, or a header that is not this role\'s: refused, naming the file', async () => {
    const { store, state } = setup({ cell: null });
    const r = await recheckStoredVersions(state, openFrom(store), new Map());
    expect(r.view.files.cell).toMatchObject({ complete: false, error: expect.stringMatching(/^client_cell_1\.dat: /) });
    const other = setup();
    other.store.set(dat('client_portal.dat'), syntheticDat('cell', SIZES.portal, 7)); // a cell file under the portal's name
    const r2 = await recheckStoredVersions(other.state, openFrom(other.store), new Map());
    expect(r2.view.files.portal).toMatchObject({ complete: false, error: expect.stringMatching(/^client_portal\.dat: /) });
  });

  it('a read that FAILS is incomplete in the view only, and nothing is to be saved', async () => {
    const { state } = setup();
    const r = await recheckStoredVersions(state, async () => { throw new DOMException('locked', 'NotReadableError'); }, new Map());
    expect(r.view.files.local).toMatchObject({ complete: false, error: expect.stringContaining('its version could not be checked') });
    expect(r.persist).toBeNull();
  });

  it('pinned records, highres, records that carry a version, and incomplete records are never opened', async () => {
    const { store, state } = setup();
    const log: DatRole[] = [];
    state.files.portal = { ...state.files.portal!, pinned: true, sha256: DAT_PINS.portal!.sha256, size: DAT_PINS.portal!.size };
    state.files.cell = { ...state.files.cell!, iteration: DAT_ITERATIONS.cell };
    state.files.local = { ...state.files.local!, complete: false };
    expect(needsVersionCheck(state)).toBe(false);
    const r = await recheckStoredVersions(state, openFrom(store, log), new Map());
    expect(log).toEqual([]);
    expect(r.persist).toBeNull();
    expect(r.view.files).toEqual(state.files);
  });
});

describe('the worker\'s read-state settles old records once and saves the verdict', () => {
  it('right versions: each record gains its iteration in state.json; the next read-state opens nothing', async () => {
    const { store } = setup();
    const w = worker(store);
    const first = await w.readState();
    expect(bootReadiness(first).ready).toBe(true);
    expect(w.opened.sort()).toEqual(REQ.map((r) => DAT_FILE_NAMES[r]).sort());
    for (const role of REQ) expect(stateOnDisk(store).files[role]).toMatchObject({ complete: true, iteration: DAT_ITERATIONS[role] });
    expect(stateOnDisk(store).files.highres!.iteration).toBeUndefined();
    w.opened.length = 0;
    const second = await w.readState();
    expect(bootReadiness(second).ready).toBe(true);
    expect(w.opened).toEqual([]); // saved: later checks are free (a fresh cache would not change that)
    expect(needsVersionCheck(stateOnDisk(store))).toBe(false);
  });

  it('a wrong-version file: not ready, the reason saved, the file kept, and nothing is read again', async () => {
    const { store } = setup({ local: 493 });
    const bytes = store.get(dat('client_local_English.dat'))!.slice();
    const w = worker(store);
    const first = await w.readState();
    expect(bootReadiness(first)).toMatchObject({ ready: false, missing: ['local'] });
    expect(first!.files.local!.error).toBe('client_local_English.dat is version 493; DreamWeave needs version 994.');
    const saved = stateOnDisk(store);
    expect(saved.files.local).toMatchObject({ complete: false, error: 'client_local_English.dat is version 493; DreamWeave needs version 994.' });
    expect(saved.files.portal).toMatchObject({ complete: true, iteration: 2072 });
    expect(Buffer.from(store.get(dat('client_local_English.dat'))!).equals(Buffer.from(bytes))).toBe(true);
    w.opened.length = 0;
    expect(bootReadiness(await w.readState()).ready).toBe(false);
    expect(w.opened).toEqual([]);
  });

  it('records that already carry their version open no file at all', async () => {
    const { store, state } = setup();
    for (const role of REQ) state.files[role] = { ...state.files[role]!, iteration: DAT_ITERATIONS[role as 'portal'] };
    store.set(stateFile, new TextEncoder().encode(serializeDatState(state)));
    const w = worker(store);
    expect(bootReadiness(await w.readState()).ready).toBe(true);
    expect(w.opened).toEqual([]);
  });

  it('the lock is held by another tab: no stored file is opened, the answer says "not checked yet", and state.json is not written', async () => {
    const { store } = setup({ local: 493 });
    const before = new TextDecoder().decode(store.get(stateFile)!);
    const w = worker(store, { locked: true });
    const first = await w.readState();
    // Another tab may be replacing these very files: an open here is an exclusive handle on them, so none is made.
    expect(w.opened).toEqual([]);
    expect(bootReadiness(first)).toMatchObject({ ready: false, missing: ['portal', 'cell', 'local'] });
    expect(first!.files.portal!.error).toContain('the game files are in use in another tab');
    expect(new TextDecoder().decode(store.get(stateFile)!)).toBe(before);
    expect(bootReadiness(await w.readState()).ready).toBe(false); // a poll tick: same answer, still no open
    expect(w.opened).toEqual([]);
  });

  it('a verdict already remembered still applies while the lock is held elsewhere', async () => {
    const { store } = setup({ local: 493 });
    const cache: VersionCache = new Map();
    const free = worker(store, { cache });
    await free.readState(); // settles and saves, remembering the verdicts
    // A new record shape for the same files, as if the save had been lost: only the cache can answer now.
    store.set(stateFile, new TextEncoder().encode(serializeDatState(setup({ local: 493 }).state)));
    const held = worker(store, { locked: true, cache });
    const view = await held.readState();
    expect(held.opened).toEqual([]);
    expect(view!.files.local).toMatchObject({ complete: false, error: 'client_local_English.dat is version 493; DreamWeave needs version 994.' });
    expect(view!.files.portal).toMatchObject({ complete: true, iteration: 2072 });
  });

  it('a read that fails is not saved: the role is incomplete now, and the next read-state tries again', async () => {
    const { store } = setup();
    const w = worker(store);
    const realOpen = store.open;
    let failing = true;
    store.open = async (dir, name) => {
      const f = await realOpen(dir, name);
      return failing && name === 'client_local_English.dat' ? { ...f, read: async () => { throw new DOMException('locked', 'NotReadableError'); } } : f;
    };
    const first = await w.readState();
    expect(bootReadiness(first)).toMatchObject({ ready: false, missing: ['local'] });
    expect(stateOnDisk(store).files.local).toMatchObject({ complete: true });
    expect(stateOnDisk(store).files.local!.iteration).toBeUndefined();
    failing = false;
    expect(bootReadiness(await w.readState()).ready).toBe(true);
    expect(stateOnDisk(store).files.local).toMatchObject({ complete: true, iteration: 994 });
  });

  it('a record replaced while the check ran is left alone', async () => {
    const { store } = setup();
    const w = worker(store);
    const realOpen = store.open;
    store.open = async (dir, name) => {
      const f = await realOpen(dir, name);
      if (name === 'client_local_English.dat') {
        // A new import finished meanwhile: another file, and a record that already has its version.
        const s = stateOnDisk(store);
        s.files.local = { ...s.files.local!, sha256: 'e'.repeat(64), iteration: 994 };
        store.set(stateFile, new TextEncoder().encode(serializeDatState(s)));
      }
      return f;
    };
    await w.readState();
    expect(stateOnDisk(store).files.local).toMatchObject({ sha256: 'e'.repeat(64), iteration: 994 });
  });
});

describe('two overlapping read-states in one worker', () => {
  it('both answer ready on good legacy records: the second joins the first\'s settle, it is not told "in use in another tab"', async () => {
    const { store } = setup();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const realOpen = store.open.bind(store);
    store.open = async (dir, name) => { if (dir.join('/') === OPFS_DATS_DIR.join('/')) await sleep(5); return realOpen(dir, name); };
    const held = new Set<string>();
    const locks: LockManagerLike = { // navigator.locks: ifAvailable never waits
      request: async (name, opts, cb) => {
        if (opts.ifAvailable && held.has(name)) return cb(null);
        held.add(name);
        try { return await cb({}); } finally { held.delete(name); }
      },
    };
    const out: FromWorker[] = [];
    const handle = createWorkerCore({
      openStore: async () => store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null, locks,
      readState: async () => { await sleep(3); const p = parseDatState(new TextDecoder().decode(store.get(stateFile)!)); return p.ok ? p.state : null; },
      post: (m) => out.push(m), versionCache: new Map(),
    });
    await Promise.all([handle({ type: 'read-state', id: 1 }), handle({ type: 'read-state', id: 2 })]);
    const states = out.filter((m): m is Extract<FromWorker, { type: 'state' }> => m.type === 'state');
    expect(states.map((m) => m.id).sort()).toEqual([1, 2]);
    for (const m of states) {
      expect(bootReadiness(m.state).ready).toBe(true);
      expect(JSON.stringify(m.state)).not.toContain('in use in another tab');
    }
  });
});

describe('a job sent while read-state settles is not refused as busy by its own worker', () => {
  /** navigator.locks semantics: ifAvailable never waits; a held name answers null. */
  function realLocks(): LockManagerLike {
    const held = new Set<string>();
    return {
      request: async (name, opts, cb) => {
        if (opts.ifAvailable && held.has(name)) return cb(null);
        held.add(name);
        try { return await cb({}); } finally { held.delete(name); }
      },
    };
  }

  it('import-local sent mid-settle waits for it and succeeds', async () => {
    const { store } = setup();
    const out: FromWorker[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const realOpen = store.open.bind(store);
    let blocked = false;
    store.open = async (dir, name) => {
      if (dir.join('/') === OPFS_DATS_DIR.join('/') && !blocked) { blocked = true; await gate; } // the settle is in flight, holding the lock
      return realOpen(dir, name);
    };
    const handle = createWorkerCore({
      openStore: async () => store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null, locks: realLocks(),
      readState: async () => { const p = parseDatState(new TextDecoder().decode(store.get(stateFile)!)); return p.ok ? p.state : null; },
      post: (m) => out.push(m), versionCache: new Map(),
    });
    const reading = handle({ type: 'read-state', id: 1 });
    await vi.waitFor(() => expect(blocked).toBe(true));
    const importing = handle({ type: 'import-local', id: 2, files: [new File([syntheticDat('local', SIZES.local, 9) as BlobPart], 'client_local_English.dat')], storagePersisted: null });
    await new Promise((r) => setTimeout(r, 20)); // the import is queued behind the settle, not answered yet
    expect(out.some((m) => m.type === 'result')).toBe(false);
    release();
    await Promise.all([reading, importing]);
    const result = out.find((m) => m.type === 'result') as { result: { ok: boolean; busy?: boolean; error?: string } };
    expect(result.result).toMatchObject({ ok: true });
    expect(result.result.busy).toBeUndefined();
  });
});

describe('records the import writes already carry the version', () => {
  it('an unpinned import stores its iteration; a pinned one and highres do not', async () => {
    const store = new MemoryStore();
    const portal = syntheticDat('portal', SIZES.portal, 1);
    const pins = { portal: { size: portal.length, sha256: sha256Hex(portal) }, cell: null, local: null, highres: null };
    const r = await importLocalFiles(
      [new File([portal as BlobPart], 'client_portal.dat'), new File([syntheticDat('cell', SIZES.cell, 2) as BlobPart], 'client_cell_1.dat'),
        new File([syntheticDat('local', SIZES.local, 3) as BlobPart], 'client_local_English.dat'), new File([syntheticDat('highres', SIZES.highres, 4) as BlobPart], 'client_highres.dat')],
      { store, pins }, new AbortController().signal);
    expect(r.ok).toBe(true);
    const s = parseDatState(new TextDecoder().decode(store.get(stateFile)!), pins);
    if (!s.ok) throw new Error(s.error);
    expect(s.state.files.portal).toMatchObject({ pinned: true });
    expect(s.state.files.portal!.iteration).toBeUndefined();
    expect(s.state.files.cell).toMatchObject({ pinned: false, iteration: DAT_ITERATIONS.cell });
    expect(s.state.files.local).toMatchObject({ pinned: false, iteration: DAT_ITERATIONS.local });
    expect(s.state.files.highres!.iteration).toBeUndefined();
    expect(needsVersionCheck(s.state)).toBe(false);
  });
});

describe('a refused import keeps the notice across a reload', () => {
  const importOne = (store: MemoryStore, f: File | { name: string; size: number; slice(a?: number, b?: number): unknown }) =>
    importLocalFiles([f as File], { store }, new AbortController().signal);
  const stateAfter = (store: MemoryStore) => { const p = parseDatState(new TextDecoder().decode(store.get(stateFile)!)); if (!p.ok) throw new Error(p.error); return p.state; };

  it('a wrong-version import with no prior copy leaves a record the files screen shows after a reload', async () => {
    const store = new MemoryStore();
    await importOne(store, new File([syntheticDat('local', SIZES.local, 3, { iteration: 493 }) as BlobPart], 'client_local_English.dat'));
    expect(stateAfter(store).files.local).toMatchObject({ complete: false, versionVerdict: true });
    expect(versionNotice(stateAfter(store))).toBe('client_local_English.dat is version 493; DreamWeave needs version 994.');
  });

  it('a copy failure is not a version verdict: its record gives no notice', async () => {
    const store = new MemoryStore();
    const good = syntheticDat('local', SIZES.local, 3);
    const flaky = { name: 'client_local_English.dat', size: good.length, slice: (a = 0, b = good.length) => (a === 0 && b <= 0x200 ? new Blob([good.slice(a, b) as BlobPart]) : { arrayBuffer: async () => { throw new Error('the disk went away'); } }) };
    await importOne(store, flaky);
    expect(stateAfter(store).files.local).toMatchObject({ complete: false });
    expect(versionNotice(stateAfter(store))).toBeNull();
  });
});

describe('readLocalDat applies the same check on the window side', () => {
  /** An OPFS root over `store` (the window's reads of state.json and the files). */
  function rootOf(store: MemoryStore): LocalDatDir {
    const dir = (depth: number): LocalDatDir => ({
      async getDirectoryHandle(n) { if (n !== OPFS_DATS_DIR[depth]) throw new DOMException(n, 'NotFoundError'); return dir(depth + 1); },
      async getFileHandle(n) {
        const b = store.get(dat(n));
        if (!b) throw new DOMException(n, 'NotFoundError');
        return { getFile: async () => ({ size: b.length, text: async () => new TextDecoder().decode(b), arrayBuffer: async () => b.slice().buffer as ArrayBuffer, slice: (s: number, e: number) => ({ arrayBuffer: async () => b.slice(s, e).buffer as ArrayBuffer }) }) as never };
      },
    });
    return dir(0);
  }

  it('an old unpinned record of the right version reads; a wrong-version one is refused with the version message', async () => {
    const ok = setup();
    expect((await readLocalDat('local', rootOf(ok.store), null)).byteLength).toBe(SIZES.local);
    const bad = setup({ local: 493 });
    const err = await readLocalDat('local', rootOf(bad.store), null).catch((e) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect(err.message).toBe('client_local_English.dat is version 493; DreamWeave needs version 994.');
    expect((await readLocalDat('portal', rootOf(bad.store), null)).byteLength).toBe(SIZES.portal); // the other roles still read
  });

  it('a stored file that cannot be opened (locked, unreadable) fails closed; only a missing one is "nothing to check"', async () => {
    const { store, state } = setup();
    // Bytes no other test checked: the window's verdict cache is module-wide and keyed by role, size and sha.
    const unique = syntheticDat('local', SIZES.local, 4242);
    store.set(dat('client_local_English.dat'), unique);
    state.files.local = oldRecord('local', unique);
    store.set(stateFile, new TextEncoder().encode(serializeDatState(state)));
    const root = rootOf(store);
    const failing = (name: string): LocalDatDir => {
      const wrap = (d: LocalDatDir): LocalDatDir => ({
        getDirectoryHandle: async (n, o) => wrap(await d.getDirectoryHandle(n, o)),
        getFileHandle: async (n, o) => {
          if (n === 'client_local_English.dat') throw new DOMException('the file is locked', name);
          return d.getFileHandle(n, o);
        },
      });
      return wrap(root);
    };
    const locked = await readLocalDat('local', failing('NotReadableError'), null).catch((e) => e);
    expect(locked).toBeInstanceOf(LocalGameFileError);
    expect(locked.message).toContain('its version could not be checked');
  });
});


describe('the player SEES a stored-version refusal (front door and first-run screen)', () => {
  const VERSION_TEXT = 'client_local_English.dat is version 493; DreamWeave needs version 994.';
  const refused = (): DatStateV1 => {
    const { state } = setup({ local: 493 });
    state.files.local = { ...state.files.local!, complete: false, error: VERSION_TEXT, versionVerdict: true };
    return state;
  };
  /** state.json left by a failed download: incomplete with an error that is NOT a version verdict. */
  const staleDownloadError = (): DatStateV1 => {
    const { state } = setup();
    state.files.local = { ...state.files.local!, complete: false, sha256: null, error: 'a download failed last week', source: 'mega' };
    return state;
  };
  const noFolder = { resolve: async () => ({ kind: 'opfs' as const, folder: null }) };

  async function door(state: DatStateV1 | null) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
    const store = createStore();
    const client = { start: vi.fn(), cancel: vi.fn(), readState: vi.fn(async () => state), onProgress: () => () => undefined };
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], route: noFolder });
    const panel = createFilesPanel(win.document as Document, flow);
    store.subscribe((st) => panel.update(st.files));
    panel.update(store.get().files);
    flow.needed();
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    return { text: () => panel.el.textContent ?? '', flow, store };
  }

  it('the front door\'s files step shows the refusal, with the player wording', async () => {
    const d = await door(refused());
    expect(d.text()).toContain(VERSION_TEXT);
    expect(d.store.get().files).toMatchObject({ kind: 'choose', error: VERSION_TEXT });
    d.flow.dispose();
  });

  it('an error left in state.json by something else is not shown as news', async () => {
    const d = await door(staleDownloadError());
    expect(d.text()).not.toContain('a download failed last week');
    expect(d.store.get().files).toMatchObject({ kind: 'choose', error: null });
    d.flow.dispose();
  });

  it('nothing to say when the record is fine, or there is no state', async () => {
    for (const st of [setup().state, null]) {
      const d = await door(st);
      expect(d.store.get().files).toMatchObject({ kind: 'choose', error: null });
      d.flow.dispose();
    }
  });

  it('the first-run screen shows it too (the notice comes from the state the boot gate read, never from a read of its own)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
    const doc = win.document as Document;
    const client = { start: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), readState: vi.fn(async () => null), onProgress: () => () => undefined } as unknown as GameFilesClient;
    void showFirstRunScreen(client, { doc, doneDelayMs: 0, route: noFolder, versionNotice: versionNotice(refused()) });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect([...doc.querySelectorAll('.first-run-error')].map((e) => e.textContent)).toEqual([VERSION_TEXT]);
    expect(client.readState).not.toHaveBeenCalled();
    // An unrelated error left in state.json gives no notice, so nothing is shown.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win2: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
    void showFirstRunScreen(client, { doc: win2.document as Document, doneDelayMs: 0, route: noFolder, versionNotice: versionNotice(staleDownloadError()) });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect((win2.document as Document).querySelectorAll('.first-run-error').length).toBe(0);
  });

  it('the boot gate hands the state it read to the first-run screen, which gets the notice', async () => {
    let got: { versionNotice?: string | null } | undefined;
    await dreamweaveBootGate({
      makeClient: () => ({ sweep: async () => ({ ok: true }), readState: async () => refused(), dispose: () => undefined }),
      verifyFiles: async () => [],
      folderReady: async () => false,
      showFirstRun: async (_c, o) => { got = o; throw new Error('stop'); },
    }).catch(() => undefined);
    expect(got?.versionNotice).toBe(VERSION_TEXT);
  });

  it('the worker\'s saved verdict carries the marker, so the screen shows it after a real settle', async () => {
    const { store } = setup({ local: 493 });
    const w = worker(store);
    const view = await w.readState();
    expect(versionNotice(view)).toBe(VERSION_TEXT);
    expect(versionNotice(stateOnDisk(store))).toBe(VERSION_TEXT);
    expect(versionNotice(staleDownloadError())).toBeNull();
  });
});
