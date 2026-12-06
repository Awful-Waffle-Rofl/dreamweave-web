/**
 * The DAT version of a game file in a player's folder, read with a few small slices instead of the whole file.
 *
 * The version is the Iteration record (file id 0xFFFF0001): its first int32 is `totalIterations`, which is what
 * DatDatabase.totalIterations (packages/dat-parser/src/DatDatabase.ts) reports and what the client answers the
 * server's DDD interrogation with (pins.ts DAT_ITERATIONS). A cell.dat is hundreds of MB and a portal.dat about 1 GB,
 * so the record is found the way the client finds any file: down the DAT's B-tree directory from the header's
 * BTreeRoot. Each directory node is 1716 bytes read as a sector chain (a 4-byte next pointer, then blockSize-4 data
 * bytes per sector); the tree is a few levels deep, so a lookup is a few dozen slices of one block each. No other
 * byte of the file is read.
 *
 * Formats follow DatDatabase.ts: readSectorChainFromBytes (the chain, including a last sector that holds fewer bytes
 * than remain) and readDirectory (62 branch pointers, an entry count, 24-byte entries of bitFlags, objectId, fileOffset,
 * fileSize, date, iteration). Entries are sorted by objectId, and branch i holds the ids below entry i.
 *
 * Only the end-of-retail (Throne of Destiny) container is read: datHeader.validateDatHeader has refused the pre-ToD
 * layout before this runs.
 */
import type { DatHeaderInfo } from './datHeader.js';
import type { FolderFile } from './folderBinding.js';

/** The Iteration record's file id (dat-parser file-types/Iteration.ts ITERATION_FILE_ID). */
export const ITERATION_FILE_ID = 0xffff0001;

const BRANCHES = 62;
const ENTRY_BYTES = 24;
const MAX_ENTRIES = 61;
const NODE_BYTES = BRANCHES * 4 + 4 + MAX_ENTRIES * ENTRY_BYTES; // 1716
/** A B-tree this deep is not a game DAT (the real files are 3 or 4 levels); the cap also ends any pointer cycle. */
const MAX_DEPTH = 12;

export type DatIterationRead = { ok: true; iteration: number } | { ok: false; error: string };

/** The part of a file this reader uses: its size and byte slices (a DOM File, a folder file, or a stored copy in OPFS). */
export type DatSlices = Pick<FolderFile, 'size' | 'slice'>;

/** Thrown for a file whose structure is not a DAT's; IO errors from `slice` pass through unchanged. */
class Malformed extends Error {}

/**
 * `size` bytes starting at the sector `offset`, following the chain's next pointers (DatDatabase.readSectorChainFromBytes).
 * `fileSize` bounds every read.
 */
async function readChain(file: DatSlices, offset: number, size: number, blockSize: number, fileSize: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  const dataPerSector = blockSize - 4;
  const maxHops = Math.ceil(size / dataPerSector) + 2;
  let filled = 0;
  let pos = offset;
  for (let hop = 0; filled < size; hop++) {
    const remaining = size - filled;
    if (hop > maxHops) throw new Malformed('a sector chain does not end');
    const want = Math.min(blockSize, 4 + remaining);
    if (pos <= 0 || pos + want > fileSize) throw new Malformed('a directory pointer is outside the file');
    const sector = new Uint8Array(await file.slice(pos, pos + want).arrayBuffer());
    if (sector.length < want) throw new Malformed('the file ended inside a sector');
    const next = new DataView(sector.buffer, sector.byteOffset, sector.byteLength).getUint32(0, true);
    if (next === 0 && remaining > dataPerSector) {
      // The last sector, but more bytes than it holds remain: they follow contiguously (as ACE's ReadDat does).
      if (pos + 4 + remaining > fileSize) throw new Malformed('a directory pointer is outside the file');
      const rest = new Uint8Array(await file.slice(pos + 4, pos + 4 + remaining).arrayBuffer());
      if (rest.length < remaining) throw new Malformed('the file ended inside a sector');
      out.set(rest, filled);
      return out;
    }
    const chunk = next === 0 ? remaining : Math.min(dataPerSector, remaining);
    out.set(sector.subarray(4, 4 + chunk), filled);
    filled += chunk;
    if (next === 0) break;
    pos = next;
  }
  if (filled < size) throw new Malformed('a sector chain ended early');
  return out;
}

/**
 * The file's `totalIterations`, or `{ ok: false }` when the directory cannot be walked or holds no usable record.
 * `header` is the validated header (datHeader.validateDatHeader), `file.size` equals its fileSize.
 * An unreadable file (a `slice` that throws) rejects: the caller reports that as unreadable, not as a bad file.
 */
export async function readDatIteration(file: DatSlices, header: Pick<DatHeaderInfo, 'blockSize' | 'bTreeRoot'>): Promise<DatIterationRead> {
  const fileSize = file.size;
  const bs = header.blockSize;
  try {
    let nodeOffset = header.bTreeRoot;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const node = await readChain(file, nodeOffset, NODE_BYTES, bs, fileSize);
      const dv = new DataView(node.buffer, node.byteOffset, node.byteLength);
      const count = dv.getUint32(BRANCHES * 4, true);
      if (count > MAX_ENTRIES) throw new Malformed('a directory node is corrupt');
      const entryAt = (i: number): number => BRANCHES * 4 + 4 + i * ENTRY_BYTES;
      let child = count; // past every entry unless an entry's id is larger
      for (let i = 0; i < count; i++) {
        const id = dv.getUint32(entryAt(i) + 4, true);
        if (id === ITERATION_FILE_ID) {
          const dataOffset = dv.getUint32(entryAt(i) + 8, true);
          const dataSize = dv.getUint32(entryAt(i) + 12, true);
          if (dataSize < 4) return { ok: false, error: 'its version record is empty' };
          const rec = await readChain(file, dataOffset, 4, bs, fileSize);
          const total = new DataView(rec.buffer, rec.byteOffset, 4).getInt32(0, true);
          if (total <= 0) return { ok: false, error: 'its version record holds no version' };
          return { ok: true, iteration: total };
        }
        if (id > ITERATION_FILE_ID) { child = i; break; }
      }
      const leaf = dv.getUint32(0, true) === 0;
      if (leaf) return { ok: false, error: 'it has no version record' };
      nodeOffset = dv.getUint32(child * 4, true);
    }
    return { ok: false, error: 'its directory is too deep to be a game data file' };
  } catch (e) {
    if (e instanceof Malformed) return { ok: false, error: `its directory could not be read (${e.message})` };
    throw e;
  }
}
