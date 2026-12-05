/**
 * DreamWeave game files: the archive.org source (files/archiveStream.ts through MegaDownload with source 'archive').
 *
 * One full GET of the zip (the /cors/ endpoint ignores Range) is read as a stream, cut at forbiddenFromOffset (the
 * start of acclient.exe) and cancelled as soon as every missing range is written. The fake archive.org below is
 * pull-driven with no read-ahead, so "pulled" is exactly what the client read.
 *
 * The acclient.exe region of the served zip is overwritten with a sentinel; the sentinel must appear in nothing the
 * client writes. The hard cap test lowers the limit INTO the portal's data, where only the cut at the limit (not any
 * range planning) keeps the sentinel out.
 */
import { describe, expect, it } from 'vitest';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { parseDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';
import { fakeWritableFolder } from './_harness/dreamweave-folder-fake.js';
import {
  RecordingStore, SENTINEL, containsBytes, fakeArchiveOrg, seedStore, sha256Hex, syntheticArchive, withSentinelFrom,
  type FakeArchiveOrg, type SyntheticArchive,
} from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;
const MAX_CHUNK = 64 * 1024;
const URL_ORG = 'https://archive.test/cors/ac-updates/ac-updates.zip';
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const work = (name: string) => [...OPFS_WORK_DIR, name].join('/');
const NAMES = { local: 'client_local_English.dat', cell: 'client_cell_1.dat', portal: 'client_portal.dat' } as const;
const ROLES = ['local', 'cell', 'portal'] as const;
type Role = typeof ROLES[number];

const pinOf = (a: SyntheticArchive, role: Role) => a.config.entries.find((e) => e.role === role)!;
const dataStartOf = (a: SyntheticArchive, role: Role) => a.dataStarts[NAMES[role]];

function deps(a: SyntheticArchive, store: RecordingStore, fake: FakeArchiveOrg, extra: Partial<MegaDownloadDeps> = {}, config = a.config): MegaDownloadDeps {
  return {
    store, fetch: fake.fetch, archive: { ...config, archiveOrgUrl: URL_ORG }, source: 'archive',
    // A mega resolve must never be needed by the archive source.
    resolveTarget: async () => { throw new Error('the archive.org source must not resolve a mega link'); },
    progressIntervalMs: 0, retryDelayMs: 1, ...extra,
  };
}

const run = (d: MegaDownloadDeps, o: { rangeSize?: number; signal?: AbortSignal } = {}) =>
  new MegaDownload(d, { consent: true, rangeSize: o.rangeSize ?? RANGE }).run(o.signal ?? new AbortController().signal, true);

const stateOf = (store: RecordingStore, a: SyntheticArchive): DatStateV1 => {
  const p = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), a.config.pins);
  if (!p.ok) throw new Error(p.error);
  return p.state;
};

const seed = (a: SyntheticArchive, spec: { done?: Role[]; partial?: Partial<Record<Role, number>> }) => seedStore(a, spec, RANGE);

function expectAllFilesMatch(a: SyntheticArchive, store: RecordingStore, roles: readonly Role[] = ROLES) {
  for (const role of roles) expect(sha256Hex(store.get(dat(NAMES[role]))!), role).toBe(sha256Hex(a.dats[role]));
}

/** The archive as archive.org serves it here: the acclient.exe region and everything after it is the sentinel. */
function sentinelArchive(a: SyntheticArchive, from = a.config.forbiddenFromOffset): Uint8Array {
  return withSentinelFrom(a.plainZip, from);
}

describe('archive.org source: a fresh run', () => {
  it('verifies every pin from one GET with no Range, writes nothing from the acclient region, and cancels the body', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 3, maxChunk: MAX_CHUNK });
    const progress: AcquisitionProgress[] = [];
    const r = await run(deps(a, store, fake, { onProgress: (p) => progress.push(p) }));
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectAllFilesMatch(a, store);

    // state.json stays 'mega' (an older build must still read it) and every file is complete and pinned.
    const state = stateOf(store, a);
    for (const role of ROLES) expect(state.files[role]).toMatchObject({ complete: true, pinned: true, source: 'mega', resume: null, sha256: a.config.pins[role]!.sha256 });

    // One request, to the injected URL, exactly the shape the plan names.
    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0];
    expect(req.url).toBe(URL_ORG);
    const headers = new Headers(req.init?.headers as HeadersInit | undefined);
    expect(headers.has('range')).toBe(false);
    expect(req.init).toMatchObject({ cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });

    // The sentinel is in nothing written, anywhere; the body was cancelled at the limit; reads stopped there.
    expect(store.sentinelWritten).toBe(false);
    for (const [path, f] of store.files) expect(containsBytes(f.visible, SENTINEL.subarray(0, 24)), path).toBe(false);
    const limit = a.config.forbiddenFromOffset;
    expect(fake.cancelledAt[0]).not.toBeNull();
    expect(fake.pulled[0]).toBeGreaterThanOrEqual(limit);
    expect(fake.pulled[0]).toBeLessThan(limit + MAX_CHUNK);

    const last = progress.at(-1)!;
    expect(last.status).toBe('complete');
    expect(last.mirror).toBe('archive');
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(last.perFile.map((f) => f.phase)).toEqual(['done', 'done', 'done']);
    expect(store.open_.size).toBe(0);
  });

  it('reports bytes still to READ as the estimate, and the stream never needs a mega link', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 4, maxChunk: MAX_CHUNK, chunkDelayMs: () => 1 });
    const etas: Array<number | null> = [];
    let t = 0;
    const r = await run(deps(a, store, fake, { now: () => (t += 50), progressIntervalMs: 5, onProgress: (p) => { if (p.status === 'downloading') etas.push(p.etaSeconds); } }));
    expect(r.ok).toBe(true);
    expect(etas.some((e) => e !== null && e > 0)).toBe(true);
  });
});

describe('archive.org source: only what is missing', () => {
  it('stops at the end of the first entry when only the cell file is missing, and rewrites nothing else', async () => {
    const a = syntheticArchive();
    const store = seed(a, { done: ['local', 'portal'] });
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 5, maxChunk: MAX_CHUNK });
    const r = await run(deps(a, store, fake));
    expect(r.ok).toBe(true);
    expectAllFilesMatch(a, store);
    const cellEnd = dataStartOf(a, 'cell') + pinOf(a, 'cell').compressedSize;
    expect(fake.cancelledAt[0]).not.toBeNull();
    expect(fake.pulled[0]).toBeGreaterThanOrEqual(cellEnd);
    expect(fake.pulled[0]).toBeLessThan(cellEnd + MAX_CHUNK);
    // Nothing of the finished files was touched.
    expect(store.writes.filter((w) => w.path === dat(NAMES.local) || w.path === dat(NAMES.portal))).toEqual([]);
    expect(store.writes.filter((w) => w.path.startsWith(OPFS_WORK_DIR.join('/')) && !w.path.includes(NAMES.cell))).toEqual([]);
    expect(store.sentinelWritten).toBe(false);
  });

  it('does not rewrite portal ranges the mega run already wrote, and fills only the rest', async () => {
    const a = syntheticArchive();
    const have = 10;
    const store = seed(a, { done: ['local', 'cell'], partial: { portal: have } });
    const total = Math.ceil(pinOf(a, 'portal').compressedSize / RANGE);
    expect(total).toBeGreaterThan(have + 2);
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 6, maxChunk: MAX_CHUNK });
    const r = await run(deps(a, store, fake));
    expect(r.ok).toBe(true);
    expectAllFilesMatch(a, store);
    const spoolWrites = store.writesTo(work(spoolNameFor(NAMES.portal)));
    expect(spoolWrites).toHaveLength(total - have);
    expect(Math.min(...spoolWrites.map((w) => w.at))).toBe(have * RANGE);
    // The stream still had to read past the ranges it dropped, all the way to the last one.
    expect(fake.pulled[0]).toBeGreaterThanOrEqual(dataStartOf(a, 'portal') + pinOf(a, 'portal').compressedSize);
  });

  it('with nothing missing it makes no request at all', async () => {
    const a = syntheticArchive();
    const store = seed(a, { done: [...ROLES] });
    const fake = fakeArchiveOrg(sentinelArchive(a));
    const r = await run(deps(a, store, fake));
    expect(r.ok).toBe(true);
    expect(fake.requests).toHaveLength(0);
  });

  it('shares the spool with the mega source: a partial spool of real compressed bytes inflates to the pinned file', async () => {
    const a = syntheticArchive();
    const store = seed(a, { done: ['local'], partial: { cell: 3, portal: 5 } });
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 7, maxChunk: MAX_CHUNK });
    const r = await run(deps(a, store, fake));
    expect(r.ok).toBe(true);
    expectAllFilesMatch(a, store);
    // Ranges 0..2 of cell and 0..4 of portal were not written again.
    expect(store.writesTo(work(spoolNameFor(NAMES.cell))).every((w) => w.at >= 3 * RANGE)).toBe(true);
    expect(store.writesTo(work(spoolNameFor(NAMES.portal))).every((w) => w.at >= 5 * RANGE)).toBe(true);
  });
});

describe('archive.org source: the hard cap at forbiddenFromOffset', () => {
  // The limit sits 100 bytes before a range edge, well inside the portal entry, and chunks are several ranges long: a chunk that
  // crosses the limit then also holds the rest of the straddling range, so without the cut that range FILLS with sentinel bytes
  // and is committed (written). A limit far from an edge, with chunks no longer than a range, would let a missing cut go unseen,
  // because the straddling range never fills and so is never written.
  const BIG_CHUNK = 4 * RANGE;
  for (const seed of [8, 9, 10, 11, 12, 13]) {
    it(`cuts the stream at a limit INSIDE the portal data (chunk seed ${seed}): nothing at or past it is written, and the run fails`, async () => {
      const a = syntheticArchive();
      const pin = pinOf(a, 'portal');
      const limit = dataStartOf(a, 'portal') + 13 * RANGE - 100;
      const cfg = { ...a.config, forbiddenFromOffset: limit };
      const store = new RecordingStore();
      const fake = fakeArchiveOrg(sentinelArchive(a, limit), { seed, maxChunk: BIG_CHUNK });
      const r = await run(deps(a, store, fake, {}, cfg));
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/archive\.org/);
      expect(store.sentinelWritten).toBe(false);
      // Only ranges that end at or before the limit were written to the portal spool.
      for (const w of store.writesTo(work(spoolNameFor(NAMES.portal)))) expect(dataStartOf(a, 'portal') + w.at + w.len).toBeLessThanOrEqual(limit);
      for (const [path, f] of store.files) expect(containsBytes(f.visible, SENTINEL.subarray(0, 24)), path).toBe(false);
      expect(fake.cancelledAt[0]).not.toBeNull();
      expect(fake.pulled[0]).toBeLessThan(limit + BIG_CHUNK);
      expect(pin.compressedSize).toBeGreaterThan(13 * RANGE);
    });
  }
});

describe('archive.org source: failures', () => {
  it('a 206, a 403 and a Content-Length that is not the pinned size each fail at once, naming archive.org, without a retry', async () => {
    const cases: Array<[string, Parameters<typeof fakeArchiveOrg>[1]]> = [
      ['206', { status: () => 206 }],
      ['403', { status: () => 403 }],
      ['content-length', { contentLength: 12345 }],
    ];
    for (const [name, opts] of cases) {
      const a = syntheticArchive();
      const store = new RecordingStore();
      const fake = fakeArchiveOrg(sentinelArchive(a), opts);
      const r = await run(deps(a, store, fake));
      expect(r.ok, name).toBe(false);
      expect(r.error, name).toMatch(/archive\.org/);
      expect(r.mirrorFault, name).toBe(true);
      expect(fake.requests, name).toHaveLength(1);
      expect(store.sentinelWritten).toBe(false);
    }
  });

  it('a 503 is retried and the run still finishes; 503 forever gives up after the attempt limit', async () => {
    const a = syntheticArchive();
    let n = 0;
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(sentinelArchive(a), { status: () => (n++ < 2 ? 503 : null), seed: 9, maxChunk: MAX_CHUNK });
    const r = await run(deps(a, store, fake));
    expect(r.ok).toBe(true);
    expect(fake.requests.map((q) => q.status)).toEqual([503, 503, 200]);
    expectAllFilesMatch(a, store);

    const b = syntheticArchive();
    const fake2 = fakeArchiveOrg(sentinelArchive(b), { status: () => 503 });
    const r2 = await run(deps(b, new RecordingStore(), fake2));
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/archive\.org kept failing/);
    expect(fake2.requests).toHaveLength(4);
  });

  it('a stalled stream restarts from byte 0 and keeps what the spool already holds', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const stallAt = dataStartOf(a, 'cell') + 8 * RANGE + 777;
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 10, maxChunk: MAX_CHUNK, stallAfterBytes: (n) => (n === 0 ? stallAt : null) });
    const r = await run(deps(a, store, fake, { stallTimeoutMs: 40 }));
    expect(r.ok).toBe(true);
    expectAllFilesMatch(a, store);
    expect(fake.requests).toHaveLength(2);
    // Attempt 2 read from the start again, yet no cell range was written twice.
    const seen = new Set<number>();
    for (const w of store.writesTo(work(spoolNameFor(NAMES.cell)))) {
      expect(seen.has(w.at), `cell range at ${w.at} written twice`).toBe(false);
      seen.add(w.at);
    }
    expect(fake.pulled[1]).toBeGreaterThan(stallAt);
  });

  it('stalls that each finish new ranges do not use up the attempts: four progressing stalls, then a good stream, finish the run', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const cellStart = dataStartOf(a, 'cell');
    // Each connection gets further than the one before (3, 6, 9 and 12 ranges into the cell entry), then hangs.
    const stalls = [3, 6, 9, 12].map((k) => cellStart + k * RANGE + 777);
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 14, maxChunk: MAX_CHUNK, stallAfterBytes: (n) => stalls[n] ?? null });
    const r = await run(deps(a, store, fake, { stallTimeoutMs: 40 }));
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(fake.requests).toHaveLength(5);
    expectAllFilesMatch(a, store);
  });

  it('control: drops that finish nothing new still give up after maxAttempts (one productive attempt, then four empty ones)', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const stall = dataStartOf(a, 'cell') + 3 * RANGE + 777;
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 15, maxChunk: MAX_CHUNK, stallAfterBytes: () => stall });
    const r = await run(deps(a, store, fake, { stallTimeoutMs: 40 }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/archive\.org kept failing/);
    expect(r.mirrorFault).toBe(true);
    expect(fake.requests).toHaveLength(5);
  });

  it('refuses a copy whose local header is not the pinned entry, before storing any of its data', async () => {
    const a = syntheticArchive();
    const bad = sentinelArchive(a).slice();
    // Corrupt the cell entry's compressed size field (offset 18 of its local header).
    new DataView(bad.buffer).setUint32(pinOf(a, 'cell').localOffset + 18, pinOf(a, 'cell').compressedSize + 1, true);
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(bad, { seed: 11 });
    const r = await run(deps(a, store, fake));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/archive\.org/);
    expect(store.writes.filter((w) => w.path.includes(NAMES.cell))).toEqual([]);
  });
});

describe('archive.org source: cancel and pause', () => {
  it('a cancel ends the run within a bound and cancels the body', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 12, maxChunk: 4096, chunkDelayMs: () => 2 });
    const ctl = new AbortController();
    const t0 = Date.now();
    const p = run(deps(a, store, fake, { abortGraceMs: 500 }), { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 60);
    const r = await p;
    expect(r.status).toBe('cancelled');
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fake.cancelledAt[0]).not.toBeNull();
    expect(fake.pulled[0]).toBeLessThan(sentinelArchive(a).length / 2);
    expect(store.open_.size).toBe(0);
  });

  it('a pause stops the reads and a resume continues them', async () => {
    const a = syntheticArchive();
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 13, maxChunk: 8192, chunkDelayMs: () => 1 });
    const dl = new MegaDownload(deps(a, store, fake), { consent: true, rangeSize: RANGE });
    const p = dl.run(new AbortController().signal, true);
    await new Promise((r) => setTimeout(r, 30));
    dl.pause();
    await new Promise((r) => setTimeout(r, 30));
    const frozen = fake.pulled[0];
    await new Promise((r) => setTimeout(r, 80));
    expect(fake.pulled[0] - frozen).toBeLessThanOrEqual(8192); // at most the read already in flight
    dl.resume();
    const r = await p;
    expect(r.ok).toBe(true);
    expectAllFilesMatch(a, store);
  });
});

describe('archive.org source: into a folder', () => {
  it('writes the verified files into the chosen folder and keeps the game files out of OPFS', async () => {
    const a = syntheticArchive();
    const folder = fakeWritableFolder({}, () => a.config.pins);
    const store = new RecordingStore();
    const fake = fakeArchiveOrg(sentinelArchive(a), { seed: 14, maxChunk: MAX_CHUNK });
    const bindings: unknown[] = [];
    const dl = new MegaDownload(deps(a, store, fake, { folderWriteBatchBytes: 256 * 1024, saveBinding: async (b) => { bindings.push(b); } }),
      { consent: true, rangeSize: RANGE, target: { kind: 'folder', handle: folder.handle } });
    const r = await dl.run(new AbortController().signal, true);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    for (const role of ROLES) expect(sha256Hex(folder.entries.get(NAMES[role])!.bytes)).toBe(sha256Hex(a.dats[role]));
    expect(bindings).toHaveLength(1);
    expect([...store.files.keys()].filter((k) => k.endsWith('.dat'))).toEqual([]);
    expect(store.sentinelWritten).toBe(false);
  });
});
