/**
 * DreamWeave game files: which failures of the mega source are a MIRROR FAULT (the worker may then try archive.org,
 * mirrorFallback.ts) and which are not (the player's disk, a folder, another tab, a cancel).
 *
 * Every fault site of megaDownload.ts is driven for real against the synthetic archive and its fake mega host, and
 * the result's `mirrorFault` is read: that flag is what the fallback acts on.
 */
import { describe, expect, it } from 'vitest';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { MegaPermanentError, MirrorError, FatalDownloadError, isMirrorFault } from '../packages/renderer/src/dreamweave/files/errors.js';
import { OPFS_WORK_DIR, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { fakeWritableFolder } from './_harness/dreamweave-folder-fake.js';
import { MemoryStore, fakeMega, syntheticArchive, type FakeMegaOptions, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;

function deps(a: SyntheticArchive, store: MemoryStore, megaOpts: FakeMegaOptions = {}, extra: Partial<MegaDownloadDeps> = {}) {
  const mega = fakeMega(a.cipher, megaOpts);
  const d: MegaDownloadDeps = {
    store, fetch: mega.fetch, archive: a.config,
    resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
    progressIntervalMs: 0, retryDelayMs: 1, ...extra,
  };
  return d;
}
const go = (d: MegaDownloadDeps, o: { signal?: AbortSignal; target?: ConstructorParameters<typeof MegaDownload>[1]['target'] } = {}) =>
  new MegaDownload(d, { consent: true, rangeSize: RANGE, ...(o.target ? { target: o.target } : {}) }).run(o.signal ?? new AbortController().signal);

describe('isMirrorFault', () => {
  it('is true for a MirrorError and a MegaPermanentError, false for everything else', () => {
    expect(isMirrorFault(new MirrorError('x'))).toBe(true);
    expect(isMirrorFault(new MegaPermanentError('x'))).toBe(true);
    expect(isMirrorFault(new FatalDownloadError('x'))).toBe(false);
    expect(isMirrorFault(new Error('x'))).toBe(false);
    expect(isMirrorFault(new DOMException('x', 'AbortError'))).toBe(false);
    expect(isMirrorFault(null)).toBe(false);
  });
  it('a MirrorError is still a FatalDownloadError (existing callers keep matching it)', () => {
    expect(new MirrorError('x')).toBeInstanceOf(FatalDownloadError);
    expect(new MirrorError('x').name).toBe('MirrorError');
  });
});

describe('mega fault sites are mirror faults', () => {
  it('509 (download quota)', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore(), { failWith: () => 509 }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/quota/);
    expect(r.mirrorFault).toBe(true);
  });

  it('200 instead of 206 (ranges ignored)', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore(), { failWith: () => 200 }));
    expect(r.error).toMatch(/byte-range/);
    expect(r.mirrorFault).toBe(true);
  });

  it('retries exhausted (the storage host keeps failing)', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore(), { failWith: () => 503 }, { maxAttempts: 2 }));
    expect(r.error).toMatch(/kept failing/);
    expect(r.mirrorFault).toBe(true);
  });

  it('the mega link is gone or changed (MegaPermanentError from the resolve)', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore(), {}, { resolveTarget: async () => { throw new MegaPermanentError('the archive is no longer on mega (link removed)'); } }));
    expect(r.ok).toBe(false);
    expect(r.mirrorFault).toBe(true);
  });

  it('the mega resolve never answers (the resolve stall, then retries exhausted)', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore(), {}, { resolveTimeoutMs: 20, maxAttempts: 2, resolveTarget: (s) => new Promise((_, rej) => s.addEventListener('abort', () => rej(new DOMException('a', 'AbortError')))) }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/did not answer/);
    expect(r.mirrorFault).toBe(true);
  });

  it('a local header that is not the pinned entry', async () => {
    const a = syntheticArchive();
    const entries = a.config.entries.map((e) => (e.role === 'local' ? { ...e, compressedSize: e.compressedSize + 1 } : e));
    const r = await go(deps(a, new MemoryStore(), {}, { archive: { ...a.config, entries } }));
    expect(r.error).toMatch(/no longer matches the pinned one/);
    expect(r.mirrorFault).toBe(true);
  });

  it('a downloaded file whose SHA-256 is not the pin (failEntry), which also deletes it', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const pins = { ...a.config.pins, local: { ...a.config.pins.local!, sha256: '0'.repeat(64) } };
    const r = await go(deps(a, store, {}, { archive: { ...a.config, pins } }));
    expect(r.error).toMatch(/does not match the expected file/);
    expect(r.mirrorFault).toBe(true);
    expect([...store.files.keys()].filter((k) => k.endsWith('client_local_English.dat') || k.endsWith('.deflate') && k.includes('local'))).toEqual([]);
  });
});

describe('everything else is not a mirror fault', () => {
  it('a full disk (storage write failure)', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    store.hooks = { failWrite: (path) => (path.endsWith('.deflate') ? new DOMException('full', 'QuotaExceededError') : null) };
    const r = await go(deps(a, store));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Ran out of storage space/);
    expect(r.mirrorFault).toBeUndefined();
  });

  it('too little free space, checked before anything is fetched', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore(), {}, { estimate: async () => ({ quota: 1000, usage: 0 }) }));
    expect(r.ok).toBe(false);
    expect(r.mirrorFault).toBeUndefined();
  });

  it('a storage handle still held by an earlier worker (storage-locked)', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const held = await store.open(OPFS_WORK_DIR, spoolNameFor('client_local_English.dat'));
    const r = await go(deps(a, store));
    expect(r.errorCode).toBe('storage-locked');
    expect(r.mirrorFault).toBeUndefined();
    await held.close();
  });

  it('a folder the browser may not write to', async () => {
    const a = syntheticArchive();
    const folder = fakeWritableFolder({}, () => a.config.pins);
    folder.ctl.permission = 'denied';
    const r = await go(deps(a, new MemoryStore()), { target: { kind: 'folder', handle: folder.handle } });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('folder-permission');
    expect(r.mirrorFault).toBeUndefined();
  });

  it('a cancel', async () => {
    const a = syntheticArchive();
    const ctl = new AbortController();
    const d = deps(a, new MemoryStore(), { chunkDelayMs: () => 2, chunk: 4096 });
    const p = go(d, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 40);
    const r = await p;
    expect(r.status).toBe('cancelled');
    expect(r.mirrorFault).toBeUndefined();
  });

  it('a clean run', async () => {
    const a = syntheticArchive();
    const r = await go(deps(a, new MemoryStore()));
    expect(r.ok).toBe(true);
    expect(r.mirrorFault).toBeUndefined();
    expect(r.mirror).toBe('mega');
  });
});
