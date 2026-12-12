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
import { DATS_LOCK_NAME, DAT_FILE_NAMES, OPFS_DATS_DIR } from './pins.js';
import { StateKeeper } from './stateKeeper.js';
import { needsVersionCheck, recheckStoredVersions, storedFileSlices, type VersionCache } from './storedVersion.js';
import type { FromWorker, ToWorker } from './protocol.js';
import type { AcquisitionProgress, AcquisitionResult, CommandResult, LocalImportResult, MoveResult, RemoveCopyResult } from './types.js';
import type { DatStateV1 } from './state.js';

export const LOCK_NAME = DATS_LOCK_NAME;
/**
 * A game tab holds the files' lock SHARED for its whole session (localDats/open.ts, local dat streaming), so any number of game
 * tabs coexist and only these exclusive jobs are refused: the text says what to do about either holder.
 */
export const BUSY_MESSAGE = 'The game files are in use by another DreamWeave tab or window (a game, a download or a copy). Close the game tabs first, then try again.';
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
  /** Test seam: where settled stored-file versions are remembered (default storedVersion's module cache). */
  versionCache?: VersionCache;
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
  /**
   * The stored-version settle of a read-state in flight (settleStoredVersions). It holds the files lock for its whole run,
   * so every message that takes that lock waits for it first: a job sent meanwhile would otherwise be refused as "another
   * tab" by its own worker.
   */
  let settling: Promise<unknown> | null = null;
  const afterSettle = async (): Promise<void> => { while (settling) await settling; };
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
    await afterSettle();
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

  /**
   * state.json records written before versions were checked (unpinned, no `iteration`): read each file's DAT version once
   * (storedVersion.ts) and save the verdict, so the boot gate and the front door's poll, which both read the state
   * through this message, see a wrong-version file as not complete. Saved only under the files lock; where another tab
   * holds it the verdict still applies to this answer (and is remembered, so a poll does not read again) but is not
   * saved. Never throws: a store that cannot be opened leaves the state as read.
   */
  async function settleStoredVersions(state: DatStateV1): Promise<DatStateV1> {
    if (spent || job) return state;
    const run = settleNow(state);
    settling = run;
    try { return await run; } finally { if (settling === run) settling = null; }
  }

  async function settleNow(state: DatStateV1): Promise<DatStateV1> {
    try {
      const s = await getStore();
      const open = async (role: Parameters<Parameters<typeof recheckStoredVersions>[1]>[0]) => {
        const name = DAT_FILE_NAMES[role];
        if ((await s.size(OPFS_DATS_DIR, name)) === null) return null; // open() would create it; the size check of the boot gate reports a missing file
        const f = await s.open(OPFS_DATS_DIR, name);
        return { file: storedFileSlices(f, await f.getSize()), close: () => f.close() };
      };
      const settle = async (save: boolean): Promise<DatStateV1> => {
        // Without the lock another tab may be replacing these very files, and an open here is an exclusive handle on them:
        // open nothing. A verdict already remembered still applies; any other record answers "not checked yet" (incomplete,
        // this answer only), never "ready" on an unchecked file.
        const r = await recheckStoredVersions(state, save ? open : async () => { throw new Error('the game files are in use in another tab'); }, deps.versionCache);
        if (save && r.persist) {
          const keeper = await StateKeeper.load(s);
          let changed = false;
          for (const [role, v] of Object.entries(r.verdicts) as Array<[keyof typeof r.persist.files, NonNullable<(typeof r.verdicts)[keyof typeof r.verdicts]>]>) {
            if (v.kind === 'fault') continue;
            const cur = keeper.state.files[role];
            const was = state.files[role];
            // Only the very record that was checked: a download or import that finished meanwhile is left alone.
            if (cur && was && cur.complete && !cur.pinned && cur.iteration === undefined && cur.size === was.size && cur.sha256 === was.sha256) {
              keeper.state.files[role] = r.persist.files[role];
              changed = true;
            }
          }
          try { if (changed) await keeper.save(); } finally { keeper.retire(); }
        }
        return r.view;
      };
      // Not exclusive(): where the lock is taken the answer is still computed, only not saved.
      return await (deps.locks ? deps.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => settle(!!lock)) : settle(true));
    } catch {
      return state;
    }
  }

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
        await afterSettle();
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
        if (msg.discard) await afterSettle();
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
        await afterSettle();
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
      case 'record-storage-persisted': {
        // The persist() answer came after the job started. Best effort: nothing is written while a job runs, another
        // tab holds the files, or the worker is spent; the page keeps the answer and sends it again with the next start.
        await afterSettle();
        let result: CommandResult = { ok: false };
        // null is "not known": nothing to record, and it must not wipe an answer already saved.
        if (msg.value === null) result = { ok: true };
        else if (!spent && !job) {
          try {
            const s = await getStore();
            result = await exclusive<CommandResult>(async () => {
              const keeper = await StateKeeper.load(s);
              try {
                if (keeper.state.storagePersisted !== msg.value) { keeper.state.storagePersisted = msg.value; await keeper.save(); }
              } finally { keeper.retire(); }
              return { ok: true };
            }, () => ({ ok: false, busy: true, error: BUSY_MESSAGE }));
          } catch (e) {
            result = { ok: false, error: (e as Error)?.message ?? String(e) };
          }
        }
        deps.post({ type: 'command', id: msg.id, result });
        return;
      }
      case 'read-state': {
        // Single-flight settle: a read that finds a settle in flight, before OR after it read state.json, waits for it and
        // reads again (the verdict is saved by then). Nothing awaits between the last check and settleStoredVersions, which
        // sets `settling` synchronously, so two overlapping reads can never both settle against the same lock.
        let state: DatStateV1 | null;
        for (;;) {
          await afterSettle();
          state = await deps.readState();
          if (!settling) break;
        }
        if (state && needsVersionCheck(state)) state = await settleStoredVersions(state);
        deps.post({ type: 'state', id: msg.id, state });
        return;
      }
    }
  };
}
