/**
 * dw-game-files - pure helpers for the opt-in "import the operator's own local game files" step the perf tools run on the DreamWeave
 * edition (tools/lib/game-session.ts importDreamWeaveFilesIfRequested). No browser, no I/O: names in, decisions out, so they self-test.
 *
 * What it models (packages/renderer/src/dreamweave/files/):
 *  - pins.ts DAT_FILE_NAMES / REQUIRED_ROLES / ALL_ROLES: the exact file names the first-run screen maps by (localImport.ts mapFilesToRoles:
 *    exact base name, ignoring case). The names are IMPORTED from pins.ts, never restated here.
 *  - firstRun.ts: the hidden `input.first-run-file-input` (multiple, accept .dat) takes all files in one change event; completion is the
 *    screen closing (notice.close() removes its root), after a `.first-run-continue` button when the browser refuses persistent storage.
 */
import { ALL_ROLES, DAT_FILE_NAMES, REQUIRED_ROLES, type DatRole } from '../../packages/renderer/src/dreamweave/files/pins.ts';

export interface GameFilePlan {
  /** The files to hand to the input, one per role present, with the on-disk spelling of each name. */
  chosen: Array<{ role: DatRole; fileName: string }>;
  /** The game's names of required roles that the directory does not hold. */
  missingRequired: string[];
  /** Directory entries that are not game files (never sent). */
  ignored: string[];
  /** Roles present under two spellings (the first by sorted name is kept, like the page's own mapping keeps the first). */
  duplicates: DatRole[];
}

/** Match a directory listing to the game's file names exactly (case-insensitive), as the page does. Pure. */
export function planGameFileImport(entries: readonly string[]): GameFilePlan {
  const byName = new Map(ALL_ROLES.map((r) => [DAT_FILE_NAMES[r].toLowerCase(), r] as const));
  const chosenByRole = new Map<DatRole, string>();
  const ignored: string[] = [];
  const duplicates: DatRole[] = [];
  for (const name of [...entries].sort()) {
    const role = byName.get(name.toLowerCase());
    if (!role) { ignored.push(name); continue; }
    if (chosenByRole.has(role)) { if (!duplicates.includes(role)) duplicates.push(role); continue; }
    chosenByRole.set(role, name);
  }
  return {
    chosen: ALL_ROLES.filter((r) => chosenByRole.has(r)).map((role) => ({ role, fileName: chosenByRole.get(role)! })),
    missingRequired: REQUIRED_ROLES.filter((r) => !chosenByRole.has(r)).map((r) => DAT_FILE_NAMES[r]),
    ignored, duplicates,
  };
}

/** What the page shows while the import runs (read by FIRST_RUN_SNAPSHOT_JS). */
export interface FirstRunSnapshot {
  /** `.first-run-file-input` is still in the DOM (the screen has not closed). */
  inputPresent: boolean;
  /** window.__ac exists: the engine is up, so the gate has passed. */
  gameReady: boolean;
  /** `.first-run-continue` is showing (storage not persisted: the screen waits for a click). */
  continueVisible: boolean;
  /** Text of every `.first-run-error` (a failed import returns the screen to the choice view and lists why). */
  errors: string[];
  /** `.first-run-progress-line`, e.g. "Copying game files: 41% (540 MB of 1.3 GB)." */
  progressLine: string;
}
export const FIRST_RUN_SNAPSHOT_JS = `(() => ({
  inputPresent: !!document.querySelector('.first-run-file-input'),
  gameReady: !!window.__ac,
  continueVisible: !!document.querySelector('.first-run-continue'),
  errors: [...document.querySelectorAll('.first-run-error')].map((e) => e.textContent || ''),
  progressLine: (document.querySelector('.first-run-progress-line') || {}).textContent || '',
}))()`;

export type FirstRunStep = { kind: 'done' } | { kind: 'continue' } | { kind: 'error'; errors: string[] } | { kind: 'wait' };

/**
 * The next move after the files were handed over. Done = the screen is gone (or the engine is up); an error list wins over a stale
 * Continue button; Continue is clicked once storage persistence was refused; otherwise keep waiting. Pure.
 */
export function firstRunStep(s: FirstRunSnapshot): FirstRunStep {
  if (!s.inputPresent || s.gameReady) return { kind: 'done' };
  if (s.errors.length) return { kind: 'error', errors: s.errors };
  if (s.continueVisible) return { kind: 'continue' };
  return { kind: 'wait' };
}
