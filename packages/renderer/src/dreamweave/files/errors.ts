/** Typed errors of the game-file pipeline, so each failure keeps its meaning to the top. */

/**
 * A write, flush or truncate into the player's storage failed (quota, a short
 * write, another tab holding the file). The data written so far is still good:
 * nothing is deleted, and the job can resume once space is freed.
 */
export class StorageWriteError extends Error {
  constructor(readonly fileName: string, readonly cause?: unknown) {
    super(`could not write ${fileName}: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = 'StorageWriteError';
  }
}

export const isStorageWriteError = (e: unknown): e is StorageWriteError => (e as { name?: string })?.name === 'StorageWriteError';

/** Mega answered with something retrying cannot change (link removed, taken down, quota, archive changed). */
export class MegaPermanentError extends Error {
  constructor(message: string) { super(message); this.name = 'MegaPermanentError'; }
}

export const isMegaPermanentError = (e: unknown): e is MegaPermanentError => (e as { name?: string })?.name === 'MegaPermanentError';

/** Message shown when storage ran out mid-job. */
export const outOfSpaceMessage = (fileName: string) => `Ran out of storage space while writing ${fileName}. Free up disk space and press resume.`;

/** Run a storage write and turn any failure (other than an abort) into a StorageWriteError. */
export async function guardWrite<T>(fileName: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError' || isStorageWriteError(e)) throw e;
    throw new StorageWriteError(fileName, e);
  }
}
