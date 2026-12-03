/**
 * DreamWeave game files: a cancel always ends a mega download run, and a run with no cancel always ends on its own.
 *
 * Each probe makes one awaited operation hang forever (a storage call that never settles, a response body that
 * ignores the abort, a mega API call that never answers), cancels, and checks that run() settles in bounded time
 * with the right status. Stage report (2026-12-03): the download stalled at 11% and "Cancel download" did nothing.
 */
import { describe, expect, it } from 'vitest';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { JOURNAL_FILE_NAME, OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { parseDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { StateKeeper } from '../packages/renderer/src/dreamweave/files/stateKeeper.js';
import { AdjustableSemaphore, Notifier, PauseGate, RateLimiter, boundedSettle, untilAborted } from '../packages/renderer/src/dreamweave/files/throttle.js';
import type { StoredFile } from '../packages/renderer/src/dreamweave/files/store.js';
import type { AcquisitionResult, CommandResult } from '../packages/renderer/src/dreamweave/files/types.js';
import { WORKER_SPENT_MESSAGE, createWorkerCore } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import { MemoryStore, fakeMega, sha256Hex, syntheticArchive, type FakeMega, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;
/** How long a probe waits for run() before calling it hung. Every fix settles well inside it. */
const BOUND_MS = 2000;
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');

type HangPoint =
  | 'spool-open' | 'spool-size' | 'spool-write' | 'spool-flush' | 'spool-read' | 'spool-close'
  | 'output-open' | 'output-write' | 'output-close' | 'remove' | 'journal-write' | 'state-save';

/**
 * A MemoryStore whose chosen operations are held from their `from`-th call on (1-based, per point): a held call waits
 * until release() (never, unless a test releases it) and then does the real work, as a slow disk that answers late.
 */
class HangStore extends MemoryStore {
  readonly hit: HangPoint[] = [];
  private counts = new Map<HangPoint, number>();
  private readonly points: readonly HangPoint[];
  release!: () => void;
  private readonly gate = new Promise<void>((r) => { this.release = r; });
  constructor(points: HangPoint | readonly HangPoint[], private readonly from = 1, private readonly onHang: () => void = () => {}, private readonly until = Infinity) {
    super();
    this.points = typeof points === 'string' ? [points] : points;
  }

  private hangs(p: HangPoint): boolean {
    if (!this.points.includes(p)) return false;
    const n = (this.counts.get(p) ?? 0) + 1;
    this.counts.set(p, n);
    if (n < this.from || n > this.until) return false;
    this.hit.push(p);
    this.onHang();
    return true;
  }

  /** `op` now, or after release() when point `p` is held. */
  private held<T>(p: HangPoint, when: boolean, op: () => Promise<T>): Promise<T> {
    return when && this.hangs(p) ? this.gate.then(op) : op();
  }

  override async open(dir: readonly string[], name: string): Promise<StoredFile> {
    const spool = dir.join('/') === OPFS_WORK_DIR.join('/') && name.endsWith(spoolNameFor(''));
    const output = dir.join('/') === OPFS_DATS_DIR.join('/') && name !== STATE_FILE_NAME;
    const f = await this.held('spool-open', spool, () => this.held('output-open', output, () => super.open(dir, name)));
    return {
      getSize: () => this.held('spool-size', spool, () => f.getSize()),
      read: (dst, at) => this.held('spool-read', spool, () => f.read(dst, at)),
      write: (src, at) => this.held('spool-write', spool, () => this.held('output-write', output, () => f.write(src, at))),
      truncate: (n) => f.truncate(n),
      flush: () => this.held('spool-flush', spool, () => f.flush()),
      close: () => this.held('spool-close', spool, () => this.held('output-close', output, () => f.close())),
    };
  }

  override remove(dir: readonly string[], name: string): Promise<void> {
    return this.held('remove', true, () => super.remove(dir, name));
  }

  override writeText(dir: readonly string[], name: string, text: string): Promise<void> {
    return this.held('state-save', name === STATE_FILE_NAME, () => this.held('journal-write', name === JOURNAL_FILE_NAME, () => super.writeText(dir, name, text)));
  }
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1)); };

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
    // Prepare: the spool open, a stale spool's remove, the first state save's journal write.
    ['spool-open', 1, RANGE],
    ['remove', 1, RANGE],
    ['journal-write', 1, RANGE],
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
    // The close never finished, so the handle may still be held: the result says so (the page drops the worker).
    expect((r as AcquisitionResult).handlesHeld).toBe(true);
  });

  it('an output sink abort that never settles (after its write hung) is bounded and reported as handlesHeld', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    const store = new HangStore(['output-write', 'output-close'], 1, () => setTimeout(() => kill.abort(), 20));
    const r = await within(new MegaDownload(deps(a, store, fakeMega(a.cipher).fetch), { consent: true, rangeSize: RANGE }).run(kill.signal));
    expect(store.hit).toContain('output-close');
    expect(r).not.toBe('hung');
    expect((r as AcquisitionResult).status).toBe('cancelled');
    expect((r as AcquisitionResult).handlesHeld).toBe(true);
  });

  it('a spool open abandoned by the cancel that answers later is closed (no handle left open)', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    const store = new HangStore('spool-open', 2, () => setTimeout(() => kill.abort(), 20));
    const r = await within(new MegaDownload(deps(a, store, fakeMega(a.cipher).fetch), { consent: true, rangeSize: RANGE }).run(kill.signal));
    expect((r as AcquisitionResult).status).toBe('cancelled');
    store.release();
    await settle();
    expect([...store.open_]).toEqual([]);
  });

  it('a spool kept by a prepare that resumes after the backstop returned is closed by the late cleanup', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    // getSize is not raced: the run-wide backstop returns, then prepare resumes and keeps the spool it opened.
    const store = new HangStore('spool-size', 2, () => setTimeout(() => kill.abort(), 20));
    const r = await within(new MegaDownload(deps(a, store, fakeMega(a.cipher).fetch, { abortGraceMs: 100 }), { consent: true, rangeSize: RANGE }).run(kill.signal));
    expect((r as AcquisitionResult).status).toBe('cancelled');
    expect((r as AcquisitionResult).handlesHeld).toBe(true);
    expect(store.open_.size).toBeGreaterThan(0);
    store.release();
    await settle();
    expect([...store.open_]).toEqual([]);
  });

  it('run() retires its state keeper: a save abandoned at the cancel writes no state.json once it lets go', async () => {
    const a = syntheticArchive();
    const kill = new AbortController();
    // The journal write is the first step of a save, so holding it holds the whole save (and every save queued behind
    // it, including run()'s final bounded one). A state.json write already handed to the store could not be recalled.
    const store = new HangStore('journal-write', 4, () => setTimeout(() => kill.abort(), 20));
    const r = await within(new MegaDownload(deps(a, store, fakeMega(a.cipher, { chunk: 16384 }).fetch), { consent: true, rangeSize: RANGE }).run(kill.signal));
    expect((r as AcquisitionResult).status).toBe('cancelled');
    expect((r as AcquisitionResult).handlesHeld).toBe(true);
    const before = store.committed(dat(STATE_FILE_NAME));
    let lateWrites = 0;
    store.hooks.beforeWriteText = (path) => { if (path === dat(STATE_FILE_NAME)) lateWrites++; };
    store.release();
    await settle();
    expect(lateWrites).toBe(0);
    expect(store.committed(dat(STATE_FILE_NAME))).toBe(before);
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

  it('a retired keeper whose journal write lets go late does not write state.json over a later keeper\'s', async () => {
    const a = syntheticArchive();
    // Only the first journal write is held (a slow disk); every later one goes straight through.
    const store = new HangStore('journal-write', 1, () => {}, 1);
    const first = await StateKeeper.load(store, a.config.pins);
    const slow = first.save();
    while (store.hit.length === 0) await new Promise((r) => setTimeout(r, 1));
    first.retire();
    // The next run's keeper saves while the first one's journal write is still held.
    const second = await StateKeeper.load(store, a.config.pins);
    second.state.storagePersisted = true;
    await second.save();
    const after = new TextDecoder().decode(store.committed(dat(STATE_FILE_NAME))!);
    expect(after).toMatch(/"storagePersisted": true/);
    store.release();
    await expect(slow).rejects.toMatchObject({ name: 'AbortError' });
    await settle();
    expect(new TextDecoder().decode(store.committed(dat(STATE_FILE_NAME))!)).toBe(after);
  });

  it('a save still queued when its keeper is retired never runs, and later saves reject', async () => {
    const a = syntheticArchive();
    const store = new HangStore('journal-write', 1, () => {}, 1);
    const keeper = await StateKeeper.load(store, a.config.pins);
    const slow = keeper.save();
    while (store.hit.length === 0) await new Promise((r) => setTimeout(r, 1));
    const queued = keeper.save();
    keeper.retire();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    await expect(keeper.save()).rejects.toMatchObject({ name: 'AbortError' });
    store.release();
    await slow.catch(() => {});
    await settle();
    expect(store.committed(dat(STATE_FILE_NAME))).toBeUndefined();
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
    // Nothing timed out: no handle is held.
    expect((r as AcquisitionResult).handlesHeld).toBeUndefined();
  });

  it('a pause mid-resolve that outlasts resolveTimeoutMs does not count as a stall', async () => {
    const a = syntheticArchive();
    const gate = new PauseGate();
    let calls = 0;
    const r = await within(new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher).fetch, {
      gate, resolveTimeoutMs: 100, maxAttempts: 1,
      resolveTarget: async () => {
        calls++;
        gate.pause();
        setTimeout(() => gate.resume(), 400);
        await new Promise((res) => setTimeout(res, 300));
        return { url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length };
      },
    }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal), 5000);
    expect((r as AcquisitionResult).error).toBeUndefined();
    expect((r as AcquisitionResult).ok).toBe(true);
    expect(calls).toBe(1);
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
    expect(await boundedSettle(new Promise(() => {}), 20)).toBe('timeout');
    expect(await boundedSettle(Promise.resolve(1), 20)).toBe('done');
    expect(await boundedSettle(Promise.reject(new Error('x')), 20)).toBe('failed');
  });
});

describe('worker core: a job that may still hold a handle', () => {
  function core(a: SyntheticArchive, store: MemoryStore, mega: FakeMega) {
    const posted: FromWorker[] = [];
    const handle = createWorkerCore({
      openStore: async () => store, fetch: mega.fetch, estimate: async () => null, locks: null,
      readState: async () => null, post: (m) => posted.push(m),
      mega: {
        archive: a.config, resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
        progressIntervalMs: 0, retryDelayMs: 1, cleanupTimeoutMs: 50, abortGraceMs: 60_000,
      },
    });
    const reply = (id: number) => posted.find((m) => m.type !== 'progress' && m.id === id) as Extract<FromWorker, { id: number }> | undefined;
    return { handle, posted, reply };
  }
  const start = (id: number): ToWorker => ({ type: 'start-mega', id, options: { consent: true, rangeSize: RANGE }, storagePersisted: null });

  /** A mega job cancelled mid-download whose spool close never settles; `discard` sends the cancel with discard. */
  async function spentRun(discard: boolean) {
    const a = syntheticArchive();
    const store = new HangStore('spool-close');
    let c!: ReturnType<typeof core>;
    let sent = false;
    const mega = fakeMega(a.cipher, { chunk: 16384, onServed: (n) => { if (n > 200_000 && !sent) { sent = true; void c.handle({ type: 'cancel', id: 2, discard }); } } });
    c = core(a, store, mega);
    expect(await within(c.handle(start(1)))).not.toBe('hung');
    await settle();
    return { a, store, mega, ...c };
  }

  it('the mega job result carries handlesHeld', async () => {
    const { reply } = await spentRun(false);
    const r = reply(1);
    expect(r?.type).toBe('result');
    expect((r as { result: AcquisitionResult }).result).toMatchObject({ status: 'cancelled', handlesHeld: true });
  });

  it('a cancel with discard sent during that job carries handlesHeld, is refused as busy, and deletes nothing', async () => {
    const { reply, store } = await spentRun(true);
    expect((reply(1) as { result: AcquisitionResult }).result.handlesHeld).toBe(true);
    const r = reply(2);
    expect(r?.type).toBe('command');
    expect((r as { result: CommandResult }).result).toMatchObject({ ok: false, busy: true, handlesHeld: true, error: WORKER_SPENT_MESSAGE });
    expect(store.get(dat(STATE_FILE_NAME))).toBeDefined();
  });

  it('after it, every job, sweep and discard in that worker is refused as busy with handlesHeld, and nothing is fetched', async () => {
    const { handle, reply, mega } = await spentRun(false);
    const requests = mega.requests.length;
    await handle(start(3));
    await handle({ type: 'import-local', id: 4, files: [], storagePersisted: null });
    await handle({ type: 'sweep', id: 5 });
    await handle({ type: 'remove-browser-copy', id: 6 });
    await handle({ type: 'cancel', id: 7, discard: true });
    for (const id of [3, 4, 5, 6, 7]) {
      expect((reply(id) as { result: { busy?: true; handlesHeld?: true; error?: string } }).result, `reply ${id}`).toMatchObject({ busy: true, handlesHeld: true, error: WORKER_SPENT_MESSAGE });
    }
    expect(mega.requests.length).toBe(requests);
  });

  it('control: a cancelled job that released everything leaves the worker usable', async () => {
    const a = syntheticArchive();
    let c!: ReturnType<typeof core>;
    let sent = false;
    const mega = fakeMega(a.cipher, { chunk: 16384, onServed: (n) => { if (n > 200_000 && !sent) { sent = true; void c.handle({ type: 'cancel', id: 2, discard: false }); } } });
    c = core(a, new MemoryStore(), mega);
    await c.handle(start(1));
    expect((c.reply(1) as { result: AcquisitionResult }).result.handlesHeld).toBeUndefined();
    await c.handle({ type: 'sweep', id: 3 });
    expect((c.reply(3) as { result: CommandResult }).result.ok).toBe(true);
  });
});
