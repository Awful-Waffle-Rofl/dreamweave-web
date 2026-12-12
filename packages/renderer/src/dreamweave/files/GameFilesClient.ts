/**
 * Page-side API for getting the game files onto the player's disk. All work
 * happens in gameFiles.worker.ts; this class only posts commands and relays
 * progress.
 *
 *   const files = new GameFilesClient();
 *   files.onProgress((p) => render(p));
 *   // (a) the player's own files:
 *   await files.start({ source: 'local', files: [...input.files] });
 *   // (b) the community archive, only after the consent box naming the source is ticked:
 *   await files.start({ source: 'mega', consent: true, concurrency: 6 });
 *   files.pause(); files.resume(); files.setThrottle({ concurrency: 2, maxBytesPerSecond: 2e6 });
 *   await files.cancel();                  // stop; resumes from here next time
 *   await files.cancel({ discard: true }); // stop and delete unfinished work (refused if another tab holds the files)
 *   // (c) this browser's copy into a folder the player picked (readwrite already granted), then optionally drop the copy:
 *   await files.moveToFolder({ handle });  // cancel() stops it between slices
 *   await files.removeBrowserCopy();       // refused unless the bound folder vouches for every required file
 */
import type { FromWorker, ToWorker } from './protocol.js';
import type { DatStateV1 } from './state.js';
import type { AcquisitionProgress, AcquisitionResult, AcquisitionStatus, CommandResult, LocalImportResult, MegaStartOptions, MoveResult, RemoveCopyResult, ThrottleOptions } from './types.js';
import type { FolderTargetHandle } from './outputTarget.js';

export type StartRequest =
  | ({ source: 'mega' } & MegaStartOptions)
  | { source: 'local'; files: File[] };

export interface WorkerLike {
  postMessage(m: ToWorker): void;
  addEventListener(type: 'message', cb: (e: MessageEvent<FromWorker>) => void): void;
  addEventListener(type: 'error' | 'messageerror', cb: (e: Event) => void): void;
  terminate(): void;
}

const defaultWorker = (): WorkerLike =>
  new Worker(new URL('./gameFiles.worker.ts', import.meta.url), { type: 'module', name: 'dreamweave-game-files' }) as unknown as WorkerLike;

/** Ask the browser not to evict the files under storage pressure. Window-only API; result recorded in state.json. */
export async function requestPersistentStorage(): Promise<boolean | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return null;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}

/**
 * Open the native multi-file picker where it exists (showOpenFilePicker).
 * Returns null when there is no native picker, so the caller falls back to
 * `<input type=file multiple>`, and [] when the player cancels the picker
 * (which must NOT open the fallback as well).
 */
export async function pickGameFiles(win: unknown = globalThis): Promise<File[] | null> {
  const picker = (win as { showOpenFilePicker?: (o: unknown) => Promise<Array<{ getFile(): Promise<File> }>> }).showOpenFilePicker;
  if (!picker) return null;
  let handles: Array<{ getFile(): Promise<File> }>;
  try {
    handles = await picker({ multiple: true, types: [{ description: 'Asheron\'s Call game data', accept: { 'application/octet-stream': ['.dat'] } }] });
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError') return [];
    throw e;
  }
  return Promise.all(handles.map((h) => h.getFile()));
}

/** A fresh id, as outputTarget.SESSION_OWNER makes one (randomUUID, else time-based; it only has to differ between browsers). */
function newOwnerId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `s-${Date.now().toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`;
}

export const WORKER_STOPPED_MESSAGE = 'The download helper stopped. Try again; progress is kept.';

type PendingKind = 'job' | 'move' | 'command' | 'state';
const ACTIVE: readonly AcquisitionStatus[] = ['checking', 'downloading', 'importing', 'moving', 'verifying', 'paused'];

export class GameFilesClient {
  private worker: WorkerLike | null = null;
  /** The worker reported a job that may still hold a storage handle: drop it once no call is pending. */
  private workerSpent = false;
  private nextId = 1;
  private readonly pending = new Map<number, { kind: PendingKind; resolve: (v: unknown) => void }>();
  private readonly listeners = new Set<(p: AcquisitionProgress) => void>();
  private _status: AcquisitionStatus = 'idle';
  private _last: AcquisitionProgress | null = null;
  /** One id for every worker this client spawns (the sidecar's `inProgress.owner`), so a respawned worker is not "another browser". */
  readonly ownerId: string = newOwnerId();
  /** Bumped by forceStop: a persist() answer that arrives after a stop sees it change and does nothing. */
  private stopEpoch = 0;
  /** Jobs this client has posted and not yet heard back from. */
  private jobsRunning = 0;
  /** The browser's answer once it has come (undefined until then): the next start() hands it to its job as the starting value. */
  private knownPersisted: boolean | null | undefined;
  private readonly persistListeners = new Set<(persisted: boolean | null) => void>();

  constructor(private readonly makeWorker: () => WorkerLike = defaultWorker, private readonly persist: () => Promise<boolean | null> = requestPersistentStorage) {}

  get status(): AcquisitionStatus { return this._status; }
  get lastProgress(): AcquisitionProgress | null { return this._last; }

  onProgress(cb: (p: AcquisitionProgress) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * Called once per start(), when the browser answers the persistent-storage request, however late: false means it
   * may evict the files, true or null (no such API, or the request failed) mean nothing to warn about. Never called
   * after forceStop()/dispose(). The answer can come after the job has ended; a screen still up shows it then.
   */
  onStoragePersisted(cb: (persisted: boolean | null) => void): () => void {
    this.persistListeners.add(cb);
    return () => this.persistListeners.delete(cb);
  }

  /** The worker died (script error, out of memory) or sent something unreadable: fail every pending call, respawn on next use. */
  private workerFailed(w: WorkerLike): void {
    if (this.worker !== w) return;
    this.worker = null;
    this.workerSpent = false;
    try { w.terminate(); } catch { /* already gone */ }
    if (ACTIVE.includes(this._status)) this._status = 'error';
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      if (p.kind === 'state') p.resolve(null);
      else if (p.kind === 'command') p.resolve({ ok: false, error: WORKER_STOPPED_MESSAGE } satisfies CommandResult);
      else if (p.kind === 'move') p.resolve({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE, perFile: [], moved: [], kept: [], browserCopyBytes: 0 } satisfies MoveResult);
      else p.resolve({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE, perFile: [], state: null } satisfies AcquisitionResult);
    }
  }

  /** Terminate a worker whose job may still hold a handle; nothing is pending on it. */
  private dropWorker(w: WorkerLike): void {
    if (this.worker !== w) return;
    this.worker = null;
    this.workerSpent = false;
    try { w.terminate(); } catch { /* already gone */ }
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const w = this.makeWorker();
    w.addEventListener('message', (e: MessageEvent<FromWorker>) => {
      if (this.worker !== w) return;
      const m = e.data;
      if (m.type === 'progress') {
        this._status = m.progress.status;
        this._last = m.progress;
        for (const cb of this.listeners) { try { cb(m.progress); } catch { /* listener bug */ } }
        return;
      }
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      // A job (or a cancel with discard) that ended with a handle possibly still held: that handle is only freed with
      // the worker, so the next call starts a fresh one. Waits until no call is pending (a discard may still run).
      if (m.type !== 'state' && (m.result as { handlesHeld?: true } | undefined)?.handlesHeld) this.workerSpent = true;
      p?.resolve(m.type === 'state' ? m.state : m.result);
      if (this.workerSpent && this.pending.size === 0) this.dropWorker(w);
    });
    w.addEventListener('error', () => this.workerFailed(w));
    w.addEventListener('messageerror', () => this.workerFailed(w));
    this.worker = w;
    return w;
  }

  private call<T>(kind: PendingKind, make: (id: number) => ToWorker): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve) => {
      this.pending.set(id, { kind, resolve: resolve as (v: unknown) => void });
      this.ensureWorker().postMessage(make(id));
    });
  }

  start(req: { source: 'mega' } & MegaStartOptions): Promise<AcquisitionResult>;
  start(req: { source: 'local'; files: File[] }): Promise<LocalImportResult>;
  async start(req: StartRequest): Promise<AcquisitionResult | LocalImportResult> {
    if (req.source === 'mega' && (req as MegaStartOptions).consent !== true) {
      return { ok: false, status: 'error', error: 'Tick the box to agree to the download first.', perFile: [], state: null };
    }
    const wasActive = ACTIVE.includes(this._status);
    if (!wasActive) this._status = 'checking';
    // After consent (ticking the box, or choosing files), ask for durable storage. The job does NOT wait for the answer:
    // Firefox shows a doorhanger and holds the promise until the player answers it (a headless one never does), and the
    // import must not sit at 0% meanwhile. The job goes out with the answer if it is already in, else "unknown" (null,
    // which never replaces a saved answer); a later answer is overlaid on this call's result if it comes in time, and
    // otherwise recorded in state.json and handed to onStoragePersisted when it comes.
    const epoch = this.stopEpoch;
    let answer: { value: boolean | null } | null = null;
    /** Set once this call's job is about to be posted: an answer that came earlier rides the job, and a record sent ahead of it could make the job "busy". */
    let jobPosted = false;
    const asked = this.askPersist().then((value) => {
      answer = { value };
      this.knownPersisted = value; // a fact about this browser, kept even if this call was stopped
      if (epoch !== this.stopEpoch) return; // stopped or disposed meanwhile: nothing to update
      for (const cb of [...this.persistListeners]) { try { cb(value); } catch { /* listener bug */ } }
      if (jobPosted && this.jobsRunning === 0) this.recordPersisted(value);
    });
    // A one-tick head start, not a wait: an answer that comes at once (Chrome, Edge) goes out with the job and lands in the
    // job's own state write. Anything slower is overlaid / recorded later. A stop during the tick ends the call as before.
    await Promise.race([asked, new Promise<void>((r) => setTimeout(r, 0))]);
    if (epoch !== this.stopEpoch) {
      if (!wasActive) this._status = 'error';
      return { ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE, perFile: [], state: null };
    }
    const storagePersisted: boolean | null = (answer as { value: boolean | null } | null)?.value ?? this.knownPersisted ?? null;
    jobPosted = true;
    this.jobsRunning++;
    let result: AcquisitionResult | LocalImportResult;
    try {
      result = req.source === 'mega'
        ? await this.call<AcquisitionResult>('job', (id) => {
          const { source: _s, ...options } = req as { source: 'mega' } & MegaStartOptions;
          return { type: 'start-mega', id, options, storagePersisted, owner: this.ownerId };
        })
        : await this.call<LocalImportResult>('job', (id) => ({ type: 'import-local', id, files: req.files, storagePersisted }));
    } finally { this.jobsRunning--; }
    const settled = answer as { value: boolean | null } | null;
    if (settled && epoch === this.stopEpoch) {
      // The answer came before the job ended: the result carries it, as it did when the job waited for it.
      // A non-null answer is the freshest word of the browser, so it beats whatever the job's state held (a saved value
      // from an earlier session, or the "unknown" this call sent). null ("no such API") overlays nothing.
      if (result.state && settled.value !== null) result = { ...result, state: { ...result.state, storagePersisted: settled.value } };
      // A job that went out carrying this very answer wrote it itself.
      if (this.jobsRunning === 0 && settled.value !== storagePersisted) this.recordPersisted(settled.value);
    }
    // A refusal because a job is already running must not overwrite that job's live status.
    if (!result.busy) this._status = result.status;
    else if (!wasActive) this._status = 'idle';
    return result;
  }

  /** navigator.storage.persist() as a promise that never rejects (an injected one may throw or reject). */
  private askPersist(): Promise<boolean | null> {
    try { return Promise.resolve(this.persist()).then((v) => v, () => null); } catch { return Promise.resolve(null); }
  }

  /** Write the answer into state.json (the worker does it, where no job holds the files). Best effort. */
  private recordPersisted(value: boolean | null): void {
    if (value === null) return; // "not known" has nothing to record
    // Never spawn a worker just for this: a dropped or failed one is gone, and the next start() carries knownPersisted.
    if (!this.worker || this.workerSpent) return;
    void this.call<CommandResult>('command', (id) => ({ type: 'record-storage-persisted', id, value })).catch(() => { /* a courtesy write */ });
  }

  /**
   * "Move to a folder": copy this browser's finished game files into the folder (folderMove.ts), hashing each against
   * state.json as it goes, then bind the folder so the boot reads it. The browser copy is kept. `handle` must already
   * have 'readwrite' permission (showDirectoryPicker({ mode: 'readwrite' }) from a click). Progress arrives through
   * onProgress (source 'move'); cancel() stops it between slices. Refusals carry MoveResult.errorCode.
   */
  async moveToFolder(o: { handle: FolderTargetHandle }): Promise<MoveResult> {
    const wasActive = ACTIVE.includes(this._status);
    if (!wasActive) this._status = 'checking';
    const result = await this.call<MoveResult>('move', (id) => ({ type: 'move-to-folder', id, handle: o.handle, owner: this.ownerId }));
    if (!result.busy) this._status = result.status;
    else if (!wasActive) this._status = 'idle';
    return result;
  }

  /**
   * "Remove browser copy": delete this browser's game files, only when the bound folder vouches for every required
   * file (datSource.vouchesForBrowserCopy) AND every file to be deleted hashes, in the folder, to this browser's
   * state.json sha256; otherwise nothing is deleted (errorCode 'not-vouched'). The hashing reports progress (source
   * 'move', status 'verifying'); cancel() stops it (cancelled, nothing deleted). Refused (busy) while any job runs or
   * another tab holds the files.
   */
  removeBrowserCopy(): Promise<RemoveCopyResult> {
    return this.call<RemoveCopyResult>('command', (id) => ({ type: 'remove-browser-copy', id }));
  }

  pause(): void { this.worker?.postMessage({ type: 'pause' }); }
  resume(): void { this.worker?.postMessage({ type: 'resume' }); }
  setThrottle(throttle: ThrottleOptions): void { this.worker?.postMessage({ type: 'throttle', throttle }); }

  /**
   * Stop the running job (it resumes on the next start). With discard, also
   * delete unfinished work; refused (ok:false, busy) while another tab holds the files.
   */
  cancel(opts: { discard?: boolean } = {}): Promise<CommandResult> {
    return this.call<CommandResult>('command', (id) => ({ type: 'cancel', id, discard: !!opts.discard }));
  }

  /** Clean the work directory (stale spools, leftover import copies). For the boot gate. */
  sweep(): Promise<CommandResult> {
    return this.call<CommandResult>('command', (id) => ({ type: 'sweep', id }));
  }

  /** The current state.json (validated), or null. */
  readState(): Promise<DatStateV1 | null> {
    return this.call<DatStateV1 | null>('state', (id) => ({ type: 'read-state', id }));
  }

  /**
   * Terminate the worker NOW, without waiting for its job to unwind: every pending call resolves as if the worker had
   * stopped (jobs: status 'error', WORKER_STOPPED_MESSAGE), and the next call spawns a fresh worker. Progress is kept
   * (each range is saved as it finishes). The escape for a Cancel the worker never answers.
   */
  forceStop(): void {
    this.stopEpoch++;
    if (this.worker) this.workerFailed(this.worker);
  }

  /** Stop the worker. Pending calls resolve (as if the worker had stopped) instead of hanging. */
  dispose(): void {
    this.forceStop();
  }
}
