/**
 * DreamWeave game files: a cancel always ends a mega download run, and a run with no cancel always ends on its own.
 *
 * Each probe makes one awaited operation hang forever (a storage call that never settles, a response body that
 * ignores the abort, a mega API call that never answers), cancels, and checks that run() settles in bounded time
 * with the right status. Stage report (2026-12-03): the download stalled at 11% and "Cancel download" did nothing.
 */
import { describe, expect, it } from 'vitest';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { parseDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { StateKeeper } from '../packages/renderer/src/dreamweave/files/stateKeeper.js';
import { AdjustableSemaphore, Notifier, PauseGate, RateLimiter, boundedSettle, untilAborted } from '../packages/renderer/src/dreamweave/files/throttle.js';
import type { StoredFile } from '../packages/renderer/src/dreamweave/files/store.js';
import type { AcquisitionResult } from '../packages/renderer/src/dreamweave/files/types.js';
import { MemoryStore, fakeMega, sha256Hex, syntheticArchive, type FakeMega, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;
/** How long a probe waits for run() before calling it hung. Every fix settles well inside it. */
const BOUND_MS = 2000;
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');

type HangPoint = 'spool-write' | 'spool-flush' | 'spool-read' | 'spool-close' | 'output-write' | 'output-open' | 'state-save';

/** A MemoryStore whose chosen operation never settles from its `from`-th call on (1-based, per point). */
class HangStore extends MemoryStore {
  readonly hit: HangPoint[] = [];
  private counts = new Map<HangPoint, number>();
  constructor(private readonly point: HangPoint, private readonly from = 1, private readonly onHang: () => void = () => {}) { super(); }

  private hangs(p: HangPoint): boolean {
    if (p !== this.point) return false;
    const n = (this.counts.get(p) ?? 0) + 1;
    this.counts.set(p, n);
    if (n < this.from) return false;
    this.hit.push(p);
    this.onHang();
    return true;
  }

  private never<T>(): Promise<T> { return new Promise<T>(() => {}); }

  override async open(dir: readonly string[], name: string): Promise<StoredFile> {
    const spool = dir === OPFS_WORK_DIR || dir.join('/') === OPFS_WORK_DIR.join('/') ? name.endsWith(spoolNameFor('')) : false;
    const output = dir.join('/') === OPFS_DATS_DIR.join('/') && name !== STATE_FILE_NAME;
    if (output && this.hangs('output-open')) return this.never();
    const f = await super.open(dir, name);
    return {
      getSize: () => f.getSize(),
      read: (dst, at) => (spool && this.hangs('spool-read') ? this.never() : f.read(dst, at)),
      write: (src, at) => ((spool && this.hangs('spool-write')) || (output && this.hangs('output-write')) ? this.never() : f.write(src, at)),
      truncate: (n) => f.truncate(n),
      flush: () => (spool && this.hangs('spool-flush') ? this.never() : f.flush()),
      close: () => (spool && this.hangs('spool-close') ? this.never() : f.close()),
    };
  }

  override async writeText(dir: readonly string[], name: string, text: string): Promise<void> {
    if (name === STATE_FILE_NAME && this.hangs('state-save')) return this.never();
    return super.writeText(dir, name, text);
  }
}

function deps(a: SyntheticArchive, store: MemoryStore, fetch: MegaDownloadDeps['fetch'], extra: Partial<MegaDownloadDeps> = {}): MegaDownloadDeps {
  return {
    store, fetch, archive: a.config,
    resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
    progressIntervalMs: 0, retryDelayMs: 1,
    // Short cleanup bounds; the run-wide backstop is effectively off so each per-point fix is tested on its own.
    cleanupTimeoutMs: 50, abortGraceMs: 60_000,
    ...extra,
  };
}

async function within<T>(p: Promise<T>, ms = BOUND_MS): Promise<T | 'hung'> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<'hung'>((r) => { t = setTimeout(() => r('hung'), ms); })]);
  } finally {
    clearTimeout(t);
  }
}

/** Every range state.json lists must be durably in its spool (the resume invariant), after any cancel. */
function expectStateHonest(a: SyntheticArchive, store: MemoryStore) {
  const bytes = store.committed(dat(STATE_FILE_NAME));
  if (!bytes) return;
  const parsed = parseDatState(new TextDecoder().decode(bytes), a.config.pins);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  for (const e of a.config.entries) {
    const f = parsed.state.files[e.role];
    if (!f?.resume) continue;
    const spool = store.committed([...OPFS_WORK_DIR, spoolNameFor(e.name)].join('/'));
    for (const i of f.resume.rangesDone) {
      const end = Math.min(e.compressedSize, (i + 1) * f.resume.rangeSize);
      expect(spool?.length ?? 0, `${e.name} range ${i} listed but not durable`).toBeGreaterThanOrEqual(end);
    }
    if (f.complete) expect(sha256Hex(store.committed(dat(e.name))!)).toBe(a.config.pins[e.role]!.sha256);
  }
}

describe('cancel while a storage call hangs: run() still ends, as cancelled', () => {
  // [point, the call that hangs, range size]. A 1 MiB range makes six ranges in all, so every range is in flight and
  // the range queue is empty when the hang comes (the end of a download). The 64 KiB cases hang mid-download, with
  // ranges still queued, as on stage (11%).
  const cases: Array<[HangPoint, number, number]> = [
    ['spool-write', 2, 1024 * 1024],
    ['spool-flush', 2, 1024 * 1024],
    ['state-save', 3, 1024 * 1024],
    ['state-save', 4, RANGE],
    ['spool-read', 1, RANGE],
    ['output-write', 1, RANGE],
  ];
  for (const [point, from, rangeSize] of cases) {
    it(`${point} never settles (${rangeSize / 1024} KiB ranges)`, async () => {
      const a = syntheticArchive();
      const kill = new AbortController();
      const store = new HangStore(point, from, () => setTimeout(() => kill.abort(), 20));
      const dl = new MegaDownload(deps(a, store, fakeMega(a.cipher, { chunk: 16384 }).fetch), { consent: true, rangeSize, concurrency: 6 });
      const r = await within(dl.run(kill.signal));
      expect(store.hit.length).toBeGreaterThan(0);
      expect(r).not.toBe('hung');
      expect((r as AcquisitionResult).ok).toBe(false);
      expect((r as AcquisitionResult).status).toBe('cancelled');
      expectStateHonest(a, store);
    });
  }

  it('spool close in the cleanup never settles', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    const store = new HangStore('spool-close');
    const mega = fakeMega(a.cipher, { chunk: 16384, onServed: (n) => { if (n > 200_000) kill.abort(); } });
    const r = await within(new MegaDownload(deps(a, store, mega.fetch), { consent: true, rangeSize: RANGE }).run(kill.signal));
    expect(store.hit.length).toBeGreaterThan(0);
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).status).toBe('cancelled');
  });

  it('a hang the per-point fixes do not cover (opening the output file) is cut off by the run-wide backstop', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    const store = new HangStore('output-open', 1, () => setTimeout(() => kill.abort(), 20));
    const r = await within(new MegaDownload(deps(a, store, fakeMega(a.cipher).fetch, { abortGraceMs: 100 }), { consent: true, rangeSize: RANGE }).run(kill.signal));
    expect(store.hit).toContain('output-open');
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).status).toBe('cancelled');
  });

  it('a state save abandoned by the cancel never writes over a later run\'s state.json', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const writes: string[] = [];
    const real = store.writeText.bind(store);
    let held = false;
    store.writeText = async (dir, name, text) => {
      // The first journal write stalls until released (a slow disk), then completes.
      if (name !== STATE_FILE_NAME && !held) { held = true; await gate; }
      writes.push(name);
      return real(dir, name, text);
    };
    const keeper = await StateKeeper.load(store, a.config.pins);
    const slow = keeper.save();
    while (!held) await new Promise((r) => setTimeout(r, 1));
    keeper.state.storagePersisted = true;
    const queued = keeper.save();
    keeper.retire();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    release();
    await slow.catch(() => {});
    // The save that had started finishes (it cannot be recalled); the one still queued never runs.
    expect(writes.filter((n) => n === STATE_FILE_NAME).length).toBe(1);
  });
});

describe('the network ignores the abort: the attempt is still given up', () => {
  /** fakeMega, except request `n` answers with a body that never sends (after `first` chunks) and ignores every abort. */
  function deafBody(a: SyntheticArchive, n: number, first: number): FakeMega {
    const mega = fakeMega(a.cipher, { chunk: 16384 });
    const inner = mega.fetch;
    let reqs = 0;
    mega.fetch = async (url, init) => {
      if (init?.method === 'POST' || reqs++ !== n) return inner(url, init);
      const real = await inner(url, init);
      const src = real.body!.getReader();
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          if (sent++ >= first) return new Promise<void>(() => {});
          const { done, value } = await src.read();
          if (done) ctrl.close(); else ctrl.enqueue(value);
        },
        cancel() { return new Promise<void>(() => {}); },
      });
      return new Response(body, { status: 206 });
    };
    return mega;
  }

  for (const [label, first] of [['before the first byte', 0], ['mid-stream', 2]] as const) {
    it(`a body that stalls ${label} and ignores the abort is retried, and the run finishes`, async () => {
      const a = syntheticArchive();
      const store = new MemoryStore();
      const mega = deafBody(a, 4, first);
      const r = await within(new MegaDownload(deps(a, store, mega.fetch, { stallTimeoutMs: 100 }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal), 5000);
      expect(r).not.toBe('hung');
      expect((r as AcquisitionResult).error).toBeUndefined();
      expect((r as AcquisitionResult).ok).toBe(true);
    });
  }

  it('control: a body that ignores the abort does not hold up a cancel while ranges are still queued', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    const mega = deafBody(a, 4, 1);
    const store = new MemoryStore();
    const run = new MegaDownload(deps(a, store, mega.fetch), { consent: true, rangeSize: RANGE, concurrency: 1 }).run(kill.signal);
    while (mega.requests.length < 5) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    kill.abort();
    const r = await within(run);
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).status).toBe('cancelled');
  });

  it('a range request whose fetch never answers and ignores the abort is retried', async () => {
    const a = syntheticArchive();
    const mega = fakeMega(a.cipher);
    const inner = mega.fetch;
    let reqs = 0;
    const fetch: MegaDownloadDeps['fetch'] = (url, init) => (reqs++ === 4 ? new Promise<Response>(() => {}) : inner(url, init));
    const r = await within(new MegaDownload(deps(a, new MemoryStore(), fetch, { stallTimeoutMs: 100 }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal), 5000);
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).ok).toBe(true);
  });
});

describe('mega API resolve', () => {
  /** A resolve that never answers (it does honour its signal, as fetch does). */
  const silent = (calls: { n: number; aborted: number }) => (s: AbortSignal) => new Promise<never>((_, reject) => {
    calls.n++;
    s.addEventListener('abort', () => { calls.aborted++; reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });

  it('a resolve that never answers ends the run with an error on its own (no cancel), and each stuck call is aborted', async () => {
    const a = syntheticArchive();
    const calls = { n: 0, aborted: 0 };
    const r = await within(new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher).fetch, {
      resolveTarget: silent(calls), resolveTimeoutMs: 100, maxAttempts: 2,
    }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal), 5000);
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).ok).toBe(false);
    expect((r as AcquisitionResult).status).toBe('error');
    expect((r as AcquisitionResult).error).toMatch(/mega did not answer/);
    expect(calls.n).toBeGreaterThanOrEqual(2);
    expect(calls.aborted).toBe(calls.n);
  });

  it('a resolve that never answers and ignores its signal still ends the run with an error', async () => {
    const a = syntheticArchive();
    let n = 0;
    const r = await within(new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher).fetch, {
      resolveTarget: () => { n++; return new Promise<never>(() => {}); }, resolveTimeoutMs: 100, maxAttempts: 2,
    }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal), 5000);
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).status).toBe('error');
    expect((r as AcquisitionResult).error).toMatch(/mega did not answer/);
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it('control: a resolve that never answers is ended by a cancel (it honours the signal)', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    const calls = { n: 0, aborted: 0 };
    const run = new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher).fetch, { resolveTarget: silent(calls) }), { consent: true, rangeSize: RANGE }).run(kill.signal);
    while (calls.n === 0) await new Promise((r) => setTimeout(r, 5));
    kill.abort();
    const r = await within(run);
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).status).toBe('cancelled');
  });

  it('a slow resolve that answers in time is not cut off', async () => {
    const a = syntheticArchive();
    const r = await within(new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher).fetch, {
      resolveTarget: async () => { await new Promise((res) => setTimeout(res, 60)); return { url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }; },
      resolveTimeoutMs: 400,
    }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal), 5000);
    expect((r as AcquisitionResult).ok).toBe(true);
  });
});

describe('throttle waiters queued before the abort (controls: these already reject)', () => {
  const rejectsSoon = async (p: Promise<unknown>) => expect(await within(p.then(() => 'resolved', (e: Error) => e.name), 500)).toBe('AbortError');

  it('PauseGate, AdjustableSemaphore, Notifier and RateLimiter waiters reject on a later abort', async () => {
    const ctl = new AbortController();
    const gate = new PauseGate();
    gate.pause();
    const sem = new AdjustableSemaphore(1);
    await sem.acquire();
    const limiter = new RateLimiter(1000, () => 0);
    const waits = [gate.wait(ctl.signal), sem.acquire(ctl.signal), new Notifier().wait(ctl.signal), limiter.take(1_000_000, ctl.signal)];
    ctl.abort();
    for (const w of waits) await rejectsSoon(w);
  });

  it('untilAborted rejects a promise that never settles once the signal aborts; boundedSettle gives up after its bound', async () => {
    const ctl = new AbortController();
    const p = untilAborted(new Promise<number>(() => {}), ctl.signal);
    ctl.abort();
    await rejectsSoon(p);
    expect(await boundedSettle(new Promise(() => {}), 20)).toBe(false);
    expect(await boundedSettle(Promise.resolve(1), 20)).toBe(true);
    expect(await boundedSettle(Promise.reject(new Error('x')), 20)).toBe(false);
  });
});
