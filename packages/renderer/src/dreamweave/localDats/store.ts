/**
 * DreamWeave fork: the local dat streaming store (design: "Web client: stream game files from local disk", 2026-12-12).
 *
 * One store per session over the player's own dats. A dat is either WHOLE (an ordinary DatDatabase over bytes the boot
 * already read) or RANGED: its directory is resident (directory.ts), its eager set is loaded at open and kept, and any
 * other file is read on demand from the player's file (reader.ts) the first time something asks for it.
 *
 * The store is a drop-in for the hosted `DatStore` wherever main.ts and the closure walker use one (the
 * `StreamingStore` type in dat/streaming/StreamingDats.ts): the same synchronous-miss contract, the same miss scopes,
 * the same arrival signals. A ranged dat's DatDatabase reads through a DatResidentSource:
 *   - `get(id)` returns a fresh copy of a resident file. A file the directory lists but that is not resident reads as
 *     null, counts a miss (every open MissScope records it) and queues a read; one that is not in the directory reads
 *     as null with no miss, because the directory is complete.
 *   - `has`, `listIds`, `count` and `sizeOf` are exact, straight from the directory.
 * Reads queued in the same microtask are one `readMany` call per dat, and one arrival notification follows each batch.
 *
 * Eviction. Files a miss loads form LRU units: for a dat grouped by landblock (the cell dat) the unit is the
 * landblock's bundle, as in the hosted store (a miss on any EnvCell loads every cell of its landblock and the LRU drops
 * them together); otherwise the unit is one file. The eager set is never a unit and never evicted. The cap (default
 * 256 MB) covers every ranged dat together; a unit read within `minResidentAgeMs` is never evicted, so the cap is soft.
 *
 * Failure. A read that errors re-opens the file once (`RangedDatInput.reopen`) and retries. A second failure puts the
 * whole store in `failed`: every queued and later request rejects, misses stay null, and `onFailed` runs once. The
 * network is never involved: the only IO is `file.slice` on the player's own file.
 */
import { DatDatabase, type DatResidentSource } from '@ac/dat-parser/DatDatabase.js';
import { noteDatMiss, noteDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import type { DatName } from '@ac/dat-parser/streaming/DatSetFormat.js';
import {
  DEFAULT_MIN_RESIDENT_AGE_MS, DEFAULT_RESIDENT_CAP_BYTES, type DatStoreStats, FetchPriority, type FileKey, MissScope,
  fileKey, splitFileKey,
} from '../../dat/streaming/DatStore.js';
import type { StreamingStore } from '../../dat/streaming/StreamingDats.js';
import type { LocalDatGrouping } from './config.js';
import type { LocalChainReader, LocalDatDirectory, LocalDirEntry } from './types.js';

/** Eviction trims to this fraction of the cap (hysteresis: one batch, not one file per read), as the hosted store does. */
const EVICT_TO_FRACTION = 0.85;
/** The share of the cap the evictable (on-demand) files may always keep, however many bytes are pinned. */
const EVICT_FLOOR_FRACTION = 0.15;
/** Eager entries per `readMany` call: keeps the reader's merged runs, and so the transient memory, bounded. */
const DEFAULT_EAGER_CHUNK = 4096;

/** One ranged dat as the store receives it. */
export interface RangedDatInput {
  directory: LocalDatDirectory;
  reader: LocalChainReader;
  /**
   * A fresh reader over a re-opened file, called once after a read error (a bound folder: its `fileFor(role)`; OPFS: a
   * new file handle). Rejects when the file is gone or no longer the one that was checked. Absent: no retry.
   */
  reopen?: () => Promise<LocalChainReader>;
  /** Ids loaded at open and kept for the session (ids the directory lacks are ignored). */
  eager?: readonly number[];
  /**
   * File bytes already in hand for some of `eager` (the OPFS index cache's saved copy). Those ids are installed from
   * here and never read from the dat; any eager id missing from it is read as usual. Ids not in `eager` are ignored.
   */
  eagerBytes?: ReadonlyMap<number, ArrayBuffer>;
  grouping?: LocalDatGrouping;
  /**
   * Runs once, at the first read error of this dat (before the re-open retry). open.ts uses it for a directory that came
   * from the OPFS index cache: a bad cache entry is deleted at once, so the next boot rebuilds instead of failing again.
   */
  onReadError?: () => void;
}

export interface LocalDatStoreOptions {
  ranged: Partial<Record<DatName, RangedDatInput>>;
  /** Dats read whole at boot. They are always resident; the store only answers for them. */
  whole?: Partial<Record<DatName, DatDatabase>>;
  /** LRU cap over every ranged dat's on-demand files (payload bytes). */
  residentCapBytes?: number;
  minResidentAgeMs?: number;
  now?: () => number;
  /** Runs once, when a read has failed twice (the store is `failed` from then on). */
  onFailed?: (error: Error) => void;
  /** Eager entries per `readMany` call. */
  eagerChunk?: number;
  /** Releases the OPFS lock: runs once, at `close()` or when the store fails (a dead store reads nothing more). */
  onClose?: () => void;
  /**
   * Runs once, the first time something asks a CLOSED store for a file it does not hold (the page closed it so a
   * files job could change the game files): the player must reload.
   */
  onUseAfterClose?: () => void;
}

/** What tests and probes can count. */
export interface LocalDatStoreCounters {
  /** Batches flushed (one per microtask with queued reads). */
  batches: number;
  /** `readMany` calls made for on-demand reads (the eager load is not counted). */
  readManyCalls: number;
  /** Entries those calls asked for. */
  readEntries: number;
  /** Arrival notifications sent (noteDatMissResolved), at most one per batch. */
  arrivalNotices: number;
  /** Reads re-tried after a re-open. */
  reopens: number;
}

interface Unit {
  bytes: number;
  touched: number;
  dat: DatName;
  ids: number[];
  /** The landblock, for a bundle unit. */
  bundle: number | null;
  /** Pinned (`pin`): never evicted, counted in `stats.pinnedBytes` and inside the cap. */
  pinned: boolean;
}

interface Job {
  dat: DatName;
  /** A file id, or a landblock number when `bundle`. */
  id: number;
  bundle: boolean;
  /** FetchPriority: lower runs first; Background never shares a batch with, or starts under, a foreground batch. */
  priority: FetchPriority;
  /** The unit this job loads (`unitKey`): a later, more urgent request for it raises `priority`. */
  unit: string;
  resolve(): void;
  reject(err: unknown): void;
}

class Ranged {
  readonly resident = new Map<number, Uint8Array>();
  /** The ids the eager load installed, in install order (what the index cache saves). */
  readonly eagerIds: number[] = [];
  generation = 0;
  reopening: Promise<void> | null = null;
  reader: LocalChainReader;
  readonly grouping: LocalDatGrouping;
  /** `input.onReadError`, spent at the first read error. */
  onReadError: (() => void) | undefined;
  constructor(readonly dat: DatName, readonly input: RangedDatInput) {
    this.onReadError = input.onReadError;
    this.reader = input.reader;
    this.grouping = input.grouping ?? 'file';
  }
  get directory(): LocalDatDirectory { return this.input.directory; }
  /** The landblock whose bundle holds `id`, or null. */
  bundleOf(id: number): number | null {
    if (this.grouping !== 'landblock') return null;
    const low = id & 0xffff;
    return low >= 0x0100 && low <= 0xfffe ? id >>> 16 : null;
  }
  bundleIds(lb: number): number[] {
    return this.directory.idsInRange(((lb << 16) | 0x0100) >>> 0, ((lb << 16) | 0xfffe) >>> 0);
  }
}

const unitKey = (dat: DatName, id: number, bundle: number | null): string => (bundle === null ? `f:${dat}:${id}` : `b:${dat}:${bundle}`);

const closedError = (): Error => new Error('the local game file store was closed');

/** A DatResidentSource that has no files: a role the player has no file for (the optional highres dat). */
function emptySource(): DatResidentSource {
  return { kind: 'resident', header: { blockSize: 0x400, dataSet: 0, dataSubset: 0, masterMapId: 0 }, get: () => null, has: () => false, listIds: () => [], count: 0, sizeOf: () => -1 };
}

export class LocalDatStore implements StreamingStore {
  readonly stats: DatStoreStats & { pinnedBytes: number } = {
    netObjects: 0, netBytes: 0, netReceivedBytes: 0, cacheObjects: 0, cacheBytes: 0, misses: 0, missesByType: {}, failures: 0, retries: 0, unresolvedMisses: 0,
    cacheMisses: 0, cacheReadMs: 0, cacheReadMaxMs: 0, inflateMs: 0, cacheHedges: 0, cacheHedgeWins: 0, cacheBypassReads: 0,
    residentBytes: 0, packBytes: 0, evictableBytes: 0, pinnedBytes: 0, evictions: 0, evictedBytes: 0, yields: 0, yieldedBytes: 0, stalls: 0,
  };
  readonly counters: LocalDatStoreCounters = { batches: 0, readManyCalls: 0, readEntries: 0, arrivalNotices: 0, reopens: 0 };
  /** The hosted store names its set here; a local store has no set (logs only). */
  readonly pointer = { set: 'local-files' } as const;
  /** Reads come off the player's own disk: nothing here is a download (PortalSpaceGate.downloadsInFlight leaves this store out of the power bar's "Download" count). */
  readonly local = true as const;

  private readonly ranged = new Map<DatName, Ranged>();
  private readonly whole = new Map<DatName, DatDatabase>();
  private readonly dbs = new Map<DatName, DatDatabase>();
  private readonly lru = new Map<string, Unit>();
  /** Unit keys that are pinned (`pin`), including ones not resident yet: they are pinned the moment they land. */
  private readonly pinnedUnits = new Set<string>();
  /** Queued, not yet dispatched jobs by unit, so a more urgent request can raise one's priority. */
  private readonly queuedByUnit = new Map<string, Job>();
  /** Foreground (not Background) batches running now: Background reads wait for them. */
  private foregroundBatches = 0;
  private readonly residentBundles = new Set<string>();
  private readonly fileLoads = new Map<FileKey, Promise<boolean>>();
  private readonly bundleLoads = new Map<string, Promise<void>>();
  private readonly scopes: MissScope[] = [];
  private readonly missedKeys = new Set<FileKey>();
  private readonly residentListeners = new Set<(key: FileKey) => void>();
  private readonly evictListeners = new Set<() => void>();
  private queue: Job[] = [];
  private flushScheduled = false;
  private jobsInFlight = 0;
  private failure: Error | null = null;
  private closed = false;
  /** Set when `open` has finished: a failure before that surfaces as `open`'s rejection, not through `onFailed`. */
  private opened = false;
  private readonly residentCap: number;
  private readonly minResidentAge: number;
  private readonly now: () => number;
  private readonly onFailed: ((error: Error) => void) | undefined;
  private onClose: (() => void) | undefined;
  private onUseAfterClose: (() => void) | undefined;
  private readonly eagerChunk: number;

  private constructor(opts: LocalDatStoreOptions) {
    this.residentCap = opts.residentCapBytes ?? DEFAULT_RESIDENT_CAP_BYTES;
    this.minResidentAge = opts.minResidentAgeMs ?? DEFAULT_MIN_RESIDENT_AGE_MS;
    this.now = opts.now ?? (() => Date.now());
    this.onFailed = opts.onFailed;
    this.onClose = opts.onClose;
    this.onUseAfterClose = opts.onUseAfterClose;
    this.eagerChunk = Math.max(1, opts.eagerChunk ?? DEFAULT_EAGER_CHUNK);
    for (const [dat, input] of Object.entries(opts.ranged) as Array<[DatName, RangedDatInput | undefined]>) {
      if (input) this.ranged.set(dat, new Ranged(dat, input));
    }
    for (const [dat, db] of Object.entries(opts.whole ?? {}) as Array<[DatName, DatDatabase | undefined]>) {
      if (db) this.whole.set(dat, db);
    }
  }

  /** Build the store and load every ranged dat's eager set. Rejects when an eager read fails twice. */
  static async open(opts: LocalDatStoreOptions): Promise<LocalDatStore> {
    const store = new LocalDatStore(opts);
    for (const r of store.ranged.values()) await store.loadEager(r);
    store.opened = true;
    return store;
  }

  /** Whether a read has failed twice: nothing more will load. */
  get failed(): boolean { return this.failure !== null; }
  get failureError(): Error | null { return this.failure; }

  /** Stop: queued reads reject, the lock (if any) is released. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const queued = this.queue;
    this.queue = [];
    this.queuedByUnit.clear();
    for (const j of queued) j.reject(new Error('the local game file store was closed'));
    this.releaseLock();
  }

  /** The OPFS lock goes back once, however the store ends (close, or a failure). */
  private releaseLock(): void {
    const f = this.onClose;
    this.onClose = undefined;
    try { f?.(); } catch { /* releasing never breaks the store */ }
  }

  /** Something wanted a file a closed store cannot load: tell the page once. */
  private noteClosedUse(): void {
    if (!this.closed || this.failure) return;
    const f = this.onUseAfterClose;
    this.onUseAfterClose = undefined;
    try { f?.(); } catch { /* a reporting hook never breaks the store */ }
  }

  // ── the DatStore surface ────────────────────────────────────────────────

  /** The DatDatabase over one dat: the whole one handed in, a streamed one over the directory, or an empty one. */
  db(dat: DatName): DatDatabase {
    let db = this.dbs.get(dat) ?? this.whole.get(dat);
    if (!db) {
      const r = this.ranged.get(dat);
      db = new DatDatabase(r ? this.residentSource(r) : emptySource());
      this.dbs.set(dat, db);
    }
    return db;
  }

  /** Is the file readable synchronously right now? A whole dat's files always are. */
  isResident(dat: DatName, id: number): boolean {
    id >>>= 0;
    const r = this.ranged.get(dat);
    if (r) return r.resident.has(id);
    return this.whole.get(dat)?.hasFile(id) ?? false;
  }

  /** A resident file's bytes (do not modify), without counting a miss or touching the LRU. Null when not resident. */
  peek(dat: DatName, id: number): Uint8Array | null {
    id >>>= 0;
    const r = this.ranged.get(dat);
    if (r) return r.resident.get(id) ?? null;
    const b = this.whole.get(dat)?.getFileData(id);
    return b ? new Uint8Array(b) : null;
  }

  /** Whether the file is in the dat. Exact: the directory is complete, so this never answers "maybe". */
  exists(dat: DatName, id: number): boolean {
    id >>>= 0;
    const r = this.ranged.get(dat);
    if (r) return r.directory.has(id);
    return this.whole.get(dat)?.hasFile(id) ?? false;
  }

  /** The cell ids of a landblock's bundle once it is resident ([] when not resident or it has none). */
  bundleIds(landblock: number): readonly number[] {
    const r = this.bundleDat();
    if (!r) return [];
    const lb = landblock & 0xffff;
    return this.isBundleResident(lb) ? r.bundleIds(lb) : [];
  }

  /** Whether a landblock's bundle (LandblockInfo + EnvCells) is resident, or it has none. */
  isBundleResident(landblock: number): boolean {
    const r = this.bundleDat();
    if (!r) return true;
    const lb = landblock & 0xffff;
    const key = unitKey(r.dat, 0, lb);
    if (this.residentBundles.has(key)) return true;
    const ids = r.bundleIds(lb);
    if (ids.length === 0 || ids.every((id) => r.resident.has(id))) {
      if (ids.length > 0) this.residentBundles.add(key);
      return true;
    }
    return false;
  }

  /** Make one file resident. Resolves true when resident, false when the dat has no such file. Rejects once the store has failed. */
  request(dat: DatName, id: number, priority: FetchPriority = FetchPriority.Prefetch): Promise<boolean> {
    id >>>= 0;
    if (this.isResident(dat, id)) return Promise.resolve(true);
    if (!this.exists(dat, id)) return Promise.resolve(false);
    if (this.failure || this.closed) { this.noteClosedUse(); return Promise.reject(this.failure ?? closedError()); }
    const r = this.ranged.get(dat);
    if (!r) return Promise.resolve(false);
    const key = fileKey(dat, id);
    const lb = r.bundleOf(id);
    const inflight = this.fileLoads.get(key);
    if (inflight) {
      this.raise(lb !== null ? unitKey(dat, 0, lb) : unitKey(dat, id, null), priority);
      return inflight;
    }
    const load = lb !== null ? this.loadBundle(r, lb, priority) : this.enqueue(dat, id, false, priority);
    const p = load.then(() => r.resident.has(id)).finally(() => this.fileLoads.delete(key));
    this.fileLoads.set(key, p);
    return p;
  }

  /** Make every key resident (absent files are skipped). Rejects once a read has failed twice. */
  async ensure(keys: Iterable<FileKey>, priority?: FetchPriority): Promise<void> {
    const ps: Promise<boolean>[] = [];
    for (const k of keys) {
      const { dat, id } = splitFileKey(k);
      if (!this.isResident(dat, id)) ps.push(this.request(dat, id, priority));
    }
    await Promise.all(ps);
  }

  /** Make a landblock's bundle resident (no-op for a block without one). */
  ensureBundle(landblock: number, priority: FetchPriority = FetchPriority.Prefetch): Promise<void> {
    const r = this.bundleDat();
    if (!r) return Promise.resolve();
    const lb = landblock & 0xffff;
    if (this.isBundleResident(lb)) return Promise.resolve();
    if (this.failure || this.closed) return Promise.reject(this.failure ?? closedError());
    return this.loadBundle(r, lb, priority);
  }

  /**
   * Keep these files for the session: their units are never evicted, and their bytes count inside the cap (the cap
   * covers pinned plus evictable bytes; only the evictable ones are taken). Files not resident yet are pinned when they
   * land. An eager file is permanent already and needs no pin. For the portal prefetch's roots (open.ts): one-shot
   * consumers (pre-world screens, chargen, a terrain rebuild) read them synchronously long after the boot.
   */
  pin(keys: Iterable<FileKey>): void {
    for (const k of keys) {
      const { dat, id } = splitFileKey(k);
      const r = this.ranged.get(dat);
      if (!r) continue;
      const lb = r.bundleOf(id >>> 0);
      const uk = lb === null ? unitKey(dat, id >>> 0, null) : unitKey(dat, 0, lb);
      this.pinnedUnits.add(uk);
      const unit = this.lru.get(uk);
      if (unit && !unit.pinned) {
        unit.pinned = true;
        this.stats.evictableBytes -= unit.bytes;
        this.stats.pinnedBytes += unit.bytes;
      }
    }
  }

  /** Called with each file key that becomes resident through a read. */
  onResident(listener: (key: FileKey) => void): () => void {
    this.residentListeners.add(listener);
    return () => this.residentListeners.delete(listener);
  }

  /** Called after the LRU evicted files (closure caches that assume residency only grows reset here). */
  onEvict(listener: () => void): () => void {
    this.evictListeners.add(listener);
    return () => this.evictListeners.delete(listener);
  }

  /** Start collecting misses; every open scope records each miss. */
  beginScope(): MissScope {
    const s = new MissScope();
    this.scopes.push(s);
    return s;
  }

  endScope(scope: MissScope): MissScope {
    const i = this.scopes.lastIndexOf(scope);
    if (i >= 0) this.scopes.splice(i, 1);
    return scope;
  }

  /** Run a synchronous build inside a miss scope. */
  scoped<T>(fn: () => T): { result: T; scope: MissScope } {
    const scope = this.beginScope();
    try {
      return { result: fn(), scope };
    } finally {
      this.endScope(scope);
    }
  }

  /** Reads queued or running that someone waits on (the power bar's "Download" count). */
  get activeLoads(): number { return this.jobsInFlight; }

  /** Files being loaded now. */
  get pendingFileLoads(): number { return this.fileLoads.size; }

  // ── internals ───────────────────────────────────────────────────────────

  /** The ranged dat grouped by landblock (the cell dat), if any. */
  private bundleDat(): Ranged | null {
    for (const r of this.ranged.values()) if (r.grouping === 'landblock') return r;
    return null;
  }

  private residentSource(r: Ranged): DatResidentSource {
    const store = this;
    const dir = r.directory;
    const h = dir.header;
    return {
      kind: 'resident',
      header: { blockSize: h.blockSize, dataSet: h.dataSet, dataSubset: h.dataSubset, masterMapId: h.masterMapId },
      get(id: number): ArrayBuffer | null {
        id >>>= 0;
        const u8 = r.resident.get(id);
        if (u8) {
          store.touch(r, id);
          return u8.slice().buffer as ArrayBuffer; // a fresh copy: no consumer ever holds bytes the LRU may drop
        }
        if (!dir.has(id)) return null;
        store.noteMiss(r.dat, id);
        return null;
      },
      has: (id: number) => dir.has(id >>> 0),
      isResident: (id: number) => r.resident.has(id >>> 0),
      listIds: (typePrefix?: number) => dir.listIds(typePrefix),
      get count(): number { return dir.count; },
      sizeOf: (id: number) => dir.sizeOf(id >>> 0),
    };
  }

  private loadBundle(r: Ranged, lb: number, priority: FetchPriority): Promise<void> {
    const key = unitKey(r.dat, 0, lb);
    let p = this.bundleLoads.get(key);
    if (!p) {
      p = this.enqueue(r.dat, lb, true, priority).finally(() => this.bundleLoads.delete(key));
      this.bundleLoads.set(key, p);
    } else {
      this.raise(key, priority);
    }
    return p;
  }

  /** A second, more urgent request for a unit still queued: the queued read takes the higher priority. */
  private raise(unit: string, priority: FetchPriority): void {
    const job = this.queuedByUnit.get(unit);
    if (!job || priority >= job.priority) return;
    job.priority = priority;
    this.scheduleFlush(); // a Background job held behind a foreground batch may be foreground now
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.queue.length === 0) return;
    this.flushScheduled = true;
    queueMicrotask(() => this.flush());
  }

  /** Queue one read for the batch the next microtask flushes. */
  private enqueue(dat: DatName, id: number, bundle: boolean, priority: FetchPriority): Promise<void> {
    this.jobsInFlight++;
    return new Promise<void>((resolve, reject) => {
      const unit = bundle ? unitKey(dat, 0, id) : unitKey(dat, id, null);
      const job: Job = {
        dat, id, bundle, priority, unit,
        resolve: () => { this.jobsInFlight--; resolve(); },
        reject: (e) => { this.jobsInFlight--; reject(e); },
      };
      this.queue.push(job);
      this.queuedByUnit.set(unit, job);
      this.scheduleFlush();
    });
  }

  /**
   * Dispatch the queued reads, one `readMany` per dat. Jobs run in priority order (Critical, then Prefetch). A Background
   * job never rides in a batch with a more urgent one and never starts while a foreground batch is running: it stays
   * queued and goes when the foreground work has settled (`batchSettled`), so a warm-fill cannot delay a Critical read.
   */
  private flush(): void {
    this.flushScheduled = false;
    const all = this.queue;
    if (all.length === 0) return;
    const foreground = all.filter((j) => j.priority < FetchPriority.Background);
    let jobs: Job[];
    const isForeground = foreground.length > 0;
    if (isForeground) {
      jobs = foreground;
      this.queue = all.filter((j) => j.priority >= FetchPriority.Background); // held until the foreground batches settle
    } else if (this.foregroundBatches === 0) {
      jobs = all;
      this.queue = [];
    } else {
      return; // only Background jobs, and a foreground batch is running: batchSettled flushes them
    }
    jobs.sort((a, b) => a.priority - b.priority); // stable: equal priorities keep their request order
    this.counters.batches++;
    const byDat = new Map<DatName, Job[]>();
    for (const j of jobs) {
      this.queuedByUnit.delete(j.unit);
      const list = byDat.get(j.dat);
      if (list) list.push(j); else byDat.set(j.dat, [j]);
    }
    for (const [dat, list] of byDat) {
      if (isForeground) this.foregroundBatches++;
      void this.runBatch(this.ranged.get(dat)!, list).finally(() => this.batchSettled(isForeground));
    }
  }

  private batchSettled(wasForeground: boolean): void {
    if (wasForeground) this.foregroundBatches--;
    if (this.foregroundBatches === 0) this.scheduleFlush();
  }

  /** One `readMany` for every job of one dat, then install, notify and settle. */
  private async runBatch(r: Ranged, jobs: Job[]): Promise<void> {
    const wanted = new Map<number, LocalDirEntry>();
    const bundles = new Map<number, number[]>();
    const singles: number[] = [];
    for (const j of jobs) {
      if (j.bundle) {
        const ids = r.bundleIds(j.id).filter((id) => !r.resident.has(id));
        bundles.set(j.id, ids);
        for (const id of ids) { const e = r.directory.find(id); if (e) wanted.set(id, e); }
      } else if (!r.resident.has(j.id)) {
        const e = r.directory.find(j.id);
        if (e) { wanted.set(j.id, e); singles.push(j.id); }
      }
    }
    let got = new Map<number, ArrayBuffer>();
    try {
      if (wanted.size > 0) {
        this.counters.readManyCalls++;
        this.counters.readEntries += wanted.size;
        got = await this.read(r, [...wanted.values()]);
      }
    } catch (e) {
      for (const j of jobs) j.reject(e);
      return;
    }
    if (this.closed) { for (const j of jobs) j.reject(closedError()); return; }
    const landed: number[] = [];
    let bytes = 0;
    const install = (id: number, unitIds: number[]): void => {
      const buf = got.get(id);
      if (!buf || r.resident.has(id)) return;
      r.resident.set(id, new Uint8Array(buf));
      unitIds.push(id);
      landed.push(id);
      bytes += buf.byteLength;
    };
    const now = this.now();
    for (const [lb, ids] of bundles) {
      const unitIds: number[] = [];
      for (const id of ids) install(id, unitIds);
      if (unitIds.length > 0) this.addUnit(unitKey(r.dat, 0, lb), { bytes: unitIds.reduce((n, id) => n + r.resident.get(id)!.byteLength, 0), touched: now, dat: r.dat, ids: unitIds, bundle: lb, pinned: false });
    }
    for (const id of singles) {
      const unitIds: number[] = [];
      install(id, unitIds);
      if (unitIds.length > 0) this.addUnit(unitKey(r.dat, id, null), { bytes: r.resident.get(id)!.byteLength, touched: now, dat: r.dat, ids: unitIds, bundle: null, pinned: false });
    }
    this.stats.cacheBytes += bytes;
    this.stats.cacheObjects += landed.length;
    let resolvedAMiss = false;
    for (const id of landed) {
      const key = fileKey(r.dat, id);
      if (this.missedKeys.delete(key)) resolvedAMiss = true;
      for (const l of this.residentListeners) {
        try { l(key); } catch { /* a listener never breaks the store */ }
      }
    }
    if (resolvedAMiss) {
      this.stats.unresolvedMisses = this.missedKeys.size;
      this.counters.arrivalNotices++;
      noteDatMissResolved();
    }
    this.evictIfOverCap();
    for (const j of jobs) j.resolve();
  }

  /** `readMany` with the one-retry-after-reopen policy; a second failure fails the store. */
  private async read(r: Ranged, entries: LocalDirEntry[]): Promise<Map<number, ArrayBuffer>> {
    if (this.failure) throw this.failure;
    const gen = r.generation;
    try {
      return await r.reader.readMany(entries);
    } catch (first) {
      if (this.failure) throw this.failure;
      this.stats.retries++;
      try {
        await this.reopen(r, gen, first);
        this.counters.reopens++;
        return await r.reader.readMany(entries);
      } catch (second) {
        // Only a read that still fails after the re-acquire retry shows the cache entry is at fault; a transient
        // error the retry survives keeps a good entry (dropping it would cost the next boot a directory rebuild).
        const onReadError = r.onReadError;
        if (onReadError) {
          r.onReadError = undefined;
          try { onReadError(); } catch { /* the cache cleanup never breaks a read */ }
        }
        throw this.fail(second, true);
      }
    }
  }

  private reopen(r: Ranged, gen: number, cause: unknown): Promise<void> {
    if (r.generation !== gen) return Promise.resolve(); // another read already re-opened it
    r.reopening ??= (async () => {
      if (!r.input.reopen) throw cause;
      r.reader = await r.input.reopen();
      r.generation++;
    })().finally(() => { r.reopening = null; });
    return r.reopening;
  }

  private fail(cause: unknown, report: boolean): Error {
    if (this.failure) return this.failure;
    const err = cause instanceof Error ? cause : new Error(String(cause));
    this.failure = err;
    this.stats.failures++;
    this.missedKeys.clear();
    this.stats.unresolvedMisses = 0;
    const queued = this.queue;
    this.queue = [];
    this.queuedByUnit.clear();
    for (const j of queued) j.reject(err);
    if (report && this.opened) {
      try { this.onFailed?.(err); } catch { /* a reporting hook never breaks the store */ }
    }
    // A dead store reads nothing more, so it must not keep blocking the exclusive repair jobs (re-download, import, move).
    this.releaseLock();
    return err;
  }

  /**
   * Load a ranged dat's eager set: the ids the caller already holds bytes for (`eagerBytes`) are installed as they are,
   * the rest are read sorted by file offset so neighbours merge, in chunks so the transient memory is bounded.
   */
  private async loadEager(r: Ranged): Promise<void> {
    const entries: LocalDirEntry[] = [];
    const have = new Map<number, ArrayBuffer>();
    for (const id of r.input.eager ?? []) {
      const e = r.directory.find(id >>> 0);
      if (!e) continue;
      const b = r.input.eagerBytes?.get(e.id >>> 0);
      if (b) have.set(e.id >>> 0, b); else entries.push(e);
    }
    entries.sort((a, b) => a.offset - b.offset || a.id - b.id);
    this.installEager(r, have);
    for (let at = 0; at < entries.length; at += this.eagerChunk) {
      this.installEager(r, await this.read(r, entries.slice(at, at + this.eagerChunk)));
    }
  }

  private installEager(r: Ranged, got: ReadonlyMap<number, ArrayBuffer>): void {
    let total = 0;
    for (const b of got.values()) total += b.byteLength;
    // One slab per chunk: 130,000 tiny ArrayBuffers cost far more than their bytes in per-object overhead.
    const slab = new Uint8Array(total);
    let pos = 0;
    for (const [id, b] of got) {
      slab.set(new Uint8Array(b), pos);
      r.resident.set(id, slab.subarray(pos, pos + b.byteLength));
      r.eagerIds.push(id);
      pos += b.byteLength;
    }
    this.stats.packBytes += total;
    this.stats.residentBytes += total;
    this.stats.cacheBytes += total;
    this.stats.cacheObjects += got.size;
  }

  /** Copies of a ranged dat's eager files, for the index cache to save (fresh buffers: the store's own stay untouched). */
  eagerSnapshot(dat: DatName): Map<number, ArrayBuffer> {
    const out = new Map<number, ArrayBuffer>();
    const r = this.ranged.get(dat);
    if (!r) return out;
    for (const id of r.eagerIds) { const u = r.resident.get(id); if (u) out.set(id, u.slice().buffer as ArrayBuffer); }
    return out;
  }

  // ── LRU over on-demand files ────────────────────────────────────────────

  private addUnit(key: string, unit: Unit): void {
    const old = this.lru.get(key);
    if (old) this.dropUnit(key, old);
    unit.pinned = this.pinnedUnits.has(key);
    this.lru.set(key, unit);
    if (unit.pinned) this.stats.pinnedBytes += unit.bytes; else this.stats.evictableBytes += unit.bytes;
    this.stats.residentBytes += unit.bytes;
  }

  private dropUnit(key: string, unit: Unit): void {
    this.lru.delete(key);
    if (unit.pinned) this.stats.pinnedBytes -= unit.bytes; else this.stats.evictableBytes -= unit.bytes;
    this.stats.residentBytes -= unit.bytes;
  }

  /** A read of a resident file: its unit becomes the most recently used. */
  private touch(r: Ranged, id: number): void {
    // LandblockInfo (low 0xFFFE) is eager and is no part of the EnvCell bundle unit: reading it must not keep the bundle alive.
    if (r.grouping === 'landblock' && (id & 0xffff) === 0xfffe) return;
    const lb = r.bundleOf(id);
    const key = lb === null ? unitKey(r.dat, id, null) : unitKey(r.dat, 0, lb);
    const unit = this.lru.get(key);
    if (!unit) return; // an eager file
    unit.touched = this.now();
    this.lru.delete(key);
    this.lru.set(key, unit);
  }

  /**
   * Over the cap (pinned plus evictable bytes): evict least-recently-used units down to EVICT_TO_FRACTION of it, oldest
   * first, never one used within minResidentAge (the cap is soft: a burst of recent files may exceed it until they age)
   * and never a pinned one (pinned bytes count toward the cap but are not taken). The evictable side keeps a floor of
   * EVICT_FLOOR_FRACTION of the cap whatever is pinned: if pinned bytes ever reach the cap (a Very High walk pins level-0
   * files), the on-demand cache still holds a working set instead of evicting every file the moment it ages.
   */
  private evictIfOverCap(): void {
    const floor = this.residentCap * EVICT_FLOOR_FRACTION;
    if (this.stats.evictableBytes + this.stats.pinnedBytes <= this.residentCap || this.stats.evictableBytes <= floor) return;
    const target = Math.max(this.residentCap * EVICT_TO_FRACTION - this.stats.pinnedBytes, floor); // of the evictable bytes
    const cutoff = this.now() - this.minResidentAge;
    let evicted = 0;
    for (const [key, unit] of this.lru) {
      if (unit.pinned) continue;
      if (this.stats.evictableBytes <= target || unit.touched > cutoff) break;
      this.dropUnit(key, unit);
      const r = this.ranged.get(unit.dat)!;
      for (const id of unit.ids) r.resident.delete(id);
      if (unit.bundle !== null) this.residentBundles.delete(unitKey(unit.dat, 0, unit.bundle));
      this.stats.evictions++;
      this.stats.evictedBytes += unit.bytes;
      evicted++;
    }
    if (evicted > 0) {
      for (const l of this.evictListeners) {
        try { l(); } catch { /* a listener never breaks the store */ }
      }
    }
  }

  /**
   * The keys of the misses not yet resolved, spelled as `__missTrace` spells them (`<dat>:<8 hex digits>`).
   * Read by the miss-sweep tool through `window.__missUnresolved` (open.ts, diag builds only).
   */
  unresolvedMissKeys(): string[] {
    const out: string[] = [];
    for (const k of this.missedKeys) { const { dat, id } = splitFileKey(k); out.push(`${dat}:${(id >>> 0).toString(16).padStart(8, '0')}`); }
    return out;
  }

  private noteMiss(dat: DatName, id: number): void {
    noteDatMiss();
    // Probe hook (tools/probe-stream-miss-sweep.ts): a page that sets window.__missTrace = [] gets each miss with the
    // stack that made it, to find render paths that read before their files land. Off otherwise.
    const trace = (globalThis as { __missTrace?: unknown[] }).__missTrace;
    if (Array.isArray(trace) && trace.length < 50_000) trace.push({ key: `${dat}:${id.toString(16).padStart(8, '0')}`, at: Date.now(), stack: new Error().stack ?? '' });
    this.stats.misses++;
    const t = dat === 'cell' ? `cell:${(id & 0xffff) === 0xfffe ? 'info' : 'envcell'}` : `${dat}:${(id >>> 24).toString(16).padStart(2, '0')}`;
    this.stats.missesByType[t] = (this.stats.missesByType[t] ?? 0) + 1;
    const key = fileKey(dat, id);
    for (const s of this.scopes) s.keys.add(key);
    if (this.failure || this.closed) { this.noteClosedUse(); return; } // nothing will land: the file stays null, and a waiter's ensure() rejects
    this.missedKeys.add(key);
    this.stats.unresolvedMisses = this.missedKeys.size;
    const settle = (): void => {
      if (this.missedKeys.delete(key)) this.stats.unresolvedMisses = this.missedKeys.size;
    };
    this.request(dat, id).then((ok) => { if (!ok) settle(); }, settle);
  }
}
