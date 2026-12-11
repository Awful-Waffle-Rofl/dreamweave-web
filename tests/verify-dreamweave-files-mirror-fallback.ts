/**
 * DreamWeave game files: the mirror fallback as the worker runs it (files/mirrorFallback.ts behind createWorkerCore):
 * mega first, archive.org when mega stops working or is much slower, all inside ONE job and ONE Web Lock request.
 *
 * Mega is the synthetic archive behind fakeMega (ranged GETs); archive.org is the same bytes behind fakeArchiveOrg
 * (one full GET). The worker gets one fetch that tells them apart by URL.
 */
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import { createWorkerCore, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { MIRROR_COPY } from '../packages/renderer/src/dreamweave/files/mirrorCopy.js';
import { MirrorRun } from '../packages/renderer/src/dreamweave/files/mirrorFallback.js';
import { PauseGate } from '../packages/renderer/src/dreamweave/files/throttle.js';
import type { FromWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress, AcquisitionResult, MegaStartOptions } from '../packages/renderer/src/dreamweave/files/types.js';
import type { StoredFile } from '../packages/renderer/src/dreamweave/files/store.js';
import {
  RecordingStore, fakeArchiveOrg, fakeMega, seedStore, sha256Hex, syntheticArchive,
  type FakeArchiveOrg, type FakeMega, type FakeMegaOptions, type SyntheticArchive,
} from './_harness/dreamweave-files-fixtures.js';

/** Building an archive (4 MB of data, deflate, AES, three sha256) costs a few hundred ms and no test here edits it (they copy before changing bytes), so build once per size. */
const archiveCache = new Map<string, SyntheticArchive>();
function cachedArchive(sizes?: Parameters<typeof syntheticArchive>[0]): SyntheticArchive {
  const key = JSON.stringify(sizes ?? null);
  let a = archiveCache.get(key);
  if (!a) { a = syntheticArchive(sizes); archiveCache.set(key, a); }
  return a;
}

const RANGE = 64 * 1024;
const ORG = 'https://archive.test/cors/ac-updates/ac-updates.zip';
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const work = (name: string) => [...OPFS_WORK_DIR, name].join('/');
const NAMES = { local: 'client_local_English.dat', cell: 'client_cell_1.dat', portal: 'client_portal.dat' } as const;
// Virtual time: the fakes' chunk delays, the policy windows and the probe all run on the fake clock, so a 6 s scenario takes milliseconds.
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** Await `p` while advancing the fake clock (5 ms steps) until it settles; gives up after 120 s of virtual time. */
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false;
  const q = p.finally(() => { done = true; });
  q.catch(() => undefined);
  for (let i = 0; !done; i++) {
    if (i > 24_000) throw new Error('drive: still pending after 120 s of virtual time');
    await vi.advanceTimersByTimeAsync(5);
  }
  return q;
}
/** Wait for something that has to happen (polled every 2 ms), instead of a fixed sleep that a loaded runner can overrun. */
async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await tick(2);
  }
}

interface Rig {
  a: SyntheticArchive;
  store: RecordingStore;
  mega: FakeMega;
  org: FakeArchiveOrg;
  out: FromWorker[];
  lockRequests: number;
  handle: ReturnType<typeof createWorkerCore>;
  start(options?: Partial<MegaStartOptions>, id?: number): Promise<AcquisitionResult>;
  progress(): AcquisitionProgress[];
}

function rig(o: {
  mega?: FakeMegaOptions;
  org?: Parameters<typeof fakeArchiveOrg>[1];
  mirror?: NonNullable<Parameters<typeof createWorkerCore>[0]['mega']>['mirror'];
  store?: RecordingStore;
  workerMega?: Partial<NonNullable<Parameters<typeof createWorkerCore>[0]['mega']>>;
  a?: SyntheticArchive;
} = {}): Rig {
  const a = o.a ?? cachedArchive();
  const store = o.store ?? new RecordingStore();
  const mega = fakeMega(a.cipher, o.mega);
  const out: FromWorker[] = [];
  const r = { lockRequests: 0 };
  const org = fakeArchiveOrg(a.plainZip, o.org);
  const locks: LockManagerLike = { request: async (_n, _o, cb) => { r.lockRequests++; return cb({}); } };
  const handle = createWorkerCore({
    openStore: async () => store, estimate: async () => null, locks, readState: async () => null, post: (m) => out.push(m),
    fetch: (url, init) => (url === ORG ? org.fetch(url, init) : mega.fetch(url, init)),
    mega: {
      archive: { ...a.config, archiveOrgUrl: ORG },
      resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
      progressIntervalMs: 10, retryDelayMs: 1, mirror: o.mirror, ...o.workerMega,
    },
  });
  const rg: Rig = {
    a, store, mega, org, out,
    get lockRequests() { return r.lockRequests; },
    handle,
    async start(options = {}, id = 1) {
      await drive(handle({ type: 'start-mega', id, options: { consent: true, rangeSize: RANGE, ...options }, storagePersisted: true }));
      const res = out.find((m) => m.type === 'result' && m.id === id);
      if (!res || res.type !== 'result') throw new Error('no result');
      return res.result as AcquisitionResult;
    },
    progress: () => out.filter((m): m is Extract<FromWorker, { type: 'progress' }> => m.type === 'progress').map((m) => m.progress),
  };
  return rg;
}

const startBg = (rg: Rig, options: Partial<MegaStartOptions> = {}, id = 1) => {
  const p = rg.handle({ type: 'start-mega', id, options: { consent: true, rangeSize: RANGE, ...options }, storagePersisted: true });
  return p;
};
const resultOf = (rg: Rig, id = 1) => (rg.out.find((m) => m.type === 'result' && m.id === id) as Extract<FromWorker, { type: 'result' }> | undefined)?.result as AcquisitionResult | undefined;

function expectFiles(rg: Rig) {
  for (const role of ['local', 'cell', 'portal'] as const) expect(sha256Hex(rg.store.get(dat(NAMES[role]))!), role).toBe(sha256Hex(rg.a.dats[role]));
}

describe('mirror fallback: on a mega fault', () => {
  it('moves to archive.org inside ONE lock request, finishes there, and never rewrites what mega finished', async () => {
    const a = cachedArchive();
    // As an earlier mega run left it: language and world files finished; the portal is what is left, and mega refuses it.
    const rg = rig({ a, store: seedStore(a, { done: ['local', 'cell'] }, RANGE), mega: { failWith: () => 509 } });
    rg.store.writes.length = 0;
    const r = await rg.start();
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    expect(rg.lockRequests).toBe(1);
    // mega saw the quota refusals; archive.org was asked exactly once for the file (no probe: this was a fault).
    expect(rg.mega.requests.some((q) => q.status === 509)).toBe(true);
    expect(rg.org.requests).toHaveLength(1);
    // Nothing of the finished files was touched, by either run.
    const touched = rg.store.writes.map((w) => w.path);
    expect(touched.some((p) => p.includes(NAMES.local) || p.includes(NAMES.cell))).toBe(false);
    expect(touched.some((p) => p === work(spoolNameFor(NAMES.portal)))).toBe(true);
    // Progress told the screen: first mega, then the archive run that fell back because of a fault.
    const prog = rg.progress();
    expect(prog.some((p) => p.mirror === 'mega')).toBe(true);
    expect(prog.some((p) => p.mirror === 'archive' && p.fellBack === 'fault')).toBe(true);
    expect(prog.at(-1)).toMatchObject({ status: 'complete', mirror: 'archive' });
    expect(rg.store.open_.size).toBe(0);
  });

  it('a fault in the middle of the portal keeps the ranges mega wrote and fills the rest from archive.org', async () => {
    const a = cachedArchive();
    const portalStart = a.dataStarts[NAMES.portal];
    const refuseAfter = portalStart + 6 * RANGE;
    const rg = rig({ a, store: seedStore(a, { done: ['local', 'cell'] }, RANGE), mega: { failWith: (start) => (start >= refuseAfter ? 509 : null) } });
    // One range at a time, so each range mega wrote is whole and recorded before the refusal (with six in flight a refusal
    // can land between a range's write and its flush, and that range is then rightly written again).
    const r = await rg.start({ concurrency: 1 });
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    // No portal range was written twice, whichever mirror wrote it.
    const seen = new Set<number>();
    for (const w of rg.store.writesTo(work(spoolNameFor(NAMES.portal)))) {
      expect(seen.has(w.at), `portal range at ${w.at} written twice`).toBe(false);
      seen.add(w.at);
    }
  });

  it('a fault in the middle of the portal at the default concurrency (six in flight) still finishes on archive.org', async () => {
    const a = cachedArchive();
    const refuseAfter = a.dataStarts[NAMES.portal] + 6 * RANGE;
    const rg = rig({ a, store: seedStore(a, { done: ['local', 'cell'] }, RANGE), mega: { failWith: (start) => (start >= refuseAfter ? 509 : null) } });
    const r = await rg.start();
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    expect(rg.org.requests).toHaveLength(1);
    expect(rg.progress().some((p) => p.mirror === 'archive' && p.fellBack === 'fault')).toBe(true);
    // Which ranges mega finished before the refusal depends on how six requests interleave, so exact write counts are not
    // pinned; the bound that always holds is that only a range being flushed when the refusal landed (at most one per
    // request in flight) is written again by archive.org.
    const writes = rg.store.writesTo(work(spoolNameFor(NAMES.portal)));
    expect(writes.length - new Set(writes.map((w) => w.at)).size).toBeLessThanOrEqual(6);
  });

  it('does not switch for a failure that is not mega\'s (a full disk)', async () => {
    const rg = rig();
    rg.store.hooks = { failWrite: (path) => (path.endsWith('.deflate') ? new DOMException('full', 'QuotaExceededError') : null) };
    const r = await rg.start();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Ran out of storage space/);
    expect(r.mirrorFault).toBeUndefined();
    expect(rg.org.requests).toHaveLength(0);
  });

  it('does not switch when the player cancels during the mega run', async () => {
    const rg = rig({ mega: { chunkDelayMs: () => 3, chunk: 4096 } });
    const p = startBg(rg);
    await until(() => rg.mega.served > 0, 'mega to serve a byte');
    await rg.handle({ type: 'cancel', id: 2, discard: false });
    await drive(p);
    const r = resultOf(rg)!;
    expect(r.status).toBe('cancelled');
    expect(rg.org.requests).toHaveLength(0);
    expect(rg.lockRequests).toBe(1);
  });

  it('does not switch when the run ended with storage handles possibly held (handlesHeld): the worker is spent', async () => {
    // A spool whose close never answers: the bounded cleanup gives up on it and marks the run handlesHeld.
    class StuckStore extends RecordingStore {
      async open(dir: readonly string[], name: string): Promise<StoredFile> {
        const f = await super.open(dir, name);
        return name.endsWith('.deflate') ? { ...f, close: () => new Promise<void>(() => {}) } : f;
      }
    }
    const rg = rig({ store: new StuckStore(), mega: { failWith: () => 509 }, workerMega: { cleanupTimeoutMs: 20 } });
    const r = await rg.start();
    expect(r.ok).toBe(false);
    expect(r.mirrorFault).toBe(true);
    expect(r.handlesHeld).toBe(true);
    expect(rg.org.requests).toHaveLength(0);
  });

  it('both mirrors failing: one player message, both reasons kept', async () => {
    const rg = rig({ mega: { failWith: () => 509 }, org: { status: () => 403 } });
    const r = await rg.start();
    expect(r.ok).toBe(false);
    expect(r.error).toBe(MIRROR_COPY.bothMirrorsFailed);
    expect(r.mirrorErrors?.mega).toMatch(/quota/);
    expect(r.mirrorErrors?.archive).toMatch(/archive\.org answered HTTP 403/);
    expect(rg.org.requests).toHaveLength(1);
    expect(rg.lockRequests).toBe(1);
  });

  it('autoSwitch false reports the mega fault as it is', async () => {
    const rg = rig({ mega: { failWith: () => 509 } });
    const r = await rg.start({ autoSwitch: false });
    expect(r.ok).toBe(false);
    expect(r.mirrorFault).toBe(true);
    expect(r.mirror).toBe('mega');
    expect(rg.org.requests).toHaveLength(0);
  });
});

describe('mirror fallback: the player picks a mirror', () => {
  it('archive: archive.org only, mega is never asked', async () => {
    const rg = rig();
    const r = await rg.start({ mirror: 'archive' });
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    expect(rg.mega.requests).toHaveLength(0);
    expect(rg.org.requests).toHaveLength(1);
    expect(rg.progress().every((p) => p.fellBack === undefined)).toBe(true);
  });

  it('mega after archive.org continues the archive run\'s spools and still falls back on a fault', async () => {
    const rg = rig({ mega: { failWith: () => 509 }, org: { stallAfterBytes: (n) => (n === 0 ? 700_000 : null) }, workerMega: { stallTimeoutMs: 10_000 } });
    // First a partial archive run (cancelled while stalled), then mega explicitly.
    const p = startBg(rg, { mirror: 'archive' }, 1);
    // It stalls after 700 kB; wait until it has written something to a spool, then cancel.
    await until(() => rg.store.writes.some((w) => w.path.endsWith('.deflate')) && rg.org.pulled[0] >= 700_000, 'the archive run to reach its stall');
    await rg.handle({ type: 'cancel', id: 2, discard: false });
    await drive(p);
    expect(rg.store.writes.some((w) => w.path.endsWith('.deflate'))).toBe(true);
    const before = rg.store.writes.length;
    const r = await rg.start({ mirror: 'mega' }, 3);
    // mega is refused (509), so the explicit-mega run falls back to archive.org and finishes the job.
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    expect(rg.store.writes.length).toBeGreaterThan(before);
  });
});

describe('mirror fallback: slow mega', () => {
  const FAST = { nominalBps: 2_000_000, warmupMs: 100, windowMs: 300, checkEveryMs: 100, slowChecks: 3 };
  // Six ranges in flight at 4 KiB per 40 ms is about 600 KB/s, under half of FAST's nominal rate.
  const SLOW_MEGA: FakeMegaOptions = { chunk: 4096, chunkDelayMs: () => 40 };

  it('a mega that is far slower than archive.org is left for it, end to end, in one lock request', async () => {
    const rg = rig({ mega: SLOW_MEGA, mirror: { policy: FAST, probeMs: 300, probeBytes: 1_000_000 } });
    const r = await rg.start();
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    expect(rg.lockRequests).toBe(1);
    // One probe (it is abandoned at its byte limit) and one stream, both to archive.org.
    expect(rg.org.requests).toHaveLength(2);
    const prog = rg.progress();
    expect(prog.some((p) => p.probing === true)).toBe(true);
    expect(prog.some((p) => p.mirror === 'archive' && p.fellBack === 'slow')).toBe(true);
    // mega stopped for good (that it was HELD while the probe ran is pinned by the probe-hold test below).
    const servedAtEnd = rg.mega.served;
    await tick(100);
    expect(rg.mega.served).toBe(servedAtEnd);
  });

  it('a slow mega does not switch when the player limited the download (concurrency below the default)', async () => {
    const rg = rig({ mega: { chunk: 4096, chunkDelayMs: () => 8 }, mirror: { policy: FAST, probeMs: 300, probeBytes: 1_000_000 } });
    const r = await rg.start({ concurrency: 2 });
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('mega');
    expect(rg.org.requests).toHaveLength(0);
  });

  it('a slow mega does not switch when the player chose mega', async () => {
    const rg = rig({ mega: { chunk: 4096, chunkDelayMs: () => 20 }, mirror: { policy: FAST, probeMs: 300, probeBytes: 1_000_000 } });
    const r = await rg.start({ mirror: 'mega' });
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('mega');
    expect(rg.org.requests).toHaveLength(0);
  });

  it('a probe that finds archive.org no faster leaves mega running, and probes only once', async () => {
    const rg = rig({ mega: SLOW_MEGA, org: { chunkDelayMs: () => 60, maxChunk: 4096 }, mirror: { policy: FAST, probeMs: 250, probeBytes: 1_000_000 } });
    const r = await rg.start();
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('mega');
    expect(rg.org.requests).toHaveLength(1);
    expectFiles(rg);
  });
});

describe('mirror fallback: during the probe', () => {
  const FAST = { nominalBps: 2_000_000, warmupMs: 100, windowMs: 300, checkEveryMs: 100, slowChecks: 3 };
  const SLOW_MEGA: FakeMegaOptions = { chunk: 4096, chunkDelayMs: () => 40 };

  it('mega is held while archive.org is measured: its served bytes do not advance beyond what was already in flight', async () => {
    // archive.org is slower than mega here, so the probe runs its whole 400 ms and mega carries on afterwards.
    const rg = rig({ mega: SLOW_MEGA, org: { chunkDelayMs: () => 30, maxChunk: 4096 }, mirror: { policy: FAST, probeMs: 400, probeBytes: 10_000_000 } });
    const p = startBg(rg);
    await until(() => rg.progress().some((q) => q.probing === true), 'the probe to start');
    const atStart = rg.mega.served;
    await until(() => rg.progress().at(-1)?.probing !== true, 'the probe to end');
    const atEnd = rg.mega.served;
    // Six reads in flight can each deliver a chunk or two after the hold; unheld, mega moves about 600 kB/s, so 400 ms is ~240 kB.
    expect(atEnd - atStart).toBeLessThan(60_000);
    await drive(p);
    expect(resultOf(rg)!.ok).toBe(true);
    expect(resultOf(rg)!.mirror).toBe('mega');
  });

  it('a cancel during the probe ends the job: no switch, one archive.org GET (the probe) and its body cancelled', async () => {
    const rg = rig({ mega: SLOW_MEGA, org: { chunkDelayMs: () => 30, maxChunk: 4096 }, mirror: { policy: FAST, probeMs: 5000, probeBytes: 10_000_000 } });
    const p = startBg(rg);
    await until(() => rg.progress().some((q) => q.probing === true), 'the probe to start');
    await rg.handle({ type: 'cancel', id: 2, discard: false });
    await drive(p);
    expect(resultOf(rg)!.status).toBe('cancelled');
    expect(rg.org.requests).toHaveLength(1);
    expect(rg.org.cancelledAt[0]).not.toBeNull();
    expect(rg.lockRequests).toBe(1);
    expect(rg.store.open_.size).toBe(0);
  });

  it('a probe still measuring when mega ends on its own is cut off, and the archive run starts at once', async () => {
    // Request 3 (the first range request after the three header reads) is answered 509 after 2.5 s, which is while the probe (started after ~1 s, allowed 20 s) is running.
    // Only the probe's own request is slow; the stream that follows is fast.
    const rg = rig({
      mega: { chunk: 4096, chunkDelayMs: () => 40, failWith: (_s, _e, n) => (n === 3 ? 509 : null), headerDelayMs: (n) => (n === 3 ? 2500 : 0) },
      org: { chunkDelayMs: (n) => (n === 0 ? 30 : 0), maxChunk: 4096 },
      mirror: { policy: FAST, probeMs: 20_000, probeBytes: 10_000_000 },
    });
    const r = await rg.start();
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.mirror).toBe('archive');
    expectFiles(rg);
    expect(rg.org.requests).toHaveLength(2);
    expect(rg.org.cancelledAt[0]).not.toBeNull();
    // The probe reads about 70 kB/s here: left to run its 20 s it would read over a megabyte; cut when mega ended (about 1.5 s
    // after it began) it read a fraction of that.
    expect(rg.org.pulled[0]).toBeLessThan(250_000);
    expect(rg.progress().some((q) => q.mirror === 'archive' && q.fellBack === 'fault')).toBe(true);
  });

  it('a mega run that ends in a storage failure is not turned into a switch by a slow-switch flag that raced it', async () => {
    // The switch flag is set by the policy just before it aborts mega; if mega is failing for its own reasons at that
    // instant (a full disk), that failure is what ends the job. The flag is set directly here because the instant is not reachable
    // from outside.
    const a = cachedArchive();
    const store = new RecordingStore();
    store.hooks = { failWrite: (path) => (path.endsWith('.deflate') ? new DOMException('full', 'QuotaExceededError') : null) };
    const mega = fakeMega(a.cipher);
    const org = fakeArchiveOrg(a.plainZip);
    const run = new MirrorRun({
      store, fetch: (url, init) => (url === ORG ? org.fetch(url, init) : mega.fetch(url, init)), gate: new PauseGate(),
      archive: { ...a.config, archiveOrgUrl: ORG }, resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
      progressIntervalMs: 10, retryDelayMs: 1,
    }, { consent: true, rangeSize: RANGE });
    (run as unknown as { switchReason: 'slow' | null }).switchReason = 'slow';
    const r = await run.run(new AbortController().signal, true);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Ran out of storage space/);
    expect(r.mirror).toBe('mega');
    expect(org.requests).toHaveLength(0);
  });
});

describe('mirror fallback: pause and throttle reach the active run', () => {
  it('a pause during an archive.org run stops its reads, a resume continues them', async () => {
    const rg = rig({ org: { chunkDelayMs: () => 1, maxChunk: 8192 } });
    const p = startBg(rg, { mirror: 'archive' });
    await until(() => rg.org.pulled[0] > 100_000, 'the archive run to be reading');
    await rg.handle({ type: 'pause' });
    await tick(40); // reads already in flight settle
    const frozen = rg.org.pulled[0];
    await tick(100);
    expect(rg.org.pulled[0] - frozen).toBeLessThanOrEqual(8192);
    expect(rg.progress().at(-1)?.status).toBe('paused');
    await rg.handle({ type: 'resume' });
    await drive(p);
    expect(resultOf(rg)!.ok).toBe(true);
    expectFiles(rg);
  });

  it('a pause made during the mega run is still in force when the archive.org run takes over', async () => {
    // Six mega requests are in flight with their answers delayed; the player pauses; the answers arrive as 509 while paused,
    // so the mega run ends and the fallback run starts. It must start paused: no archive.org request until Resume.
    const rg = rig({ mega: { failWith: () => 509, headerDelayMs: () => 250 }, org: { chunkDelayMs: () => 1 } });
    const p = startBg(rg);
    await until(() => rg.mega.requests.length > 0, 'mega to receive its first request');
    await rg.handle({ type: 'pause' });
    // The fallback run has taken over (its progress says so) and holds still.
    await until(() => rg.progress().some((q) => q.mirror === 'archive' && q.fellBack === 'fault'), 'the archive run to report progress');
    await tick(60);
    expect(rg.org.requests).toHaveLength(0);
    expect(resultOf(rg)).toBeUndefined();
    expect(rg.progress().at(-1)).toMatchObject({ mirror: 'archive', status: 'paused' });
    await rg.handle({ type: 'resume' });
    await drive(p);
    expect(rg.org.requests).toHaveLength(1);
    expect(resultOf(rg)!.ok).toBe(true);
    expect(resultOf(rg)!.mirror).toBe('archive');
    expectFiles(rg);
  });

  it('a throttle message slows an archive.org run that is already reading', async () => {
    const rg = rig({ org: { chunkDelayMs: () => 1, maxChunk: 8192 } });
    const p = startBg(rg, { mirror: 'archive' });
    await until(() => rg.org.pulled[0] > 50_000, 'the archive run to be reading');
    await rg.handle({ type: 'throttle', throttle: { maxBytesPerSecond: 100_000 } });
    await tick(60); // the burst the limiter allows settles
    const from = rg.org.pulled[0];
    await tick(400);
    const gained = rg.org.pulled[0] - from;
    // 100 kB/s over 0.4 s is 40 kB; allow the burst and a chunk or two. Unthrottled, the same window moves megabytes.
    expect(gained).toBeLessThan(150_000);
    expect(resultOf(rg)).toBeUndefined();
    await rg.handle({ type: 'cancel', id: 2, discard: false });
    await drive(p);
    expect(resultOf(rg)!.status).toBe('cancelled');
  });
});
