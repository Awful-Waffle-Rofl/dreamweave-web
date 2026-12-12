/**
 * DreamWeave fork: the shared shapes of the local dat streaming store (design: "Web client: stream game files from
 * local disk", 2026-12-12).
 *
 * Instead of reading each of the player's dats whole into memory, the client keeps each dat's directory in compact
 * typed arrays and reads individual files from the player's own file (OPFS copy or bound game folder) on demand,
 * through `File.slice`. The directory (directory.ts), the batched reader (reader.ts) and the store (store.ts) are
 * built separately and meet only through these types, so every field here is a contract:
 *
 * - All ids are unsigned 32-bit (`id >>> 0`).
 * - `offset` is the file's first sector in the dat, `size` its payload length in bytes, both as the directory entry
 *   records them (DatDatabase.ts DatFileEntry.fileOffset / fileSize).
 * - A reader's result is the file's payload exactly as `DatDatabase.getFileData(id)` returns it for the same dat:
 *   sector next-pointers stripped, and any per-file transform getFileData applies applied the same way.
 * - `has(id)` and `find(id)` are exact: the directory is complete, so "absent" always means the dat has no such file.
 */
import type { DatSlices } from '../files/datIteration.js';

export type { DatSlices };

/** The header fields the streamed DatDatabase exposes, read from the dat's real header (0x140 onward). */
export interface LocalDatHeader {
  blockSize: number;
  /** The header's FileSize (bytes). */
  fileSize: number;
  dataSet: number;
  dataSubset: number;
  masterMapId: number;
  bTreeRoot: number;
}

/** One file of a dat, as its directory entry records it. */
export interface LocalDirEntry {
  id: number;
  offset: number;
  size: number;
  /** The entry's bitFlags (DatFileEntry.bitFlags), kept so the reader can apply the same per-file handling as getFileData. */
  bitFlags: number;
}

/** A dat's whole directory, resident, answering synchronously. */
export interface LocalDatDirectory {
  readonly header: LocalDatHeader;
  /** Number of files in the dat. */
  readonly count: number;
  /** The entry for `id`, or null when the dat has no such file. */
  find(id: number): LocalDirEntry | null;
  has(id: number): boolean;
  /** Payload size of `id`, or -1 when absent. */
  sizeOf(id: number): number;
  /** Ids in ascending order, optionally only those whose high byte is `typePrefix`. */
  listIds(typePrefix?: number): number[];
  /** Ids in ascending order with `lo <= id <= hi` (a landblock's cells: lo = lb<<16|0x0100, hi = lb<<16|0xFFFE). */
  idsInRange(lo: number, hi: number): number[];
  /** Resident bytes this directory holds (for memory accounting). */
  readonly residentBytes: number;
}

/** Reads many files of one dat from its slices, merging neighbouring reads. */
export interface LocalChainReader {
  /**
   * The payloads of `entries` (keyed by id), each a fresh ArrayBuffer the caller may keep. Rejects only on an IO
   * error from `slice` or a structurally broken chain; the error names the dat offset.
   */
  readMany(entries: readonly LocalDirEntry[]): Promise<Map<number, ArrayBuffer>>;
}
