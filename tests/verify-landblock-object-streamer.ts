/**
 * DEBT.main-ts-extractions — world/LandblockObjectStreamer (landblock
 * statics / interior cells / building exteriors / scenery, their collision
 * keys, the sealed-interior landscape toggle and the budgeted load
 * scheduler), lifted out of main.ts's main() closure. Driven with real
 * LandblockInfo bytes (0xXXYYFFFE layout per ACE LandblockInfo.Unpack / our
 * parser), a real DungeonCollision as the outdoor collision world, and stub
 * renderers.
 *
 * Pins: a block's objects + collision keys register on load and ALL retire
 * on unload (REND.scenery-collision-never-removed for the scenery keys too);
 * the unload radius keeps its hysteresis past the object ring; blocks
 * streamed in while inside a sealed interior arrive hidden and come back
 * with the landscape without force-showing invisible-by-design meshes; the
 * scheduler loads the player's block synchronously and the rest over pumps.
 *
 * PERF.5 — retail per-ring content (LScape::get_block_orient @ 00504f90,
 * CLandBlock::notify_change_size @ 005302c0): objects draw only on the 3×3
 * full-detail blocks around the player whatever the landscape radius; one
 * ring further is prefetched hidden; crossing a block edge re-centres the ring.
 *
 * PERF.3 — interior cells are lazy: render meshes for the building-portal
 * stab cells only (the PVS cells build on demand and retire with the
 * player's block), collision for the cells walkable from those doorways.
 *
 * DreamWeave collision-first (release-frame split candidate 2, `?collisionfirst=`):
 * loadCollisionNow registers exactly origin/main loadNow's collision keys at
 * once (golden captured from origin/main f775e14's loadNow on the block
 * below); the stab-cell meshes and the show step run as a visual job, and the
 * end state equals loadNow's.
 */
import { describe, it, expect, vi } from 'vitest';
import { objectRingPoint } from '../packages/renderer/src/world/objectRingPoint.js';
import { LandblockObjectStreamer, ringContentReadings, type LandblockObjectStreamerDeps } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import type { AnchorHolder } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import type { LoadPolicy } from '../packages/renderer/src/world/LandblockLoadScheduler.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import type { ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import type { CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { StaticScriptDriver } from '../packages/renderer/src/world/StaticScriptDriver.js';
import { StaticAnchor, StaticAnchorRecords, type AnchorGroup } from '../packages/renderer/src/world/StaticAnchorRecords.js';
import { objectUnloadRadius, landblockDetailReduction, RETAIL_FULL_DETAIL_RADIUS, objectRingRadius } from '../packages/renderer/src/world/LandscapeDrawDistance.js';
import { applySurfaceCellVisibility, collectWalkableCells } from '../packages/renderer/src/world/buildingCells.js';
import { DAT_ARRIVAL_COALESCE_MS, noteDatMiss, noteDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

const POOLED_STATIC = 0x01000001;   // a GfxObj static: no node (C3-sc)
const FALLBACK_STATIC = 0x02000002; // a Setup static with no script and no animation: no node
const BUILDING = 0x01000010;        // a building: its shell parts and footprint, no mesh

interface PortalSpec { flags?: number; otherCellId: number; stabs?: number[] }

/** LandblockInfo bytes: id, numCells, two stabs, one building (with `portals`), no restriction table. */
function landblockInfoBytes(infoId: number, numCells: number, portals: PortalSpec[] = [], stabIds: readonly number[] = [POOLED_STATIC, FALLBACK_STATIC]): ArrayBuffer {
  const out: Array<['u32' | 'u16' | 'f32', number]> = [];
  out.push(['u32', infoId], ['u32', numCells]);
  const stabs = stabIds.map((id, i) => ({ id, x: 20 + 40 * i, y: 30 + 40 * i, z: 5 }));
  out.push(['u32', stabs.length]);
  // The second stab is yawed 90° about AC z (w = z = √½).
  for (const [i, s] of stabs.entries()) {
    const q = i === 1 ? [Math.SQRT1_2, 0, 0, Math.SQRT1_2] : [1, 0, 0, 0];
    out.push(['u32', s.id], ['f32', s.x], ['f32', s.y], ['f32', s.z], ['f32', q[0]], ['f32', q[1]], ['f32', q[2]], ['f32', q[3]]);
  }
  out.push(['u16', 1], ['u16', 0]); // one building, packMask 0
  out.push(['u32', BUILDING], ['f32', 100], ['f32', 100], ['f32', 0], ['f32', 1], ['f32', 0], ['f32', 0], ['f32', 0]);
  out.push(['u32', 0], ['u32', portals.length]); // numLeaves, portal count
  for (const p of portals) {
    const list = p.stabs ?? [];
    out.push(['u16', p.flags ?? 0], ['u16', p.otherCellId], ['u16', 0], ['u16', list.length]);
    for (const c of list) out.push(['u16', c]);
    if (list.length % 2 === 1) out.push(['u16', 0]); // CBldPortal align(4)
  }
  const size = out.reduce((n, [t]) => n + (t === 'u16' ? 2 : 4), 0);
  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  let o = 0;
  for (const [t, v] of out) {
    if (t === 'u32') { dv.setUint32(o, v >>> 0, true); o += 4; }
    else if (t === 'u16') { dv.setUint16(o, v, true); o += 2; }
    else { dv.setFloat32(o, v, true); o += 4; }
  }
  return buf;
}

/** A CylSphere-only physics model (posts, lamps): one cylinder obstacle per object. */
const POST_MODEL: ObjectPhysicsModel = {
  parts: [], hasPhysicsBSP: false,
  cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 2 }],
  spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 0.5 },
};

interface HarnessOpts {
  loadRadius?: number;
  numCells?: number;
  portals?: PortalSpec[];
  /** cell index → its CellPortals' otherCellIds (0xFFFF = outside). */
  cellPortals?: Record<number, number[]>;
  scenery?: boolean;
  /** Each built cell hands its onAnchor one script anchor (C3-cl). */
  cellAnchors?: boolean;
  /** The two LandblockInfo stabs' ids (default POOLED_STATIC, FALLBACK_STATIC). */
  stabIds?: readonly number[];
  /** Setup id → its DefaultScript. */
  defaultScripts?: Record<number, number>;
  /** Setup id → its DefaultAnimation (SWEEP1006B). */
  defaultAnims?: Record<number, number>;
  /** Setup ids whose one part rests this many metres above the object origin (Resting placement 0x65). */
  partRise?: Record<number, number>;
  /** Scenery entries' object ids (default two pooled 0x01000077 GfxObjs). */
  sceneryIds?: readonly number[];
  /** Extra deps (RELEASE.dat-streaming: blockData / trackMisses). */
  extra?: Partial<LandblockObjectStreamerDeps>;
}

/** A one-triangle collision part tagged with the env cell it stands for (-1: a building). */
function collisionPart(envCellId: number) {
  return {
    id: 0, world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: null,
    side: 2, landMesh: envCellId < 0, envCellId,
  };
}

/** The script anchors (not the cell groups) among what was attached. */
const scripted = (list: readonly AnchorHolder[]): StaticAnchor[] => list.filter((o): o is StaticAnchor => o instanceof StaticAnchor);

function makeStreamer(opts: HarnessOpts = {}) {
  /** What the block holds attached to the static script driver now: C13c has no scene, an anchor or an anchor group is `attach`ed and `detach`ed. */
  const scene = new Set<AnchorHolder>();
  const collision = new DungeonCollision();
  // Cell BSPs: record the registrations instead of building real BSPs.
  const cellKeys = new Set<number>();
  vi.spyOn(collision, 'addCell').mockImplementation((id: number) => { cellKeys.add(id); });
  const realRemove = collision.removeKey.bind(collision);
  vi.spyOn(collision, 'removeKey').mockImplementation((key) => { if (typeof key === 'number') cellKeys.delete(key); realRemove(key); });
  // The blocks whose objects are shown now, as the streamer's object signal tells acgl2's world feed (`objectsShown`), and every call in order.
  const shown = new Set<number>();
  const shownLog: string[] = [];
  // C3-sc: the real record store the streamer links its script anchors into.
  const anchors = new StaticAnchorRecords();
  const cellMeshCalls: number[] = [];
  const cellGroups = new Map<number, AnchorGroup & { name: string }>(); // the anchor group each built cell handed the streamer (latest per cell)
  const sceneryCalls: number[] = [];
  const numCells = opts.numCells ?? 1;
  const attached: AnchorHolder[] = [];
  const detached: AnchorHolder[] = [];
  // C3-z: the animation hosts the streamer registers (StaticAnimationDriver.add / remove), in order.
  const animCalls: Array<{ op: 'add'; id: number; spec: Parameters<NonNullable<LandblockObjectStreamerDeps['animations']>['add']>[0] } | { op: 'remove'; id: number }> = [];
  let nextAnim = 1;
  const deps: LandblockObjectStreamerDeps = {
    cellDb: { getFileData: (id) => ((id & 0xffff) === 0xfffe ? landblockInfoBytes(id, numCells, opts.portals, opts.stabIds) : null) },
    animations: {
      add: (spec) => { const id = nextAnim++; animCalls.push({ op: 'add', id, spec }); return id; },
      remove: (id) => { animCalls.push({ op: 'remove', id }); },
    },
    objectsShown: (k, on) => { shownLog.push(`${k.toString(16)} ${on}`); if (on) shown.add(k); else shown.delete(k); },
    anchorRecords: anchors,
    envCells: {
      createCellAnchors: (cellId, make) => {
        cellMeshCalls.push(cellId); const g = Object.assign({ visible: true, cellId, anchors: [] as StaticAnchor[] }, { name: `envcell_${cellId.toString(16)}` }); cellGroups.set(cellId, g);
        if (opts.cellAnchors && make) { const a = make({ name: 'static_script_cell', setupId: 0x020001eb, scriptId: 0x3300000b, setup: { parts: [], placementFrames: new Map(), defaultScale: [], parentIndex: [] } as never, pose: [0, 0, 0, 0, 0, 0, 1, 1] }); a.group = g; g.anchors.push(a); }
        return g;
      },
      getCellCollisionData: () => ({ cellStruct: {} as CellStruct, position: {} as Frame }),
      loadEnvCell: (cellId) => ({
        staticObjects: [],
        cellPortals: (opts.cellPortals?.[cellId & 0xffff] ?? []).map((otherCellId) => ({ flags: 0, polygonId: 0, otherCellId, otherPortalId: 0 })),
      }),
    },
    setupModels: {
      loadSetupModel: (id) => (opts.defaultScripts?.[id] || opts.defaultAnims?.[id]
        ? ({ defaultScript: opts.defaultScripts?.[id] ?? 0, defaultAnimation: opts.defaultAnims?.[id] ?? 0, parts: [0x01000001], placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: opts.partRise?.[id] ?? 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]), defaultScale: [], parentIndex: [] } as unknown as SetupModel) : null),
    },
    staticScripts: { attach: (o) => { attached.push(o); scene.add(o); }, detach: (o) => { detached.push(o); scene.delete(o); } },
    // A pivot-centred model (vertices from −1 to +1 in height): it must still
    // be placed at its exact frame (VISUAL.holtburg-roof-plank).
    models: {
      loadGfxObj: () => null,
    },
    degradeLod: {},
    collision,
    objectPhysics: () => POST_MODEL,
    ...(opts.scenery ? {
      buildScenery: (bx: number, by: number) => {
        sceneryCalls.push((bx << 8) | by);
        const key = `sc:${bx}:${by}`;
        collision.addCylinderObstacle(key, bx * 192 + 10, by * 192 + 10, 1);
        const ids = opts.sceneryIds ?? [0x01000077, 0x01000077];
        const entries = ids.map((objId, i) => ({ objId, pose: Float64Array.from([bx * 192 + 10 + i, 3, by * 192 + 10, 0, 0, 0, 1, 1.25]) }));
        return { entries, collisionKeys: [key] };
      },
    } : {}),
    warn: { warn: (d) => { throw new Error(`unexpected streaming warning: ${d}`); } },
    // The camera ray's render geometry: one triangle per building and per cell, enough to see the streamer file and retire the groups.
    collisionBuild: {
      buildingParts: () => [collisionPart(-1)],
      cellParts: (cellId) => ({ geometry: collisionPart(cellId), statics: [collisionPart(cellId)] }),
    },
    loadRadius: opts.loadRadius ?? 1,
    budgetMs: 1e9,
    ...opts.extra,
  };
  const streamer = new LandblockObjectStreamer(deps);
  return {
    streamer, scene, collision, shown, shownLog, anchors, cellKeys, cellMeshCalls, cellGroups, sceneryCalls, attached, detached, animCalls,
    get dirty() { return collision.collisionParts.count; },
  };
}

const cellsOf = (h: ReturnType<typeof makeStreamer>, blockKey: number) => h.streamer.surfaceCellRecord.blocks.get(blockKey)?.meshes;

describe('LandblockObjectStreamer — load registers, unload retires', () => {
  it('a walk-in dungeon running blocks past its own block stays loaded and shown to its far end (BUG.walkin-dungeon-past-block)', () => {
    const KEY = (0x20 << 8) | 0x0f, ROOM = 0x200f0100;
    const walkSouth = (cell: number) => {
      const h = makeStreamer({ numCells: 2, portals: [{ otherCellId: 0x100 }] });
      h.streamer.loadNow(0x20, 0x0f);
      const at: Array<[number, boolean, boolean]> = []; // blocks south, shown, collision kept
      for (let dz = 60; dz >= -900; dz -= 20) {
        const p = objectRingPoint(cell, () => false, 0x20 * 192 + 50, 0x0f * 192 + dz, { x: 0, z: 0, blockX: 0, blockY: 0 });
        h.streamer.pump(p.blockX, p.blockY, { x: p.x, z: p.z, dirX: 0, dirZ: -1 });
        at.push([dz, h.streamer.surfaceCellRecord.blocks.has(KEY) && h.shown.has(KEY), h.cellKeys.has(ROOM)]);
      }
      return at;
    };
    expect(walkSouth(ROOM).filter(([, shown, kept]) => !shown || !kept)).toEqual([]);
    // The control: the same walk outdoors hides the block past the ring, then unloads it.
    const out = walkSouth(0);
    expect(out.find(([, shown]) => !shown)![0]).toBe(-260);
    expect(out.find(([, , kept]) => !kept)![0]).toBe(-580);
  });

  it("loads a block's statics (pooled + per-object), building shell and collision keys", () => {
    const h = makeStreamer();
    h.streamer.loadNow(0x20, 0x30);
    const blockKey = (0x20 << 8) | 0x30;
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true); // no ring centre yet → shown
    expect(h.shown.has(blockKey)).toBe(true); // the world feed was told the block's objects are shown
    // C3-sc: no static and no building builds a three mesh (acgl2 draws them from the dats), and the block's one interior cell is not
    // referenced by any building portal (PERF.3 - no mesh, no collision).
    expect(h.scene.size).toBe(0);
    // 2 statics + 1 building, each one CylSphere → one cylinder obstacle.
    expect(h.collision.cylinderCount).toBe(3);
    expect(h.streamer.blockCollisionKeys(blockKey)).toHaveLength(3);
    expect(h.streamer.buildingShells).toHaveLength(1);
    expect(h.streamer.buildingShells[0].blockKey).toBe(blockKey);
    expect(h.streamer.surfaceCellRecord.blocks.has(blockKey)).toBe(true);
    expect(h.streamer.totalModelsPlaced).toBe(3);
    // Loading again is a no-op (the LandblockInfo id is tracked).
    h.streamer.loadNow(0x20, 0x30);
    expect(h.collision.cylinderCount).toBe(3);
  });

  it('moving beyond the unload radius retires every object, pool range, shell, cell and collision key; the block can reload', () => {
    const h = makeStreamer({ loadRadius: 8, numCells: 2, portals: [{ otherCellId: 0x100 }], scenery: true });
    h.streamer.loadNow(0x20, 0x30);
    const blockKey = (0x20 << 8) | 0x30;
    expect(h.cellKeys.has(0x20300100)).toBe(true);
    expect(h.collision.cylinderCount).toBe(4); // 3 objects + 1 scenery obstacle
    const gen0 = h.streamer.surfaceCellGeneration;
    // The unload radius is the object ring + the 2-block hysteresis, whatever the landscape radius.
    const keep = objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS);
    expect(h.streamer.unloadRadius).toBe(keep);
    h.streamer.unloadDistant(0x20 + keep, 0x30);
    expect(h.collision.cylinderCount).toBe(4);
    // One block further: everything goes (REND.scenery-collision-never-removed: scenery keys too).
    h.streamer.unloadDistant(0x20 + keep + 1, 0x30);
    expect(h.collision.cylinderCount).toBe(0);
    expect(h.cellKeys.size).toBe(0);
    expect(h.scene.size).toBe(0);
    expect(h.shown.has(blockKey)).toBe(false); // the world feed was told the objects went
    expect(h.anchors.size).toBe(0); // every anchor record went back with its block
    expect(h.streamer.buildingShells).toHaveLength(0);
    expect(h.streamer.surfaceCellRecord.blocks.has(blockKey)).toBe(false);
    expect(h.streamer.surfaceCellGeneration).toBe(gen0 + 1);
    expect(h.streamer.loadedBuildingMeshes.has(blockKey)).toBe(false);
    expect(h.collision.collisionParts.count).toBe(0); // the building and cell parts retire with the block
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(false);
    h.streamer.loadNow(0x20, 0x30);
    expect(h.collision.cylinderCount).toBe(4);
  });

  it('setLoadRadius moves the landscape radius; the object ring stays the retail 3×3 (PERF.5)', () => {
    const h = makeStreamer({ loadRadius: 8 });
    expect(h.streamer.objectRadius).toBe(1);
    h.streamer.setLoadRadius(3);
    expect(h.streamer.loadRadius).toBe(3);
    expect(h.streamer.objectRadius).toBe(1);
    expect(h.streamer.unloadRadius).toBe(objectUnloadRadius(1));
  });
});

describe('LandblockObjectStreamer — sealed-interior landscape toggle', () => {
  it('hides loaded + newly streamed objects; restoring shows only what it hid', () => {
    const h = makeStreamer({ numCells: 1, portals: [{ otherCellId: 0x100 }], cellPortals: {} });
    h.streamer.loadNow(0x20, 0x30);
    // An invisible-by-design mesh (the surface rule hid the stab cell).
    const cell = h.cellGroups.get(0x20300100)!;
    cell.visible = false;
    h.streamer.setLandscapeVisible(false);
    expect([...h.scene].every((o) => !o.visible)).toBe(true);
    h.streamer.loadNow(0x21, 0x30); // streamed in while inside
    expect([...h.scene].every((o) => !o.visible)).toBe(true);
    h.streamer.setLandscapeVisible(true);
    expect(cell.visible).toBe(false); // never force-shown
    // Block 0x2130's stab cell (visible when built) comes back; block 0x2030's stays hidden (the surface rule hid it before). The statics build no mesh.
    expect([...h.scene].filter((o) => o.visible)).toHaveLength(1);
  });
});

describe('LandblockObjectStreamer — REND.landblock-streaming-one-frame scheduler wiring', () => {
  it("streamAround queues the prefetch window; a pump loads the player's block synchronously and the budget fills the rest", () => {
    const h = makeStreamer({ loadRadius: 8 });
    h.streamer.streamAround(0x40, 0x40);
    expect(h.streamer.isBlockLoaded(0x40, 0x40)).toBe(false); // queued, not built
    h.streamer.pump(0x40, 0x40);
    const p = h.streamer.prefetchRadius;
    expect(p).toBe(2);
    for (let dx = -p; dx <= p; dx++) {
      for (let dy = -p; dy <= p; dy++) expect(h.streamer.isBlockLoaded(0x40 + dx, 0x40 + dy), `${dx},${dy}`).toBe(true);
    }
    // PERF.5 — nothing beyond the prefetch ring is built at landscape radius 8.
    expect(h.streamer.isBlockLoaded(0x43, 0x40)).toBe(false);
  });

  it('loadAround builds the object ring synchronously (world entry / teleport)', () => {
    const h = makeStreamer({ loadRadius: 8 });
    h.streamer.loadAround(0x40, 0x40);
    expect(h.collision.cylinderCount).toBe(9 * 3);
    expect(h.streamer.isBlockLoaded(0x42, 0x40)).toBe(false); // the prefetch ring waits for the pump
  });
});

describe('PERF.5 — retail per-ring landblock content (LScape::get_block_orient @ 00504f90)', () => {
  it('reduction by Chebyshev distance: d<2 → 1, d<3 → 2, d≤4 → 4, else 8; full detail is the 3×3', () => {
    expect(landblockDetailReduction(0, 0)).toBe(1);
    expect(landblockDetailReduction(1, -1)).toBe(1);
    expect(landblockDetailReduction(-2, 0)).toBe(2);
    expect(landblockDetailReduction(2, 2)).toBe(2);
    expect(landblockDetailReduction(3, 1)).toBe(4);
    expect(landblockDetailReduction(0, -4)).toBe(4);
    expect(landblockDetailReduction(5, 0)).toBe(8);
    expect(landblockDetailReduction(8, 8)).toBe(8);
    expect(RETAIL_FULL_DETAIL_RADIUS).toBe(1);
    for (const r of [3, 5, 8, 11, 15, 25]) expect(objectRingRadius(r)).toBe(1);
  });

  it('at landscape radius 8 only the 3×3 around the player draws; the prefetch ring is built but hidden', () => {
    const h = makeStreamer({ loadRadius: 8, scenery: true });
    h.streamer.loadAround(0x40, 0x40);
    h.streamer.pump(0x40, 0x40);
    const shown: number[] = [];
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const inner = Math.abs(dx) <= 1 && Math.abs(dy) <= 1;
        const key = ((0x40 + dx) << 8) | (0x40 + dy);
        expect(h.streamer.isBlockShown(0x40 + dx, 0x40 + dy), `${dx},${dy}`).toBe(inner);
        expect(h.shown.has(key), `${dx},${dy} told shown`).toBe(inner);
        if (inner) shown.push(key);
      }
    }
    expect(h.shown.size).toBe(9);
    expect(h.streamer.census()).toMatchObject({ blocks: 25, shownBlocks: 9 });
    // shownModels counts only the SHOWN blocks' statics + buildings (3 per fixture block): the 16 hidden prefetch blocks' 48 are in
    // totalModelsPlaced but not here. Debug census read by the perf tools (window.__ac.contentSize).
    expect(h.streamer.census().shownModels).toBe(27);
    expect(h.streamer.totalModelsPlaced).toBe(75);
  });

  it('crossing a block edge re-centres the ring from the per-frame pump without rebuilding anything', () => {
    const h = makeStreamer({ loadRadius: 8, scenery: true });
    h.streamer.loadAround(0x40, 0x40);
    h.streamer.pump(0x40, 0x40);
    const builtBefore = h.sceneryCalls.length;
    h.streamer.pump(0x41, 0x40); // one block east — main.ts's 96 m terrain refresh has not fired
    expect(h.streamer.isBlockShown(0x42, 0x40)).toBe(true);  // was prefetched hidden
    expect(h.streamer.isBlockShown(0x3f, 0x40)).toBe(false); // left the ring: hidden, still built
    expect(h.streamer.isBlockLoaded(0x3f, 0x40)).toBe(true);
    expect(h.shown.has((0x42 << 8) | 0x40)).toBe(true);
    expect(h.shown.has((0x3f << 8) | 0x40)).toBe(false);
    // The newly shown column was already built; the pump then prefetched the next ring.
    expect(h.sceneryCalls.length - builtBefore).toBe(5);
    expect(h.streamer.isBlockLoaded(0x43, 0x40)).toBe(true);
    // Moving back shows the old column again (no rebuild).
    const n = h.sceneryCalls.length;
    h.streamer.pump(0x40, 0x40);
    expect(h.streamer.isBlockShown(0x3f, 0x40)).toBe(true);
    expect(h.sceneryCalls.length).toBe(n);
  });
});

describe('PERF.3 — lazy interior cells', () => {
  // Block with 6 cells: a building doorway → 0x100 (stab list 0x100, 0x101);
  // 0x100 ↔ 0x101 ↔ 0x102 by CellPortals (0x102 = a deeper room); 0x101 also
  // has a portal to outside (0xFFFF). 0x103..0x105 are a sealed complex no
  // building leads into (0x103 ↔ 0x104 ↔ 0x105).
  const portals: PortalSpec[] = [{ flags: 0, otherCellId: 0x100, stabs: [0x100, 0x101] }];
  const cellPortals = { 0x100: [0x101], 0x101: [0x100, 0x102, 0xffff], 0x102: [0x101], 0x103: [0x104], 0x104: [0x103, 0x105], 0x105: [0x104] };
  const BK = (0x20 << 8) | 0x30;
  const id = (idx: number) => (0x20300000 | idx) >>> 0;

  it('collectWalkableCells is the portal closure of the doorway cells (0xFFFF = outside is not a cell)', () => {
    const walk = collectWalkableCells([0x100, 0x101], 6, (idx) => (cellPortals as Record<number, number[]>)[idx]?.map((otherCellId) => ({ otherCellId })));
    expect([...walk].sort()).toEqual([0x100, 0x101, 0x102]);
    expect(collectWalkableCells([], 6, () => [])).toEqual(new Set());
  });

  it('builds render meshes only for the stab cells and collision only for the walkable cells', () => {
    const h = makeStreamer({ numCells: 6, portals, cellPortals });
    h.streamer.loadNow(0x20, 0x30);
    expect([...cellsOf(h, BK)!.keys()].sort()).toEqual([0x100, 0x101]);
    expect(h.cellMeshCalls).toEqual([id(0x100), id(0x101)]);
    expect([...h.cellKeys].sort()).toEqual([id(0x100), id(0x101), id(0x102)]);
    // Stab cells start visible (the outdoor rule), exactly as before.
    for (const m of cellsOf(h, BK)!.values()) expect(m.visible).toBe(true);
    expect(h.streamer.loadedBuildingMeshes.get(BK)).toHaveLength(0); // C3-cl: the cells are not in the raycast list any more (the camera ray reads the C8a collision parts)
  });

  it("the player's cell + PVS build on demand, retire when the player's cell leaves the block, and rebuild on re-entry", () => {
    const h = makeStreamer({ numCells: 6, portals, cellPortals });
    h.streamer.loadNow(0x20, 0x30);
    const dirty0 = h.dirty;
    // Standing in 0x101, whose PVS is {0x100, 0x101, 0x102}.
    expect(h.streamer.ensureSurfaceCells(BK, [0x101, 0x100, 0x102])).toBe(1);
    const deeper = h.cellGroups.get(id(0x102))!;
    expect(deeper).toBeDefined();
    expect(h.scene.has(deeper)).toBe(true);
    expect(cellsOf(h, BK)!.get(0x102)!.visible).toBe(false); // the surface rule decides; not a stab cell
    expect(h.dirty).toBeGreaterThan(dirty0); // the camera ray's parts learn the cell
    // Idempotent; out-of-range indices are ignored.
    expect(h.streamer.ensureSurfaceCells(BK, [0x102, 0x0ff, 0x200])).toBe(0);
    // Same block kept → nothing retires.
    expect(h.streamer.retireSurfaceCells(BK)).toBe(0);
    // Player's cell left the block → the demand cell goes, stab cells stay.
    expect(h.streamer.retireSurfaceCells(-1)).toBe(1);
    expect(h.scene.has(deeper)).toBe(false);
    expect([...cellsOf(h, BK)!.keys()].sort()).toEqual([0x100, 0x101]);
    // Collision was never tied to the render mesh.
    expect(h.cellKeys.has(id(0x102))).toBe(true);
    expect(h.streamer.ensureSurfaceCells(BK, [0x102])).toBe(1);
    expect(h.streamer.census().cellMeshesBuilt).toBe(4);
  });

  it('STREAM.demand-cell-miss-kept — a demand cell built across a streamed miss is rebuilt once the files land', async () => {
    let missing = false;
    let settle!: () => void;
    const settled = new Promise<void>((r) => { settle = r; });
    const h = makeStreamer({
      numCells: 6, portals, cellPortals,
      extra: {
        trackMisses: <T,>(step: () => T) => ({ result: step(), missed: missing, settled }),
      },
    });
    h.streamer.loadNow(0x20, 0x30);
    missing = true; // the deeper room's Environment / textures aren't resident yet
    expect(h.streamer.ensureSurfaceCells(BK, [0x101, 0x100, 0x102])).toBe(1);
    const partial = h.cellGroups.get(id(0x102))!;
    const gen = h.streamer.surfaceCellGeneration;
    missing = false;
    settle();
    await new Promise((r) => setTimeout(r, 0));
    // The incomplete room is gone and the surface rule is told to run again…
    expect(h.scene.has(partial)).toBe(false);
    expect(cellsOf(h, BK)!.has(0x102)).toBe(false);
    expect(h.streamer.surfaceCellGeneration).toBe(gen + 1);
    // …which builds it again from the resident files.
    expect(h.streamer.ensureSurfaceCells(BK, [0x101, 0x100, 0x102])).toBe(1);
    expect(h.cellGroups.get(id(0x102))).not.toBe(partial);
  });

  it('a hidden (prefetch-ring) block builds nothing visible on demand and unload disposes demand cells', () => {
    const h = makeStreamer({ loadRadius: 8, numCells: 6, portals, cellPortals });
    h.streamer.loadAround(0x22, 0x30); // block 0x2030 is two blocks west: prefetch ring
    h.streamer.pump(0x22, 0x30);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(false);
    expect(h.streamer.surfaceCellRecord.blocks.has(BK)).toBe(false);
    expect(h.streamer.ensureSurfaceCells(BK, [0x102])).toBe(1);
    // Hidden block: its cells draw nothing.
    expect([...h.scene].filter((o) => (o as { name: string }).name.startsWith('envcell_20300') && o.visible)).toHaveLength(0);
    h.streamer.unloadDistant(0x30, 0x30);
    expect([...h.scene].filter((o) => (o as { name: string }).name.startsWith('envcell_20300'))).toHaveLength(0);
    expect([...h.cellKeys].filter((k) => (k >>> 16) === 0x2030)).toHaveLength(0);
  });

  it('a dungeon block no building leads into builds no cell mesh and no cell collision', () => {
    const h = makeStreamer({ numCells: 6, portals: [], cellPortals });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.cellMeshCalls).toHaveLength(0);
    expect(h.cellKeys.size).toBe(0);
    // Still registered so a PVS demand could build (never happens without walkable cells).
    expect(cellsOf(h, BK)!.size).toBe(0);
  });
});

describe('LandblockObjectStreamer - the surface cell record (C2-sf)', () => {
  // The same block as the PERF.3 cases: stab cells 0x100 / 0x101, a deeper room 0x102 built on demand.
  const portals: PortalSpec[] = [{ flags: 0, otherCellId: 0x100, stabs: [0x100, 0x101] }];
  const cellPortals = { 0x100: [0x101], 0x101: [0x100, 0x102, 0xffff], 0x102: [0x101], 0x103: [0x104], 0x104: [0x103, 0x105], 0x105: [0x104] };
  const BK = (0x20 << 8) | 0x30;
  const slots = (h: ReturnType<typeof makeStreamer>) => h.streamer.surfaceCellRecord.blocks.get(BK)?.meshes;

  it('mirrors the registry: a slot per built cell (stab cells drawn, demand cells not), the stab set shared, slots retired with their mesh, the block gone with the registry entry', () => {
    const h = makeStreamer({ loadRadius: 8, numCells: 6, portals, cellPortals });
    h.streamer.loadNow(0x20, 0x30);
    expect([...slots(h)!.keys()].sort()).toEqual([0x100, 0x101]);
    expect(slots(h)!.get(0x100)!.visible).toBe(true);
    expect(h.streamer.surfaceCellRecord.blocks.get(BK)!.stabSet.size).toBeGreaterThan(0);
    expect(h.streamer.ensureSurfaceCells(BK, [0x102])).toBe(1);
    expect(slots(h)!.get(0x102)!.visible).toBe(false);
    expect([...slots(h)!.keys()].sort()).toEqual([...cellsOf(h, BK)!.keys()].sort());
    expect(h.streamer.retireSurfaceCells(-1)).toBe(1);
    expect([...slots(h)!.keys()].sort()).toEqual([0x100, 0x101]);
    const keep = objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS);
    h.streamer.unloadDistant(0x20 + keep + 1, 0x30);
    expect(h.streamer.surfaceCellRecord.blocks.has(BK)).toBe(false);
  });

  it('the sealed-interior toggle hides every slot and restores only the ones it hid (a slot the rule hid stays hidden)', () => {
    const h = makeStreamer({ numCells: 6, portals, cellPortals });
    h.streamer.loadNow(0x20, 0x30);
    slots(h)!.get(0x101)!.visible = false; // the surface rule hid it
    h.streamer.setLandscapeVisible(false);
    expect([...slots(h)!.values()].every((m) => !m.visible)).toBe(true);
    h.streamer.setLandscapeVisible(true);
    expect(slots(h)!.get(0x100)!.visible).toBe(true);
    expect(slots(h)!.get(0x101)!.visible).toBe(false);
  });
});

describe('VISUAL.dat-static-default-scripts — landblock statics carry their Setup DefaultScript', () => {
  const POOLED_TORCH = 0x020001eb;   // batched Setup static, DefaultScript 0x3300000b
  const FALLBACK_LAMP = 0x020005d8;  // per-object Setup static, DefaultScript 0x330006f8

  it('a Setup static with a DefaultScript gets a transform-only script anchor at its frame, whatever else it is', () => {
    const h = makeStreamer({
      stabIds: [POOLED_TORCH, FALLBACK_LAMP],
      defaultScripts: { [POOLED_TORCH]: 0x3300000b, [FALLBACK_LAMP]: 0x330006f8 },
    });
    h.streamer.loadNow(0x20, 0x30);
    const tagged = scripted(h.attached);
    expect(tagged.map(o => o.scriptId)).toEqual([0x3300000b, 0x330006f8]);
    const [torch, lamp] = tagged;
    expect(torch.setupId).toBe(POOLED_TORCH);
    // AC (20, 30, 5) in block (0x20, 0x30) → three (x, y=z, z=y)
    expect(Array.from(torch.rec.pos)).toEqual([0x20 * 192 + 20, 5, 0x30 * 192 + 30]);
    expect(lamp.setupId).toBe(FALLBACK_LAMP);
    // The second keeps its 90° yaw (AC quat w=z=√½ → three (-x,-z,-y,w)).
    expect(lamp.rec.quat[1]).toBeCloseTo(-Math.SQRT1_2, 5);
    // Both are held (attached to the script driver), owned by the block.
    expect(h.scene.has(torch)).toBe(true);
    expect(h.scene.has(lamp)).toBe(true);
  });

  it('BUG.chandelier-flames-detached: a batched static whose part rests above its origin hands its emitter that part, not the bare anchor', () => {
    const h = makeStreamer({ stabIds: [POOLED_TORCH], defaultScripts: { [POOLED_TORCH]: 0x3300000b }, partRise: { [POOLED_TORCH]: 1.77 } });
    h.streamer.loadNow(0x20, 0x30);
    const [anchor] = scripted(h.attached);
    // C3-sc: what an emitter on part 0 rides is the anchor's RECORD part frame (the anchor composed with the Setup's rest placement), not a node.
    const rec = anchor.rec;
    expect(rec).toBeDefined();
    const pos = { x: 0, y: 0, z: 0 }, quat = { x: 0, y: 0, z: 0, w: 1 };
    expect(rec.partWorldFrameInto(0, pos, quat)).toBe(true);
    expect([pos.x, pos.y, pos.z]).toEqual([0x20 * 192 + 20, 5 + 1.77, 0x30 * 192 + 30].map(v => expect.closeTo(v, 5)));
  });

  it('C3-cl: a cell\'s script anchors are linked as the cell registers; retiring a demand cell and unloading the block hand every record back', () => {
    const portals: PortalSpec[] = [{ flags: 0, otherCellId: 0x100, stabs: [0x100, 0x101] }];
    const h = makeStreamer({ loadRadius: 8, numCells: 6, portals, cellPortals: { 0x100: [0x101], 0x101: [0x100, 0x102, 0xffff], 0x102: [0x101] }, cellAnchors: true });
    h.streamer.loadNow(0x20, 0x30);
    const BK = (0x20 << 8) | 0x30;
    const stabAnchors = h.anchors.size;
    expect(stabAnchors).toBe(2); // one per stab cell
    expect(h.cellGroups.get(0x20300100)!.anchors).toHaveLength(1);
    expect(h.anchors.anchorOf(h.cellGroups.get(0x20300100)!.anchors[0].rec)).toBeDefined();
    expect(h.streamer.ensureSurfaceCells(BK, [0x102])).toBe(1);
    expect(h.anchors.size).toBe(stabAnchors + 1); // the demand cell's anchor is linked too
    expect(h.streamer.retireSurfaceCells(-1)).toBe(1);
    expect(h.anchors.size).toBe(stabAnchors); // its record went back with its cell
    const keep = objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS);
    h.streamer.unloadDistant(0x20 + keep + 1, 0x30);
    expect(h.anchors.size).toBe(0);
  });

  it('C3-cl: a cell\'s torch emitter follows the cell\'s slot - shown when the surface rule shows a demand cell, hidden when it hides it', () => {
    const vis = new Map<StaticAnchor, boolean>();
    const driver = new StaticScriptDriver({ play: vi.fn(), stop: vi.fn(), setParticlesVisible: (a, v) => { vis.set(a, v); } });
    const portals: PortalSpec[] = [{ flags: 0, otherCellId: 0x100, stabs: [0x100, 0x101] }];
    const h = makeStreamer({
      loadRadius: 8, numCells: 6, portals, cellPortals: { 0x100: [0x101], 0x101: [0x100, 0x102, 0xffff], 0x102: [0x101] }, cellAnchors: true,
      extra: { staticScripts: { attach: (o) => { driver.attach(o); }, detach: (o) => { driver.detach(o); } } },
    });
    h.streamer.loadNow(0x20, 0x30);
    const BK = (0x20 << 8) | 0x30;
    expect(h.streamer.ensureSurfaceCells(BK, [0x102])).toBe(1);
    const group = h.cellGroups.get(0x20300102)!;
    const torch = group.anchors[0];
    driver.sync();
    expect(vis.get(torch)).toBe(false); // a demand cell starts undrawn: its emitter is hidden with it
    const slot = h.streamer.surfaceCellRecord.blocks.get(BK)!.meshes.get(0x102)!;
    slot.visible = true; // what the surface rule writes when the player's PVS reaches the cell
    h.streamer.syncCellAnchorVisibility();
    driver.sync();
    expect(group.visible).toBe(true);
    expect(vis.get(torch)).toBe(true);
    slot.visible = false;
    h.streamer.syncCellAnchorVisibility();
    driver.sync();
    expect(vis.get(torch)).toBe(false);
  });

  it('statics without a DefaultScript get no anchor; unloading the block detaches every tree it attached', () => {
    const h = makeStreamer({ stabIds: [POOLED_TORCH, FALLBACK_LAMP], defaultScripts: { [FALLBACK_LAMP]: 0x330006f8 } });
    h.streamer.loadNow(0x20, 0x30);
    expect(scripted(h.attached)).toHaveLength(1);
    expect(h.anchors.size).toBe(1);
    expect([...h.scene].filter(o => (o as StaticAnchor).name?.startsWith('static_script_'))).toHaveLength(1); // the one anchor; the script-less static has no anchor at all
    expect(h.scene.size).toBe(1);
    const keep = objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS);
    h.streamer.unloadDistant(0x20 + keep + 1, 0x30);
    expect(h.scene.size).toBe(0);
    expect(new Set(h.detached)).toEqual(new Set(h.attached));
    expect(h.anchors.size).toBe(0); // the unload freed the record
  });
});

describe('SOUND.scenery-default-scripts — landscape scenery plays its Setup DefaultScript (InitDefaults)', () => {
  const FLAME = 0x02000407;   // instanced scenery Setup with a particle DefaultScript
  const BROOK = 0x020007c4;   // its DefaultScript loops Wave 0x0A000207
  const WINDMILL = 0x02000300; // animated scenery (DefaultAnimation) that also has a script

  it('scenery with a DefaultScript gains a script anchor at its frame (C3-sc: its record, no mesh)', () => {
    const h = makeStreamer({ scenery: true, sceneryIds: [FLAME, BROOK, 0x01000077], defaultScripts: { [FLAME]: 0x330001aa, [BROOK]: 0x330004c1 } });
    h.streamer.loadNow(0x20, 0x30);
    const anchors = scripted(h.attached).filter(o => o.name.startsWith('scenery_script_'));
    expect(anchors.map(o => o.scriptId)).toEqual([0x330001aa, 0x330004c1]);
    expect(anchors[0].setupId).toBe(FLAME);
    // The anchor sits at the entry's placement (bx·192+10+i, 3, by·192+10).
    expect(Array.from(anchors[1].rec.pos)).toEqual([0x20 * 192 + 11, 3, 0x30 * 192 + 10]);
    expect(h.scene.has(anchors[0])).toBe(true);
    // No DefaultAnimation: only the two scripted ones have anything to host (an anchor and a record each), the plain GfxObj has nothing.
    expect(h.anchors.size).toBe(2);
    expect(h.scene.size).toBe(2);
  });

  it('BUG.chandelier-flames-detached: an instanced scenery anchor rides its part placement too', () => {
    const h = makeStreamer({ scenery: true, sceneryIds: [FLAME, 0x01000077], defaultScripts: { [FLAME]: 0x330001aa }, partRise: { [FLAME]: 0.8 } });
    h.streamer.loadNow(0x20, 0x30);
    const [anchor] = scripted(h.attached).filter(o => o.name.startsWith('scenery_script_'));
    const rec = anchor.rec;
    const pos = { x: 0, y: 0, z: 0 }, quat = { x: 0, y: 0, z: 0, w: 1 };
    expect(rec.partWorldFrameInto(0, pos, quat)).toBe(true);
    // A scaled placement scales its parts' frames with it, as the per-object mesh's group does.
    expect(rec.objScale).toBeCloseTo(1.25, 6);
    expect(pos.y).toBeCloseTo(anchor.rec.pos[1] + 0.8 * anchor.rec.objScale, 5);
  });

  it('animated scenery with a DefaultScript gets the same scenery_script anchor and a host riding its record; scenery without a script gets no anchor; unload detaches', () => {
    const h = makeStreamer({ scenery: true, sceneryIds: [WINDMILL, 0x01000077], defaultAnims: { [WINDMILL]: 0x03000aaa }, defaultScripts: { [WINDMILL]: 0x33000bbb } });
    h.streamer.loadNow(0x20, 0x30);
    const tagged = scripted(h.attached);
    expect(tagged).toHaveLength(1);
    expect(tagged[0].scriptId).toBe(0x33000bbb);
    expect(tagged[0].name.startsWith('scenery_script_')).toBe(true);
    const add = h.animCalls.find((c) => c.op === 'add') as { spec: { anchor: unknown } };
    expect(add.spec.anchor).toBe(tagged[0].rec);
    const keep = objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS);
    h.streamer.unloadDistant(0x20 + keep + 1, 0x30);
    expect(new Set(h.detached)).toEqual(new Set(h.attached));
    expect(h.animCalls.filter((c) => c.op === 'remove')).toHaveLength(1);
  });
});

describe('VISUAL.holtburg-roof-plank — statics sit at their exact DAT frame (no base lift)', () => {
  it('a script anchor\'s record pose is the frame origin, height = AC z', () => {
    const h = makeStreamer({ stabIds: [POOLED_STATIC, 0x02000100], defaultScripts: { 0x02000100: 0x33000001 } });
    h.streamer.loadNow(0x20, 0x30);
    const [anchor] = scripted(h.attached);
    const rec = anchor.rec;
    expect(Array.from(rec.pos)).toEqual([0x20 * 192 + 60, 5, 0x30 * 192 + 70].map(v => expect.closeTo(v, 5)));
  });
});

describe('RELEASE.dat-streaming — blocks wait for their streamed DAT files', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('a block whose files are not resident builds nothing (even via loadNow) until they land, then the pump builds it', async () => {
    const ready = new Set<number>();
    const requested: number[] = [];
    let land!: () => void;
    const h = makeStreamer({
      extra: {
        blockData: {
          isReady: (bx, by) => ready.has((bx << 8) | by),
          request: (bx, by) => { requested.push((bx << 8) | by); return new Promise<void>((r) => { land = () => { ready.add((bx << 8) | by); r(); }; }); },
        },
      },
    });
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadNow(0x20, 0x30);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(false);
    expect(h.collision.cylinderCount).toBe(0);
    expect(requested).toEqual([0x2030]);
    h.streamer.loadNow(0x20, 0x30); // a second attempt while waiting requests nothing new
    expect(requested).toEqual([0x2030]);
    land();
    await flush();
    h.streamer.pump(0x20, 0x30);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    expect(h.collision.cylinderCount).toBe(3);
  });

  it('a failed stream still builds the block with what is resident (never stuck invisible)', async () => {
    const warns: string[] = [];
    const h = makeStreamer({
      extra: {
        blockData: { isReady: () => false, request: () => Promise.reject(new Error('offline')) },
        warn: { warn: (d) => { warns.push(d); } },
      },
    });
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadNow(0x20, 0x30);
    await flush();
    h.streamer.pump(0x20, 0x30);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    expect(warns.some((w) => /failed to stream/.test(w))).toBe(true);
  });

  it('a build step that missed a streamed file rebuilds the block once the file is resident', async () => {
    let missNext = true;
    let settle!: () => void;
    const settled = new Promise<void>((r) => { settle = r; });
    const h = makeStreamer({
      extra: {
        trackMisses: <T,>(step: () => T) => {
          const result = step();
          const missed = missNext;
          missNext = false;
          return { result, missed, settled };
        },
      },
    });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.collision.cylinderCount).toBe(3);
    const unloadsBefore = h.streamer.unloadedBlockCount;
    settle();
    await flush();
    expect(h.streamer.rebuiltBlockCount).toBe(1);
    expect(h.streamer.unloadedBlockCount).toBe(unloadsBefore + 1);
    expect(h.collision.cylinderCount).toBe(0);
    h.streamer.loadNow(0x20, 0x30); // (no ring centre: the caller's next load rebuilds it)
    // Rebuilt from scratch: the same objects + keys, no duplicates.
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    expect(h.collision.cylinderCount).toBe(3);
    expect(h.streamer.blockCollisionKeys((0x20 << 8) | 0x30)).toHaveLength(3);
  });

  it('STREAM.block-rebuild-collision-gap — a shown block is rebuilt in the same call (no frame without its collision)', async () => {
    let missNext = true;
    let settle!: () => void;
    const settled = new Promise<void>((r) => { settle = r; });
    const h = makeStreamer({
      extra: {
        trackMisses: <T,>(step: () => T) => {
          const result = step();
          const missed = missNext;
          missNext = false;
          return { result, missed, settled };
        },
      },
    });
    h.streamer.streamAround(0x20, 0x30); // the player's block: inside the object ring
    h.streamer.loadNow(0x20, 0x30);
    expect(h.collision.cylinderCount).toBe(3);
    settle();
    await flush();
    expect(h.streamer.rebuiltBlockCount).toBe(1);
    // No pump in between: rebuilt already, same objects + keys, no duplicates.
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    expect(h.collision.cylinderCount).toBe(3);
    expect(h.streamer.blockCollisionKeys((0x20 << 8) | 0x30)).toHaveLength(3);
  });
});

describe('SWEEP1006B (C3-z) - DAT statics with a Setup DefaultAnimation register an animation host and build no mesh', () => {
  // CPartArray::InitDefaults @ 00518980 -> CPhysicsObj::InitDefaults @ 005139d0: a STATIC object with default_anim_id joins static_animating_objects. acgl2 draws and
  // steps it; what the streamer hands the StaticAnimationDriver is the host (its animation, its pose, its script anchor's record when it has one).
  const ANIM_STATIC = 0x02000ccd;
  const ANIM_SCENERY = 0x020005ac;
  const LB = 0x20 * 192;

  it('a static with a DefaultAnimation registers one host at its exact DAT frame and builds nothing: no node, no anchor', () => {
    const h = makeStreamer({ stabIds: [ANIM_STATIC, POOLED_STATIC], defaultAnims: { [ANIM_STATIC]: 0x0300091d } });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.scene.size).toBe(0);
    expect(h.attached).toHaveLength(0);
    expect(h.anchors.size).toBe(0);
    const adds = h.animCalls.filter((c) => c.op === 'add');
    expect(adds).toHaveLength(1);
    const spec = (adds[0] as { spec: { animId: number; anchor: unknown; pose: ArrayLike<number> } }).spec;
    expect(spec.animId).toBe(0x0300091d);
    expect(spec.anchor).toBeNull();
    expect(Array.from(spec.pose)).toEqual([LB + 20, 5, 0x30 * 192 + 30, -0, -0, -0, 1, 1]);
  });

  it('the host of a static that also has a DefaultScript carries the script anchor\'s record', () => {
    const h = makeStreamer({ stabIds: [ANIM_STATIC], defaultAnims: { [ANIM_STATIC]: 0x0300091d }, defaultScripts: { [ANIM_STATIC]: 0x33000bbb } });
    h.streamer.loadNow(0x20, 0x30);
    const [anchor] = scripted(h.attached);
    expect(anchor).toBeDefined();
    const add = h.animCalls.find((c) => c.op === 'add') as { spec: { anchor: unknown } };
    expect(add.spec.anchor).toBe(anchor.rec);
    expect(add.spec.anchor).toBeDefined();
  });

  it('every host is removed when its block unloads, and a reload registers them again', () => {
    const h = makeStreamer({ stabIds: [ANIM_STATIC, ANIM_STATIC], defaultAnims: { [ANIM_STATIC]: 0x0300091d } });
    h.streamer.loadNow(0x20, 0x30);
    const ids = h.animCalls.filter((c) => c.op === 'add').map((c) => c.id);
    expect(ids).toHaveLength(2);
    expect(h.animCalls.some((c) => c.op === 'remove')).toBe(false);
    h.streamer.unloadDistant(0x20 + objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS) + 1, 0x30);
    expect(h.animCalls.filter((c) => c.op === 'remove').map((c) => c.id)).toEqual(ids);
    h.streamer.loadNow(0x20, 0x30);
    expect(h.animCalls.filter((c) => c.op === 'add')).toHaveLength(4);
  });

  it('a Setup the model cache cannot read yet (null) registers nothing and the static still registers its collision', () => {
    const h = makeStreamer({ stabIds: [ANIM_STATIC] }); // loadSetupModel answers null for a Setup with no script and no animation in the harness
    h.streamer.loadNow(0x20, 0x30);
    expect(h.animCalls).toEqual([]);
    expect((h.streamer.blockCollisionKeys((0x20 << 8) | 0x30) ?? []).filter((k) => typeof k === 'string' && k.startsWith('st:'))).toEqual(['st:8240:0:c0']);
  });

  it('animated scenery registers a host at its placement pose; the rest register nothing; unload removes it', () => {
    const h = makeStreamer({ scenery: true, sceneryIds: [0x01000077, ANIM_SCENERY], defaultAnims: { [ANIM_SCENERY]: 0x03000751 } });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.scene.size).toBe(0);
    const adds = h.animCalls.filter((c) => c.op === 'add') as Array<{ id: number; spec: { animId: number; pose: ArrayLike<number> } }>;
    expect(adds).toHaveLength(1);
    expect(adds[0].spec.animId).toBe(0x03000751);
    expect(Array.from(adds[0].spec.pose)).toEqual([LB + 11, 3, 0x30 * 192 + 10, 0, 0, 0, 1, 1.25]);
    h.streamer.unloadDistant(0x20 + objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS) + 1, 0x30);
    expect(h.animCalls.filter((c) => c.op === 'remove').map((c) => c.id)).toEqual([adds[0].id]);
  });

  it('without the animations dep (a test double, an upstream wiring) the streamer loads and unloads without hosts', () => {
    const h = makeStreamer({ stabIds: [ANIM_STATIC], defaultAnims: { [ANIM_STATIC]: 0x0300091d }, extra: { animations: undefined } });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    h.streamer.unloadDistant(0x20 + objectUnloadRadius(RETAIL_FULL_DETAIL_RADIUS) + 1, 0x30);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(false);
  });
});

describe('DreamWeave collision-first: loadCollisionNow + the visual job', () => {
  const CF_FAILING_STATIC = 0x02000099; // a Setup static whose mesh fails to build: it still gets its collision (C3-sc: collision no longer waits on a three mesh)
  const CF_SCENERY_OK = 0x01000077, CF_SCENERY_UNRESOLVED = 0x01000078;
  const CF_PORTALS: PortalSpec[] = [{ flags: 0, otherCellId: 0x100, stabs: [0x100, 0x101] }];
  const CF_CELL_PORTALS = { 0x100: [0x101], 0x101: [0x100, 0x102, 0xffff], 0x102: [0x101] };
  const BK = (0x20 << 8) | 0x30;
  /**
   * origin/main f775e14 LandblockObjectStreamer.loadNow on cfHarness's block: pooled + fallback statics, stab cells 0x100 / 0x101 and the non-stab
   * walkable 0x102, a cell static in 0x101, the building, and only the resolvable scenery placement. One key differs from origin/main on purpose (C3-sc):
   * the static whose three mesh fails to build (`st:8240:2:c0`) was skipped before its collision registered; statics build no mesh now, so it registers.
   */
  const GOLDEN_KEYS = ['st:8240:0:c0', 'st:8240:1:c0', 'st:8240:2:c0', 540016896, 540016897, 'cs:540016897:0:c0', 540016898, 'bl:8240:0:c0', 'sc:8240:0:c0'];
  const GOLDEN_CELL_KEYS = [540016896, 540016897, 540016898];

  /** A block with every collision source kind (see GOLDEN_KEYS); `extra` overrides further deps. */
  function cfHarness(extra: Partial<LandblockObjectStreamerDeps> = {}) {
    let h!: ReturnType<typeof makeStreamer>;
    h = makeStreamer({
      numCells: 4, portals: CF_PORTALS, cellPortals: CF_CELL_PORTALS,
      stabIds: [POOLED_STATIC, FALLBACK_STATIC, CF_FAILING_STATIC],
      extra: {
        setupModels: { loadSetupModel: () => null },
        envCells: {
          createCellAnchors: (cellId) => { h.cellMeshCalls.push(cellId); const g = Object.assign({ visible: true, cellId, anchors: [] as StaticAnchor[] }, { name: `envcell_${cellId.toString(16)}` }); h.cellGroups.set(cellId, g); return g; },
          getCellCollisionData: () => ({ cellStruct: {} as CellStruct, position: {} as Frame }),
          loadEnvCell: (cellId) => ({
            staticObjects: (cellId & 0xffff) === 0x101 ? [{ id: 0x01000055, frame: { origin: { x: 1, y: 2, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } }] as never : [],
            cellPortals: ((CF_CELL_PORTALS as Record<number, number[]>)[cellId & 0xffff] ?? []).map((otherCellId) => ({ flags: 0, polygonId: 0, otherCellId, otherPortalId: 0 })),
          }),
        },
        buildScenery: (bx, by) => {
          // LandblockScenery's rule: only a placement whose model resolves (hasModel) registers collision.
          const ids = [CF_SCENERY_OK, CF_SCENERY_UNRESOLVED];
          const keys: string[] = [];
          const entries = ids.map((objId, i) => ({ objId, pose: Float64Array.from([bx * 192 + 10 + i, 3, by * 192 + 10, 0, 0, 0, 1, 1]) }));
          ids.forEach((objId, i) => { if (objId === CF_SCENERY_OK) { const k = `sc:${(bx << 8) | by}:${i}:c0`; h.collision.addCylinderObstacle(k, bx * 192 + 10 + i, by * 192 + 10, 1); keys.push(k); } });
          return { entries, collisionKeys: keys };
        },
        ...extra,
      },
    });
    return h;
  }

  /** Everything the block put in the scene, order-free: name, visibility, position. */
  const sceneShape = (h: ReturnType<typeof makeStreamer>) =>
    [...h.scene].map((o) => `${(o as { name: string }).name}|${o.visible}|${o instanceof StaticAnchor ? Array.from(o.rec.pos).join(',') : ''}`).sort();

  /** origin/main's path: loadNow on the same block, inside the ring. */
  function viaLoadNow() {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadNow(0x20, 0x30);
    return h;
  }

  it('after loadCollisionNow: exactly origin/main loadNow\'s collision keys, registered now; nothing shown, no cell mesh', () => {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    expect(h.streamer.loadCollisionNow(0x20, 0x30)).toBe(true);
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
    expect([...h.cellKeys]).toEqual(GOLDEN_CELL_KEYS);
    expect(h.collision.cylinderCount).toBe(viaLoadNow().collision.cylinderCount);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(false);
    expect(h.cellMeshCalls).toEqual([]);
    expect(h.shown.size).toBe(0);
    expect(h.streamer.surfaceCellRecord.blocks.has(BK)).toBe(false);
    // C3-sc: phase 1 builds no per-object mesh (statics and the building shell have none; a cell mesh waits for the visual job).
    expect([...h.scene]).toEqual([]);
    // A PVS demand (main.ts updateIndoorView, which re-ensures only on a camera-cell change) builds the
    // non-stab 0x102 now, but never the stab cells ahead of the job (they would be retired as demand cells).
    expect(h.streamer.ensureSurfaceCells(BK, [0x100, 0x101, 0x102])).toBe(1);
    expect(h.cellMeshCalls).toEqual([(0x20300000 | 0x102) >>> 0]);
    expect(h.streamer.census().demandCells).toBe(1);
    expect([...h.scene].filter((o) => o.visible)).toEqual([]);
    // A recentre (the per-frame pump / a block crossing) cannot show it half-built.
    h.streamer.streamAround(0x20, 0x30);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(false);
  });

  it('a PVS demand while pending: the non-stab cell is built and kept; the job then builds the stab cells, not as demand cells', () => {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    expect(h.streamer.ensureSurfaceCells(BK, [0x101, 0x100, 0x102])).toBe(1);
    h.streamer.pump(0x20, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
    expect([...cellsOf(h, BK)!.keys()].sort()).toEqual([0x100, 0x101, 0x102]);
    expect(h.streamer.census()).toMatchObject({ cellMeshes: 3, demandCells: 1 });
    // Leaving the block retires only the demand cell: the stab cells stay for the doorway view.
    expect(h.streamer.retireSurfaceCells(-1)).toBe(1);
    expect([...cellsOf(h, BK)!.keys()].sort()).toEqual([0x100, 0x101]);
  });

  it('a job that ends with the block in the prefetch band (the player moved on) leaves it built but hidden', () => {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    h.streamer.streamAround(0x22, 0x30); // two blocks east: outside objectRadius, inside the prefetch window
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(true);
    h.streamer.pump(0x22, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
    expect(h.cellMeshCalls).toHaveLength(2); // the job ran
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(false);
    expect(h.shown.size).toBe(0);
    expect(h.streamer.surfaceCellRecord.blocks.has(BK)).toBe(false);
    expect([...h.scene].filter((o) => o.visible)).toEqual([]);
    // Walking back shows it whole.
    h.streamer.streamAround(0x20, 0x30);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
  });

  it('a building builds no mesh; its footprint comes from its collision parts, and its collision does not depend on them', () => {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    expect(h.streamer.loadedBuildingMeshes.get(BK)).toEqual([]); // only cell meshes would be listed, and none is built yet
    expect(h.streamer.buildingShells).toHaveLength(1);
    expect(h.streamer.buildingShells[0].blockKey).toBe(BK);
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
    h.streamer.pump(0x20, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
    expect(h.shown.has(BK)).toBe(true);
  });

  it('a building with no collision parts has no footprint to enter, and still registers its collision', () => {
    const h = cfHarness({ collisionBuild: { buildingParts: () => [], cellParts: () => null } });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.streamer.buildingShells).toHaveLength(0);
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
  });

  it('control: origin/main loadNow on the same block gives the golden keys (the fake block is the one captured)', () => {
    const h = viaLoadNow();
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
    expect([...h.cellKeys]).toEqual(GOLDEN_CELL_KEYS);
  });

  for (const via of ['pump', 'loadNow (complete)'] as const) {
    it(`after the visual job (${via}): census, scene objects, pools and registry equal loadNow's`, () => {
      const want = viaLoadNow();
      const h = cfHarness();
      h.streamer.streamAround(0x20, 0x30);
      h.streamer.loadCollisionNow(0x20, 0x30);
      const dirty0 = h.dirty;
      if (via === 'pump') h.streamer.pump(0x20, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
      else h.streamer.loadNow(0x20, 0x30);
      expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
      expect(h.streamer.census()).toEqual(want.streamer.census());
      expect(sceneShape(h)).toEqual(sceneShape(want));
      expect(h.shownLog).toEqual(want.shownLog);
      expect([...h.streamer.surfaceCellRecord.blocks.keys()]).toEqual([...want.streamer.surfaceCellRecord.blocks.keys()]);
      expect([...cellsOf(h, BK)!.keys()]).toEqual([...cellsOf(want, BK)!.keys()]);
      expect(h.cellMeshCalls).toEqual(want.cellMeshCalls);
      expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
      expect(new Set(h.streamer.loadedBuildingMeshes.get(BK))).toEqual(new Set([...h.scene].filter((o) => want.streamer.loadedBuildingMeshes.get(BK)!.some((w) => (w as { name: string }).name === (o as { name: string }).name))));
      expect(h.streamer.loadedBuildingMeshes.get(BK)!.length).toBe(want.streamer.loadedBuildingMeshes.get(BK)!.length);
      expect(h.dirty).toBeGreaterThan(dirty0); // the camera ray's parts learn the cells
      // The demand rule works again once shown.
      expect(h.streamer.ensureSurfaceCells(BK, [0x101, 0x100, 0x102])).toBe(1);
    });
  }

  it('one visual step per pump: the block is never shown (nor drawn) half-built', () => {
    let t = 0;
    const h = cfHarness({ now: () => ++t, budgetMs: 2 });
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    const self = (x: number, y: number) => x === 0x20 && y === 0x30;
    const only: LoadPolicy = { mandatory: self, eligible: self, budgetMs: 2 };
    const seen: number[] = [];
    for (let i = 0; i < 10 && !h.streamer.isBlockShown(0x20, 0x30); i++) {
      h.streamer.pump(0x20, 0x30, undefined, only);
      seen.push(h.cellMeshCalls.length);
      if (!h.streamer.isBlockShown(0x20, 0x30)) {
        expect([...h.scene].filter((o) => o.visible)).toEqual([]);
        expect(h.shown.size).toBe(0);
        expect(h.streamer.surfaceCellRecord.blocks.has(BK)).toBe(false);
      }
    }
    // mandatory for this block did not drain it (a visual job is never mandatory): one cell per pump, then the show.
    expect(seen).toEqual([1, 2, 2]);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
    expect(sceneShape(h)).toEqual(sceneShape(viaLoadNow()));
  });

  it('a visual step that throws is reported and the block is still shown whole', () => {
    const warns: string[] = [];
    const h = cfHarness({
      warn: { warn: (d) => { warns.push(d); } },
      staticScripts: { attach: (o) => { if ((o as { name?: string }).name === 'envcell_20300100') throw new Error('attach failed'); }, detach: () => {} },
    });
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    expect(() => h.streamer.pump(0x20, 0x30, undefined, { mandatory: () => false, eligible: () => true, budgetMs: 1e9 })).not.toThrow();
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
    expect(warns.some((w) => /20300100 failed to build/.test(w))).toBe(true);
    expect(cellsOf(h, BK)!.has(0x101)).toBe(true); // the next cell still built
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
  });

  it('unloading a block cancels its visual job: nothing is shown or built afterwards, and it reloads cleanly', () => {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    h.streamer.unloadDistant(0x40, 0x30);
    expect(h.streamer.isBlockLoaded(0x20, 0x30)).toBe(false);
    expect(h.scene.size).toBe(0);
    expect(h.cellKeys.size).toBe(0);
    h.streamer.streamAround(0x40, 0x30);
    h.streamer.pump(0x40, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
    expect(h.cellMeshCalls).toEqual([]); // the cancelled job never ran
    expect(h.shown.has(BK)).toBe(false);
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadNow(0x20, 0x30);
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
    expect(sceneShape(h)).toEqual(sceneShape(viaLoadNow()));
  });

  it('after an unload the block is queued again on return (no stale visual job holds its scheduler slot)', () => {
    const h = cfHarness();
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    h.streamer.unloadDistant(0x40, 0x30);
    h.streamer.streamAround(0x20, 0x30); // back: the window is requested again
    h.streamer.pump(0x20, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true);
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
    expect(sceneShape(h)).toEqual(sceneShape(viaLoadNow()));
  });

  it('a phase-1 streamed miss rebuilds with a full loadNow (the cancelled job never shows the old block)', async () => {
    let missNext = true;
    let settle!: () => void;
    const settled = new Promise<void>((r) => { settle = r; });
    const h = cfHarness({
      trackMisses: <T,>(step: () => T) => { const result = step(); const missed = missNext; missNext = false; return { result, missed, settled }; },
    });
    h.streamer.streamAround(0x20, 0x30);
    h.streamer.loadCollisionNow(0x20, 0x30);
    settle();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.streamer.rebuiltBlockCount).toBe(1);
    expect(h.streamer.isBlockShown(0x20, 0x30)).toBe(true); // in the ring: rebuilt by loadNow in the same call
    expect(h.streamer.blockCollisionKeys(BK)).toEqual(GOLDEN_KEYS);
    expect(sceneShape(h)).toEqual(sceneShape(viaLoadNow()));
    h.streamer.pump(0x20, 0x30, undefined, { mandatory: () => false, eligible: (x, y) => x === 0x20 && y === 0x30, budgetMs: 1e9 });
    expect(sceneShape(h)).toEqual(sceneShape(viaLoadNow()));
  });
});

describe('collisionKeysIn: the arrival ring\'s exact collision-key count (window.__ac.contentSize.ringCollisionKeys)', () => {
  const key = (bx: number, by: number) => (bx << 8) | by;
  /** A ring of two known blocks plus one loaded prefetch block outside it (loadRadius 2 builds the prefetch band). */
  function ringHarness() {
    const h = makeStreamer({ scenery: true, loadRadius: 2 });
    h.streamer.streamAround(0x20, 0x30);
    for (const [bx, by] of [[0x20, 0x30], [0x21, 0x30], [0x22, 0x30]]) h.streamer.loadNow(bx, by);
    return h;
  }

  it('counts only the given blocks: a loaded prefetch block outside the ring adds nothing', () => {
    const h = ringHarness();
    const a = h.streamer.blockCollisionKeys(key(0x20, 0x30))!.length, b = h.streamer.blockCollisionKeys(key(0x21, 0x30))!.length, prefetch = h.streamer.blockCollisionKeys(key(0x22, 0x30))!.length;
    expect(a).toBeGreaterThan(0);
    expect(prefetch).toBeGreaterThan(0);
    const ring = [key(0x20, 0x30), key(0x21, 0x30)];
    expect(h.streamer.collisionKeysIn(ring)).toBe(a + b);
    // The all-blocks census still includes the prefetch block: this is the number the exact check no longer reads.
    expect(h.streamer.census().collisionKeys).toBe(a + b + prefetch);
    expect(h.streamer.collisionKeysIn(ring)).toBeLessThan(h.streamer.census().collisionKeys);
    expect(h.streamer.collisionKeysIn(new Set(ring))).toBe(a + b);
  });

  it('a ring block that is not loaded counts 0, and an empty ring counts 0', () => {
    const h = ringHarness();
    const a = h.streamer.blockCollisionKeys(key(0x20, 0x30))!.length;
    expect(h.streamer.collisionKeysIn([key(0x20, 0x30), key(0x7f, 0x7f)])).toBe(a);
    expect(h.streamer.collisionKeysIn([])).toBe(0);
  });
});

describe('ringContentReadings: what window.__ac.contentSize publishes for the ring', () => {
  const key = (bx: number, by: number) => (bx << 8) | by;
  function ringHarness() {
    const h = makeStreamer({ scenery: true, loadRadius: 2 });
    h.streamer.streamAround(0x20, 0x30);
    for (const [bx, by] of [[0x20, 0x30], [0x21, 0x30], [0x22, 0x30]]) h.streamer.loadNow(bx, by);
    return h;
  }

  it('a null or empty ring gives null for both (the tools skip the rows), never 0', () => {
    const h = ringHarness();
    expect(ringContentReadings(null, h.streamer)).toEqual({ ringCollisionKeys: null, ringBlocksLoaded: null });
    expect(ringContentReadings(new Set(), h.streamer)).toEqual({ ringCollisionKeys: null, ringBlocksLoaded: null });
  });

  it('a ring gives its keys (prefetch block excluded) and how many of its blocks are loaded, an unloaded ring block counted out', () => {
    const h = ringHarness();
    const a = h.streamer.blockCollisionKeys(key(0x20, 0x30))!.length, b = h.streamer.blockCollisionKeys(key(0x21, 0x30))!.length;
    expect(ringContentReadings(new Set([key(0x20, 0x30), key(0x21, 0x30)]), h.streamer)).toEqual({ ringCollisionKeys: a + b, ringBlocksLoaded: 2 });
    expect(ringContentReadings(new Set([key(0x20, 0x30), key(0x7f, 0x7f)]), h.streamer)).toEqual({ ringCollisionKeys: a, ringBlocksLoaded: 1 });
  });
});

describe('DreamWeave perf (retail gap 7) - the far-interior record reaches the doorway gates the streamer builds', () => {
  const BK = (0x20 << 8) | 0x30;
  const BUILDING_ID = 0x01000010;
  const L0 = BUILDING_ID, L1 = 0x01000011;
  // The building's doorway polygon (portal 0): a 2 x 2 square in its part-local x/z plane, in the level-0 drawing BSP only.
  const gfxOf = (hasPortal: boolean) => ({
    drawingBSP: { rootNode: { inPortals: hasPortal ? [{ portalIndex: 0, polygonId: 7 }] : [] } },
    polygonMap: new Map([[7, { vertexIndices: [0, 1, 2, 3] }]]),
    vertexArray: { vertices: new Map([[0, { origin: { x: 0, y: 0, z: 0 } }], [1, { origin: { x: 2, y: 0, z: 0 } }], [2, { origin: { x: 2, y: 0, z: 2 } }], [3, { origin: { x: 0, y: 0, z: 2 } }]]) },
  });
  const chain = {
    infoId: 0x11000001, levelIds: [L0, L1, 0],
    degrades: [{ gfxObjId: L0, degradeMode: 1, minDist: 18, idealDist: 24, maxDist: 48 }, { gfxObjId: L1, degradeMode: 1, minDist: 24, idealDist: 48, maxDist: 64 }, { gfxObjId: 0, degradeMode: 1, minDist: 192, idealDist: 390, maxDist: 390 }],
    sortCenter: { x: 1, y: 2, z: 3 }, // three part-local (x, y up, z)
  };
  const portals: PortalSpec[] = [{ flags: 0, otherCellId: 0x100, stabs: [0x100, 0x101] }];
  const withLod = (chainFor: (id: number) => unknown) => ({
    models: {
      loadGfxObj: (id: number) => (id === L0 ? gfxOf(true) : id === L1 ? gfxOf(false) : null) as never,
    },
    degradeLod: { attachPart: () => {}, chainFor } as unknown as LandblockObjectStreamerDeps['degradeLod'],
  });

  it('every gate of the building carries one record: its levels with a doorway node, the sort centre in AC coordinates, 1 / scale', () => {
    const h = makeStreamer({ numCells: 6, portals, extra: withLod((id) => (id === BUILDING_ID ? chain : null)) });
    h.streamer.loadNow(0x20, 0x30);
    const gates = h.streamer.surfaceCellRecord.blocks.get(BK)!.gates!;
    expect(gates.length).toBe(1);
    const lod = gates[0].interiorLod!;
    expect(lod.levelHasPortals).toEqual([true, false, false]);
    expect(lod.chain).toBe(chain);
    expect(lod.invScale).toBe(1);
    // The building sits at block origin + (100, 100, 0) (landblockInfoBytes), identity orientation: three (X, Y, Z) = (ox + 100 + 1, 0 + 2, oz + 100 + 3) for the part-local sort centre (1, 2, 3); AC (x, y, z) = (X, Z, Y).
    const ox = 0x20 * 192, oy = 0x30 * 192;
    expect([lod.cx, lod.cy, lod.cz]).toEqual([ox + 101, oy + 103, 2]);
  });

  it('every gate carries a punch RECORD (the doorway polygon as world triangles, hidden until the rule opens the gate) and a complete punch: what the outdoor doorway cull reads', () => {
    const h = makeStreamer({ numCells: 6, portals, extra: withLod((id) => (id === BUILDING_ID ? chain : null)) });
    h.streamer.loadNow(0x20, 0x30);
    const gate = h.streamer.surfaceCellRecord.blocks.get(BK)!.gates![0];
    expect(gate.punch).not.toBeNull();
    expect(gate.punch!.visible).toBe(false);
    expect(gate.punchComplete).toBe(true);
    // The building sits at block origin + (100, 100, 0) (landblockInfoBytes), identity orientation; the square's AC corners (0,0,0) (2,0,0) (2,0,2) (0,0,2) fan from the first vertex into
    // two triangles, each vertex written as three (x, y, z) = AC (x, z, y).
    const ox = 0x20 * 192 + 100, oy = 0x30 * 192 + 100;
    expect(Array.from(gate.punch!.tris!)).toEqual([
      ox, 0, oy, ox + 2, 0, oy, ox + 2, 2, oy,
      ox, 0, oy, ox + 2, 2, oy, ox, 2, oy,
    ]);
    // The surface rule writes the shown flag on that record (the only writer the cull reads).
    const at = { x: gate.polys[0].center.x + (gate.polys[0].requirePositive ? 1 : -1) * gate.polys[0].plane.nx * 5, y: gate.polys[0].center.y + (gate.polys[0].requirePositive ? 1 : -1) * gate.polys[0].plane.ny * 5, z: gate.polys[0].center.z + (gate.polys[0].requirePositive ? 1 : -1) * gate.polys[0].plane.nz * 5 };
    applySurfaceCellVisibility(h.streamer.surfaceCellRecord.blocks, -1, new Set(), { viewpoints: [at], frustum: Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 1 })) });
    expect(gate.punch!.visible).toBe(true);
  });

  it('the rule closes the doorway at the distance the chain gives and the registry shows it: cells hidden past level 0, shown inside it', () => {
    const h = makeStreamer({ numCells: 6, portals, extra: withLod((id) => (id === BUILDING_ID ? chain : null)) });
    h.streamer.loadNow(0x20, 0x30);
    const ox = 0x20 * 192, oy = 0x30 * 192;
    // Doorway unresolved against the fake (a vertical square at the building origin), so no side test: gates with polys test their plane. Stand 3 m out along the square's normal (-y/+y by its winding).
    const gate = h.streamer.surfaceCellRecord.blocks.get(BK)!.gates![0];
    const s = gate.polys[0].requirePositive ? 1 : -1;
    const n = gate.polys[0].plane;
    const pick = (_c: unknown, d: number) => (d < 98 ? 0 : d < 114 ? 1 : 2); // the retail default ranges of the chain above (50 + 48, 50 + 48 + 16)
    const at = (t: number) => ({ x: gate.polys[0].center.x + s * n.nx * t, y: gate.polys[0].center.y + s * n.ny * t, z: gate.polys[0].center.z + s * n.nz * t });
    for (const [t, drawn] of [[10, true], [90, true], [150, false]] as const) {
      applySurfaceCellVisibility(h.streamer.surfaceCellRecord.blocks, -1, new Set(), { viewpoints: [at(t)], frustum: Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 1 })), interiorLevel: pick as never });
      expect([...cellsOf(h, BK)!.values()].map((m) => m.visible), `t=${t} from ${ox},${oy}`).toEqual([drawn, drawn]);
    }
  });

  it('no chainFor in the deps (a test double, an upstream wiring) leaves the gates unrecorded, never throws', () => {
    const h = makeStreamer({ numCells: 6, portals });
    h.streamer.loadNow(0x20, 0x30);
    expect(h.streamer.surfaceCellRecord.blocks.get(BK)!.gates!.every((g) => g.interiorLod === undefined)).toBe(true);
  });

  it('a building whose level 0 has no doorway node, or that has no chain, gets no record (the rule leaves it unlimited)', () => {
    // a fresh chain object: levelsWithPortals caches per chain, and the shared one already holds the portal answer
    const noPortal0 = makeStreamer({ numCells: 6, portals, extra: { ...withLod((id) => (id === BUILDING_ID ? { ...chain } : null)), models: { loadGfxObj: () => gfxOf(false) as never } } });
    noPortal0.streamer.loadNow(0x20, 0x30);
    expect(noPortal0.streamer.surfaceCellRecord.blocks.get(BK)!.gates![0].interiorLod ?? null).toBeNull();
    const noChain = makeStreamer({ numCells: 6, portals, extra: withLod(() => null) });
    noChain.streamer.loadNow(0x20, 0x30);
    expect(noChain.streamer.surfaceCellRecord.blocks.get(BK)!.gates![0].interiorLod ?? null).toBeNull();
  });

  it('streamed DATs (F4): a building whose lower-level GfxObj is not resident has no record at first, gets it when the file lands, and its doorway then closes at 150 m', () => {
    vi.useFakeTimers();
    try {
      let l1Resident = false;
      const c = { ...chain };
      const lodDeps = withLod((id) => (id === BUILDING_ID ? c : null));
      const h = makeStreamer({
        numCells: 6, portals,
        extra: { ...lodDeps, models: { ...lodDeps.models, loadGfxObj: (id: number) => (id === L0 ? gfxOf(true) : id === L1 ? (l1Resident ? gfxOf(false) : (noteDatMiss(), null)) : null) as never } },
      });
      h.streamer.loadNow(0x20, 0x30);
      const gate = h.streamer.surfaceCellRecord.blocks.get(BK)!.gates![0];
      expect(gate.interiorLod ?? null).toBeNull();
      const poly = gate.polys[0];
      const s = poly.requirePositive ? 1 : -1;
      const far = { x: poly.center.x + s * poly.plane.nx * 150, y: poly.center.y + s * poly.plane.ny * 150, z: poly.center.z + s * poly.plane.nz * 150 };
      const view = { viewpoints: [far], frustum: Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 1 })), interiorLevel: ((_c: unknown, d: number) => (d < 98 ? 0 : d < 114 ? 1 : 2)) as never };
      applySurfaceCellVisibility(h.streamer.surfaceCellRecord.blocks, -1, new Set(), view);
      expect([...cellsOf(h, BK)!.values()].map((m) => m.visible)).toEqual([true, true]); // no record yet: unlimited, as before
      // the file arrives (the streamed DAT's store announces it, batched)
      noteDatMissResolved(); l1Resident = true;
      vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 10);
      noteDatMissResolved(); vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 10);
      expect(gate.interiorLod?.levelHasPortals).toEqual([true, false, false]);
      applySurfaceCellVisibility(h.streamer.surfaceCellRecord.blocks, -1, new Set(), view);
      expect([...cellsOf(h, BK)!.values()].map((m) => m.visible)).toEqual([false, false]);
    } finally { vi.useRealTimers(); }
  });

  it('streamer teardown releases the streamed-DAT arrival listener: after dispose() a file landing re-resolves nothing', () => {
    vi.useFakeTimers();
    try {
      let l1Resident = false, l1Loads = 0;
      const c = { ...chain };
      const lodDeps = withLod((id) => (id === BUILDING_ID ? c : null));
      const h = makeStreamer({
        numCells: 6, portals,
        extra: { ...lodDeps, models: { ...lodDeps.models, loadGfxObj: (id: number) => (id === L0 ? gfxOf(true) : id === L1 ? (l1Loads++, l1Resident ? gfxOf(false) : (noteDatMiss(), null)) : null) as never } },
      });
      h.streamer.loadNow(0x20, 0x30);
      const gate = h.streamer.surfaceCellRecord.blocks.get(BK)!.gates![0];
      expect(gate.interiorLod ?? null).toBeNull();
      h.streamer.dispose();
      const before = l1Loads;
      l1Resident = true;
      noteDatMissResolved(); vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 10);
      expect(l1Loads).toBe(before); // nothing re-resolved
      expect(gate.interiorLod ?? null).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});

describe('distance rule P2: the object ring loads and shows as today, and hides only 48 m past its edge', () => {
  const B = 192;
  const LINE = 0x40 * B; // the line between blocks 0x3f and 0x40
  const Z = 0x30 * B + 96;
  const key = (bx: number, by: number) => (bx << 8) | by;
  const column = (bx: number, ys: readonly number[] = [0x2f, 0x30, 0x31]) => ys.map((by) => key(bx, by));

  /** main.ts's per-frame object pump: the CHARACTER's block as the centre, the exact position as the viewer. */
  function walker(opts: { plain?: boolean } = {}) {
    const h = makeStreamer({ loadRadius: 8, scenery: true });
    const frame = (x: number, z: number) => {
      const bx = Math.floor(x / B), by = Math.floor(z / B);
      h.streamer.pump(bx, by, opts.plain ? undefined : { x, z, dirX: 0, dirZ: -1 });
    };
    const isShown = (bx: number, by = 0x30) => h.shown.has(key(bx, by));
    return { h, frame, isShown };
  }

  it('walking back and forth across a block line within 47 m shows, hides and builds nothing once settled', () => {
    const w = walker();
    w.frame(LINE - 10, Z);
    w.frame(LINE - 10, Z);
    expect(w.h.streamer.objectRadius).toBe(1);
    expect([...w.h.shown].sort()).toEqual([0x3e, 0x3f, 0x40].flatMap((bx) => column(bx)).sort());
    w.frame(LINE + 47, Z); // the first excursion shows the column ahead...
    w.frame(LINE - 47, Z); // ...and the column behind stays (footprint 239 m away, under the 240 m edge)
    const events = w.h.shownLog.length, built = w.h.sceneryCalls.length;
    for (let i = 0; i < 400; i++) w.frame(LINE + (i % 2 === 0 ? 47 : -47), Z);
    expect(w.h.shownLog.length).toBe(events);
    expect(w.h.sceneryCalls.length).toBe(built);
    expect([...w.h.shown].sort()).toEqual([0x3e, 0x3f, 0x40, 0x41].flatMap((bx) => column(bx)).sort());
  });

  it('the block 2 ahead is shown as soon as the character is 1 m past the line (a lead of at least 192 m, as without the band) and not before', () => {
    const w = walker();
    w.frame(LINE - 10, Z);
    w.frame(LINE - 1, Z);
    expect(w.isShown(0x41)).toBe(false);
    w.frame(LINE + 1, Z);
    expect(column(0x41).every((k) => w.h.shown.has(k))).toBe(true);
  });

  it('walking back over the line, the block left behind stays shown until 48 m and hides at 49 m', () => {
    const w = walker();
    w.frame(LINE + 100, Z);
    w.frame(LINE + 100, Z);
    expect(w.isShown(0x41)).toBe(true);
    expect(w.isShown(0x3e)).toBe(false);
    w.frame(LINE - 1, Z); // back in block 0x3f: the plain ring would hide 0x41 now and show 0x3e
    expect(column(0x3e).every((k) => w.h.shown.has(k))).toBe(true);
    expect(w.isShown(0x41)).toBe(true);
    w.frame(LINE - 48, Z); // 0x41's footprint is exactly 240 m away: not past the edge
    expect(w.isShown(0x41)).toBe(true);
    w.frame(LINE - 49, Z);
    expect(column(0x41).some((k) => w.h.shown.has(k))).toBe(false);
    expect(column(0x40).every((k) => w.h.shown.has(k))).toBe(true);
  });

  it('a block is shown whenever the plain ring (no viewer) shows it, over a walk forward, back and across a corner', () => {
    const banded = walker(), plain = walker({ plain: true });
    const cz = 0x31 * B;
    const path: Array<[number, number]> = [];
    for (let x = LINE - 150; x <= LINE + 150; x += 7) path.push([x, Z]);
    for (let x = LINE + 150; x >= LINE - 150; x -= 7) path.push([x, Z]);
    for (let i = 0; i <= 120; i++) path.push([LINE - 60 + i, cz - 60 + i]);
    for (let i = 120; i >= 0; i--) path.push([LINE - 60 + i, cz - 60 + i]);
    let hiddenByBandOnly = 0;
    for (const [x, z] of path) {
      banded.frame(x, z); plain.frame(x, z);
      for (const k of plain.h.shown) expect(banded.h.shown.has(k), `${x},${z} block ${k.toString(16)}`).toBe(true);
      hiddenByBandOnly += banded.h.shown.size - plain.h.shown.size;
    }
    expect(hiddenByBandOnly).toBeGreaterThan(0); // the band keeps blocks the plain ring dropped: the walk exercises it
  });

  it('a character exactly on a block line has the block ahead shown on both axes, as the plain ring has it', () => {
    const cz = 0x31 * B;
    const banded = walker(), plain = walker({ plain: true });
    banded.frame(LINE, cz); banded.frame(LINE, cz);
    plain.frame(LINE, cz); plain.frame(LINE, cz);
    expect(column(0x41, [0x30, 0x31, 0x32]).every((k) => banded.h.shown.has(k))).toBe(true); // x ahead, exactly 192 m from the character
    expect(key(0x3f, 0x32)).toSatisfy((k: number) => banded.h.shown.has(k) && plain.h.shown.has(k)); // z ahead
    for (const k of plain.h.shown) expect(banded.h.shown.has(k), `block ${k.toString(16)}`).toBe(true);
  });

  it('a corner crossing within 47 m on both axes shows and hides nothing once settled; the diagonal block is shown 1 m past; one axis 49 m out hides the block behind', () => {
    const w = walker();
    const cz = 0x31 * B;
    w.frame(LINE - 1, cz - 1);
    w.frame(LINE + 47, cz + 47);
    w.frame(LINE - 47, cz - 47);
    const events = w.h.shownLog.length;
    for (let i = 0; i < 400; i++) { const o = i % 2 === 0 ? 47 : -47; w.frame(LINE + o, cz + o); }
    expect(w.h.shownLog.length).toBe(events);
    const v = walker();
    v.frame(LINE + 1, cz + 1);
    v.frame(LINE + 1, cz + 1);
    expect(v.isShown(0x41, 0x32)).toBe(true); // the diagonal block ahead
    expect(v.isShown(0x3e, 0x30)).toBe(false); // never entered the ring from here
    v.frame(LINE - 1, cz - 1); // back: the corner block behind (0x3e, 0x30) joins the plain ring, the one ahead stays by the band
    expect(v.isShown(0x3e, 0x2f)).toBe(true);
    expect(v.isShown(0x41, 0x32)).toBe(true);
    v.frame(LINE + 1, cz - 1 - 48); // z 49 m back, x forward: (0x41, 0x32) is 240 m + from z, past on ONE axis only
    expect(v.isShown(0x41, 0x32)).toBe(false);
  });

  it('200 frames of walking inside one block, with no block changing its answer, write no visibility at all', () => {
    const w = walker();
    w.frame(LINE + 10, Z);
    w.frame(LINE + 10, Z);
    const applied = vi.spyOn(w.h.streamer as unknown as { applyVisibility(b: unknown): void }, 'applyVisibility');
    const events = w.h.shownLog.length;
    for (let i = 0; i < 200; i++) w.frame(LINE + 10 + i * 0.5, Z); // the viewer moves every frame, offset 10 m to 110 m of block 0x40
    expect(applied).not.toHaveBeenCalled();
    expect(w.h.shownLog.length).toBe(events);
    // Positive control: a frame that does flip a block (the band lets go of 0x3f's neighbour behind) does apply its visibility.
    w.frame(LINE + 10 + 200 * 0.5, Z);
    w.frame(LINE + 400, Z); // a block change: the ring recentres and blocks change their answer
    expect(applied).toHaveBeenCalled();
    applied.mockRestore();
  });

  it('with the hide band off (Map View, anchor suspended) the ring is the plain one; turning it back on keeps what is shown', () => {
    const w = walker();
    w.frame(LINE + 100, Z);
    w.frame(LINE + 100, Z);
    w.frame(LINE - 1, Z); // the band holds 0x41 (193 m away)
    expect(w.isShown(0x41)).toBe(true);
    w.h.streamer.setHideBand(false);
    w.frame(LINE - 1, Z); // same position: the flag alone re-evaluates
    expect(column(0x41).some((k) => w.h.shown.has(k))).toBe(false);
    const events = w.h.shownLog.length;
    for (let i = 0; i < 10; i++) w.frame(LINE + (i % 2 === 0 ? 47 : -47), Z); // plain: a column flips on every crossing
    expect(w.h.shownLog.length - events).toBeGreaterThanOrEqual(6 * 9);
    w.h.streamer.setHideBand(true);
    w.frame(LINE - 47, Z);
    expect(w.isShown(0x3e)).toBe(true); // in the plain ring
  });

  it('a draw-distance change (streamAround) keeps a block in the hide band shown; an arrival (forgetViewer, loadAround) starts from the plain ring', () => {
    const w = walker();
    w.frame(LINE + 100, Z);
    w.frame(LINE + 100, Z);
    w.frame(LINE - 10, Z); // 0x41 is 202 m away: held by the band
    expect(w.isShown(0x41)).toBe(true);
    const events = w.h.shownLog.length;
    w.h.streamer.streamAround(0x3f, 0x30);
    expect(w.isShown(0x41)).toBe(true);
    expect(w.h.shownLog.length).toBe(events);
    w.h.streamer.forgetViewer();
    w.h.streamer.streamAround(0x3f, 0x30);
    expect(column(0x41).some((k) => w.h.shown.has(k))).toBe(false);
    const v = walker();
    v.frame(LINE + 100, Z);
    v.frame(LINE + 100, Z);
    v.frame(LINE - 10, Z);
    v.h.streamer.loadAround(0x3f, 0x30);
    expect(column(0x41).some((k) => v.h.shown.has(k))).toBe(false);
  });

  it('positive control: the plain ring (no viewer) flips a column on every crossing of the same jitter', () => {
    const w = walker({ plain: true });
    w.frame(LINE - 10, Z);
    w.frame(LINE - 10, Z);
    const events = w.h.shownLog.length;
    for (let i = 0; i < 20; i++) w.frame(LINE + (i % 2 === 0 ? 47 : -47), Z);
    expect(w.h.shownLog.length - events).toBeGreaterThanOrEqual(6 * 19);
  });

  it('a teleport shows the destination ring once and hides the old one, then is quiet', () => {
    const w = walker();
    w.frame(0x40 * B + 96, Z);
    w.frame(0x40 * B + 96, Z);
    const events = w.h.shownLog.length;
    w.frame(0x60 * B + 96, Z); // 32 blocks east
    w.frame(0x60 * B + 96, Z);
    const stepEvents = w.h.shownLog.slice(events);
    expect(stepEvents.filter((e) => e.endsWith(' false'))).toHaveLength(9);
    expect(stepEvents.filter((e) => e.endsWith(' true'))).toHaveLength(9);
    expect([...w.h.shown].every((k) => k >> 8 >= 0x5f && k >> 8 <= 0x61)).toBe(true);
    const after = w.h.shownLog.length;
    for (let i = 0; i < 100; i++) w.frame(0x60 * B + 96 + (i % 2 === 0 ? 40 : -40), Z);
    expect(w.h.shownLog.length).toBe(after);
  });
});
