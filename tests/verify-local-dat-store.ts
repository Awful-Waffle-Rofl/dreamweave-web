/**
 * Local dat streaming: the store (dreamweave/localDats/store.ts), the decision function and phase table
 * (config.ts) and the open path (open.ts). Fake directories and readers cover the contracts (miss then arrival,
 * batching, eviction, failure, the shared lock); one real-dat case opens the store over cell.dat through a Node slice
 * adapter and compares what a streamed DatDatabase returns with the whole-file DatDatabase. Real dats absent -> that
 * case skips (dataPath honours ACJS_DAT_DIR).
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { onDatMissResolved } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { FetchPriority, fileKey } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { downloadsInFlight } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { LocalGameFileError } from '../packages/renderer/src/dreamweave/files/localGameFileError.js';
import { OPFS_DATS_DIR, STATE_FILE_NAME, DAT_FILE_NAMES, DAT_PINS, DATS_LOCK_NAME, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, serializeDatState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import type { LocalDatDir, SharedLockManager } from '../packages/renderer/src/dreamweave/files/localSource.js';
import {
  ITERATION_RECORD_ID, LOCAL_DAT_PHASE, LOCAL_DAT_STREAM_DEFAULT, eagerIds, localStreamApplies, localStreamEnabled, rolesWithMode,
  type LocalDatRole, type LocalDatRoleConfig,
} from '../packages/renderer/src/dreamweave/localDats/config.js';
import { buildLocalDatDirectory } from '../packages/renderer/src/dreamweave/localDats/directory.js';
import { localFilesNeedReload, releaseLocalFilesForJob } from '../packages/renderer/src/dreamweave/localDats/session.js';
import { exposeMissUnresolved, localStreamingDats, openLocalStreamingDats } from '../packages/renderer/src/dreamweave/localDats/open.js';
import { setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';
import { createLocalChainReader } from '../packages/renderer/src/dreamweave/localDats/reader.js';
import { LocalDatStore, type RangedDatInput } from '../packages/renderer/src/dreamweave/localDats/store.js';
import type { DatSlices, LocalChainReader, LocalDatDirectory, LocalDirEntry } from '../packages/renderer/src/dreamweave/localDats/types.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

// ---- fakes -----------------------------------------------------------------------------------------------------

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** The deterministic payload of a fake file. */
function payloadOf(id: number, size: number): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (id + i * 7) & 0xff;
  return b;
}

function fakeDirectory(files: Array<{ id: number; size: number }>): LocalDatDirectory {
  const sorted = [...files].sort((a, b) => a.id - b.id);
  const byId = new Map(sorted.map((f, i) => [f.id >>> 0, { id: f.id >>> 0, offset: 0x400 + i * 4096, size: f.size, bitFlags: 0 } as LocalDirEntry]));
  const ids = sorted.map((f) => f.id >>> 0);
  return {
    header: { blockSize: 0x100, fileSize: 1 << 20, dataSet: 2, dataSubset: 1, masterMapId: 0x25000000, bTreeRoot: 0x400 },
    count: ids.length,
    find: (id) => byId.get(id >>> 0) ?? null,
    has: (id) => byId.has(id >>> 0),
    sizeOf: (id) => byId.get(id >>> 0)?.size ?? -1,
    listIds: (p) => (p === undefined ? [...ids] : ids.filter((id) => id >>> 24 === p)),
    idsInRange: (lo, hi) => ids.filter((id) => id >= lo && id <= hi),
    residentBytes: ids.length * 16,
  };
}

class FakeReader implements LocalChainReader {
  /** The ids of each readMany call, in order. */
  calls: number[][] = [];
  /** Calls that throw before one succeeds. */
  failures = 0;
  /** While set, a call waits for it. */
  gate: Promise<void> | null = null;
  async readMany(entries: readonly LocalDirEntry[]): Promise<Map<number, ArrayBuffer>> {
    this.calls.push(entries.map((e) => e.id));
    if (this.gate) await this.gate;
    if (this.failures > 0) { this.failures--; throw new Error('simulated io error'); }
    const out = new Map<number, ArrayBuffer>();
    for (const e of entries) out.set(e.id, payloadOf(e.id, e.size).buffer as ArrayBuffer);
    return out;
  }
}

const lbId = (lb: number, low: number): number => ((lb << 16) | low) >>> 0;

/** A cell-shaped dat: every landblock has terrain (FFFF), info (FFFE) and `cells` EnvCells (0x0100...). Plus the iteration record. */
function cellFiles(landblocks: number[], cells: number): Array<{ id: number; size: number }> {
  const out: Array<{ id: number; size: number }> = [{ id: ITERATION_RECORD_ID, size: 16 }];
  for (const lb of landblocks) {
    out.push({ id: lbId(lb, 0xffff), size: 40 }, { id: lbId(lb, 0xfffe), size: 24 });
    for (let c = 0; c < cells; c++) out.push({ id: lbId(lb, 0x100 + c), size: 100 });
  }
  return out;
}

interface Rig { store: LocalDatStore; reader: FakeReader; dir: LocalDatDirectory; reopened: FakeReader[]; failed: Error[]; clock: { t: number } }

async function cellRig(opts: { landblocks?: number[]; cells?: number; cap?: number; minAge?: number; reopen?: boolean; eager?: boolean; reopenFails?: number } = {}): Promise<Rig> {
  const dir = fakeDirectory(cellFiles(opts.landblocks ?? [1, 2, 3], opts.cells ?? 4));
  const reader = new FakeReader();
  const reopened: FakeReader[] = [];
  const failed: Error[] = [];
  const clock = { t: 1_000_000 };
  const input: RangedDatInput = {
    directory: dir,
    reader,
    eager: opts.eager === false ? [] : eagerIds(dir, LOCAL_DAT_PHASE.cell.eager),
    grouping: 'landblock',
    ...(opts.reopen === false ? {} : { reopen: async () => { const r = new FakeReader(); r.failures = opts.reopenFails ?? 0; reopened.push(r); return r; } }),
  };
  const store = await LocalDatStore.open({
    ranged: { cell: input },
    ...(opts.cap !== undefined ? { residentCapBytes: opts.cap } : {}),
    ...(opts.minAge !== undefined ? { minResidentAgeMs: opts.minAge } : {}),
    now: () => clock.t,
    onFailed: (e) => failed.push(e),
  });
  return { store, reader, dir, reopened, failed, clock };
}

const bytesOf = (b: ArrayBuffer | null): number[] | null => (b ? [...new Uint8Array(b)] : null);

// ---- the decision function and the phase table ------------------------------------------------------------------

describe('local stream decision', () => {
  const player = { urlOverrides: false, agentBuild: false };
  const dev = { urlOverrides: true, agentBuild: false };
  const agent = { urlOverrides: false, agentBuild: true };

  it('the shipped constant is ON (phase 1)', () => {
    expect(LOCAL_DAT_STREAM_DEFAULT).toBe(true);
  });

  it('with the base off, no build streams unless a dev or agent build asks', () => {
    expect(localStreamEnabled('', player, false)).toBe(false);
    expect(localStreamEnabled('', dev, false)).toBe(false);
    expect(localStreamEnabled('', agent, false)).toBe(false);
    expect(localStreamEnabled('?localStream=0', dev, false)).toBe(false);
    expect(localStreamEnabled('?localStream=maybe', dev, false)).toBe(false);
  });

  it('the override is ignored in the player build, in both directions', () => {
    expect(localStreamEnabled('?localStream=1', player, false)).toBe(false);
    expect(localStreamEnabled('?localStream=1&x=2', player, false)).toBe(false);
    // With the constant on (a later release), a link cannot switch it off for a player either.
    expect(localStreamEnabled('?localStream=0', player, true)).toBe(true);
    expect(localStreamEnabled('', player, true)).toBe(true);
  });

  it('the override is honoured in a dev build and in an agent build', () => {
    expect(localStreamEnabled('?localStream=1', dev, false)).toBe(true);
    expect(localStreamEnabled('?a=b&localStream=1', agent, false)).toBe(true);
    expect(localStreamEnabled('?localStream=0', dev, true)).toBe(false);
    expect(localStreamEnabled('', dev, true)).toBe(true);
  });

  const sources = (kind: string) => ({ portal: { kind }, cell: { kind }, local: { kind }, highres: { kind } });
  const plan = (over: Partial<Parameters<typeof localStreamApplies>[0]> = {}) => ({
    search: '?localStream=1', flags: dev, hostedSet: false, separateWorld: false, dreamweave: true, sources: sources('local'), ...over,
  });

  it('the shipped default streams in the player build and a link cannot turn it off', () => {
    expect(localStreamApplies(plan({ search: '', flags: player }))).toBe(true);
    expect(localStreamApplies(plan({ search: '?localStream=0', flags: player }))).toBe(true);
    expect(localStreamApplies(plan({ search: '', flags: agent }))).toBe(true);
  });

  it('acgl2 on leaves the streaming decision alone, all other inputs equal', () => {
    expect(localStreamApplies(plan({ acgl2Enabled: false }))).toBe(true);
    // acgl2 follows the miss rule (packages/acgl2/src/world/MissGate.ts), so it no longer switches streaming off.
    expect(localStreamApplies(plan({ acgl2Enabled: true }))).toBe(true);
    expect(localStreamApplies(plan({ search: '', flags: player, acgl2Enabled: true }))).toBe(true);
  });

  it('the plan applies only to a DreamWeave boot from the player\'s own files with no hosted set or separate world', () => {
    expect(localStreamApplies(plan())).toBe(true);
    expect(localStreamApplies(plan({ dreamweave: false }))).toBe(false);
    expect(localStreamApplies(plan({ hostedSet: true }))).toBe(false);
    expect(localStreamApplies(plan({ separateWorld: true }))).toBe(false);
    expect(localStreamApplies(plan({ sources: sources('url') }))).toBe(false);
    expect(localStreamApplies(plan({ sources: { ...sources('local'), cell: { kind: 'url' } } }))).toBe(false);
  });

  it('switch off = no streaming boot, whatever else is true', () => {
    for (const flags of [player, dev, agent]) {
      for (const search of ['', '?localStream=1', '?localStream=0']) {
        const expected = flags !== player && search === '?localStream=1';
        expect(localStreamApplies(plan({ search, flags, base: false })), `${JSON.stringify(flags)} ${search}`).toBe(expected);
      }
    }
    expect(localStreamApplies(plan({ search: '', flags: player, base: false }))).toBe(false);
  });

  it('a phase with no ranged role never streams', () => {
    const allWhole = Object.fromEntries((['portal', 'cell', 'local', 'highres'] as const).map((r) => [r, { mode: 'whole', eager: {}, grouping: 'file' }])) as Record<LocalDatRole, LocalDatRoleConfig>;
    expect(localStreamApplies(plan(), allWhole)).toBe(false);
  });
});

describe('the phase table', () => {
  it('the active phase (2): local whole, portal, cell and highres ranged', () => {
    expect(rolesWithMode(LOCAL_DAT_PHASE, 'whole')).toEqual(['local']);
    expect(rolesWithMode(LOCAL_DAT_PHASE, 'ranged')).toEqual(['portal', 'cell', 'highres']);
    expect(LOCAL_DAT_PHASE.cell.grouping).toBe('landblock');
  });

  it('cell eager = every terrain (FFFF) and LandblockInfo (FFFE) file plus the iteration record; highres only the iteration record', () => {
    const dir = fakeDirectory(cellFiles([1, 2], 3));
    const ids = eagerIds(dir, LOCAL_DAT_PHASE.cell.eager);
    expect(ids).toEqual([lbId(1, 0xfffe), lbId(1, 0xffff), lbId(2, 0xfffe), lbId(2, 0xffff), ITERATION_RECORD_ID].sort((a, b) => a - b));
    expect(eagerIds(fakeDirectory([{ id: ITERATION_RECORD_ID, size: 8 }, { id: 0x41000001, size: 8 }]), LOCAL_DAT_PHASE.highres.eager)).toEqual([ITERATION_RECORD_ID]);
    expect(eagerIds(fakeDirectory([{ id: 0x41000001, size: 8 }]), LOCAL_DAT_PHASE.highres.eager)).toEqual([]);
  });

  it('a later phase is a table change: type prefixes pick files by their high byte, ids that are absent are ignored', () => {
    const dir = fakeDirectory([{ id: 0x01000001, size: 4 }, { id: 0x02000001, size: 4 }, { id: 0x08000002, size: 4 }, { id: 0x06000001, size: 4 }]);
    expect(eagerIds(dir, { typePrefixes: [0x02, 0x08], ids: [0x06000001, 0x06999999] })).toEqual([0x02000001, 0x06000001, 0x08000002]);
    expect(eagerIds(dir, {})).toEqual([]);
  });
});

// ---- the store --------------------------------------------------------------------------------------------------

describe('LocalDatStore: eager set and exact existence', () => {
  it('loads the eager set at open and nothing else', async () => {
    const r = await cellRig();
    expect(r.reader.calls.length).toBe(1);
    expect(new Set(r.reader.calls[0])).toEqual(new Set([...r.dir.listIds()].filter((id) => (id & 0xffff) >= 0xfffe || id === ITERATION_RECORD_ID)));
    expect(r.store.isResident('cell', lbId(1, 0xffff))).toBe(true);
    expect(r.store.isResident('cell', lbId(1, 0xfffe))).toBe(true);
    expect(r.store.isResident('cell', ITERATION_RECORD_ID)).toBe(true);
    expect(r.store.isResident('cell', lbId(1, 0x100))).toBe(false);
    expect(r.store.stats.packBytes).toBe(3 * (40 + 24) + 16);
    expect([...r.store.peek('cell', lbId(2, 0xffff))!]).toEqual([...payloadOf(lbId(2, 0xffff), 40)]);
    expect(r.store.stats.misses).toBe(0);
  });

  it('exists and has are exact: a listed file is there, an unlisted one is not, resident or not', async () => {
    const r = await cellRig();
    const db = r.store.db('cell');
    expect(r.store.exists('cell', lbId(1, 0x100))).toBe(true); // listed, not resident: no "maybe"
    expect(db.hasFile(lbId(1, 0x100))).toBe(true);
    expect(r.store.exists('cell', lbId(1, 0x104))).toBe(false); // the landblock has 4 cells: 0x100..0x103
    expect(db.hasFile(lbId(1, 0x104))).toBe(false);
    expect(r.store.exists('cell', lbId(9, 0xffff))).toBe(false);
    expect(db.fileCount).toBe(r.dir.count);
    expect(db.listFileIds().length).toBe(r.dir.count);
    expect(db.listFileIds(0x00).length).toBe(r.dir.listIds(0x00).length);
    expect(db.getFileEntry(lbId(1, 0x100))?.fileSize).toBe(100);
    expect(db.getFileEntry(lbId(1, 0x104))).toBeUndefined();
  });

  it('reading a file the directory does not list is a null with no miss and no read', async () => {
    const r = await cellRig();
    const before = r.reader.calls.length;
    const { result, scope } = r.store.scoped(() => r.store.db('cell').getFileData(lbId(1, 0x104)));
    await tick();
    expect(result).toBeNull();
    expect(scope.missed).toBe(false);
    expect(r.store.stats.misses).toBe(0);
    expect(r.reader.calls.length).toBe(before);
  });

  it('the header comes from the directory\'s real header', async () => {
    const r = await cellRig();
    const db = r.store.db('cell');
    expect(db.blockSize).toBe(0x100);
    expect(db.dataSet).toBe(2);
    expect(db.masterMapId).toBe(0x25000000);
  });
});

describe('LocalDatStore: a miss, then arrival, then rebuild', () => {
  it('a miss reads null, is recorded in the scope, and resolves; the next read returns the bytes', async () => {
    const r = await cellRig();
    const db = r.store.db('cell');
    const id = lbId(2, 0x101);
    const first = r.store.scoped(() => db.getFileData(id));
    expect(first.result).toBeNull();
    expect(first.scope.missed).toBe(true);
    expect([...first.scope.keys]).toEqual([fileKey('cell', id)]);
    expect(r.store.stats.misses).toBe(1);
    expect(r.store.stats.unresolvedMisses).toBe(1);
    expect(r.store.stats.missesByType['cell:envcell']).toBe(1);
    expect(r.store.unresolvedMissKeys()).toEqual([`cell:${id.toString(16).padStart(8, '0')}`]); // the spelling __missTrace writes
    await r.store.ensure(first.scope.keys, FetchPriority.Critical);
    expect(r.store.stats.unresolvedMisses).toBe(0);
    expect(r.store.unresolvedMissKeys()).toEqual([]);
    expect(bytesOf(db.getFileData(id))).toEqual([...payloadOf(id, 100)]);
  });

  it('window.__missUnresolved is exposed through the diag gate, and lists the same keys as the miss trace', async () => {
    const r = await cellRig();
    const id = lbId(2, 0x101);
    const target: Record<string, unknown> = {};
    const trace: Array<{ key: string }> = [];
    (globalThis as { __missTrace?: unknown[] }).__missTrace = trace;
    setDebugGlobalsEnabledForTest(false);
    try {
      expect(exposeMissUnresolved(r.store, target)).toBe(false); // gate off: nothing exposed
      expect(target.__missUnresolved).toBeUndefined();
      setDebugGlobalsEnabledForTest(true);
      expect(exposeMissUnresolved(r.store, target)).toBe(true);
      const read = target.__missUnresolved as () => string[];
      expect(read()).toEqual([]);
      r.store.scoped(() => r.store.db('cell').getFileData(id));
      expect(read()).toEqual(trace.map((t) => t.key));
      expect(read().length).toBe(1);
      await r.store.ensure([fileKey('cell', id)], FetchPriority.Critical);
      expect(read()).toEqual([]);
    } finally {
      setDebugGlobalsEnabledForTest(null);
      delete (globalThis as { __missTrace?: unknown[] }).__missTrace;
    }
  });

  it('a miss on one EnvCell loads its whole landblock bundle in one read, and the bundle reads as resident', async () => {
    const r = await cellRig();
    const before = r.reader.calls.length;
    expect(r.store.isBundleResident(1)).toBe(false);
    expect(r.store.bundleIds(1)).toEqual([]);
    r.store.db('cell').getFileData(lbId(1, 0x102));
    await tick();
    await r.store.ensureBundle(1);
    expect(r.reader.calls.length).toBe(before + 1);
    expect(new Set(r.reader.calls[before])).toEqual(new Set([lbId(1, 0x100), lbId(1, 0x101), lbId(1, 0x102), lbId(1, 0x103)]));
    expect(r.store.isBundleResident(1)).toBe(true);
    expect(r.store.bundleIds(1)).toEqual([lbId(1, 0x100), lbId(1, 0x101), lbId(1, 0x102), lbId(1, 0x103), lbId(1, 0xfffe)]);
    expect(r.store.isBundleResident(2)).toBe(false);
    expect(r.store.isBundleResident(0x77)).toBe(true); // no such landblock: it has no bundle
  });

  it('buildOrRebuild: the first build misses, the rebuild runs once the file is resident and sees it', async () => {
    const r = await cellRig();
    const sd = localStreamingDats(r.store);
    const id = lbId(3, 0x103);
    const seen: Array<number[] | null> = [];
    const build = (): number[] | null => bytesOf(sd.cell.getFileData(id));
    const out = sd.buildOrRebuild(build, () => { seen.push(build()); });
    expect(out).toBeNull();
    for (let i = 0; i < 50 && seen.length === 0; i++) await tick();
    expect(seen).toEqual([[...payloadOf(id, 100)]]);
  });

  it('pendingFor is null when nothing missed, else resolves once the files are resident', async () => {
    const r = await cellRig();
    const sd = localStreamingDats(r.store);
    expect(sd.pendingFor(() => sd.cell.getFileData(lbId(1, 0xffff)))).toBeNull();
    const p = sd.pendingFor(() => sd.cell.getFileData(lbId(1, 0x100)));
    expect(p).not.toBeNull();
    await p;
    expect(r.store.isResident('cell', lbId(1, 0x100))).toBe(true);
  });

  it('request resolves false for a file the dat lacks and true for one it has', async () => {
    const r = await cellRig();
    expect(await r.store.request('cell', lbId(1, 0x104))).toBe(false);
    expect(await r.store.request('cell', lbId(1, 0x100))).toBe(true);
    expect(await r.store.request('cell', lbId(1, 0xffff))).toBe(true);
  });

  it('the arrival signal (onDatMissResolved) runs after files that missed land', async () => {
    const r = await cellRig();
    let fired = 0;
    const off = onDatMissResolved(() => { fired++; });
    try {
      r.store.db('cell').getFileData(lbId(1, 0x100));
      await r.store.ensureBundle(1);
      await new Promise((res) => setTimeout(res, 120));
      expect(fired).toBeGreaterThanOrEqual(1);
    } finally { off(); }
  });
});

describe('LocalDatStore: batching', () => {
  it('N misses raised in one tick are one readMany call and one arrival notification', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4, 5, 6], cells: 3 });
    const before = r.reader.calls.length;
    const landed: number[] = [];
    r.store.onResident((k) => landed.push(k));
    const db = r.store.db('cell');
    const ids = [1, 2, 3, 4, 5, 6].flatMap((lb) => [lbId(lb, 0x100), lbId(lb, 0x101), lbId(lb, 0x102)]);
    for (const id of ids) expect(db.getFileData(id)).toBeNull();
    expect(r.store.stats.misses).toBe(ids.length);
    await tick();
    await Promise.all([...Array(6).keys()].map((i) => r.store.ensureBundle(i + 1)));
    expect(r.reader.calls.length).toBe(before + 1);
    expect(new Set(r.reader.calls[before])).toEqual(new Set(ids));
    expect(r.store.counters.readManyCalls).toBe(1);
    expect(r.store.counters.batches).toBe(1);
    expect(r.store.counters.arrivalNotices).toBe(1);
    expect(landed.length).toBe(ids.length); // each file still announces itself to onResident listeners
    expect(r.store.stats.unresolvedMisses).toBe(0);
  });

  it('misses raised in different ticks are separate batches', async () => {
    const r = await cellRig();
    const db = r.store.db('cell');
    db.getFileData(lbId(1, 0x100));
    await tick();
    db.getFileData(lbId(2, 0x100));
    await tick();
    expect(r.store.counters.batches).toBe(2);
    expect(r.store.counters.readManyCalls).toBe(2);
  });

  it('two requests for the same file share one read', async () => {
    const r = await cellRig();
    const [a, b] = await Promise.all([r.store.request('cell', lbId(1, 0x100)), r.store.request('cell', lbId(1, 0x100))]);
    expect(a && b).toBe(true);
    expect(r.store.counters.readManyCalls).toBe(1);
  });

  it('activeLoads and pendingFileLoads count the reads in flight and fall to zero', async () => {
    const r = await cellRig();
    let open!: () => void;
    r.reader.gate = new Promise<void>((res) => { open = res; });
    const p = r.store.request('cell', lbId(1, 0x100));
    await tick();
    expect(r.store.activeLoads).toBe(1);
    expect(r.store.pendingFileLoads).toBe(1);
    // A read off the player's disk is in flight, and the portal's "Download" count must still say 0 (the store is flagged local).
    expect(r.store.local).toBe(true);
    expect(downloadsInFlight([r.store])).toBe(0);
    open();
    await p;
    expect(r.store.activeLoads).toBe(0);
    expect(r.store.pendingFileLoads).toBe(0);
  });

  it('through the real chain reader no more than maxInFlight slices are open at once', async () => {
    const SECTOR = 256;
    const n = 20;
    let inFlight = 0;
    let maxSeen = 0;
    let slices = 0;
    const file = {
      size: 0x400 + n * 4096,
      slice(a: number, b: number) {
        slices++;
        return {
          arrayBuffer: async () => {
            inFlight++;
            maxSeen = Math.max(maxSeen, inFlight);
            await new Promise((res) => setTimeout(res, 5));
            inFlight--;
            const out = new Uint8Array(b - a); // sector: next pointer 0, then the payload
            return out.buffer;
          },
        };
      },
    } as unknown as DatSlices;
    const files = [...Array(n).keys()].map((i) => ({ id: 0x30000000 + i, size: 100 }));
    const dir = fakeDirectory(files); // offsets are 4 KiB apart: no neighbours to merge
    const reader = createLocalChainReader(file, { blockSize: SECTOR, fileSize: file.size }, { maxInFlight: 3, maxGap: 0 });
    const store = await LocalDatStore.open({ ranged: { highres: { directory: dir, reader } } });
    const db = store.db('highres');
    for (const f of files) db.getFileData(f.id);
    await store.ensure(files.map((f) => fileKey('highres', f.id)));
    expect(slices).toBeGreaterThanOrEqual(n);
    expect(maxSeen).toBeLessThanOrEqual(3);
    expect(maxSeen).toBeGreaterThan(1);
    expect(store.counters.readManyCalls).toBe(1);
  });
});

describe('LocalDatStore: every get is a fresh copy', () => {
  it('two reads return different buffers; changing one changes neither the other nor the store', async () => {
    const r = await cellRig();
    const db = r.store.db('cell');
    const id = lbId(1, 0xffff); // eager
    const a = db.getFileData(id)!;
    const b = db.getFileData(id)!;
    expect(a).not.toBe(b);
    new Uint8Array(a)[0] ^= 0xff;
    expect([...new Uint8Array(db.getFileData(id)!)]).toEqual([...payloadOf(id, 40)]);
    expect([...new Uint8Array(b)]).toEqual([...payloadOf(id, 40)]);
  });

  it('bytes handed out before an eviction stay intact after it', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4], cells: 4, cap: 500, minAge: 1000 });
    const db = r.store.db('cell');
    const id = lbId(1, 0x100);
    await r.store.ensureBundle(1);
    const held = db.getFileData(id)!;
    r.clock.t += 5000;
    await r.store.ensureBundle(2); // 800 bytes resident > cap 500: bundle 1 (old) goes
    expect(r.store.isResident('cell', id)).toBe(false);
    expect([...new Uint8Array(held)]).toEqual([...payloadOf(id, 100)]);
  });
});

describe('LocalDatStore: eviction', () => {
  // A bundle of 4 cells x 100 bytes = 400 bytes; cap 1000, trims to 850.
  it('is soft inside the minimum age: nothing recent is evicted', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4], cells: 4, cap: 1000, minAge: 60_000 });
    for (const lb of [1, 2, 3]) await r.store.ensureBundle(lb);
    expect(r.store.stats.evictableBytes).toBe(1200); // over the cap, all recent
    expect(r.store.stats.evictions).toBe(0);
    for (const lb of [1, 2, 3]) expect(r.store.isBundleResident(lb)).toBe(true);
  });

  it('evicts the least recently used bundle once it is older than the minimum age, whole, and tells onEvict listeners', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4], cells: 4, cap: 1000, minAge: 60_000 });
    let evictEvents = 0;
    r.store.onEvict(() => { evictEvents++; });
    for (const lb of [1, 2, 3]) { await r.store.ensureBundle(lb); r.clock.t += 1000; }
    r.clock.t += 120_000;
    await r.store.ensureBundle(4); // 1600 bytes > cap: trim to <= 850 oldest first
    expect(r.store.stats.evictions).toBeGreaterThanOrEqual(2);
    expect(r.store.stats.evictableBytes).toBeLessThanOrEqual(850);
    expect(evictEvents).toBe(1);
    expect(r.store.isBundleResident(1)).toBe(false); // evicted whole
    for (let c = 0; c < 4; c++) expect(r.store.isResident('cell', lbId(1, 0x100 + c))).toBe(false);
    expect(r.store.isBundleResident(4)).toBe(true); // the one that just landed is within the minimum age
    expect(r.store.stats.residentBytes).toBe(r.store.stats.packBytes + r.store.stats.evictableBytes);
  });

  it('N1: reading the LandblockInfo does not keep the landblock\'s EnvCell bundle alive', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4], cells: 4, cap: 1000, minAge: 60_000 });
    for (const lb of [1, 2, 3]) { await r.store.ensureBundle(lb); r.clock.t += 1000; }
    r.clock.t += 120_000;
    r.store.db('cell').getFileData(lbId(1, 0xfffe)); // the eager info of landblock 1, read now
    await r.store.ensureBundle(4);
    expect(r.store.isBundleResident(1)).toBe(false); // still the least recently used: evicted
    // The control: a read of an EnvCell of the bundle does keep it (the test below).
  });

  it('a read keeps its bundle: the touched one outlives an older one', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4], cells: 4, cap: 1000, minAge: 60_000 });
    for (const lb of [1, 2, 3]) { await r.store.ensureBundle(lb); r.clock.t += 1000; }
    r.clock.t += 120_000;
    r.store.db('cell').getFileData(lbId(1, 0x100)); // touch bundle 1 now: it is the most recent
    await r.store.ensureBundle(4);
    expect(r.store.isBundleResident(1)).toBe(true);
    expect(r.store.isBundleResident(2)).toBe(false);
  });

  it('never evicts the eager set, and an evicted bundle loads again on the next miss', async () => {
    const r = await cellRig({ landblocks: [1, 2, 3, 4], cells: 4, cap: 400, minAge: 10 });
    for (const lb of [1, 2, 3, 4]) { await r.store.ensureBundle(lb); r.clock.t += 1000; }
    expect(r.store.stats.evictions).toBeGreaterThan(0);
    for (const lb of [1, 2, 3, 4]) {
      expect(r.store.isResident('cell', lbId(lb, 0xffff))).toBe(true);
      expect(r.store.isResident('cell', lbId(lb, 0xfffe))).toBe(true);
    }
    expect(r.store.isBundleResident(1)).toBe(false);
    expect(await r.store.request('cell', lbId(1, 0x100))).toBe(true);
    expect(bytesOf(r.store.db('cell').getFileData(lbId(1, 0x100)))).toEqual([...payloadOf(lbId(1, 0x100), 100)]);
  });

  it('units of a non-grouped dat are single files', async () => {
    const dir = fakeDirectory([...Array(6).keys()].map((i) => ({ id: 0x41000000 + i, size: 100 })));
    const clock = { t: 0 };
    const store = await LocalDatStore.open({ ranged: { highres: { directory: dir, reader: new FakeReader() } }, residentCapBytes: 300, minResidentAgeMs: 10, now: () => clock.t });
    for (let i = 0; i < 6; i++) { await store.request('highres', 0x41000000 + i); clock.t += 100; }
    expect(store.stats.evictableBytes).toBeLessThanOrEqual(300);
    expect(store.isResident('highres', 0x41000000)).toBe(false);
    expect(store.isResident('highres', 0x41000005)).toBe(true);
  });
});

describe('LocalDatStore: failure', () => {
  it('one read error re-opens the file once and retries; the store carries on', async () => {
    const r = await cellRig();
    r.reader.failures = 1;
    expect(await r.store.request('cell', lbId(1, 0x100))).toBe(true);
    expect(r.reopened.length).toBe(1);
    expect(r.store.counters.reopens).toBe(1);
    expect(r.store.failed).toBe(false);
    expect(r.failed).toEqual([]);
    // Later reads use the re-opened reader.
    expect(await r.store.request('cell', lbId(2, 0x100))).toBe(true);
    expect(r.reopened[0].calls.length).toBeGreaterThanOrEqual(1);
  });

  it('a second failure puts the store in failed: everything rejects, misses stay null, onFailed runs once', async () => {
    const r = await cellRig({ reopenFails: 5 }); // the re-opened reader fails as well
    r.reader.failures = 1;
    await expect(r.store.request('cell', lbId(1, 0x100))).rejects.toThrow(/simulated io error/);
    expect(r.store.failed).toBe(true);
    expect(r.failed.length).toBe(1);
    const reads = r.store.counters.readManyCalls;
    // A later miss stays null, is recorded in the scope, and queues nothing.
    const { result, scope } = r.store.scoped(() => r.store.db('cell').getFileData(lbId(2, 0x100)));
    await tick();
    expect(result).toBeNull();
    expect(scope.missed).toBe(true);
    expect(r.store.counters.readManyCalls).toBe(reads);
    expect(r.store.stats.unresolvedMisses).toBe(0);
    await expect(r.store.ensure(scope.keys)).rejects.toThrow();
    await expect(r.store.ensureBundle(3)).rejects.toThrow();
    expect(r.failed.length).toBe(1);
    // What is resident still reads.
    expect(r.store.db('cell').getFileData(lbId(1, 0xffff))).not.toBeNull();
  });

  it('with nothing to re-open the first failure is final', async () => {
    const r = await cellRig({ reopen: false });
    r.reader.failures = 1;
    await expect(r.store.request('cell', lbId(1, 0x100))).rejects.toThrow(/simulated io error/);
    expect(r.store.failed).toBe(true);
    expect(r.failed.length).toBe(1);
  });

  it('concurrent failing reads share one re-open', async () => {
    const r = await cellRig();
    let open!: () => void;
    r.reader.gate = new Promise<void>((res) => { open = res; });
    r.reader.failures = 2;
    const p1 = r.store.request('cell', lbId(1, 0x100));
    await Promise.resolve();
    await Promise.resolve();
    const p2 = r.store.request('cell', lbId(2, 0x100)); // a second batch, while the first is still reading
    await tick();
    expect(r.reader.calls.length).toBe(3); // the eager read and both on-demand reads are on the old reader
    open();
    const [a, b] = await Promise.all([p1, p2]);
    expect(a && b).toBe(true);
    expect(r.reopened.length).toBe(1);
  });

  it('a failure while loading the eager set rejects open and does not call onFailed', async () => {
    const dir = fakeDirectory(cellFiles([1], 1));
    const reader = new FakeReader();
    reader.failures = 1;
    const failed: Error[] = [];
    const reopened: FakeReader[] = [];
    reopened.push(new FakeReader());
    reopened[0].failures = 1;
    await expect(LocalDatStore.open({
      ranged: { cell: { directory: dir, reader, eager: eagerIds(dir, LOCAL_DAT_PHASE.cell.eager), grouping: 'landblock', reopen: async () => reopened[0] } },
      onFailed: (e) => failed.push(e),
    })).rejects.toThrow(/simulated io error/);
    expect(failed).toEqual([]);
  });

  it('close rejects queued reads and releases through onClose once', async () => {
    let closed = 0;
    const dir = fakeDirectory(cellFiles([1], 2));
    const store = await LocalDatStore.open({ ranged: { cell: { directory: dir, reader: new FakeReader(), grouping: 'landblock' } }, onClose: () => { closed++; } });
    const p = store.request('cell', lbId(1, 0x100));
    store.close();
    store.close();
    await expect(p).rejects.toThrow();
    expect(closed).toBe(1);
    await expect(store.request('cell', lbId(1, 0x101))).rejects.toThrow();
  });
});

describe('LocalDatStore: whole dats and absent roles', () => {
  const whole = (files: Record<number, number[]>): DatDatabase => ({
    hasFile: (id: number) => id in files,
    getFileData: (id: number) => (id in files ? new Uint8Array(files[id]).buffer : null),
  }) as unknown as DatDatabase;

  it('a whole dat is always resident and never read; an absent role is an empty dat', async () => {
    const reader = new FakeReader();
    const dir = fakeDirectory(cellFiles([1], 1));
    const portal = whole({ 0x01000001: [1, 2, 3] });
    const store = await LocalDatStore.open({ ranged: { cell: { directory: dir, reader, grouping: 'landblock' } }, whole: { portal } });
    expect(store.db('portal')).toBe(portal);
    expect(store.isResident('portal', 0x01000001)).toBe(true);
    expect(store.exists('portal', 0x01000001)).toBe(true);
    expect(store.exists('portal', 0x01000002)).toBe(false);
    expect([...store.peek('portal', 0x01000001)!]).toEqual([1, 2, 3]);
    expect(store.peek('portal', 0x01000002)).toBeNull();
    expect(await store.request('portal', 0x01000001)).toBe(true);
    expect(await store.request('portal', 0x01000002)).toBe(false);
    const hr = store.db('highres');
    expect(hr.fileCount).toBe(0);
    expect(hr.hasFile(0x41000001)).toBe(false);
    expect(hr.getFileData(0x41000001)).toBeNull();
    expect(store.stats.misses).toBe(0);
    expect(reader.calls.length).toBe(0); // no eager set was asked for
  });
});

describe('StreamingDats from a local store', () => {
  it('has nothing left to wait for', async () => {
    const r = await cellRig();
    const sd = localStreamingDats(r.store);
    expect(sd.worldPacksResident()).toBe(true);
    await sd.worldPacks;
    await sd.uiArtReady;
    await sd.prefetchUiArt();
    expect(sd.chargenArtReady).toBeNull();
    expect(sd.chargenArtDeferred(0x06000001)).toBe(false);
    expect(sd.worldSplit).toBe(false);
    expect(sd.uiArtRoots()).toEqual([]);
    expect(sd.bootReport.netBytes).toBe(0);
    expect(sd.store.pointer.set).toBe('local-files');
  });

  it('the closure walk makes a landblock ready through the bundle path', async () => {
    const r = await cellRig();
    const sd = localStreamingDats(r.store);
    await sd.closure.ensureLandblock(2, FetchPriority.Critical);
    expect(sd.closure.isLandblockReady(2)).toBe(true);
    expect(r.store.isBundleResident(2)).toBe(true);
    // The info file names no portal objects here (a 24 byte stand-in), so the walk ends at the cells.
    expect(r.store.isResident('cell', lbId(2, 0x103))).toBe(true);
  });
});

// ---- the open path -----------------------------------------------------------------------------------------------

describe('openLocalStreamingDats', () => {
  const allRanged = (eagerFor: Partial<Record<LocalDatRole, LocalDatRoleConfig['eager']>> = {}): Record<LocalDatRole, LocalDatRoleConfig> => ({
    portal: { mode: 'ranged', eager: eagerFor.portal ?? { typePrefixes: [0x02] }, grouping: 'file' },
    local: { mode: 'ranged', eager: eagerFor.local ?? {}, grouping: 'file' },
    cell: { mode: 'ranged', eager: LOCAL_DAT_PHASE.cell.eager, grouping: 'landblock' },
    highres: { mode: 'ranged', eager: {}, grouping: 'file' },
  });
  const noFile = { size: 0, slice: () => { throw new Error('no read expected'); } } as unknown as DatSlices;
  const dirs: Record<string, LocalDatDirectory> = {};
  const folderSource = (opened: string[], missing: DatRole[] = []) => ({
    kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true, identity: () => 'x',
    fileFor: async (role: DatRole) => {
      opened.push(role);
      if (missing.includes(role)) throw new LocalGameFileError(`${DAT_FILE_NAMES[role]} is not a usable game file`);
      return { ...noFile, tag: role } as unknown as DatSlices & { tag: DatRole };
    },
  }) as never;
  const deps = (opened: string[], missing: DatRole[] = [], locks: SharedLockManager | null = null) => ({
    source: async () => folderSource(opened, missing),
    locks,
    buildDirectory: async (f: DatSlices) => dirs[(f as unknown as { tag: string }).tag],
    createReader: () => new FakeReader(),
  });
  dirs.portal = fakeDirectory([{ id: 0x02000001, size: 20 }, { id: 0x06000001, size: 20 }]);
  dirs.local = fakeDirectory([{ id: 0x21000001, size: 20 }]);
  dirs.cell = fakeDirectory(cellFiles([1, 2], 2));
  dirs.highres = fakeDirectory([{ id: 0x41000001, size: 20 }, { id: ITERATION_RECORD_ID, size: 16 }]);

  it('a phase table with portal ranged is only a config change: its eager set loads, the rest streams, no lock for a bound folder', async () => {
    const opened: string[] = [];
    let lockRequests = 0;
    const locks: SharedLockManager = { request: async () => { lockRequests++; throw new Error('a bound folder must not take the OPFS lock'); } };
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('nothing is whole in this phase'); },
      phase: allRanged(),
      deps: deps(opened, [], locks),
    });
    expect(opened.sort()).toEqual(['cell', 'highres', 'local', 'portal']);
    expect(lockRequests).toBe(0);
    expect(sd.store.isResident('portal', 0x02000001)).toBe(true); // eager by type prefix
    expect(sd.store.isResident('portal', 0x06000001)).toBe(false);
    expect(sd.store.isResident('cell', lbId(1, 0xffff))).toBe(true);
    expect(sd.portal.getFileData(0x06000001)).toBeNull(); // a miss ...
    await sd.store.ensure([fileKey('portal', 0x06000001)]);
    expect(sd.portal.getFileData(0x06000001)).not.toBeNull(); // ... then there
  });

  it('highres is optional: a file the folder cannot give is an empty dat; a missing required file fails the open', async () => {
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); }, phase: allRanged(),
      deps: deps([], ['highres']),
    });
    expect(sd.highres.fileCount).toBe(0);
    await expect(openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); }, phase: allRanged(),
      deps: deps([], ['cell']),
    })).rejects.toBeInstanceOf(LocalGameFileError);
  });

  it('a file that is not a dat fails the open with a LocalGameFileError naming it', async () => {
    const d = deps([]);
    await expect(openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); }, phase: allRanged(),
      deps: { ...d, buildDirectory: async () => { throw new Error('the header is not a dat header'); } },
    })).rejects.toThrow(/client_portal\.dat|client_cell|client_local/);
  });

  it('a read that fails twice after open reaches onFailed once with a LocalGameFileError', async () => {
    const failing = new FakeReader();
    const seen: Error[] = [];
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); }, phase: allRanged(),
      onFailed: (e) => seen.push(e),
      deps: { ...deps([]), createReader: (f) => ((f as unknown as { tag: string }).tag === 'cell' ? failing : new FakeReader()) },
    });
    failing.failures = 10; // the reopen makes the same reader again via createReader: it fails again
    await expect(sd.store.request('cell', lbId(1, 0x100))).rejects.toThrow();
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeInstanceOf(LocalGameFileError);
  });
});

describe('openLocalStreamingDats from OPFS: the shared lock', () => {
  // A pinned record carries the pin's own size and hash (state.json parsing demotes any other to incomplete).
  const sizeOf = (role: DatRole): number => DAT_PINS[role]?.size ?? 100;
  const file = (role: DatRole): DatFileStateV1 => ({
    name: DAT_FILE_NAMES[role], size: sizeOf(role), sha256: DAT_PINS[role]?.sha256 ?? 'a'.repeat(64), pinned: !!DAT_PINS[role], source: 'local', complete: true, resume: null, error: null,
  });
  const state = (): DatStateV1 => ({ ...emptyState(), files: { portal: file('portal'), cell: file('cell'), local: file('local'), highres: file('highres') } });
  const opfs = (st: DatStateV1, sizes: Partial<Record<DatRole, number>> = {}): LocalDatDir => {
    const text = serializeDatState(st);
    const mk = (name: string) => {
      if (name === STATE_FILE_NAME) return { size: text.length, text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer };
      const role = (Object.keys(DAT_FILE_NAMES) as DatRole[]).find((r) => DAT_FILE_NAMES[r] === name);
      if (!role) return null;
      return { size: sizes[role] ?? sizeOf(role), tag: role, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0), slice: () => { throw new Error('unused'); } };
    };
    const dir = (path: string[]): LocalDatDir => ({
      async getDirectoryHandle(name) {
        const next = [...path, name];
        if (!OPFS_DATS_DIR.join('/').startsWith(next.join('/'))) throw new Error(`NotFoundError: ${next.join('/')}`);
        return dir(next);
      },
      async getFileHandle(name) {
        if (path.join('/') !== OPFS_DATS_DIR.join('/')) throw new Error('NotFoundError');
        const f = mk(name);
        if (!f) throw new DOMException(name, 'NotFoundError');
        return { getFile: async () => f as never };
      },
    });
    return dir([]);
  };
  const phase: Record<LocalDatRole, LocalDatRoleConfig> = {
    portal: { mode: 'whole', eager: {}, grouping: 'file' }, local: { mode: 'whole', eager: {}, grouping: 'file' },
    cell: LOCAL_DAT_PHASE.cell, highres: LOCAL_DAT_PHASE.highres,
  };
  const dirFor = (tag: string): LocalDatDirectory => (tag === 'cell' ? fakeDirectory(cellFiles([1], 1)) : fakeDirectory([{ id: ITERATION_RECORD_ID, size: 16 }]));

  /** A lock manager that records requests and holds a shared lock until released. */
  function lockManager() {
    const log: Array<{ name: string; mode: string }> = [];
    let held = 0;
    const locks: SharedLockManager = {
      request: ((name: string, opts: { mode?: 'shared'; ifAvailable?: boolean }, cb: (lock: unknown) => Promise<unknown>) => {
        // The worker's exclusive jobs ask { ifAvailable: true }: granted only while nobody holds the lock, else the callback gets null.
        if (opts.ifAvailable && !opts.mode) { log.push({ name, mode: held > 0 ? 'exclusive-refused' : 'exclusive' }); return held > 0 ? cb(null) : (held++, cb({ name }).finally(() => { held--; })); }
        log.push({ name, mode: opts.mode ?? 'shared' });
        held++;
        return cb({ name }).finally(() => { held--; });
      }) as never,
    };
    /** An exclusive job like workerCore's: true when it was granted the lock, false when it was refused. */
    const exclusive = (): Promise<boolean> => (locks as unknown as { request: (n: string, o: { ifAvailable: boolean }, cb: (l: unknown) => Promise<boolean>) => Promise<boolean> })
      .request(DATS_LOCK_NAME, { ifAvailable: true }, async (l) => !!l);
    return { locks, log, held: () => held, exclusive };
  }

  it('takes the files lock SHARED, holds it while the store is open, and releases it on close', async () => {
    const lm = lockManager();
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('whole read not expected: use the real DatDatabase in the app'); },
      phase: { ...phase, portal: { ...phase.portal, mode: 'ranged' }, local: { ...phase.local, mode: 'ranged' } },
      deps: { source: async () => ({ kind: 'opfs', folder: null }), locks: lm.locks, root: opfs(state()), buildDirectory: async (f) => dirFor((f as unknown as { tag: string }).tag), createReader: () => new FakeReader() },
    });
    expect(lm.log).toEqual([{ name: DATS_LOCK_NAME, mode: 'shared' }]);
    await tick();
    expect(lm.held()).toBe(1); // still held after open resolved
    (sd.store as unknown as LocalDatStore).close();
    await tick();
    expect(lm.held()).toBe(0);
  });

  const openWithLock = async (lm: ReturnType<typeof lockManager>, createReader?: (f: DatSlices) => FakeReader, onFailed?: (e: Error) => void) => openLocalStreamingDats({
    readWhole: async () => { throw new Error('unused'); },
    phase: { ...phase, portal: { ...phase.portal, mode: 'ranged' }, local: { ...phase.local, mode: 'ranged' } },
    ...(onFailed ? { onFailed } : {}),
    deps: { source: async () => ({ kind: 'opfs', folder: null }), locks: lm.locks, root: opfs(state()), buildDirectory: async (f) => dirFor((f as unknown as { tag: string }).tag), createReader: createReader ?? (() => new FakeReader()) },
  });

  it('F1: the tab\'s own shared lock refuses the files jobs, and releaseLocalFilesForJob gives it back before the job starts', async () => {
    const lm = lockManager();
    const sd = await openWithLock(lm);
    expect(await lm.exclusive()).toBe(false); // this tab's store holds the lock: the worker's exclusive job is refused
    expect(await releaseLocalFilesForJob()).toBe(true);
    expect(lm.held()).toBe(0); // really released by the time the call resolved
    expect(await lm.exclusive()).toBe(true); // the job now runs
    expect(localFilesNeedReload()).toBe(true);
    expect(await releaseLocalFilesForJob()).toBe(false); // nothing left to close
    // The closed store tells the page once, when the game next asks for a file it does not hold.
    expect((sd.store as unknown as LocalDatStore).failed).toBe(false);
  });

  it('F1: another tab\'s shared lock still refuses the job after this tab let go', async () => {
    const lm = lockManager();
    await openWithLock(lm);
    let other!: () => void;
    const otherTab = lm.locks.request(DATS_LOCK_NAME, { mode: 'shared' }, () => new Promise<void>((r) => { other = r; })); // a second game tab
    expect(lm.held()).toBe(2);
    expect(await releaseLocalFilesForJob()).toBe(true);
    expect(lm.held()).toBe(1);
    expect(await lm.exclusive()).toBe(false); // the other tab's lock stands: the existing busy message applies
    other();
    await otherTab;
    expect(await lm.exclusive()).toBe(true);
  });

  it('F1: a closed store asked for a file it does not hold tells the page once, with the reload wording kind', async () => {
    const lm = lockManager();
    const seen: Error[] = [];
    const sd = await openWithLock(lm, undefined, (e) => seen.push(e));
    await releaseLocalFilesForJob();
    const store = sd.store as unknown as LocalDatStore;
    await expect(store.request('cell', lbId(1, 0x100))).rejects.toThrow();
    sd.cell.getFileData(lbId(1, 0x100));
    await tick();
    expect(seen.length).toBe(1);
    expect((seen[0] as LocalGameFileError).kind).toBe('unreadable');
  });

  it('F2: a store that failed gives the lock back, so a repair job from any tab is not refused for the rest of the session', async () => {
    const lm = lockManager();
    const failing = new FakeReader();
    const seen: Error[] = [];
    const sd = await openWithLock(lm, (f) => ((f as unknown as { tag: string }).tag === 'cell' ? failing : new FakeReader()), (e) => seen.push(e));
    await tick();
    expect(lm.held()).toBe(1);
    expect(await lm.exclusive()).toBe(false);
    failing.failures = 10; // the re-open makes the same reader again, so the second try fails too
    await expect(sd.store.request('cell', lbId(1, 0x100))).rejects.toThrow();
    await tick();
    expect(seen.length).toBe(1);
    expect(lm.held()).toBe(0);
    expect(await lm.exclusive()).toBe(true);
    (sd.store as unknown as LocalDatStore).close(); // closing a failed store does not release a second time
    await tick();
    expect(lm.held()).toBe(0);
  });

  it('releases the lock when the open fails', async () => {
    const lm = lockManager();
    await expect(openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); },
      phase: { ...phase, portal: { ...phase.portal, mode: 'ranged' }, local: { ...phase.local, mode: 'ranged' } },
      deps: { source: async () => ({ kind: 'opfs', folder: null }), locks: lm.locks, root: opfs(state(), { cell: sizeOf('cell') - 1 }), buildDirectory: async (f) => dirFor((f as unknown as { tag: string }).tag), createReader: () => new FakeReader() },
    })).rejects.toThrow(new RegExp(`${sizeOf('cell') - 1} bytes but the game-file record says ${sizeOf('cell')}`));
    await tick();
    expect(lm.held()).toBe(0);
  });

  it('a refused wait (the lock never comes) is the busy refusal, not a damaged-files one', async () => {
    const locks: SharedLockManager = { request: (async () => { throw new DOMException('aborted', 'AbortError'); }) as never };
    const err = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); },
      phase: { ...phase, portal: { ...phase.portal, mode: 'ranged' }, local: { ...phase.local, mode: 'ranged' } },
      deps: { source: async () => ({ kind: 'opfs', folder: null }), locks, root: opfs(state()) },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect((err as LocalGameFileError).kind).toBe('busy');
  });

  it('a file state.json does not vouch for is refused (cell), while a missing highres is just empty', async () => {
    const st = state();
    delete st.files.highres;
    const lm = lockManager();
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); },
      phase: { ...phase, portal: { ...phase.portal, mode: 'ranged' }, local: { ...phase.local, mode: 'ranged' } },
      deps: { source: async () => ({ kind: 'opfs', folder: null }), locks: lm.locks, root: opfs(st), buildDirectory: async (f) => dirFor((f as unknown as { tag: string }).tag), createReader: () => new FakeReader() },
    });
    expect(sd.highres.fileCount).toBe(0);
    const bad = state();
    bad.files.cell = { ...bad.files.cell!, complete: false };
    await expect(openLocalStreamingDats({
      readWhole: async () => { throw new Error('unused'); },
      phase: { ...phase, portal: { ...phase.portal, mode: 'ranged' }, local: { ...phase.local, mode: 'ranged' } },
      deps: { source: async () => ({ kind: 'opfs', folder: null }), locks: lockManager().locks, root: opfs(bad), buildDirectory: async (f) => dirFor((f as unknown as { tag: string }).tag), createReader: () => new FakeReader() },
    })).rejects.toThrow(/not a complete game file/);
  });
});

// ---- real dats -----------------------------------------------------------------------------------------------------

/** mulberry32: a seeded PRNG (the suite forbids the unseeded one in tests). */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fdSlices(path: string): { file: DatSlices; stats: { calls: number; bytes: number }; close(): void } {
  const fd = openSync(path, 'r');
  const size = fstatSync(fd).size;
  const stats = { calls: 0, bytes: 0 };
  const file = {
    size,
    slice(start: number, end: number) {
      stats.calls++;
      return {
        arrayBuffer: async () => {
          const n = Math.max(0, Math.min(end, size) - start);
          const buf = new Uint8Array(n);
          let done = 0;
          while (done < n) {
            const got = readSync(fd, buf, done, n - done, start + done);
            if (got <= 0) break;
            done += got;
          }
          stats.bytes += n;
          return buf.buffer;
        },
      };
    },
  } as unknown as DatSlices;
  return { file, stats, close: () => closeSync(fd) };
}

describe.skipIf(!existsSync(DAT_PATHS.cell))('LocalDatStore over the real cell.dat', () => {
  let adapter: ReturnType<typeof fdSlices>;
  let store: LocalDatStore;
  let dir: LocalDatDirectory;
  let eagerCount = 0;
  let eagerMs = 0;
  const heapBefore = { v: 0 };
  const before = { calls: 0, bytes: 0 };

  beforeAll(async () => {
    adapter = fdSlices(DAT_PATHS.cell);
    dir = await buildLocalDatDirectory(adapter.file);
    before.calls = adapter.stats.calls;
    before.bytes = adapter.stats.bytes;
    const eager = eagerIds(dir, LOCAL_DAT_PHASE.cell.eager);
    eagerCount = eager.length;
    heapBefore.v = process.memoryUsage().rss;
    const t0 = performance.now();
    store = await LocalDatStore.open({
      ranged: { cell: { directory: dir, reader: createLocalChainReader(adapter.file, dir.header), eager, grouping: 'landblock' } },
    });
    eagerMs = performance.now() - t0;
  }, 300_000);
  afterAll(() => adapter?.close());

  it('opens with the eager set resident (every terrain and info file) and logs what it cost', () => {
    const terrain = dir.listIds().filter((id) => (id & 0xffff) === 0xffff);
    expect(terrain.length).toBeGreaterThan(60000);
    for (const id of terrain.slice(0, 50)) expect(store.isResident('cell', id)).toBe(true);
    expect(store.stats.packBytes).toBeGreaterThan(0);
    expect(store.stats.evictableBytes).toBe(0);
    console.log(`[local-dat-store] cell eager: ${eagerCount} files, ${store.stats.packBytes} B, ${Math.round(eagerMs)} ms, ${adapter.stats.calls - before.calls} slices, ${adapter.stats.bytes - before.bytes} B read by the eager load (directory build excluded) of ${adapter.file.size}; rss delta ${Math.round((process.memoryUsage().rss - heapBefore.v) / 1e6)} MB`);
  });

  it('200 seeded cell files read through the streamed DatDatabase equal the whole-file DatDatabase', async () => {
    const whole = openDat(DAT_PATHS.cell);
    const ids = dir.listIds();
    const rnd = prng(0x5eed);
    const picked = new Set<number>();
    while (picked.size < 200) picked.add(ids[Math.floor(rnd() * ids.length)]);
    const db = store.db('cell');
    const readsBefore = store.counters.readManyCalls;
    let missed = 0;
    for (const id of picked) {
      const { result, scope } = store.scoped(() => db.getFileData(id));
      if (store.isResident('cell', id) && result) {
        expect(new Uint8Array(result), `0x${id.toString(16)}`).toEqual(new Uint8Array(whole.getFileData(id)!));
        continue;
      }
      expect(result).toBeNull();
      expect(scope.missed).toBe(true);
      missed++;
      await store.ensure(scope.keys);
      const got = db.getFileData(id);
      expect(got, `0x${id.toString(16)} after arrival`).not.toBeNull();
      expect(new Uint8Array(got!), `0x${id.toString(16)}`).toEqual(new Uint8Array(whole.getFileData(id)!));
    }
    expect(missed).toBeGreaterThan(20); // most random cell files are EnvCells, not eager
    expect(store.counters.readManyCalls - readsBefore).toBeLessThanOrEqual(missed);
    expect(db.fileCount).toBe(whole.fileCount);
    expect(db.hasFile(0x00010001)).toBe(whole.hasFile(0x00010001));
    expect(db.totalIterations).toBe(whole.totalIterations);
  }, 120_000);
});
