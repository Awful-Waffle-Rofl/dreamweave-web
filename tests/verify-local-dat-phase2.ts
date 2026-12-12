/**
 * Local dat streaming phase 2 (portal ranged): the phase gate, the "everything except" eager rule, the portal prefetch
 * roots, the open path over fakes and over the real portal.dat, the index cache's directory-only entry, a burst of icon
 * misses, and the map icons' retry on arrival.
 *
 * The gate tests pin that phase 2 is dark by default and independent of the master switch; the real-portal test pins what
 * the runtime receives (the terrain materials, sky and splash build with no streamed miss after the open) rather than the
 * root list itself. Real dats absent -> that describe skips (dataPath honours ACJS_DAT_DIR).
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SurfaceTexture } from '../packages/dat-parser/src/file-types/SurfaceTexture.js';
import { datMissEpoch, noDatMissSince, noteDatMiss, noteDatMissResolved, onDatMissResolved } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { skyObjectRoots } from '../packages/renderer/src/dat/streaming/DatClosure.js';
import { FetchPriority, fileKey, type FileKey } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { LocalGameFileError } from '../packages/renderer/src/dreamweave/files/localGameFileError.js';
import {
  ITERATION_RECORD_ID, LOCAL_DAT_ACTIVE_PHASE, LOCAL_DAT_PHASE, LOCAL_DAT_PHASES, LOCAL_DAT_PHASE_1, LOCAL_DAT_PHASE_2,
  PORTAL_LEAF_TYPE_PREFIXES, eagerIds, localDatPhaseNumber, localDatPhaseTable, localStreamApplies, rolesWithMode,
  type LocalDatRole, type LocalDatRoleConfig, type LocalStreamBuildFlags,
} from '../packages/renderer/src/dreamweave/localDats/config.js';
import { buildLocalDatDirectory } from '../packages/renderer/src/dreamweave/localDats/directory.js';
import { createMapIconSource } from '../packages/renderer/src/dreamweave/map/mapIcons.js';
import { datIndexFileName, type IndexCacheDir } from '../packages/renderer/src/dreamweave/localDats/indexCache.js';
import { localStreamingDats, openLocalStreamingDats, prefetchPortalRoots, type PortalPrefetchReport } from '../packages/renderer/src/dreamweave/localDats/open.js';
import { createLocalChainReader } from '../packages/renderer/src/dreamweave/localDats/reader.js';
import { PORTAL_SPACE_IDS, UI_FONT_ID, chargenFigureRootIds, landscapeRootIds, planPortalRoots, readSplashSubset, terrainRootIds } from '../packages/renderer/src/dreamweave/localDats/roots.js';
import { LocalDatStore } from '../packages/renderer/src/dreamweave/localDats/store.js';
import type { DatSlices, LocalChainReader, LocalDatDirectory, LocalDirEntry } from '../packages/renderer/src/dreamweave/localDats/types.js';
import type { DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { PATCH_SPLASH_DAT_FILES, PATCH_TITLE_IMAGE, patchSplashDependencies } from '../packages/renderer/src/ui/PatchScreen.js';
import { MAP_HOUSE_ICON_MEDIA } from '../packages/renderer/src/ui/MapMarkers.js';
import { DAT_PATHS } from './_harness/dat.js';

// ---- fakes -------------------------------------------------------------------------------------------------------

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
  calls: number[][] = [];
  constructor(readonly role: string = '', readonly log: string[] | null = null) {}
  async readMany(entries: readonly LocalDirEntry[]): Promise<Map<number, ArrayBuffer>> {
    this.calls.push(entries.map((e) => e.id));
    this.log?.push(`read:${this.role}:${entries.length}`);
    const out = new Map<number, ArrayBuffer>();
    for (const e of entries) out.set(e.id, payloadOf(e.id, e.size).buffer as ArrayBuffer);
    return out;
  }
}

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
const lbId = (lb: number, low: number): number => ((lb << 16) | low) >>> 0;

const PLAYER: LocalStreamBuildFlags = { urlOverrides: false, agentBuild: false };
const DEV: LocalStreamBuildFlags = { urlOverrides: true, agentBuild: false };
const AGENT: LocalStreamBuildFlags = { urlOverrides: false, agentBuild: true };
const LOCAL_SOURCES = { portal: { kind: 'local' }, cell: { kind: 'local' }, local: { kind: 'local' }, highres: { kind: 'local' } } as const;
const plan = (search: string, flags: LocalStreamBuildFlags, base: boolean) => ({
  search, flags, hostedSet: false, separateWorld: false, dreamweave: true, sources: LOCAL_SOURCES, base,
});

// ---- the gate ----------------------------------------------------------------------------------------------------

describe('phase 2 gate: its own constant, independent of the master switch', () => {
  it('the active phase is 2 (default on) and LOCAL_DAT_PHASE is its table', () => {
    expect(LOCAL_DAT_ACTIVE_PHASE).toBe(2);
    expect(LOCAL_DAT_PHASE).toBe(LOCAL_DAT_PHASES[2]);
    expect(LOCAL_DAT_PHASE).toBe(LOCAL_DAT_PHASE_2);
    expect(LOCAL_DAT_PHASE.portal.mode).toBe('ranged');
  });

  it('the player build runs the constant phase: portal, cell and highres ranged, the language dat whole', () => {
    const table = localDatPhaseTable('', PLAYER);
    expect(table).toBe(LOCAL_DAT_PHASE_2);
    expect(localStreamApplies(plan('', PLAYER, true), table)).toBe(true);
    expect(rolesWithMode(table, 'ranged')).toEqual(['portal', 'cell', 'highres']);
    expect(rolesWithMode(table, 'whole')).toEqual(['local']);
  });

  it('?localPhase=1 selects phase 1 (the A/B switch) in a dev build and in an agent build', () => {
    for (const flags of [DEV, AGENT]) {
      expect(localDatPhaseNumber('?localPhase=1', flags)).toBe(1);
      expect(localDatPhaseTable('?localPhase=1', flags)).toBe(LOCAL_DAT_PHASE_1);
      expect(rolesWithMode(localDatPhaseTable('?localStream=1&localPhase=1', flags), 'ranged')).toEqual(['cell', 'highres']);
      expect(localStreamApplies(plan('?localStream=1&localPhase=1', flags, false), localDatPhaseTable('?localStream=1&localPhase=1', flags))).toBe(true);
    }
  });

  it('?localPhase is ignored in the player build, in both directions, whatever the constant says', () => {
    expect(localDatPhaseNumber('?localPhase=1', PLAYER)).toBe(LOCAL_DAT_ACTIVE_PHASE);
    expect(localDatPhaseNumber('?localPhase=2', PLAYER, 1)).toBe(1);
    expect(localDatPhaseTable('?localPhase=1', PLAYER)).toBe(LOCAL_DAT_PHASE);
  });

  it('an unknown value keeps the constant; ?localPhase=1 turns a constant of 2 back to phase 1 in a dev build', () => {
    for (const q of ['', '?localPhase=', '?localPhase=3', '?localPhase=x', '?localPhase=2.0']) expect(localDatPhaseNumber(q, DEV)).toBe(LOCAL_DAT_ACTIVE_PHASE);
    expect(localDatPhaseNumber('?localPhase=3', DEV, 1)).toBe(1);
    expect(localDatPhaseNumber('?localPhase=2', DEV, 1)).toBe(2);
  });

  it('a phase number never turns the mechanism on: master switch off + ?localPhase=2 is the whole boot', () => {
    const table = localDatPhaseTable('?localPhase=2', DEV);
    expect(localStreamApplies(plan('?localPhase=2', DEV, false), table)).toBe(false); // the master switch off
    // ... and ?localStream=0 still wins over a master switch that is on.
    expect(localStreamApplies(plan('?localStream=0&localPhase=2', DEV, true), localDatPhaseTable('?localStream=0&localPhase=2', DEV))).toBe(false);
  });

  it('phase 2 is phase 1 plus a ranged portal that prefetches and caches no eager bytes; nothing else moves', () => {
    expect(LOCAL_DAT_PHASE_2.local).toBe(LOCAL_DAT_PHASE_1.local);
    expect(LOCAL_DAT_PHASE_2.cell).toBe(LOCAL_DAT_PHASE_1.cell);
    expect(LOCAL_DAT_PHASE_2.highres).toBe(LOCAL_DAT_PHASE_1.highres);
    expect(LOCAL_DAT_PHASE_2.portal).toMatchObject({ mode: 'ranged', grouping: 'file', prefetchRoots: true, cacheEagerBytes: false });
    expect(LOCAL_DAT_PHASE_2.portal.eager.excludeTypePrefixes).toEqual([0x06, 0x0a]);
    expect(PORTAL_LEAF_TYPE_PREFIXES).toEqual([0x06, 0x0a]);
  });
});

// ---- the eager rule ----------------------------------------------------------------------------------------------

describe('the "everything except" eager rule', () => {
  const portalFiles = [
    0x01000001, 0x02000001, 0x03000001, 0x04000001, 0x05000001, 0x06000001, 0x06000002, 0x08000001, 0x0a000001, 0x0a000002,
    0x0d000001, 0x13000000, 0x21000001, 0x40000000, ITERATION_RECORD_ID,
  ].map((id) => ({ id, size: 16 }));
  const dir = fakeDirectory(portalFiles);

  it('phase 2 portal: every file but Texture (0x06) and Wave (0x0A), the iteration record included', () => {
    const got = eagerIds(dir, LOCAL_DAT_PHASE_2.portal.eager);
    expect(got).toEqual([
      0x01000001, 0x02000001, 0x03000001, 0x04000001, 0x05000001, 0x08000001, 0x0d000001, 0x13000000, 0x21000001, 0x40000000, ITERATION_RECORD_ID,
    ]);
    for (const id of got) expect([0x06, 0x0a]).not.toContain(id >>> 24);
  });

  it('an exact id wins over the exclusion, and the other clauses still add to it', () => {
    expect(eagerIds(dir, { excludeTypePrefixes: [0x06, 0x0a], ids: [0x06000002] })).toContain(0x06000002);
    expect(eagerIds(dir, { excludeTypePrefixes: [0x06, 0x0a], ids: [0x06000002] })).not.toContain(0x06000001);
    expect(eagerIds(dir, { excludeTypePrefixes: [0x06, 0x0a, 0x0d, 0x01, 0x02, 0x03, 0x04, 0x05, 0x08, 0x13, 0x21, 0x40, 0xff], typePrefixes: [0x0a] }))
      .toEqual([0x0a000001, 0x0a000002]);
  });

  it('an exclusion that lists nothing selects every file; no clause selects none', () => {
    expect(eagerIds(dir, { excludeTypePrefixes: [] }).length).toBe(portalFiles.length);
    expect(eagerIds(dir, {})).toEqual([]);
  });

  it('phase 1 rules are unchanged by the new clause (cell: terrain and info; highres: the record)', () => {
    const cell = fakeDirectory([{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 4 }, { id: lbId(1, 0xfffe), size: 4 }, { id: lbId(1, 0x100), size: 4 }]);
    expect(eagerIds(cell, LOCAL_DAT_PHASE_1.cell.eager)).toEqual([lbId(1, 0xfffe), lbId(1, 0xffff), ITERATION_RECORD_ID]);
  });
});

// ---- the open path over fakes ------------------------------------------------------------------------------------

describe('openLocalStreamingDats with a ranged portal (fakes)', () => {
  const TEXTURE_IN_PRELOAD = 0x06004d26;
  const TEXTURE_NOT_A_ROOT = 0x06009999;
  const WAVE_NOT_A_ROOT = 0x0a000099;
  const files: Record<LocalDatRole, Array<{ id: number; size: number }>> = {
    portal: [
      0x02000306, 0x25000010, 0x030005ac, UI_FONT_ID, ITERATION_RECORD_ID, // eager by type
      PATCH_TITLE_IMAGE, MAP_HOUSE_ICON_MEDIA, TEXTURE_IN_PRELOAD, TEXTURE_NOT_A_ROOT, WAVE_NOT_A_ROOT, // on disk
    ].map((id) => ({ id, size: 24 })),
    local: [{ id: 0x21000001, size: 20 }],
    cell: [{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 40 }, { id: lbId(1, 0xfffe), size: 24 }],
    highres: [{ id: 0x41000001, size: 20 }, { id: ITERATION_RECORD_ID, size: 16 }],
  };
  const phase: Record<LocalDatRole, LocalDatRoleConfig> = {
    ...LOCAL_DAT_PHASE_2,
    local: { mode: 'ranged', eager: {}, grouping: 'file' }, // the fakes have no whole language dat
  };
  const dirs: Record<string, LocalDatDirectory> = {};
  for (const r of Object.keys(files) as LocalDatRole[]) dirs[r] = fakeDirectory(files[r]);
  const noFile = { size: 0, slice: () => { throw new Error('no read expected'); } } as unknown as DatSlices;

  async function open(extra: { onPortal?: (db: unknown) => void; preload?: number[]; phaseOverride?: Record<LocalDatRole, LocalDatRoleConfig>; noListener?: boolean } = {}) {
    const log: string[] = [];
    const readers: FakeReader[] = [];
    const reports: PortalPrefetchReport[] = [];
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('every role is ranged here'); },
      phase: extra.phaseOverride ?? phase,
      ...(extra.onPortal ? { onPortal: (db: never) => { log.push('onPortal'); extra.onPortal!(db); } } : {}),
      ...(extra.preload ? { preloadTextureIds: () => extra.preload! } : {}),
      ...(extra.noListener ? {} : { onPrefetch: (r: PortalPrefetchReport) => reports.push(r) }),
      deps: {
        source: async () => ({
          kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true, identity: () => null,
          fileFor: async (role: DatRole) => ({ ...noFile, tag: role }) as unknown as DatSlices,
        }) as never,
        locks: null,
        indexCache: false,
        buildDirectory: async (f) => dirs[(f as unknown as { tag: string }).tag],
        createReader: (f) => { const r = new FakeReader((f as unknown as { tag: string }).tag, log); readers.push(r); return r; },
      },
    });
    return { sd, log, readers, reports };
  }

  it('the prefetch makes the roots resident before the open returns, and only the roots', async () => {
    const r = await open({ preload: [TEXTURE_IN_PRELOAD] });
    expect(r.sd.store.isResident('portal', 0x02000306)).toBe(true); // eager type
    expect(r.sd.store.isResident('portal', MAP_HOUSE_ICON_MEDIA)).toBe(true); // the house icon root
    expect(r.sd.store.isResident('portal', TEXTURE_IN_PRELOAD)).toBe(true); // GameUI's preload art
    expect(r.sd.store.isResident('portal', PATCH_TITLE_IMAGE)).toBe(true); // the splash
    expect(r.sd.store.isResident('portal', TEXTURE_NOT_A_ROOT)).toBe(false); // everything else streams on demand
    expect(r.sd.store.isResident('portal', WAVE_NOT_A_ROOT)).toBe(false);
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0].files).toBeGreaterThanOrEqual(3);
    // Every byte the prefetch brought in is pinned (one-shot consumers read them long after the boot; the LRU never takes them).
    expect(r.reports[0].bytes).toBeGreaterThan(0);
    // The three non-eager portal roots (title image, house icon, preload art: 24 B each) are the pinned bytes; the fake's
    // ranged language file (20 B, read by the layout walk) is not a root of the portal prefetch.
    expect(r.reports[0].pinnedBytes).toBe(3 * 24);
    expect((r.sd.store as LocalDatStore).stats.pinnedBytes).toBe(3 * 24);
    expect(r.sd.portal.getFileData(TEXTURE_NOT_A_ROOT)).toBeNull(); // a miss ...
    await r.sd.store.ensure([fileKey('portal', TEXTURE_NOT_A_ROOT)]);
    expect(r.sd.portal.getFileData(TEXTURE_NOT_A_ROOT)).not.toBeNull(); // ... then there
    // ... and an on-demand file read after the prefetch is an ordinary LRU unit: only the prefetch's own files are pinned.
    expect((r.sd.store as LocalDatStore).stats.pinnedBytes).toBe(3 * 24);
  });

  it('the REAL boot passes no onPrefetch: the roots are still made resident and pinned (the report is optional, the prefetch is not)', async () => {
    const r = await open({ preload: [TEXTURE_IN_PRELOAD], noListener: true });
    expect(r.reports).toEqual([]); // nobody listened ...
    expect(r.sd.store.isResident('portal', MAP_HOUSE_ICON_MEDIA)).toBe(true); // ... and the prefetch ran anyway
    expect(r.sd.store.isResident('portal', TEXTURE_IN_PRELOAD)).toBe(true);
    expect(r.sd.store.isResident('portal', PATCH_TITLE_IMAGE)).toBe(true);
    expect(r.sd.store.isResident('portal', TEXTURE_NOT_A_ROOT)).toBe(false);
    expect((r.sd.store as LocalDatStore).stats.pinnedBytes).toBe(3 * 24);
  });

  it('a prefetch walk that fails pins the roots and every file it got to, and does not fail the open (no terrain here)', async () => {
    const r = await open({ preload: [TEXTURE_IN_PRELOAD] });
    const failing = Object.assign(Object.create(r.sd), {
      closure: { ensure: async () => { throw new Error('read failed'); }, edges: (k: FileKey) => r.sd.closure.edges(k) },
    }) as typeof r.sd;
    const pinned: FileKey[] = [];
    const report = await prefetchPortalRoots(failing, { preloadTextureIds: () => [TEXTURE_IN_PRELOAD] }, (keys) => { pinned.push(...keys); });
    expect(report.problems.some((p) => p.startsWith('ensure:'))).toBe(true);
    // The roots (resident from the real open's prefetch) are pinned although ensure returned nothing.
    expect(pinned).toContain(fileKey('portal', MAP_HOUSE_ICON_MEDIA));
    expect(pinned).toContain(fileKey('portal', TEXTURE_IN_PRELOAD));
    expect(pinned).toContain(fileKey('portal', PATCH_TITLE_IMAGE));
    expect(pinned).not.toContain(fileKey('portal', TEXTURE_NOT_A_ROOT));
  });

  it('a terrain group that cannot be planned fails the open loudly (LocalGameFileError), not a silent log', async () => {
    const r = await open();
    const brokenRegion = Object.assign(Object.create(r.sd.portal), {
      getFileData: (id: number) => (id === 0x13000000 ? new Uint8Array(64).fill(0xff).buffer : r.sd.portal.getFileData(id)),
    });
    const broken = Object.assign(Object.create(r.sd), { portal: brokenRegion }) as typeof r.sd;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(prefetchPortalRoots(broken, {})).rejects.toBeInstanceOf(LocalGameFileError);
    } finally { warn.mockRestore(); }
  });

  it('the splash is handed over from a small early read of its own files, BEFORE the eager set loads', async () => {
    let subset: { fileIds: number[]; getFileData(id: number): ArrayBuffer | null } | null = null;
    const r = await open({ onPortal: (db) => { subset = db as never; } });
    expect(subset).not.toBeNull();
    expect(subset!.getFileData(PATCH_TITLE_IMAGE)).not.toBeNull();
    expect(subset!.fileIds).toContain(PATCH_TITLE_IMAGE);
    // Order on the portal file: the splash read, onPortal, and only then the eager chunk (the store's own read).
    const portal = r.log.filter((e) => e === 'onPortal' || e.startsWith('read:portal'));
    expect(portal[0]).toBe('read:portal:1'); // the title image alone: the only splash file the fake dat has
    expect(portal[1]).toBe('onPortal');
    expect(portal.slice(2).some((e) => e.startsWith('read:portal'))).toBe(true);
  });

  it('a splash read that fails does not fail the open: the prefetch still makes the splash files resident', async () => {
    const log: string[] = [];
    const reports: PortalPrefetchReport[] = [];
    let first = true;
    const sd = await openLocalStreamingDats({
      readWhole: async () => { throw new Error('every role is ranged here'); },
      phase,
      onPortal: () => { log.push('onPortal'); },
      onPrefetch: (rep) => reports.push(rep),
      deps: {
        source: async () => ({
          kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true, identity: () => null,
          fileFor: async (role: DatRole) => ({ ...noFile, tag: role }) as unknown as DatSlices,
        }) as never,
        locks: null,
        indexCache: false,
        buildDirectory: async (f) => dirs[(f as unknown as { tag: string }).tag],
        createReader: (f) => {
          const tag = (f as unknown as { tag: string }).tag;
          const r = new FakeReader(tag);
          if (tag !== 'portal') return r;
          return { readMany: async (e: readonly LocalDirEntry[]) => { if (first) { first = false; throw new Error('simulated early read failure'); } return r.readMany(e); } };
        },
      },
    });
    expect(log).toEqual([]); // no splash was handed over
    expect(sd.store.isResident('portal', PATCH_TITLE_IMAGE)).toBe(true); // the store's prefetch has it
  });

  it('a phase without prefetchRoots (the earlier config-only table) prefetches nothing and reports nothing', async () => {
    const r = await open({ phaseOverride: { ...phase, portal: { mode: 'ranged', eager: { typePrefixes: [0x02] }, grouping: 'file' } } });
    expect(r.reports).toEqual([]);
    expect(r.sd.store.isResident('portal', MAP_HOUSE_ICON_MEDIA)).toBe(false);
    expect(r.sd.store.isResident('portal', 0x02000306)).toBe(true);
  });

  it('uiArtRoots names the HUD art only when the portal is ranged; phase 1 keeps the empty list', async () => {
    const r = await open();
    expect(Array.isArray(r.sd.uiArtRoots())).toBe(true); // computed (empty on the fakes: no layouts parse)
    const store = await LocalDatStore.open({ ranged: { cell: { directory: dirs.cell, reader: new FakeReader(), grouping: 'landblock' } } });
    expect(localStreamingDats(store).uiArtRoots()).toEqual([]);
    expect(localStreamingDats(store).worldPacksResident()).toBe(true);
  });

  it('the root plan always names portal space, the UI font and the house icon, and a failing group is empty and reported', () => {
    const problems: string[] = [];
    const p = planPortalRoots({
      portal: { getFileData: () => { throw new Error('boom'); }, hasFile: () => false },
      local: { listFileIds: () => [], getFileData: () => null },
      preloadTextureIds: () => [0x06004d26],
    }, (g) => problems.push(g));
    for (const id of PORTAL_SPACE_IDS) expect(p.world).toContain(id);
    expect(p.world).toContain(UI_FONT_ID);
    expect(p.world).toContain(MAP_HOUSE_ICON_MEDIA);
    expect(p.world).toContain(0x06004d26);
    expect(problems).toEqual(expect.arrayContaining(['MasterProperty', 'terrain', 'sky', 'cursors']));
  });
});

// ---- the index cache saves the directory only for phase 2's portal -----------------------------------------------

describe('the OPFS index cache and the portal eager set', () => {
  const FILE_SIZE = 1 << 20;
  class MemFile {
    data = new Uint8Array(0);
    constructor(readonly dir: MemDir, public name: string) {}
    async getFile() { const d = this.data.slice(); return { arrayBuffer: async () => d.buffer as ArrayBuffer }; }
    async createWritable() { return { write: async (b: Uint8Array) => { this.data = b.slice(); }, close: async () => {}, abort: async () => {} }; }
    async move(dest: MemDir, name: string) { this.dir.files.delete(this.name); this.name = name; dest.files.set(name, this); }
  }
  class MemDir implements IndexCacheDir {
    dirs = new Map<string, MemDir>();
    files = new Map<string, MemFile>();
    async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<IndexCacheDir> {
      let d = this.dirs.get(name);
      if (!d) { if (!opts?.create) throw new Error('NotFoundError'); d = new MemDir(); this.dirs.set(name, d); }
      return d;
    }
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      let f = this.files.get(name);
      if (!f) { if (!opts?.create) throw new Error('NotFoundError'); f = new MemFile(this, name); this.files.set(name, f); }
      return f as never;
    }
    async removeEntry(name: string): Promise<void> { this.files.delete(name); }
    async *entries(): AsyncIterable<[string, { kind: string }]> { for (const n of [...this.files.keys()]) yield [n, { kind: 'file' }]; }
  }
  /** A dat file that answers the header read like a real dat (the cache proves the file by it), and zeros elsewhere. */
  const fakeDatFile = (role: DatRole): DatSlices => ({
    tag: role,
    size: FILE_SIZE,
    slice: (a: number, b: number) => {
      const raw = new Uint8Array(Math.max(0, b - a));
      if (a === 0x12c && b === 0x1a0) {
        const dv = new DataView(raw.buffer);
        dv.setUint32(0x140 - a, 0x5442, true); dv.setUint32(0x144 - a, 0x100, true); dv.setUint32(0x148 - a, FILE_SIZE, true);
        dv.setUint32(0x14c - a, 2, true); dv.setUint32(0x150 - a, 1, true); dv.setUint32(0x160 - a, 0x400, true); dv.setUint32(0x170 - a, 0x25000000, true);
      }
      return { arrayBuffer: async () => raw.buffer as ArrayBuffer };
    },
  }) as unknown as DatSlices;
  /** The cache folder (dreamweave/dat-index/v1), looked up each time: it is created by the first save. */
  const cacheDir = (root: MemDir): MemDir | undefined => root.dirs.get('dreamweave')?.dirs.get('dat-index')?.dirs.get('v1');
  const pad4 = (n: number): number => (n + 3) & ~3;
  /** The eager-file count recorded in a cache file (layout: indexCache.ts header comment). */
  function eagerCountOf(bytes: Uint8Array): number {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let p = 12 + pad4(dv.getUint32(8, true));
    p += 4 + pad4(dv.getUint32(p, true));
    return dv.getUint32(p, true);
  }

  async function savedEagerCounts(cfg: Record<LocalDatRole, LocalDatRoleConfig>): Promise<Record<string, number>> {
    const root = new MemDir();
    const files: Record<LocalDatRole, Array<{ id: number; size: number }>> = {
      portal: [0x02000001, 0x02000002, 0x06000001].map((id) => ({ id, size: 20 })),
      local: [{ id: 0x21000001, size: 20 }],
      cell: [{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 40 }, { id: lbId(1, 0xfffe), size: 24 }],
      highres: [{ id: 0x41000001, size: 20 }, { id: ITERATION_RECORD_ID, size: 16 }],
    };
    await openLocalStreamingDats({
      readWhole: async () => { throw new Error('every role is ranged here'); },
      phase: cfg,
      deps: {
        source: async () => ({
          kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true,
          identity: (role: DatRole) => `folder:install:${FILE_SIZE}:1:${role}`, fileFor: async (role: DatRole) => fakeDatFile(role),
        }) as never,
        locks: null,
        indexRoot: root,
        buildDirectory: async (f) => fakeDirectory(files[(f as unknown as { tag: LocalDatRole }).tag]),
        createReader: () => new FakeReader(),
      },
    });
    const end = Date.now() + 3000;
    while ((cacheDir(root)?.files.size ?? 0) < 4 && Date.now() < end) await tick(5);
    const out: Record<string, number> = {};
    for (const [name, f] of cacheDir(root)?.files ?? []) {
      const role = name.split('-')[0];
      out[role] = eagerCountOf(f.data);
    }
    return out;
  }

  const base: Record<LocalDatRole, LocalDatRoleConfig> = {
    portal: { mode: 'ranged', eager: { typePrefixes: [0x02] }, grouping: 'file' },
    local: { mode: 'ranged', eager: {}, grouping: 'file' },
    cell: { mode: 'ranged', eager: LOCAL_DAT_PHASE_1.cell.eager, grouping: 'landblock' },
    highres: { mode: 'ranged', eager: LOCAL_DAT_PHASE_1.highres.eager, grouping: 'file' },
  };

  it('a role that sets cacheEagerBytes false saves its directory and no eager file; the others save theirs', async () => {
    const counts = await savedEagerCounts({ ...base, portal: { ...base.portal, cacheEagerBytes: false } });
    expect(counts.portal).toBe(0);
    expect(counts.cell).toBeGreaterThan(0);
    expect(counts.highres).toBeGreaterThan(0);
  });

  it('without the setting the portal saves its eager files too (the default is unchanged)', async () => {
    const counts = await savedEagerCounts(base);
    expect(counts.portal).toBe(2);
    expect(counts.cell).toBeGreaterThan(0);
  });

  it('the entry written for a cache-less eager set loads: a second open reads the eager files from the dat', async () => {
    const root = new MemDir();
    const readers: FakeReader[] = [];
    const run = async () => {
      readers.length = 0;
      const files = { portal: [0x02000001, 0x06000001].map((id) => ({ id, size: 20 })), other: [{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 40 }] };
      return openLocalStreamingDats({
        readWhole: async () => { throw new Error('ranged'); },
        phase: { ...base, portal: { ...base.portal, cacheEagerBytes: false }, local: { mode: 'ranged', eager: {}, grouping: 'file' } },
        deps: {
          source: async () => ({
            kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true,
            identity: (role: DatRole) => `folder:install:${FILE_SIZE}:1:${role}`,
            fileFor: async (role: DatRole) => fakeDatFile(role),
          }) as never,
          locks: null,
          indexRoot: root,
          buildDirectory: async (f) => fakeDirectory(((f as unknown as { tag: string }).tag === 'portal' ? files.portal : files.other)),
          createReader: () => { const r = new FakeReader(); readers.push(r); return r; },
        },
      });
    };
    await run();
    const end = Date.now() + 3000;
    while ((cacheDir(root)?.files.size ?? 0) < 4 && Date.now() < end) await tick(5);
    expect(cacheDir(root)?.files.size).toBe(4);
    const second = await run();
    expect(second.store.isResident('portal', 0x02000001)).toBe(true); // the eager file is there ...
    expect(readers.some((r) => r.calls.flat().includes(0x02000001))).toBe(true); // ... because it was read from the dat
    expect(readers.some((r) => r.calls.flat().includes(lbId(1, 0xffff)))).toBe(false); // while the cell's own cached eager file was not
    expect(typeof datIndexFileName('portal', 'x')).toBe('string');
  });
});

// ---- a burst of icon misses ---------------------------------------------------------------------------------------

describe('a burst of icon misses on a ranged portal', () => {
  it('N Texture misses raised in one tick are ONE readMany and ONE arrival notice, and each arrives', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => 0x06002000 + i);
    const dir = fakeDirectory([...ids.map((id) => ({ id, size: 64 })), { id: 0x02000001, size: 16 }]);
    const reader = new FakeReader();
    const store = await LocalDatStore.open({ ranged: { portal: { directory: dir, reader, eager: eagerIds(dir, { excludeTypePrefixes: [0x06, 0x0a] }), grouping: 'file' } } });
    reader.calls.length = 0;
    const db = store.db('portal');
    let arrivals = 0;
    const off = onDatMissResolved(() => { arrivals++; });
    const { scope } = store.scoped(() => { for (const id of ids) expect(db.getFileData(id)).toBeNull(); });
    expect(scope.missed).toBe(true);
    await store.ensure(scope.keys, FetchPriority.Critical);
    await tick(80); // the arrival signal coalesces over 50 ms
    off();
    expect(reader.calls).toHaveLength(1);
    expect(reader.calls[0].slice().sort((a, b) => a - b)).toEqual(ids);
    expect(store.counters.batches).toBe(1);
    expect(store.counters.arrivalNotices).toBe(1);
    expect(arrivals).toBe(1);
    for (const id of ids) expect(db.getFileData(id)).not.toBeNull();
  });
});

// ---- the map icons retry on arrival --------------------------------------------------------------------------------

describe('map icons (the house) draw again when the texture arrives', () => {
  afterEach(() => { vi.useRealTimers(); });
  const image = () => {
    const img = { complete: true, naturalWidth: 8, onload: null as null | (() => void), src: '' };
    return img as unknown as HTMLImageElement;
  };

  it('a null URL arms one arrival listener, however many draws ask; the arrival redraws once and the icon then loads', () => {
    vi.useFakeTimers();
    let url: string | null = null;
    const redraw = vi.fn();
    const asked: number[] = [];
    const icon = createMapIconSource({ textureUrl: (id) => { asked.push(id); return url; }, redraw, makeImage: image });
    expect(icon(MAP_HOUSE_ICON_MEDIA)).toBeNull();
    expect(icon(MAP_HOUSE_ICON_MEDIA)).toBeNull();
    expect(icon(MAP_HOUSE_ICON_MEDIA)).toBeNull();
    vi.advanceTimersByTime(100);
    expect(redraw).not.toHaveBeenCalled(); // nothing arrived yet
    url = 'data:image/png;base64,AA==';
    noteDatMissResolved();
    vi.advanceTimersByTime(100);
    expect(redraw).toHaveBeenCalledTimes(1);
    const img = icon(MAP_HOUSE_ICON_MEDIA);
    expect(img).not.toBeNull();
    expect(img!.src).toBe(url);
    (img as unknown as { onload: () => void }).onload();
    expect(redraw).toHaveBeenCalledTimes(2); // the image's own load redraws too
    noteDatMissResolved();
    vi.advanceTimersByTime(100);
    expect(redraw).toHaveBeenCalledTimes(2); // the listener disarmed itself
  });

  it('an arrival of some other file re-arms on the next draw that still has no URL (it keeps asking, bounded by arrivals)', () => {
    vi.useFakeTimers();
    const redraw = vi.fn();
    const icon = createMapIconSource({ textureUrl: () => null, redraw, makeImage: image });
    icon(1);
    noteDatMissResolved(); vi.advanceTimersByTime(100);
    expect(redraw).toHaveBeenCalledTimes(1);
    icon(1); // the redraw asked again
    noteDatMissResolved(); vi.advanceTimersByTime(100);
    expect(redraw).toHaveBeenCalledTimes(2);
  });

  it('with whole dats (no miss, no arrival) a URL that exists loads at once and nothing is armed', () => {
    const redraw = vi.fn();
    const icon = createMapIconSource({ textureUrl: () => 'data:x', redraw, makeImage: image });
    expect(icon(5)).not.toBeNull();
    expect(redraw).not.toHaveBeenCalled();
  });
});

// ---- the real portal.dat -----------------------------------------------------------------------------------------

function fdSlices(path: string): { file: DatSlices; close(): void } {
  const fd = openSync(path, 'r');
  const size = fstatSync(fd).size;
  const file = {
    size,
    slice(start: number, end: number) {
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
          return buf.buffer;
        },
      };
    },
  } as unknown as DatSlices;
  return { file, close: () => closeSync(fd) };
}

const HAVE_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

describe.skipIf(!HAVE_DATS)('phase 2 over the real portal.dat', () => {
  let adapter: ReturnType<typeof fdSlices>;
  let dir: LocalDatDirectory;
  let report: PortalPrefetchReport;
  let sd: Awaited<ReturnType<typeof openLocalStreamingDats>>;
  let splash: { fileIds: number[]; getFileData(id: number): ArrayBuffer | null } | null = null;
  let GameUI: typeof import('../packages/renderer/src/ui/GameUI.js').GameUI;

  const fakeDirs: Record<string, LocalDatDirectory> = {
    cell: fakeDirectory([{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 40 }, { id: lbId(1, 0xfffe), size: 24 }]),
    highres: fakeDirectory([{ id: ITERATION_RECORD_ID, size: 16 }]),
  };
  const noFile = { size: 0, slice: () => { throw new Error('no read expected'); } } as unknown as DatSlices;

  beforeAll(async () => {
    GameUI = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
    adapter = fdSlices(DAT_PATHS.portal);
    dir = await buildLocalDatDirectory(adapter.file);
    sd = await openLocalStreamingDats({
      readWhole: async () => readFileSync(DAT_PATHS.local).buffer.slice(0) as ArrayBuffer, // only 'local' is whole in phase 2
      phase: LOCAL_DAT_PHASE_2,
      onPortal: (db) => { splash = db as never; },
      preloadTextureIds: () => GameUI.preloadTextureIds(),
      onPrefetch: (r) => { report = r; },
      deps: {
        source: async () => ({
          kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true, identity: () => null,
          fileFor: async (role: DatRole) => (role === 'portal' ? adapter.file : ({ ...noFile, tag: role }) as unknown as DatSlices),
        }) as never,
        locks: null,
        indexCache: false,
        buildDirectory: async (f) => (f === adapter.file ? dir : fakeDirs[(f as unknown as { tag: string }).tag]),
        createReader: (f, d) => (f === adapter.file ? createLocalChainReader(f, d.header) : new FakeReader()),
      },
    });
  }, 600_000);

  it('eager selection on the real directory: every file but Texture and Wave, the iteration record included', () => {
    const all = dir.listIds();
    const eager = eagerIds(dir, LOCAL_DAT_PHASE_2.portal.eager);
    const leaves = all.filter((id) => [0x06, 0x0a].includes(id >>> 24));
    expect(leaves.length).toBeGreaterThan(20000);
    expect(eager.length).toBe(all.length - leaves.length);
    expect(eager.some((id) => [0x06, 0x0a].includes(id >>> 24))).toBe(false);
    expect(eager).toContain(ITERATION_RECORD_ID);
    const bytes = eager.reduce((n, id) => n + dir.sizeOf(id), 0);
    console.log(`[phase2] eager ${eager.length} of ${all.length} files, ${bytes} B of ${all.reduce((n, id) => n + dir.sizeOf(id), 0)} B; ${leaves.length} leaf files stay on disk`);
    expect(bytes).toBeGreaterThan(150e6);
    expect(bytes).toBeLessThan(250e6); // "about 193 MB" of 852 MB
    // The store holds exactly that set, each file's bytes intact.
    for (const id of eager.filter((_, i) => i % 997 === 0)) expect(sd.store.isResident('portal', id)).toBe(true);
    expect(sd.store.isResident('portal', PATCH_TITLE_IMAGE)).toBe(true); // a Texture: prefetched, not eager
    expect(sd.store.stats.packBytes).toBeGreaterThanOrEqual(bytes); // the eager set (the cell and highres fakes add a few bytes)
  });

  it('the splash subset covers every splash file the dat has, with its fonts\' sheets and the press sound\'s waves', () => {
    expect(splash).not.toBeNull();
    for (const id of PATCH_SPLASH_DAT_FILES) if (dir.has(id)) expect(splash!.getFileData(id), `0x${id.toString(16)}`).not.toBeNull();
    const full = new Set<number>();
    const queue = PATCH_SPLASH_DAT_FILES.slice();
    const direct = new Map<number, ArrayBuffer>();
    for (const id of splash!.fileIds) direct.set(id, splash!.getFileData(id)!);
    while (queue.length) {
      const id = queue.pop()!;
      if (full.has(id) || !direct.has(id)) continue;
      full.add(id);
      for (const d of patchSplashDependencies(id, direct.get(id)!)) if (d && dir.has(d)) { expect(direct.has(d), `dependency 0x${d.toString(16)} of 0x${id.toString(16)}`).toBe(true); queue.push(d); }
    }
    expect(splash!.fileIds.length).toBeGreaterThan(PATCH_SPLASH_DAT_FILES.length);
  });

  it('the prefetch report: what it named, what it made resident, how long it took', () => {
    console.log(`[phase2] prefetch: ${report.roots} roots (splash ${report.splashRoots}, pre-world ${report.preworldRoots}, world ${report.worldRoots}) -> ${report.files} files, ${report.bytes} B, ${report.ms} ms`);
    expect(report.problems).toEqual([]);
    console.log(`[phase2] pinned ${report.pinnedBytes} B of ${report.bytes} B prefetched`);
    expect(report.pinnedBytes).toBe(report.bytes); // all of it is pinned
    expect(report.files).toBeGreaterThan(500);
    expect(report.bytes).toBeGreaterThan(5e6);
    expect(report.bytes).toBeLessThan(200e6); // well under the 256 MB resident cap, so nothing it fetched is dropped at once
  });

  it('every root group is resident with its closure: terrain, sky, portal space, preload art, cursors, UI font, house icon, layouts', async () => {
    const { skyInfo } = new RegionDesc(new DatReader(sd.portal.getFileData(0x13000000)!));
    for (const k of skyObjectRoots(skyInfo)) expect(sd.closure.isClosed(k), `sky root ${k}`).toBe(true);
    for (const id of terrainRootIds(sd.portal)) expect(sd.closure.isClosed(fileKey('portal', id)), `terrain root 0x${id.toString(16)}`).toBe(true);
    for (const id of [...PORTAL_SPACE_IDS, UI_FONT_ID, MAP_HOUSE_ICON_MEDIA]) expect(sd.closure.isClosed(fileKey('portal', id)), `0x${id.toString(16)}`).toBe(true);
    const missingPreload = GameUI.preloadTextureIds().filter((id) => dir.has(id) && !sd.store.isResident('portal', id));
    expect(missingPreload.map((id) => `0x${id.toString(16)}`)).toEqual([]);
    const hud = sd.uiArtRoots();
    expect(hud.length).toBeGreaterThan(100);
    for (const k of hud) expect(sd.closure.isClosed(k), `HUD root ${k}`).toBe(true);
    // The house icon and every cursor the mapper names are in.
    expect(sd.store.isResident('portal', MAP_HOUSE_ICON_MEDIA)).toBe(true);
  });

  it('THE RUNTIME: the terrain materials, blend and road overlays and detail surfaces build with no streamed miss after the open', async () => {
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { TerrainRenderer } = await import('../packages/renderer/src/terrain/TerrainRenderer.js');
    const { TerrainManager } = await import('../packages/renderer/src/terrain/TerrainManager.js');
    const { detailTexturing } = await import('../packages/renderer/src/models/DetailTexturing.js');
    const region = new RegionDesc(new DatReader(sd.portal.getFileData(0x13000000)!));
    const texMerge = region.terrainInfo.landSurfaces.texMerge!;
    const buildTerrain = (db: typeof sd.portal): void => {
      const textureManager = new TextureManager(db, 2048, 4096, null);
      const terrainManager = new TerrainManager({ loadRadius: 8, landHeightTable: region.landDefs.landHeightTable });
      const renderer = new TerrainRenderer(new THREE.Scene(), terrainManager);
      renderer.buildTerrainMaterials(texMerge.terrainDesc, textureManager, texMerge.baseTexSize);
      renderer.buildTerrainBlendOverlays(texMerge, textureManager);
      renderer.buildRoadOverlays(texMerge, textureManager);
      detailTexturing.loadSurfaces(texMerge, textureManager);
    };
    const epoch = datMissEpoch();
    buildTerrain(sd.portal);
    expect(noDatMissSince(epoch)).toBe(true);

    // The positive control: the same build over a store that never prefetched DOES miss, so the assertion above can fail.
    const bare = await LocalDatStore.open({
      ranged: { portal: { directory: dir, reader: createLocalChainReader(adapter.file, dir.header), eager: eagerIds(dir, LOCAL_DAT_PHASE_2.portal.eager), grouping: 'file' } },
    });
    const epoch2 = datMissEpoch();
    buildTerrain(bare.db('portal'));
    expect(noDatMissSince(epoch2)).toBe(false);
  }, 300_000);

  it('the chargen preview figures (the human base figures, hosted worldCore) are resident and pinned after the open', async () => {
    const roots = chargenFigureRootIds(sd.portal);
    expect(roots.length).toBeGreaterThan(20);
    for (const id of roots) expect(sd.closure.isClosed(fileKey('portal', id)), `figure root 0x${id.toString(16)}`).toBe(true);
    // WorldSplit.ts: "an NPC read 0x01001860 / 0x01001864 at the login": the base figures' GfxObjs.
    for (const id of [0x01001860, 0x01001864]) if (dir.has(id)) expect(sd.store.isResident('portal', id), `0x${id.toString(16)}`).toBe(true);
    // THE RUNTIME: CharacterModelBuilder builds the default figure of each human heritage and sex with no streamed miss.
    const buildFigures = async (db: typeof sd.portal): Promise<void> => {
      const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
      const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
      const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
      const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
      const { DegradeLod } = await import('../packages/renderer/src/models/DegradeLod.js');
      const { ClothingRenderer } = await import('../packages/renderer/src/models/ClothingRenderer.js');
      const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
      const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
      const textureManager = new TextureManager(db, 2048, 4096, null);
      const materialFactory = new MaterialFactory(db, textureManager);
      const modelRenderer = new ModelRenderer(db, materialFactory);
      const setupModelRenderer = new SetupModelRenderer(db, modelRenderer);
      setupModelRenderer.setDegradeLod(new DegradeLod(db));
      const clothingRenderer = new ClothingRenderer(db, setupModelRenderer, modelRenderer, materialFactory);
      const builder = new CharacterModelBuilder(db, setupModelRenderer, clothingRenderer, new AppearanceManager(db));
      const appearance = { hairStyle: 0, hairColor: 0, eyesStrip: 0, eyeColor: 0, skinColor: 0, noseStyle: 0, mouthStyle: 0, headgearStyle: 0, headgearColor: 0, shirtStyle: 0, shirtColor: 0, pantsStyle: 0, pantsColor: 0, footwearStyle: 0, footwearColor: 0 };
      for (const heritage of [1, 2, 3]) for (const gender of [1, 2]) builder.buildCharacterModel(heritage, gender, appearance as never);
    };
    const epoch = datMissEpoch();
    await buildFigures(sd.portal);
    expect(noDatMissSince(epoch)).toBe(true);
    // The positive control: the same builds over a store that never prefetched DO miss.
    const bare = await LocalDatStore.open({
      ranged: { portal: { directory: dir, reader: createLocalChainReader(adapter.file, dir.header), eager: eagerIds(dir, LOCAL_DAT_PHASE_2.portal.eager), grouping: 'file' } },
    });
    const epoch2 = datMissEpoch();
    await buildFigures(bare.db('portal'));
    expect(noDatMissSince(epoch2)).toBe(false);
  }, 300_000);

  it('the independent derivation (tools/lib/world-split regionTerrainLeaves) is a subset of what the prefetch made resident', async () => {
    const { regionTerrainLeaves } = await import('../tools/lib/world-split.js');
    const leaves = regionTerrainLeaves((id) => sd.portal.getFileData(id));
    expect(leaves.length).toBeGreaterThan(20);
    expect(leaves.filter((id) => !sd.store.isResident('portal', id)).map((id) => `0x${id.toString(16)}`)).toEqual([]);
  });

  it('phase 1 (the ?localPhase=1 A/B table) on the same open path: the portal is whole, nothing is prefetched, no HUD roots', async () => {
    const reports: PortalPrefetchReport[] = [];
    const wholeRoles: string[] = [];
    let onPortalArg: unknown = null;
    const sd1 = await openLocalStreamingDats({
      readWhole: async (role) => { wholeRoles.push(role); return readFileSync(DAT_PATHS.local).buffer.slice(0) as ArrayBuffer; },
      phase: LOCAL_DAT_PHASE_1,
      onPortal: (db) => { onPortalArg = db; },
      onPrefetch: (r) => reports.push(r),
      deps: {
        source: async () => ({
          kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true, identity: () => null,
          fileFor: async (role: DatRole) => ({ ...noFile, tag: role }) as unknown as DatSlices,
        }) as never,
        locks: null,
        indexCache: false,
        buildDirectory: async (f) => fakeDirs[(f as unknown as { tag: string }).tag],
        createReader: () => new FakeReader(),
      },
    });
    expect(wholeRoles).toEqual(['portal', 'local']);
    expect(reports).toEqual([]);
    expect(onPortalArg).toBe(sd1.portal); // the whole, parsed portal, as before
    expect(sd1.uiArtRoots()).toEqual([]);
    expect((sd1.store.stats as { pinnedBytes?: number }).pinnedBytes).toBe(0);
  });

  it('SOUNDS: Waves are not eager; SoundPlayer\'s fetchMissing (store.request, Critical: main.ts) makes a first play load', async () => {
    const { SoundPlayer } = await import('../packages/renderer/src/audio/SoundPlayer.js');
    const waveId = dir.listIds(0x0a)[0];
    expect(sd.store.isResident('portal', waveId)).toBe(false);
    const decoded: ArrayBuffer[] = [];
    const audio = { decodeWavData: async (b: ArrayBuffer) => { decoded.push(b); return {} as AudioBuffer; } } as never;
    const player = new SoundPlayer(sd.portal, audio, sd.portal);
    player.fetchMissing = (id) => sd.store.request('portal', id, FetchPriority.Critical);
    expect(await player.decodeWave(waveId, 'world')).not.toBeNull();
    expect(decoded).toHaveLength(1);
    expect(sd.store.isResident('portal', waveId)).toBe(true);
    // Without the hook the same first play finds nothing (the control: the hook is what makes it load).
    const other = dir.listIds(0x0a)[1];
    const bare = new SoundPlayer(sd.portal, audio, sd.portal);
    expect(await bare.decodeWave(other, 'world')).toBeNull();
  });

  it('a failed walk that left a terrain root unreachable fails the open as a LocalGameFileError; one that left the terrain whole does not', async () => {
    const landscape = landscapeRootIds(sd.portal);
    expect(landscape.length).toBeGreaterThan(5);
    const closure = { ensure: async () => { throw new Error('read failed'); }, edges: (k: FileKey) => sd.closure.edges(k) };
    const storeWithout = (missing: Set<number>) => Object.assign(Object.create(sd.store), {
      isResident: (dat: 'portal' | 'cell' | 'local' | 'highres', id: number) => (dat === 'portal' && missing.has(id) ? false : sd.store.isResident(dat, id)),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const whole = Object.assign(Object.create(sd), { closure }) as typeof sd;
      const pinned: FileKey[] = [];
      const ok = await prefetchPortalRoots(whole, { preloadTextureIds: () => GameUI.preloadTextureIds() }, (k) => { pinned.push(...k); });
      expect(ok.problems.some((p) => p.startsWith('ensure:'))).toBe(true); // a failure that left the terrain whole is a logged problem
      expect(pinned.length).toBeGreaterThan(500); // ... and what the walk reached is still pinned
      const lost = Object.assign(Object.create(sd), { closure, store: storeWithout(new Set([landscape[0]])) }) as typeof sd;
      await expect(prefetchPortalRoots(lost, { preloadTextureIds: () => GameUI.preloadTextureIds() })).rejects.toBeInstanceOf(LocalGameFileError);
    } finally { warn.mockRestore(); }
  });

  it('closes the adapter', () => { adapter.close(); noteDatMiss(); });
});

// ---- Very High: the highres level on the real files ----------------------------------------------------------------

const HAVE_HIGHRES = HAVE_DATS && existsSync(DAT_PATHS.highres);

describe.skipIf(!HAVE_HIGHRES)('phase 2 at Very High over the real portal and highres files', () => {
  let portalFile: ReturnType<typeof fdSlices>;
  let highFile: ReturnType<typeof fdSlices>;
  let portalDir: LocalDatDirectory;
  let highDir: LocalDatDirectory;
  let GameUI: typeof import('../packages/renderer/src/ui/GameUI.js').GameUI;
  const noFile = { size: 0, slice: () => { throw new Error('no read expected'); } } as unknown as DatSlices;
  const fakeDirs: Record<string, LocalDatDirectory> = {
    cell: fakeDirectory([{ id: ITERATION_RECORD_ID, size: 16 }, { id: lbId(1, 0xffff), size: 40 }, { id: lbId(1, 0xfffe), size: 24 }]),
  };

  beforeAll(async () => {
    GameUI = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
    portalFile = fdSlices(DAT_PATHS.portal);
    highFile = fdSlices(DAT_PATHS.highres);
    portalDir = await buildLocalDatDirectory(portalFile.file);
    highDir = await buildLocalDatDirectory(highFile.file);
  }, 600_000);

  async function openAt(wantsHighRes: boolean) {
    let report!: PortalPrefetchReport;
    const sd = await openLocalStreamingDats({
      readWhole: async () => readFileSync(DAT_PATHS.local).buffer.slice(0) as ArrayBuffer,
      phase: LOCAL_DAT_PHASE_2,
      preloadTextureIds: () => GameUI.preloadTextureIds(),
      wantsHighRes: () => wantsHighRes,
      onPrefetch: (r) => { report = r; },
      deps: {
        source: async () => ({
          kind: 'folder', mode: 'install', folderName: 'x', check: {} as never, has: () => true, pinned: () => true, identity: () => null,
          fileFor: async (role: DatRole) => (role === 'portal' ? portalFile.file : role === 'highres' ? highFile.file : ({ ...noFile, tag: role }) as unknown as DatSlices),
        }) as never,
        locks: null,
        indexCache: false,
        buildDirectory: async (f) => (f === portalFile.file ? portalDir : f === highFile.file ? highDir : fakeDirs[(f as unknown as { tag: string }).tag]),
        createReader: (f, d) => (f === portalFile.file || f === highFile.file ? createLocalChainReader(f, d.header) : new FakeReader()),
      },
    });
    return { sd, report };
  }

  const highresResident = (sd: Awaited<ReturnType<typeof openAt>>['sd']): { files: number; bytes: number } => {
    let files = 0; let bytes = 0;
    for (const id of highDir.listIds()) if (id !== ITERATION_RECORD_ID && sd.store.isResident('highres', id)) { files++; bytes += highDir.sizeOf(id); }
    return { files, bytes };
  };

  it('Very High: the landscape textures keep their level 0 on disk, the environment ones are prefetched, and the pinned bytes stay bounded', async () => {
    const { sd, report } = await openAt(true);
    const hi = highresResident(sd);
    console.log(`[phase2 very high] ${report.roots} roots -> ${report.files} files, ${report.bytes} B prefetched, ${report.pinnedBytes} B pinned; highres level resident: ${hi.files} files, ${hi.bytes} B`);
    let landscapeLevels = 0;
    for (const id of landscapeRootIds(sd.portal)) {
      const data = sd.portal.getFileData(id);
      if (!data || id >>> 24 !== 0x05) continue;
      const levels = SurfaceTexture.read(new DatReader(data)).textures;
      if (levels.length < 2 || !highDir.has(levels[0])) continue;
      landscapeLevels++;
      expect(sd.store.isResident('highres', levels[0])).toBe(false); // never drawn at the landscape kind: not fetched, not pinned
    }
    expect(landscapeLevels).toBeGreaterThan(5); // the real terrain has highres level-0 files to leave out (else this test proves nothing)
    expect(hi.files).toBeGreaterThan(0); // ... and environment textures did get theirs
    expect(report.pinnedBytes).toBeGreaterThan(0);
    expect(report.pinnedBytes).toBeLessThan(0.5 * 256 * 1024 * 1024); // well inside the resident cap
    (sd.store as LocalDatStore).close();
  }, 300_000);

  it('the same open at High pulls no level-0 files at all', async () => {
    const { sd, report } = await openAt(false);
    expect(highresResident(sd).files).toBe(0);
    console.log(`[phase2 high] ${report.pinnedBytes} B pinned`);
    (sd.store as LocalDatStore).close();
  }, 300_000);

  it('closes the adapters', () => { portalFile.close(); highFile.close(); noteDatMiss(); });
});
