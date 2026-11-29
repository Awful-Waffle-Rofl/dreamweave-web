/**
 * DreamWeave boot read of the player's own game files (plan r2 step 6, invariant 3).
 *
 * The era plan's `{ kind: 'local' }` source resolves HERE: the whole file out of OPFS
 * `dreamweave/dats/v1`, with no network request, no DatCache revalidation and no DatCache manifest.
 * A file is read only when state.json says it is complete AND its size on disk is the size state.json
 * recorded; a file that merely exists (still being written, or after a failed verify) is refused.
 * Every refusal is a LocalGameFileError, which the boot failure screen words for the player.
 *
 * Reads take the files' Web Lock SHARED, so F2's exclusive work (download, import, sweep) is refused
 * while this tab is loading.
 */
import { DAT_FILE_NAMES, DATS_LOCK_NAME, OPFS_DATS_DIR, REQUIRED_ROLES, type DatRole } from './pins.js';
import { readDatState, type DatStateV1 } from './state.js';

/** The OPFS surface the boot read needs (a window getDirectory() root). */
export interface LocalDatDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<LocalDatDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{ getFile(): Promise<{ size: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }> }>;
}

/** navigator.locks, as far as the shared read needs it. */
export interface SharedLockManager {
  request<T>(name: string, opts: { mode: 'shared' }, cb: (lock: unknown) => Promise<T>): Promise<T>;
}

/** The game files are missing, incomplete or damaged. patchFailureText words this for the player. */
export class LocalGameFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalGameFileError';
  }
}

/** Why `role` may not be read from `state`, or null when it may. */
export function localDatRefusal(role: DatRole, state: DatStateV1 | null): string | null {
  const f = state?.files[role];
  if (!f?.complete) return `${DAT_FILE_NAMES[role]} is not a complete game file`;
  return null;
}

async function datsDir(root?: LocalDatDir): Promise<LocalDatDir> {
  let dir = root ?? (await navigator.storage.getDirectory() as unknown as LocalDatDir);
  for (const part of OPFS_DATS_DIR) dir = await dir.getDirectoryHandle(part);
  return dir;
}

async function sizeOnDisk(dir: LocalDatDir, role: DatRole): Promise<number | null> {
  try {
    return (await (await dir.getFileHandle(DAT_FILE_NAMES[role])).getFile()).size;
  } catch {
    return null;
  }
}

/**
 * Roles the boot needs (every required role, and highres when state says it is complete) whose file is
 * absent or a different size than state.json recorded. Empty means the files on disk match the record.
 */
export async function damagedLocalFiles(state: DatStateV1, root?: LocalDatDir): Promise<DatRole[]> {
  const roles: DatRole[] = [...REQUIRED_ROLES, ...(state.files.highres?.complete ? ['highres' as const] : [])];
  let dir: LocalDatDir;
  try { dir = await datsDir(root); } catch { return roles; }
  const bad: DatRole[] = [];
  for (const role of roles) {
    if ((await sizeOnDisk(dir, role)) !== state.files[role]?.size) bad.push(role);
  }
  return bad;
}

function defaultLocks(): SharedLockManager | null {
  const l = typeof navigator !== 'undefined' ? (navigator as { locks?: SharedLockManager }).locks : undefined;
  return l ?? null;
}

/** One DAT's whole bytes from the player's OPFS copy. Throws LocalGameFileError when state.json does not vouch for it. */
export async function readLocalDat(role: DatRole, root?: LocalDatDir, locks: SharedLockManager | null = defaultLocks()): Promise<ArrayBuffer> {
  const read = async (): Promise<ArrayBuffer> => {
    const state = await readDatState(root as never);
    const refusal = localDatRefusal(role, state);
    if (refusal) throw new LocalGameFileError(refusal);
    let bytes: ArrayBuffer;
    try {
      const file = await (await (await datsDir(root)).getFileHandle(DAT_FILE_NAMES[role])).getFile();
      if (file.size !== state!.files[role]!.size) {
        throw new LocalGameFileError(`${DAT_FILE_NAMES[role]} on disk is ${file.size} bytes but the game-file record says ${state!.files[role]!.size}`);
      }
      bytes = await file.arrayBuffer();
    } catch (e) {
      if (e instanceof LocalGameFileError) throw e;
      throw new LocalGameFileError(`${DAT_FILE_NAMES[role]} could not be read: ${(e as Error)?.message ?? e}`);
    }
    return bytes;
  };
  return locks ? locks.request(DATS_LOCK_NAME, { mode: 'shared' }, read) : read();
}
