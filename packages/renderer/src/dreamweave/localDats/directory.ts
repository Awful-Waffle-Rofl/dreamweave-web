/**
 * DreamWeave fork: a dat's whole B-tree directory, resident in four sorted typed arrays (types.ts LocalDatDirectory).
 *
 * The client used to read each dat whole into memory just to answer "where is file X". This walks the directory only,
 * through `file.slice(a, b).arrayBuffer()` (never the whole file), and keeps 16 bytes per file: id, offset, size and
 * bitFlags, sorted by id so `find` is a binary search.
 *
 * Formats follow packages/dat-parser/src/DatDatabase.ts, verified against it:
 * - header at 0x140 (readHeader): u32 FileType (0x5442), BlockSize, FileSize, DataSet, DataSubset, FreeHead, FreeTail,
 *   FreeCount, BTreeRoot, NewLRU, OldLRU, UseLRU, MasterMapID (offset 0x170). A pre-ToD file (FileType at 0x12C) is refused.
 * - a node (readDirectory) is 1716 bytes read as a sector chain (readSectorChainFromBytes: a 4-byte next pointer then
 *   blockSize-4 data bytes per sector; a last sector holding fewer bytes than remain is followed contiguously):
 *   62 branch u32s, an entry count, 61 x 24-byte entries (bitFlags, objectId, fileOffset, fileSize, date, iteration).
 * - a node is internal when branch 0 is non-zero, then its entryCount + 1 branches are children, and a branch that
 *   fails isReadableDirBranch holds nothing. Id 0 (INVALID_DID) is dropped. When an id appears twice, DatDatabase keeps the
 *   entry of the shallower node (a node's own entries are set after its children's); so does this.
 *
 * The walk is level-parallel: every node of a level is requested together, at most MAX_IN_FLIGHT at a time.
 */
import { isReadableDirBranch } from '@ac/dat-parser/DatDatabase.js';
import type { DatSlices, LocalDatDirectory, LocalDatHeader, LocalDirEntry } from './types.js';

const HEADER_OFFSET = 0x140;
const PRE_TOD_HEADER_OFFSET = 0x12c;
/** Read from the pre-ToD FileType through MasterMapID (0x170) and the two pack versions after it (0x1A0 is the end). */
const HEADER_END = 0x1a0;
const FILE_TYPE = 0x5442;

const BRANCHES = 62;
const ENTRY_BYTES = 24;
const MAX_ENTRIES = 61;
const NODE_BYTES = BRANCHES * 4 + 4 + MAX_ENTRIES * ENTRY_BYTES; // 1716
/** A tree this deep is not a game dat (the real ones are 3 or 4 levels); the cap also ends any pointer cycle. */
const MAX_DEPTH = 12;
/** Slices in flight at once: the walk reads this many nodes together, each node's chain one sector after another. */
const MAX_IN_FLIGHT = 64;

/** Thrown for a file whose structure is not a dat directory's; IO errors from `slice` pass through unchanged. */
export class LocalDatDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalDatDirectoryError';
  }
}

const bad = (message: string): never => {
  throw new LocalDatDirectoryError(message);
};

async function readBytes(file: DatSlices, a: number, b: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(a, b).arrayBuffer());
}

/**
 * A node's sectors normally follow each other on disk. Given bytes `span` that start at file offset `spanStart`, take the
 * node at `offset` out of them if every next pointer is the following sector (the last one 0). Null when they do not, or
 * the node is not wholly inside `span`: the sector by sector walk then decides (and reports) what the chain really is.
 */
function extractContiguous(span: Uint8Array, spanStart: number, offset: number, size: number, blockSize: number): Uint8Array | null {
  const dataPerSector = blockSize - 4;
  const sectors = Math.ceil(size / dataPerSector);
  const at = offset - spanStart;
  if (offset <= 0 || at < 0 || at + sectors * blockSize > span.length) return null;
  const dv = new DataView(span.buffer, span.byteOffset, span.byteLength);
  const out = new Uint8Array(size);
  for (let i = 0; i < sectors; i++) {
    if (sectors > 1) {
      const next = dv.getUint32(at + i * blockSize, true);
      if (i + 1 < sectors ? next !== offset + (i + 1) * blockSize : next !== 0) return null;
    }
    const chunk = Math.min(dataPerSector, size - i * dataPerSector);
    out.set(span.subarray(at + i * blockSize + 4, at + i * blockSize + 4 + chunk), i * dataPerSector);
  }
  return out;
}

async function readChainSector(file: DatSlices, offset: number, size: number, blockSize: number): Promise<Uint8Array> {
  const fileSize = file.size;
  const out = new Uint8Array(size);
  const dataPerSector = blockSize - 4;
  const maxHops = Math.ceil(size / dataPerSector) + 2;
  let filled = 0;
  let pos = offset;
  for (let hop = 0; filled < size; hop++) {
    const remaining = size - filled;
    if (hop > maxHops) bad(`the sector chain at ${offset} does not end`);
    const want = Math.min(blockSize, 4 + remaining);
    if (pos <= 0 || pos + want > fileSize) bad(`a directory pointer (${pos}) is outside the file`);
    const sector = await readBytes(file, pos, pos + want);
    if (sector.length < want) bad(`the file ended inside the sector at ${pos}`);
    const next = new DataView(sector.buffer, sector.byteOffset, sector.byteLength).getUint32(0, true);
    if (next === 0 && remaining > dataPerSector) {
      if (pos + 4 + remaining > fileSize) bad(`a directory pointer (${pos}) is outside the file`);
      const rest = await readBytes(file, pos + 4, pos + 4 + remaining);
      if (rest.length < remaining) bad(`the file ended inside the sector at ${pos}`);
      out.set(rest, filled);
      return out;
    }
    const chunk = next === 0 ? remaining : Math.min(dataPerSector, remaining);
    out.set(sector.subarray(4, 4 + chunk), filled);
    filled += chunk;
    if (next === 0) break;
    pos = next;
  }
  if (filled < size) bad(`the sector chain at ${offset} ended early`);
  return out;
}

interface NodeRead {
  children: number[];
  /** entryCount x [bitFlags, objectId, fileOffset, fileSize] */
  entries: Uint32Array;
}

/** The node at `offset`: from the merged read `span` (starting at `spanStart`) when its sectors lie contiguously in it, else by walking the chain. */
async function readNode(file: DatSlices, offset: number, blockSize: number, span: Uint8Array, spanStart: number): Promise<NodeRead> {
  const node = extractContiguous(span, spanStart, offset, NODE_BYTES, blockSize) ?? (await readChainSector(file, offset, NODE_BYTES, blockSize));
  const dv = new DataView(node.buffer, node.byteOffset, node.byteLength);
  const count = dv.getUint32(BRANCHES * 4, true);
  if (count > MAX_ENTRIES) bad(`the directory node at ${offset} is corrupt (${count} entries)`);
  const entries = new Uint32Array(count * 4);
  const base = BRANCHES * 4 + 4;
  for (let i = 0; i < count; i++) {
    const at = base + i * ENTRY_BYTES;
    entries[i * 4] = dv.getUint32(at, true);
    entries[i * 4 + 1] = dv.getUint32(at + 4, true);
    entries[i * 4 + 2] = dv.getUint32(at + 8, true);
    entries[i * 4 + 3] = dv.getUint32(at + 12, true);
  }
  const children: number[] = [];
  if (dv.getUint32(0, true) !== 0) {
    for (let i = 0; i <= count; i++) {
      const b = dv.getUint32(i * 4, true);
      if (isReadableDirBranch(b, file.size)) children.push(b);
    }
  }
  return { children, entries };
}

/** Run `fn` over `items` with at most `limit` in flight, results in input order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The dat's live header, read from the file (one small slice); rejects with LocalDatDirectoryError for a file that is not a dat. */
export async function readHeader(file: DatSlices): Promise<LocalDatHeader> {
  if (file.size < HEADER_END) bad('the file is too short to be a game data file');
  const raw = await readBytes(file, PRE_TOD_HEADER_OFFSET, HEADER_END);
  if (raw.length < HEADER_END - PRE_TOD_HEADER_OFFSET) bad('the file ended inside its header');
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const u32 = (abs: number): number => dv.getUint32(abs - PRE_TOD_HEADER_OFFSET, true);
  if (u32(HEADER_OFFSET) !== FILE_TYPE) {
    if (u32(PRE_TOD_HEADER_OFFSET) === FILE_TYPE) bad('this is an older (pre-Throne of Destiny) game data file; the end-of-retail files are needed');
    bad("this is not an Asheron's Call game data file (header signature missing)");
  }
  const header: LocalDatHeader = {
    blockSize: u32(HEADER_OFFSET + 4),
    fileSize: u32(HEADER_OFFSET + 8),
    dataSet: u32(HEADER_OFFSET + 12),
    dataSubset: u32(HEADER_OFFSET + 16),
    bTreeRoot: u32(HEADER_OFFSET + 32),
    masterMapId: u32(HEADER_OFFSET + 48),
  };
  const bs = header.blockSize;
  if (bs < 64 || bs > 65536 || (bs & (bs - 1)) !== 0) bad(`the header block size (${bs}) is invalid`);
  return header;
}

/** Neighbouring nodes closer than this are read in one slice (the gap bytes are read and dropped). */
const MERGE_GAP = 64 * 1024;
/** A merged read never grows past this. */
const MERGE_MAX = 4 * 1024 * 1024;

/** All nodes of one level, results in `offsets` order: offsets sorted and coalesced into few slices, at most MAX_IN_FLIGHT at a time. */
async function readLevel(file: DatSlices, offsets: readonly number[], blockSize: number): Promise<NodeRead[]> {
  const nodeSpan = Math.ceil(NODE_BYTES / (blockSize - 4)) * blockSize;
  const order = offsets.map((_, i) => i).sort((x, y) => offsets[x] - offsets[y]);
  // Ranges of `order` positions [from, to), each one slice; a node whose span does not fit the file reads on its own by chain.
  const ranges: { from: number; to: number; start: number; end: number }[] = [];
  for (let k = 0; k < order.length; k++) {
    const off = offsets[order[k]];
    const end = off + nodeSpan;
    const last = ranges[ranges.length - 1];
    if (last && off > 0 && end <= file.size && off <= last.end + MERGE_GAP && end - last.start <= MERGE_MAX) {
      last.to = k + 1;
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ from: k, to: k + 1, start: off, end });
    }
  }
  const out = new Array<NodeRead>(offsets.length);
  await mapLimited(ranges, MAX_IN_FLIGHT, async (r) => {
    const inFile = r.start > 0 && r.end <= file.size;
    const span = inFile ? await readBytes(file, r.start, r.end) : new Uint8Array(0);
    for (let k = r.from; k < r.to; k++) out[order[k]] = await readNode(file, offsets[order[k]], blockSize, span, r.start);
  });
  return out;
}

const RANK_BITS = 21;
const RANK_SPAN = 2 ** RANK_BITS;

/** Sort the collected entries (flat [flags, id, offset, size] quads, shallowest level first) by id; the shallowest of a duplicated id wins. */
function sortUnique(quads: Uint32Array): { ids: Uint32Array; offsets: Uint32Array; sizes: Uint32Array; flags: Uint32Array } {
  const n = quads.length / 4;
  // order[k] = index of the entry at sorted position k; for equal ids the deeper (later collected) sorts first, so the last wins.
  let order: Uint32Array;
  if (n < RANK_SPAN) {
    const keys = new Float64Array(n);
    for (let i = 0; i < n; i++) keys[i] = quads[i * 4 + 1] * RANK_SPAN + (n - 1 - i);
    keys.sort();
    order = new Uint32Array(n);
    for (let k = 0; k < n; k++) order[k] = n - 1 - (keys[k] % RANK_SPAN);
  } else {
    order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => quads[a * 4 + 1] - quads[b * 4 + 1] || b - a);
  }
  const ids = new Uint32Array(n);
  const offsets = new Uint32Array(n);
  const sizes = new Uint32Array(n);
  const flags = new Uint32Array(n);
  let m = 0;
  for (let k = 0; k < n; k++) {
    const i = order[k];
    const id = quads[i * 4 + 1];
    if (id === 0) continue; // INVALID_DID
    if (m > 0 && ids[m - 1] === id) m--; // a shallower copy follows: it replaces the deeper one
    flags[m] = quads[i * 4];
    ids[m] = id;
    offsets[m] = quads[i * 4 + 2];
    sizes[m] = quads[i * 4 + 3];
    m++;
  }
  return { ids: ids.slice(0, m), offsets: offsets.slice(0, m), sizes: sizes.slice(0, m), flags: flags.slice(0, m) };
}

class ResidentDirectory implements LocalDatDirectory {
  readonly count: number;
  readonly residentBytes: number;

  constructor(
    readonly header: LocalDatHeader,
    private readonly ids: Uint32Array,
    private readonly offsets: Uint32Array,
    private readonly sizes: Uint32Array,
    private readonly flags: Uint32Array,
  ) {
    this.count = ids.length;
    this.residentBytes = ids.byteLength + offsets.byteLength + sizes.byteLength + flags.byteLength;
  }

  /** Index of the first id >= x (count when none). */
  private lowerBound(x: number): number {
    const ids = this.ids;
    let lo = 0;
    let hi = ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ids[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private indexOf(id: number): number {
    const x = id >>> 0;
    const i = this.lowerBound(x);
    return i < this.ids.length && this.ids[i] === x ? i : -1;
  }

  find(id: number): LocalDirEntry | null {
    const i = this.indexOf(id);
    return i < 0 ? null : { id: this.ids[i], offset: this.offsets[i], size: this.sizes[i], bitFlags: this.flags[i] };
  }

  has(id: number): boolean {
    return this.indexOf(id) >= 0;
  }

  sizeOf(id: number): number {
    const i = this.indexOf(id);
    return i < 0 ? -1 : this.sizes[i];
  }

  listIds(typePrefix?: number): number[] {
    if (typePrefix === undefined) return Array.from(this.ids);
    const lo = ((typePrefix & 0xff) << 24) >>> 0;
    return this.idsInRange(lo, lo + 0xffffff);
  }

  idsInRange(lo: number, hi: number): number[] {
    const a = this.lowerBound(lo >>> 0);
    const b = this.lowerBound((hi >>> 0) + 1); // hi = 0xFFFFFFFF gives 2^32, past every id
    return a >= b ? [] : Array.from(this.ids.subarray(a, b));
  }
}

/** Read `file`'s header and its whole directory (end-of-retail container only). Rejects with LocalDatDirectoryError for a file that is not a dat. */
export async function buildLocalDatDirectory(file: DatSlices): Promise<LocalDatDirectory> {
  const header = await readHeader(file);
  const bs = header.blockSize;
  const chunks: Uint32Array[] = [];
  let total = 0;
  const seen = new Set<number>();
  let level: number[] = [];
  if (isReadableDirBranch(header.bTreeRoot, file.size)) level = [header.bTreeRoot];
  else bad(`the header directory pointer (${header.bTreeRoot}) is invalid`);
  for (let depth = 0; level.length > 0; depth++) {
    if (depth >= MAX_DEPTH) bad('the directory is too deep to be a game data file');
    for (const off of level) {
      if (seen.has(off)) bad(`the directory node at ${off} is reached twice (a pointer cycle)`);
      seen.add(off);
    }
    const nodes = await readLevel(file, level, bs);
    const next: number[] = [];
    for (const node of nodes) {
      if (node.entries.length > 0) {
        chunks.push(node.entries);
        total += node.entries.length;
      }
      for (const c of node.children) next.push(c);
    }
    level = next;
  }
  const quads = new Uint32Array(total);
  let at = 0;
  for (const c of chunks) {
    quads.set(c, at);
    at += c.length;
  }
  const s = sortUnique(quads);
  return new ResidentDirectory(header, s.ids, s.offsets, s.sizes, s.flags);
}

// ---- serialization (a later step caches the directory in OPFS) ----

const MAGIC = 0x5244444c; // "LDDR" little-endian
const VERSION = 1;
const HEADER_FIELDS = 6;
const PREAMBLE_BYTES = (3 + HEADER_FIELDS) * 4; // magic, version, count, then the header fields

/** The directory as a versioned little-endian blob: magic, version, count, 6 header u32s, then ids, offsets, sizes, bitFlags. */
export function serializeLocalDatDirectory(d: LocalDatDirectory): Uint8Array {
  const n = d.count;
  const out = new ArrayBuffer(PREAMBLE_BYTES + n * 16);
  const dv = new DataView(out);
  const h = d.header;
  [MAGIC, VERSION, n, h.blockSize, h.fileSize, h.dataSet, h.dataSubset, h.masterMapId, h.bTreeRoot].forEach((v, i) => dv.setUint32(i * 4, v >>> 0, true));
  const ids = d.listIds();
  const idsAt = PREAMBLE_BYTES;
  const offAt = idsAt + n * 4;
  const sizeAt = offAt + n * 4;
  const flagAt = sizeAt + n * 4;
  for (let i = 0; i < n; i++) {
    const e = d.find(ids[i]);
    if (!e) bad('the directory lists an id it cannot find');
    dv.setUint32(idsAt + i * 4, ids[i], true);
    dv.setUint32(offAt + i * 4, e!.offset, true);
    dv.setUint32(sizeAt + i * 4, e!.size, true);
    dv.setUint32(flagAt + i * 4, e!.bitFlags, true);
  }
  return new Uint8Array(out);
}

/** Inverse of serializeLocalDatDirectory. Rejects a wrong magic or version, a truncated or over-long blob, and ids that are not strictly ascending. */
export function deserializeLocalDatDirectory(bytes: Uint8Array): LocalDatDirectory {
  if (bytes.length < PREAMBLE_BYTES) bad('the cached directory is truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) bad('the cached directory has the wrong signature');
  const version = dv.getUint32(4, true);
  if (version !== VERSION) bad(`the cached directory is version ${version}, expected ${VERSION}`);
  const n = dv.getUint32(8, true);
  if (bytes.length !== PREAMBLE_BYTES + n * 16) bad('the cached directory is truncated or has trailing bytes');
  const header: LocalDatHeader = {
    blockSize: dv.getUint32(12, true),
    fileSize: dv.getUint32(16, true),
    dataSet: dv.getUint32(20, true),
    dataSubset: dv.getUint32(24, true),
    masterMapId: dv.getUint32(28, true),
    bTreeRoot: dv.getUint32(32, true),
  };
  const col = (index: number): Uint32Array => {
    const a = new Uint32Array(n);
    const base = PREAMBLE_BYTES + index * n * 4;
    for (let i = 0; i < n; i++) a[i] = dv.getUint32(base + i * 4, true);
    return a;
  };
  const ids = col(0);
  for (let i = 1; i < n; i++) if (ids[i] <= ids[i - 1]) bad('the cached directory is not sorted');
  return new ResidentDirectory(header, ids, col(1), col(2), col(3));
}
