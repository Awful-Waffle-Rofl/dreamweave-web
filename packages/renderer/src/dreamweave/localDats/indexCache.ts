/**
 * DreamWeave fork: the OPFS cache of each dat's resident directory plus its eager file set (design: "Web client:
 * stream game files from local disk", 2026-12-12).
 *
 * Building cell.dat's directory costs about 4.9 s of slice reads, so the first boot builds it and saves it here and
 * later boots read one cache file per dat. Hard rule: this writes only data DERIVED from the player's own game files
 * (directory entries and file bytes read from their own dat), only into the player's own browser storage (OPFS), and
 * never to a network, a server or the repo. It reads or fetches nothing remote.
 *
 * Storage: `dreamweave/dat-index/v1/<role>-<hash of identity>.idx`, one file per role (a save removes the role's
 * older files). Layout, little-endian, every section padded to 4 bytes:
 *   magic u32 | version u32 | identityLen u32 | identity utf8 | dirLen u32 | serialized directory
 *   | eagerCount u32 | { id u32, len u32, bytes } * eagerCount | checksum u32 (over every byte before it)
 * A bad cache is never an error: any mismatch (magic, version, identity, truncation, checksum, an unreadable
 * directory) returns null so the caller rebuilds, and the bad file is deleted. A save writes `<name>.tmp` and then
 * renames it over the final name, so a crash leaves the previous file or none, never a half file that loads (the
 * checksum also rejects one on an engine with no rename). A save that fails (quota, IO) is swallowed: the cache is
 * an optimisation.
 */
import type { LocalDatDirectory } from './types.js';
import { deserializeLocalDatDirectory, serializeLocalDatDirectory } from './directory.js';
import type { DatRole } from '../files/pins.js';
import type { DatStateV1 } from '../files/state.js';
import type { GameFileStore } from '../files/store.js';

/** Next to, not inside, the dats directory (dreamweave/dats/v1). */
export const OPFS_DAT_INDEX_DIR: readonly string[] = ['dreamweave', 'dat-index', 'v1'];

export const INDEX_MAGIC = 0x58494444; // "DDIX" little-endian
export const INDEX_VERSION = 1;
const SUFFIX = '.idx';
const TMP_SUFFIX = '.tmp';

export interface LoadedDatIndex {
  directory: LocalDatDirectory;
  eager: Map<number, ArrayBuffer>;
}

/** The parts of the OPFS directory handle API used here (tests pass a fake). */
export interface IndexCacheDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<IndexCacheDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<IndexCacheFile>;
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterable<[string, { kind: string }]>;
}
export interface IndexCacheFile {
  getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable?(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }>;
  createSyncAccessHandle?(): Promise<{ write(buf: Uint8Array, opts?: { at?: number }): number | Promise<number>; truncate(size: number): unknown; flush(): unknown; close(): unknown }>;
  move?(dest: IndexCacheDir, name: string): Promise<void>;
}

/**
 * The identity of a role's file in this browser's own OPFS copy, from what state.json recorded: where it came from,
 * its size and the SHA-256 observed over its bytes. Two dat versions differ in sha256, so they never share one.
 * null when the role has no complete file.
 */
export function opfsDatIdentity(state: DatStateV1, role: DatRole): string | null {
  const f = state.files[role];
  if (!f || !f.complete || !f.sha256) return null;
  return `opfs:${f.source}:${f.size}:${f.sha256}`;
}

function checksum(bytes: Uint8Array, end: number): number {
  let h = 0x811c9dc5 | 0;
  const words = end >>> 2;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, end);
  for (let i = 0; i < words; i++) {
    h = Math.imul(h ^ dv.getUint32(i * 4, true), 0x9e3779b1);
    h = (h << 13) | (h >>> 19);
  }
  for (let i = words * 4; i < end; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  return (h ^ (h >>> 15)) >>> 0;
}

function nameHash(s: string): string {
  const b = new TextEncoder().encode(s);
  let a = 0x811c9dc5, c = 0x1b873593;
  for (let i = 0; i < b.length; i++) {
    a = Math.imul(a ^ b[i], 0x01000193);
    c = Math.imul(c + b[i], 0x85ebca6b) ^ (c >>> 13);
  }
  return ((a >>> 0).toString(16).padStart(8, '0') + (c >>> 0).toString(16).padStart(8, '0'));
}

/** The cache file name for a role and identity. */
export function datIndexFileName(role: DatRole, identity: string): string {
  return `${role}-${nameHash(identity)}${SUFFIX}`;
}

const pad4 = (n: number): number => (n + 3) & ~3;

/** The file bytes for one dat (exported for tests). */
export function encodeDatIndex(identity: string, directory: LocalDatDirectory, eager: ReadonlyMap<number, ArrayBuffer>): Uint8Array {
  const idBytes = new TextEncoder().encode(identity);
  const dir = serializeLocalDatDirectory(directory);
  let total = 12 + pad4(idBytes.length) + 4 + pad4(dir.length) + 4;
  for (const b of eager.values()) total += 8 + pad4(b.byteLength);
  total += 4;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let p = 0;
  const u32 = (v: number): void => { dv.setUint32(p, v >>> 0, true); p += 4; };
  u32(INDEX_MAGIC); u32(INDEX_VERSION); u32(idBytes.length);
  out.set(idBytes, p); p += pad4(idBytes.length);
  u32(dir.length);
  out.set(dir, p); p += pad4(dir.length);
  u32(eager.size);
  for (const [id, b] of eager) {
    u32(id); u32(b.byteLength);
    out.set(new Uint8Array(b), p); p += pad4(b.byteLength);
  }
  u32(checksum(out, p));
  return out;
}

/** Parse file bytes; null on any mismatch (exported for tests). Never throws. */
export function decodeDatIndex(bytes: Uint8Array, identity: string): LoadedDatIndex | null {
  try {
    if (bytes.length < 12) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== INDEX_MAGIC) return null;
    if (dv.getUint32(4, true) !== INDEX_VERSION) return null;
    let p = 12;
    const idLen = dv.getUint32(8, true);
    if (p + pad4(idLen) + 4 > bytes.length) return null;
    if (new TextDecoder().decode(bytes.subarray(p, p + idLen)) !== identity) return null;
    p += pad4(idLen);
    const end = bytes.length - 4;
    if (checksum(bytes, end) !== dv.getUint32(end, true)) return null;
    const dirLen = dv.getUint32(p, true); p += 4;
    if (p + pad4(dirLen) + 4 > end) return null;
    const directory = deserializeLocalDatDirectory(bytes.subarray(p, p + dirLen));
    p += pad4(dirLen);
    const n = dv.getUint32(p, true); p += 4;
    const eager = new Map<number, ArrayBuffer>();
    for (let i = 0; i < n; i++) {
      if (p + 8 > end) return null;
      const id = dv.getUint32(p, true), len = dv.getUint32(p + 4, true); p += 8;
      if (p + pad4(len) > end) return null;
      eager.set(id, bytes.slice(p, p + len).buffer);
      p += pad4(len);
    }
    if (p !== end) return null;
    return { directory, eager };
  } catch {
    return null;
  }
}

async function rootDir(root?: IndexCacheDir): Promise<IndexCacheDir> {
  if (root) return root;
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) throw new Error('no OPFS');
  return (await navigator.storage.getDirectory()) as unknown as IndexCacheDir;
}

async function indexDir(root: IndexCacheDir, create: boolean): Promise<IndexCacheDir> {
  let d = root;
  for (const part of OPFS_DAT_INDEX_DIR) d = await d.getDirectoryHandle(part, { create });
  return d;
}

async function writeWhole(fh: IndexCacheFile, bytes: Uint8Array): Promise<void> {
  if (fh.createWritable) {
    const w = await fh.createWritable();
    try { await w.write(bytes); await w.close(); } catch (e) { await w.abort?.().catch(() => {}); throw e; }
    return;
  }
  if (fh.createSyncAccessHandle) { // a dedicated worker on an engine with no createWritable
    const h = await fh.createSyncAccessHandle();
    try {
      await h.truncate(0);
      const n = Number(await h.write(bytes, { at: 0 }));
      if (n !== bytes.length) throw new Error('short write');
      await h.flush();
    } finally { await h.close(); }
    return;
  }
  throw new Error('no OPFS write API');
}

async function dropEntry(dir: IndexCacheDir, name: string): Promise<void> {
  try { await dir.removeEntry(name); } catch { /* absent or busy: a stale file is harmless, it fails its checks */ }
}

/** 64 random bits as hex (from crypto); a counter and the clock where crypto is missing. */
let tokenCounter = 0;
function uniqueToken(): string {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint32Array) => Uint32Array } }).crypto;
  if (c?.getRandomValues) {
    const a = c.getRandomValues(new Uint32Array(2));
    return a[0].toString(16).padStart(8, '0') + a[1].toString(16).padStart(8, '0');
  }
  return `${Date.now().toString(16)}${(tokenCounter++).toString(16)}`;
}

/** Delete one role's cache entry for `identity` (a cache-backed read failed: the next boot rebuilds). Never throws. */
export async function dropDatIndex(role: DatRole, identity: string, root?: IndexCacheDir): Promise<void> {
  try { await dropEntry(await indexDir(await rootDir(root), false), datIndexFileName(role, identity)); } catch { /* nothing to drop */ }
}

/** The role's cached directory and eager files, or null (absent, or bad and now deleted). Never throws. */
export async function loadDatIndex(role: DatRole, identity: string, root?: IndexCacheDir): Promise<LoadedDatIndex | null> {
  let dir: IndexCacheDir;
  const name = datIndexFileName(role, identity);
  let bytes: Uint8Array;
  try {
    dir = await indexDir(await rootDir(root), false);
    const fh = await dir.getFileHandle(name);
    bytes = new Uint8Array(await (await fh.getFile()).arrayBuffer());
  } catch {
    return null;
  }
  const r = decodeDatIndex(bytes, identity);
  if (!r) await dropEntry(dir, name);
  return r;
}

/** Save the role's directory and eager files. Never throws; a failed save leaves the previous file (or none). */
export async function saveDatIndex(role: DatRole, identity: string, directory: LocalDatDirectory, eager: ReadonlyMap<number, ArrayBuffer>, root?: IndexCacheDir): Promise<void> {
  const name = datIndexFileName(role, identity);
  // Unique per save: two tabs saving the same role at once must not write, rename or delete one temp file together.
  const tmp = `${name}.${uniqueToken()}${TMP_SUFFIX}`;
  let dir: IndexCacheDir | null = null;
  try {
    const bytes = encodeDatIndex(identity, directory, eager);
    dir = await indexDir(await rootDir(root), true);
    const fh = await dir.getFileHandle(tmp, { create: true });
    await writeWhole(fh, bytes);
    if (typeof fh.move === 'function') {
      try { await fh.move(dir, name); } catch { // some engines refuse an existing destination: clear it and retry
        await dropEntry(dir, name);
        await fh.move(dir, name);
      }
    } else { // no rename: write the final name directly (the checksum rejects a torn file), then drop the temp
      await writeWhole(await dir.getFileHandle(name, { create: true }), bytes);
      await dropEntry(dir, tmp);
    }
    // The role keeps one file: older identities go once the new one is in place. A temp is left alone: it may be
    // another tab's save in flight (a crashed save's temp goes with removeDatIndexFiles).
    for await (const [n] of dir.entries()) {
      if (n !== name && n.startsWith(`${role}-`) && !n.endsWith(TMP_SUFFIX)) await dropEntry(dir, n);
    }
  } catch {
    if (dir) await dropEntry(dir, tmp);
  }
}

/**
 * Delete the index files of `roles` (all roles when omitted) through the game file store, for the sweep and for
 * "Remove browser copy". Best effort: a failure leaves files that fail their identity check anyway.
 */
export async function removeDatIndexFiles(store: GameFileStore, roles?: readonly DatRole[]): Promise<void> {
  try {
    for (const { name } of await store.list(OPFS_DAT_INDEX_DIR)) {
      if (!roles || roles.some((r) => name.startsWith(`${r}-`))) await store.remove(OPFS_DAT_INDEX_DIR, name);
    }
  } catch { /* nothing to remove, or busy */ }
}
