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
 *      already resolved, no UI art roots (portal is whole, so the HUD's art is resident), no chargen split.
 *
 * Any failure while opening is a LocalGameFileError, which the boot already words for the player (PatchScreen
 * patchFailureText). A read failure LATER (a second error after a re-open) goes to `onFailed`, once. highres is optional:
 * a missing or unreadable file there is an empty dat, as a player with no highres file has today.
 */
import { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { RegionDesc } from '@ac/dat-parser/file-types/RegionDesc.js';
import type { DatName } from '@ac/dat-parser/streaming/DatSetFormat.js';
import { DatClosure } from '../../dat/streaming/DatClosure.js';
import { type FileKey, FetchPriority } from '../../dat/streaming/DatStore.js';
import { type StreamBootPhases, type StreamingBootReport, type StreamingDats, rebuildOnArrival, whenResident } from '../../dat/streaming/StreamingDats.js';
import { folderProblemText, resolveActiveSource, type ActiveSource } from '../files/datSource.js';
import { exposeDebugGlobal } from '../../utils/debugGlobals.js';
import { LocalGameFileError } from '../files/localGameFileError.js';
import { LOCK_WAIT_MS, datsDir, localDatRefusal, openForVersion, type LocalDatDir, type SharedLockManager } from '../files/localSource.js';
import { DAT_FILE_NAMES, DATS_LOCK_NAME, type DatRole } from '../files/pins.js';
import { readDatState, type DatStateV1 } from '../files/state.js';
import { needsVersionCheck, recheckStoredVersions } from '../files/storedVersion.js';
import { LOCAL_DAT_PHASE, type LocalDatRole, type LocalDatRoleConfig, eagerIds, rolesWithMode } from './config.js';
import { buildLocalDatDirectory, readHeader } from './directory.js';
import { type IndexCacheDir, loadDatIndex, opfsDatIdentity, saveDatIndex } from './indexCache.js';
import { createLocalChainReader } from './reader.js';
import { LocalDatStore, type RangedDatInput } from './store.js';
import type { DatSlices, LocalChainReader, LocalDatDirectory } from './types.js';

export interface OpenLocalStreamingOptions {
  /** One role's whole bytes (main.ts: `loadEraDat(eraDatPlan.sources[role], ...)`). Called for every role the phase keeps whole. */
  readWhole(role: LocalDatRole): Promise<ArrayBuffer>;
  /** The whole portal is parsed: the boot can draw its splash while the ranged dats open. */
  onPortal?(portal: DatDatabase): void;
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
}

/**
 * The one place a ranged dat's directory and eager set come from (nothing else in the open path builds a directory).
 *
 * With an identity (OPFS: `opfsDatIdentity`; bound folder: `datSource.identity`, which includes a content sample), the
 * OPFS index cache (indexCache.ts) is tried first. A hit is used only when the live file's own header agrees with the
 * cached directory's (block size and file size: one small slice), and then costs no read of the directory or the eager
 * files. Anything else (no cache, no identity, a mismatch, a bad or absent cache file) builds from the file as before;
 * a build with an identity is returned with `saveAs`, so the caller saves it in the background. The cache is an
 * optimisation: nothing here can fail the boot, and no network is involved.
 */
async function obtainIndex(
  role: DatRole, file: DatSlices, identity: string | null, cfg: LocalDatRoleConfig, deps: OpenDeps,
): Promise<ObtainedIndex> {
  const useCache = identity !== null && deps.indexCache !== false;
  if (useCache) {
    const hit = await loadDatIndex(role, identity, deps.indexRoot).catch(() => null);
    if (hit) {
      let live: Awaited<ReturnType<typeof readHeader>> | null = null;
      try { live = await readHeader(file); } catch { /* not a dat any more: the build below reports it */ }
      const h = hit.directory.header;
      if (live && live.blockSize === h.blockSize && live.fileSize === h.fileSize) {
        return { directory: hit.directory, eager: eagerIds(hit.directory, cfg.eager), eagerBytes: hit.eager };
      }
    }
  }
  const directory = await (deps.buildDirectory ?? buildLocalDatDirectory)(file);
  return { directory, eager: eagerIds(directory, cfg.eager), ...(useCache ? { saveAs: identity } : {}) };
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

/** The shared lock, held until the returned function runs. Its wait ends at `signal` or after LOCK_WAIT_MS; a granted lock is never ended by either. */
async function holdSharedLock(locks: SharedLockManager, signal: AbortSignal | undefined): Promise<() => void> {
  if (signal?.aborted) throw new LocalGameFileError('Your game files are being updated in another tab. Close the other DreamWeave tab or wait, then reload.', 'busy');
  const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(LOCK_WAIT_MS) : undefined;
  const all = [signal, timeout].filter((x): x is AbortSignal => !!x);
  const wait = all.length <= 1 ? all[0] : typeof AbortSignal.any === 'function' ? AbortSignal.any(all) : all[0];
  return new Promise<() => void>((resolve, reject) => {
    locks.request(DATS_LOCK_NAME, { mode: 'shared', ...(wait ? { signal: wait } : {}) }, () => new Promise<void>((release) => resolve(release))).catch((e) => {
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
  const toSave: Array<{ role: DatRole; identity: string; directory: LocalDatDirectory }> = [];
  let releaseLock: (() => void) | null = null;
  try {
    if (rangedRoles.length > 0) {
      let source: ActiveSource = { kind: 'opfs', folder: null };
      try { source = await (deps.source ?? resolveActiveSource)(); } catch { /* no folder decision: OPFS, as before */ }
      if (source.kind === 'opfs') {
        const locks = deps.locks === undefined ? defaultLocks() : deps.locks;
        if (locks) releaseLock = await holdSharedLock(locks, opts.signal);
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
          };
          if (got.saveAs) toSave.push({ role, identity: got.saveAs, directory });
        } catch (e) {
          // highres is optional: without it the dat is empty and Very High draws the High level, as with no file today.
          if (role === 'highres') console.warn(`[AC:LocalDats] ${DAT_FILE_NAMES[role]} is not available (${(e as Error)?.message ?? e}); it will read as an empty dat`);
          else throw wrap(role, 'could not be opened', e);
        }
      }
    }
    const tDirs = performance.now();
    const release = releaseLock;
    const store = await LocalDatStore.open({
      ranged,
      whole,
      ...(deps.store ?? {}),
      onFailed: (err) => opts.onFailed?.(new LocalGameFileError(`the game files could not be read: ${err.message}`)),
      onClose: () => release?.(),
    }).catch((e: unknown) => { throw wrap('cell', 'could not be read', e); });
    const tOpen = performance.now();
    console.log(`[AC:LocalDats] opened: whole ${rolesWithMode(phase, 'whole').join('+')} in ${Math.round(tWhole - t0)} ms; ranged ${Object.keys(ranged).join('+')}`
      + ` directories ${Math.round(tDirs - tWhole)} ms, eager sets ${Math.round(tOpen - tDirs)} ms (${store.stats.packBytes} B, ${store.stats.cacheObjects} files)`);
    exposeMissUnresolved(store);
    scheduleIndexSaves(store, toSave, deps.indexRoot);
    return localStreamingDats(store, t0);
  } catch (e) {
    releaseLock?.();
    throw e;
  }
}

/**
 * Save the indexes that were built from the files (a cache miss) once the store holds their eager sets: in a later
 * task, never awaited, and any failure is swallowed (a full quota or a busy file only means the next boot builds again).
 */
function scheduleIndexSaves(
  store: LocalDatStore, list: ReadonlyArray<{ role: DatRole; identity: string; directory: LocalDatDirectory }>, root: IndexCacheDir | undefined,
): void {
  for (const { role, identity, directory } of list) {
    setTimeout(() => {
      try {
        void saveDatIndex(role, identity, directory, store.eagerSnapshot(role), root).catch(() => { /* an optimisation only */ });
      } catch { /* the snapshot itself failed: the same */ }
    }, 0);
  }
}

/** `window.__missUnresolved()`: the still-unresolved miss keys, beside `__missTrace` and `__datStream` (same gate: diag builds only). */
export function exposeMissUnresolved(store: Pick<LocalDatStore, 'unresolvedMissKeys'>, target?: Record<string, unknown> | null): boolean {
  const read = (): string[] => store.unresolvedMissKeys();
  return target === undefined ? exposeDebugGlobal('__missUnresolved', read) : exposeDebugGlobal('__missUnresolved', read, target);
}

/** The StreamingDats over an open store: the hosted set's surface, with nothing left to download or wait for. */
export function localStreamingDats(store: LocalDatStore, t0 = performance.now()): StreamingDats {
  let region: RegionDesc | null = null;
  let wantsHighRes: () => boolean = () => false;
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
    // The portal is whole, so every panel's art is resident already: there are no UI art roots to wait for.
    uiArtRoots: () => [],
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
