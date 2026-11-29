/**
 * DreamWeave boot read of the player's own game files (plan r2 step 6, invariant 3).
 *
 * The era plan's `{ kind: 'local' }` source resolves HERE: the whole file out of OPFS
 * `dreamweave/dats/v1`, with no network request, no DatCache revalidation and no DatCache manifest.
 * A file is read only when state.json says it is complete AND its size on disk is the size state.json
 * recorded; a file that merely exists (still being written, or after a failed verify) is refused.
 */
import { DAT_FILE_NAMES, OPFS_DATS_DIR, type DatRole } from './pins.js';
import { readDatState, type DatStateV1 } from './state.js';

/** The OPFS surface the boot read needs (a window getDirectory() root). */
export interface LocalDatDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<LocalDatDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{ getFile(): Promise<{ size: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }> }>;
}

/** Why `role` may not be read from `state`, or null when it may. */
export function localDatRefusal(role: DatRole, state: DatStateV1 | null): string | null {
  const f = state?.files[role];
  if (!f?.complete) return `${DAT_FILE_NAMES[role]} is not a complete game file`;
  return null;
}

/** One DAT's whole bytes from the player's OPFS copy. Throws when state.json does not vouch for it. */
export async function readLocalDat(role: DatRole, root?: LocalDatDir): Promise<ArrayBuffer> {
  const state = await readDatState(root as never);
  const refusal = localDatRefusal(role, state);
  if (refusal) throw new Error(refusal);
  const base = root ?? (await navigator.storage.getDirectory() as unknown as LocalDatDir);
  let dir = base;
  for (const part of OPFS_DATS_DIR) dir = await dir.getDirectoryHandle(part);
  const file = await (await dir.getFileHandle(DAT_FILE_NAMES[role])).getFile();
  if (file.size !== state!.files[role]!.size) {
    throw new Error(`${DAT_FILE_NAMES[role]} on disk is ${file.size} bytes but the game-file record says ${state!.files[role]!.size}`);
  }
  return file.arrayBuffer();
}
