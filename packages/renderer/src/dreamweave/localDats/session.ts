/**
 * DreamWeave fork: this tab's local game file session, for the front door (design: "Web client: stream game files from
 * local disk", 2026-12-12). The tab that streams its game files holds the files' lock SHARED for the whole session, and
 * the door's "Move to a folder" and "Remove browser copy" run in that SAME tab, so they would be refused with "another
 * tab holds the files". Before such a job the door calls `releaseLocalFilesForJob`: the tab's store closes (its lock is
 * released; the files are about to change anyway) and the page then needs a reload before the game reads files again.
 *
 * This module imports nothing, so the front door can load it with the switch off at no cost.
 */

export interface LocalFilesSession {
  /** Close the store and resolve once its lock is really released (a job started right after must not be refused by it). */
  close(): Promise<void>;
}

let current: LocalFilesSession | null = null;
let released = false;

/** open.ts registers the session once the store is open; a later open (after a reload) starts clean. */
export function registerLocalFilesSession(s: LocalFilesSession): void {
  current = s;
  released = false;
}

/**
 * Close this tab's local game file store, if it has one, before an exclusive files job. True when it closed one now.
 * Other tabs' locks are not touched: a job is still refused, with the usual message, while any of them holds the files.
 */
export async function releaseLocalFilesForJob(): Promise<boolean> {
  const s = current;
  if (!s) return false;
  current = null;
  released = true;
  try { await s.close(); } catch { /* closing never fails the job */ }
  return true;
}

/** Whether this page closed its game files for a job and must be reloaded before the game reads them again. */
export function localFilesNeedReload(): boolean {
  return released;
}

/** What the door says once a job has run with the game files released. */
export const RELOAD_AFTER_FILES_JOB_TEXT = 'Reload this page before you play, so the game reads your files again.';
