/**
 * The DAT version of game files this browser already holds (OPFS), for records written before versions were checked.
 *
 * A state.json record that is complete, unpinned and for a versioned role (portal, cell, local) must carry the file's
 * version (`iteration`, datIteration.ts) before it counts as ready: an import of an older release accepted any
 * unpinned file, and the server refuses a client whose DAT versions differ. Such a record has its version read ONCE,
 * from a few KB of the stored file, and the verdict is persisted in state.json (workerCore's read-state, under the
 * files lock), so later checks read nothing. Pinned records need no read (known-good); highres has no expected version.
 *
 * Verdicts:
 * - right version: the record gains `iteration`, and stays complete;
 * - wrong version, a header that is not this role's, or no readable version record: the record becomes incomplete
 *   with the reason in `error` (`<file> is version N; DreamWeave needs version M.`), so the player lands on the files
 *   screen. The file itself stays; a later good import or download replaces it;
 * - the read itself failed (a locked handle, a disk error): the role is incomplete in the returned view only. Nothing is
 *   persisted, so the next boot reads again instead of recording a transient fault as the file's fate.
 */
import { DAT_HEADER_PROBE_BYTES, validateDatHeader } from './datHeader.js';
import { readDatIteration, type DatSlices } from './datIteration.js';
import { DAT_FILE_NAMES, DAT_ITERATIONS, REQUIRED_ROLES, type DatRole } from './pins.js';
import type { DatFileStateV1, DatStateV1 } from './state.js';
import type { StoredFile } from './store.js';

/** `<file> is version N; DreamWeave needs version M.` (the import's refusal and a stored file's, one wording). */
export const versionMessage = (role: Exclude<DatRole, 'highres'>, found: number): string =>
  `${DAT_FILE_NAMES[role]} is version ${found}; DreamWeave needs version ${DAT_ITERATIONS[role]}.`;

export type VersionRead = { ok: true; iteration: number } | { ok: false; error: string };

/** A stored file as the slices the reader needs (reads into a scratch buffer; a short read at the end gives a short slice). */
export function storedFileSlices(f: Pick<StoredFile, 'read'>, size: number): DatSlices {
  return {
    size,
    slice: (start, end) => ({
      arrayBuffer: async () => {
        const dst = new Uint8Array((end ?? size) - (start ?? 0));
        const n = await f.read(dst, start ?? 0);
        return dst.slice(0, n).buffer as ArrayBuffer;
      },
    }),
  };
}

/**
 * The version of one game file: header first (it must be this role's end-of-retail DAT), then the version record.
 * `{ ok: false }` says the file has no usable version (its error names the file); a failed read REJECTS.
 */
export async function readFileVersion(file: DatSlices, role: Exclude<DatRole, 'highres'>): Promise<VersionRead> {
  const name = DAT_FILE_NAMES[role];
  const head = new Uint8Array(await file.slice(0, DAT_HEADER_PROBE_BYTES).arrayBuffer());
  const h = validateDatHeader(head, file.size, role);
  if (!h.ok) return { ok: false, error: `${name}: ${h.error}` };
  const it = await readDatIteration(file, h.header);
  return it.ok ? { ok: true, iteration: it.iteration } : { ok: false, error: `${name}: ${it.error}` };
}

const versioned = (role: DatRole): role is Exclude<DatRole, 'highres'> => role !== 'highres';

/**
 * What the files screen says about a stored file's version: the first required role whose record is incomplete because of
 * the version check (`versionVerdict`), or null. An error left by anything else (a failed download) is not returned.
 */
export function versionNotice(state: DatStateV1 | null): string | null {
  for (const role of REQUIRED_ROLES) {
    const f = state?.files[role];
    if (f && !f.complete && f.versionVerdict === true && f.error) return f.error;
  }
  return null;
}

/** Whether this record is one whose version still has to be read. */
function needsVersion(role: DatRole, f: DatFileStateV1 | undefined): f is DatFileStateV1 {
  return !!f && versioned(role) && REQUIRED_ROLES.includes(role) && f.complete && !f.pinned && f.iteration === undefined;
}

/** Whether any record of `state` needs its version read (a cheap test, so the usual boot opens nothing). */
export function needsVersionCheck(state: DatStateV1 | null): boolean {
  return !!state && REQUIRED_ROLES.some((r) => needsVersion(r, state.files[r]));
}

/** What one record's check settled: `persist` is a verdict about the file itself (worth saving), else a transient fault. */
export type StoredVerdict =
  | { kind: 'ok'; iteration: number }
  | { kind: 'refused'; message: string }
  | { kind: 'fault'; message: string };

/** Verdicts by `role:size:sha256`, so a check that cannot be persisted (the lock is busy) is not repeated every poll. */
export type VersionCache = Map<string, StoredVerdict>;
const moduleCache: VersionCache = new Map();
const keyOf = (role: DatRole, f: DatFileStateV1): string => `${role}:${f.size}:${f.sha256}`;

export interface VersionRecheck {
  /** `state` as a reader should see it now (verdicts and faults applied). */
  view: DatStateV1;
  /** `state` with only the verdicts about the files themselves applied, or null when there is nothing to save. */
  persist: DatStateV1 | null;
  verdicts: Partial<Record<DatRole, StoredVerdict>>;
}

/**
 * Settle every record that needs its version. `open` returns the stored file's slices and a closer, or null when the
 * file is not there (the size check of the boot gate reports that). Never throws.
 */
export async function recheckStoredVersions(
  state: DatStateV1,
  open: (role: DatRole) => Promise<{ file: DatSlices; close(): Promise<void> } | null>,
  cache: VersionCache = moduleCache,
): Promise<VersionRecheck> {
  const view: DatStateV1 = { ...state, files: { ...state.files } };
  const persist: DatStateV1 = { ...state, files: { ...state.files } };
  const verdicts: Partial<Record<DatRole, StoredVerdict>> = {};
  let save = false;
  for (const role of REQUIRED_ROLES) {
    const f = state.files[role];
    if (!needsVersion(role, f) || !versioned(role)) continue;
    const key = keyOf(role, f);
    let v = cache.get(key);
    if (!v) {
      let opened: Awaited<ReturnType<typeof open>> = null;
      try {
        opened = await open(role);
        if (!opened) continue;
        const read = await readFileVersion(opened.file, role);
        v = !read.ok ? { kind: 'refused', message: read.error }
          : read.iteration === DAT_ITERATIONS[role] ? { kind: 'ok', iteration: read.iteration }
            : { kind: 'refused', message: versionMessage(role, read.iteration) };
        cache.set(key, v);
      } catch (e) {
        v = { kind: 'fault', message: `${DAT_FILE_NAMES[role]}: its version could not be checked (${(e as Error)?.message ?? e})` };
      } finally {
        await opened?.close().catch(() => {});
      }
    }
    verdicts[role] = v;
    if (v.kind === 'ok') {
      view.files[role] = persist.files[role] = { ...f, iteration: v.iteration };
      save = true;
    } else {
      const bad: DatFileStateV1 = { ...f, complete: false, error: v.message, versionVerdict: true };
      view.files[role] = bad;
      if (v.kind === 'refused') { persist.files[role] = bad; save = true; }
    }
  }
  return { view, persist: save ? persist : null, verdicts };
}
