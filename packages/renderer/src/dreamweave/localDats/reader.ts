/**
 * DreamWeave fork: the batched file reader of the local dat streaming store (types.ts LocalChainReader).
 *
 * `readMany` sorts the wanted entries by their first sector, merges neighbours into runs read with ONE `file.slice`
 * each, and extracts every chain from its run with RangedDat.readChain (dat-parser, unchanged). A chain whose later
 * sectors leave the run is finished by RangedDat's own fallback, which is a `file.slice` read here too. Payloads are
 * the sector data with the next-pointers stripped, exactly what DatDatabase.getFileData returns: that method applies
 * no per-file transform (no bitFlags handling, no decompression), so `LocalDirEntry.bitFlags` is not consulted.
 */
import { RangedDat } from '@ac/dat-parser/RangedDat.js';
import type { DatSlices, LocalChainReader, LocalDirEntry } from './types.js';

export interface LocalChainReaderOptions {
  /** Largest hole (bytes) between one run's end and the next chain's first sector that is still read through. */
  maxGap?: number;
  /** Largest run (bytes) a merge builds; a single chain longer than this is its own run. */
  maxRun?: number;
  /** Most `file.slice` reads in flight at once. */
  maxInFlight?: number;
}

const DEFAULT_MAX_GAP = 64 * 1024;
const DEFAULT_MAX_RUN = 8 * 1024 * 1024;
const DEFAULT_MAX_IN_FLIGHT = 32;
/** RangedDat.open reads the header's first 0x140 + 9 * 4 bytes; the reader already knows the fields it takes from it. */
const HEADER_READ_END = 0x140 + 9 * 4;

interface Run {
  start: number;
  end: number;
  entries: LocalDirEntry[];
}

export function createLocalChainReader(
  file: DatSlices,
  header: { blockSize: number; fileSize: number },
  opts: LocalChainReaderOptions = {},
): LocalChainReader {
  const maxGap = opts.maxGap ?? DEFAULT_MAX_GAP;
  const maxRun = opts.maxRun ?? DEFAULT_MAX_RUN;
  const maxInFlight = Math.max(1, opts.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT);
  const { blockSize, fileSize } = header;
  const payload = blockSize - 4;

  // A slice that failed is an IO error: it reaches the caller unchanged, while a structural error gets the offset.
  const ioErrors = new WeakSet<object>();
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (inFlight >= maxInFlight) await new Promise<void>((resolve) => waiting.push(resolve));
    else inFlight++;
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next(); // the slot passes straight to the next waiter
    else inFlight--;
  };

  const sliceBytes = async (start: number, end: number): Promise<Uint8Array> => {
    await acquire();
    try {
      return new Uint8Array(await file.slice(start, end).arrayBuffer());
    } catch (e) {
      if (typeof e === 'object' && e !== null) ioErrors.add(e);
      throw e;
    } finally {
      release();
    }
  };

  let dat: Promise<RangedDat> | null = null;
  const openDat = (): Promise<RangedDat> => {
    dat ??= RangedDat.open(async (offset, length) => {
      if (offset === 0 && length === HEADER_READ_END) {
        // The header fields are given, so this read is answered without touching the file (bTreeRoot is never used).
        const head = new Uint8Array(HEADER_READ_END);
        const v = new DataView(head.buffer);
        v.setUint32(0x140 + 4, blockSize, true);
        v.setUint32(0x140 + 8, fileSize, true);
        v.setUint32(0x140 + 8 * 4, 1, true);
        return head;
      }
      return sliceBytes(offset, fileSize > 0 ? Math.min(offset + length, fileSize) : offset + length);
    });
    dat.catch(() => { dat = null; });
    return dat;
  };

  const spanOf = (e: LocalDirEntry): number => Math.max(1, Math.ceil(e.size / payload)) * blockSize;

  const buildRuns = (entries: LocalDirEntry[]): Run[] => {
    const runs: Run[] = [];
    for (const e of entries) {
      const end = e.offset + spanOf(e);
      const last = runs[runs.length - 1];
      if (last && e.offset - last.end <= maxGap && Math.max(last.end, end) - last.start <= maxRun) {
        last.end = Math.max(last.end, end);
        last.entries.push(e);
      } else {
        runs.push({ start: e.offset, end, entries: [e] });
      }
    }
    return runs;
  };

  return {
    async readMany(entries: readonly LocalDirEntry[]): Promise<Map<number, ArrayBuffer>> {
      const out = new Map<number, ArrayBuffer>();
      if (entries.length === 0) return out;
      const unique = new Map<number, LocalDirEntry>();
      for (const e of entries) unique.set(e.id >>> 0, e);
      const sorted = [...unique.values()].sort((a, b) => a.offset - b.offset || a.id - b.id);
      const runs = buildRuns(sorted);
      const rd = await openDat();
      await Promise.all(runs.map(async (run) => {
        const bytes = await sliceBytes(run.start, fileSize > 0 ? Math.min(run.end, fileSize) : run.end);
        for (const e of run.entries) {
          try {
            out.set(e.id >>> 0, await rd.readChain(e.offset, e.size, { start: run.start, bytes }));
          } catch (err) {
            if (typeof err === 'object' && err !== null && ioErrors.has(err)) throw err;
            const why = err instanceof Error ? err.message : String(err);
            throw new Error(`local dat chain at offset ${e.offset} (id 0x${(e.id >>> 0).toString(16)}, ${e.size} bytes): ${why}`);
          }
        }
      }));
      return out;
    },
  };
}
