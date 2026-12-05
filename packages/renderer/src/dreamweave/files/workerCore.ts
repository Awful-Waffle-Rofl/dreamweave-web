/**
 * The game-file worker's message handling, with its browser dependencies
 * injected so it can be tested. gameFiles.worker.ts wires it to OPFS, fetch,
 * navigator.locks and postMessage.
 *
 * Every operation that writes or deletes the files takes the Web Lock
 * `dreamweave-dats-v1` with ifAvailable, and is refused (not queued) when
 * another tab holds it: a download, a local import, a move into a folder,
 * removing the browser copy, cancel with discard, and the work-directory sweep.
 */
import { isStorageLocked } from './errors.js';
import { discardPartialDownloads } from './megaDownload.js';
import { MirrorRun, type MirrorHandle, type MirrorRunDeps } from './mirrorFallback.js';
import { importLocalFiles } from './localImport.js';
import { sweepWorkDir } from './sweep.js';
import { moveBrowserCopyToFolder, removeBrowserCopy, type MoveDeps, type RemoveCopyDeps } from './folderMove.js';
import type { GameFileStore } from './store.js';
import type { StorageEstimateLike } from './storageCheck.js';
import type { FetchFn } from './megaApi.js';
import { PauseGate } from './throttle.js';
import { DATS_LOCK_NAME } from './pins.js';
import type { FromWorker, ToWorker } from './protocol.js';
import type { AcquisitionProgress, AcquisitionResult, CommandResult, LocalImportResult, MoveResult, RemoveCopyResult } from './types.js';
import type { DatStateV1 } from './state.js';

export const LOCK_NAME = DATS_LOCK_NAME;
export const BUSY_MESSAGE = 'The game files are already being downloaded or copied in another tab or window.';
/** A refusal from a worker whose last job may still hold a storage handle: the page starts a fresh worker and retries. */
export const WORKER_SPENT_MESSAGE = 'The download helper is restarting. Try again.';

export interface LockManagerLike {
  request<T>(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<T>): Promise<T>;
}

export interface WorkerCoreDeps {
  openStore: () => Promise<GameFileStore>;
  fetch: FetchFn;
  estimate: () => Promise<StorageEstimateLike | null>;
  /** navigator.locks; absent means single-tab (no cross-tab exclusion). */
  locks: LockManagerLike | null;
  readState: () => Promise<DatStateV1 | null>;
  post: (m: FromWorker) => void;
  /** Test seams of "Move to a folder" (folderMove.ts); the worker uses the defaults. */
  move?: Omit<MoveDeps, 'store' | 'onProgress' | 'gate'>;
  /** Test seams of "Remove browser copy" (folderMove.ts); default vouch = datSource.vouchesForBrowserCopy. */
  removeCopy?: RemoveCopyDeps;
  /** Test seams of the mega download (a synthetic archive, a resolve, short bounds); the worker uses the defaults. */
  mega?: Partial<Omit<MirrorRunDeps, 'store' | 'fetch' | 'estimate' | 'onProgress' | 'gate'>>;
}

const busyJob = (): AcquisitionResult => ({ ok: false, status: 'error', error: BUSY_MESSAGE, perFile: [], state: null, busy: true });
const failedMove = (error: string, busy?: true): MoveResult => ({ ok: false, status: 'error', error, perFile: [], moved: [], kept: [], browserCopyBytes: 0, ...(busy ? { busy } : {}) });
const busyMove = (): MoveResult => failedMove(BUSY_MESSAGE, true);

export function createWorkerCore(deps: WorkerCoreDeps): (msg: ToWorker) => Promise<void> {
  let store: Promise<GameFileStore> | null = null;
  /**
   * A job of this worker ended with handlesHeld (a storage handle may still be held): from then on every job, sweep
   * and cancel-with-discard is refused (busy, so the page retries) and carries handlesHeld, so the page drops this
   * worker and the retry runs in a fresh one. Nothing touches the files here again.
   */
  let spent = false;
  const spentRefusal = <T extends object>(r: T): T => ({ ...r, error: WORKER_SPENT_MESSAGE, busy: true, handlesHeld: true });
  interface Job { abort: AbortController; mega: MirrorHandle | null; gate: PauseGate; done: Promise<void> }
  let job: Job | null = null;
  const getStore = () => (store ??= deps.openStore().catch((e) => { store = null; throw e; }));

  /** Run under the lock, or return `refused` when another tab holds it. */
  async function exclusive<T>(run: () => Promise<T>, refused: () => T): Promise<T> {
    if (!deps.locks) return run();
    return deps.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => (lock ? run() : refused()));
  }

  type JobResult = AcquisitionResult | LocalImportResult | MoveResult;
  /**
   * Run one job (a download, a local import, a move): refused while another job of this worker runs, else under the
   * exclusive lock (refused while another tab holds it). Cancel aborts it; pause and resume drive its gate.
   */
  async function runJob<R extends JobResult>(
    id: number,
    work: (s: GameFileStore, mine: Job, onProgress: (p: AcquisitionProgress) => void) => Promise<R>,
    refused: () => R,
    failed: (error: string, locked: boolean) => R,
  ): Promise<void> {
    if (spent) { deps.post({ type: 'result', id, result: spentRefusal(refused()) }); return; }
    if (job) { deps.post({ type: 'result', id, result: refused() }); return; }
    const abort = new AbortController();
    const gate = new PauseGate();
    let finished!: () => void;
    job = { abort, mega: null, gate, done: new Promise((r) => { finished = r; }) };
    const mine = job;
    let result: R;
    try {
      const s = await getStore();
      const onProgress = (progress: AcquisitionProgress) => deps.post({ type: 'progress', progress });
      result = await exclusive<R>(() => work(s, mine, onProgress), refused);
      if ((result as { handlesHeld?: true }).handlesHeld) spent = true;
    } catch (e) {
      result = failed((e as Error)?.message ?? String(e), isStorageLocked(e));
    } finally {
      job = null;
      finished();
    }
    deps.post({ type: 'result', id, result });
  }

  const failedJob = (error: string, locked: boolean): AcquisitionResult => ({ ok: false, status: 'error', error, perFile: [], state: null, ...(locked ? { errorCode: 'storage-locked' as const } : {}) });

  return async function handle(msg: ToWorker): Promise<void> {
    switch (msg.type) {
      case 'start-mega':
      case 'import-local': {
        await runJob<AcquisitionResult>(msg.id, async (s, mine, onProgress) => {
          if (msg.type === 'start-mega') {
            // Mega first, archive.org as the fallback, all inside this one job and lock hold (mirrorFallback.ts).
            const mega = new MirrorRun({ ...deps.mega, store: s, fetch: deps.fetch, estimate: deps.estimate, onProgress, gate: mine.gate, ...(msg.owner ? { owner: msg.owner } : {}) }, msg.options);
            mine.mega = mega;
            return mega.run(mine.abort.signal, msg.storagePersisted);
          }
          return importLocalFiles(msg.files, { store: s, estimate: deps.estimate, onProgress, gate: mine.gate }, mine.abort.signal, msg.storagePersisted);
        }, busyJob, failedJob);
        return;
      }
      case 'move-to-folder': {
        await runJob<MoveResult>(msg.id, (s, mine, onProgress) =>
          moveBrowserCopyToFolder(msg.handle, { ...deps.move, store: s, onProgress, gate: mine.gate, ...(msg.owner ? { owner: msg.owner } : {}) }, mine.abort.signal), busyMove, (e) => failedMove(e));
        return;
      }
      case 'remove-browser-copy': {
        // A job of its own (it hashes the folder's files first), so cancel stops it and nothing else runs meanwhile.
        let result: RemoveCopyResult;
        const refused = (): RemoveCopyResult => ({ ok: false, busy: true, error: BUSY_MESSAGE });
        if (spent) result = spentRefusal(refused());
        else if (job) result = refused();
        else {
          const abort = new AbortController();
          const gate = new PauseGate();
          let finished!: () => void;
          job = { abort, mega: null, gate, done: new Promise((r) => { finished = r; }) };
          try {
            const s = await getStore();
            const onProgress = (progress: AcquisitionProgress) => deps.post({ type: 'progress', progress });
            result = await exclusive<RemoveCopyResult>(() => removeBrowserCopy(s, { ...deps.removeCopy, signal: abort.signal, gate, onProgress }), refused);
          } catch (e) {
            result = { ok: false, error: (e as Error)?.message ?? String(e) };
          } finally {
            job = null;
            finished();
          }
        }
        deps.post({ type: 'command', id: msg.id, result });
        return;
      }
      case 'pause': job?.mega?.pause(); job?.gate.pause(); return;
      case 'resume': job?.mega?.resume(); job?.gate.resume(); return;
      case 'throttle': job?.mega?.setThrottle(msg.throttle); return;
      case 'cancel': {
        const running = job;
        running?.abort.abort();
        let result: CommandResult = { ok: true };
        if (msg.discard) {
          // Our own job releases its handles and the lock first; another tab's job makes us refuse.
          if (running) await running.done;
          // The job may still hold a handle (or an earlier one did): discard nothing here; the page drops this worker
          // (GameFilesClient) and retries the discard in a fresh one.
          if (spent) result = spentRefusal({ ok: false });
          else {
            try {
              const s = await getStore();
              result = await exclusive<CommandResult>(async () => { await discardPartialDownloads(s); return { ok: true }; }, () => ({ ok: false, busy: true, error: BUSY_MESSAGE }));
            } catch (e) {
              result = { ok: false, error: (e as Error)?.message ?? String(e) };
            }
          }
        }
        deps.post({ type: 'command', id: msg.id, result });
        return;
      }
      case 'sweep': {
        let result: CommandResult;
        if (spent) result = spentRefusal({ ok: false });
        else if (job) result = { ok: false, busy: true, error: BUSY_MESSAGE };
        else {
          try {
            const s = await getStore();
            result = await exclusive<CommandResult>(async () => ({ ok: true, removed: (await sweepWorkDir(s)).removed }), () => ({ ok: false, busy: true, error: BUSY_MESSAGE }));
          } catch (e) {
            result = { ok: false, error: (e as Error)?.message ?? String(e) };
          }
        }
        deps.post({ type: 'command', id: msg.id, result });
        return;
      }
      case 'read-state': {
        deps.post({ type: 'state', id: msg.id, state: await deps.readState() });
        return;
      }
    }
  };
}
