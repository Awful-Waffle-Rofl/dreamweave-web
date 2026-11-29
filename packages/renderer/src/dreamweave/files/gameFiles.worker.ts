/**
 * Dedicated worker that owns every write into dreamweave/dats/v1: the mega
 * download and the local-file import both run here, because
 * FileSystemSyncAccessHandle exists only in dedicated workers, and so the
 * page's main thread (and the game, later) never blocks on hashing or disk.
 *
 * One job at a time per worker, and one per origin: a Web Lock stops a second
 * tab from writing the same files.
 */
import { MegaDownload, discardPartialDownloads } from './megaDownload.js';
import { importLocalFiles } from './localImport.js';
import { OpfsGameFileStore, type GameFileStore } from './store.js';
import { browserEstimate } from './storageCheck.js';
import { readDatState } from './state.js';
import { PauseGate } from './throttle.js';
import type { FromWorker, ToWorker } from './protocol.js';
import type { AcquisitionProgress, AcquisitionResult } from './types.js';

const LOCK_NAME = 'dreamweave-dats-v1';
const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);

let store: Promise<GameFileStore> | null = null;
let job: { abort: AbortController; mega: MegaDownload | null; gate: PauseGate } | null = null;

const busy = (status: 'error'): AcquisitionResult => ({ ok: false, status, error: 'The game files are already being downloaded or copied in another tab or window.', perFile: [], state: null });

interface LockManagerLike {
  request(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<AcquisitionResult>): Promise<AcquisitionResult>;
}

async function exclusive(run: () => Promise<AcquisitionResult>): Promise<AcquisitionResult> {
  const locks = (navigator as unknown as { locks?: LockManagerLike }).locks;
  if (!locks) return run();
  return locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => (lock ? run() : busy('error')));
}

async function handle(msg: ToWorker): Promise<void> {
  switch (msg.type) {
    case 'start-mega':
    case 'import-local': {
      if (job) { post({ type: 'result', id: msg.id, result: busy('error') }); return; }
      const abort = new AbortController();
      const gate = new PauseGate();
      job = { abort, mega: null, gate };
      let result: AcquisitionResult;
      try {
        store ??= OpfsGameFileStore.open();
        const s = await store;
        const onProgress = (progress: AcquisitionProgress) => post({ type: 'progress', progress });
        result = await exclusive(async () => {
          if (msg.type === 'start-mega') {
            const mega = new MegaDownload({ store: s, fetch: (u, i) => fetch(u, i), estimate: browserEstimate, onProgress, gate }, msg.options);
            job!.mega = mega;
            return mega.run(abort.signal, msg.storagePersisted);
          }
          return importLocalFiles(msg.files, { store: s, estimate: browserEstimate, onProgress, gate }, abort.signal, msg.storagePersisted);
        });
      } catch (e) {
        store = null;
        result = { ok: false, status: 'error', error: (e as Error)?.message ?? String(e), perFile: [], state: null };
      } finally {
        job = null;
      }
      post({ type: 'result', id: msg.id, result });
      return;
    }
    case 'pause': job?.mega?.pause(); job?.gate.pause(); return;
    case 'resume': job?.mega?.resume(); job?.gate.resume(); return;
    case 'throttle': job?.mega?.setThrottle(msg.throttle); return;
    case 'cancel': {
      const running = job;
      running?.abort.abort();
      if (msg.discard) {
        // Wait for the job to release its file handles before deleting.
        while (job === running && running) await new Promise((r) => setTimeout(r, 50));
        store ??= OpfsGameFileStore.open();
        await discardPartialDownloads(await store).catch(() => {});
      }
      return;
    }
    case 'read-state': {
      post({ type: 'state', id: msg.id, state: await readDatState() });
      return;
    }
  }
}

self.onmessage = (e: MessageEvent<ToWorker>) => { void handle(e.data); };
