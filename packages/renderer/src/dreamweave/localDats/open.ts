/**
 * DreamWeave fork: open the player's own game files as a local streaming set (design: "Web client: stream game files
 * from local disk", 2026-12-12). The counterpart of `openStreamingDats` (dat/streaming/StreamingDats.ts) for files that
 * live on the player's disk: it returns the same `StreamingDats`, so every streaming hook in main.ts runs unchanged.
 *
 * What it does, in order (the roles' modes come from LOCAL_DAT_PHASE in config.ts):
 *   1. Whole roles (phase 1: portal, local) are read whole through `readWhole`, which main.ts backs with the same
 *      `loadEraDat` the whole boot uses, so the patch screen's label, the Cancel button and the lock wait behave as before.
 *   2. For ranged roles from an OPFS copy, it takes the files' Web Lock SHARED and HOLDS it for the page's life (a game tab
 *      is a reader: any number of them coexist, and only exclusive jobs - download, import, move, remove - are refused
 *      while one is open; workerCore.ts BUSY_MESSAGE says so). A bound game folder takes no lock, as `readLocalDat` does not.
 *   3. It resolves each ranged role's file the way `readLocalDat` does (a usable bound folder, else OPFS gated by state.json),
 *      builds its directory by slices (directory.ts), and opens the LocalDatStore, which loads the eager sets.
 *   4. It puts a `DatClosure` over the store and returns a `StreamingDats` with nothing left to wait for: `worldPacks`
 *      already resolved, no chargen split. With the portal whole (phase 1) there are no UI art roots, the HUD's art being
 *      resident. With the portal ranged (phase 2) Textures and Waves are not, so between the eager load and the return it
 *      makes resident every portal file the pre-world code reads synchronously (roots.ts names them), the way the
 *      hosted set's boot, world and ui packs do; the patch splash is built from a small early read before the eager load.
 *
 * Any failure while opening is a LocalGameFileError, which the boot already words for the player (PatchScreen
 * patchFailureText). A read failure LATER (a second error after a re-open) goes to `onFailed`, once. highres is optional:
 * a missing or unreadable file there is an empty dat, as a player with no highres file has today.
 */
import { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { RegionDesc } from '@ac/dat-parser/file-types/RegionDesc.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import type { DatName } from '@ac/dat-parser/streaming/DatSetFormat.js';
import { DatClosure } from '../../dat/streaming/DatClosure.js';
import { type FileKey, FetchPriority, fileKey, splitFileKey } from '../../dat/streaming/DatStore.js';
import { type StreamBootPhases, type StreamingBootReport, type StreamingDats, rebuildOnArrival, whenResident } from '../../dat/streaming/StreamingDats.js';
import { inWorldLayoutIds } from '../../dat/streaming/WorldSplit.js';
import { layoutArtIds } from '../../dat/streaming/DatClosure.js';
import { folderProblemText, resolveActiveSource, type ActiveSource } from '../files/datSource.js';
import { exposeDebugGlobal } from '../../utils/debugGlobals.js';
import { LocalGameFileError } from '../files/localGameFileError.js';
import { LOCK_WAIT_MS, datsDir, localDatRefusal, openForVersion, type LocalDatDir, type SharedLockManager } from '../files/localSource.js';
import { DAT_FILE_NAMES, DATS_LOCK_NAME, type DatRole } from '../files/pins.js';
import { readDatState, type DatStateV1 } from '../files/state.js';
import { needsVersionCheck, recheckStoredVersions } from '../files/storedVersion.js';
import { LOCAL_DAT_PHASE, type LocalDatRole, type LocalDatRoleConfig, eagerIds, rolesWithMode } from './config.js';
import { buildLocalDatDirectory, readHeader } from './directory.js';
import { type IndexCacheDir, dropDatIndex, loadDatIndex, opfsDatIdentity, saveDatIndex } from './indexCache.js';
import { sampleFingerprint, type SampleableFile } from '../files/sampleFingerprint.js';
import { createLocalChainReader } from './reader.js';
import { registerLocalFilesSession } from './session.js';
import { planKeys, planPortalRoots, readSplashSubset, registerMasterProperty, terrainRootIds } from './roots.js';
import { LocalDatStore, type RangedDatInput } from './store.js';
import type { DatSlices, LocalChainReader, LocalDatDirectory, LocalDatHeader } from './types.js';

export interface OpenLocalStreamingOptions {
  /** One role's whole bytes (main.ts: `loadEraDat(eraDatPlan.sources[role], ...)`). Called for every role the phase keeps whole. */
  readWhole(role: LocalDatRole): Promise<ArrayBuffer>;
  /**
   * The portal's splash files are readable: the boot can draw its splash while the rest opens. Phase 1: the whole portal,
   * parsed. Phase 2: a small set read straight from the file (`readSplashSubset`) before the eager load, which is long.
   */
  onPortal?(portal: DatFileSource): void;
  /** Whether the Very High texture level is wanted now (main.ts's own `wantsHighRes`): the prefetch then also takes each texture's highres level. */
  wantsHighRes?: () => boolean;
  /** GameUI's preload art ids (`GameUI.preloadTextureIds`), prefetched in phase 2. */
  preloadTextureIds?: () => readonly number[];
  /** Phase 2: what the portal prefetch made resident (the sweep tool and the tests read it). */
  onPrefetch?(report: PortalPrefetchReport): void;
  /** A read failed twice after the store opened: the player must reload. Runs once. */
  onFailed?(err: LocalGameFileError): void;
  /** The boot's own abort (the patch Cancel): ends the wait for the files' lock. */
  signal?: AbortSignal;
  /** The phase table (default LOCAL_DAT_PHASE); tests pass their own. */
  phase?: Readonly<Record<LocalDatRole, LocalDatRoleConfig>>;
  /** Test seams; the defaults are the real browser services. */
  deps?: OpenDeps;
}

export interface OpenDeps {
  source?: () => Promise<ActiveSource>;
  locks?: SharedLockManager | null;
  /** The OPFS root (default `navigator.storage.getDirectory()`). */
  root?: LocalDatDir;
  buildDirectory?: (file: DatSlices) => Promise<LocalDatDirectory>;
  createReader?: (file: DatSlices, directory: LocalDatDirectory) => LocalChainReader;
  /** The OPFS root the index cache reads and writes (default `navigator.storage.getDirectory()`); tests pass a fake. */
  indexRoot?: IndexCacheDir;
  /** False: never read or write the index cache (default true). */
  indexCache?: boolean;
  /** Passed to the store (tests: a small cap, a fake clock). */
  store?: { residentCapBytes?: number; minResidentAgeMs?: number; now?: () => number; eagerChunk?: number };
}

/** What obtainIndex found: the directory, the eager ids, and (a cache hit) the eager files' bytes already in hand. */
interface ObtainedIndex {
  directory: LocalDatDirectory;
  eager: number[];
  /** Set on a cache hit: the store installs these instead of reading them from the dat. */
  eagerBytes?: ReadonlyMap<number, ArrayBuffer>;
  /** Set when the index was built from the file and can be saved once the store holds its eager set. */
  saveAs?: string;
  /** Set on a cache hit: the identity the entry is stored under (deleted again if a read from this directory fails). */
  cachedAs?: string;
}

/**
 * The one place a ranged dat's directory and eager set come from (nothing else in the open path builds a directory).
 *
 * With an identity (OPFS: `opfsDatIdentity`; bound folder: `datSource.identity`, whose recorded content sample is replaced
 * here by the live file's own sample), the OPFS index cache (indexCache.ts) is tried first. A hit is used only when
 * the live file's whole header (block size, file size, data set, subset, master map, tree root) agrees with the cached
 * directory's (one small slice), and then costs no read of the directory or the eager files. Anything else (no cache,
 * no identity, a mismatch, a bad or absent cache file) builds from the file as before; a build with an identity is
 * returned with `saveAs`, so the caller saves it in the background. A hit that later fails a read is deleted (see
 * `onReadError` where the store input is built). The cache is an optimisation: nothing here can fail the boot, and no
 * network is involved.
 */
async function obtainIndex(
  role: DatRole, file: DatSlices, identity: string | null, cfg: LocalDatRoleConfig, deps: OpenDeps,
): Promise<ObtainedIndex> {
  let id = deps.indexCache === false ? null : identity;
  if (id !== null && id.startsWith('folder:')) {
    // A bound folder's identity carries the content sample the folder check RECORDED, and a file whose size and
    // modified time still match is trusted without reading it. A same-size swap with its time restored would
    // therefore keep the old identity: read the live sample now and put it in the identity, so such a swap is a miss.
    try {
      id = `${id.slice(0, id.lastIndexOf(':') + 1)}${await sampleFingerprint(file as unknown as SampleableFile)}`;
    } catch { id = null; }
  }
  if (id !== null) {
    const hit = await loadDatIndex(role, id, deps.indexRoot).catch(() => null);
    if (hit) {
      let live: LocalDatHeader | null = null;
      try { live = await readHeader(file); } catch { /* not a dat any more: the build below reports it */ }
      if (live && sameHeader(live, hit.directory.header)) {
        return { directory: hit.directory, eager: eagerIds(hit.directory, cfg.eager), eagerBytes: hit.eager, cachedAs: id };
      }
    }
  }
  const directory = await (deps.buildDirectory ?? buildLocalDatDirectory)(file);
  return { directory, eager: eagerIds(directory, cfg.eager), ...(id !== null ? { saveAs: id } : {}) };
}

/** Every field the directory's header carries, not only the sizes: a swapped file nearly always moves its tree root. */
function sameHeader(a: LocalDatHeader, b: LocalDatHeader): boolean {
  return a.blockSize === b.blockSize && a.fileSize === b.fileSize && a.dataSet === b.dataSet && a.dataSubset === b.dataSubset
    && a.masterMapId === b.masterMapId && a.bTreeRoot === b.bTreeRoot;
}

/** A role's file and the way to get it again. */
interface FileHandle {
  file: DatSlices;
  /** Names this exact file for the index cache; null when nothing vouches for it (no cache then). */
  identity: string | null;
  reopen(): Promise<DatSlices>;
}

const wrap = (role: DatRole, what: string, e: unknown): LocalGameFileError =>
  e instanceof LocalGameFileError ? e : new LocalGameFileError(`${DAT_FILE_NAMES[role]} ${what}: ${(e as Error)?.message ?? e}`);

function defaultLocks(): SharedLockManager | null {
  const l = typeof navigator !== 'undefined' ? (navigator as { locks?: SharedLockManager }).locks : undefined;
  return l ?? null;
}

/** A held lock: `release` gives it back; `released` settles once the browser has really released it. */
interface HeldLock {
  release: () => void;
  released: Promise<void>;
}

/** The shared lock, held until `release` runs. Its wait ends at `signal` or after LOCK_WAIT_MS; a granted lock is never ended by either. */
async function holdSharedLock(locks: SharedLockManager, signal: AbortSignal | undefined): Promise<HeldLock> {
  if (signal?.aborted) throw new LocalGameFileError('Your game files are being updated in another tab. Close the other DreamWeave tab or wait, then reload.', 'busy');
  const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(LOCK_WAIT_MS) : undefined;
  const all = [signal, timeout].filter((x): x is AbortSignal => !!x);
  const wait = all.length <= 1 ? all[0] : typeof AbortSignal.any === 'function' ? AbortSignal.any(all) : all[0];
  let settle!: () => void;
  const released = new Promise<void>((r) => { settle = r; });
  return new Promise<HeldLock>((resolve, reject) => {
    const done = locks.request(DATS_LOCK_NAME, { mode: 'shared', ...(wait ? { signal: wait } : {}) }, () => new Promise<void>((release) => resolve({ release, released })));
    done.then(settle, settle);
    done.catch((e) => {
      if ((e as { name?: string })?.name === 'AbortError') {
        reject(new LocalGameFileError('Your game files are being updated in another tab. Close the other DreamWeave tab or wait, then reload.', 'busy'));
      } else reject(e);
    });
  });
}

/** What the boot knows about where the files are, resolved once. */
async function fileResolver(source: ActiveSource, root: LocalDatDir | undefined): Promise<(role: DatRole) => Promise<FileHandle>> {
  if (source.kind === 'folder') {
    return async (role) => {
      const file = await source.fileFor(role); // its own refusals are LocalGameFileErrors already
      return { file, identity: source.identity?.(role) ?? null, reopen: () => source.fileFor(role) };
    };
  }
  // OPFS: state.json decides, exactly as readLocalDat does.
  const recorded = await readDatState(root as never);
  let state: DatStateV1 | null = recorded;
  if (recorded && needsVersionCheck(recorded)) state = (await recheckStoredVersions(recorded, (r) => openForVersion(root, r))).view;
  const recheck = state;
  return async (role) => {
    const refusal = localDatRefusal(role, recheck);
    if (refusal) throw new LocalGameFileError(source.folder ? `${refusal}; ${folderProblemText(source.folder)}` : refusal);
    const open = async (): Promise<DatSlices> => {
      try {
        const file = await (await (await datsDir(root)).getFileHandle(DAT_FILE_NAMES[role])).getFile();
        if (file.size !== recheck!.files[role]!.size) {
          throw new LocalGameFileError(`${DAT_FILE_NAMES[role]} on disk is ${file.size} bytes but the game-file record says ${recheck!.files[role]!.size}`);
        }
        return file as unknown as DatSlices;
      } catch (e) {
        throw wrap(role, 'could not be read', e);
      }
    };
    return { file: await open(), identity: opfsDatIdentity(recheck!, role), reopen: open };
  };
}

const ZERO_PHASES: StreamBootPhases = {
  pointerMs: 0, pointerTries: 0, pointerBytes: 0, dirMs: 0, manifestMs: 0, packsMs: 0, splashMs: 0, layoutMs: 0, artMs: 0, artFiles: 0, hasMs: 0,
  cacheReadMs: 0, cacheReadMaxMs: 0, cacheMisses: 0, inflateMs: 0, retries: 0, failures: 0, rcvBytes: 0, lagMs: 0, lagMaxMs: 0, hiddenMs: 0,
  hedges: 0, hedgeWins: 0, prerenderMs: 0, splitMs: 0, hasTimeouts: 0, bypassReads: 0, cacheBypassed: 0,
};

/** Open the player's files as a local streaming set. Rejects with a LocalGameFileError the boot words for the player. */
export async function openLocalStreamingDats(opts: OpenLocalStreamingOptions): Promise<StreamingDats> {
  const t0 = performance.now();
  const phase = opts.phase ?? LOCAL_DAT_PHASE;
  const deps = opts.deps ?? {};
  const whole: Partial<Record<DatName, DatDatabase>> = {};
  for (const role of rolesWithMode(phase, 'whole')) {
    whole[role] = new DatDatabase(await opts.readWhole(role));
    if (role === 'portal' && whole.portal) opts.onPortal?.(whole.portal);
  }
  const tWhole = performance.now();

  const rangedRoles = rolesWithMode(phase, 'ranged');
  const ranged: Partial<Record<DatName, RangedDatInput>> = {};
  const toSave: Array<{ role: DatRole; identity: string; directory: LocalDatDirectory; withEager: boolean }> = [];
  let held: HeldLock | null = null;
  try {
    if (rangedRoles.length > 0) {
      let source: ActiveSource = { kind: 'opfs', folder: null };
      try { source = await (deps.source ?? resolveActiveSource)(); } catch { /* no folder decision: OPFS, as before */ }
      if (source.kind === 'opfs') {
        const locks = deps.locks === undefined ? defaultLocks() : deps.locks;
        if (locks) held = await holdSharedLock(locks, opts.signal);
      }
      const resolve = await fileResolver(source, deps.root);
      const makeReader = deps.createReader ?? ((file, d) => createLocalChainReader(file, d.header));
      for (const role of rangedRoles) {
        try {
          const { file, identity, reopen } = await resolve(role);
          const got = await obtainIndex(role, file, identity, phase[role], deps)
            .catch((e: unknown) => { throw wrap(role, 'is not a readable game data file', e); });
          const { directory } = got;
          ranged[role] = {
            directory,
            reader: makeReader(file, directory),
            reopen: async () => makeReader(await reopen(), directory),
            eager: got.eager,
            ...(got.eagerBytes ? { eagerBytes: got.eagerBytes } : {}),
            grouping: phase[role].grouping,
            // A directory that came from the cache and then fails a read is the cache's fault until proven otherwise:
            // delete the entry now, so the next boot rebuilds from the file instead of failing the same way again.
            ...(got.cachedAs ? { onReadError: () => { void dropDatIndex(role, got.cachedAs!, deps.indexRoot); } } : {}),
          };
          if (got.saveAs) toSave.push({ role, identity: got.saveAs, directory, withEager: phase[role].cacheEagerBytes !== false });
          // Phase 2: the splash draws from a small read of its own files, now, while the eager set below loads.
          if (role === 'portal' && phase.portal.prefetchRoots && opts.onPortal) {
            const reader = ranged[role]!.reader;
            try { opts.onPortal(await readSplashSubset(directory, reader)); } catch (e) {
              console.warn('[AC:LocalDats] the early splash read failed; the splash waits for the prefetch:', e);
            }
          }
        } catch (e) {
          // highres is optional: without it the dat is empty and Very High draws the High level, as with no file today.
          if (role === 'highres') console.warn(`[AC:LocalDats] ${DAT_FILE_NAMES[role]} is not available (${(e as Error)?.message ?? e}); it will read as an empty dat`);
          else throw wrap(role, 'could not be opened', e);
        }
      }
    }
    const tDirs = performance.now();
    const lock = held;
    const store = await LocalDatStore.open({
      ranged,
      whole,
      ...(deps.store ?? {}),
      onFailed: (err) => opts.onFailed?.(new LocalGameFileError(`the game files could not be read: ${err.message}`, 'unreadable')),
      onUseAfterClose: () => opts.onFailed?.(new LocalGameFileError('the game files were closed for a files job; the page must be reloaded', 'unreadable')),
      onClose: () => lock?.release(),
    }).catch((e: unknown) => { throw wrap('cell', 'could not be read', e); });
    const tOpen = performance.now();
    console.log(`[AC:LocalDats] opened: whole ${rolesWithMode(phase, 'whole').join('+')} in ${Math.round(tWhole - t0)} ms; ranged ${Object.keys(ranged).join('+')}`
      + ` directories ${Math.round(tDirs - tWhole)} ms, eager sets ${Math.round(tOpen - tDirs)} ms (${store.stats.packBytes} B, ${store.stats.cacheObjects} files)`);
    exposeMissUnresolved(store);
    // The front door's Move to a folder / Remove browser copy run in this tab: it closes the store before them (session.ts).
    registerLocalFilesSession({ close: async () => { store.close(); await lock?.released; } });
    scheduleIndexSaves(store, toSave, deps.indexRoot);
    const sd = localStreamingDats(store, t0, { wantsHighRes: opts.wantsHighRes, portalRanged: ranged.portal !== undefined });
    if (ranged.portal && phase.portal.prefetchRoots) {
      // Awaited first, then reported: `opts.onPrefetch?.(await ...)` would skip the prefetch itself when no one listens.
      let report: PortalPrefetchReport;
      try { report = await prefetchPortalRoots(sd, opts, (keys) => store.pin(keys)); } catch (e) { store.close(); throw e; }
      opts.onPrefetch?.(report);
    }
    return sd;
  } catch (e) {
    held?.release();
    throw e;
  }
}

/**
 * Save the indexes that were built from the files (a cache miss) once the store holds their eager sets: in a later
 * task, never awaited, and any failure is swallowed (a full quota or a busy file only means the next boot builds again).
 */
function scheduleIndexSaves(
  store: LocalDatStore, list: ReadonlyArray<{ role: DatRole; identity: string; directory: LocalDatDirectory; withEager: boolean }>, root: IndexCacheDir | undefined,
): void {
  for (const { role, identity, directory, withEager } of list) {
    setTimeout(() => {
      try {
        // `withEager` false (phase 2's portal): the directory only; a boot then reads the eager files from the dat itself.
        void saveDatIndex(role, identity, directory, withEager ? store.eagerSnapshot(role) : new Map(), root).catch(() => { /* an optimisation only */ });
      } catch { /* the snapshot itself failed: the same */ }
    }, 0);
  }
}

/** `window.__missUnresolved()`: the still-unresolved miss keys, beside `__missTrace` and `__datStream` (same gate: diag builds only). */
export function exposeMissUnresolved(store: Pick<LocalDatStore, 'unresolvedMissKeys'>, target?: Record<string, unknown> | null): boolean {
  const read = (): string[] => store.unresolvedMissKeys();
  return target === undefined ? exposeDebugGlobal('__missUnresolved', read) : exposeDebugGlobal('__missUnresolved', read, target);
}

export interface LocalStreamingDatsOptions {
  /** The boot's own answer to "is the highres level wanted" until main.ts wires `setWantsHighRes`. */
  wantsHighRes?: (() => boolean) | undefined;
  /** The portal is ranged (phase 2): the HUD's art is not resident by itself, so `uiArtRoots` names it (as the hosted set does). */
  portalRanged?: boolean;
}

/**
 * What the portal prefetch (phase 2) makes resident before the open returns, and what it cost: logged once, and the
 * numbers the sweep tool reads back. Counts are files and payload bytes the store held before and after, so an eager
 * file or one already resident counts nothing.
 */
export interface PortalPrefetchReport {
  roots: number;
  splashRoots: number;
  preworldRoots: number;
  worldRoots: number;
  files: number;
  bytes: number;
  /** The store's pinned bytes after the prefetch (`LocalDatStore.stats.pinnedBytes`; 0 for a store that cannot pin). */
  pinnedBytes: number;
  ms: number;
  /** A group that could not be planned or an ensure that failed; the boot goes on and those files stream on first miss. */
  problems: string[];
}

/**
 * Every file the closure walk reaches from these roots that is resident now (a breadth-first walk over the cached edges; a
 * file that is not resident has no edges, so what is missing ends the branch). `complete` is false when any reached file is
 * not resident. Used after a failed walk: `ensure` returns nothing when it rejects, but what did land must still be pinned.
 */
function reachedResident(sd: StreamingDats, roots: Iterable<FileKey>): { keys: Set<FileKey>; complete: boolean } {
  const keys = new Set<FileKey>();
  let complete = true;
  const queue = [...roots];
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i];
    if (keys.has(k)) continue;
    const { dat, id } = splitFileKey(k);
    if (!sd.store.isResident(dat, id)) { complete = false; continue; }
    keys.add(k);
    for (const c of sd.closure.edges(k)) queue.push(c);
  }
  return { keys, complete };
}

/**
 * Phase 2: make resident every portal file the pre-world code reads synchronously (roots.ts), then return. A problem is
 * logged and never fails the boot: what is missing streams on its first miss, through the hooks the hosted set already has.
 * The one exception is the terrain: TerrainRenderer builds its materials once, from what is resident at that moment, and never
 * again, so a terrain root that did not make it fails the open as a LocalGameFileError (loud) instead of drawing flat ground.
 */
export async function prefetchPortalRoots(
  sd: StreamingDats, opts: Pick<OpenLocalStreamingOptions, 'preloadTextureIds' | 'wantsHighRes'>, pin: (keys: Iterable<FileKey>) => void = () => undefined,
): Promise<PortalPrefetchReport> {
  const t0 = performance.now();
  const problems: string[] = [];
  let terrainUnplanned = false;
  const plan = planPortalRoots(
    { portal: sd.portal, local: sd.local, ...(opts.preloadTextureIds ? { preloadTextureIds: opts.preloadTextureIds } : {}) },
    (group, err) => {
      if (group === 'terrain' || group === 'landscape') terrainUnplanned = true;
      problems.push(`${group}: ${(err as Error)?.message ?? err}`); console.warn(`[AC:LocalDats] prefetch: ${group} could not be planned:`, err);
    },
  );
  const keys = planKeys(plan);
  const before = { files: sd.store.stats.cacheObjects, bytes: sd.store.stats.cacheBytes };
  // Pinned: these are one-shot consumers' inputs (pre-world screens, chargen after a logout, a terrain rebuild on a settings
  // toggle) that read them synchronously long after the boot and re-ensure nothing, so the LRU must never take them.
  // The Very High walk takes level 0 of every texture it reaches, but the landscape kind never draws that level: those roots
  // are walked first with the highres level off, so their (large) level-0 files are neither fetched nor pinned.
  const landscape = new Set(plan.landscape.map((id) => fileKey('portal', id)));
  const wantsHigh = opts.wantsHighRes?.() === true;
  const batches: FileKey[][] = wantsHigh && landscape.size > 0 ? [[...landscape], keys.filter((k) => !landscape.has(k))] : [keys];
  const reached = new Set<FileKey>();
  let failed = false;
  for (const [i, batch] of batches.entries()) {
    const highresOff = wantsHigh && batches.length === 2 && i === 0;
    if (highresOff) sd.setWantsHighRes(() => false);
    try {
      const walked = await sd.closure.ensure(batch, FetchPriority.Prefetch); // the hosted set's prefetch priority for these
      for (const k of walked.keys) reached.add(k);
    } catch (e) {
      failed = true;
      problems.push(`ensure: ${(e as Error)?.message ?? e}`);
      console.warn('[AC:LocalDats] prefetch: a read failed; the files not resident stream on first use', e);
      // ensure() hands back nothing when it rejects: pin the roots (a unit not landed yet is pinned when it does) and every
      // file the walk got to, so a partial prefetch is not evicted by the first overfill.
      pin(batch);
      for (const k of reachedResident(sd, batch).keys) reached.add(k);
    } finally {
      if (highresOff) sd.setWantsHighRes(opts.wantsHighRes ?? (() => false));
    }
  }
  pin(reached);
  const terrainIds = terrainRootIds(sd.portal);
  if (terrainUnplanned || (failed && !reachedResident(sd, terrainIds.map((id) => fileKey('portal', id))).complete)) {
    throw new LocalGameFileError(`the terrain textures could not be read from your game files (${problems.join('; ')})`, 'unreadable');
  }
  const report: PortalPrefetchReport = {
    roots: keys.length, splashRoots: plan.splash.length, preworldRoots: plan.preworld.length, worldRoots: plan.world.length,
    files: sd.store.stats.cacheObjects - before.files, bytes: sd.store.stats.cacheBytes - before.bytes,
    pinnedBytes: (sd.store.stats as { pinnedBytes?: number }).pinnedBytes ?? 0,
    ms: Math.round(performance.now() - t0), problems,
  };
  console.log(`[AC:LocalDats] portal prefetch: ${report.roots} roots (splash ${report.splashRoots}, pre-world ${report.preworldRoots}, world ${report.worldRoots}) -> ${report.files} files, ${report.bytes} B (${report.pinnedBytes} B pinned) in ${report.ms} ms${problems.length ? `; ${problems.length} problem(s)` : ''}`);
  return report;
}

/** The in-world layouts' art as closure roots, computed once (StreamingDats.uiArtRoots; the hosted set's own derivation). */
function uiArtRootsOf(store: LocalDatStore): () => readonly FileKey[] {
  let memo: FileKey[] | null = null;
  return () => {
    if (memo) return memo;
    registerMasterProperty(store.db('portal'));
    const local = store.db('local');
    memo = layoutArtIds(local, inWorldLayoutIds(local)).filter((id) => store.exists('portal', id)).map((id) => fileKey('portal', id));
    return memo;
  };
}

/** The StreamingDats over an open store: the hosted set's surface, with nothing left to download or wait for. */
export function localStreamingDats(store: LocalDatStore, t0 = performance.now(), opts: LocalStreamingDatsOptions = {}): StreamingDats {
  let region: RegionDesc | null = null;
  let wantsHighRes: () => boolean = opts.wantsHighRes ?? (() => false);
  const closure = new DatClosure(store, { regionDesc: () => region, wantsHighRes: () => wantsHighRes() });
  const phases: StreamBootPhases = { ...ZERO_PHASES };
  const bootReport: StreamingBootReport = {
    netBytes: 0, netObjects: 0, cacheBytes: store.stats.cacheBytes, cacheObjects: store.stats.cacheObjects, preWorldArtFiles: 0,
    ms: Math.round(performance.now() - t0), worldCached: true, worldCacheMs: 0, phases,
  };
  return {
    store,
    closure,
    portal: store.db('portal'),
    cell: store.db('cell'),
    local: store.db('local'),
    highres: store.db('highres'),
    setRegionDesc: (r) => { region = r; },
    setWantsHighRes: (fn) => { wantsHighRes = fn; },
    buildOrRebuild<T>(build: () => T, rebuild: () => void, roots: readonly FileKey[] = []): T {
      const { result, scope } = store.scoped(build);
      if (scope.missed) void rebuildOnArrival(store, closure, scope, rebuild, roots);
      return result;
    },
    pendingFor(probe: () => unknown, roots: readonly FileKey[] = []): Promise<void> | null {
      const { scope } = store.scoped(probe);
      if (!scope.missed) return null;
      return Promise.all([whenResident(store, scope), closure.ensure(roots, FetchPriority.Critical)]).then(() => undefined);
    },
    // Phase 1: the portal is whole, so every panel's art is resident already: there are no UI art roots to wait for.
    // Phase 2: the in-world layouts' art (textures are on disk), as the hosted set names it: the login gate holds for these
    // until they are resident, which also refetches any the LRU dropped since the prefetch.
    uiArtRoots: opts.portalRanged ? uiArtRootsOf(store) : () => [],
    chargenArtReady: null,
    wantChargenArt: () => undefined,
    chargenArtDeferred: () => false,
    worldSplit: false,
    prefetchUiArt: () => Promise.resolve(),
    uiArtReady: Promise.resolve(),
    worldPacks: Promise.resolve(),
    worldPacksResident: () => true,
    bootReport,
  };
}
