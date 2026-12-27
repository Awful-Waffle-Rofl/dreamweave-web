/**
 * DreamWeave quest catalog cache (wire v3): the verified catalog bytes, kept in IndexedDB keyed by the catalog hash so the next
 * visit presents the hash and the server answers "unchanged" in a few bytes. The catalog is fetched from the server and cached in
 * the browser only; it is never part of this repository.
 *
 * What is stored is the concatenation of the catalog entries exactly as the server sent them (length prefixes included): the
 * hash covers those bytes, so a reader can re-verify what it loads and parse it with the same entry reader as a live chunk.
 * The store keeps ONE record: a save writes the new one first and only then removes the others, so a failed write keeps the old copy.
 *
 * IndexedDB can be missing (private windows, tests) or fail at any step: every failure falls back to an in-memory copy for the
 * session, never a throw.
 */

export interface CachedCatalog {
  /** 16 lowercase hex characters. */
  hash: string;
  guideCount: number;
  /** Every entry as sent, in catalog order. */
  raw: Uint8Array;
  /** The wire version the entries were received under (3: no entry tail, 4: requiresGuides tail, 5: plus the season tail, and recommendedMax after it in a v9 run, detected by length). Absent on a record written before v4: the reader then detects the tail per entry. */
  wire?: 3 | 4 | 5 | 6;
}

export interface CatalogCache {
  load(): Promise<CachedCatalog | null>;
  save(c: CachedCatalog): Promise<void>;
}

export const CATALOG_DB_NAME = 'dw-quest-catalog';
/** An open that has not called back by now counts as a failure (the cache then lives in memory). */
export const IDB_OPEN_TIMEOUT_MS = 3000;
const STORE = 'catalogs';

export function createMemoryCatalogCache(): CatalogCache {
  let held: CachedCatalog | null = null;
  return {
    load: async () => held,
    save: async (c) => { held = c; },
  };
}

const request = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error ?? new Error('indexedDB request failed')); });

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('indexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'));
  });

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(CATALOG_DB_NAME, 1);
    const timer = setTimeout(() => reject(new Error('indexedDB open timed out')), IDB_OPEN_TIMEOUT_MS);
    const settle = <T>(fn: (v: T) => void) => (v: T): void => { clearTimeout(timer); fn(v); };
    open.onupgradeneeded = () => { open.result.createObjectStore(STORE, { keyPath: 'hash' }); };
    open.onsuccess = () => settle(resolve)(open.result);
    open.onerror = () => settle(reject)(open.error ?? new Error('indexedDB open failed'));
    open.onblocked = () => settle(reject)(new Error('indexedDB open blocked'));
  });
}

interface StoredCatalog extends CachedCatalog { savedAt: number }

const valid = (r: unknown): r is StoredCatalog => {
  const o = r as Partial<StoredCatalog> | null;
  return !!o && typeof o.hash === 'string' && /^[0-9a-f]{16}$/.test(o.hash) && o.raw instanceof Uint8Array && typeof o.guideCount === 'number';
};

/** The IndexedDB-backed cache over `factory`; any failure drops to a memory copy (a later save still works in memory). */
export function createIndexedDbCatalogCache(factory: IDBFactory, nowMs: () => number = Date.now, log: (text: string) => void = () => {}): CatalogCache {
  const memory = createMemoryCatalogCache();
  let broken = false;
  let db: Promise<IDBDatabase> | null = null;
  const fail = (what: string, e: unknown): void => {
    if (!broken) log(`quest catalog cache: ${what} failed, using memory (${e instanceof Error ? e.message : String(e)})`);
    broken = true;
  };
  const handle = (): Promise<IDBDatabase> => (db ??= openDb(factory));
  /** Saves run one after another: two overlapping ones could sweep each other's record away. */
  let tail: Promise<void> = Promise.resolve();
  const doSave = async (c: CachedCatalog): Promise<void> => {
    await memory.save(c); // the session keeps it whatever IndexedDB does
    if (broken) return;
    try {
      const d = await handle();
      const put = d.transaction(STORE, 'readwrite');
      put.objectStore(STORE).put({ ...c, savedAt: nowMs() } satisfies StoredCatalog);
      await done(put);
      // The new copy is stored: only now drop the others (a failure here leaves an extra old record, which load ignores by savedAt).
      const sweep = d.transaction(STORE, 'readwrite');
      const store = sweep.objectStore(STORE);
      for (const key of (await request(store.getAllKeys())) as IDBValidKey[]) if (key !== c.hash) store.delete(key);
      await done(sweep);
    } catch (e) {
      fail('save', e);
    }
  };
  return {
    async load() {
      if (broken) return memory.load();
      try {
        const d = await handle();
        const rows = (await request(d.transaction(STORE, 'readonly').objectStore(STORE).getAll())) as unknown[];
        const best = rows.filter(valid).sort((a, b) => b.savedAt - a.savedAt)[0];
        return best ? { hash: best.hash, guideCount: best.guideCount, raw: best.raw, ...(best.wire === 3 || best.wire === 4 || best.wire === 5 || best.wire === 6 ? { wire: best.wire } : {}) } : null;
      } catch (e) {
        fail('load', e);
        return memory.load();
      }
    },
    save(c) { return (tail = tail.then(() => doSave(c))); },
  };
}

/** IndexedDB when the page has it, else memory. */
export function createCatalogCache(log: (text: string) => void = () => {}): CatalogCache {
  let factory: IDBFactory | undefined;
  try { factory = typeof indexedDB !== 'undefined' ? indexedDB : undefined; } catch { factory = undefined; } // access can throw under a blocked-storage policy
  return factory ? createIndexedDbCatalogCache(factory, Date.now, log) : createMemoryCatalogCache();
}
