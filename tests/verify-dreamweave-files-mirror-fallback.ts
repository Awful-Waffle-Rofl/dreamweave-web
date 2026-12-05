/**
 * DreamWeave game files: the mirror fallback as the worker runs it (files/mirrorFallback.ts behind createWorkerCore):
 * mega first, archive.org when mega stops working or is much slower, all inside ONE job and ONE Web Lock request.
 *
 * Mega is the synthetic archive behind fakeMega (ranged GETs); archive.org is the same bytes behind fakeArchiveOrg
 * (one full GET). The worker gets one fetch that tells them apart by URL.
 */
import { describe, expect, it } from 'vitest';
import { createWorkerCore, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { MIRROR_COPY } from '../packages/renderer/src/dreamweave/files/mirrorCopy.js';
import type { FromWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress, AcquisitionResult, MegaStartOptions } from '../packages/renderer/src/dreamweave/files/types.js';
import type { StoredFile } from '../packages/renderer/src/dreamweave/files/store.js';
import {
  RecordingStore, fakeArchiveOrg, fakeMega, seedStore, sha256Hex, syntheticArchive,
  type FakeArchiveOrg, type FakeMega, type FakeMegaOptions, type SyntheticArchive,
} from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;
const ORG = 'https://archive.test/cors/ac-updates/ac-updates.zip';
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const work = (name: string) => [...OPFS_WORK_DIR, name].join('/');
const NAMES = { local: 'client_local_English.dat', cell: 'client_cell_1.dat', portal: 'client_portal.dat' } as const;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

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
  const a = o.a ?? syntheticArchive();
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
      await handle({ type: 'start-mega', id, options: { consent: true, rangeSize: RANGE, ...options }, storagePersisted: true });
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
    const a = syntheticArchive();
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
    const a = syntheticArchive();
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
    await tick(50);
    await rg.handle({ type: 'cancel', id: 2, discard: false });
    await p;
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
    await tick(80);
    await rg.handle({ type: 'cancel', id: 2, discard: false });
    await p;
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
    // mega was held while the probe ran: no mega byte was served during it is not measurable here, but mega stopped for good.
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

describe('mirror fallback: pause and throttle reach the active run', () => {
  it('a pause during an archive.org run stops its reads, a resume continues them', async () => {
    const rg = rig({ org: { chunkDelayMs: () => 1, maxChunk: 8192 } });
    const p = startBg(rg, { mirror: 'archive' });
    await tick(40);
    await rg.handle({ type: 'pause' });
    await tick(40);
    const frozen = rg.org.pulled[0];
    await tick(100);
    expect(rg.org.pulled[0] - frozen).toBeLessThanOrEqual(8192);
    expect(rg.progress().at(-1)?.status).toBe('paused');
    await rg.handle({ type: 'resume' });
    await p;
    expect(resultOf(rg)!.ok).toBe(true);
    expectFiles(rg);
  });

  it('a pause made during the mega run is still in force when the archive.org run takes over', async () => {
    // mega refuses the first request after a pause; the fallback run must start paused.
    const rg = rig({ mega: { failWith: (_s, _e, n) => (n >= 3 ? 509 : null), headerDelayMs: () => 5 }, org: { chunkDelayMs: () => 1 } });
    const p = startBg(rg);
    await tick(1);
    await rg.handle({ type: 'pause' });
    await tick(150);
    // paused before any mega byte moved, so nothing was fetched and nothing fell back yet
    expect(rg.org.requests).toHaveLength(0);
    await rg.handle({ type: 'resume' });
    await p;
    expect(resultOf(rg)!.ok).toBe(true);
    expect(resultOf(rg)!.mirror).toBe('archive');
  });
});
