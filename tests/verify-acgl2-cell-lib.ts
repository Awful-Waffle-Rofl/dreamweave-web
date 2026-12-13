/**
 * acgl2 CellLib (M2, A2.1): env cells as arena meshes through ModelLib.
 *
 * The expected values come from the world-geom build itself (`buildCellGeometryData`, pinned by tests/verify-world-geom-cellgeom.ts against the
 * pre-extraction renderer for the same 12 named cells, every Holtburg cell and every 53rd EnvCell) and from an independent read of each cell's
 * EnvCell / Environment in this file, never from CellLib's own output. Tests that need the dats skip without them; the synthetic ones always run.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, CellLib, MeshArena, ModelLib, type CellRec, type PunchRegistry } from '../packages/acgl2/src/index.js';
import { buildCellGeometryData, retailPortalPunchDrawn, surfaceIsTextured } from '../packages/world-geom/src/index.js';
import { punchSideOpen } from '../packages/acgl2/src/world/PunchSides.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { EnvCell } from '../packages/dat-parser/src/file-types/EnvCell.js';
import { Environment, type CellStruct } from '../packages/dat-parser/src/file-types/Environment.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { NAMED_CELLS, envCellIds, holtburgIds, sweepIds, type RealDbs } from './_harness/worldGeomCellGrids.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

// ------------------------------------------------------------------------------------------------------------------- synthetic cells

type V = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number): V => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
const poly = (vertexIndices: number[], posSurface: number, sidesType = 0) =>
  ({ stippling: 0, sidesType, posSurface, negSurface: 0, vertexIndices, posUVIndices: vertexIndices.map(() => 0), negUVIndices: [] as number[] });

/**
 * A cell with: a textured floor (single-sided), a double-sided wall, a stippled-free second surface, and four portal polygons:
 *  - 20: to the landscape (0xFFFF), an ordinary doorway          -> punched
 *  - 21: to the landscape, every vertex on x = 12                 -> skipped by retailPortalPunchDrawn
 *  - 22: to the landscape, every vertex on y = -12                -> skipped
 *  - 23: to another cell (0x0105)                                  -> never punched
 */
function syntheticCell(): { cellStruct: CellStruct; surfaces: number[]; cellPortals: Array<{ polygonId: number; otherCellId: number }> } {
  const vertices = new Map<number, V>([
    [0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)],
    [4, vtx(0, 0, 3)], [5, vtx(4, 0, 3)],
    [10, vtx(12, 0, 0)], [11, vtx(12, 2, 0)], [12, vtx(12, 2, 2)], [13, vtx(12, 0, 2)],
    [14, vtx(0, -12, 0)], [15, vtx(2, -12, 0)], [16, vtx(2, -12, 2)],
    [17, vtx(1, 0, 0)], [18, vtx(2, 0, 0)], [19, vtx(2, 0, 2)], [20, vtx(1, 0, 2)],
  ]);
  const polygons = new Map<number, ReturnType<typeof poly>>([
    [1, poly([0, 1, 2, 3], 0)],
    [2, poly([0, 1, 5, 4], 1, 1)],
    [3, poly([4, 5, 2], 2)],
    [20, poly([17, 18, 19, 20], 0)],
    [21, poly([10, 11, 12, 13], 0)],
    [22, poly([14, 15, 16], 0)],
    [23, poly([0, 1, 5], 0)],
  ]);
  return {
    cellStruct: { vertexArray: { vertices }, polygons } as unknown as CellStruct,
    surfaces: [0x08000001, 0x08000002, 0x08000003],
    cellPortals: [{ polygonId: 20, otherCellId: 0xffff }, { polygonId: 21, otherCellId: 0xffff }, { polygonId: 22, otherCellId: 0xffff }, { polygonId: 23, otherCellId: 0x0105 }],
  };
}
const POSITION = { origin: { x: 10, y: 20, z: 3 }, orientation: { w: 0.5, x: 0.5, y: 0.5, z: 0.5 } };

/** The index count of each arena batch the world-geom batches become: a double-sided triangle counts twice, and adjacent batches of one (surface, clamp) coalesce (MeshArena merges runs of one surface slot). */
function expectedDrawCounts(batches: ReadonlyArray<{ surfaceId: number; clampUV: boolean; bothFaces: boolean; indices: ArrayLike<number> }>): number[] {
  const out: number[] = [];
  let prev = '';
  for (const b of batches) {
    const k = `${b.surfaceId}:${b.clampUV}`;
    const n = b.indices.length * (b.bothFaces ? 2 : 1);
    if (k === prev) out[out.length - 1] += n; else out.push(n);
    prev = k;
  }
  return out;
}

const NO_DAT: DatFileSource = { getFileData: () => null, hasFile: () => false };

/** A punch table that records what it is told (World's addPunchMesh / setPunchMesh). */
class FakePunches implements PunchRegistry {
  first: number[] = []; count: number[] = []; sides: Array<ArrayLike<number> | null> = [];
  addPunchMesh(first: number, count: number, sides?: ArrayLike<number> | null): number { this.first.push(first); this.count.push(count); this.sides.push(sides ?? null); return this.first.length - 1; }
  setPunchMesh(id: number, first: number, count: number, sides?: ArrayLike<number> | null): void { this.first[id] = first; this.count[id] = count; if (sides !== undefined) this.sides[id] = sides; }
}

interface Rig { a: Acgl2; lib: ModelLib; cells: CellLib; arena: MeshArena; gl: WebGL2RenderingContext; punches: FakePunches }
function rig(portal: DatFileSource = NO_DAT, cell: DatFileSource = NO_DAT): Rig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const lib = new ModelLib({ portal }, a.arena!, a.textures!, a.surfaces!);
  const punches = new FakePunches();
  return { a, lib, cells: new CellLib(lib, { cell, portal }, punches), arena: a.arena!, gl: fake.gl, punches };
}

function used(r: Rig) {
  const t = r.a.textures!;
  let layers = 0;
  for (let b = 0; b < t.bucketCount; b++) layers += t.liveLayers(b);
  const s = r.lib.stats;
  return {
    arenaMeshes: r.arena.meshCount, vertices: r.arena.vertexCapacity - r.arena.freeVertices, indices: r.arena.indexCapacity - r.arena.freeIndices,
    layers, libMeshes: s.meshes, libChains: s.chains, libBindings: s.bindings,
  };
}

describe('CellLib - synthetic cell (no dats)', () => {
  const sc = syntheticCell();
  const src = { surfaces: sc.surfaces, position: POSITION, cellPortals: sc.cellPortals };
  const portalIds = new Set(sc.cellPortals.map((p) => p.polygonId));
  const expected = buildCellGeometryData(sc.cellStruct, sc.surfaces, () => true, portalIds);

  it('one part row per cell: the matrix is world-geom acFrameMatrix of the cell frame, and the record is a one-level chain over one mesh', async () => {
    const { acFrameMatrix } = await import('../packages/world-geom/src/index.js');
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    expect(Array.from(rec.matrix)).toEqual(Array.from(acFrameMatrix(POSITION.origin, POSITION.orientation, null)));
    expect(rec.chain).toBeGreaterThanOrEqual(0);
    const chain = r.lib.chains[rec.chain];
    expect(Array.from(chain.levelMesh)).toEqual([rec.mesh]);
    expect(chain.boundsMesh).toBe(rec.mesh);
    expect(r.lib.meshes[rec.mesh].cell).toBe(true);
  });

  it('batch count and triangle count equal the world-geom build (batches in first-use order, double-sided polygons gain a reversed copy)', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    expect(expected.batches.length).toBeGreaterThanOrEqual(3); // a positive control: the fixture really has several batches
    expect(expected.batches.some((b) => b.bothFaces)).toBe(true);
    expect(rec.batches).toBe(expected.batches.length);
    const tris = expected.batches.reduce((n, b) => n + b.indices.length / 3, 0);
    expect(rec.triangles).toBe(tris);
    const mr = r.lib.meshes[rec.mesh].rec;
    expect(mr.batches.map((b) => b.count)).toEqual(expectedDrawCounts(expected.batches));
    expect(rec.doubleSidedTriangles).toBe(expected.batches.reduce((n, b) => n + (b.bothFaces ? b.indices.length / 3 : 0), 0));
  });

  it('winding: every triangle the arena gets is the world-geom triangle with two indices swapped (the README winding contract)', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const ix = r.lib.meshes[rec.mesh].geom.indices;
    let t = 0;
    for (const b of expected.batches) {
      for (let k = 0; k < b.indices.length; k += 3, t++) {
        expect([ix[t * 3], ix[t * 3 + 1], ix[t * 3 + 2]]).toEqual([b.indices[k], b.indices[k + 2], b.indices[k + 1]]);
      }
    }
    expect(t * 3).toBe(ix.length);
  });

  it('punch: only the landscape portals retailPortalPunchDrawn admits (not the +-12 edge polygons, not a portal to another cell)', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    // Expected, derived here from the rule and the polygon table: portal 20 is the only landscape portal the rule draws.
    const verts = (id: number) => sc.cellStruct.polygons.get(id)!.vertexIndices.map((i) => sc.cellStruct.vertexArray.vertices.get(i)!.origin);
    expect(retailPortalPunchDrawn(verts(20))).toBe(true);
    expect(retailPortalPunchDrawn(verts(21))).toBe(false);
    expect(retailPortalPunchDrawn(verts(22))).toBe(false);
    expect(rec.punchPolygons).toBe(1);
    expect(rec.punchCount).toBe(2 * 3 * 2); // one quad = 2 triangles, each in both windings
    const pm = r.arena.mesh(findPunchId(r, rec))!;
    expect(pm.indexCount).toBe(rec.punchCount);
    expect(pm.firstIndex).toBe(rec.punchFirst);
    // Without the landscape portal there is no punch at all.
    const none = r.cells.acquireBuilt(0xa9b40102, sc.cellStruct, { ...src, cellPortals: [{ polygonId: 23, otherCellId: 0x0105 }] });
    expect(none.punchCount).toBe(0);
    expect(none.punchPolygons).toBe(0);
  });

  it('the punch carries the portal\'s plane and side: flags bit 0x2 set needs the positive side, clear the negative, absent never gates; a recycled id drops them', () => {
    const sidesOf = (v: ArrayLike<number>): number[] => Array.from(v).map((x) => x + 0); // +0 folds -0, which toEqual tells apart
    const r = rig();
    const withFlags = (flags: number | undefined) => ({ ...src, cellPortals: sc.cellPortals.map((p) => (p.polygonId === 20 ? { ...p, flags } : p)) });
    // Polygon 20 is (1,0,0) (2,0,0) (2,0,2) (1,0,2): make_plane's normal is -y (AC), so the mesh-space (x, z, y) plane is (0, 0, -1) through the origin.
    const a = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, withFlags(2));
    expect(sidesOf(r.punches.sides[a.punchId]!)).toEqual([0, 12, 0, 0, -1, 0, 1]);
    const b = r.cells.acquireBuilt(0xa9b40102, sc.cellStruct, withFlags(0));
    expect(sidesOf(r.punches.sides[b.punchId]!)).toEqual([0, 12, 0, 0, -1, 0, 0]);
    const c = r.cells.acquireBuilt(0xa9b40103, sc.cellStruct, withFlags(undefined));
    expect(sidesOf(r.punches.sides[c.punchId]!)).toEqual([0, 12, 0, 0, 0, 0, 1]); // no flags: a zero normal, which never gates
    const id = a.punchId;
    r.cells.release(a);
    expect(r.punches.sides[id]).toBeNull();
    const d = r.cells.acquireBuilt(0xa9b40104, sc.cellStruct, withFlags(0));
    expect(d.punchId).toBe(id); // the recycled id carries the new cell's side, not the old one's
    expect(sidesOf(r.punches.sides[id]!)).toEqual([0, 12, 0, 0, -1, 0, 0]);
  });

  it('lifecycle: the last release returns the arena ranges, batch rows, surface slots and texture layers exactly to where they started', () => {
    const r = rig();
    const base = used(r);
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const again = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    expect(again).toBe(rec);
    expect(rec.refs).toBe(2);
    const live = used(r);
    expect(live.arenaMeshes).toBeGreaterThan(base.arenaMeshes);
    expect(live.libBindings).toBeGreaterThan(base.libBindings);
    expect(live.layers).toBeGreaterThan(base.layers);
    r.cells.release(rec);
    expect(used(r)).toEqual(live); // one placement still holds it
    r.cells.release(rec);
    expect(used(r)).toEqual(base);
    expect(r.cells.liveCells).toBe(0);
    r.cells.release(rec); // a stale release is a no-op
    expect(used(r)).toEqual(base);
    expect(rec.refs).toBe(0);
  });

  it('surfaces resolve through ModelLib: each batch sits on the slot ModelLib.surfaceBinding names for its (surface, clamp)', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const bindingsBefore = r.lib.stats.bindings;
    const mr = r.lib.meshes[rec.mesh].rec;
    const slots = expected.batches.map((b) => r.lib.surfaceBinding(b.surfaceId, b.clampUV).slot).filter((s, i, a) => i === 0 || s !== a[i - 1]);
    expect(mr.batches.map((b) => b.surfaceSlot)).toEqual(slots);
    expect(r.lib.stats.bindings).toBe(bindingsBefore); // the lookups added nothing: the cell's bindings ARE ModelLib's
  });

  it('re-acquiring a loaded cell does no work: same record, same matrix object, no new arena mesh, mesh, chain or binding', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const before = used(r);
    const matrix = rec.matrix;
    const meshesLen = r.lib.meshes.length, chainsLen = r.lib.chains.length;
    for (let i = 0; i < 1000; i++) {
      const again = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
      expect(again).toBe(rec);
      expect(again.matrix).toBe(matrix);
    }
    expect(used(r)).toEqual(before);
    expect(r.lib.meshes.length).toBe(meshesLen);
    expect(r.lib.chains.length).toBe(chainsLen);
    expect(rec.refs).toBe(1001);
  });

  it('context loss: after ModelLib.rebuildArena + CellLib.rebuild the cell batch rows, the mesh and the registered punch live in the fresh arena', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const oldFirst = rec.punchFirst;
    const fresh = new MeshArena(r.gl, { initialVertices: 64, initialIndices: 4096 }); // a different layout from the first arena, so stale ranges would differ
    fresh.add({ positions: new Float32Array(9 * 3), normals: new Float32Array(9 * 3), uvs: new Float32Array(9 * 2), indices: [0, 1, 2], surfaceIndices: [0] }, () => ({ slot: 0, list: 'opaque' }));
    r.lib.rebuildArena(fresh);
    expect(() => r.cells.acquireBuilt(0xa9b40102, sc.cellStruct, src)).toThrow(/rebuild/); // the pair must run together
    r.cells.rebuild();
    expect(rec.punchFirst).not.toBe(oldFirst);
    // The cell's batch rows point at the fresh arena's batches.
    const m = r.lib.meshes[rec.mesh];
    const fm = fresh.mesh(m.rec.id)!;
    expect(fm).toBeDefined();
    expect(fm.batches.length).toBe(m.batchEnd - m.batchStart);
    fm.batches.forEach((b, i) => {
      expect(r.lib.batches.first[m.batchStart + i]).toBe(b.firstIndex);
      expect(r.lib.batches.count[m.batchStart + i]).toBe(b.count);
    });
    // The punch: registered id re-pointed at the fresh range.
    expect(fresh.meshCount).toBe(3); // the filler, the cell mesh and the punch
    const punch = Array.from({ length: 6 }, (_, i) => fresh.mesh(i + 1)).find((p) => p && p.firstIndex === rec.punchFirst);
    expect(punch?.indexCount).toBe(rec.punchCount);
    expect(r.punches.first[rec.punchId]).toBe(rec.punchFirst);
    expect(r.punches.count[rec.punchId]).toBe(rec.punchCount);
    r.cells.release(rec);
    expect(fresh.meshCount).toBe(1);
  });

  it('writeWorldMatrix copies and offsets by the landblock of the cell id; rec.matrix is never touched', () => {
    const r = rig();
    const rec = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const before = Array.from(rec.matrix);
    const out = new Float64Array(16);
    r.cells.writeWorldMatrix(rec, out);
    r.cells.writeWorldMatrix(rec, out); // twice: the offset must not accumulate anywhere
    expect(Array.from(rec.matrix)).toEqual(before);
    expect(out[12]).toBe(before[12] + 0xa9 * 192);
    expect(out[14]).toBe(before[14] + 0xb4 * 192);
    for (const k of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15]) expect(out[k]).toBe(before[k]);
  });

  it('punch ids: registered once per cell, recycled across acquire / release churn (the registry does not grow), re-pointed to empty on release', () => {
    const r = rig();
    const a = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    const id = a.punchId;
    expect(id).toBeGreaterThanOrEqual(0);
    expect(r.punches.first[id]).toBe(a.punchFirst);
    expect(r.punches.count[id]).toBe(a.punchCount);
    const again = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src);
    expect(again.punchId).toBe(id);
    r.cells.release(again); r.cells.release(a);
    expect(r.punches.count[id]).toBe(0); // a stale part would draw nothing
    for (let i = 0; i < 50; i++) { const c = r.cells.acquireBuilt(0xa9b40101 + (i % 3), sc.cellStruct, src); r.cells.release(c); }
    expect(r.punches.first.length).toBe(1);
    // Two live cells use two ids.
    const x = r.cells.acquireBuilt(0xa9b40101, sc.cellStruct, src), y = r.cells.acquireBuilt(0xa9b40102, sc.cellStruct, src);
    expect(new Set([x.punchId, y.punchId]).size).toBe(2);
    expect(r.punches.first.length).toBe(2);
  });

  it('a cell whose only drawable polygon is a landscape portal (no chain) frees its punch on release', () => {
    // Surface 0x08000010 is a solid-colour surface (type 1, no image): untextured, so the build drops the polygon, as a real portal opening.
    const surf = new DataView(new ArrayBuffer(20)); surf.setUint32(0, 1, true);
    const portal: DatFileSource = { getFileData: (id) => (id === 0x08000010 ? surf.buffer : null), hasFile: (id) => id === 0x08000010 };
    const r = rig(portal);
    const vertices = new Map<number, V>([[0, vtx(0, 0, 0)], [1, vtx(2, 0, 0)], [2, vtx(2, 0, 2)], [3, vtx(0, 0, 2)]]);
    const cs = { vertexArray: { vertices }, polygons: new Map([[7, poly([0, 1, 2, 3], 0)]]) } as unknown as CellStruct;
    const only = { surfaces: [0x08000010], position: POSITION, cellPortals: [{ polygonId: 7, otherCellId: 0xffff }] };
    const base = used(r);
    const rec = r.cells.acquireBuilt(0xa9b40101, cs, only);
    expect(rec.chain).toBe(-1);
    expect(rec.punchCount).toBeGreaterThan(0);
    expect(r.arena.meshCount).toBe(base.arenaMeshes + 1); // the punch alone
    r.cells.release(rec);
    expect(used(r)).toEqual(base);
    expect(r.arena.meshCount).toBe(0);
  });
});

/** The arena id of a record's punch mesh: the mesh whose first index is the record's punch range. */
function findPunchId(r: Rig, rec: CellRec): number {
  for (let id = 1; id < 64; id++) { const m = r.arena.mesh(id); if (m && m.firstIndex === rec.punchFirst && rec.punchCount > 0) return id; }
  return -1;
}

// -------------------------------------------------------------------------------------------------------------------------- real cells

describe.skipIf(!HAS_DATS)('CellLib - real cells (needs portal.dat and cell.dat)', () => {
  let portal: ReturnType<typeof openDat>;
  let cellDb: ReturnType<typeof openDat>;
  let ids: number[];
  const envCache = new Map<number, Environment | null>();

  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    cellDb = openDat(DAT_PATHS.cell);
    ids = envCellIds(cellDb as unknown as RealDbs['cell']);
  }, 120_000);

  /** The independent read: the EnvCell, its structure and the world-geom build, as the three.js path feeds them. */
  function readRef(id: number): { ec: EnvCell; cs: CellStruct; data: ReturnType<typeof buildCellGeometryData> } | null {
    const d = cellDb.getFileData(id);
    if (!d) return null;
    const ec = new EnvCell(new DatReader(d));
    let env = envCache.get(ec.environmentId);
    if (env === undefined) { const pd = portal.getFileData(ec.environmentId); env = pd ? new Environment(new DatReader(pd)) : null; envCache.set(ec.environmentId, env); }
    const cs = env?.cells.get(ec.cellStructure);
    if (!cs) return null;
    const surf = (sid: number): Surface | null => { const b = sid ? portal.getFileData(sid) : null; return b ? Surface.read(new DatReader(b)) : null; };
    const data = buildCellGeometryData(cs, ec.surfaces, (sid) => surfaceIsTextured(surf(sid)), new Set(ec.cellPortals.map((p) => p.polygonId)));
    return { ec, cs, data };
  }

  const named = (): number[] => NAMED_CELLS.map((n) => n.id >>> 0);

  function checkCounts(r: Rig, id: number): { ok: boolean; batches: number } {
    const ref = readRef(id);
    if (!ref) return { ok: false, batches: 0 };
    const rec = r.cells.acquire(id);
    expect(rec, `0x${id.toString(16)}`).not.toBeNull();
    const { data } = ref;
    const label = `cell 0x${id.toString(16)}`;
    expect(rec!.batches, label).toBe(data.batches.length);
    expect(rec!.triangles, label).toBe(data.batches.reduce((n, b) => n + b.indices.length / 3, 0));
    if (data.batches.length === 0) {
      expect(rec!.chain, label).toBe(-1);
    } else {
      const mr = r.lib.meshes[rec!.mesh].rec;
      expect(mr.batches.map((b) => b.count), label).toEqual(expectedDrawCounts(data.batches));
    }
    r.cells.release(rec!);
    return { ok: true, batches: data.batches.length };
  }

  it('batch count and triangle count equal the world-geom build for the 12 named cells and every Holtburg cell', () => {
    const r = rig(portal, cellDb);
    let checked = 0, withBatches = 0;
    for (const id of [...named(), ...holtburgIds(ids)]) {
      const c = checkCounts(r, id);
      if (c.ok) { checked++; if (c.batches > 0) withBatches++; }
    }
    expect(checked).toBeGreaterThanOrEqual(12 + 20); // positive control: the named 12 plus a real Holtburg block
    expect(withBatches).toBeGreaterThan(20);
  }, 300_000);

  it('batch count and triangle count equal the world-geom build for every 53rd EnvCell of cell.dat', () => {
    const r = rig(portal, cellDb);
    let checked = 0;
    for (const id of sweepIds(ids)) if (checkCounts(r, id).ok) checked++;
    expect(checked).toBeGreaterThan(5000);
  }, 900_000);

  it('lifecycle: acquiring and releasing the named and Holtburg cells returns arena, bindings and texture layers to the start', () => {
    const r = rig(portal, cellDb);
    const base = used(r);
    const recs: CellRec[] = [];
    for (const id of [...named(), ...holtburgIds(ids)]) { const rec = r.cells.acquire(id); if (rec) recs.push(rec); }
    const live = used(r);
    expect(recs.length).toBeGreaterThan(30);
    expect(live.arenaMeshes).toBeGreaterThan(base.arenaMeshes);
    expect(live.libBindings).toBeGreaterThan(base.libBindings);
    expect(live.layers).toBeGreaterThan(base.layers);
    for (const rec of recs) r.cells.release(rec);
    expect(used(r)).toEqual(base);
  }, 300_000);

  it('punch: the polygons kept are exactly the landscape portals retailPortalPunchDrawn admits, per cell', () => {
    const r = rig(portal, cellDb);
    let withPunch = 0, rejected = 0, outside = 0;
    for (const id of [...named(), ...holtburgIds(ids), ...sweepIds(ids).slice(0, 600)]) {
      const ref = readRef(id);
      if (!ref) continue;
      let want = 0, wantTris = 0;
      for (const p of ref.ec.cellPortals) {
        if (p.otherCellId !== 0xffff) continue;
        outside++;
        const poly = ref.cs.polygons.get(p.polygonId);
        const vs = poly?.vertexIndices.map((vi) => ref.cs.vertexArray.vertices.get(vi & 0xffff)?.origin);
        if (!poly || !vs || vs.length < 3 || vs.some((v) => !v)) continue;
        if (retailPortalPunchDrawn(vs as Array<{ x: number; y: number; z: number }>)) { want++; wantTris += (vs.length - 2) * 2; } else rejected++;
      }
      const rec = r.cells.acquire(id)!;
      expect(rec.punchPolygons, `cell 0x${id.toString(16)}`).toBe(want);
      expect(rec.punchCount, `cell 0x${id.toString(16)}`).toBe(wantTris * 3);
      if (want > 0) withPunch++;
      r.cells.release(rec);
    }
    expect(outside).toBeGreaterThan(10); // positive controls: the set reaches landscape portals and cells that carry a punch
    expect(withPunch).toBeGreaterThan(3);
    console.log(JSON.stringify({ outsidePortals: outside, cellsWithPunch: withPunch, rejectedByEdgeRule: rejected }));
  }, 300_000);

  it('punch side: a real doorway cell\'s outside polygon rejects an outdoor viewer and passes an indoor one (the gate the world applies, `punchSideOpen`)', () => {
    const r = rig(portal, cellDb);
    let polygons = 0, indoorOpen = 0, outdoorOpen = 0, ambiguous = 0;
    for (const id of [...named(), ...holtburgIds(ids), ...sweepIds(ids).slice(0, 600)]) {
      const ref = readRef(id);
      if (!ref) continue;
      const rec = r.cells.acquire(id)!;
      const sides = rec.punchId >= 0 ? r.punches.sides[rec.punchId] : null;
      if (sides && sides.length > 0) {
        // The indoor viewer: the centroid of the cell's own vertices, in the punch mesh's space (AC x, z, y). The outdoor viewer: its mirror image through the polygon's plane.
        let sx = 0, sy = 0, sz = 0, n = 0;
        for (const v of ref.cs.vertexArray.vertices.values()) { sx += v.origin.x; sy += v.origin.z; sz += v.origin.y; n++; }
        const c = [sx / n, sy / n, sz / n];
        for (let k = 0; k + 6 < sides.length; k += 7) {
          const dist = sides[k + 2] * c[0] + sides[k + 3] * c[1] + sides[k + 4] * c[2] + sides[k + 5];
          polygons++;
          if (Math.abs(dist) < 0.25) { ambiguous++; continue; } // the centroid is (nearly) in the plane: no indoor side to name
          const out = [c[0] - 2 * dist * sides[k + 2], c[1] - 2 * dist * sides[k + 3], c[2] - 2 * dist * sides[k + 4]];
          if (punchSideOpen(sides, k, c[0], c[1], c[2])) indoorOpen++;
          if (punchSideOpen(sides, k, out[0], out[1], out[2])) outdoorOpen++;
        }
      }
      r.cells.release(rec);
    }
    console.log(JSON.stringify({ polygons, ambiguous, indoorOpen, outdoorOpen }));
    expect(polygons - ambiguous, 'positive control: the set reaches doorway polygons with an indoor side').toBeGreaterThan(50);
    expect(outdoorOpen, 'an outdoor viewer opens no cell outside polygon').toBe(0);
    expect(indoorOpen, 'an indoor viewer opens every one it can name a side for').toBe(polygons - ambiguous);
  }, 300_000);

  it('culling: a cell triangle is front-facing on screen exactly when its dat normal faces the viewer, through acgl2\'s frame transform; world-geom\'s own order is not', () => {
    // acgl2's frame contract (FrameInput): clip = P_plain * diag(-1,1,1,1) * V, V a proper right-handed look-at. Front = CCW on screen.
    const F = 1.5;
    const proj = (view: number[], x: number, y: number, z: number): { sx: number; sy: number } | null => {
      const ex = -(view[0] * x + view[1] * y + view[2] * z + view[3]);
      const ey = view[4] * x + view[5] * y + view[6] * z + view[7];
      const ez = view[8] * x + view[9] * y + view[10] * z + view[11];
      const w = -ez;
      if (w <= 1e-6) return null;
      return { sx: (F * ex) / w, sy: (F * ey) / w };
    };
    const lookAt = (eye: number[], tgt: number[]): number[] => {
      const f = [tgt[0] - eye[0], tgt[1] - eye[1], tgt[2] - eye[2]];
      const fl = Math.hypot(f[0], f[1], f[2]); f[0] /= fl; f[1] /= fl; f[2] /= fl;
      let rr = [-f[2], 0, f[0]]; // f x up(0,1,0)
      const rl = Math.hypot(rr[0], rr[1], rr[2]); rr = [rr[0] / rl, rr[1] / rl, rr[2] / rl];
      const u = [rr[1] * f[2] - rr[2] * f[1], rr[2] * f[0] - rr[0] * f[2], rr[0] * f[1] - rr[1] * f[0]];
      return [rr[0], rr[1], rr[2], -(rr[0] * eye[0] + rr[1] * eye[1] + rr[2] * eye[2]), u[0], u[1], u[2], -(u[0] * eye[0] + u[1] * eye[1] + u[2] * eye[2]),
        -f[0], -f[1], -f[2], f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2]];
    };
    const dirs = [[1, 0.4, 0], [-1, 0.4, 0], [0, 0.4, 1], [0, 0.4, -1], [0.7, 0.9, 0.7], [-0.7, 0.9, -0.7], [0.7, -0.5, -0.7], [-0.7, -0.5, 0.7]];
    const tally = { facing: 0, facingCcw: 0, away: 0, awayCcw: 0 };
    const rawTally = { facing: 0, facingCcw: 0, away: 0, awayCcw: 0 };
    const measure = (p: ArrayLike<number>, nr: ArrayLike<number>, ix: ArrayLike<number>, m: { cx: number; cy: number; cz: number; radius: number }, into: typeof tally): void => {
      for (const d of dirs) {
        const dl = Math.hypot(d[0], d[1], d[2]);
        const eye = [m.cx + (d[0] / dl) * 3 * m.radius, m.cy + (d[1] / dl) * 3 * m.radius, m.cz + (d[2] / dl) * 3 * m.radius];
        const view = lookAt(eye, [m.cx, m.cy, m.cz]);
        for (let t = 0; t < ix.length; t += 3) {
          const A = ix[t], B = ix[t + 1], C = ix[t + 2];
          const cx = (p[A * 3] + p[B * 3] + p[C * 3]) / 3, cy = (p[A * 3 + 1] + p[B * 3 + 1] + p[C * 3 + 1]) / 3, cz = (p[A * 3 + 2] + p[B * 3 + 2] + p[C * 3 + 2]) / 3;
          const nx = nr[A * 3] + nr[B * 3] + nr[C * 3], ny = nr[A * 3 + 1] + nr[B * 3 + 1] + nr[C * 3 + 1], nz = nr[A * 3 + 2] + nr[B * 3 + 2] + nr[C * 3 + 2];
          const vx = eye[0] - cx, vy = eye[1] - cy, vz = eye[2] - cz;
          const nl = Math.hypot(nx, ny, nz), vl = Math.hypot(vx, vy, vz);
          if (nl < 1e-6) continue;
          const cosv = (nx * vx + ny * vy + nz * vz) / (nl * vl);
          if (Math.abs(cosv) < 0.3) continue; // grazing triangles: the normal / winding disagreement of a few percent of polygons lives there
          const a0 = proj(view, p[A * 3], p[A * 3 + 1], p[A * 3 + 2]), b0 = proj(view, p[B * 3], p[B * 3 + 1], p[B * 3 + 2]), c0 = proj(view, p[C * 3], p[C * 3 + 1], p[C * 3 + 2]);
          if (!a0 || !b0 || !c0) continue;
          const ccw = (b0.sx - a0.sx) * (c0.sy - a0.sy) - (c0.sx - a0.sx) * (b0.sy - a0.sy) > 0;
          if (cosv > 0) { into.facing++; if (ccw) into.facingCcw++; } else { into.away++; if (ccw) into.awayCcw++; }
        }
      }
    };
    const r = rig(portal, cellDb);
    let cells = 0;
    for (const id of [...named(), ...holtburgIds(ids)]) {
      const ref = readRef(id);
      const rec = ref ? r.cells.acquire(id) : null;
      if (!ref || !rec || rec.mesh < 0) continue;
      cells++;
      const m = r.lib.meshes[rec.mesh];
      measure(m.geom.positions, m.geom.normals, m.geom.indices, m, tally);
      // The same triangles in world-geom's own order (what the three.js path draws with CULLMODE_CW and a flipped front face).
      const raw: number[] = [];
      for (const b of ref.data.batches) for (const i of b.indices) raw.push(i);
      measure(ref.data.positions, ref.data.normals, raw, m, rawTally);
      r.cells.release(rec);
    }
    console.log(JSON.stringify({ cells, ...tally, raw: rawTally }));
    expect(cells).toBeGreaterThan(30);
    expect(tally.facing).toBeGreaterThan(5000);
    expect(tally.away).toBeGreaterThan(5000);
    expect(tally.facingCcw / tally.facing).toBeGreaterThanOrEqual(0.9);
    expect(tally.awayCcw / tally.away).toBeLessThanOrEqual(0.1);
    // The positive control: world-geom's order measures the mirror image, so this test fails for a cell built without the swap.
    expect(rawTally.facingCcw / rawTally.facing).toBeLessThanOrEqual(0.1);
    expect(rawTally.awayCcw / rawTally.away).toBeGreaterThanOrEqual(0.9);
  }, 300_000);
});
