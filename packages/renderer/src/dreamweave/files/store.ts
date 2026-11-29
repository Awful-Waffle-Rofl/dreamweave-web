/**
 * The file store the acquisition pipeline writes through. The browser
 * implementation is OPFS with FileSystemSyncAccessHandle (dedicated workers
 * only; it is the one OPFS write path every engine with OPFS supports, see
 * dat/streaming/opfsSyncWrite.ts). Tests use an in-memory store with the same
 * interface.
 *
 * This store is deliberately separate from DatCache's (`<basename>.datcache`
 * plus dat-cache-manifest.v1.json at the OPFS root): DatCache revalidates its
 * entries against an HTTP HEAD and deletes stale ones, which would delete
 * player files that have no HTTP origin.
 */

export interface StoredFile {
  getSize(): Promise<number>;
  /** Read up to dst.length bytes at `at`; returns the count read (less at end of file). */
  read(dst: Uint8Array, at: number): Promise<number>;
  /** Write all of `src` at `at` (throws on a short write, e.g. quota). */
  write(src: Uint8Array, at: number): Promise<void>;
  truncate(size: number): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface GameFileStore {
  /** Open (creating when absent) a file for exclusive read/write. */
  open(dir: readonly string[], name: string): Promise<StoredFile>;
  /** File size, or null when the file does not exist. */
  size(dir: readonly string[], name: string): Promise<number | null>;
  /** Delete a file; absent is fine. */
  remove(dir: readonly string[], name: string): Promise<void>;
  readText(dir: readonly string[], name: string): Promise<string | null>;
  writeText(dir: readonly string[], name: string, text: string): Promise<void>;
}

/** The parts of the OPFS API used here. Methods are awaited: Safari 15.2-16 returned promises. */
interface OpfsDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<OpfsDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<OpfsFile>;
  removeEntry(name: string): Promise<void>;
}
interface OpfsFile {
  getFile(): Promise<File>;
  createSyncAccessHandle(): Promise<OpfsSyncHandle>;
}
interface OpfsSyncHandle {
  read(buf: Uint8Array, opts?: { at?: number }): number | Promise<number>;
  write(buf: Uint8Array, opts?: { at?: number }): number | Promise<number>;
  truncate(size: number): unknown;
  getSize(): number | Promise<number>;
  flush(): unknown;
  close(): unknown;
}

const isNotFound = (e: unknown) => (e as { name?: string })?.name === 'NotFoundError' || (e as { name?: string })?.name === 'TypeMismatchError';

export class OpfsGameFileStore implements GameFileStore {
  private constructor(private readonly root: OpfsDir) {}

  /** Requires a dedicated worker (createSyncAccessHandle is not exposed to windows). */
  static async open(): Promise<OpfsGameFileStore> {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) throw new Error('this browser has no private file storage (OPFS)');
    return new OpfsGameFileStore(await navigator.storage.getDirectory() as unknown as OpfsDir);
  }

  private async dir(path: readonly string[], create: boolean): Promise<OpfsDir> {
    let d = this.root;
    for (const p of path) d = await d.getDirectoryHandle(p, { create });
    return d;
  }

  async open(dir: readonly string[], name: string): Promise<StoredFile> {
    const fh = await (await this.dir(dir, true)).getFileHandle(name, { create: true });
    const h = await fh.createSyncAccessHandle();
    return {
      getSize: async () => Number(await h.getSize()),
      read: async (dst, at) => Number(await h.read(dst, { at })),
      write: async (src, at) => {
        const n = Number(await h.write(src, { at }));
        if (n !== src.length) throw new Error(`short write (${n} of ${src.length} bytes): out of storage space?`);
      },
      truncate: async (size) => { await h.truncate(size); },
      flush: async () => { await h.flush(); },
      close: async () => { await h.close(); },
    };
  }

  async size(dir: readonly string[], name: string): Promise<number | null> {
    try {
      return (await (await (await this.dir(dir, false)).getFileHandle(name)).getFile()).size;
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async remove(dir: readonly string[], name: string): Promise<void> {
    try {
      await (await this.dir(dir, false)).removeEntry(name);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }

  async readText(dir: readonly string[], name: string): Promise<string | null> {
    try {
      return await (await (await (await this.dir(dir, false)).getFileHandle(name)).getFile()).text();
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async writeText(dir: readonly string[], name: string, text: string): Promise<void> {
    const f = await this.open(dir, name);
    try {
      const bytes = new TextEncoder().encode(text);
      await f.truncate(0);
      await f.write(bytes, 0);
      await f.flush();
    } finally {
      await f.close();
    }
  }
}
