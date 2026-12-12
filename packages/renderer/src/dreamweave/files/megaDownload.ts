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
 *     -> incremental SHA-256 -> write the output target (outputTarget.ts):
 *        OPFS dreamweave/dats/v1/<name> (default), or <name> in a folder the player chose
 *   end of entry: SHA-256 must equal the pin, else the file and spool are deleted.
 *
 * Folder target (Mode B): spools stay in OPFS; only the finished file streams to the folder, and it is committed only
 * after its hash equals the pin (a mismatch aborts it, so nothing is left under its name). After each commit the
 * folder's sidecar records the file and its OPFS state.json entry is dropped (the file is not in OPFS); a file the
 * sidecar already vouches for (same size and lastModified) is skipped on the next start. While the run lasts the
 * sidecar carries an `inProgress` heartbeat. On success the folder is bound for boot (folderBinding.ts).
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
import { MEGA_ARCHIVE, ARCHIVE_ORG_MIRROR, ARCHIVE_ENTRIES, DAT_PINS, DEFAULT_CONCURRENCY, DEFAULT_RANGE_SIZE, OPFS_DATS_DIR, OPFS_WORK_DIR, spoolNameFor, type ArchiveEntryPin } from './pins.js';
import { MegaDecryptor, deriveMegaKeyFromFragment } from './megaCrypto.js';
import { resolveMegaDownload, type FetchFn, type MegaDownloadTarget } from './megaApi.js';
import { assertAllowedRange, contiguousBytes, doneBytes, planEntryRanges, rangeCount, type PlannedRange } from './rangePlan.js';
import { isFinalStreamError, streamArchiveOnce, type StreamWork } from './archiveStream.js';
import { checkLocalHeaderAgainstPin, localHeaderLength, parseLocalHeader } from './zipLocalHeader.js';
import { inflateRaw } from './inflate.js';
import { Sha256 } from './sha256.js';
import { matchesPin, type DatFileStateV1, type MegaResumeV1, type PinTable } from './state.js';
import { StateKeeper } from './stateKeeper.js';
import type { GameFileStore, StoredFile } from './store.js';
import { checkStorage, type StorageEstimateLike } from './storageCheck.js';
import { FatalDownloadError, MirrorError, guardWrite, isMegaPermanentError, isMirrorFault, isStorageWriteError, storageFailureMessage } from './errors.js';
import { AbortedError, AdjustableSemaphore, Notifier, PauseGate, RateLimiter, StallWatch, abortableSleep, boundedSettle, untilAborted, type SettleOutcome } from './throttle.js';
import type { AcquisitionProgress, AcquisitionResult, AcquisitionStatus, FilePhase, FileProgress, MegaStartOptions, ThrottleOptions } from './types.js';
import { FolderTargetError, isFolderTargetError, isStorageLocked } from './errors.js';
import { assertFolderWritable, folderOutputTarget, opfsOutputTarget, type FolderOutputTarget, type OutputSink, type OutputTarget } from './outputTarget.js';
import { SIDECAR_FILE_NAME, SIDECAR_HEARTBEAT_MS, type FolderBindingV1 } from './folderBinding.js';
import { FolderSession, type FolderFileSpec } from './folderSession.js';
import type { DatRole } from './pins.js';

export { FatalDownloadError };

/** The archive being fetched. Production uses the pins; tests inject a synthetic archive. */
export interface ArchiveConfig {
  /** base64url 32-byte mega node key. */
  key: string;
  /** First archive byte never to request. */
  forbiddenFromOffset: number;
  entries: readonly ArchiveEntryPin[];
  pins: PinTable;
  /** The archive.org zip's URL (default: pins.ts ARCHIVE_ORG_MIRROR.url). Tests point it at a fake. */
  archiveOrgUrl?: string;
  /** The whole zip's size, which the archive.org Content-Length must equal (default MEGA_ARCHIVE.size). */
  archiveSize?: number;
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
  /**
   * Where the bytes come from: 'mega' (ranged GETs, the default) or 'archive' (one stream from archive.org, cut at
   * forbiddenFromOffset; archiveStream.ts). Both fill the same spools and state.json, so a run of either continues the other's.
   */
  source?: 'mega' | 'archive';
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
  /** Abort and retry a range when no body bytes arrive for this long (not counted while paused). */
  stallTimeoutMs?: number;
  /** Folder target: wall-clock time for the sidecar and the binding (default Date.now). */
  wallNow?: () => number;
  /** Folder target: sidecar heartbeat period (default SIDECAR_HEARTBEAT_MS). */
  heartbeatMs?: number;
  /** Folder target: the page-stable owner id for the sidecar marker (FolderSessionDeps.owner). */
  owner?: string;
  /** Folder target: store the binding on success (default folderBinding.setFolderBinding). */
  saveBinding?: (b: FolderBindingV1) => Promise<void>;
  /** Folder target: the sample pins a committed file is checked against for the binding (default DAT_SAMPLE_PINS). */
  samplePins?: Readonly<Record<DatRole, string | null>>;
  /** Folder target: bytes buffered per createWritable write (default 4 MiB; tests use less). */
  folderWriteBatchBytes?: number;
  /** Give up a download-URL resolve (the mega API call) that has not answered for this long (not counted while paused). */
  resolveTimeoutMs?: number;
  /** After the run ends, how long each best-effort cleanup step (spool close, final state save, heartbeat end) may take. */
  cleanupTimeoutMs?: number;
  /** After an abort, how long the pipeline may take to unwind before run() stops waiting for it and returns. */
  abortGraceMs?: number;
}

const HEADER_PROBE_BYTES = 1024;
const DEFAULT_STALL_MS = 30_000;
const DEFAULT_RESOLVE_MS = 60_000;
/** The most connections one archive.org run opens, however much each one achieved. */
const ABSOLUTE_STREAM_ATTEMPTS = 20;
const DEFAULT_CLEANUP_MS = 3000;
const DEFAULT_ABORT_GRACE_MS = 10_000;
const INFLATE_CHUNK = 4 * 1024 * 1024;
const RATE_WINDOW_MS = 5000;
/** Fixed part of a zip local header; the name follows (the extra field is unknown until the header is read). */
const LOCAL_HEADER_ESTIMATE = 30;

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
  private readonly source: 'mega' | 'archive';
  /** Archive source: offset of the next byte of the current stream attempt (for the estimate). */
  private streamOffset = 0;
  private status: AcquisitionStatus = 'idle';
  private works: Work[] = [];
  private skipped: FileProgress[] = [];
  private networkBytes = 0;
  private resumedBytes = 0;
  private samples: Array<[number, number]> = [];
  private target: Promise<MegaDownloadTarget> | null = null;
  /** Aborts the resolve behind `target` (its signal is linked to the run's). */
  private targetCtl: AbortController | null = null;
  private keeper: StateKeeper | null = null;
  private rootError: unknown = null;
  private readonly output: OutputTarget;
  /** Set for a folder target only. */
  private readonly folder: FolderOutputTarget | null;
  /** Folder target: the sidecar, the checks, the heartbeat and the binding (folderSession.ts, shared with the move). */
  private readonly session: FolderSession | null;
  /** Folder target: replace unvouched game files already in the folder (MegaStartOptions.overwrite). */
  private readonly overwrite: boolean;
  /** Folder target: roles whose finished copy is in OPFS. The run leaves those copies and their records alone. */
  private readonly opfsHeld = new Set<DatRole>();
  /** A storage step was abandoned at its bound (or the backstop gave up): reported as AcquisitionResult.handlesHeld. */
  private handlesHeld = false;
  /** run() has returned: anything the pipeline opens or finishes later is cleaned up by the late cleanup. */
  private returned = false;

  constructor(private readonly deps: MegaDownloadDeps, opts: MegaStartOptions) {
    if (opts?.consent !== true) throw new Error('the download needs the player\'s consent first');
    this.archive = deps.archive ?? PINNED_ARCHIVE;
    this.source = deps.source ?? 'mega';
    this.gate = deps.gate ?? new PauseGate();
    this.now = deps.now ?? (() => performance.now());
    this.rangeSize = opts.rangeSize ?? DEFAULT_RANGE_SIZE;
    this.sem = new AdjustableSemaphore(opts.concurrency ?? DEFAULT_CONCURRENCY);
    this.limiter = new RateLimiter(opts.maxBytesPerSecond ?? null, this.now);
    this.overwrite = opts.overwrite === true;
    const t = opts.target;
    if (t !== undefined) {
      if (t?.kind !== 'folder' || !t.handle || typeof t.handle.getFileHandle !== 'function') throw new Error('the download target must be { kind: \'folder\', handle }');
      this.folder = folderOutputTarget(t.handle, deps.folderWriteBatchBytes);
      this.output = this.folder;
      this.session = new FolderSession(this.folder, { pins: this.archive.pins, wallNow: deps.wallNow, saveBinding: deps.saveBinding, samplePins: deps.samplePins, owner: deps.owner });
    } else {
      this.folder = null;
      this.session = null;
      this.output = opfsOutputTarget(deps.store);
    }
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
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let heartbeatStarted = false;
    // The pipeline proper. Its awaits on storage and the network watch the signal, but one that does not (a hung
    // browser call) must still not keep a cancel from ending the run: abortWins stops waiting after abortGraceMs.
    const body = async (): Promise<AcquisitionResult> => {
      this.setStatus('checking');
      if (this.folder) await assertFolderWritable(this.folder.handle);
      await this.prepare(storagePersisted, ctl.signal);
      if (this.session && this.works.length > 0) {
        heartbeatStarted = true;
        await this.session.startHeartbeat();
        // run() may already have returned (abortWins): never leave a heartbeat timer behind it.
        if (ctl.signal.aborted) throw new AbortedError();
        const session = this.session;
        heartbeat = setInterval(() => { void session.beat(); }, this.deps.heartbeatMs ?? SIDECAR_HEARTBEAT_MS);
      }
      if (this.works.length === 0) {
        if (this.session) await this.session.bind();
        this.setStatus('complete');
        return this.result(true);
      }
      ctl.signal.throwIfAborted?.();
      // The archive.org stream needs no key and no ranged header probes: it reads each entry's header as it passes.
      const decryptor = this.source === 'mega' ? await MegaDecryptor.create(deriveMegaKeyFromFragment(this.archive.key), this.deps.subtle) : null;
      if (decryptor) await this.readHeaders(decryptor, ctl);
      this.setStatus(this.gate.paused ? 'paused' : 'downloading');
      const fail = (e: unknown) => { if (!isAbort(e) && !this.rootError) this.rootError = e; ctl.abort(); };
      await Promise.all([
        (decryptor ? this.download(decryptor, ctl) : this.streamAll(ctl)).catch((e) => { fail(e); }),
        this.inflateAll(ctl).catch((e) => { fail(e); }),
      ]);
      if (this.rootError) throw this.rootError;
      if (ctl.signal.aborted) throw new AbortedError();
      if (this.session) await this.session.bind();
      this.setStatus('complete');
      return this.result(true);
    };
    const running = body();
    // Late cleanup: if the backstop returned before the pipeline unwound, close whatever it still opened once it
    // settles (a spool handle pushed by a prepare that resolved after run() returned).
    void running.then(() => {}, () => {}).then(() => { if (this.returned) this.closeLateSpools(); });
    let out!: AcquisitionResult;
    try {
      out = await this.abortWins(running, ctl.signal);
    } catch (e) {
      const err = this.rootError ?? e;
      if (isAbort(err) && signal.aborted) {
        this.status = 'cancelled';
        out = this.result(false, 'The download was stopped. It will continue from where it left off next time.');
      } else {
        this.status = 'error';
        out = this.result(false, (err as Error)?.message ?? String(err), isFolderTargetError(err) ? err.code : isStorageLocked(err) ? 'storage-locked' : undefined);
        // The mirror fallback acts on this (mirrorFallback.ts): mega's own failures, not the player's disk or a cancel.
        if (isMirrorFault(err)) out.mirrorFault = true;
      }
    } finally {
      if (timer) clearInterval(timer);
      if (heartbeat) clearInterval(heartbeat);
      signal.removeEventListener('abort', onOuterAbort);
      // Make sure nothing still running keeps going (abortWins may have returned before the pipeline unwound).
      ctl.abort();
      // Best effort and bounded: a storage call that never answers must not keep run() from returning. A step that
      // times out is simply not done (the spool handle stays with the browser, state.json keeps its last good save).
      const bound = this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS;
      for (const w of this.works) {
        const spool = w.spool;
        w.spool = null;
        if (spool) await this.cleanup(spool.close(), bound);
      }
      if (this.keeper) {
        await this.cleanup(this.keeper.save(), bound);
        // Saves queued behind a hung one never run later, over another run's state.json.
        this.keeper.retire();
      }
      if (heartbeatStarted) await this.cleanup(this.session!.endHeartbeat(), bound);
      this.returned = true;
      // A spool the pipeline opened while the cleanup above ran (the body settles on its own time).
      this.closeLateSpools();
      this.emit();
    }
    if (this.handlesHeld) out.handlesHeld = true;
    return out;
  }

  /** A bounded best-effort storage step; one still running at its bound marks the run handlesHeld. */
  private async cleanup(p: Promise<unknown>, bound: number = this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS): Promise<SettleOutcome> {
    const r = await boundedSettle(p, bound);
    if (r === 'timeout') this.handlesHeld = true;
    return r;
  }

  /** After run() returned: close any spool the pipeline opened or kept since (best effort, nobody waits). */
  private closeLateSpools(): void {
    for (const w of this.works) {
      const spool = w.spool;
      w.spool = null;
      if (spool) void spool.close().catch(() => {});
    }
  }

  /**
   * Settles as `p` does; but once `signal` aborts, waits at most abortGraceMs more for it and then rejects with
   * AbortedError, leaving `p` to finish (or hang) on its own. The backstop behind the per-await abort races.
   */
  private abortWins<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    const grace = this.deps.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
    return new Promise<T>((resolve, reject) => {
      let t: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => { t = setTimeout(() => { p.catch(() => {}); this.handlesHeld = true; reject(new AbortedError()); }, grace); };
      const done = () => { if (t) clearTimeout(t); signal.removeEventListener('abort', onAbort); };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      p.then((v) => { done(); resolve(v); }, (e) => { done(); reject(e); });
    });
  }

  private result(ok: boolean, error?: string, errorCode?: FolderTargetError['code'] | 'storage-locked'): AcquisitionResult {
    return { ok, status: this.status, error, perFile: this.perFile(), state: this.keeper?.state ?? null, mirror: this.source, ...(errorCode ? { errorCode } : {}) };
  }

  /** Load state, decide what is left, restore resume progress, check free space. */
  private async prepare(storagePersisted: boolean | null | undefined, signal: AbortSignal): Promise<void> {
    const { store } = this.deps;
    const keeper = this.keeper = await untilAborted(StateKeeper.load(store, this.archive.pins), signal);
    const state = keeper.state;
    // null is "not known yet": it never replaces an answer already saved in state.json.
    if (storagePersisted !== undefined && storagePersisted !== null) state.storagePersisted = storagePersisted;
    let presentBytes = 0;
    let needBytes = 0;
    if (this.folder) await this.prepareFolder(signal);
    for (const pin of this.archive.entries) {
      const prev = state.files[pin.role];
      if (this.session?.vouched.has(pin.role)) {
        this.skipped.push({ role: pin.role, name: pin.name, phase: 'skipped', bytesDone: pin.compressedSize, bytesTotal: pin.compressedSize, written: pin.uncompressedSize, writtenTotal: pin.uncompressedSize });
        this.resumedBytes += pin.compressedSize;
        // Left behind by a run that stopped between the sidecar write and dropping the OPFS record (a finished OPFS
        // copy's record is not ours to drop).
        if (prev && !this.opfsHeld.has(pin.role)) delete state.files[pin.role];
        await untilAborted(store.remove(OPFS_WORK_DIR, spoolNameFor(pin.name)).catch(() => {}), signal);
        continue;
      }
      if (!this.folder && prev?.complete && (await untilAborted(store.size(OPFS_DATS_DIR, pin.name), signal)) === prev.size) {
        this.skipped.push({ role: pin.role, name: pin.name, phase: 'skipped', bytesDone: pin.compressedSize, bytesTotal: pin.compressedSize, written: prev.size, writtenTotal: prev.size });
        if (prev.source === 'mega') this.resumedBytes += pin.compressedSize;
        // A spool left behind by a run that died between "complete" and the spool delete.
        await untilAborted(store.remove(OPFS_WORK_DIR, spoolNameFor(pin.name)).catch(() => {}), signal);
        continue;
      }
      const spoolName = spoolNameFor(pin.name);
      let resume = prev?.source === 'mega' && prev.resume && prev.resume.compressedSize === pin.compressedSize && prev.resume.rangeSize === this.rangeSize
        ? prev.resume : null;
      if (!resume) {
        await untilAborted(store.remove(OPFS_WORK_DIR, spoolName), signal);
        resume = { kind: 'mega', dataStart: null, compressedSize: pin.compressedSize, rangeSize: this.rangeSize, rangesDone: [] };
      }
      // A folder download never writes dreamweave/dats/v1: an OPFS file left by an unfinished OPFS run is junk.
      if (this.folder && prev && !prev.complete) await untilAborted(store.remove(OPFS_DATS_DIR, pin.name), signal);
      // A spool open abandoned by a cancel that answers later is closed at once (nobody else will).
      const spool = await untilAborted(store.open(OPFS_WORK_DIR, spoolName), signal, (late) => { void late.close().catch(() => {}); });
      const spoolSize = await spool.getSize();
      // A range only counts if its bytes are really in the spool (OPFS can be cleared under us).
      const done = new Set(resume.rangesDone.filter((i) => Math.min(pin.compressedSize, (i + 1) * this.rangeSize) <= spoolSize));
      resume.rangesDone = [...done].sort((a, b) => a - b);
      const file: DatFileStateV1 = { name: pin.name, size: pin.uncompressedSize, sha256: null, pinned: false, source: 'mega', complete: false, resume, error: null };
      // A role with a finished OPFS copy keeps that copy's record: this folder run's progress for it is not persisted
      // (an interrupted run downloads that one file again; prev.resume is null for a finished file, so it starts clean).
      if (!(this.folder && this.opfsHeld.has(pin.role))) state.files[pin.role] = file;
      const work: Work = { pin, file, resume, done, spool, phase: 'pending', inflight: 0, written: 0 };
      this.works.push(work);
      this.resumedBytes += doneBytes(done, pin.compressedSize, this.rangeSize);
      // Folder target: only the spool is in OPFS (the estimate is OPFS's; the folder's disk is not visible to it).
      presentBytes += spoolSize + (this.folder ? 0 : ((await store.size(OPFS_DATS_DIR, pin.name)) ?? 0));
      needBytes += pin.compressedSize + (this.folder ? 0 : pin.uncompressedSize);
    }
    if (this.works.length > 0 && this.deps.estimate) {
      const check = checkStorage(await this.deps.estimate(), needBytes - presentBytes);
      if (!check.ok) throw new FatalDownloadError(check.error);
    }
    await untilAborted(keeper.save(), signal);
  }

  /**
   * One resolve in flight, shared by every concurrent caller; cleared on failure so a later attempt asks again. Each
   * resolve has its own AbortController, linked to `signal`, so a stalled one can be aborted alone (dropTarget).
   */
  private getTarget(signal: AbortSignal): Promise<MegaDownloadTarget> {
    if (!this.target) {
      const resolve = this.deps.resolveTarget ?? ((s: AbortSignal) => resolveMegaDownload(this.deps.fetch, s));
      const c = new AbortController();
      const onOuter = () => c.abort();
      if (signal.aborted) c.abort(); else signal.addEventListener('abort', onOuter, { once: true });
      const t = resolve(c.signal);
      this.target = t;
      this.targetCtl = c;
      t.then(() => signal.removeEventListener('abort', onOuter), () => {
        signal.removeEventListener('abort', onOuter);
        if (this.target === t) { this.target = null; this.targetCtl = null; }
      });
    }
    return this.target;
  }

  /** Forget `t` (if it is still the current resolve) and abort it, so the next attempt asks mega again. */
  private dropTarget(t: Promise<MegaDownloadTarget>): void {
    if (this.target !== t) return;
    const c = this.targetCtl;
    this.target = null;
    this.targetCtl = null;
    c?.abort();
  }

  /**
   * GET archive bytes [start, end) with retries. `onBytes` sees every body
   * chunk as it arrives (negative to take back bytes of a failed attempt).
   *
   * Each attempt has its own AbortController, linked to `signal`, and a stall
   * watchdog: if no body bytes arrive for stallTimeoutMs the attempt is aborted
   * and retried. The watchdog is stopped while the download is paused. The download-URL resolve has a watchdog of
   * its own (resolveTimeoutMs): a mega API call that never answers is aborted and counts as a failed attempt.
   * Every await here gives way to the attempt's signal, even a fetch or a body read that ignores it.
   */
  private async fetchBytes(start: number, end: number, signal: AbortSignal, onBytes: (n: number) => void): Promise<Uint8Array> {
    assertAllowedRange(start, end, this.archive.forbiddenFromOffset);
    const len = end - start;
    const maxAttempts = this.deps.maxAttempts ?? 6;
    const stallMs = this.deps.stallTimeoutMs ?? DEFAULT_STALL_MS;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await abortableSleep(Math.min(30_000, (this.deps.retryDelayMs ?? 1000) * 2 ** (attempt - 1)), signal);
      await this.gate.wait(signal);
      let target: MegaDownloadTarget;
      const targetPromise = this.getTarget(signal);
      const resolveMs = this.deps.resolveTimeoutMs ?? DEFAULT_RESOLVE_MS;
      const resolveCtl = new AbortController();
      const onOuterResolve = () => resolveCtl.abort();
      signal.addEventListener('abort', onOuterResolve, { once: true });
      let resolveStalled = false;
      const resolveWatch = new StallWatch(this.gate, resolveMs, () => { resolveStalled = true; this.dropTarget(targetPromise); resolveCtl.abort(); });
      try {
        resolveWatch.start();
        target = await untilAborted(targetPromise, resolveCtl.signal);
      } catch (e) {
        // A permanent mega answer (link removed, archive changed...) stops at once with mega's own text.
        if (signal.aborted) throw new AbortedError();
        if (isMegaPermanentError(e)) throw e;
        lastErr = resolveStalled ? new Error(`mega did not answer for ${Math.round(resolveMs / 1000)} s`) : e;
        continue;
      } finally {
        resolveWatch.stop();
        signal.removeEventListener('abort', onOuterResolve);
      }
      const attemptCtl = new AbortController();
      const onOuter = () => attemptCtl.abort();
      signal.addEventListener('abort', onOuter, { once: true });
      let stalled = false;
      const watch = new StallWatch(this.gate, stallMs, () => { stalled = true; attemptCtl.abort(); });
      let got = 0;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        watch.start();
        // A fetch that ignores its signal is let go (a late response's body is cancelled).
        const res = await untilAborted(this.deps.fetch(target.url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal: attemptCtl.signal }), attemptCtl.signal,
          (late) => { void late.body?.cancel().catch(() => {}); });
        if (res.status === 509) {
          if (res.body) await boundedSettle(res.body.cancel(), this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS);
          throw new MirrorError('Mega\'s download quota for this connection is used up. Try again in a few hours.');
        }
        if (res.status === 200) {
          if (res.body) await boundedSettle(res.body.cancel(), this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS);
          throw new MirrorError('Mega ignored the byte-range request, so the download cannot continue safely.');
        }
        if (res.status !== 206 || !res.body) {
          if (res.body) await boundedSettle(res.body.cancel(), this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS);
          // The temporary URL may have expired: resolve a fresh one next attempt.
          // Only if no other attempt has already replaced the URL this one used.
          if ((res.status === 403 || res.status === 404 || res.status === 410) && this.target === targetPromise) this.target = null;
          throw new Error(`mega storage answered HTTP ${res.status}`);
        }
        const buf = new Uint8Array(len);
        reader = res.body.getReader();
        for (;;) {
          await this.gate.wait(signal);
          // Raced against the attempt: a body that ignores the abort must not outlive the stall watchdog or a cancel.
          const { done, value } = await untilAborted(reader.read(), attemptCtl.signal);
          if (done) break;
          if (got + value.length > len) throw new Error('mega sent more bytes than requested');
          buf.set(value, got);
          got += value.length;
          this.networkBytes += value.length;
          onBytes(value.length);
          watch.hold();
          await this.limiter.take(value.length, signal);
          watch.release();
        }
        if (got !== len) throw new Error(`mega sent ${got} of ${len} bytes`);
        return buf;
      } catch (e) {
        onBytes(-got);
        if (signal.aborted) throw new AbortedError();
        if (e instanceof FatalDownloadError || isMegaPermanentError(e)) throw e;
        lastErr = stalled ? new Error(`no data from mega for ${Math.round(stallMs / 1000)} s`) : e;
      } finally {
        watch.stop();
        signal.removeEventListener('abort', onOuter);
        // Bounded: cancelling a body whose source never answers can wait forever.
        if (reader) await boundedSettle(reader.cancel(), this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS);
        attemptCtl.abort();
      }
    }
    throw new MirrorError(`The download kept failing (${(lastErr as Error)?.message ?? lastErr}). Check the connection and try again.`);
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
          // The archive at the link is not the pinned one: another source may still be.
          throw new MirrorError((e as Error).message);
        }
        const dataStart = start + header.dataOffset;
        assertAllowedRange(dataStart, dataStart + w.pin.compressedSize, this.archive.forbiddenFromOffset);
        w.resume.dataStart = dataStart;
        return;
      }
    }));
    await untilAborted(this.keeper!.save(), ctl.signal);
  }

  private async download(dec: MegaDecryptor, ctl: AbortController): Promise<void> {
    const signal = ctl.signal;
    const queue: Array<{ w: Work; r: PlannedRange }> = [];
    for (const w of this.works) {
      for (const r of planEntryRanges(w.resume.dataStart!, w.pin.compressedSize, this.rangeSize, w.done, this.archive.forbiddenFromOffset)) queue.push({ w, r });
    }
    const tasks = new Set<Promise<void>>();
    let failure: unknown = null;
    // A failed range aborts the run, which also rejects the wait for a free slot below: that abort is the failure's
    // echo, so the failure is what gets reported (a spool write that failed must not surface as a bare "aborted", and a
    // mega fault must reach the mirror fallback as one).
    let waitError: unknown = null;
    try {
      for (const item of queue) {
        await this.gate.wait(signal);
        await this.sem.acquire(signal);
        if (failure || signal.aborted) { this.sem.release(); break; }
        const t: Promise<void> = this.fetchRange(dec, item.w, item.r, signal)
          .catch((e) => { failure ??= e; ctl.abort(); })
          .finally(() => { this.sem.release(); tasks.delete(t); });
        tasks.add(t);
      }
    } catch (e) { waitError = e; }
    await Promise.all([...tasks]);
    if (failure) throw failure;
    if (waitError) throw waitError;
    if (signal.aborted) throw new AbortedError();
  }

  private async fetchRange(dec: MegaDecryptor, w: Work, r: PlannedRange, signal: AbortSignal): Promise<void> {
    if (w.phase === 'pending') w.phase = 'downloading';
    let mine = 0;
    try {
      const cipher = await this.fetchBytes(r.start, r.end, signal, (n) => { mine += n; w.inflight += n; });
      const plain = await dec.decryptAt(cipher, r.start);
      const released = mine;
      mine = 0;
      // From here the range's in-flight bytes are commitRange's to release (as the range becomes done).
      await this.commitRange(w, r.index, r.spoolOffset, plain, signal, released);
    } finally {
      w.inflight -= mine;
    }
  }

  /**
   * The seam both sources share: write one range's plain (decrypted) compressed bytes into the entry's spool at its
   * entry-relative offset, flush, and only then count the range as done and record it. `inflightBytes` (bytes of this
   * range counted in w.inflight while it arrived) is released at the moment the range becomes done, or on failure.
   */
  private async commitRange(w: Work, index: number, spoolOffset: number, plain: Uint8Array, signal: AbortSignal, inflightBytes: number): Promise<void> {
    let held = inflightBytes;
    try {
      if (!w.spool) throw new AbortedError();
      const spool = w.spool;
      try {
        // Raced against the abort: a write or flush that never returns must not hold up a cancel. An abandoned one
        // throws here, so its range is never marked done.
        await untilAborted(guardWrite(spoolNameFor(w.pin.name), () => spool.write(plain, spoolOffset)), signal);
        await untilAborted(guardWrite(spoolNameFor(w.pin.name), () => spool.flush()), signal);
      } catch (e) {
        if (isStorageWriteError(e)) throw await this.storageFailed(w, e);
        throw e;
      }
      // Only after the bytes are flushed does the range count as done.
      w.done.add(index);
      w.resume.rangesDone = [...w.done].sort((a, b) => a - b);
      w.inflight -= held;
      held = 0;
      this.arrivals.notify();
      // The range is durable; only its record waits on this save (a later save, or the final one, also carries it).
      await untilAborted(this.keeper!.save(), signal);
    } finally {
      w.inflight -= held;
    }
  }

  /** The works as a StreamWork: what archiveStream.ts needs, and nothing of MegaDownload's internals. */
  private streamWork(w: Work, signal: AbortSignal): StreamWork {
    const rs = this.rangeSize;
    const total = rangeCount(w.pin.compressedSize, rs);
    return {
      pin: w.pin,
      rangeSize: rs,
      dataStart: () => w.resume.dataStart,
      setDataStart: async (n) => { w.resume.dataStart = n; await untilAborted(this.keeper!.save(), signal); },
      isDone: (i) => w.done.has(i),
      remaining: () => total - w.done.size,
      addInflight: (n) => { if (w.phase === 'pending') w.phase = 'downloading'; w.inflight += n; },
      commit: (i, bytes) => this.commitRange(w, i, i * rs, bytes, signal, bytes.length),
    };
  }

  /**
   * The archive.org source: stream the zip from byte 0 and fill the ranges still missing (archiveStream.ts), retrying a
   * broken stream from byte 0 (the spool keeps every finished range). Cancels at the last range needed, and never reads past forbiddenFromOffset.
   */
  private async streamAll(ctl: AbortController): Promise<void> {
    const signal = ctl.signal;
    const works = [...this.works].sort((a, b) => a.pin.localOffset - b.pin.localOffset).map((w) => this.streamWork(w, signal));
    // Attempts that finished no range count against maxAttempts; an attempt that did resets the count (one long stream over a
    // flaky link makes progress in pieces). ABSOLUTE_STREAM_ATTEMPTS bounds a mirror that serves one range per connection.
    const maxAttempts = this.deps.maxAttempts ?? 4;
    const missing = () => works.reduce((n, w) => n + w.remaining(), 0);
    let lastErr: unknown = null;
    let noProgress = 0;
    for (let attempt = 0; attempt < ABSOLUTE_STREAM_ATTEMPTS && noProgress < maxAttempts; attempt++) {
      if (noProgress > 0) await abortableSleep(Math.min(30_000, (this.deps.retryDelayMs ?? 1000) * 2 ** (noProgress - 1)), signal);
      await this.gate.wait(signal);
      const before = missing();
      try {
        await streamArchiveOnce({
          fetch: this.deps.fetch, url: this.archive.archiveOrgUrl ?? ARCHIVE_ORG_MIRROR.url, size: this.archive.archiveSize ?? MEGA_ARCHIVE.size, limit: this.archive.forbiddenFromOffset,
          works, signal, gate: this.gate, limiter: this.limiter, stallMs: this.deps.stallTimeoutMs ?? DEFAULT_STALL_MS,
          cleanupMs: this.deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_MS,
          onNetworkBytes: (n) => { this.networkBytes += n; },
          onOffset: (o) => { this.streamOffset = o; },
        });
        return;
      } catch (e) {
        if (signal.aborted) throw new AbortedError();
        if (isFinalStreamError(e)) throw e;
        lastErr = e;
        if (missing() < before) noProgress = 0; else noProgress++;
      }
    }
    throw new MirrorError(`The download from archive.org kept failing (${(lastErr as Error)?.message ?? lastErr}). Check the connection and try again.`);
  }

  /**
   * Archive bytes still to read from the start of the zip to the end of the last range any entry is missing, counted
   * from where the current stream is (0 before one starts). 0 also when nothing is missing or the run has not prepared yet.
   */
  archiveBytesToStream(): number {
    let end = 0;
    for (const w of this.works) {
      const total = rangeCount(w.pin.compressedSize, this.rangeSize);
      let last = -1;
      for (let i = total - 1; i >= 0; i--) if (!w.done.has(i)) { last = i; break; }
      if (last < 0) continue;
      const dataStart = w.resume.dataStart ?? w.pin.localOffset + LOCAL_HEADER_ESTIMATE + w.pin.name.length;
      end = Math.max(end, dataStart + Math.min(w.pin.compressedSize, (last + 1) * this.rangeSize));
    }
    end = Math.min(end, this.archive.forbiddenFromOffset);
    return Math.max(0, end - (this.source === 'archive' ? this.streamOffset : 0));
  }

  private async inflateAll(ctl: AbortController): Promise<void> {
    // The archive.org stream is one pass in archive order (cell first), so the entries inflate in that order too: the
    // first one is unpacked while it arrives instead of after the whole zip. The mega order is this.works's.
    const order = this.source === 'archive' ? [...this.works].sort((a, b) => a.pin.localOffset - b.pin.localOffset) : this.works;
    for (const w of order) await this.inflateEntry(w, ctl.signal);
  }

  private async inflateEntry(w: Work, signal: AbortSignal): Promise<void> {
    const { store } = this.deps;
    const csize = w.pin.compressedSize;
    let out: OutputSink;
    try {
      out = await this.output.openSink(w.pin.name);
    } catch (e) {
      if (isStorageWriteError(e)) throw await this.storageFailed(w, e);
      throw e;
    }
    const hasher = new Sha256();
    let pos = 0;
    w.written = 0;
    try {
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
          const got = await untilAborted(w.spool.read(buf, pos), signal);
          if (got !== n) throw new Error(`the partial download is unreadable (read ${got} of ${n} bytes)`);
          pos += n;
          return buf;
        },
        onOutput: async (chunk) => {
          // Stop at once on cancel. The pause gate does not watch the abort signal, and a spool already holds the
          // whole entry, so without this a cancel kept inflating to the end of the file. (Folder: the swap is
          // thrown away. OPFS: the partial file stays incomplete in state.json and is rewritten on resume.)
          if (signal.aborted) throw new AbortedError();
          hasher.update(chunk);
          await untilAborted(out.write(chunk, w.written), signal);
          w.written += chunk.length;
        },
      });
    } catch (e) {
      // Bounded: an abort of a sink whose write hung can hang too. The file is never committed either way.
      await this.cleanup(out.abort());
      if (isAbort(e) || signal.aborted) throw isAbort(e) ? e : new AbortedError();
      // A storage failure (space, a locked file) or a folder permission lost: the spool and resume record are still good. Keep them.
      if (isStorageWriteError(e)) throw await this.storageFailed(w, e);
      if (isFolderTargetError(e)) throw e;
      // Only a real decode error reaches here: the spool itself is bad, so start the entry over.
      await this.failEntry(w, null, `${w.pin.name} could not be unpacked: ${(e as Error).message}. It was deleted; try again.`);
    }
    const sha = hasher.digestHex();
    if (!matchesPin(w.pin.role, w.written, sha, this.archive.pins)) {
      // Never committed: a folder never shows this file under its name.
      await this.cleanup(out.abort());
      await this.failEntry(w, sha, `${w.pin.name} from the community archive does not match the expected file (SHA-256 ${sha}), so it was deleted. Try again; if it happens again the archive has changed.`);
    }
    try {
      // Raced: a commit (flush and close) that never returns must not hold up a cancel. Abandoned, nothing is recorded.
      await untilAborted(out.commit(), signal);
    } catch (e) {
      await this.cleanup(out.abort());
      if (isStorageWriteError(e)) throw await this.storageFailed(w, e);
      throw e;
    }
    if (this.folder) {
      // Sidecar first: a stop between the two leaves a resume record whose spool re-inflates (no network), never a
      // state.json that claims a file OPFS does not have.
      await this.recordFolderFile(w, sha);
      // The file is in the folder, not in OPFS: state.json must not claim it (the sidecar does). A finished OPFS
      // copy's record (never this work's) stays.
      if (this.keeper!.state.files[w.pin.role] === w.file) delete this.keeper!.state.files[w.pin.role];
    } else {
      Object.assign(w.file, { sha256: sha, pinned: true, complete: true, resume: null, error: null });
    }
    w.phase = 'done';
    // Raced against the abort; an abandoned save throws here, so the spool is only removed after a save that happened.
    await untilAborted(this.keeper!.save(), signal);
    if (w.spool) { await w.spool.close().catch(() => {}); w.spool = null; }
    await untilAborted(store.remove(OPFS_WORK_DIR, spoolNameFor(w.pin.name)), signal);
    this.emit();
  }

  /**
   * A storage write failed while working on `w` (space ran out, a file was
   * locked): record why and stop, keeping the spool and the resume record so
   * the next start continues from here.
   */
  private async storageFailed(w: Work, cause: unknown, fileName: string = w.pin.name): Promise<FatalDownloadError> {
    const message = storageFailureMessage(fileName, cause, this.folder ? `the folder "${this.folder.handle.name}"` : undefined);
    w.phase = 'error';
    w.error = message;
    w.file.error = message;
    // Best effort and bounded: the run stops with this message whether or not the record could be saved.
    await this.cleanup(this.keeper!.save());
    return new FatalDownloadError(message);
  }

  /** Delete a bad file and its spool, record why, and stop the run. Only for decode errors and hash mismatches. */
  private async failEntry(w: Work, sha: string | null, message: string): Promise<never> {
    const { store } = this.deps;
    w.phase = 'error';
    w.error = message;
    if (w.spool) { await w.spool.close().catch(() => {}); w.spool = null; }
    await this.output.discardFailed(w.pin.name);
    await this.cleanup(store.remove(OPFS_WORK_DIR, spoolNameFor(w.pin.name)));
    Object.assign(w.file, { sha256: sha, pinned: false, complete: false, resume: null, error: message });
    w.done.clear();
    await this.keeper!.save();
    // Bad bytes are the source's fault: the other mirror may serve the right ones (mirrorFault on the result says which ended).
    throw new MirrorError(message);
  }

  // -- folder target ---------------------------------------------------------

  /**
   * The checks before anything is fetched or written into the folder (the rest are FolderSession.prepare's, shared with
   * the move):
   * - every game file already finished in OPFS: refused ('folder-has-browser-copy'; moving it is "Move to a folder").
   *   Some of them finished: those copies are left alone and the folder is filled anyway;
   * - then FolderSession.prepare: 'folder-busy', the sidecar, vouched and adopted files, and 'folder-has-game-files'
   *   for a non-empty game file the sidecar does not vouch for, unless `overwrite`.
   */
  private async prepareFolder(signal: AbortSignal): Promise<void> {
    const { store } = this.deps;
    const state = this.keeper!.state;
    for (const pin of this.archive.entries) {
      const prev = state.files[pin.role];
      if (prev?.complete && (await store.size(OPFS_DATS_DIR, pin.name)) === prev.size) this.opfsHeld.add(pin.role);
    }
    if (this.archive.entries.every((p) => this.opfsHeld.has(p.role))) {
      throw new FolderTargetError('folder-has-browser-copy', `This browser already has every game file (${this.archive.entries.map((p) => p.name).join(', ')}). Move the browser copy into the folder instead of downloading again.`);
    }
    await this.session!.prepare(this.archive.entries.map((pin) => this.specOf(pin)), { signal, overwrite: this.overwrite, replaceHint: 'choose to replace them' });
  }

  /** What the folder's copy of an archive entry must be: the pinned file (null sha: no pin at this size, never vouched). */
  private specOf(pin: ArchiveEntryPin): FolderFileSpec {
    const p = this.archive.pins[pin.role];
    return { role: pin.role, name: pin.name, size: pin.uncompressedSize, sha256: p && p.size === pin.uncompressedSize ? p.sha256 : null };
  }

  /** After `w`'s file committed in the folder: record it (full hash, size, lastModified, sample) in the sidecar. */
  private async recordFolderFile(w: Work, sha: string): Promise<void> {
    await this.session!.entry(this.specOf(w.pin), w.written, sha);
    try {
      await this.session!.saveSidecar();
    } catch (e) {
      if (isStorageWriteError(e)) throw await this.storageFailed(w, e, SIDECAR_FILE_NAME);
      throw e;
    }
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
    // The stream re-reads what is already on disk, so its estimate is the bytes left to READ, not the bytes left to write.
    const eta = remaining === 0 ? 0 : rateBps > 0 ? (this.source === 'archive' ? this.archiveBytesToStream() : remaining) / rateBps : null;
    return {
      source: 'mega', mirror: this.source, status: this.status, bytesDone, bytesTotal, perFile, rateBps,
      etaSeconds: eta,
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
