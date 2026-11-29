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
 *   files.cancel();                    // stop; resumes from here next time
 *   files.cancel({ discard: true });   // stop and delete unfinished work
 */
import type { FromWorker, ToWorker } from './protocol.js';
import type { DatStateV1 } from './state.js';
import type { AcquisitionProgress, AcquisitionResult, AcquisitionStatus, LocalImportResult, MegaStartOptions, ThrottleOptions } from './types.js';

export type StartRequest =
  | ({ source: 'mega' } & MegaStartOptions)
  | { source: 'local'; files: File[] };

export interface WorkerLike {
  postMessage(m: ToWorker): void;
  addEventListener(type: 'message', cb: (e: MessageEvent<FromWorker>) => void): void;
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
 * Open the native multi-file picker where it exists (showOpenFilePicker),
 * else null so the caller falls back to `<input type=file multiple>`.
 */
export async function pickGameFiles(): Promise<File[] | null> {
  const picker = (globalThis as unknown as { showOpenFilePicker?: (o: unknown) => Promise<Array<{ getFile(): Promise<File> }>> }).showOpenFilePicker;
  if (!picker) return null;
  const handles = await picker({ multiple: true, types: [{ description: 'Asheron\'s Call game data', accept: { 'application/octet-stream': ['.dat'] } }] });
  return Promise.all(handles.map((h) => h.getFile()));
}

export class GameFilesClient {
  private worker: WorkerLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, (v: unknown) => void>();
  private readonly listeners = new Set<(p: AcquisitionProgress) => void>();
  private _status: AcquisitionStatus = 'idle';
  private _last: AcquisitionProgress | null = null;

  constructor(private readonly makeWorker: () => WorkerLike = defaultWorker, private readonly persist: () => Promise<boolean | null> = requestPersistentStorage) {}

  get status(): AcquisitionStatus { return this._status; }
  get lastProgress(): AcquisitionProgress | null { return this._last; }

  onProgress(cb: (p: AcquisitionProgress) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const w = this.makeWorker();
    w.addEventListener('message', (e) => {
      const m = e.data;
      if (m.type === 'progress') {
        this._status = m.progress.status;
        this._last = m.progress;
        for (const cb of this.listeners) { try { cb(m.progress); } catch { /* listener bug */ } }
      } else {
        const done = this.pending.get(m.id);
        this.pending.delete(m.id);
        done?.(m.type === 'result' ? m.result : m.state);
      }
    });
    this.worker = w;
    return w;
  }

  private call<T>(make: (id: number) => ToWorker): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve) => {
      this.pending.set(id, resolve as (v: unknown) => void);
      this.ensureWorker().postMessage(make(id));
    });
  }

  start(req: { source: 'mega' } & MegaStartOptions): Promise<AcquisitionResult>;
  start(req: { source: 'local'; files: File[] }): Promise<LocalImportResult>;
  async start(req: StartRequest): Promise<AcquisitionResult | LocalImportResult> {
    if (req.source === 'mega' && (req as MegaStartOptions).consent !== true) {
      return { ok: false, status: 'error', error: 'Tick the box to agree to the download first.', perFile: [], state: null };
    }
    this._status = 'checking';
    // After consent (ticking the box, or choosing files), ask for durable storage.
    const storagePersisted = await this.persist();
    const result = req.source === 'mega'
      ? await this.call<AcquisitionResult>((id) => {
        const { source: _s, ...options } = req as { source: 'mega' } & MegaStartOptions;
        return { type: 'start-mega', id, options, storagePersisted };
      })
      : await this.call<LocalImportResult>((id) => ({ type: 'import-local', id, files: req.files, storagePersisted }));
    this._status = result.status;
    return result;
  }

  pause(): void { this.worker?.postMessage({ type: 'pause' }); }
  resume(): void { this.worker?.postMessage({ type: 'resume' }); }
  setThrottle(throttle: ThrottleOptions): void { this.worker?.postMessage({ type: 'throttle', throttle }); }
  cancel(opts: { discard?: boolean } = {}): void { this.ensureWorker().postMessage({ type: 'cancel', discard: !!opts.discard }); }

  /** The current state.json (validated), or null. */
  readState(): Promise<DatStateV1 | null> {
    return this.call<DatStateV1 | null>((id) => ({ type: 'read-state', id }));
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}
