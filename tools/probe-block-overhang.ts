/**
 * DreamWeave perf (arrival ring): how far a landblock's collision reaches
 * past its own 192 m square. Sets ArrivalRing's MARGIN_M (the ring builds a
 * block synchronously when the player is closer than MARGIN_M to its square,
 * so no collision the player can touch is missing).
 *
 * Drives the shipped LandblockObjectStreamer (statics, interior cells and
 * their statics, building shells, landscape scenery through
 * LandblockScenery) over the real cell.dat / portal.dat with the real
 * physics models (resolveObjectPhysics, as main.ts's objectPhysics), then
 * reads every collision source the block registered back out of the
 * DungeonCollision it filled. Mesh builders are stubs; nothing is drawn.
 * DATs are read on demand (FileDatBytes), never whole.
 *
 * A source's reach, in the AC ground plane (x east, y north):
 *   - part BSPs and cell BSPs: the axis-aligned box of every physics polygon
 *     vertex after the part's frame and scale (DungeonCollision floorBounds);
 *   - CylSphere and Sphere obstacles: their disk (centre, radius).
 * Its overhang is the largest distance from any point of that shape to the
 * block's square (0 when it stays inside).
 *
 * Two groups are reported apart. OUTDOOR sources (landblock statics `st`,
 * building shells `bl`, scenery `sc`) stand on the land a surface player
 * walks. INTERIOR sources (interior cells `cell` and their statics `cs`,
 * registered for the cells walkable from a building's doorways) are a
 * building's rooms and the dungeons behind them: a player only stands in
 * one after walking in through that block's own building. The measure is
 * the ground plane only (no heights).
 *
 * Local only (needs DATs). Usage:
 *   npx tsx tools/probe-block-overhang.ts [--dat-dir DIR] [--all | --sample N --seed S] [0xXXYY ...]
 * Default: every landblock (--all). Results to stdout as JSON plus a summary.
 */
import { resolve } from 'node:path';
import * as THREE from 'three';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.js';
import { DungeonCollision, type CollisionKey } from '../packages/renderer/src/world/DungeonCollision.js';
import { LandblockObjectStreamer, type LandblockObjectStreamerDeps } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { createLandblockSceneryBuilder, type LandblockSceneryResult } from '../packages/renderer/src/world/LandblockScenery.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { distanceToBlock } from '../packages/renderer/src/dreamweave/world/ArrivalRing.js';

const BLOCK_M = 192;

/** Overhang (m) of an axis-aligned box past block (bx, by)'s square: the farthest corner's distance to it. */
export function boxOverhang(bx: number, by: number, minX: number, minY: number, maxX: number, maxY: number): number {
  return Math.max(
    distanceToBlock(bx, by, minX, minY), distanceToBlock(bx, by, maxX, minY),
    distanceToBlock(bx, by, minX, maxY), distanceToBlock(bx, by, maxX, maxY),
  );
}

/** Overhang (m) of a disk past block (bx, by)'s square (the distance is convex, so its maximum lies on the rim). */
export function diskOverhang(bx: number, by: number, cx: number, cy: number, r: number): number {
  let m = distanceToBlock(bx, by, cx, cy);
  for (let i = 0; i < 360; i++) {
    const a = (i * Math.PI) / 180;
    m = Math.max(m, distanceToBlock(bx, by, cx + r * Math.cos(a), cy + r * Math.sin(a)));
  }
  return m;
}

export interface OverhangSource { block: number; key: string; kind: string; objId: number | null; overhang: number }

interface CollisionInternals {
  cells: Map<CollisionKey, { floorBounds: { minX: number; maxX: number; minY: number; maxY: number } | null; blockOffsetX: number; blockOffsetY: number }>;
  cylinders: Map<CollisionKey, { x: number; z: number; radius: number }>;
  spheres: Map<CollisionKey, { x: number; z: number; radius: number }>;
}

/** Opens the DATs and builds the shared (cached) object physics + scenery deps. */
export function openProbeDats(datDir: string) {
  const portalDb = new DatDatabase(new FileDatBytes(resolve(datDir, 'client_portal.dat')));
  const cellDb = new DatDatabase(new FileDatBytes(resolve(datDir, 'client_cell_1.dat')));
  const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  const src = { loadSetupModel: (id: number) => sr.loadSetupModel(id), loadGfxObj: (id: number) => mr.loadGfxObj(id) };
  const physicsCache = new Map<number, ObjectPhysicsModel | null>();
  let physicsFailures = 0;
  // As main.ts's objectPhysics (cached per id; an unreadable model is null).
  const objectPhysics = (objId: number): ObjectPhysicsModel | null => {
    let m = physicsCache.get(objId);
    if (m === undefined) {
      try { m = resolveObjectPhysics(objId, src); } catch { m = null; physicsFailures++; }
      physicsCache.set(objId, m);
    }
    return m;
  };
  return { portalDb, cellDb, regionDesc, env, objectPhysics, failures: () => physicsFailures };
}

/** A fresh shipped streamer + collision world over the probe's DATs; the last scenery result per block is kept for object ids. */
export function makeProbeStreamer(d: ReturnType<typeof openProbeDats>) {
  const collision = new DungeonCollision();
  let warnings = 0;
  const warn = { warn: () => { warnings++; } };
  const pool = { addBlock: () => {}, removeBlock: () => {}, setVisible: () => {} };
  const scenery = new Map<number, LandblockSceneryResult | null>();
  const build = createLandblockSceneryBuilder({
    cellDb: d.cellDb, portalDb: d.portalDb, regionDesc: d.regionDesc,
    // Every placement counts as drawable (main.ts asks the instancer; a model it cannot build is skipped there): an upper bound.
    hasModel: () => true,
    objectPhysics: d.objectPhysics, collision, warn,
  });
  const deps: LandblockObjectStreamerDeps = {
    cellDb: d.cellDb,
    addToScene: () => {}, removeFromScene: () => {}, setTerrainVisible: () => {},
    instancer: {
      hasModel: () => true,
      getWorldBBox: (_id, m) => new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1)).applyMatrix4(m),
    },
    sceneryPool: pool, staticsPool: pool, buildingsPool: pool,
    envCells: {
      createCellMesh: () => new THREE.Group(),
      getCellCollisionData: (id) => d.env.getCellCollisionData(id),
      loadEnvCell: (id) => d.env.loadEnvCell(id),
    },
    setupModels: { createSetupMesh: () => new THREE.Group(), loadSetupModel: () => null },
    models: { createMesh: () => new THREE.Group(), loadGfxObj: () => null },
    degradeLod: { attachPart: () => {} } as unknown as LandblockObjectStreamerDeps['degradeLod'],
    collision,
    objectPhysics: d.objectPhysics,
    buildScenery: (bx, by) => { const r = build(bx, by); scenery.set((bx << 8) | by, r); return r; },
    warn,
    onCollisionMeshesChanged: () => {},
    loadRadius: 1,
    budgetMs: 1e9,
  };
  return { streamer: new LandblockObjectStreamer(deps), collision, scenery, warnings: () => warnings };
}

/** Build block (bx, by) with the shipped streamer and return every collision source's overhang past its square. */
export function probeBlock(d: ReturnType<typeof openProbeDats>, s: ReturnType<typeof makeProbeStreamer>, bx: number, by: number): OverhangSource[] {
  const blockKey = (bx << 8) | by;
  s.streamer.loadNow(bx, by);
  const keys = s.streamer.blockCollisionKeys(blockKey) ?? [];
  const c = s.collision as unknown as CollisionInternals;
  let info: LandblockInfo | null | undefined;
  const infoOf = (): LandblockInfo | null => {
    if (info !== undefined) return info;
    const data = d.cellDb.getFileData((((bx & 0xff) << 24) | ((by & 0xff) << 16) | 0xfffe) >>> 0);
    info = data ? new LandblockInfo(new DatReader(data)) : null;
    return info;
  };
  const out: OverhangSource[] = [];
  for (const key of keys) {
    const ks = String(key);
    const parts = ks.split(':');
    const kind = typeof key === 'number' ? 'cell' : parts[0];
    let objId: number | null = null;
    if (kind === 'st') objId = infoOf()?.objects[Number(parts[2])]?.id ?? null;
    else if (kind === 'bl') objId = infoOf()?.buildings[Number(parts[2])]?.modelId ?? null;
    else if (kind === 'sc') objId = s.scenery.get(blockKey)?.entries[Number(parts[2]) - 1]?.objId ?? null;
    else if (kind === 'cs') objId = d.env.loadEnvCell(Number(parts[1]))?.staticObjects[Number(parts[2])]?.id ?? null;
    else if (kind === 'cell') objId = key as number;
    let overhang: number | null = null;
    const cell = c.cells.get(key);
    if (cell?.floorBounds) {
      const b = cell.floorBounds;
      overhang = boxOverhang(bx, by, cell.blockOffsetX + b.minX, cell.blockOffsetY + b.minY, cell.blockOffsetX + b.maxX, cell.blockOffsetY + b.maxY);
    }
    const disk = c.cylinders.get(key) ?? c.spheres.get(key);
    if (disk) overhang = Math.max(overhang ?? 0, diskOverhang(bx, by, disk.x, disk.z, disk.radius));
    if (overhang === null) continue;
    out.push({ block: blockKey, key: ks, kind, objId, overhang });
  }
  return out;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const isMain = process.argv[1]?.endsWith('probe-block-overhang.ts');
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const datDir = opt('--dat-dir') ?? process.env.ACJS_DAT_DIR ?? 'dat';
  const explicit = args.filter((a, i) => a.startsWith('0x') && !['--sample', '--seed', '--dat-dir'].includes(args[i - 1] ?? ''));
  const sampleN = opt('--sample') ? Number(opt('--sample')) : null;
  let seed = Number(opt('--seed') ?? 1) >>> 0;
  const lcg = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const blocks: number[] = explicit.map(a => parseInt(a, 16) & 0xffff);
  if (sampleN !== null) {
    const seen = new Set(blocks);
    while (seen.size < blocks.length + sampleN) seen.add(Math.floor(lcg() * 0x10000));
    blocks.splice(0, blocks.length, ...seen);
  } else if (explicit.length === 0) {
    for (let k = 0; k < 0x10000; k++) blocks.push(k);
  }
  const d = openProbeDats(datDir);
  const t0 = Date.now();
  const groupOf = (kind: string): 'outdoor' | 'interior' => (kind === 'cell' || kind === 'cs' ? 'interior' : 'outdoor');
  const perBlock: { block: number; max: number; outdoor: number; interior: number }[] = [];
  const tops = { outdoor: [] as OverhangSource[], interior: [] as OverhangSource[] };
  const kindMax = new Map<string, number>();
  let s = makeProbeStreamer(d);
  let warnings = 0;
  let sources = 0;
  let withData = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (i % 64 === 0) { warnings += s.warnings(); s = makeProbeStreamer(d); }
    const k = blocks[i];
    const bx = (k >> 8) & 0xff, by = k & 0xff;
    if (!d.cellDb.getFileData((((bx << 24) | (by << 16)) | 0xffff) >>> 0)) continue;
    withData++;
    const src = probeBlock(d, s, bx, by);
    sources += src.length;
    const m = { outdoor: 0, interior: 0 };
    for (const o of src) {
      const g = groupOf(o.kind);
      m[g] = Math.max(m[g], o.overhang);
      kindMax.set(o.kind, Math.max(kindMax.get(o.kind) ?? 0, o.overhang));
      if (o.overhang > 0) {
        const top = tops[g];
        top.push(o);
        if (top.length > 400) { top.sort((a, b) => b.overhang - a.overhang); top.length = 100; }
      }
    }
    perBlock.push({ block: k, max: Math.max(m.outdoor, m.interior), outdoor: m.outdoor, interior: m.interior });
    if (i % 4096 === 0) console.error(`[probe] ${i}/${blocks.length} blocks, ${((Date.now() - t0) / 1000).toFixed(0)} s, rss ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MB`);
  }
  warnings += s.warnings();
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const hex = (v: number, w: number) => `0x${(v >>> 0).toString(16).padStart(w, '0')}`;
  // One row per (block, object): the worst source of each.
  const offendersOf = (top: OverhangSource[]) => {
    top.sort((a, b) => b.overhang - a.overhang);
    const seen = new Set<string>();
    return top.filter(o => { const id = `${o.block}:${o.objId}`; if (seen.has(id)) return false; seen.add(id); return true; }).slice(0, 10)
      .map(o => ({ block: hex(o.block, 4), objId: o.objId === null ? null : hex(o.objId, 8), kind: o.kind, key: o.key, overhang: r2(o.overhang) }));
  };
  const stats = (vals: number[]) => {
    const all = [...vals].sort((a, b) => a - b);
    const over = all.filter(v => v > 0);
    return {
      overAllBlocks: { max: r2(all[all.length - 1] ?? 0), p99: r2(percentile(all, 99)), p95: r2(percentile(all, 95)) },
      blocksOver0: over.length,
      overOverhangingBlocks: { p99: r2(percentile(over, 99)), p95: r2(percentile(over, 95)), p50: r2(percentile(over, 50)) },
      blocksOver: Object.fromEntries([1, 2, 5, 10, 20, 50].map(t => [`${t}m`, all.filter(v => v > t).length])),
    };
  };
  console.log(JSON.stringify({
    blocksRequested: blocks.length, blocksWithData: withData, sources, warnings, physicsFailures: d.failures(),
    seconds: Math.round((Date.now() - t0) / 1000), peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
    outdoor: { ...stats(perBlock.map(b => b.outdoor)), top10: offendersOf(tops.outdoor) },
    interior: { ...stats(perBlock.map(b => b.interior)), top10: offendersOf(tops.interior) },
    all: stats(perBlock.map(b => b.max)),
    maxByKind: Object.fromEntries([...kindMax].map(([k, v]) => [k, r2(v)])),
  }, null, 2));
}
