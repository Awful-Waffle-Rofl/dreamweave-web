/**
 * Download the three end-of-retail DATs from the community archive on mega,
 * straight from the player's browser (no DreamWeave server in the data path).
 *
 * Pipeline per entry (pins.ts ARCHIVE_ENTRIES, in download order):
 *
 *   ranged GET (bounded window: `concurrency` ranges of `rangeSize` in flight)
 *     -> AES-128-CTR decrypt, counter seeked to the range's archive offset
 *     -> write into the entry's SPOOL file at the entry-relative offset, flush
 *     -> record the range in state.json
 *   inflater (concurrently, one entry at a time, in order):
 *     contiguous spool prefix -> DecompressionStream('deflate-raw')
 *     -> incremental SHA-256 -> write dreamweave/dats/v1/<name>
 *   end of entry: SHA-256 must equal the pin, else the file and spool are deleted.
 *
 * Resume design: the spool holds the entry's decrypted COMPRESSED bytes, so a
 * restart re-downloads only ranges that were not flushed (at most
 * `concurrency` x `rangeSize`, 48 MiB with the defaults) and re-inflates the
 * interrupted entry from its local spool (CPU and disk only, no network).
 * Deflate state cannot be checkpointed through DecompressionStream, which is
 * why the compressed bytes are kept instead. Cost: extra disk while an entry
 * is in progress (its compressed size; peak about 1.68 GB at the end of
 * portal, vs 1.28 GB finished), and every spool is deleted once its file
 * verifies.
 *
 * Integrity: the whole-archive SHA-256 in pins.ts can NOT be checked, because
 * only three entries' byte ranges are ever fetched (never the whole file, and
 * never acclient.exe). Each written DAT is checked against its own pin instead,
 * which covers decryption, range assembly and inflation end to end.
 */
import { MEGA_ARCHIVE, ARCHIVE_ENTRIES, DAT_PINS, DEFAULT_CONCURRENCY, DEFAULT_RANGE_SIZE, OPFS_DATS_DIR, OPFS_WORK_DIR, spoolNameFor, type ArchiveEntryPin } from './pins.js';
import { MegaDecryptor, deriveMegaKeyFromFragment } from './megaCrypto.js';
import { resolveMegaDownload, type FetchFn, type MegaDownloadTarget } from './megaApi.js';
import { assertAllowedRange, contiguousBytes, doneBytes, planEntryRanges, type PlannedRange } from './rangePlan.js';
import { checkLocalHeaderAgainstPin, localHeaderLength, parseLocalHeader } from './zipLocalHeader.js';
import { inflateRaw } from './inflate.js';
import { Sha256 } from './sha256.js';
import { matchesPin, type DatFileStateV1, type MegaResumeV1, type PinTable } from './state.js';
import { StateKeeper } from './stateKeeper.js';
import type { GameFileStore, StoredFile } from './store.js';
import { checkStorage, type StorageEstimateLike } from './storageCheck.js';
import { AbortedError, AdjustableSemaphore, Notifier, PauseGate, RateLimiter, abortableSleep } from './throttle.js';
import type { AcquisitionProgress, AcquisitionResult, AcquisitionStatus, FilePhase, FileProgress, MegaStartOptions, ThrottleOptions } from './types.js';

/** The archive being fetched. Production uses the pins; tests inject a synthetic archive. */
export interface ArchiveConfig {
  /** base64url 32-byte mega node key. */
  key: string;
  /** First archive byte never to request. */
  forbiddenFromOffset: number;
  entries: readonly ArchiveEntryPin[];
  pins: PinTable;
}

export const PINNED_ARCHIVE: ArchiveConfig = {
  key: MEGA_ARCHIVE.key,
  forbiddenFromOffset: MEGA_ARCHIVE.forbiddenFromOffset,
  entries: ARCHIVE_ENTRIES,
  pins: DAT_PINS,
};

export interface MegaDownloadDeps {
  store: GameFileStore;
  fetch: FetchFn;
  archive?: ArchiveConfig;
  /** Default: the mega `g` API call (megaApi.ts). */
  resolveTarget?: (signal: AbortSignal) => Promise<MegaDownloadTarget>;
  estimate?: () => Promise<StorageEstimateLike | null>;
  subtle?: SubtleCrypto;
  now?: () => number;
  onProgress?: (p: AcquisitionProgress) => void;
  /** Progress cadence; 0 disables the timer (a final report is still sent). */
  progressIntervalMs?: number;
  /** Base retry backoff for a failed range. */
  retryDelayMs?: number;
  maxAttempts?: number;
  /** Shared pause gate (the worker pauses it even before the job object exists). */
  gate?: PauseGate;
}

/** An error retrying cannot fix (the archive changed, quota, a hash mismatch). */
export class FatalDownloadError extends Error {
  constructor(message: string) { super(message); this.name = 'FatalDownloadError'; }
}

const HEADER_PROBE_BYTES = 1024;
const INFLATE_CHUNK = 4 * 1024 * 1024;
const RATE_WINDOW_MS = 5000;

interface Work {
  pin: ArchiveEntryPin;
  file: DatFileStateV1;
  resume: MegaResumeV1;
  done: Set<number>;
  spool: StoredFile | null;
  phase: FilePhase;
  inflight: number;
  written: number;
  error?: string;
}

const isAbort = (e: unknown) => (e as { name?: string })?.name === 'AbortError';

export class MegaDownload {
  private readonly gate: PauseGate;
  private readonly limiter: RateLimiter;
  private readonly sem: AdjustableSemaphore;
  private readonly rangeSize: number;
  private readonly archive: ArchiveConfig;
  private readonly now: () => number;
  private readonly arrivals = new Notifier();
  private status: AcquisitionStatus = 'idle';
  private works: Work[] = [];
  private skipped: FileProgress[] = [];
  private networkBytes = 0;
  private resumedBytes = 0;
  private samples: Array<[number, number]> = [];
  private target: Promise<MegaDownloadTarget> | null = null;
  private keeper: StateKeeper | null = null;
  private rootError: unknown = null;

  constructor(private readonly deps: MegaDownloadDeps, opts: MegaStartOptions) {
    if (opts?.consent !== true) throw new Error('the download needs the player\'s consent first');
    this.archive = deps.archive ?? PINNED_ARCHIVE;
    this.gate = deps.gate ?? new PauseGate();
    this.now = deps.now ?? (() => performance.now());
    this.rangeSize = opts.rangeSize ?? DEFAULT_RANGE_SIZE;
    this.sem = new AdjustableSemaphore(opts.concurrency ?? DEFAULT_CONCURRENCY);
    this.limiter = new RateLimiter(opts.maxBytesPerSecond ?? null, this.now);
  }

  pause(): void {
    this.gate.pause();
    if (this.status === 'downloading') this.setStatus('paused');
  }

  resume(): void {
    this.gate.resume();
    if (this.status === 'paused') this.setStatus('downloading');
  }

  setThrottle(t: ThrottleOptions): void {
    if (t.concurrency !== undefined) this.sem.setLimit(t.concurrency);
    if (t.maxBytesPerSecond !== undefined) this.limiter.setRate(t.maxBytesPerSecond);
  }

  private setStatus(s: AcquisitionStatus): void {
    this.status = s;
    this.emit();
  }

  /** Run to completion, failure or abort. Never rejects; the result says what happened. */
  async run(signal: AbortSignal, storagePersisted?: boolean | null): Promise<AcquisitionResult> {
    const ctl = new AbortController();
    const onOuterAbort = () => ctl.abort();
    signal.addEventListener('abort', onOuterAbort, { once: true });
    if (signal.aborted) ctl.abort();
    const timer = this.deps.progressIntervalMs === 0 ? null : setInterval(() => this.emit(), this.deps.progressIntervalMs ?? 250);
    try {
      this.setStatus('checking');
      await this.prepare(storagePersisted);
      if (this.works.length === 0) {
        this.setStatus('complete');
        return this.result(true);
      }
      ctl.signal.throwIfAborted?.();
      const decryptor = await MegaDecryptor.create(deriveMegaKeyFromFragment(this.archive.key), this.deps.subtle);
      await this.readHeaders(decryptor, ctl);
      this.setStatus(this.gate.paused ? 'paused' : 'downloading');
      const fail = (e: unknown) => { if (!isAbort(e) && !this.rootError) this.rootError = e; ctl.abort(); };
      await Promise.all([
        this.download(decryptor, ctl).catch((e) => { fail(e); }),
        this.inflateAll(ctl).catch((e) => { fail(e); }),
      ]);
      if (this.rootError) throw this.rootError;
      if (ctl.signal.aborted) throw new AbortedError();
      this.setStatus('complete');
      return this.result(true);
    } catch (e) {
      const err = this.rootError ?? e;
      if (isAbort(err) && signal.aborted) {
        this.status = 'cancelled';
        return this.result(false, 'The download was stopped. It will continue from where it left off next time.');
      }
      this.status = 'error';
      return this.result(false, (err as Error)?.message ?? String(err));
    } finally {
      if (timer) clearInterval(timer);
      signal.removeEventListener('abort', onOuterAbort);
      for (const w of this.works) {
        if (w.spool) { await w.spool.close().catch(() => {}); w.spool = null; }
      }
      await this.keeper?.save().catch(() => {});
      this.emit();
    }
  }

  private result(ok: boolean, error?: string): AcquisitionResult {
    return { ok, status: this.status, error, perFile: this.perFile(), state: this.keeper?.state ?? null };
  }

  /** Load state, decide what is left, restore resume progress, check free space. */
  private async prepare(storagePersisted: boolean | null | undefined): Promise<void> {
    const { store } = this.deps;
    const keeper = this.keeper = await StateKeeper.load(store, this.archive.pins);
    const state = keeper.state;
    if (storagePersisted !== undefined) state.storagePersisted = storagePersisted;
    let presentBytes = 0;
    let needBytes = 0;
    for (const pin of this.archive.entries) {
      const prev = state.files[pin.role];
      if (prev?.complete && (await store.size(OPFS_DATS_DIR, pin.name)) === prev.size) {
        this.skipped.push({ role: pin.role, name: pin.name, phase: 'skipped', bytesDone: pin.compressedSize, bytesTotal: pin.compressedSize, written: prev.size, writtenTotal: prev.size });
        if (prev.source === 'mega') this.resumedBytes += pin.compressedSize;
        continue;
      }
      const spoolName = spoolNameFor(pin.name);
      let resume = prev?.source === 'mega' && prev.resume && prev.resume.compressedSize === pin.compressedSize && prev.resume.rangeSize === this.rangeSize
        ? prev.resume : null;
      if (!resume) {
        await store.remove(OPFS_WORK_DIR, spoolName);
        resume = { kind: 'mega', dataStart: null, compressedSize: pin.compressedSize, rangeSize: this.rangeSize, rangesDone: [] };
      }
      const spool = await store.open(OPFS_WORK_DIR, spoolName);
      const spoolSize = await spool.getSize();
      // A range only counts if its bytes are really in the spool (OPFS can be cleared under us).
      const done = new Set(resume.rangesDone.filter((i) => Math.min(pin.compressedSize, (i + 1) * this.rangeSize) <= spoolSize));
      resume.rangesDone = [...done].sort((a, b) => a - b);
      const file: DatFileStateV1 = { name: pin.name, size: pin.uncompressedSize, sha256: null, pinned: false, source: 'mega', complete: false, resume, error: null };
      state.files[pin.role] = file;
      const work: Work = { pin, file, resume, done, spool, phase: 'pending', inflight: 0, written: 0 };
      this.works.push(work);
      this.resumedBytes += doneBytes(done, pin.compressedSize, this.rangeSize);
      presentBytes += spoolSize + ((await store.size(OPFS_DATS_DIR, pin.name)) ?? 0);
      needBytes += pin.compressedSize + pin.uncompressedSize;
    }
    if (this.works.length > 0 && this.deps.estimate) {
      const check = checkStorage(await this.deps.estimate(), needBytes - presentBytes);
      if (!check.ok) throw new FatalDownloadError(check.error);
    }
    await keeper.save();
  }

  private getTarget(signal: AbortSignal): Promise<MegaDownloadTarget> {
    if (!this.target) {
      const resolve = this.deps.resolveTarget ?? ((s: AbortSignal) => resolveMegaDownload(this.deps.fetch, s));
      const t = resolve(signal);
      this.target = t;
      t.catch(() => { if (this.target === t) this.target = null; });
    }
    return this.target;
  }

  /**
   * GET archive bytes [start, end) with retries. `onBytes` sees every body
   * chunk as it arrives (negative to take back bytes of a failed attempt).
   */
  private async fetchBytes(start: number, end: number, signal: AbortSignal, onBytes: (n: number) => void): Promise<Uint8Array> {
    assertAllowedRange(start, end, this.archive.forbiddenFromOffset);
    const len = end - start;
    const maxAttempts = this.deps.maxAttempts ?? 6;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await abortableSleep(Math.min(30_000, (this.deps.retryDelayMs ?? 1000) * 2 ** (attempt - 1)), signal);
      await this.gate.wait(signal);
      let got = 0;
      try {
        const target = await this.getTarget(signal);
        const res = await this.deps.fetch(target.url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal });
        if (res.status === 509) {
          await res.body?.cancel().catch(() => {});
          throw new FatalDownloadError('Mega\'s download quota for this connection is used up. Try again in a few hours.');
        }
        if (res.status === 200) {
          await res.body?.cancel().catch(() => {});
          throw new FatalDownloadError('Mega ignored the byte-range request, so the download cannot continue safely.');
        }
        if (res.status !== 206 || !res.body) {
          await res.body?.cancel().catch(() => {});
          if (res.status === 403 || res.status === 404 || res.status === 410) {
            if (this.target) { const t = this.target; void t.then(() => { if (this.target === t) this.target = null; }); }
          }
          throw new Error(`mega storage answered HTTP ${res.status}`);
        }
        const buf = new Uint8Array(len);
        const reader = res.body.getReader();
        try {
          for (;;) {
            await this.gate.wait(signal);
            const { done, value } = await reader.read();
            if (done) break;
            if (got + value.length > len) throw new Error('mega sent more bytes than requested');
            buf.set(value, got);
            got += value.length;
            this.networkBytes += value.length;
            onBytes(value.length);
            await this.limiter.take(value.length, signal);
          }
        } finally {
          reader.releaseLock?.();
        }
        if (got !== len) throw new Error(`mega sent ${got} of ${len} bytes`);
        return buf;
      } catch (e) {
        onBytes(-got);
        if (isAbort(e) || signal.aborted) throw signal.aborted ? new AbortedError() : e;
        if (e instanceof FatalDownloadError) throw e;
        lastErr = e;
      }
    }
    throw new FatalDownloadError(`The download kept failing (${(lastErr as Error)?.message ?? lastErr}). Check the connection and try again.`);
  }

  /** Fetch and check each entry's zip local header; it decides where the compressed data starts. */
  private async readHeaders(dec: MegaDecryptor, ctl: AbortController): Promise<void> {
    await Promise.all(this.works.filter((w) => w.resume.dataStart === null).map(async (w) => {
      const start = w.pin.localOffset;
      let want = Math.min(HEADER_PROBE_BYTES, this.archive.forbiddenFromOffset - start);
      for (;;) {
        const plain = await dec.decryptAt(await this.fetchBytes(start, start + want, ctl.signal, () => {}), start);
        const need = localHeaderLength(plain);
        if (need !== null && need > plain.length) { want = need; continue; }
        let header;
        try {
          header = parseLocalHeader(plain);
          checkLocalHeaderAgainstPin(header, w.pin);
        } catch (e) {
          throw new FatalDownloadError((e as Error).message);
        }
        const dataStart = start + header.dataOffset;
        assertAllowedRange(dataStart, dataStart + w.pin.compressedSize, this.archive.forbiddenFromOffset);
        w.resume.dataStart = dataStart;
        return;
      }
    }));
    await this.keeper!.save();
  }

  private async download(dec: MegaDecryptor, ctl: AbortController): Promise<void> {
    const signal = ctl.signal;
    const queue: Array<{ w: Work; r: PlannedRange }> = [];
    for (const w of this.works) {
      for (const r of planEntryRanges(w.resume.dataStart!, w.pin.compressedSize, this.rangeSize, w.done, this.archive.forbiddenFromOffset)) queue.push({ w, r });
    }
    const tasks = new Set<Promise<void>>();
    let failure: unknown = null;
    for (const item of queue) {
      await this.gate.wait(signal);
      await this.sem.acquire(signal);
      if (failure || signal.aborted) { this.sem.release(); break; }
      const t: Promise<void> = this.fetchRange(dec, item.w, item.r, signal)
        .catch((e) => { failure ??= e; ctl.abort(); })
        .finally(() => { this.sem.release(); tasks.delete(t); });
      tasks.add(t);
    }
    await Promise.all([...tasks]);
    if (failure) throw failure;
    if (signal.aborted) throw new AbortedError();
  }

  private async fetchRange(dec: MegaDecryptor, w: Work, r: PlannedRange, signal: AbortSignal): Promise<void> {
    if (w.phase === 'pending') w.phase = 'downloading';
    let mine = 0;
    try {
      const cipher = await this.fetchBytes(r.start, r.end, signal, (n) => { mine += n; w.inflight += n; });
      const plain = await dec.decryptAt(cipher, r.start);
      if (!w.spool) throw new AbortedError();
      await w.spool.write(plain, r.spoolOffset);
      await w.spool.flush();
      // Only after the bytes are flushed does the range count as done.
      w.done.add(r.index);
      w.resume.rangesDone = [...w.done].sort((a, b) => a - b);
      w.inflight -= mine;
      mine = 0;
      this.arrivals.notify();
      await this.keeper!.save();
    } finally {
      w.inflight -= mine;
    }
  }

  private async inflateAll(ctl: AbortController): Promise<void> {
    for (const w of this.works) await this.inflateEntry(w, ctl.signal);
  }

  private async inflateEntry(w: Work, signal: AbortSignal): Promise<void> {
    const { store } = this.deps;
    const csize = w.pin.compressedSize;
    const out = await store.open(OPFS_DATS_DIR, w.pin.name);
    let outOpen = true;
    const closeOut = async () => { if (outOpen) { outOpen = false; await out.close().catch(() => {}); } };
    const hasher = new Sha256();
    let pos = 0;
    w.written = 0;
    try {
      await out.truncate(0);
      await inflateRaw({
        expectedSize: w.pin.uncompressedSize,
        readCompressed: async () => {
          if (pos >= csize) return null;
          let avail = contiguousBytes(w.done, csize, this.rangeSize) - pos;
          while (avail <= 0) {
            await this.arrivals.wait(signal);
            avail = contiguousBytes(w.done, csize, this.rangeSize) - pos;
          }
          await this.gate.wait(signal);
          if (!w.spool) throw new AbortedError();
          if (w.phase !== 'error') w.phase = w.done.size * this.rangeSize >= csize ? 'inflating' : 'downloading';
          const n = Math.min(avail, INFLATE_CHUNK);
          const buf = new Uint8Array(n);
          const got = await w.spool.read(buf, pos);
          if (got !== n) throw new Error(`the partial download is unreadable (read ${got} of ${n} bytes)`);
          pos += n;
          return buf;
        },
        onOutput: async (chunk) => {
          hasher.update(chunk);
          await out.write(chunk, w.written);
          w.written += chunk.length;
        },
      });
      await out.flush();
      await closeOut();
    } catch (e) {
      await closeOut();
      if (isAbort(e) || signal.aborted) throw isAbort(e) ? e : new AbortedError();
      await this.failEntry(w, null, `${w.pin.name} could not be unpacked: ${(e as Error).message}. It was deleted; try again.`);
    }
    const sha = hasher.digestHex();
    if (!matchesPin(w.pin.role, w.written, sha, this.archive.pins)) {
      await this.failEntry(w, sha, `${w.pin.name} from the community archive does not match the expected file (SHA-256 ${sha}), so it was deleted. Try again; if it happens again the archive has changed.`);
    }
    Object.assign(w.file, { sha256: sha, pinned: true, complete: true, resume: null, error: null });
    w.phase = 'done';
    await this.keeper!.save();
    if (w.spool) { await w.spool.close().catch(() => {}); w.spool = null; }
    await store.remove(OPFS_WORK_DIR, spoolNameFor(w.pin.name));
    this.emit();
  }

  /** Delete a bad file and its spool, record why, and stop the run. */
  private async failEntry(w: Work, sha: string | null, message: string): Promise<never> {
    const { store } = this.deps;
    w.phase = 'error';
    w.error = message;
    if (w.spool) { await w.spool.close().catch(() => {}); w.spool = null; }
    await store.remove(OPFS_DATS_DIR, w.pin.name).catch(() => {});
    await store.remove(OPFS_WORK_DIR, spoolNameFor(w.pin.name)).catch(() => {});
    Object.assign(w.file, { sha256: sha, pinned: false, complete: false, resume: null, error: message });
    w.done.clear();
    await this.keeper!.save();
    throw new FatalDownloadError(message);
  }

  private perFile(): FileProgress[] {
    const fromWork = this.works.map((w): FileProgress => ({
      role: w.pin.role, name: w.pin.name, phase: w.phase,
      bytesDone: Math.min(w.pin.compressedSize, doneBytes(w.done, w.pin.compressedSize, this.rangeSize) + Math.max(0, w.inflight)),
      bytesTotal: w.pin.compressedSize, written: w.written, writtenTotal: w.pin.uncompressedSize,
      ...(w.error ? { error: w.error } : {}),
    }));
    const order: string[] = this.archive.entries.map((e) => e.role);
    return [...this.skipped, ...fromWork].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
  }

  progress(): AcquisitionProgress {
    const perFile = this.perFile();
    const bytesDone = perFile.reduce((n, f) => n + f.bytesDone, 0);
    const bytesTotal = perFile.reduce((n, f) => n + f.bytesTotal, 0);
    const t = this.now();
    this.samples.push([t, this.networkBytes]);
    while (this.samples.length > 2 && t - this.samples[0][0] > RATE_WINDOW_MS) this.samples.shift();
    const [t0, b0] = this.samples[0];
    const rateBps = t - t0 > 0 && this.status === 'downloading' ? ((this.networkBytes - b0) / (t - t0)) * 1000 : 0;
    const remaining = bytesTotal - bytesDone;
    return {
      source: 'mega', status: this.status, bytesDone, bytesTotal, perFile, rateBps,
      etaSeconds: remaining === 0 ? 0 : rateBps > 0 ? remaining / rateBps : null,
      networkBytes: this.networkBytes, resumedBytes: this.resumedBytes,
    };
  }

  private emit(): void {
    try { this.deps.onProgress?.(this.progress()); } catch { /* a listener's bug must not stop the download */ }
  }
}

/**
 * Throw away unfinished work (cancel with discard): every spool, every file
 * not marked complete, and their state records. Complete files are kept.
 */
export async function discardPartialDownloads(store: GameFileStore, archive: ArchiveConfig = PINNED_ARCHIVE): Promise<void> {
  const keeper = await StateKeeper.load(store, archive.pins);
  for (const pin of archive.entries) {
    await store.remove(OPFS_WORK_DIR, spoolNameFor(pin.name));
    const f = keeper.state.files[pin.role];
    if (f && !f.complete) {
      await store.remove(OPFS_DATS_DIR, pin.name);
      delete keeper.state.files[pin.role];
    }
  }
  await keeper.save();
}
