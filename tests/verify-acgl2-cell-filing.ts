/**
 * acgl2 cell filing (M2, A2.2), dat-free: env cells as part lists in the World, through the real CellLib / ModelLib / World / WorldLoader with the dat
 * reads stubbed (a hand-built two-room "dungeon" with a stair-like stab that reaches from one room into the other).
 *
 * Every expectation is derived here from the cell and stab definitions below (frames, boxes, the portal), never from CellLoader's own output. The
 * dat-dependent twin against three.js's EnvCellRenderer is tests/verify-acgl2-cell-parity.ts.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import {
  Acgl2, BLOCK_SIZE, CellLib, CellLoader, MAX_BLOCKS, ModelLib, PART_CELL, PART_CELL_MESH, WorldLoader,
  type CellData, type ObjectRec,
} from '../packages/acgl2/src/index.js';
import { acFrameMatrix } from '../packages/world-geom/src/index.js';
import type { CellStruct } from '../packages/dat-parser/src/file-types/Environment.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { CellIdSet, CellRects } from '@ac/world-geom/records/cellVisibility.js';
import type { Acgl2CellFeed, CellFrame } from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const NO_DAT: DatFileSource = { getFileData: () => null, hasFile: () => false };
const BX = 0xa9, BY = 0xb4;
const OX = BX * BLOCK_SIZE, OZ = BY * BLOCK_SIZE;
const CELL_A = 0xa9b40101, CELL_B = 0xa9b40102, CELL_C = 0xa9b40103;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };
const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// ---------------------------------------------------------------------------------------------------------------- the world we build

type Box = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Box => ({ minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1 });

/** Stab models. Each is a Setup of one part (a GfxObj whose vertices are the two corners of `box`); `anim` / `script` are the Setup's default animation / script ids. */
const MODELS: Record<number, { gfx: number; box: Box; anim: number; script: number }> = {
  0x02000001: { gfx: 0x01000001, box: box(0, -0.5, -0.5, 6, 0.5, 0.5), anim: 0, script: 0 }, // the long one: 6 m
  0x02000002: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), anim: 0, script: 0 }, // a 1 m cube
  0x02000003: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), anim: 7, script: 0 }, // animated
  0x02000004: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), anim: 0, script: 9 }, // scripted
};

const frameAt = (x: number, y: number, z: number) => ({ origin: { x, y, z }, orientation: Q_ID });

type V = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number): V => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
const poly = (vertexIndices: number[], posSurface: number, sidesType = 0) =>
  ({ stippling: 0, sidesType, posSurface, negSurface: 0, vertexIndices, posUVIndices: vertexIndices.map(() => 0), negUVIndices: [] as number[] });

/** A 4 x 4 x 3 room: a floor, one wall, an outside doorway (polygon 20) and a door to cell `other` (polygon 24). */
function room(other: number): { cellStruct: CellStruct; cellPortals: Array<{ polygonId: number; otherCellId: number }> } {
  const vertices = new Map<number, V>([
    [0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)],
    [4, vtx(0, 0, 3)], [5, vtx(4, 0, 3)], [6, vtx(4, 4, 3)], [7, vtx(0, 4, 3)],
    [17, vtx(1, 0, 0)], [18, vtx(2, 0, 0)], [19, vtx(2, 0, 2)], [20, vtx(1, 0, 2)],
  ]);
  const polygons = new Map<number, ReturnType<typeof poly>>([
    [1, poly([0, 1, 2, 3], 0)], [2, poly([0, 1, 5, 4], 0, 1)], [20, poly([17, 18, 19, 20], 0)], [24, poly([1, 2, 6, 5], 0)],
  ]);
  return {
    cellStruct: { vertexArray: { vertices }, polygons } as unknown as CellStruct,
    cellPortals: [{ polygonId: 20, otherCellId: 0xffff }, { polygonId: 24, otherCellId: other }],
  };
}

type StabDef = { id: number; frame: ReturnType<typeof frameAt> };
function cellData(origin: { x: number; y: number; z: number }, other: number, stabs: StabDef[]): CellData {
  const r = room(other);
  return {
    cellStruct: r.cellStruct,
    source: { surfaces: [0x08000001], position: { origin, orientation: Q_ID }, cellPortals: r.cellPortals, staticObjects: stabs },
  };
}

/** A at x 10..14, B at x 14..18 (they share a wall), both y 10..14, z 0..3 (landblock-local AC coordinates). C is far away and unconnected. */
const LONG_AT = frameAt(11, 12, 1); // x 11..17 : 3 m of it inside B
const SMALL_AT = frameAt(12, 12, 1);
const ANIM_AT = frameAt(11.5, 11.5, 1);
const SCRIPT_AT = frameAt(13, 11, 1);
function dungeon(): Map<number, CellData> {
  return new Map<number, CellData>([
    [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: 0x02000001, frame: LONG_AT }, { id: 0x02000002, frame: SMALL_AT }, { id: 0x02000003, frame: ANIM_AT }, { id: 0x02000004, frame: SCRIPT_AT }])],
    [CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(16, 12, 1) }])],
    [CELL_C, cellData({ x: 100, y: 100, z: 0 }, 0xffff, [])],
  ]);
}

// ------------------------------------------------------------------------------------------------------------------------------ the rig

/** A ModelLib whose dat reads are replaced by the MODELS table; chains are real (made through `addCellObject`), so reference counting is the real one. */
/** A surface the StubLib reports as untextured (a portal opening). */
const UNTEXTURED = 0x08000009;

class StubLib extends ModelLib {
  override surfaceIsTexturedId(surfaceId: number): boolean { return surfaceId !== UNTEXTURED; }
  private readonly made = new Map<number, ObjectRec>();
  override setupOf(id: number): never {
    const m = MODELS[id];
    if (!m) return null as never;
    return {
      defaultAnimation: m.anim, defaultScript: m.script, parts: [m.gfx], defaultScale: [], parentIndex: [],
      placementFrames: new Map([[0, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: Q_ID }] }]]),
    } as never;
  }
  override gfxObj(id: number): never {
    const m = Object.values(MODELS).find((x) => x.gfx === id);
    if (!m) return null as never;
    const b = m.box;
    return { vertexArray: { vertices: new Map([[0, { origin: { x: b.minX, y: b.minY, z: b.minZ } }], [1, { origin: { x: b.maxX, y: b.maxY, z: b.maxZ } }]]) } } as never;
  }
  override objectFor(objId: number, _building = false): ObjectRec | null {
    const m = MODELS[objId];
    if (!m) return null;
    const have = this.made.get(objId);
    if (have && !this.chains[have.parts[0].chain].dead) return have;
    const b = m.box;
    const geom = {
      positions: new Float32Array([b.minX, b.minZ, b.minY, b.maxX, b.minZ, b.minY, b.maxX, b.minZ, b.maxY, b.minX, b.minZ, b.maxY]),
      normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: Uint32Array.from([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0], doubleSided: [false, false],
    };
    const { chain } = this.addCellObject(geom, [0x08000001]); // the record owns the chain's one reference
    const rec: ObjectRec = { objId, parts: [{ gfxId: m.gfx, chain, local: IDENTITY, index: 0, scale: null }], key: objId, refs: 0 };
    this.made.set(objId, rec);
    return rec;
  }
}

function rig(cells = dungeon()) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const lib = new StubLib({ portal: NO_DAT }, a.arena!, a.textures!, a.surfaces!);
  const w = a.world!;
  w.store = lib;
  const cellLib = new CellLib(lib, { cell: NO_DAT, portal: NO_DAT }, w);
  const loader = new WorldLoader(w, lib, { cell: NO_DAT, portal: NO_DAT, region: null as never }, a.arena!);
  const cl = new CellLoader(w, lib, cellLib, { read: (id) => cells.get(id) ?? null }, loader);
  return { a, w, lib, cellLib, loader, cl };
}
type Rig = ReturnType<typeof rig>;

function used(r: Rig) {
  const t = r.a.textures!;
  let layers = 0;
  for (let b = 0; b < t.bucketCount; b++) layers += t.liveLayers(b);
  const s = r.lib.stats;
  return {
    arenaMeshes: r.a.arena!.meshCount, vertices: r.a.arena!.vertexCapacity - r.a.arena!.freeVertices, indices: r.a.arena!.indexCapacity - r.a.arena!.freeIndices,
    layers, libMeshes: s.meshes, libChains: s.chains, libBindings: s.bindings,
    parts: r.w.liveParts, nodes: r.w.nodeCount, blocks: r.w.liveBlocks, worldCells: r.w.liveCells, loaderCells: r.cl.liveCells, cellLibCells: r.cellLib.liveCells,
  };
}

/** The (stab model id) of every part in a list, sorted; the cell mesh part is "mesh". */
function listModels(r: Rig, cellId: number): Array<number | 'mesh'> {
  return r.w.cellListParts(cellId).map((i) => (r.w.flags[i] & PART_CELL_MESH ? 'mesh' : r.w.objOf[i] >>> 0)).sort((p, q) => String(p).localeCompare(String(q)));
}
function ownedModels(r: Rig, cellId: number): Array<number | 'mesh'> {
  return r.w.cellOwnedParts(cellId).map((i) => (r.w.flags[i] & PART_CELL_MESH ? 'mesh' : r.w.objOf[i] >>> 0)).sort((p, q) => String(p).localeCompare(String(q)));
}
const sorted = (xs: Array<number | 'mesh'>): Array<number | 'mesh'> => [...xs].sort((p, q) => String(p).localeCompare(String(q)));

// ------------------------------------------------------------------------------------------------------------------------------ filing

describe('acgl2 cell filing (synthetic dungeon)', () => {
  it('a cell files its own mesh and the stabs it takes into its list; the animated stab is filed at its Resting frame here (this rig has no static-animation layer), the scripted one too', () => {
    const r = rig();
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    // Owned: the mesh, the long, the small cube, the animated cube (Resting frame: no layer to hold it) and the scripted cube.
    expect(ownedModels(r, CELL_A)).toEqual(sorted(['mesh', 0x02000001, 0x02000002, 0x02000003, 0x02000004]));
    expect(r.cl.stats.animatedSkipped).toBe(0);
    expect(r.cl.stats.animatedRest).toBe(1);
    expect(r.cl.stats.animatedHeld).toBe(0);
    expect(r.cl.stats.stabs).toBe(4);
    // No neighbour is loaded yet, but the long stab already sits in B's list (it reaches 3 m into B): filing does not need B.
    expect(listModels(r, CELL_B)).toEqual([0x02000001]);
    expect(listModels(r, CELL_A)).toEqual(sorted(['mesh', 0x02000001, 0x02000002, 0x02000003, 0x02000004]));
    // The cell mesh part carries the cell flags and a punch (the doorway to the landscape); stabs carry PART_CELL only.
    const mesh = r.w.cellOwnedParts(CELL_A).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    expect(r.w.flags[mesh] & PART_CELL).toBe(PART_CELL);
    expect(r.w.punchOf[mesh]).toBeGreaterThanOrEqual(0);
    for (const i of r.w.cellOwnedParts(CELL_A)) if (i !== mesh) { expect(r.w.flags[i]).toBe(PART_CELL); expect(r.w.punchOf[i]).toBe(-1); }
    // Not in the 24 m grid: a frame culls none of it.
    expect(r.cl.loadCell(CELL_B)).toBe(true);
    expect(listModels(r, CELL_B)).toEqual(sorted(['mesh', 0x02000001, 0x02000002]));
    expect(ownedModels(r, CELL_B)).toEqual(sorted(['mesh', 0x02000002]));
    const slot = r.w.slotOf(CELL_A);
    for (let c = 0; c < 64; c++) expect(r.w.cellParts(slot, c)).toEqual([]);
  });

  it('the stab policy is two switches: animated stabs (on by default, C3-an) and scripted stabs (on by default) each file or are left out', () => {
    const r = rig();
    r.cl.policy.fileScripted = false;
    r.cl.loadCell(CELL_A);
    expect(ownedModels(r, CELL_A)).toEqual(sorted(['mesh', 0x02000001, 0x02000002, 0x02000003]));
    expect(r.cl.stats.scriptedSkipped).toBe(1);
    expect(r.cl.stats.animatedSkipped).toBe(0);
    const q = rig();
    q.cl.policy.fileAnimated = false;
    q.cl.loadCell(CELL_A);
    expect(ownedModels(q, CELL_A)).toEqual(sorted(['mesh', 0x02000001, 0x02000002, 0x02000004]));
    expect(q.cl.stats.animatedSkipped).toBe(1);
    expect(q.cl.stats.animatedRest).toBe(0);
  });

  it('a stab sits at its exact DAT frame plus the block offset, and the cell mesh at the cell frame; the CellLib record keeps its landblock-local matrix', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const long = r.w.cellOwnedParts(CELL_A).find((i) => (r.w.objOf[i] >>> 0) === 0x02000001)!;
    const sh = r.a.parts!.tex.shadow; // row-major 3x4 per part
    // AC (x, y, z) -> (x, z, y), plus the block origin: the DAT frame (11, 12, 1) is world (OX + 11, 1, OZ + 12).
    expect([sh[long * 16 + 3], sh[long * 16 + 7], sh[long * 16 + 11]]).toEqual([11, 1, 12]); // block-relative; the block origin is in the block slot
    const p = new Float64Array(3);
    r.w.partWorldPos(long, p);
    expect(Array.from(p)).toEqual([OX + 11, 1, OZ + 12]);
    const mesh = r.w.cellOwnedParts(CELL_A).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    r.w.partWorldPos(mesh, p);
    expect(Array.from(p)).toEqual([OX + 10, 0, OZ + 10]);
    // The record's matrix is the unshifted cell frame: the block offset was added to a copy.
    const rec = r.cellLib.get(CELL_A)!;
    expect(Array.from(rec.matrix)).toEqual(Array.from(acFrameMatrix({ x: 10, y: 10, z: 0 }, Q_ID, null)));
    expect([rec.matrix[12], rec.matrix[14]]).toEqual([10, 10]);
  });

  it('loading twice files once; an unknown cell, an index below 0x0100 and the landblock id are refused with nothing kept', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const before = used(r);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(used(r)).toEqual(before);
    for (const bad of [0xa9b40199, 0xa9b400ff, 0xa9b4ffff, 0xa9b40000]) expect(r.cl.loadCell(bad)).toBe(false);
    expect(r.cl.stats.noData).toBe(4);
    expect(used(r)).toEqual(before);
  });

  it('every part drawn once: the stamp is the World\'s own, shared with the 24 m grid; a stab found from two cells claims once', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    r.cl.loadCell(CELL_B);
    const w = r.w;
    // An OUTDOOR part in the same block (the grid), the same chain as the small cube.
    const slot = w.slotOf(CELL_A);
    const objRec = r.lib.objectFor(0x02000002, false)!;
    const outdoor = w.addPart(slot, objRec.parts[0].chain, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 96, 1, OZ + 96, 1]), OX + 96, 1, OZ + 96);
    expect(outdoor).toBeGreaterThanOrEqual(0);
    w.cull(frameAt3([OX + 96, 30, OZ - 250]));
    expect(w.stats.partsTested).toBe(1); // the cull reached the outdoor part and stamped it...
    expect(w.claimPart(outdoor)).toBe(false); // ...with the stamp the cell walk reads
    // Walk both lists the way the cell draw path will: claim each part once.
    const claimed: number[] = [];
    let seen = 0;
    for (const cell of [CELL_A, CELL_B]) {
      for (let n = w.cellListHead(cell); n >= 0; n = w.nodeNextAt(n)) { seen++; const i = w.nodePartAt(n); if (w.claimPart(i)) claimed.push(i); }
    }
    expect(seen).toBe(5 + 3);          // A's five nodes (the animated cube is filed at rest in this rig) and B's three: the long stab is in both lists
    expect(claimed.length).toBe(5 + 3 - 1); // ...and claimed once
    expect(new Set(claimed).size).toBe(claimed.length);
    const long = w.cellOwnedParts(CELL_A).find((i) => (w.objOf[i] >>> 0) === 0x02000001)!;
    expect(claimed.filter((i) => i === long)).toEqual([long]);
    // A new frame resets the claims.
    w.cull(frameAt3([OX + 96, 30, OZ - 250]));
    expect(w.claimPart(long)).toBe(true);
  });

  it('a cell with no neighbour data files its stabs in its own list only and counts the unknown (no crash, nothing kept in a missing cell)', () => {
    const cells = dungeon();
    cells.delete(CELL_B); // A's door leads to a cell the dats do not have
    const r = rig(cells);
    r.cl.loadCell(CELL_A);
    expect(listModels(r, CELL_B)).toEqual([]);
    expect(r.cl.stats.spillUnknown).toBeGreaterThan(0);
    expect(ownedModels(r, CELL_A)).toEqual(sorted(['mesh', 0x02000001, 0x02000002, 0x02000003, 0x02000004]));
  });
});

// -------------------------------------------------------------------------------------------------------------------------- lifecycle

describe('acgl2 cell filing: lifecycle', () => {
  it('load then unload gives back every part, node, arena range, surface slot, texture layer, punch id and block slot', () => {
    const r = rig();
    const base = used(r);
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B); r.cl.loadCell(CELL_C);
    const live = used(r);
    expect(live.parts).toBeGreaterThan(base.parts);
    expect(live.nodes).toBeGreaterThan(base.nodes);
    expect(live.arenaMeshes).toBeGreaterThan(base.arenaMeshes);
    expect(live.cellLibCells).toBe(3);
    expect(live.blocks).toBe(1); // A, B and C share a landblock, which only the cells hold
    r.cl.unloadCell(CELL_A); r.cl.unloadCell(CELL_C); r.cl.unloadCell(CELL_B);
    r.lib.collect(0);
    expect(used(r)).toEqual(base);
    expect(r.w.slotOf(CELL_A)).toBe(-1);
    r.cl.unloadCell(CELL_A); // a second unload is a no-op
    expect(used(r)).toEqual(base);
  });

  it('unloading one cell leaves the other intact: the spilled stab stays in A while B goes, and goes from B\'s list while A goes', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    r.cl.unloadCell(CELL_B);
    expect(listModels(r, CELL_B)).toEqual([0x02000001]); // B's list still holds A's long stab: A is loaded, the node is A's
    expect(ownedModels(r, CELL_A)).toEqual(sorted(['mesh', 0x02000001, 0x02000002, 0x02000003, 0x02000004]));
    r.cl.loadCell(CELL_B);
    r.cl.unloadCell(CELL_A);
    expect(listModels(r, CELL_B)).toEqual(sorted(['mesh', 0x02000002])); // A's long stab left B's list with A
    expect(listModels(r, CELL_A)).toEqual([]);
    r.cl.unloadCell(CELL_B);
    r.lib.collect(0);
    expect(r.w.nodeCount).toBe(0);
    expect(r.w.liveParts).toBe(0);
  });

  it('reloading reuses the punch id and part rows (nothing grows over cycles)', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const mesh = r.w.cellOwnedParts(CELL_A).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    const punch = r.w.punchOf[mesh];
    const top = r.w.partLimit;
    for (let k = 0; k < 20; k++) { r.cl.unloadCell(CELL_A); r.lib.collect(0); r.cl.loadCell(CELL_A); }
    const mesh2 = r.w.cellOwnedParts(CELL_A).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    expect(r.w.punchOf[mesh2]).toBe(punch);
    expect(r.w.partLimit).toBe(top);
  });

  it('a block that holds open cells keeps its slot when the loader drops it, and frees it with the last cell', () => {
    const r = rig();
    const slot = r.w.addBlock(CELL_A); // a loader-owned block (terrain-less here: the slot is what matters)
    r.cl.loadCell(CELL_A);
    expect(r.w.slotOf(CELL_A)).toBe(slot);
    expect(r.w.isCellOnlyBlock(slot)).toBe(false);
    r.w.removeBlock(CELL_A); // the streamer drops the block
    expect(r.w.slotOf(CELL_A)).toBe(slot); // pinned by the open cell
    expect(r.w.cellOwnedParts(CELL_A).length).toBeGreaterThan(0);
    const p = new Float64Array(3);
    r.w.partWorldPos(r.w.cellOwnedParts(CELL_A)[0], p);
    expect(p[0]).toBeGreaterThan(OX); // still placed in the right block
    r.cl.unloadCell(CELL_A);
    expect(r.w.slotOf(CELL_A)).toBe(-1);
    // And the block loaded again by the streamer takes the slot over.
    r.cl.loadCell(CELL_A);
    expect(r.w.isCellOnlyBlock(r.w.slotOf(CELL_A))).toBe(true);
    expect(r.w.addBlock(CELL_A)).toBe(r.w.slotOf(CELL_A));
    expect(r.w.isCellOnlyBlock(r.w.slotOf(CELL_A))).toBe(false);
    r.cl.unloadCell(CELL_A);
    expect(r.w.slotOf(CELL_A)).toBeGreaterThanOrEqual(0); // the loader's block stays: only a cell-only block frees itself
    expect(r.w.liveBlocks).toBe(1);
  });

  it('the World counts open cells per block (the eviction guard reads it; the eviction itself is in the dat test)', () => {
    const r = rig();
    expect(r.w.cellsInBlock(r.w.ensureCellBlock(CELL_A))).toBe(0);
    r.cl.loadCell(CELL_A);
    expect(r.w.cellsInBlock(r.w.slotOf(CELL_A))).toBe(1);
    r.cl.loadCell(CELL_B);
    expect(r.w.cellsInBlock(r.w.slotOf(CELL_A))).toBe(2);
    r.cl.unloadCell(CELL_A);
    expect(r.w.cellsInBlock(r.w.slotOf(CELL_A))).toBe(1);
  });
});

// -------------------------------------------------------------------------------------------------------------------------- stabs, punch-only cells, caches, context restore

/** A cell whose only polygon is the outside doorway: no textured polygon (no mesh), one outside portal (a punch). */
function doorwayOnly(): CellData {
  const r = room(0x0101);
  // The polygon's surface (0x08000009, see StubLib) is untextured, like a real portal opening: it is not in the mesh, only in the punch.
  const polygons = new Map([[20, { ...r.cellStruct.polygons.get(20)!, posSurface: 1 }]]);
  return {
    cellStruct: { vertexArray: r.cellStruct.vertexArray, polygons } as unknown as CellStruct,
    source: { surfaces: [0x08000001, UNTEXTURED], position: { origin: { x: 60, y: 60, z: 0 }, orientation: Q_ID }, cellPortals: [{ polygonId: 20, otherCellId: 0xffff }], staticObjects: [] },
  };
}

describe('acgl2 cell filing: what was not filed, and punch-only cells', () => {
  it('stabsOf lists the filed stab positions and every unfiled one with its reason (A2.5 hides only what was filed)', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    // A's DAT list: 0 long, 1 small, 2 animated, 3 scripted. All four are filed by default (the animated one at its Resting frame in this rig).
    const s = r.cl.stabsOf(CELL_A)!;
    expect([...s.filed]).toEqual([0, 1, 2, 3]);
    expect(s.unfiled).toEqual([]);
    expect(r.cl.stabsOf(CELL_B)).toBeUndefined(); // not loaded
    r.cl.policy.fileAnimated = false;
    r.cl.policy.fileScripted = false;
    r.cl.unloadCell(CELL_A); r.cl.loadCell(CELL_A);
    expect(r.cl.stabsOf(CELL_A)!.unfiled.map((u) => `${u.index}:${u.reason}`)).toEqual(['2:animated', '3:scripted']);
    expect([...r.cl.stabsOf(CELL_A)!.filed]).toEqual([0, 1]);
    r.cl.unloadCell(CELL_A);
    expect(r.cl.stabsOf(CELL_A)).toBeUndefined();
  });

  it('a stab whose model does not exist is listed as noModel', () => {
    const cells = dungeon();
    cells.set(CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(16, 12, 1) }, { id: 0x02000999, frame: frameAt(15, 12, 1) }]));
    const r = rig(cells);
    r.cl.loadCell(CELL_B);
    expect(r.cl.stabsOf(CELL_B)!.unfiled).toEqual([{ index: 1, id: 0x02000999, reason: 'noModel' }]);
    expect([...r.cl.stabsOf(CELL_B)!.filed]).toEqual([0]);
  });

  it('a cell with an outside portal but no drawable mesh files no part, and is counted in punchOnlyDropped (0 for an ordinary cell)', () => {
    const cells = dungeon();
    const D = 0xa9b40104;
    cells.set(D, doorwayOnly());
    const r = rig(cells);
    r.cl.loadCell(CELL_A);
    expect(r.cl.stats.punchOnlyDropped).toBe(0);
    expect(r.cl.loadCell(D)).toBe(true);
    expect(r.cellLib.get(D)!.chain).toBe(-1);
    expect(r.cellLib.get(D)!.punchId).toBeGreaterThanOrEqual(0);
    expect(r.cl.stats.punchOnlyDropped).toBe(1);
    expect(r.w.cellOwnedParts(D)).toEqual([]);
    r.cl.unloadCell(D); r.cl.unloadCell(CELL_A);
    expect(r.w.liveParts).toBe(0);
  });
});

describe('acgl2 cell filing: the parsed-cell caches', () => {
  /** A 650-cell "dungeon" in one block, each cell a doorless chain to the next, with a counting reader. */
  function bigDungeon(n: number) {
    const cells = new Map<number, CellData>();
    for (let i = 0; i < n; i++) {
      const id = (0xa9b40000 | (0x100 + i)) >>> 0;
      const next = i + 1 < n ? 0x100 + i + 1 : 0xffff;
      cells.set(id, cellData({ x: 5 + 5 * (i % 20), y: 5 + 5 * Math.floor(i / 20), z: 0 }, next, []));
    }
    const reads = new Map<number, number>();
    const reader = { read: (id: number) => { reads.set(id, (reads.get(id) ?? 0) + 1); return cells.get(id) ?? null; } };
    return { cells, reads, reader };
  }
  const idOf = (i: number): number => (0xa9b40000 | (0x100 + i)) >>> 0;

  it('a block of more than 600 cells is parsed once however many are open, and a cell reloaded while its neighbours are open is not parsed again', () => {
    const { reads, reader, cells } = bigDungeon(650);
    const r = rig(cells);
    const cl = new CellLoader(r.w, r.lib, r.cellLib, reader, r.loader);
    for (let i = 0; i < 650; i++) expect(cl.loadCell(idOf(i))).toBe(true);
    for (const n of reads.values()) expect(n).toBe(1);
    for (const i of [5, 600]) { cl.unloadCell(idOf(i)); expect(cl.loadCell(idOf(i))).toBe(true); }
    expect(reads.get(idOf(5))).toBe(1); // still cached: the block has open cells (and so is cell 600, past the old 512-entry limit)
    expect(reads.get(idOf(600))).toBe(1);
    // The cache goes with the block's last cell.
    for (let i = 0; i < 650; i++) cl.unloadCell(idOf(i));
    expect(cl.liveCells).toBe(0);
    expect(cl.loadCell(idOf(5))).toBe(true);
    expect(reads.get(idOf(5))).toBe(2);
  });

  it('a refused or empty load leaves no cache behind (a cell the dats do not have is asked for again next time)', () => {
    const { reads, reader } = bigDungeon(4);
    const r = rig();
    const cl = new CellLoader(r.w, r.lib, r.cellLib, reader, r.loader);
    const missing = idOf(40);
    expect(cl.loadCell(missing)).toBe(false);
    expect(cl.loadCell(missing)).toBe(false);
    expect(reads.get(missing)).toBe(2);
    expect(cl.stats.noData).toBe(2);
  });
});

describe('acgl2 cell filing: context restore with cells loaded', () => {
  it('after restoreContext the loaded cell keeps a live punch range and another cell loads (CellLib.rebuild ran after the arena was replaced)', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: NO_DAT, portal: NO_DAT, region: { terrainInfo: { landSurfaces: { texMerge: null } } } } as never);
    const cells = dungeon();
    for (const c of cells.values()) c.source.staticObjects = []; // no stab models here: this is about the cell meshes and their punches
    // The real CellLib reads the cell dat; serve the hand-built cells instead.
    (a.cellLib as unknown as { read: (id: number) => CellData | null }).read = (id) => cells.get(id) ?? null;
    expect(a.loadCell(CELL_A)).toBe(true);
    const w = a.world!;
    const mesh = w.cellOwnedParts(CELL_A).find((i) => w.flags[i] & PART_CELL_MESH)!;
    const punch = w.punchOf[mesh];
    expect(punch).toBeGreaterThanOrEqual(0);
    const before = w.punchRange(punch);
    expect(before.count).toBeGreaterThan(0);
    const arenaBefore = a.arena;
    a.restoreContext();
    expect(a.arena).not.toBe(arenaBefore);
    expect(a.finishPrograms()).toBeNull();
    const after = w.punchRange(punch);
    expect(after.count).toBe(before.count);
    expect(a.cellLib!.get(CELL_A)!.punchFirst).toBe(after.first); // the World's id points at the REBUILT arena range
    expect(a.loadCell(CELL_B)).toBe(true);
    a.unloadCell(CELL_A); a.unloadCell(CELL_B);
    expect(w.liveParts).toBe(0);
  });
});

// -------------------------------------------------------------------------------------------------------------------------- capacity

describe('acgl2 cell filing: capacity', () => {
  it('a full world refuses a cell that needs a new block (nothing kept, counted), and takes it once a slot is free', () => {
    const r = rig();
    // Fill every slot with blocks other than the cells' block.
    let n = 0;
    for (let bx = 0; bx < 60 && n < MAX_BLOCKS; bx++) for (let by = 0; by < 60 && n < MAX_BLOCKS; by++) {
      const id = ((bx << 24) | (by << 16) | 0xffff) >>> 0;
      if (id >>> 16 === CELL_A >>> 16) continue;
      if (r.w.addBlock(id) >= 0) n++;
    }
    expect(n).toBe(MAX_BLOCKS);
    const base = used(r);
    expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect(r.cl.stats.refused).toBe(1);
    expect(used(r)).toEqual(base); // no mesh, no part, no slot
    // The refusal is not sticky.
    r.w.removeBlock(0x00000000 | 0xffff);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.stats.cells).toBe(1);
  });

  it('through Acgl2: loadCell needs attachDats; with dats that hold no such cell it returns false and counts it', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    expect(() => a.loadCell(CELL_A)).toThrow(/attachDats/);
    expect(() => a.unloadCell(CELL_A)).not.toThrow();
    a.attachDats({ cell: NO_DAT, portal: NO_DAT, region: { terrainInfo: { landSurfaces: { texMerge: null } } } } as never);
    expect(a.loadCell(CELL_A)).toBe(false);
    expect(a.cellStats.noData).toBe(1);
    expect(a.cellStats.cells).toBe(0);
  });
});

// -------------------------------------------------------------------------------------------------------------------------- frame stub

function frameAt3(cam: [number, number, number]) {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cam[0], -cam[1], -cam[2], 1]);
  view[2] = 0; view[10] = -1; view[14] = cam[2];
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 1,
  };
}

describe('acgl2 cell filing: per-frame cost', () => {
  it('Acgl2 IS the host\'s Acgl2CellFeed (a type pin: a change to either side\'s frame shape fails tsc here)', () => {
    const r = rig();
    const feed: Acgl2CellFeed = r.a; // compile-time: Acgl2's loadCell / unloadCell / setCellFrame accept what the host calls them with
    expect(typeof feed.setCellFrame).toBe('function');
  });

  it('setCellFrame records the snapshot and the cell list walk allocates nothing per frame (a positive control proves the probe sees allocation)', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const w = r.w;
    w.cull(frameAt3([OX + 96, 30, OZ - 250]));
    // The host's real frame objects, filled as the host fills them.
    const frame: CellFrame = { mode: 2, frameNo: 7, landscape: false, drawn: new CellIdSet(), rects: new CellRects(), openGate: new CellIdSet(), pool: new CellIdSet() };
    frame.drawn.add(CELL_A); frame.drawn.add(CELL_B);
    frame.rects.set(CELL_A, -1, -1, 1, 1);
    frame.openGate.add(CELL_B);
    frame.pool.add(CELL_A); frame.pool.add(CELL_B); frame.pool.add(CELL_C);
    r.a.setCellFrame(frame);
    expect(r.a.cellFrameRecord).toEqual({ frames: 1, mode: 2, frameNo: 7, landscape: false, drawn: 2, rects: 1, openGate: 1, pool: 3 });

    // The walk the cell draw path will do: each drawn cell id comes out of the host's `ids` array, its list is walked and every part claimed.
    let sink = 0;
    const walk = (): void => {
      r.a.setCellFrame(frame);
      const ids = frame.drawn.ids;
      for (let i = 0, c = frame.drawn.count; i < c; i++) {
        for (let n = w.cellListHeadAt(ids, i); n >= 0; n = w.nodeNextAt(n)) if (w.claimPart(w.nodePartAt(n))) sink++;
      }
    };
    const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
    // A young-generation collection inside a burst makes its delta negative, so the probe takes many short bursts and judges the MEDIAN of the non-negative
    // ones: an allocation per call shows in every burst, a collection only in the few it lands in.
    const BURSTS = 41, PER = 2_000;
    const median = (fn: () => void): number => {
      const ds: number[] = [];
      for (let k = 0; k < BURSTS; k++) { const b = young(); for (let i = 0; i < PER; i++) fn(); const d = young() - b; if (d >= 0) ds.push(d); }
      expect(ds.length).toBeGreaterThanOrEqual(BURSTS / 2);
      ds.sort((x, y) => x - y);
      return ds[ds.length >> 1];
    };
    for (let i = 0; i < 20_000; i++) walk();
    let keep: Float64Array | null = null;
    const control = median(() => { keep = new Float64Array(4); });
    void keep;
    expect(control).toBeGreaterThan(50_000);
    const idle = median(() => { /* nothing: the probe's own noise */ });
    const delta = median(walk);
    expect(delta - idle, `walk ${delta} B per ${PER} calls, idle ${idle}, control ${control}`).toBeLessThan(2_000); // under 1 byte per call (the control is over 25 bytes per call)
    expect(sink).toBeGreaterThan(0);
  }, 60_000);
});
