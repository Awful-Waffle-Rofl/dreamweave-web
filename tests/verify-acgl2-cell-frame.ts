/**
 * acgl2 cell frame path (M2, A2.5), dat-free: `setCellFrame` and the draw of filed env cells through the real Acgl2 / World / CellLib / CellLoader / bake with the dat reads
 * stubbed (the same hand-built two-room dungeon as tests/verify-acgl2-cell-filing.ts, plus a stab that carries a DAT light).
 *
 * Every expectation is derived here from the cell definitions, the frame handed in and the mode rules (outdoors / indoor view / dungeon), never from the draw path's own
 * output. The real-dat twin is tests/verify-acgl2-cell-frame-dat.ts.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import {
  Acgl2, BLOCK_SIZE, CELL_PIPELINE_OF, CellLib, CellLoader, CellLightGather, CellLightStore, LIGHT_SET_OBJECT_BASE, ModelLib, PART_CELL_MESH, PIPELINE_COUNT,
  PIPE_CELL, PIPE_CELL_ADD_ONE, PIPE_CELL_ALPHA, PIPE_CELL_ALPHA_ADD, PIPE_CELL_CLIP, PIPE_CELL_INVALPHA, PIPE_CELL_INVALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA,
  PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD, PIPE_MESH_OPAQUE, PIPE_PUNCH, PIPE_LAND, REC_INTS, REC_PIPELINE, REC_PART, StaticLightPool,
  PART_CELL, PART_DYNAMIC, PART_NO_DEGRADE, Particles, WorldLoader, particleHostOf, type CellData, type CellFrameInput, type DrawTarget, type FrameInput, type ObjectRec,
} from '../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { CellStruct } from '../packages/dat-parser/src/file-types/Environment.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { LIGHTS_OFFSET, LIGHT_BYTES, LIGHT_SETS_OFFSET, LIGHT_SET_BYTES, LIGHT_SET_SIZE } from '../packages/acgl2/src/gl/Lights.js';
import { GLSL_CELL_AMBIENT } from '../packages/acgl2/src/shaders/cell.js';
import { cellFloodViewInto, type CellCamera } from '../packages/world-geom/src/records/cellVisibility.js';
import type { CellPortalView } from '../packages/world-geom/src/portalFlood.js';
import { ParticleEmitterSim } from '../packages/world-geom/src/particleKinematics.js';
import { DoorwayCull, sphereNdcRect, type NdcRect } from '../packages/world-geom/src/doorwayCull.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { BACKDROP_CLIP_PAD } from '../packages/world-geom/src/index.js';
import { OPENING_MASK_FILL } from '../packages/acgl2/src/index.js';
import { applyIndoorClipSwitches, setIndoorClip } from '../packages/renderer/src/dreamweave/perf/perfSwitch.ts';
import { glslFunction } from './_harness/glslEval.ts';

const NO_DAT: DatFileSource = { getFileData: () => null, hasFile: () => false };
const BX = 0xa9, BY = 0xb4;
const OX = BX * BLOCK_SIZE, OZ = BY * BLOCK_SIZE;
const CELL_A = 0xa9b40101, CELL_B = 0xa9b40102, CELL_C = 0xa9b40103;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };
const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

type Box = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Box => ({ minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1 });
const LAMP_ID = 0x02000005;
/** Stab models: a 1 m cube, and a lamp (a cube whose Setup carries one white LightInfo, intensity 1, falloff 10, 1 m above its origin). */
const ANIM_LAMP_ID = 0x02000006;
/** The surface id of the clip-map test model below: `StubLib.surfaceBinding` files it on the clip list (the dat-free rig has no surface types to read). */
const CLIP_SURF = 0x08000002;
const CLIP_MODEL = 0x02000007;
const MODELS: Record<number, { gfx: number; box: Box; lit: boolean; anim?: number; surf?: number }> = {
  /** A 1 m cube whose one surface is a clip-map surface (a tree card): its records draw with the clip pipeline. */
  [CLIP_MODEL]: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), lit: false, surf: CLIP_SURF },
  0x02000002: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), lit: false },
  [LAMP_ID]: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), lit: true },
  /** A brazier with a default animation: acgl2 does not file it (three keeps drawing it), but its light still belongs to the cell's pool. */
  [ANIM_LAMP_ID]: { gfx: 0x01000002, box: box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), lit: true, anim: 5 },
};
const frameAt = (x: number, y: number, z: number) => ({ origin: { x, y, z }, orientation: Q_ID });
type V = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number): V => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
const poly = (vertexIndices: number[], posSurface: number, sidesType = 0) =>
  ({ stippling: 0, sidesType, posSurface, negSurface: 0, vertexIndices, posUVIndices: vertexIndices.map(() => 0), negUVIndices: [] as number[] });

/** A 4 x 4 x 3 room: a floor (polygon 1, one-sided), one double-sided wall (2), an outside doorway (20) and a door to cell `other` (24). */
function room(other: number): { cellStruct: CellStruct; cellPortals: Array<{ polygonId: number; otherCellId: number }> } {
  const vertices = new Map<number, V>([
    [0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)],
    [4, vtx(0, 0, 3)], [5, vtx(4, 0, 3)], [6, vtx(4, 4, 3)], [7, vtx(0, 4, 3)],
    [17, vtx(1, 0, 0)], [18, vtx(2, 0, 0)], [19, vtx(2, 0, 2)], [20, vtx(1, 0, 2)],
  ]);
  const polygons = new Map<number, ReturnType<typeof poly>>([
    [1, poly([0, 1, 2, 3], 0)], [2, poly([0, 1, 5, 4], 0, 1)], [20, poly([17, 18, 19, 20], 0)], [24, poly([1, 2, 6, 5], 0)],
  ]);
  return { cellStruct: { vertexArray: { vertices }, polygons } as unknown as CellStruct, cellPortals: [{ polygonId: 20, otherCellId: 0xffff }, { polygonId: 24, otherCellId: other }] };
}
type StabDef = { id: number; frame: ReturnType<typeof frameAt> };
function cellData(origin: { x: number; y: number; z: number }, other: number, stabs: StabDef[]): CellData {
  const r = room(other);
  return { cellStruct: r.cellStruct, source: { surfaces: [0x08000001], position: { origin, orientation: Q_ID }, cellPortals: r.cellPortals, staticObjects: stabs } };
}
/** A at x 10..14, B at x 14..18 (both y 10..14, z 0..3). A holds a cube and a lamp (lamp light at AC (12, 12, 2)); B holds a cube. C is far away. */
function dungeon(): Map<number, CellData> {
  return new Map<number, CellData>([
    [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: 0x02000002, frame: frameAt(11, 11, 1) }, { id: LAMP_ID, frame: frameAt(12, 12, 1) }])],
    [CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(16, 12, 1) }])],
    [CELL_C, cellData({ x: 100, y: 100, z: 0 }, 0xffff, [])],
  ]);
}

class StubLib extends ModelLib {
  private readonly made = new Map<number, ObjectRec>();
  override surfaceBinding(surfaceId: number, clamp: boolean): ReturnType<ModelLib['surfaceBinding']> {
    const b = super.surfaceBinding(surfaceId, clamp);
    if (surfaceId === CLIP_SURF) { // file this surface's own slot on the clip list: the binding, and the per-slot pipeline the batch rows read
      Object.assign(b, { list: 'clip', pipeline: PIPE_MESH_CLIP });
      (this as unknown as { slotPipeline: Record<number, number> }).slotPipeline[b.slot] = PIPE_MESH_CLIP;
    }
    return b;
  }
  override setupOf(id: number): never {
    const m = MODELS[id];
    if (!m) return null as never;
    return {
      defaultAnimation: m.anim ?? 0, defaultScript: 0, parts: [m.gfx], defaultScale: [], parentIndex: [],
      placementFrames: new Map([[0, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: Q_ID }] }]]),
      lights: m.lit ? new Map([[0, { color: 0xffffffff, intensity: 1, falloff: 10, coneAngle: 0, viewerSpaceLocation: { origin: { x: 0, y: 0, z: 1 }, orientation: Q_ID } }]]) : new Map(),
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
    const { chain } = this.addCellObject(geom, [m.surf ?? 0x08000001]);
    const rec: ObjectRec = { objId, parts: [{ gfxId: m.gfx, chain, local: IDENTITY, index: 0, scale: null }], key: objId, refs: 0 };
    this.made.set(objId, rec);
    return rec;
  }
}

/** An `Acgl2` whose cell side is wired to the stub (the real `attachDats` needs real dats): the same objects `attachDats` makes, built by hand. */
function rig(cells = dungeon()) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const lib = new StubLib({ portal: NO_DAT }, a.arena!, a.textures!, a.surfaces!);
  const w = a.world!;
  w.store = lib;
  const cellLib = new CellLib(lib, { cell: NO_DAT, portal: NO_DAT }, w);
  cellLib.bake = a.cellBake;
  const loader = new WorldLoader(w, lib, { cell: NO_DAT, portal: NO_DAT, region: null as never }, a.arena!);
  const cl = new CellLoader(w, lib, cellLib, { read: (id) => cells.get(id) ?? null }, loader, undefined, (a as unknown as { cellLightStore: CellLightStore }).cellLightStore);
  const mut = a as unknown as { lib: ModelLib; cellLib: CellLib; cellLoader: CellLoader; loader: WorldLoader };
  mut.lib = lib; mut.cellLib = cellLib; mut.cellLoader = cl; mut.loader = loader;
  return { fake, a, w, lib, cellLib, cl };
}
type Rig = ReturnType<typeof rig>;

/** The host's CellIdSet shape (ids, count, has). */
class Ids {
  ids = new Uint32Array(64);
  count = 0;
  set(v: number[]): this { this.count = v.length; v.forEach((x, i) => { this.ids[i] = x; }); return this; }
  has(id: number): boolean { for (let i = 0; i < this.count; i++) if (this.ids[i] === id) return true; return false; }
}
function cellFrame(mode: number, landscape: boolean, drawn: number[], pool: number[] = []): CellFrameInput & { drawn: Ids; pool: Ids } {
  return { mode, frameNo: 1, landscape, drawn: new Ids().set(drawn), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: new Ids().set(pool) };
}

function frameInput(cam: [number, number, number], frameNo = 1): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -cam[0], -cam[1], -cam[2], 1]);
  view[2] = 0; view[10] = -1; view[14] = cam[2];
  const f = 1 / Math.tan((60 * Math.PI) / 360), near = 0.5, far = 2000, asp = 1.5;
  const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 0.7, fog: null },
    degMul: 0, outputSrgb: true, frameNo,
  };
}
const CAM: [number, number, number] = [OX + 12, 2, OZ - 20];
const TARGET: DrawTarget = { framebuffer: null, width: 640, height: 480 };

/** The (pipeline, part) pairs of the first `n` opaque records. */
function opaqueRecords(r: Rig): Array<{ pipeline: number; part: number }> {
  const out: Array<{ pipeline: number; part: number }> = [];
  for (let i = 0; i < r.w.opaqueCount; i++) out.push({ pipeline: r.w.opaqueList[i * REC_INTS + REC_PIPELINE], part: r.w.opaqueList[i * REC_INTS + REC_PART] });
  return out;
}
function alphaRecords(r: Rig): Array<{ pipeline: number; part: number }> {
  const out: Array<{ pipeline: number; part: number }> = [];
  for (let i = 0; i < r.w.alphaCount; i++) out.push({ pipeline: r.w.alphaList[i * REC_INTS + REC_PIPELINE], part: r.w.alphaList[i * REC_INTS + REC_PART] });
  return out;
}
const partsOf = (r: Rig, cellId: number): Set<number> => new Set(r.w.cellOwnedParts(cellId));
const CELL_PIPES = new Set([PIPE_CELL, PIPE_CELL_CLIP]);

/** A part in the 24 m grid of the cells' block: the landscape, as far as this test needs one. */
function addOutdoorPart(r: Rig): number {
  const slot = r.w.ensureCellBlock(CELL_A);
  const rec = r.lib.objectFor(0x02000002, false)!;
  const i = r.w.addPart(slot, rec.parts[0].chain, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 20, 1, OZ + 20, 1]), OX + 20, 1, OZ + 20);
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
}

describe('acgl2 cell frame: which cells and which landscape draw, by mode', () => {
  it('no cell frame: the landscape alone (nothing of a loaded cell draws); a frame names exactly the cells to draw', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const out = addOutdoorPart(r);
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).every((x) => x.part === out)).toBe(true);
    expect(opaqueRecords(r).length).toBeGreaterThan(0);

    r.a.setCellFrame(cellFrame(0, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    const recs = opaqueRecords(r);
    const a = partsOf(r, CELL_A), b = partsOf(r, CELL_B);
    expect(recs.some((x) => x.part === out)).toBe(true);                                  // outdoors: the landscape too
    expect(recs.some((x) => a.has(x.part) && CELL_PIPES.has(x.pipeline))).toBe(true);      // A's parts, on the cell program
    expect(recs.some((x) => b.has(x.part) && CELL_PIPES.has(x.pipeline))).toBe(false);     // B is loaded but not drawn this frame
    expect(r.a.stats.cellsDrawn).toBe(1);

    r.a.setCellFrame(cellFrame(0, true, [CELL_A, CELL_B]));
    r.a.beginFrame(frameInput(CAM));
    const both = opaqueRecords(r);
    expect(both.some((x) => b.has(x.part) && CELL_PIPES.has(x.pipeline))).toBe(true);
    // The drawn set is honoured exactly: a cell the host does not name never draws, and an id the world never opened is ignored.
    r.a.setCellFrame(cellFrame(0, true, [CELL_C, 0xa9b49999]));
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).every((x) => x.part === out)).toBe(true);
  });

  it('every part of a drawn cell draws once even when a stab is in two drawn cells\' lists; a cell mesh draws on the cell program, never the mesh program', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    r.a.setCellFrame(cellFrame(2, false, [CELL_A, CELL_B]));
    r.a.beginFrame(frameInput(CAM));
    const recs = opaqueRecords(r);
    const perPart = new Map<number, number>();
    for (const x of recs) { if (x.pipeline === PIPE_PUNCH) continue; perPart.set(x.part, (perPart.get(x.part) ?? 0) + 1); expect(CELL_PIPES.has(x.pipeline)).toBe(true); }
    const mesh = r.w.cellOwnedParts(CELL_A).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    expect(perPart.has(mesh)).toBe(true);
    // Each part has as many records as its mesh has batches: here every part of this world has one surface and one batch.
    for (const [part, n] of perPart) expect(n, `part ${part}`).toBe(1);
    expect(r.w.stats.partsDrawn).toBe(perPart.size);
  });

  it('dungeon (mode 2): no landscape even when the frame says landscape, no punch; indoor view (mode 1): the landscape only when the frame says so', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const out = addOutdoorPart(r);
    r.a.setCellFrame(cellFrame(2, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).some((x) => x.part === out)).toBe(false);
    expect(opaqueRecords(r).some((x) => x.pipeline === PIPE_PUNCH)).toBe(false);
    expect(r.w.landscapeDraws).toBe(false);
    expect(opaqueRecords(r).length).toBeGreaterThan(0);

    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).some((x) => x.part === out)).toBe(true);
    expect(opaqueRecords(r).some((x) => x.pipeline === PIPE_PUNCH)).toBe(false); // the landscape was drawn before the clear: the doorway needs no punch

    r.a.setCellFrame(cellFrame(1, false, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).some((x) => x.part === out)).toBe(false);

    // Outdoors the doorway punch is drawn with the cell's mesh part.
    r.a.setCellFrame(cellFrame(0, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).some((x) => x.pipeline === PIPE_PUNCH)).toBe(true);
    // ...unless the landscape is hidden.
    r.a.setCellFrame(cellFrame(0, false, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(opaqueRecords(r).some((x) => x.pipeline === PIPE_PUNCH)).toBe(false);
    expect(opaqueRecords(r).some((x) => x.part === out)).toBe(false);
  });

  it('an outside-portal punch is side-gated per portal like the building punch: from the portal\'s enterable side it draws, from the back nothing is pushed', () => {
    // The doorway (polygon 20) is on the cell-local plane y = 0 with make_plane normal -y (AC), and CAM looks at it from AC y < the plane: the positive side. Flags bit 0x2 set
    // (portal_side 0) needs the positive side; clear (portal_side 1) the negative one; a cell source without flags punches from everywhere.
    const punchPushes = (flags: number | undefined, cam: [number, number, number]): number => {
      const cells = dungeon();
      const d = cells.get(CELL_A)!;
      cells.set(CELL_A, { ...d, source: { ...d.source, cellPortals: d.source.cellPortals.map((p) => (p.polygonId === 20 ? { ...p, flags } : p)) } });
      const r = rig(cells);
      r.cl.loadCell(CELL_A);
      r.a.setCellFrame(cellFrame(0, true, [CELL_A]));
      r.a.beginFrame(frameInput(cam));
      return opaqueRecords(r).filter((x) => x.pipeline === PIPE_PUNCH).length;
    };
    expect(punchPushes(2, CAM)).toBe(1); // positive side, portal_side 0: pushed
    expect(punchPushes(0, CAM)).toBe(0); // positive side, portal_side 1 (a back-facing portal): nothing
    expect(punchPushes(undefined, CAM)).toBe(1); // no flags: always
  });

  it('the horizon ring draws with the landscape, BEFORE the indoor view\'s depth clear (after it, through a door it would overdraw the nearer hills), and after the landscape outdoors', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    addOutdoorPart(r);
    const ring = r.a.horizon!;
    // One sector whose bounding sphere holds the camera, so the per-sector cull cannot hide it.
    ring.set(1, [-1e6, 0, -1e6, 1e6, 0, -1e6, 0, 0, 1e6], [0, 1, 0, 0, 1, 0, 0, 1, 0], [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], [0, 1, 2]);
    const seq = (f: CellFrameInput | null, active: boolean): Array<'draw' | 'clear'> => {
      ring.active = active;
      if (f) r.a.setCellFrame(f); else r.a.clearCellFrame();
      r.a.invalidateGlState();
      r.a.beginFrame(frameInput(CAM));
      const from = r.fake.log.length;
      r.a.drawOpaque(TARGET);
      return r.fake.since(from).filter((c) => c.name === 'drawElements' || c.name === 'clear').map((c) => (c.name === 'clear' ? 'clear' : 'draw'));
    };
    const base = seq(cellFrame(1, true, [CELL_A]), false);
    const withRing = seq(cellFrame(1, true, [CELL_A]), true);
    const at = base.indexOf('clear'), atRing = withRing.indexOf('clear');
    expect(at).toBeGreaterThan(0);
    expect(atRing).toBe(at + 1);                              // one more draw (the ring) before the clear
    expect(withRing.length - atRing).toBe(base.length - at);  // and exactly the same draws after it (the cells)
    expect(ring.stats.drawnTriangles).toBe(1);
    // Outdoors the ring is one more draw after the landscape, and nothing clears.
    const out0 = seq(null, false), out1 = seq(null, true);
    expect(out1.length).toBe(out0.length + 1);
    expect(out1).not.toContain('clear');
  });

  it('the indoor view runs the landscape, clears the depth buffer once, then runs the cells; the other modes never clear', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const out = addOutdoorPart(r);
    const draws = (from: number): Array<'draw' | 'clear'> => r.fake.since(from).filter((c) => c.name === 'drawElements' || c.name === 'clear').map((c) => (c.name === 'clear' ? 'clear' : 'draw'));
    const run = (f: CellFrameInput): Array<'draw' | 'clear'> => {
      r.a.setCellFrame(f);
      r.a.invalidateGlState();
      r.a.beginFrame(frameInput(CAM));
      const from = r.fake.log.length;
      r.a.drawOpaque(TARGET);
      return draws(from);
    };
    const indoor = run(cellFrame(1, true, [CELL_A]));
    expect(indoor.filter((x) => x === 'clear')).toHaveLength(1);
    const at = indoor.indexOf('clear');
    expect(at).toBeGreaterThan(0);                       // the landscape drew before it
    expect(indoor.length - at - 1).toBeGreaterThan(0);   // and the cells after it
    // The split is where the records say: the landscape part is before it, the cell parts after.
    const recs = opaqueRecords(r);
    const split = r.w.opaqueSplit;
    expect(recs.slice(0, split).some((x) => x.part === out)).toBe(true);
    expect(recs.slice(0, split).every((x) => !CELL_PIPES.has(x.pipeline))).toBe(true);
    expect(recs.slice(split).every((x) => CELL_PIPES.has(x.pipeline))).toBe(true);
    for (const f of [cellFrame(0, true, [CELL_A]), cellFrame(2, false, [CELL_A]), cellFrame(1, false, [CELL_A])]) expect(run(f)).not.toContain('clear');
    r.a.clearCellFrame();
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.cellFrameActive).toBe(false);
    expect(opaqueRecords(r).every((x) => x.part === out)).toBe(true);
  });

  it('particles in the indoor view: a land-cell emitter draws with the landscape (opaque AND alpha records, before the depth clear), an env-cell emitter after the cells; outdoors nothing clears', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    addOutdoorPart(r);
    const info = {
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 2, initialParticles: 2, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: 0x02000002, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo;
    const fading = { ...info, startTrans: 0.5, finalTrans: 0.5 } as unknown as ParticleEmitterInfo; // a fading emitter draws through the blended pipeline: the alpha list
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles | null }).particles = p;
    const at = (x: number, z: number): Float64Array => new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 2, z, 1]);
    const zero = { x: 0, y: 0, z: 0 };
    // four emitters of two instances each, in start order: instance runs at 0, 72, 144 and 216 bytes (36 B per instance)
    expect(p.start(info, { matrix: at(OX + 12, OZ - 12) }, -1, zero, { inLandCell: true })).toBeGreaterThan(0);
    expect(p.start(info, { matrix: at(OX + 13, OZ - 12) }, -1, zero, { inLandCell: false })).toBeGreaterThan(0);
    expect(p.start(fading, { matrix: at(OX + 12, OZ - 11) }, -1, zero, { inLandCell: true })).toBeGreaterThan(0);
    expect(p.start(fading, { matrix: at(OX + 13, OZ - 11) }, -1, zero, { inLandCell: false })).toBeGreaterThan(0);
    // Each instanced draw is named by the byte offset of its instance run (location 4, set just before it). The WHICH matters, not only the count.
    const seq = (f: CellFrameInput): { opaque: string[]; alpha: string[] } => {
      r.a.setCellFrame(f);
      r.a.invalidateGlState();
      r.a.beginFrame(frameInput(CAM));
      const names = (from: number): string[] => {
        const out: string[] = [];
        let off = -1;
        for (const c of r.fake.since(from)) {
          if (c.name === 'vertexAttribPointer' && c.args[0] === 4) off = c.args[5] as number;
          else if (c.name === 'drawElementsInstanced') out.push(`inst@${off}`);
          else if (c.name === 'drawElements' || c.name === 'clear') out.push(c.name);
        }
        return out;
      };
      const f0 = r.fake.log.length;
      r.a.drawOpaque(TARGET);
      const opaque = names(f0);
      const f1 = r.fake.log.length;
      r.a.drawAlpha(TARGET);
      return { opaque, alpha: names(f1) };
    };
    const indoor = seq(cellFrame(1, true, [CELL_A]));
    expect(p.recordCount(0)).toBe(2); // one opaque record per plain emitter
    expect(p.recordCount(1)).toBe(2); // one alpha record per fading emitter
    const clear = indoor.opaque.indexOf('clear');
    expect(clear).toBeGreaterThan(0);
    expect(indoor.opaque.slice(0, clear).filter((n) => n.startsWith('inst'))).toEqual(['inst@0', 'inst@144']); // the land-cell emitters, opaque then alpha, with the landscape
    expect(indoor.opaque.slice(clear + 1).filter((n) => n.startsWith('inst'))).toEqual(['inst@72']); // the env-cell emitter, after the cells
    expect(indoor.opaque[indoor.opaque.length - 1]).toBe('inst@72');
    expect(indoor.alpha.filter((n) => n.startsWith('inst'))).toEqual(['inst@216']); // drawAlpha: only the env-cell emitter's alpha record is left
    const outdoors = seq(cellFrame(0, true, [CELL_A]));
    expect(outdoors.opaque).not.toContain('clear');
    expect(outdoors.opaque.filter((n) => n.startsWith('inst'))).toEqual(['inst@0', 'inst@72']);
    expect(outdoors.alpha.filter((n) => n.startsWith('inst')).sort()).toEqual(['inst@144', 'inst@216']); // no split: both in drawAlpha
  });

  it('the indoor view flushes the LANDSCAPE alpha before the depth clear (FlushAlphaList(0.0) in PView::DrawCells), the cells\' alpha after it, land-cell particles merged into the first by distance', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const out = addOutdoorPart(r);
    // an OPAQUE landscape part too (the lamp model: its own chain), so the opaque list has a landscape side and the indoor view splits at all
    const slot = r.w.ensureCellBlock(CELL_A);
    const lampRec = r.lib.objectFor(LAMP_ID, false)!;
    expect(r.w.addPart(slot, lampRec.parts[0].chain, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 10, 1, OZ + 10, 1]), OX + 10, 1, OZ + 10)).toBeGreaterThanOrEqual(0);
    // the landscape cube part (and the cube statics of cell A, which share its chain) draw on the blended pipeline: alpha entries
    const chain = r.lib.chains[r.lib.objectFor(0x02000002, false)!.parts[0].chain];
    const row = r.lib.meshes[chain.levelMesh[0]].batchStart;
    r.lib.batches.pipeline[row] = PIPE_MESH_ALPHA;
    const info = {
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0.5, finalTrans: 0.5, transRand: 0, isParentLocal: 0, hwGfxObjId: 0x02000002, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo;
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles | null }).particles = p;
    const at = (x: number, z: number): Float64Array => new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 2, z, 1]);
    const zero = { x: 0, y: 0, z: 0 };
    // both land-cell emitters. The landscape part is 40.8 m from the camera: the first emitter (run at byte 0) is 45 m away, farther, the second (run at 36) 8 m, nearer.
    expect(p.start(info, { matrix: at(OX + 12, OZ + 25) }, -1, zero, { inLandCell: true })).toBeGreaterThan(0);
    expect(p.start(info, { matrix: at(OX + 12, OZ - 12) }, -1, zero, { inLandCell: true })).toBeGreaterThan(0);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const alpha = alphaRecords(r);
    const split = r.w.alphaSplit;
    expect(alpha.slice(0, split).length).toBeGreaterThan(0);
    expect(alpha.slice(0, split).every((x) => x.part === out)).toBe(true); // the landscape's entries
    expect(alpha.slice(split).length).toBeGreaterThan(0);
    expect(alpha.slice(split).every((x) => x.part !== out)).toBe(true);   // the cell's own statics
    const names = (from: number): string[] => {
      const o: string[] = [];
      let off = -1;
      for (const c of r.fake.since(from)) {
        if (c.name === 'vertexAttribPointer' && c.args[0] === 4) off = c.args[5] as number;
        else if (c.name === 'drawElementsInstanced') o.push(`inst@${off}`);
        else if (c.name === 'drawElements' || c.name === 'clear') o.push(c.name);
      }
      return o;
    };
    const f0 = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const opaque = names(f0);
    const f1 = r.fake.log.length;
    r.a.drawAlpha(TARGET);
    const late = names(f1);
    const clear = opaque.indexOf('clear');
    expect(clear).toBeGreaterThan(0);
    // before the clear: the farther emitter (instance run at byte 0, one 36 B instance each), the landscape's alpha draw(s), the nearer emitter (36)
    expect(opaque.slice(opaque.indexOf('inst@0'), clear)).toEqual(['inst@0', ...alpha.slice(0, split).map(() => 'drawElements'), 'inst@36']);
    expect(opaque.slice(clear + 1).some((n) => n.startsWith('inst'))).toBe(false);
    // drawAlpha runs only the cells' entries: no particle (both emitters went in before the clear), one draw per record or fewer when coalesced
    expect(late.some((n) => n.startsWith('inst'))).toBe(false);
    expect(late.filter((n) => n === 'drawElements').length).toBeGreaterThan(0);
    expect(late.filter((n) => n === 'drawElements').length).toBeLessThanOrEqual(alpha.length - split);
    // without the split (outdoors) the whole alpha list is drawAlpha's, as before
    r.a.setCellFrame(cellFrame(0, true, [CELL_A]));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const f2 = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    expect(names(f2)).not.toContain('clear');
    const f3 = r.fake.log.length;
    r.a.drawAlpha(TARGET);
    expect(names(f3).filter((n) => n.startsWith('inst'))).toEqual(['inst@0', 'inst@36']);
  });

  it('particles on the split path with more than 256 records (the record arrays grew): each land-cell record draws before the clear and each env-cell record after, once', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    addOutdoorPart(r);
    const info = {
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: 0x02000002, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo;
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles | null }).particles = p;
    const zero = { x: 0, y: 0, z: 0 };
    for (let k = 0; k < 300; k++) {
      const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 12 + k * 0.01, 2, OZ - 12, 1]);
      expect(p.start(info, { matrix: m }, -1, zero, { inLandCell: k % 3 !== 0 })).toBeGreaterThan(0); // emitter k: land unless k % 3 === 0; its instance run sits at k * 36 bytes
    }
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    expect(p.recordCount(0)).toBe(300);
    const f0 = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const before: number[] = [], after: number[] = [];
    let seenClear = false, off = -1;
    for (const c of r.fake.since(f0)) {
      if (c.name === 'clear') seenClear = true;
      else if (c.name === 'vertexAttribPointer' && c.args[0] === 4) off = c.args[5] as number;
      else if (c.name === 'drawElementsInstanced') (seenClear ? after : before).push(off / 36);
    }
    expect(seenClear).toBe(true);
    const land = Array.from({ length: 300 }, (_, k) => k).filter((k) => k % 3 !== 0);
    const env = Array.from({ length: 300 }, (_, k) => k).filter((k) => k % 3 === 0);
    expect(before.slice().sort((a, b) => a - b)).toEqual(land); // 200 land-cell emitters, each once, with the landscape
    expect(after.slice().sort((a, b) => a - b)).toEqual(env); // 100 env-cell emitters, each once, after the cells
  });

  it('particles on an env-cell part: removing the cell and reusing its part row stops the emitter (removeCell bumps the part generation)', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const w = r.w;
    let row = -1;
    for (let i = w.dynCap; i < w.partLimit; i++) if (w.alive[i] === 1 && (w.flags[i] & PART_CELL) !== 0) { row = i; break; }
    expect(row).toBeGreaterThanOrEqual(0);
    const info = {
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: 0x02000002, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo;
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    const h = p.start(info, { staticPart: row }, -1, { x: 0, y: 0, z: 0 });
    expect(h).toBeGreaterThan(0);
    p.update(0.05);
    expect(p.emitterOf(h)!.sim.parentGone).toBe(false);
    r.cl.unloadCell(CELL_A);
    // the freed row is reused by a later part (a free row is popped last in, first out): keep adding until it comes back
    let reused = false;
    for (let k = 0; k < 40 && !reused; k++) reused = addOutdoorPart(r) === row;
    expect(reused).toBe(true); // `alive` is 1 again for that row: only the generation tells the parts apart
    expect(w.alive[row]).toBe(1);
    p.update(0.05);
    expect(p.emitterOf(h)!.sim.parentGone).toBe(true);
  });

  it('setCellFrame copies the ids: the host reuses its sets, and a later mutation of them changes nothing already handed over', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const f = cellFrame(2, false, [CELL_A]);
    r.a.setCellFrame(f);
    f.drawn.set([CELL_B]); // the host refilled its set for the next frame
    r.a.beginFrame(frameInput(CAM));
    const a = partsOf(r, CELL_A);
    expect(opaqueRecords(r).some((x) => a.has(x.part))).toBe(true);
    expect(r.a.cellFrameRecord).toMatchObject({ mode: 2, landscape: false, drawn: 1 });
  });
});

describe('acgl2 cell frame: pipeline mapping', () => {
  it('every surface pipeline maps to the cell pipeline of the same blend; a pipeline with no cell variant maps to itself', () => {
    expect(CELL_PIPELINE_OF[PIPE_MESH_OPAQUE]).toBe(PIPE_CELL);
    expect(CELL_PIPELINE_OF[PIPE_MESH_CLIP]).toBe(PIPE_CELL_CLIP);
    expect(CELL_PIPELINE_OF[PIPE_MESH_ALPHA]).toBe(PIPE_CELL_ALPHA);
    expect(CELL_PIPELINE_OF[PIPE_MESH_ALPHA_ADD]).toBe(PIPE_CELL_ALPHA_ADD);
    expect(CELL_PIPELINE_OF[PIPE_MESH_ADD_ONE]).toBe(PIPE_CELL_ADD_ONE);
    expect(CELL_PIPELINE_OF[PIPE_MESH_INVALPHA]).toBe(PIPE_CELL_INVALPHA);
    expect(CELL_PIPELINE_OF[PIPE_MESH_INVALPHA_ADD]).toBe(PIPE_CELL_INVALPHA_ADD);
    expect(CELL_PIPELINE_OF[PIPE_LAND]).toBe(PIPE_LAND);
    expect(CELL_PIPELINE_OF[PIPE_PUNCH]).toBe(PIPE_PUNCH);
    expect(CELL_PIPELINE_OF.length).toBe(PIPELINE_COUNT);
  });

  it('each cell variant is the mesh pipeline of its blend with the cell program (same depth, cull, mask, blend, pass)', () => {
    const a = new Acgl2({ gl: createFakeGl().gl });
    const t = a.standardPipelines()!;
    for (const mp of [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD]) {
      const cp = t[CELL_PIPELINE_OF[mp]];
      const { program: p0, programMulti: m0, ...mesh } = t[mp];
      const { program, programMulti, ...cell } = cp;
      expect(cell, `pipeline ${mp}`).toEqual(mesh);
      expect(program.name).toBe('cell');
      expect(p0.name).toBe('mesh');
      void m0; void programMulti;
    }
    expect(t[PIPE_CELL_CLIP].pass).toBe(1);
    expect(t[PIPE_CELL_ALPHA].pass).toBe(2);
    expect(t[PIPE_CELL_ALPHA].depthWrite).toBe(false);
  });

  it('a cell batch row on a clip / alpha surface pipeline is drawn on the matching cell pipeline, in the opaque or the alpha list', () => {
    const r = rig();
    r.cl.loadCell(CELL_B);
    const mesh = r.cellLib.get(CELL_B)!.mesh;
    const m = r.lib.meshes[mesh];
    expect(m.batchEnd - m.batchStart).toBe(1);
    const table = r.lib.batches;
    const cases: Array<[number, number, 'opaque' | 'alpha']> = [
      [PIPE_MESH_OPAQUE, PIPE_CELL, 'opaque'], [PIPE_MESH_CLIP, PIPE_CELL_CLIP, 'opaque'], [PIPE_MESH_ALPHA, PIPE_CELL_ALPHA, 'alpha'], [PIPE_MESH_ALPHA_ADD, PIPE_CELL_ALPHA_ADD, 'alpha'],
      [PIPE_MESH_ADD_ONE, PIPE_CELL_ADD_ONE, 'alpha'], [PIPE_MESH_INVALPHA, PIPE_CELL_INVALPHA, 'alpha'], [PIPE_MESH_INVALPHA_ADD, PIPE_CELL_INVALPHA_ADD, 'alpha'],
    ];
    const meshPart = r.w.cellOwnedParts(CELL_B).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    for (const [surface, want, list] of cases) {
      table.pipeline[m.batchStart] = surface;
      r.a.setCellFrame(cellFrame(2, false, [CELL_B]));
      r.a.beginFrame(frameInput(CAM));
      const mine = (list === 'opaque' ? opaqueRecords(r) : alphaRecords(r)).filter((x) => x.part === meshPart);
      expect(mine.map((x) => x.pipeline), `surface pipeline ${surface}`).toEqual([want]);
      const other = (list === 'opaque' ? alphaRecords(r) : opaqueRecords(r)).filter((x) => x.part === meshPart);
      expect(other).toEqual([]);
    }
  });
});

describe('acgl2 cell frame: lighting', () => {
  it('a sealed dungeon takes the 0.2 white ambient from the Frame block, whatever the host passed; the other modes keep the host\'s', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const frameBuf = (): Float32Array => {
      const bytes = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!;
      return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
    };
    r.a.setCellFrame(cellFrame(2, false, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    // Frame.ambient is floats 24..27 (gl/Ubo.ts): rgb = 0.2, w = the object scale 1.
    expect(Array.from(frameBuf().subarray(24, 28)).map((v) => Math.round(v * 1e4) / 1e4)).toEqual([0.2, 0.2, 0.2, 1]);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(Array.from(frameBuf().subarray(24, 28)).map((v) => Math.round(v * 1e4) / 1e4)).toEqual([0.3, 0.3, 0.3, 0.7]);
  });

  it('the ambient the cell program ADDS to a wall is what retail adds: the host ambient times the object scale outdoors and in a SeenOutside cell, the sealed white 0.2 underground', () => {
    // Retail has one render ambient besides the landscape's own per-vertex lighting: Render::world_lights.ambient_color, written by SmartBox::SetWorldAmbientLight @ 004530a0 with
    // ambient_color * (|sunlight| * 0.2 + ambient_level) (LScape::set_landscape_lighting @ 005054d0), applied to env-cell geometry and to the objects in them alike. The host's
    // `ambient` is the LANDSCAPE value (colour * level) and `objectAmbientScale` = (level + 0.2 |sun|) / level, so the wall takes ambient * scale. Evaluated through the SHIPPED
    // GLSL helper (cellAmbient, the one function cellLight takes its ambient from) fed the Frame floats the uniform buffer actually holds, not the packer's input.
    const r = rig();
    r.cl.loadCell(CELL_A);
    const frameBuf = (): Float32Array => {
      const bytes = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!;
      return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
    };
    const wallAmbient = (): number[] => {
      const u = Array.from(frameBuf().subarray(24, 28));
      return (glslFunction(GLSL_CELL_AMBIENT, { names: { u_ambient: u } })() as number[]).map((v) => Math.round(v * 1e5) / 1e5);
    };
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM)); // host: ambient 0.3, object scale 0.7
    expect(wallAmbient()).toEqual([0.21, 0.21, 0.21]);
    r.a.setCellFrame(cellFrame(0, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(wallAmbient()).toEqual([0.21, 0.21, 0.21]);
    r.a.setCellFrame(cellFrame(2, false, [CELL_A]));
    r.a.beginFrame(frameInput(CAM)); // sealed: the dungeon ambient, scale 1, whatever the host passed
    expect(wallAmbient()).toEqual([0.2, 0.2, 0.2]);
    // The Holtburg inn at noon, read live off the three.js env-cell program (tools/acgl2-live-lightdump.ts, 2026-12-12): ambientLightColor (0.31569, 0.31569, 0.35) times
    // acAmbientScale 1.43866 = (0.454, 0.454, 0.504), the value retail adds to a wall there.
    const noon = frameInput(CAM);
    noon.env.ambient = new Float32Array([0.31568626, 0.31568626, 0.35]);
    noon.env.objectAmbientScale = 1.4386555;
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.beginFrame(noon);
    const got = Array.from(frameBuf().subarray(24, 28));
    const wall = (glslFunction(GLSL_CELL_AMBIENT, { names: { u_ambient: got } })() as number[]);
    expect(wall[0]).toBeCloseTo(0.454, 3);
    expect(wall[2]).toBeCloseTo(0.504, 3);
  });

  it('the pooled static lights come from the cells in the pool (nearest first, capped), and a stab of a drawn cell is lit as an OBJECT by its cell\'s nearest lights', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    r.a.setCellFrame(cellFrame(2, false, [CELL_A, CELL_B], [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    // One lamp in A: AC (12, 12, 1) + the light's offset (0, 0, 1) = AC (12, 12, 2) = render (OX + 12, 2, OZ + 12).
    expect(r.a.staticLights.count).toBe(1);
    expect(Array.from(r.a.staticLights.data.subarray(0, 8))).toEqual([OX + 12, 2, OZ + 12, 1, 1, 1, 1, 10]);
    expect(r.a.lightTable.lightCount).toBe(1);
    expect(r.a.lightTable.setsInUse).toBe(1); // A and B pick the same lights (A's lamp): they share ONE set
    const sh = r.a.parts!.tex.shadow;
    for (const id of [CELL_A, CELL_B]) {
      for (const i of r.w.cellOwnedParts(id)) {
        const v = sh[i * 16 + 13];
        if (r.w.flags[i] & PART_CELL_MESH) expect(v, 'the cell geometry keeps its own light set (none)').toBe(-1);
        else { expect(v, `stab ${i} of ${id.toString(16)}`).toBeGreaterThanOrEqual(LIGHT_SET_OBJECT_BASE); expect(v).toBeLessThan(LIGHT_SET_OBJECT_BASE + 192); }
      }
    }
    // A pool without the cell holds no light: the cell's lamp is not in it.
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], [CELL_B]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.staticLights.count).toBe(0);
  });

  it('OUTDOORS (mode 0) the pool still lights: a building cell in the pool bakes its lamp in, an empty pool bakes none (BUG.light-threshold: the outdoor pool used to be empty)', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    r.a.setCellFrame(cellFrame(0, true, [CELL_A], []));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.cellFrameRecord!.mode).toBe(0);
    expect(r.a.staticLights.count, 'no pool: no static light').toBe(0);
    r.a.setCellFrame(cellFrame(0, true, [CELL_A], [CELL_A]));
    r.a.beginFrame(frameInput(CAM, 2));
    expect(r.a.staticLights.count, 'the drawn building cell in the pool: its lamp').toBe(1);
    expect(Array.from(r.a.staticLights.data.subarray(0, 8))).toEqual([OX + 12, 2, OZ + 12, 1, 1, 1, 1, 10]);
  });

  it('the nearest-N static lights are ranked from the PLAYER, not the camera (Render::insert_light ranks by player_pos): a third-person boom puts the eye nearer the other lamp', () => {
    const cells = dungeon();
    cells.set(CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: LAMP_ID, frame: frameAt(16, 12, 1) }]));
    const r = rig(cells);
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const lampA = OX + 12, lampB = OX + 16; // render x of the two lamps (both at y 2, z OZ + 12)
    const eye: [number, number, number] = [lampA - 1, 2, OZ + 12];   // the boom: the eye is next to lamp A
    r.a.setCellFrame(cellFrame(0, true, [CELL_A, CELL_B], [CELL_A, CELL_B]));
    r.a.beginFrame(frameInput(eye, 1));                              // the first frame sets the cap from degMul; then the cap is cut to one lamp
    expect(r.a.staticLights.count).toBe(2);
    (r.a as unknown as { maxStatic: number }).maxStatic = 1;
    const kept = (frameNo: number): number => { r.a.beginFrame(frameInput(eye, frameNo)); expect(r.a.staticLights.count).toBe(1); return r.a.staticLights.data[0]; };
    // No player pose yet: the eye stands in for the player, so the lamp next to the eye wins.
    expect(kept(2)).toBe(lampA);
    // The player stands by lamp B (the viewer light's pose is the player 2 m up, handed over even when the light is OFF, as outdoors): the same eye, the other lamp.
    r.a.setViewerLight(false, lampB + 1, 2 + 2, OZ + 12, 1, 1, 1, 2.25, 10);
    expect(kept(3)).toBe(lampB);
    // Clearing the cell frame forgets the pose.
    r.a.clearCellFrame();
    r.a.setCellFrame(cellFrame(0, true, [CELL_A, CELL_B], [CELL_A, CELL_B]));
    expect(kept(4)).toBe(lampA);
  });

  it('the viewer light (retail SmartBox::viewer_light) is one DYNAMIC light: the drawn cells\' geometry reads a set of it alone, every stab set carries it; off, the geometry keeps no set', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const sh = r.a.parts!.tex.shadow;
    const t = r.a.lightTable;
    const f32 = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
    const i32 = new Int32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
    const setOf = (s: number): number[] => Array.from(i32.subarray((LIGHT_SETS_OFFSET + s * LIGHT_SET_BYTES) >> 2, ((LIGHT_SETS_OFFSET + s * LIGHT_SET_BYTES) >> 2) + LIGHT_SET_SIZE)).filter((x) => x >= 0);
    const meshOf = (id: number): number => r.w.cellOwnedParts(id).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    // On: the pooled lamp of A is light 0, the viewer light 1.
    r.a.setCellFrame(cellFrame(2, false, [CELL_A, CELL_B], [CELL_A]));
    r.a.setViewerLight(true, OX + 11, 1.5, OZ + 11, 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frameInput(CAM));
    expect(t.lightCount).toBe(2);
    const o = (LIGHTS_OFFSET + 1 * LIGHT_BYTES) >> 2;
    // position (relative to the camera), range = falloff * 1.5, colour * intensity, w = 0 (dynamic)
    expect(f32[o + 3]).toBeCloseTo(15, 5);
    expect([f32[o + 4], f32[o + 5], f32[o + 6], f32[o + 7]]).toEqual([2.25, 2.25, 2.25, 0]);
    for (const id of [CELL_A, CELL_B]) {
      const mset = sh[meshOf(id) * 16 + 13];
      expect(mset, `the cell geometry of ${id.toString(16)} reads a set`).toBeGreaterThanOrEqual(0);
      expect(mset).toBeLessThan(LIGHT_SET_OBJECT_BASE - 64);
      expect(setOf(mset), 'the viewer light alone').toEqual([1]);
      for (const i of r.w.cellOwnedParts(id)) {
        if (r.w.flags[i] & PART_CELL_MESH) continue;
        const v = sh[i * 16 + 13] - LIGHT_SET_OBJECT_BASE;
        expect(setOf(v), `stab ${i}: the viewer light is in the set`).toContain(1);
      }
    }
    expect(setOf(sh[r.w.cellOwnedParts(CELL_A).find((i) => !(r.w.flags[i] & PART_CELL_MESH))! * 16 + 13] - LIGHT_SET_OBJECT_BASE)).toEqual([0, 1]); // A's lamp, then the viewer light
    // Off: nothing of it is left in the frame.
    r.a.setViewerLight(false, 0, 0, 0, 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frameInput(CAM));
    expect(t.lightCount).toBe(1);
    expect(sh[meshOf(CELL_A) * 16 + 13]).toBe(-1);
    // A viewer light with no pooled lamp at all still reaches the geometry and the stabs.
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], []));
    r.a.setViewerLight(true, OX + 11, 1.5, OZ + 11, 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frameInput(CAM));
    expect(t.lightCount).toBe(1);
    expect(setOf(sh[meshOf(CELL_A) * 16 + 13])).toEqual([0]);
  });

  it('250 drawn cells that pick the same lights share light sets: no set is dropped, and the cell geometry of the last cell still gets the viewer light set', () => {
    const cells = dungeon();
    const ids: number[] = [];
    for (let i = 0; i < 250; i++) {
      const id = 0xa9b40200 + i;
      ids.push(id);
      const o = { x: 20 + (i % 20) * 5, y: 20 + Math.floor(i / 20) * 5, z: 0 };
      cells.set(id, cellData(o, 0xffff, i < 4 ? [{ id: LAMP_ID, frame: frameAt(o.x + 2, o.y + 2, 1) }] : []));
    }
    const r = rig(cells);
    for (const id of ids) r.cl.loadCell(id);
    const frame = cellFrame(2, false, ids, ids);
    for (const set of [frame.drawn, frame.pool]) { set.ids = new Uint32Array(300); set.set(ids); }
    r.a.setCellFrame(frame);
    r.a.setViewerLight(true, OX + 50, 1.5, OZ + 50, 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.lightTable.stats.droppedSets).toBe(0);
    expect(r.a.stats.cellSetsDropped).toBe(0);
    expect(r.a.cellStats.cells).toBe(250);
    expect(r.a.stats.cellsDrawn).toBe(250);
    expect(r.a.lightTable.setsInUse).toBeLessThanOrEqual(8); // A3.4: per-PART sets join the per-cell fallback sets (the stabs of cells with a lamp pick a different set from the others); still a handful, not 250. The viewer set, and the few distinct (4 lamps + viewer) sets
    const sh = r.a.parts!.tex.shadow;
    // The geometry takes the dynamic lights that reach its box (owner decision 2026-12-15): the cell the viewer light stands in reads the viewer set, the last cell (about 40 m from
    // it, the light's range 15 m) reads none. Retail gave every cell the same viewer set; the shader would have lit no vertex of the far cell with it.
    const meshAt = (n: number): number => r.w.cellOwnedParts(ids[n]).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    expect(sh[meshAt(126) * 16 + 13], 'the cell at the viewer light (x 50, y 50) reads a set').toBeGreaterThanOrEqual(0);
    expect(sh[meshAt(249) * 16 + 13], 'the last cell is out of the light\'s reach: no set').toBe(-1);
  });

  it('the lights of an animated stab join the cell\'s pool (the stab itself is filed at its Resting frame in this rig: no static-animation layer)', () => {
    const cells = new Map<number, CellData>([[CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: ANIM_LAMP_ID, frame: frameAt(12, 12, 1) }])]]);
    const r = rig(cells);
    r.cl.loadCell(CELL_A);
    const stabs = r.cl.stabsOf(CELL_A)!;
    expect(stabs.filed).toEqual([0]);
    expect(stabs.unfiled).toEqual([]);
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.staticLights.count).toBe(1);
    expect(Array.from(r.a.staticLights.data.subarray(0, 8))).toEqual([OX + 12, 2, OZ + 12, 1, 1, 1, 1, 10]);
  });

  it('a pool count change rebakes the cell and the new colours reach the GPU vertex buffer; an unchanged count does not rebake', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const rec = r.cellLib.get(CELL_A)!;
    const meshRec = r.lib.meshes[rec.mesh].rec;
    const vb = (): Uint32Array => {
      const bytes = r.fake.bufferBytes(r.a.arena!.vertexBuffer)!;
      return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
    };
    // Vertex 0 of the floor: AC (10, 10, 0) = render (10, 0, 10) in the cell, 3.46 m from the lamp. Its colour word is the 9th of 9 words (36 B vertices).
    const word = (): number => vb()[meshRec.vertexBase * 9 + 8];
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], []));
    r.a.beginFrame(frameInput(CAM));
    r.a.drawOpaque(TARGET);
    const dark = word();
    expect(dark >>> 0).toBe(0xff000000); // baked against no light: black, alpha 255
    const rebakes0 = r.a.cellBake.stats.rebakes;
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.cellBake.stats.rebakes).toBe(rebakes0 + 1);
    r.a.drawOpaque(TARGET);
    const lit = word() >>> 0;
    expect(lit).not.toBe(0xff000000);
    expect(lit >>> 24).toBe(255);
    expect(lit & 0xff).toBeGreaterThan(0); // red channel
    // Same count next frame: no rebake, the colour stays.
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    r.a.drawOpaque(TARGET);
    expect(r.a.cellBake.stats.rebakes).toBe(rebakes0 + 1);
    expect(word() >>> 0).toBe(lit);
  });

  it('a pool that swaps one lamp for another at the SAME count relights the cell the new lamp stands in (owner playtest 2026-12-15: lit flames, dark walls)', () => {
    // Retail compares the pooled count alone; with every streamed cell feeding a pool that sits at its cap the count never moves, so a cell baked against the lamps near
    // ANOTHER cell kept black walls when the player arrived at it. D is loaded while the pool holds A's lamp, then becomes the pool: one lamp in, one lamp out.
    const D = 0xa9b40104;
    const cells = new Map<number, CellData>([
      [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0xffff, [{ id: LAMP_ID, frame: frameAt(12, 12, 1) }])],
      [D, cellData({ x: 100, y: 100, z: 0 }, 0xffff, [{ id: LAMP_ID, frame: frameAt(102, 102, 1) }])],
    ]);
    const r = rig(cells);
    r.cl.loadCell(CELL_A);
    r.a.setCellFrame(cellFrame(2, false, [CELL_A], [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.staticLights.count).toBe(1);
    r.cl.loadCell(D); // baked at load against the pool of the last frame: A's lamp, 130 m away
    const rec = r.lib.meshes[r.cellLib.get(D)!.mesh].rec;
    const word = (): number => { const bytes = r.fake.bufferBytes(r.a.arena!.vertexBuffer)!; return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2)[rec.vertexBase * 9 + 8] >>> 0; };
    r.a.setCellFrame(cellFrame(2, false, [D], [D]));
    r.a.beginFrame(frameInput(CAM));
    r.a.drawOpaque(TARGET);
    expect(r.a.staticLights.count).toBe(1);
    expect(Array.from(r.a.staticLights.data.subarray(0, 3))).toEqual([OX + 102, 2, OZ + 102]); // the pool now holds D's lamp
    expect(word()).not.toBe(0xff000000);
    expect(word() & 0xff).toBeGreaterThan(0);
    // The pool swaps back to A's lamp at the same count: D's lamp left, so D's walls go dark again (the colours follow the pool, not the first bake).
    r.a.setCellFrame(cellFrame(2, false, [D], [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    r.a.drawOpaque(TARGET);
    expect(word()).toBe(0xff000000);
  });

  it('a building of many cells is lit in ONE frame: every cell whose bake is at another pooled count is rebaked before the first draw, not 8 a frame; a cell loaded later is lit the frame it first draws', () => {
    const cells = new Map<number, CellData>();
    const ids: number[] = [];
    for (let i = 0; i < 20; i++) { const id = 0xa9b40101 + i; ids.push(id); cells.set(id, cellData({ x: 10 + (i % 5) * 4, y: 10 + Math.floor(i / 5) * 4, z: 0 }, 0xffff, i === 0 ? [{ id: LAMP_ID, frame: frameAt(12, 12, 1) }] : [])); }
    const late = 0xa9b40201;
    cells.set(late, cellData({ x: 60, y: 10, z: 0 }, 0xffff, []));
    const r = rig(cells);
    for (const id of ids) r.cl.loadCell(id);
    const bake = r.a.cellBake;
    expect(bake.stats.rebakes).toBe(0);
    r.a.setCellFrame(cellFrame(2, false, ids, ids));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.staticLights.count).toBe(1);
    expect(bake.stats.rebakes).toBe(20);             // all 20 in the first frame (the old throttle gave 8)
    r.a.beginFrame(frameInput(CAM));
    expect(bake.stats.rebakes).toBe(20);             // nothing more to do
    const rebakes = bake.stats.rebakes;
    r.cl.loadCell(late);                             // baked at load against the pool of the last frame: same count, so it is current
    r.a.setCellFrame(cellFrame(2, false, [...ids, late], [...ids, late]));
    r.a.beginFrame(frameInput(CAM));
    expect(bake.stats.rebakes).toBe(rebakes);
    // a pool change (the lamp's cell leaves the pool) rebakes every cell in that same frame
    r.a.setCellFrame(cellFrame(2, false, [...ids, late], [late]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.staticLights.count).toBe(0);
    expect(bake.stats.rebakes).toBe(rebakes + 21);
  });

  it('a pool change with 600 cells loaded and 20 drawn rebakes the 20 drawn this frame (unthrottled) and leaves the rest to the 8-a-frame update', () => {
    const cells = new Map<number, CellData>();
    const all: number[] = [];
    for (let i = 0; i < 600; i++) {
      const id = 0xa9b40101 + i; all.push(id);
      cells.set(id, cellData({ x: 10 + (i % 25) * 4, y: 10 + Math.floor(i / 25) * 4, z: 0 }, 0xffff, i === 0 ? [{ id: LAMP_ID, frame: frameAt(12, 12, 1) }] : []));
    }
    const r = rig(cells);
    for (const id of all) r.cl.loadCell(id);
    const drawn = all.slice(0, 20);
    const bake = r.a.cellBake;
    r.a.setCellFrame(cellFrame(2, false, drawn, []));
    r.a.beginFrame(frameInput(CAM));
    expect(bake.stats.rebakes).toBe(0);                      // nothing changed: every cell was baked at load against the empty pool
    const before = bake.stats.rebakes;
    r.a.setCellFrame(cellFrame(2, false, drawn, drawn));     // the lamp's cell joins the pool: count 0 -> 1
    r.a.beginFrame(frameInput(CAM));
    expect(r.a.staticLights.count).toBe(1);
    for (const id of drawn) expect(bake.isStale(id), `drawn ${id.toString(16)}`).toBe(false);
    const did = bake.stats.rebakes - before;
    expect(did).toBeGreaterThanOrEqual(20);                  // the 20 drawn, unthrottled ...
    expect(did).toBeLessThanOrEqual(20 + 8);                 // ... plus at most one throttled batch of the 580 others
    const stale = all.filter((id) => bake.isStale(id)).length;
    expect(stale).toBeGreaterThanOrEqual(580 - 8);           // the loaded-but-not-drawn cells wait for the update
    // they converge 8 a frame
    for (let f = 0; f < 80; f++) { r.a.setCellFrame(cellFrame(2, false, drawn, drawn)); r.a.beginFrame(frameInput(CAM)); }
    expect(all.filter((id) => bake.isStale(id)).length).toBe(0);
  }, 60_000);

  it('CellLightGather keeps the nearest `cap` lights to the camera, nearest first, from the cells named, and nothing from an unnamed cell', () => {
    const store = new CellLightStore();
    store.set(1, Float64Array.of(10, 0, 0, 1, 0, 0, 1, 5, 3, 0, 0, 0, 1, 0, 1, 5));
    store.set(2, Float64Array.of(1, 0, 0, 0, 0, 1, 1, 5, 50, 0, 0, 1, 1, 1, 1, 5));
    store.set(3, Float64Array.of(0.5, 0, 0, 1, 1, 0, 1, 5));
    const g = new CellLightGather(store);
    const pool = new StaticLightPool();
    expect(g.gather([1, 2], 2, [0, 0, 0], 3, pool)).toBe(3);
    expect(Array.from({ length: 3 }, (_, i) => pool.data[i * 8])).toEqual([1, 3, 10]); // nearest first; the far one (50) is the one dropped
    expect(pool.data[3]).toBe(0); expect(pool.data[5]).toBe(1); // light 0 of cell 2 carries its colour with it
    expect(g.gather([1, 2], 1, [0, 0, 0], 40, pool)).toBe(2);
    expect(g.gather([], 0, [0, 0, 0], 40, pool)).toBe(0);
    expect(pool.count).toBe(0);
    expect(g.gather([1, 3], 2, [0, 0, 0], 0, pool)).toBe(0);
  });
});

describe('acgl2 cell frame: per-frame cost', () => {
  it('a frame with cells drawn (set, beginFrame, drawOpaque, drawAlpha) allocates nothing once warm; a positive control proves the probe sees allocation', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    addOutdoorPart(r);
    const f = cellFrame(1, true, [CELL_A, CELL_B], [CELL_A, CELL_B]);
    const fi = frameInput(CAM);
    const once = (): void => { r.a.setCellFrame(f); r.a.beginFrame(fi); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };
    for (let i = 0; i < 6; i++) once(); // real fake-GL frames: uploads and first binds happen here
    r.fake.setQuiet(true); // the fake itself then allocates nothing per GL call
    try {
      const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
      const measure = (fn: () => void): number => { let d = -1; for (let k = 0; k < 6 && d < 0; k++) { const b = young(); fn(); d = young() - b; } return d; };
      for (let i = 0; i < 20_000; i++) once(); // JIT warm-up
      const frames = (n: number, extra?: () => void): void => { for (let i = 0; i < n; i++) { once(); if (extra) extra(); } };
      const delta = measure(() => frames(20_000));
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      let keep: unknown = null;
      const control = measure(() => frames(20_000, () => { keep = { a: r.w.opaqueCount, b: () => keep }; }));
      void keep;
      expect(control).toBeGreaterThan(500_000);
    } finally {
      r.fake.setQuiet(false);
    }
  }, 60_000);
});

describe('acgl2 census counters: env cells and their statics (WorldStats.envCellsDrawn / envStaticsDrawn)', () => {
  it('count the cells the frame names and the stabs the cell walk found in view; 0 with no cell frame (positive control) and in a frame that names none', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B); r.cl.loadCell(CELL_C);
    // Control: the cells are loaded but no cell frame is set, so nothing counts.
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.stats.envCellsDrawn).toBe(0);
    expect(r.w.stats.envStaticsDrawn).toBe(0);
    // Expected from the definitions: A holds a cube and a lamp (2 stabs), B holds a cube (1 stab).
    r.a.setCellFrame(cellFrame(2, false, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.stats.envCellsDrawn).toBe(1);
    expect(r.w.stats.envStaticsDrawn).toBe(2);
    expect(r.w.stats.blocksDrawn + r.w.stats.cellsWalked).toBe(0); // a dungeon view: the landscape counters stay 0, which is why these exist
    r.a.setCellFrame(cellFrame(2, false, [CELL_A, CELL_B]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.stats.envCellsDrawn).toBe(2);
    expect(r.w.stats.envStaticsDrawn).toBe(3);
    // C holds no stab: walked, but no static; a frame naming no cell drops back to 0 (reset per frame).
    r.a.setCellFrame(cellFrame(2, false, [CELL_C]));
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.stats.envCellsDrawn).toBe(1);
    expect(r.w.stats.envStaticsDrawn).toBe(0);
    r.a.setCellFrame(cellFrame(2, false, []));
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.stats.envCellsDrawn).toBe(0);
    expect(r.w.stats.envStaticsDrawn).toBe(0);
  });
});

describe('acgl2 outdoor doorway cull: World.cullCells asks the frame\'s judge per part of a held cell (the consumer of CellFrameInput.doorway)', () => {
  type Call = { fn: 'clipped' | 'sphere' | 'box'; block: number; cell: number; scope?: unknown; b: number[] };
  /** A judge that holds `held` cells, hides what `hide(call)` says, and records every question. */
  function judge(held: number[], hide: (c: Call) => boolean) {
    const calls: Call[] = [];
    return {
      calls,
      cellClipped(block: number, cell: number): boolean { calls.push({ fn: 'clipped', block, cell, b: [] }); return held.includes(((block << 16) | cell) >>> 0); },
      cullSphere(block: number, cell: number, scope: unknown, b: ArrayLike<number>): boolean { const c: Call = { fn: 'sphere', block, cell, scope, b: Array.from(b) }; calls.push(c); return hide(c); },
      cullBox(block: number, cell: number, corners: ArrayLike<number>): boolean { const c: Call = { fn: 'box', block, cell, b: Array.from(corners) }; calls.push(c); return hide(c); },
    };
  }
  const drawnParts = (r: Rig, cellId: number): number[] => {
    const own = partsOf(r, cellId);
    return opaqueRecords(r).filter((x) => own.has(x.part) && CELL_PIPES.has(x.pipeline)).map((x) => x.part);
  };
  const frame = (mode: number, landscape: boolean, drawn: number[], j: ReturnType<typeof judge> | null): CellFrameInput => ({ ...cellFrame(mode, landscape, drawn), doorway: j });

  it('outdoors, a held cell\'s parts are asked about by (block, cell) and scope: the structure by its box, a stab by its sphere with the furniture scope; a hide skips the part, a keep draws it', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const all = r.w.cellOwnedParts(CELL_A);
    const mesh = all.find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    const stabs = all.filter((i) => i !== mesh);
    expect(stabs.length).toBeGreaterThan(0);

    const keep = judge([CELL_A], () => false);
    r.a.setCellFrame(frame(0, true, [CELL_A], keep));
    r.a.beginFrame(frameInput(CAM));
    expect(drawnParts(r, CELL_A).sort()).toEqual(all.slice().sort());
    const asked = keep.calls.filter((c) => c.fn !== 'clipped');
    expect(asked.length).toBe(all.length);
    for (const c of asked) { expect(c.block).toBe(0xa9b4); expect(c.cell).toBe(0x0101); }
    expect(asked.filter((c) => c.fn === 'box').length + asked.filter((c) => c.fn === 'sphere' && c.scope === false).length).toBe(1); // the structure: its own room only
    for (const c of asked.filter((c) => c.fn === 'sphere' && c.scope !== false)) { expect(c.scope).toBe(true); expect(c.b.length).toBe(4); expect(c.b[3]).toBeGreaterThan(0); }
    expect(r.w.stats.doorwayTested).toBe(all.length);
    expect(r.w.stats.doorwayCulled).toBe(0);

    const hideStabs = judge([CELL_A], (c) => c.fn === 'sphere' && c.scope === true);
    r.a.setCellFrame(frame(0, true, [CELL_A], hideStabs));
    r.a.beginFrame(frameInput(CAM));
    expect(drawnParts(r, CELL_A)).toEqual([mesh]);
    expect(r.w.stats.doorwayCulled).toBe(stabs.length);

    const hideAll = judge([CELL_A], () => true);
    r.a.setCellFrame(frame(0, true, [CELL_A], hideAll));
    r.a.beginFrame(frameInput(CAM));
    expect(drawnParts(r, CELL_A)).toEqual([]);
    expect(opaqueRecords(r).some((x) => x.pipeline === PIPE_PUNCH)).toBe(true); // the doorway's own punch still draws: only the parts behind it are skipped
    expect(r.w.stats.doorwayCulled).toBe(all.length);
  });

  it('a cell the judge does not hold draws whole and none of its parts are asked about; only the held one is judged', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const j = judge([CELL_A], () => true);
    r.a.setCellFrame(frame(0, true, [CELL_A, CELL_B], j));
    r.a.beginFrame(frameInput(CAM));
    expect(drawnParts(r, CELL_A)).toEqual([]);
    expect(drawnParts(r, CELL_B).length).toBe(partsOf(r, CELL_B).size);
    expect(j.calls.filter((c) => c.fn !== 'clipped').every((c) => c.cell === 0x0101)).toBe(true);
    expect(j.calls.filter((c) => c.fn === 'clipped').map((c) => c.cell).sort()).toEqual([0x0101, 0x0102]);
  });

  it('only an outdoor frame with the landscape consults the judge: an indoor view, a dungeon and a landscape-less frame draw every part and never ask', () => {
    for (const [mode, landscape] of [[1, true], [2, false], [0, false]] as const) {
      const r = rig();
      r.cl.loadCell(CELL_A);
      const j = judge([CELL_A], () => true);
      r.a.setCellFrame(frame(mode, landscape, [CELL_A], j));
      r.a.beginFrame(frameInput(CAM));
      expect(j.calls.length, `mode ${mode} landscape ${landscape}`).toBe(0);
      expect(drawnParts(r, CELL_A).length).toBe(partsOf(r, CELL_A).size);
      expect(r.w.stats.doorwayTested).toBe(0);
    }
    // A frame that drops the judge, or the host detaching its feed, stops the asking at once.
    const r = rig();
    r.cl.loadCell(CELL_A);
    const j = judge([CELL_A], () => true);
    r.a.setCellFrame(frame(0, true, [CELL_A], j));
    r.a.beginFrame(frameInput(CAM));
    const n = j.calls.length;
    expect(n).toBeGreaterThan(0);
    r.a.setCellFrame(frame(0, true, [CELL_A], null));
    r.a.beginFrame(frameInput(CAM));
    expect(j.calls.length).toBe(n);
    expect(drawnParts(r, CELL_A).length).toBe(partsOf(r, CELL_A).size);
    r.a.setCellFrame(frame(0, true, [CELL_A], j));
    r.a.clearCellFrame();
    r.a.beginFrame(frameInput(CAM));
    expect(j.calls.length).toBe(n);
  });

  it('a server object\'s part (PART_DYNAMIC, filed in the cell by its pose) is judged with the \'gate\' scope, so its recorded cell lagging the mesh cannot hide it from a neighbouring room', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const rec = r.lib.objectFor(0x02000002, false)!;
    const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 12, 1, OZ + 12, 1]);
    const dyn = r.w.addCellPart(CELL_A, rec.parts[0].chain, m, OX + 12, 1, OZ + 12, PART_DYNAMIC);
    expect(dyn).toBeGreaterThanOrEqual(0);
    const j = judge([CELL_A], (c) => c.fn === 'sphere' && c.scope === 'gate');
    r.a.setCellFrame(frame(0, true, [CELL_A], j));
    r.a.beginFrame(frameInput(CAM));
    const scopes = j.calls.filter((c) => c.fn === 'sphere').map((c) => c.scope);
    expect(scopes.filter((x) => x === 'gate').length).toBe(1);
    expect(scopes.filter((x) => x === true).length).toBe(r.w.cellOwnedParts(CELL_A).length - 2); // the other stabs (furniture scope); the structure is the box or false
    expect(drawnParts(r, CELL_A)).not.toContain(dyn);
    expect(r.w.stats.doorwayCulled).toBe(1);
  });

  it('a stab filed in two drawn cells is skipped only in the cell that holds it: where the other cell does not, it still draws (either order of the drawn cells)', () => {
    for (const order of [[CELL_A, CELL_B], [CELL_B, CELL_A]]) {
      const r = rig();
      r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
      const rec = r.lib.objectFor(0x02000002, false)!;
      const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 14, 1, OZ + 12, 1]);
      const spilled = r.w.addCellPart(CELL_A, rec.parts[0].chain, m, OX + 14, 1, OZ + 12, 0, -1, [CELL_B]);
      expect(spilled).toBeGreaterThanOrEqual(0);
      const j = judge([CELL_A], () => true); // only A is held; every part of A is hidden there
      r.a.setCellFrame(frame(0, true, order, j));
      r.a.beginFrame(frameInput(CAM));
      expect(opaqueRecords(r).filter((x) => x.part === spilled).length, `order ${order.map((c) => c.toString(16))}`).toBe(1); // B draws it (B is not held)
      // With both cells held the part is skipped everywhere.
      const both = judge([CELL_A, CELL_B], () => true);
      r.a.setCellFrame(frame(0, true, order, both));
      r.a.beginFrame(frameInput(CAM));
      expect(opaqueRecords(r).filter((x) => x.part === spilled).length).toBe(0);
    }
  });

  it('the local player\'s own parts (PART_NO_DEGRADE) are never judged or skipped', () => {
    const r = rig();
    r.cl.loadCell(CELL_A);
    const all = r.w.cellOwnedParts(CELL_A);
    const stab = all.find((i) => !(r.w.flags[i] & PART_CELL_MESH))!;
    r.w.flags[stab] |= PART_NO_DEGRADE;
    const j = judge([CELL_A], () => true);
    r.a.setCellFrame(frame(0, true, [CELL_A], j));
    r.a.beginFrame(frameInput(CAM));
    expect(drawnParts(r, CELL_A)).toEqual([stab]);
    expect(r.w.stats.doorwayTested).toBe(all.length - 1);
  });

  it('a part marked doorExempt (what the local player holds: a held item is its own object and carries no PART_NO_DEGRADE) is never judged or skipped; without the mark the same part is culled', () => {
    for (const exempt of [true, false]) {
      const r = rig();
      r.cl.loadCell(CELL_A);
      const all = r.w.cellOwnedParts(CELL_A);
      const stab = all.find((i) => !(r.w.flags[i] & PART_CELL_MESH))!;
      expect(r.w.flags[stab] & PART_NO_DEGRADE).toBe(0);
      if (exempt) r.w.doorExempt[stab] = 1;
      const j = judge([CELL_A], () => true);
      r.a.setCellFrame(frame(0, true, [CELL_A], j));
      r.a.beginFrame(frameInput(CAM));
      expect(drawnParts(r, CELL_A), `exempt ${exempt}`).toEqual(exempt ? [stab] : []);
      expect(r.w.stats.doorwayTested).toBe(exempt ? all.length - 1 : all.length);
    }
  });

  it('INTEGRATION: the real DoorwayCull judge through World.cullCells: a stab in the doorway\'s screen rectangle draws, a far one is skipped, the structure keeps; the gate\'s cell is held and a cell without a gate is not asked', () => {
    const cells = new Map<number, CellData>([
      [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: 0x02000002, frame: frameAt(11, 11, 1) }, { id: 0x02000002, frame: frameAt(30, 11, 1) }])],
      [CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(30, 12, 1) }])],
    ]);
    const r = rig(cells);
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B);
    const fi = frameInput(CAM);
    const own = r.w.cellOwnedParts(CELL_A);
    const mesh = own.find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    const [near, far] = own.filter((i) => i !== mesh).sort((p, q) => r.w.cx[p] - r.w.cx[q]);
    // The doorway: a quad facing the camera around the near stab's sphere, in world (three) coordinates, as makeGatePunch would store it (two triangles).
    const cx = r.w.cx[near], cy = r.w.cy[near], cz = r.w.cz[near], h = 1.2;
    const quad = [cx - h, cy - h, cz, cx + h, cy - h, cz, cx + h, cy + h, cz, cx - h, cy - h, cz, cx + h, cy + h, cz, cx - h, cy + h, cz];
    const cull = new DoorwayCull();
    const cam = { view: fi.view, proj: fi.proj, cameraPos: fi.cameraPos } as CellCamera;
    const view = { e: new Float64Array(16), eye: { x: 0, y: 0, z: 0 } };
    cellFloodViewInto(cam, view);
    expect(cull.update(new Map([[0xa9b4, { gates: [{ cells: [0x0101], punch: { visible: true, tris: Float64Array.from(quad) }, punchComplete: true }] }]]), view, () => null, 1)).toBe(true);
    // Preconditions, from the projection itself: the near stab's sphere reaches the doorway's rectangle, the far one is nowhere near it.
    const rn: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 }, rf: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    expect(sphereNdcRect(view.e, cx, cy, cz, r.w.rad[near], rn)).toBe(true);
    expect(sphereNdcRect(view.e, r.w.cx[far], r.w.cy[far], r.w.cz[far], r.w.rad[far], rf)).toBe(true);
    expect(rf.x0).toBeGreaterThan(rn.x1 + 0.1);
    expect(cull.cellClipped(0xa9b4, 0x0101)).toBe(true);
    expect(cull.cellClipped(0xa9b4, 0x0102)).toBe(false);

    r.a.setCellFrame({ ...cellFrame(0, true, [CELL_A, CELL_B]), doorway: cull });
    r.a.beginFrame(fi);
    const drawn = drawnParts(r, CELL_A);
    expect(drawn).toContain(near);
    expect(drawn).toContain(mesh);
    expect(drawn).not.toContain(far);
    expect(r.w.stats.doorwayCulled).toBe(1);
    expect(r.w.stats.doorwayTested).toBe(own.length); // A's three parts only: B is not held, so none of its parts was asked
    expect(drawnParts(r, CELL_B).length).toBe(partsOf(r, CELL_B).size);
    // The same frame with the cull stood down (no judge) draws the far stab: the skip is the judge's.
    r.a.setCellFrame(cellFrame(0, true, [CELL_A, CELL_B]));
    r.a.beginFrame(fi);
    expect(drawnParts(r, CELL_A)).toContain(far);
  });
});

describe('BUG.outside-viewer-wall: the indoor view with the eye outside the viewer cells scissors each cell to its flood rectangle', () => {
  const BLOCK_KEY = (BX << 8) | BY;
  /** A mode-1 cell frame: A is the viewer's cell (full view), B was reached through a doorway (a small rectangle), C was not reached by the flood. `eyeIn`: the cell the eye is in (0 = none). */
  function indoorFrame(eyeIn: number, landscape = true, order = [CELL_A, CELL_B, CELL_C], rectVals = [-1, -1, 1, 1, -0.5, -0.25, 0.5, 0.25]): CellFrameInput {
    const rects = { ids: new Uint32Array([CELL_A, CELL_B]), vals: new Float64Array(rectVals), count: 2 };
    return {
      ...cellFrame(1, landscape, order), rects,
      indoor: { blockKey: BLOCK_KEY, viewerCell: 0x101, portalGraph: null, outsidePortals: null, cellAt: () => eyeIn },
    };
  }
  /** What the world's cell draws got: for each part drawn (by its u_draw upload), the scissor state at that moment (null = test off). */
  function scissorsPerPart(r: Rig): Map<number, number[] | null> {
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const out = new Map<number, number[] | null>();
    let on = false, box: number[] = [];
    const SCISSOR = r.fake.gl.SCISSOR_TEST;
    for (const c of r.fake.since(from)) {
      if (c.name === 'enable' && c.args[0] === SCISSOR) on = true;
      else if (c.name === 'disable' && c.args[0] === SCISSOR) on = false;
      else if (c.name === 'scissor') box = c.args as number[];
      else if (c.name === 'uniform2i') out.set(c.args[1] as number, on ? [...box] : null);
    }
    return out;
  }
  function setup(eyeIn: number, landscape = true, order = [CELL_A, CELL_B, CELL_C], rectVals?: number[]): Rig {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B); r.cl.loadCell(CELL_C);
    addOutdoorPart(r);
    r.a.setCellFrame(indoorFrame(eyeIn, landscape, order, rectVals));
    r.a.beginFrame(frameInput(CAM));
    return r;
  }

  it('eye in no cell: the viewer cell draws unclipped, a flooded cell inside its rectangle (a pixel margin), a cell the flood did not reach inside nothing', () => {
    const r = setup(0);
    expect(r.w.cellClipOn).toBe(true);
    const got = scissorsPerPart(r);
    const meshOf = (cell: number): number => r.w.cellOwnedParts(cell).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    // 640 x 480, NDC (-0.5, -0.25, 0.5, 0.25): x 159 .. 481, y 179 .. 301
    expect(got.get(meshOf(CELL_A))).toBeNull();
    expect(got.get(meshOf(CELL_B))).toEqual([159, 179, 322, 122]);
    expect(got.get(meshOf(CELL_C))).toEqual([0, 0, 0, 0]);
    expect(r.fake.gl.isEnabled(r.fake.gl.SCISSOR_TEST)).toBe(false); // the clip never leaks into the next pass
  });

  it('eye inside a cell, the landscape off, or an outdoor frame: no clip, no scissor call at all', () => {
    for (const r of [setup(CELL_A), setup(0, false)]) {
      expect(r.w.cellClipOn).toBe(false);
      const from = r.fake.log.length;
      r.a.drawOpaque(TARGET);
      expect(r.fake.since(from).some((c) => c.name === 'scissor')).toBe(false);
    }
    const r = rig();
    r.cl.loadCell(CELL_A);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A])); // a host frame with no indoor record: nothing is known about the eye
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.cellClipOn).toBe(false);
  });
});

describe('BUG.outside-viewer-wall: parts held by two cells, and env-cell particles', () => {
  const BLOCK_KEY = (BX << 8) | BY;
  const frameWith = (order: number[], rectVals: number[], ids: number[]): CellFrameInput => ({
    ...cellFrame(1, true, order),
    rects: { ids: new Uint32Array(ids), vals: new Float64Array(rectVals), count: ids.length },
    indoor: { blockKey: BLOCK_KEY, viewerCell: 0x101, portalGraph: null, outsidePortals: null, cellAt: () => 0 },
  });
  const scissorOfPart = (r: Rig, part: number): number[] | null => {
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    let on = false, box: number[] = [], got: number[] | null | undefined;
    for (const c of r.fake.since(from)) {
      if (c.name === 'enable' && c.args[0] === r.fake.gl.SCISSOR_TEST) on = true;
      else if (c.name === 'disable' && c.args[0] === r.fake.gl.SCISSOR_TEST) on = false;
      else if (c.name === 'scissor') box = c.args as number[];
      else if (c.name === 'uniform2i' && c.args[1] === part) got = on ? [...box] : null;
    }
    expect(got).not.toBeUndefined();
    return got!;
  };

  it('F1: a stab held by two flooded cells with different rectangles is clipped to their UNION, whichever cell is walked first', () => {
    // a stab OWNED by A and spilled into B (World.addCellPart's `extra`): A reaches it through the left half of the doorway, B through the right half
    const rv = [-0.5, -0.25, 0, 0.25, 0, -0.25, 0.5, 0.25];
    const boxes: Array<number[] | null> = [];
    for (const order of [[CELL_A, CELL_B, CELL_C], [CELL_B, CELL_A, CELL_C]]) {
      const r = rig();
      r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B); r.cl.loadCell(CELL_C);
      addOutdoorPart(r);
      const rec = r.lib.objectFor(0x02000002, false)!;
      const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 14, 1, OZ + 12, 1]);
      const spilled = r.w.addCellPart(CELL_A, rec.parts[0].chain, m, OX + 14, 1, OZ + 12, PART_CELL, -1, [CELL_B]);
      expect(spilled).toBeGreaterThanOrEqual(0);
      let inB = false;
      for (let n = r.w.cellListHead(CELL_B); n >= 0; n = r.w.nodeNextAt(n)) if (r.w.nodePartAt(n) === spilled) inB = true;
      expect(inB).toBe(true); // it really is in both lists
      r.a.setCellFrame(frameWith(order, rv, [CELL_A, CELL_B]));
      r.a.beginFrame(frameInput(CAM));
      boxes.push(scissorOfPart(r, spilled));
    }
    // the union of the two halves is the whole (-0.5 .. 0.5, -0.25 .. 0.25) rectangle: 640 x 480 -> x 159 .. 481, y 179 .. 301
    expect(boxes[0]).toEqual([159, 179, 322, 122]);
    expect(boxes[1]).toEqual(boxes[0]);
  });

  it('F3: env-cell particles draw inside the union of the flooded cells\' clip rectangles, land-cell ones unclipped; nothing is left scissored', () => {
    const r = rig();
    r.cl.loadCell(CELL_A); r.cl.loadCell(CELL_B); r.cl.loadCell(CELL_C);
    addOutdoorPart(r);
    const info = {
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 2, initialParticles: 2, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: 0x02000002, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo;
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles | null }).particles = p;
    const at = (x: number, z: number): Float64Array => new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 2, z, 1]);
    const zero = { x: 0, y: 0, z: 0 };
    expect(p.start(info, { matrix: at(OX + 12, OZ - 12) }, -1, zero, { inLandCell: true })).toBeGreaterThan(0);
    expect(p.start(info, { matrix: at(OX + 13, OZ - 12) }, -1, zero, { inLandCell: false })).toBeGreaterThan(0);
    r.a.setCellFrame(frameWith([CELL_A, CELL_B, CELL_C], [-0.5, -0.25, 0, 0.25, 0, -0.25, 0.5, 0.25], [CELL_A, CELL_B]));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    let on = false, box: number[] = [];
    const draws: Array<number[] | null> = []; // the scissor state of each instanced (particle) draw, in order: land emitter first (before the depth clear), env emitter after the cells
    for (const c of r.fake.since(from)) {
      if (c.name === 'enable' && c.args[0] === r.fake.gl.SCISSOR_TEST) on = true;
      else if (c.name === 'disable' && c.args[0] === r.fake.gl.SCISSOR_TEST) on = false;
      else if (c.name === 'scissor') box = c.args as number[];
      else if (c.name === 'drawElementsInstanced') draws.push(on ? [...box] : null);
    }
    expect(draws).toEqual([null, [159, 179, 322, 122]]);
    expect(r.fake.gl.isEnabled(r.fake.gl.SCISSOR_TEST)).toBe(false);
  });
});

describe('BUG.indoor-view-other-building-cells: an indoor frame draws only the viewer\'s own cells after the depth clear; every other building\'s cells draw with the landscape, depth-tested', () => {
  const BLOCK_KEY = (BX << 8) | BY;
  /** A cell of ANOTHER landblock (block 0xa9b5): a second building the viewer is not in. C is another building of the viewer's own block. */
  const CELL_D = 0xa9b50101;
  const VIEWER_CELLS = new Set([0x101, 0x102]);
  function world(): Rig {
    const cells = dungeon();
    cells.set(CELL_C, cellData({ x: 10, y: 30, z: 0 }, 0xffff, [{ id: 0x02000002, frame: frameAt(11, 31, 1) }])); // another building of the viewer's block, in front of the camera (its emitter is in view)
    cells.set(CELL_D, cellData({ x: 10, y: 10, z: 0 }, 0xffff, [{ id: 0x02000002, frame: frameAt(11, 11, 1) }]));
    const r = rig(cells);
    for (const id of [CELL_A, CELL_B, CELL_C, CELL_D]) expect(r.cl.loadCell(id)).toBe(true);
    addOutdoorPart(r);
    return r;
  }
  function indoorFrame(withViewerCells: boolean, mode = 1, eyeIn = CELL_A, drawn = [CELL_A, CELL_B, CELL_C, CELL_D], extra: { cells?: Set<number>; playerCell?: number } = {}): CellFrameInput {
    return {
      ...cellFrame(mode, true, drawn),
      indoor: { blockKey: BLOCK_KEY, viewerCell: 0x101, portalGraph: null, outsidePortals: null, cellAt: () => eyeIn, ...(withViewerCells ? { cells: extra.cells ?? VIEWER_CELLS } : {}), ...(extra.playerCell === undefined ? {} : { playerCell: extra.playerCell }) },
    };
  }
  /** The cell program's records on each side of the split, by owning cell. */
  function sides(r: Rig): { before: Record<string, number>; after: Record<string, number>; split: number; count: number } {
    const recs = opaqueRecords(r), split = r.w.opaqueSplit;
    const owner = new Map<number, string>();
    for (const [name, id] of [['A', CELL_A], ['B', CELL_B], ['C', CELL_C], ['D', CELL_D]] as const) for (const p of partsOf(r, id)) owner.set(p, name);
    const before: Record<string, number> = {}, after: Record<string, number> = {};
    recs.forEach((x, i) => {
      const o = owner.get(x.part);
      if (o === undefined || !CELL_PIPES.has(x.pipeline)) return;
      const side = i < split ? before : after;
      side[o] = (side[o] ?? 0) + 1;
    });
    return { before, after, split, count: recs.length };
  }

  it('viewer cells A and B draw after the split; another building\'s cells (C: same block, D: another block) draw before it, with the landscape', () => {
    const r = world();
    r.a.setCellFrame(indoorFrame(true));
    r.a.beginFrame(frameInput(CAM));
    const s = sides(r);
    expect(s.split).toBeGreaterThan(0);
    expect(s.split).toBeLessThan(s.count);
    expect(Object.keys(s.before).sort()).toEqual(['C', 'D']);
    expect(Object.keys(s.after).sort()).toEqual(['A', 'B']);
  });

  it('the draw order the executor receives: the other buildings\' cell parts are issued before the one depth clear, the viewer\'s after it', () => {
    const r = world();
    r.a.setCellFrame(indoorFrame(true));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const seq: Array<number | 'clear'> = [];
    for (const c of r.fake.since(from)) { if (c.name === 'clear') seq.push('clear'); else if (c.name === 'uniform2i') seq.push(c.args[1] as number); }
    expect(seq.filter((x) => x === 'clear')).toHaveLength(1);
    const at = seq.indexOf('clear');
    const drawnBefore = new Set(seq.slice(0, at)), drawnAfter = new Set(seq.slice(at + 1));
    const mesh = (cell: number): number => r.w.cellOwnedParts(cell).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
    expect(drawnBefore.has(mesh(CELL_C)) && drawnBefore.has(mesh(CELL_D))).toBe(true);
    expect(drawnAfter.has(mesh(CELL_A)) && drawnAfter.has(mesh(CELL_B))).toBe(true);
    expect(drawnAfter.has(mesh(CELL_C)) || drawnAfter.has(mesh(CELL_D))).toBe(false);
    expect(drawnBefore.has(mesh(CELL_A)) || drawnBefore.has(mesh(CELL_B))).toBe(false);
  });

  it('an indoor record without the viewer\'s cell set (a hand-built frame) keeps every cell after the split, as before; an outdoor frame never splits', () => {
    const r = world();
    r.a.setCellFrame(indoorFrame(false));
    r.a.beginFrame(frameInput(CAM));
    const s = sides(r);
    expect(Object.keys(s.before)).toEqual([]);
    expect(Object.keys(s.after).sort()).toEqual(['A', 'B', 'C', 'D']);
    r.a.setCellFrame(indoorFrame(true, 0));
    r.a.beginFrame(frameInput(CAM));
    const o = sides(r);
    expect(o.split).toBe(o.count); // no depth clear outdoors: nothing is split off
    expect(Object.keys(o.before).sort()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('the eye outside every cell (the doorway frame): the cell clip is unchanged, the other buildings\' cells stay clipped to nothing', () => {
    const r = world();
    r.a.setCellFrame(indoorFrame(true, 1, 0));
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.cellClipOn).toBe(true);
    const s = sides(r);
    expect(Object.keys(s.before).sort()).toEqual(['C', 'D']);
    expect(Object.keys(s.after).sort()).toEqual(['A', 'B']);
    // the clip groups the cull gave the parts: group 0 (the empty rectangle) for every part of the other buildings' cells; the viewer's cell A (no flood rectangle here) is not forced to 0 by this change
    const c = r.w.cellClip;
    for (const id of [CELL_C, CELL_D]) {
      const parts = r.w.cellOwnedParts(id);
      expect(parts.length).toBeGreaterThan(0);
      for (const i of parts) { expect(c.stamp[i]).toBe(c.now); expect(c.group[i]).toBe(0); }
    }
  });

  it('a frame whose drawn cells are all other buildings\': nothing is split off (opaqueSplit === opaqueCount) and the draw issues no depth clear', () => {
    const r = world();
    r.a.setCellFrame(indoorFrame(true, 1, CELL_A, [CELL_C, CELL_D]));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const s = sides(r);
    expect(Object.keys(s.before).sort()).toEqual(['C', 'D']);
    expect(Object.keys(s.after)).toEqual([]);
    expect(r.w.opaqueSplit).toBe(r.w.opaqueCount);
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    expect(r.fake.since(from).some((c) => c.name === 'clear')).toBe(false);
    expect(r.fake.since(from).some((c) => c.name === 'drawElements')).toBe(true);
  });

  it('the alpha list splits between the buildings: the other building\'s alpha entry is flushed with the landscape (before alphaSplit), the viewer cell\'s after it', () => {
    const r = world();
    // the cube model's surface draws on the blended pipeline: every cell's cube stab (A: viewer, D: another block) and the landscape cube become alpha entries
    const chain = r.lib.chains[r.lib.objectFor(0x02000002, false)!.parts[0].chain];
    r.lib.batches.pipeline[r.lib.meshes[chain.levelMesh[0]].batchStart] = PIPE_MESH_ALPHA;
    r.a.setCellFrame(indoorFrame(true));
    r.a.beginFrame(frameInput(CAM));
    const owner = new Map<number, string>();
    for (const [name, id] of [['A', CELL_A], ['B', CELL_B], ['C', CELL_C], ['D', CELL_D]] as const) for (const p of partsOf(r, id)) owner.set(p, name);
    const alpha = alphaRecords(r), split = r.w.alphaSplit;
    const before = alpha.slice(0, split).map((x) => owner.get(x.part)), after = alpha.slice(split).map((x) => owner.get(x.part));
    expect(before).toContain('D');
    expect(after).toContain('A');
    expect(before).not.toContain('A');
    expect(after).not.toContain('D');
  });

  it('the player\'s own cell is a viewer cell even when the camera cell\'s PVS does not hold it; without playerCell the same cell draws with the landscape', () => {
    const only102 = new Set([0x102]); // the camera is in B; A is the player's cell but not in B's PVS
    const withPlayer = world();
    withPlayer.a.setCellFrame(indoorFrame(true, 1, CELL_A, [CELL_A, CELL_B, CELL_C], { cells: only102, playerCell: CELL_A }));
    withPlayer.a.beginFrame(frameInput(CAM));
    const s = sides(withPlayer);
    expect(Object.keys(s.after).sort()).toEqual(['A', 'B']);
    expect(Object.keys(s.before)).toEqual(['C']);
    const without = world();
    without.a.setCellFrame(indoorFrame(true, 1, CELL_A, [CELL_A, CELL_B, CELL_C], { cells: only102 }));
    without.a.beginFrame(frameInput(CAM));
    const t = sides(without);
    expect(Object.keys(t.after)).toEqual(['B']);
    expect(Object.keys(t.before).sort()).toEqual(['A', 'C']);
  });

  /** An adopted world emitter (the production path: `WorldParticleAdopter` -> `Particles.adopt` + `setAdoptedDrawn`) standing in `owner`, two particles at a world point in front of the camera. */
  function adoptedEmitter(r: Rig, p: Particles, owner: number, x: number, drawn = true): { h: number; n: number } {
    const info = {
      emitterType: 1, particleType: 1, birthrate: 0.01, maxParticles: 2, initialParticles: 2, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: 0x02000002, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo;
    const sim = new ParticleEmitterSim(info as never, () => 0.5, { x: 0, y: 0, z: 0 });
    sim.setFrameOrigin(x, 2, OZ - 12);
    for (let k = 0; k < 6; k++) { sim.advance(0.05); sim.stepActive(); sim.updateOutputs(); }
    const h = p.adopt(info, sim, false);
    expect(h).toBeGreaterThan(0);
    expect(p.setAdoptedDrawn(h, drawn, false, owner)).toBe(true);
    return { h, n: sim.particles.length };
  }
  /** The names of the instanced draws and the depth clear of one `drawOpaque`: `inst@<byte offset of the run>` / `clear`. */
  function opaqueNames(r: Rig): string[] {
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const names: string[] = [];
    let off = -1;
    for (const c of r.fake.since(from)) {
      if (c.name === 'vertexAttribPointer' && c.args[0] === 4) off = c.args[5] as number;
      else if (c.name === 'drawElementsInstanced') names.push(`inst@${off}`);
      else if (c.name === 'clear') names.push('clear');
    }
    return names;
  }

  it('an adopted emitter whose owner cell is another building\'s draws in the landscape pass (before the depth clear); the viewer\'s, and one with no owner cell, draw after the cells', () => {
    const r = world();
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles | null }).particles = p;
    const other = adoptedEmitter(r, p, CELL_C, OX + 12), viewer = adoptedEmitter(r, p, CELL_A, OX + 13), none = adoptedEmitter(r, p, 0, OX + 14);
    expect(other.n).toBeGreaterThan(0);
    r.a.setCellFrame(indoorFrame(true));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    expect(p.recordCount(0)).toBe(3);
    expect(r.w.cellDrawsWithLandscape(CELL_C)).toBe(true);
    expect(r.w.cellDrawsWithLandscape(CELL_D)).toBe(true);
    expect(r.w.cellDrawsWithLandscape(CELL_A)).toBe(false); // a viewer cell is never answered true
    const names = opaqueNames(r), clear = names.indexOf('clear');
    expect(clear).toBeGreaterThan(-1);
    expect(names.slice(0, clear)).toEqual(['inst@0']);
    expect(names.slice(clear + 1)).toEqual([`inst@${other.n * 36}`, `inst@${(other.n + viewer.n) * 36}`]);
    expect(none.n).toBeGreaterThan(0);
  });

  it('the owner cell decides, not a part: a stab owned by the viewer\'s cell A and spilled into the other building C keeps its emitter after the clear', () => {
    const r = world();
    const rec = r.lib.objectFor(0x02000002, false)!;
    const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 14, 1, OZ + 12, 1]);
    const spilled = r.w.addCellPart(CELL_A, rec.parts[0].chain, m, OX + 14, 1, OZ + 12, PART_CELL, -1, [CELL_C]);
    expect(spilled).toBeGreaterThanOrEqual(0);
    let inC = false;
    for (let n = r.w.cellListHead(CELL_C); n >= 0; n = r.w.nodeNextAt(n)) if (r.w.nodePartAt(n) === spilled) inC = true;
    expect(inC).toBe(true); // the part really is in the early cell's list too
    const p = new Particles(particleHostOf(r.a as never, r.lib), { getFileData: () => null });
    (r.a as unknown as { particles: Particles | null }).particles = p;
    adoptedEmitter(r, p, CELL_A, OX + 12);
    r.a.setCellFrame(indoorFrame(true));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const names = opaqueNames(r), clear = names.indexOf('clear');
    expect(names.slice(0, clear)).toEqual([]);
    expect(names.slice(clear + 1)).toEqual(['inst@0']);
  });

  it('a frame without cells answers false for every cell (the stamp does not outlive its frame)', () => {
    const r = world();
    r.a.setCellFrame(indoorFrame(true));
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.cellDrawsWithLandscape(CELL_C)).toBe(true);
    r.a.clearCellFrame();
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.cellDrawsWithLandscape(CELL_C)).toBe(false);
    r.a.setCellFrame(indoorFrame(true, 0)); // an outdoor frame
    r.a.beginFrame(frameInput(CAM));
    expect(r.w.cellDrawsWithLandscape(CELL_C)).toBe(false);
  });
});

describe('the indoor view holds the OTHER buildings\' cells to the landscape openings (`?indoorclipcells=`, parity with fdf0e334)', () => {
  const CELL_IN = CELL_C, CELL_OUT = 0xa9b40104;
  const CUBE = 0x02000002;
  /** The viewer's cell A with its own stabs; another building C straight ahead and another, E, off to the side; `eX` places E. */
  function world(eX = 40, land = true, viewerStabs: StabDef[] = [{ id: CUBE, frame: frameAt(41, 31, 1) }]): Rig {
    const cells = new Map<number, CellData>([
      [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0xffff, viewerStabs)],
      [CELL_IN, cellData({ x: 10, y: 30, z: 0 }, 0xffff, [{ id: CUBE, frame: frameAt(11, 31, 1) }])],
      [CELL_OUT, cellData({ x: eX, y: 30, z: 0 }, 0xffff, [{ id: CUBE, frame: frameAt(eX + 1, 31, 1) }])],
    ]);
    const r = rig(cells);
    for (const id of [CELL_A, CELL_IN, CELL_OUT]) expect(r.cl.loadCell(id)).toBe(true);
    if (land) addOutdoorPart(r);
    return r;
  }
  /** The viewer's cell has one outside doorway, 2 m square, 5 m in front of the camera (AC y = OZ - 15): at C and E's distance it shows x 12 +/- about 11. */
  function doorway(): Map<number, CellPortalView[]> {
    const y = OZ - 15;
    return new Map([[0x101, [{ other: 0xffff, requirePositive: false, plane: { nx: 0, ny: 1, nz: 0, d: -y },
      verts: [{ x: OX + 11, y: 1, z: y }, { x: OX + 13, y: 1, z: y }, { x: OX + 13, y: 3, z: y }, { x: OX + 11, y: 3, z: y }] }]]]);
  }
  function clipFrame(clipOtherCells: boolean, drawn = [CELL_A, CELL_IN, CELL_OUT]): CellFrameInput {
    return {
      ...cellFrame(1, true, drawn),
      rects: { ids: Uint32Array.of(CELL_A), vals: Float64Array.of(-1, -1, 1, 1), count: 1 },
      indoor: { blockKey: (BX << 8) | BY, viewerCell: 0x101, portalGraph: doorway(), outsidePortals: [], cellAt: () => CELL_A, cells: new Set([0x101]), clipOtherCells },
    };
  }
  /** Cell-program and stab records of `part`, before and after the depth split. */
  function listed(r: Rig, part: number): { before: number; after: number } {
    const recs = opaqueRecords(r), split = r.w.opaqueSplit;
    return { before: recs.filter((x, i) => i < split && x.part === part).length, after: recs.filter((x, i) => i >= split && x.part === part).length };
  }
  const meshOf = (r: Rig, cell: number): number => r.w.cellOwnedParts(cell).find((i) => r.w.flags[i] & PART_CELL_MESH)!;
  const stabOf = (r: Rig, cell: number): number => r.w.cellOwnedParts(cell).find((i) => !(r.w.flags[i] & PART_CELL_MESH))!;
  function draw(r: Rig, f: CellFrameInput): void { r.a.setCellFrame(f); r.a.beginFrame(frameInput(CAM)); }

  it('another building\'s structure and stab wholly outside every opening are not listed; the one inside an opening is; with the switch off both are', () => {
    const r = world();
    draw(r, clipFrame(true));
    expect(r.w.backdrop.active).toBe(true);
    expect(listed(r, meshOf(r, CELL_IN)).before).toBeGreaterThan(0);
    expect(listed(r, stabOf(r, CELL_IN)).before).toBeGreaterThan(0);
    expect(listed(r, meshOf(r, CELL_OUT))).toEqual({ before: 0, after: 0 });
    expect(listed(r, stabOf(r, CELL_OUT))).toEqual({ before: 0, after: 0 });
    expect(r.w.cellDrawsWithLandscape(CELL_OUT)).toBe(true); // its particle emitters still go to the landscape pass
    const off = world();
    draw(off, clipFrame(false));
    expect(listed(off, meshOf(off, CELL_OUT)).before).toBeGreaterThan(0);
    expect(listed(off, stabOf(off, CELL_OUT)).before).toBeGreaterThan(0);
  });

  it('with no landscape part filed, a kept cell of another building still draws before the depth clear, not over what the doorway shows', () => {
    const r = world(40, false);
    draw(r, clipFrame(true));
    expect(listed(r, meshOf(r, CELL_IN)).before).toBeGreaterThan(0);
    expect(listed(r, meshOf(r, CELL_IN)).after).toBe(0);
    expect(listed(r, meshOf(r, CELL_A)).after).toBeGreaterThan(0);
  });

  it('a kept other-building cell is forgotten by the next frame: with none, and no landscape part, no landscape is planned', () => {
    const r = world(40, false);
    draw(r, clipFrame(true));
    expect(listed(r, meshOf(r, CELL_IN)).before).toBeGreaterThan(0);
    const fill = (r.w as unknown as { fill: { armLandscape(): void } }).fill, real = fill.armLandscape.bind(fill);
    let armed = 0;
    fill.armLandscape = () => { armed++; real(); };
    draw(r, clipFrame(true));
    expect(armed).toBe(1); // the positive control: the frame with the kept cell plans a landscape
    draw(r, clipFrame(true, [CELL_A]));
    expect(armed).toBe(1);
  });

  it('the viewer\'s own cells are untouched: a stab of theirs outside every opening draws, and their records are the same with the switch on or off', () => {
    const on = world(), off = world();
    draw(on, clipFrame(true));
    draw(off, clipFrame(false));
    for (const of of [meshOf, stabOf]) {
      expect(listed(on, of(on, CELL_A))).toEqual(listed(off, of(off, CELL_A)));
      expect(listed(on, of(on, CELL_A)).after).toBeGreaterThan(0);
    }
  });

  it('a cell structure whose sphere reaches an opening but whose box does not is not listed', () => {
    const r = world(24.3);
    draw(r, clipFrame(true));
    const mesh = meshOf(r, CELL_OUT);
    expect(r.w.backdrop.partOut(mesh)).toBe(false); // the sphere alone would keep it
    expect(listed(r, mesh)).toEqual({ before: 0, after: 0 });
    const off = world(24.3);
    draw(off, clipFrame(false));
    expect(listed(off, meshOf(off, CELL_OUT)).before).toBeGreaterThan(0);
  });

  it('a part filed in a viewer cell and another building\'s cell, outside every opening, keeps its viewer listing and its light set, whichever cell is walked first', () => {
    for (const [owner, spill] of [[CELL_A, CELL_OUT], [CELL_OUT, CELL_A]]) {
      const run = (clip: boolean): { n: { before: number; after: number }; set: number } => {
        const r = world();
        const rec = r.lib.objectFor(CUBE, false)!;
        const m = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 42, 1, OZ + 32, 1]);
        const shared = r.w.addCellPart(owner, rec.parts[0].chain, m, OX + 42, 1, OZ + 32, PART_CELL, -1, [spill]);
        draw(r, clipFrame(clip));
        return { n: listed(r, shared), set: (r.w as unknown as { parts: { tex: { shadow: ArrayLike<number> } } }).parts.tex.shadow[shared * 16 + 13] };
      };
      const on = run(true), off = run(false);
      expect(off.n.before).toBeGreaterThan(0);
      expect(on.n.before).toBe(0);
      expect(on.n.after).toBe(off.n.after);
      expect(on.n.after).toBeGreaterThan(0);
      expect(on.set).toBe(off.set);
    }
  });
});

describe('Multiple Pass Alpha in the indoor split: the depth-only redraw runs once per span, around the depth clear', () => {
  /** A at x 10..14 holds a cube and a clip-map card (a tree); B holds a cube. */
  const withClip = (): Map<number, CellData> => new Map<number, CellData>([
    [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: 0x02000002, frame: frameAt(11, 11, 1) }, { id: CLIP_MODEL, frame: frameAt(12, 12, 1) }])],
    [CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(16, 12, 1) }])],
    [CELL_C, cellData({ x: 100, y: 100, z: 0 }, 0xffff, [])],
  ]);
  /** The landscape's own clip part, in the cells' block. */
  function addOutdoorClip(r: Rig): number {
    const slot = r.w.ensureCellBlock(CELL_A);
    const rec = r.lib.objectFor(CLIP_MODEL, false)!;
    const i = r.w.addPart(slot, rec.parts[0].chain, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, OX + 20, 1, OZ + 20, 1]), OX + 20, 1, OZ + 20);
    expect(i).toBeGreaterThanOrEqual(0);
    return i;
  }

  type Ev = 'clear' | 'colour' | 'blended' | 'depth';
  /** The draw events of a log in order: a colour draw, a blended clip draw (u_pass 2 with the depth mask off), a depth-only draw (colour mask off), and the depth clear. */
  function events(log: ReadonlyArray<{ name: string; args: unknown[] }>): Ev[] {
    let pass = -1, colour = true, depthMask = true;
    const out: Ev[] = [];
    for (const c of log) {
      if (c.name === 'uniform1i' && (c.args[0] as { name?: string })?.name === 'u_pass') pass = c.args[1] as number;
      else if (c.name === 'colorMask') colour = c.args[0] === true;
      else if (c.name === 'depthMask') depthMask = c.args[0] as boolean;
      else if (c.name === 'clear') out.push('clear');
      else if (c.name === 'drawElements' || c.name === 'drawElementsInstanced') out.push(!colour ? 'depth' : pass === 2 && !depthMask ? 'blended' : 'colour');
    }
    return out;
  }

  it('control: the rig puts clip records on both sides of the split (the landscape one on the mesh clip pipeline, the cell one on the cell clip pipeline)', () => {
    const r = rig(withClip());
    r.cl.loadCell(CELL_A);
    addOutdoorClip(r);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.beginFrame(frameInput(CAM));
    const recs = opaqueRecords(r), split = r.w.opaqueSplit;
    expect(split).toBeGreaterThan(0);
    expect(split).toBeLessThan(r.w.opaqueCount);
    expect(recs.slice(0, split).some((x) => x.pipeline === PIPE_MESH_CLIP)).toBe(true);
    expect(recs.slice(split).some((x) => x.pipeline === PIPE_CELL_CLIP)).toBe(true);
  });

  it('on (depth first, the default): the landscape\'s clip records are drawn depth only then blended BEFORE the depth clear, the cells\' AFTER it; one of each per clip record, none crossing the clear', () => {
    const r = rig(withClip());
    r.cl.loadCell(CELL_A);
    addOutdoorClip(r);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.invalidateGlState();
    r.a.beginFrame({ ...frameInput(CAM), multiPassAlpha: true });
    const recs = opaqueRecords(r), split = r.w.opaqueSplit;
    const landClip = recs.slice(0, split).filter((x) => x.pipeline === PIPE_MESH_CLIP).length;
    const cellClip = recs.slice(split).filter((x) => x.pipeline === PIPE_CELL_CLIP).length;
    expect(landClip).toBeGreaterThan(0);
    expect(cellClip).toBeGreaterThan(0);
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const ev = events(r.fake.since(from));
    const at = ev.indexOf('clear');
    expect(ev.filter((e) => e === 'clear')).toHaveLength(1);
    const before = ev.slice(0, at), after = ev.slice(at + 1);
    expect(before.filter((e) => e === 'depth')).toHaveLength(landClip);
    expect(after.filter((e) => e === 'depth')).toHaveLength(cellClip);
    expect(before.filter((e) => e === 'blended')).toHaveLength(landClip);
    expect(after.filter((e) => e === 'blended')).toHaveLength(cellClip);
    // each span: its blended draws come after its last depth-only draw
    expect(before.lastIndexOf('depth')).toBeLessThan(before.indexOf('blended'));
    expect(after.lastIndexOf('depth')).toBeLessThan(after.indexOf('blended'));
    expect(r.a.multiPassAlphaStats.depthPasses).toBe(2); // one per span
  });

  it('legacy order (mpaDepthFirst off): the landscape\'s clip records are drawn blended then redrawn depth only BEFORE the depth clear, the cells\' AFTER it; one redraw per clip record, none crossing the clear', () => {
    const r = rig(withClip());
    r.cl.loadCell(CELL_A);
    addOutdoorClip(r);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.invalidateGlState();
    r.a.beginFrame({ ...frameInput(CAM), multiPassAlpha: true, multiPassAlphaDepthFirst: false });
    const recs = opaqueRecords(r), split = r.w.opaqueSplit;
    const landClip = recs.slice(0, split).filter((x) => x.pipeline === PIPE_MESH_CLIP).length;
    const cellClip = recs.slice(split).filter((x) => x.pipeline === PIPE_CELL_CLIP).length;
    expect(landClip).toBeGreaterThan(0);
    expect(cellClip).toBeGreaterThan(0);
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const ev = events(r.fake.since(from));
    const at = ev.indexOf('clear');
    expect(ev.filter((e) => e === 'clear')).toHaveLength(1);
    const before = ev.slice(0, at), after = ev.slice(at + 1);
    expect(before.filter((e) => e === 'depth')).toHaveLength(landClip);
    expect(after.filter((e) => e === 'depth')).toHaveLength(cellClip);
    expect(before.filter((e) => e === 'blended')).toHaveLength(landClip);
    expect(after.filter((e) => e === 'blended')).toHaveLength(cellClip);
    // each span: its redraws come after its last blended draw
    expect(before.lastIndexOf('blended')).toBeLessThan(before.indexOf('depth'));
    expect(after.lastIndexOf('blended')).toBeLessThan(after.indexOf('depth'));
    expect(r.a.multiPassAlphaStats.depthPasses).toBe(2); // one per span
  });

  it('off: the same split frame has no blended and no depth-only draw, and the same single clear', () => {
    const r = rig(withClip());
    r.cl.loadCell(CELL_A);
    addOutdoorClip(r);
    r.a.setCellFrame(cellFrame(1, true, [CELL_A]));
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const ev = events(r.fake.since(from));
    expect(ev).not.toContain('blended');
    expect(ev).not.toContain('depth');
    expect(ev.filter((e) => e === 'clear')).toHaveLength(1);
    expect(r.a.multiPassAlphaStats.depthPasses).toBe(0);
  });
});

describe('the landscape side of an indoor view draws only inside the openings\' screen rectangles (`?indoormask=`)', () => {
  const CUBE = 0x02000002;
  const DOOR_Y = OZ - 15;
  /** The viewer's cell A has two outside doorways 5 m ahead, at different heights with the eye (y 2) between them: one straight on and above it, one to the right and below. */
  const portal = (x0: number, x1: number, y0: number, y1: number): CellPortalView => ({ other: 0xffff, requirePositive: false, plane: { nx: 0, ny: 1, nz: 0, d: -DOOR_Y },
    verts: [{ x: OX + x0, y: y0, z: DOOR_Y }, { x: OX + x1, y: y0, z: DOOR_Y }, { x: OX + x1, y: y1, z: DOOR_Y }, { x: OX + x0, y: y1, z: DOOR_Y }] });
  const graph = (): Map<number, CellPortalView[]> => new Map([[0x101, [portal(11, 13, 1.2, 3.4), portal(15, 16.5, 0.6, 2.4)]]]);
  interface Opt { mask?: boolean; landscape?: boolean; mode?: number; drawn?: number[]; cellAt?: (x: number, y: number, z: number) => number }
  function view(o: Opt = {}): CellFrameInput {
    return {
      ...cellFrame(o.mode ?? 1, o.landscape ?? true, o.drawn ?? [CELL_A, CELL_C]),
      rects: { ids: Uint32Array.of(CELL_A), vals: Float64Array.of(-1, -1, 1, 1), count: 1 },
      indoor: { blockKey: (BX << 8) | BY, viewerCell: 0x101, portalGraph: graph(), outsidePortals: [], cellAt: o.cellAt ?? (() => CELL_A), cells: new Set([0x101]), maskOpenings: o.mask ?? true },
    };
  }
  /** The viewer's cell A, another building's cell C ahead, and (by default) a landscape part. */
  function world(land = true): Rig {
    const cells = new Map<number, CellData>([
      [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0xffff, [{ id: CUBE, frame: frameAt(11, 11, 1) }])],
      [CELL_C, cellData({ x: 10, y: 30, z: 0 }, 0xffff, [{ id: CUBE, frame: frameAt(11, 31, 1) }])],
    ]);
    const r = rig(cells);
    for (const id of [CELL_A, CELL_C]) expect(r.cl.loadCell(id)).toBe(true);
    if (land) addOutdoorPart(r);
    return r;
  }
  function begin(r: Rig, f: CellFrameInput | null): void {
    if (f) r.a.setCellFrame(f); else r.a.clearCellFrame();
    r.a.invalidateGlState();
    r.a.beginFrame(frameInput(CAM));
  }
  /** The GL calls of `fn` that matter here, in order. */
  function trace(r: Rig, fn: () => void): string[] {
    const from = r.fake.log.length, gl = r.fake.gl;
    fn();
    const out: string[] = [];
    for (const c of r.fake.since(from)) {
      if (c.name === 'drawElements' || c.name === 'drawArrays') out.push('draw');
      else if (c.name === 'clear') out.push(c.args[0] === gl.DEPTH_BUFFER_BIT ? 'clear' : 'clear?');
      else if (c.name === 'clearDepth') out.push(`clearDepth ${c.args[0]}`);
      else if (c.name === 'scissor') out.push(`box ${c.args.join(' ')}`);
      else if ((c.name === 'enable' || c.name === 'disable') && c.args[0] === gl.SCISSOR_TEST) out.push(c.name === 'enable' ? 'scissor on' : 'scissor off');
    }
    return out;
  }
  const opaque = (r: Rig): string[] => trace(r, () => r.a.drawOpaque(TARGET));
  const boxes = (r: Rig, t: DrawTarget = TARGET): number[][] => {
    const px = new Int32Array(64), n = r.w.backdrop.openingPixels(t.width, t.height, px);
    return Array.from({ length: Math.max(0, n) }, (_, i) => Array.from(px.subarray(i * 4, i * 4 + 4)));
  };
  const scissorOn = (s: string[]): boolean => s.lastIndexOf('scissor on') > s.lastIndexOf('scissor off');

  /** The boxes of the colour-and-depth clears in a trace (the mask's), as [x, y, w, h]. */
  const cleared = (s: string[]): number[][] => s.flatMap((x, i) => (x === 'clear?' ? [s[i - 1].split(' ').slice(1).map(Number)] : []));
  /** Every pixel of a `width` x `height` target: cleared exactly once when it is in no rectangle, never when it is in one. */
  function expectComplement(boxList: number[][], rects: number[][], width: number, height: number): void {
    const inside = (b: number[], x: number, y: number): boolean => x >= b[0] && x < b[0] + b[2] && y >= b[1] && y < b[1] + b[3];
    let wrong = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const n = boxList.filter((b) => inside(b, x, y)).length;
      if (n !== (rects.some((q) => inside(q, x, y)) ? 0 : 1)) wrong++;
    }
    expect(wrong).toBe(0);
  }

  it('the mask is set before the first landscape draw, and the depth clear removes it before the first cell draw, with no scissor left on', () => {
    const r = world();
    begin(r, view());
    const small: DrawTarget = { framebuffer: null, width: 64, height: 48 };
    const rects = boxes(r, small);
    expect(rects).toHaveLength(2);
    const s = trace(r, () => r.a.drawOpaque(small));
    const first = s.indexOf('draw'), head = s.slice(0, first);
    expect(head.filter((x) => x.startsWith('clearDepth'))).toEqual(['clearDepth 0', 'clearDepth 1']);
    expect(head.indexOf('clearDepth 0')).toBeLessThan(head.indexOf('clear?'));
    expect(head.indexOf('clearDepth 1')).toBeGreaterThan(head.lastIndexOf('clear?'));
    expect(scissorOn(head)).toBe(false);
    expect(head).not.toContain('clear'); // never a depth clear of the whole buffer before the landscape
    expectComplement(cleared(head), rects, 64, 48);
    // After it: draws (the landscape), ONE clear of the whole depth buffer (no scissor, depth 1), draws (the cells), and no mask call again.
    const rest = s.slice(first), at = rest.indexOf('clear');
    expect(at).toBeGreaterThan(0);
    expect(rest.filter((x) => x === 'clear')).toHaveLength(1);
    expect(scissorOn(s.slice(0, first + at))).toBe(false);
    expect(rest.filter((x) => x.startsWith('clearDepth') || x.startsWith('box') || x === 'scissor on' || x === 'clear?')).toEqual([]);
    expect(rest.slice(at + 1).filter((x) => x === 'draw').length).toBeGreaterThan(0);
  });

  it('the cleared area is exactly the outside of the rectangles, however they overlap, nest or touch the edges; with none it is the whole target', () => {
    const r = world();
    begin(r, view());
    const m = r.a as unknown as { openingRects(t: DrawTarget): number; openingPx: Int32Array; maskOutsideOpenings(t: DrawTarget): void };
    const sets: number[][][] = [
      [], [[0, 0, 40, 30]], [[5, 5, 10, 10], [10, 8, 12, 4]], [[5, 5, 30, 20], [10, 10, 5, 5]], [[0, 0, 8, 30], [32, 0, 8, 30]],
      [[3, 3, 4, 4], [3, 3, 9, 2], [3, 20, 4, 4], [20, 1, 2, 28], [18, 10, 10, 3], [39, 29, 1, 1]],
    ];
    for (const rects of sets) {
      m.openingRects = () => { rects.forEach((q, i) => m.openingPx.set(q, i * 4)); return rects.length; };
      const s = trace(r, () => m.maskOutsideOpenings({ framebuffer: null, width: 40, height: 30 }));
      expectComplement(cleared(s), rects, 40, 30);
      expect(scissorOn(s)).toBe(false);
    }
  });

  it('what the mask paints outside is the dim fill, and the clear colour is handed back', () => {
    const r = world();
    begin(r, view());
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const colours = r.fake.since(from).filter((c) => c.name === 'clearColor').map((c) => c.args);
    expect(colours).toEqual([[...OPENING_MASK_FILL, 1], [0, 0, 0, 0]]);
  });

  it('the rectangles are the openings grown by the clip\'s margin and rounded outwards, at any target size, clamped to it', () => {
    const r = world();
    begin(r, view());
    for (const [width, height] of [[640, 480], [1919, 1079], [3, 2], [1568, 775]]) {
      const px = boxes(r, { framebuffer: null, width, height });
      expect(px).toHaveLength(2);
      px.forEach(([x, y, w, h], i) => {
        const n = r.w.backdrop.openingRect(i);
        const lo = (v: number, s: number): number => (v - BACKDROP_CLIP_PAD + 1) * 0.5 * s, hi = (v: number, s: number): number => (v + BACKDROP_CLIP_PAD + 1) * 0.5 * s;
        for (const [got, edge] of [[x, lo(n.x0, width)], [y, lo(n.y0, height)]]) { expect(got).toBeLessThanOrEqual(Math.max(0, edge)); expect(got).toBeGreaterThan(edge - 1); }
        for (const [got, edge, size] of [[x + w, hi(n.x1, width), width], [y + h, hi(n.y1, height), height]]) { expect(got).toBeGreaterThanOrEqual(Math.min(size, edge)); expect(got).toBeLessThan(edge + 1); }
      });
    }
    expect(r.w.backdrop.openingPixels(640, 480, new Int32Array(4))).toBe(-1); // they do not fit: no mask, never a part of one
    // Neither box sits in the middle of the target, so the comparison above tells a bottom-left origin (GL's) from a top-left one.
    const px = boxes(r);
    for (const [, y, , h] of px) expect(Math.abs(y + h / 2 - 240)).toBeGreaterThan(4);
    // An opening wholly off the target is left out; an edge that is no number means no mask at all.
    const rects = (r.w.backdrop as unknown as { list: { rects: { x0: number; y0: number; x1: number; y1: number }[] } }).list.rects;
    Object.assign(rects[0], { x0: 1.5, y0: -0.5, x1: 1.8, y1: 0.5 });
    expect(boxes(r)).toEqual([px[1]]);
    rects[0].x0 = NaN;
    expect(r.w.backdrop.openingPixels(640, 480, new Int32Array(64))).toBe(-1);
  });

  /** A sky that draws one call per pass, and a probe that records when it steps: the gating, the scissor and the order are the real `drawSky`. */
  function withSky(r: Rig, throws = false): void {
    const gl = r.fake.gl;
    (r.a as unknown as { sky: unknown }).sky = { hasDraws: () => true, draw: () => { if (throws) throw new Error('sky'); gl.drawArrays(gl.TRIANGLES, 0, 3); return 1; }, beginFrame: () => {} };
    (r.a as unknown as { skyProbes: unknown[] }).skyProbes = [{ isDisposed: false, step: () => { gl.clearDepth(123); return true; } }];
  }

  it('when the clip stands aside there is no mask: the camera through a wall, the near plane out of the eye cell, the clip off, and frames that are not an indoor view', () => {
    const r = world();
    withSky(r);
    // The clear depth is the mask's own call; a scissor box can also be the cell clip's (a camera through a wall), so the sky is what shows the scissor is not the mask's.
    const none = (): void => {
      expect(opaque(r).filter((x) => x.startsWith('clearDepth'))).toEqual([]);
      expect(trace(r, () => r.a.drawSky(TARGET, 0)).filter((x) => x.startsWith('box') || x === 'scissor on')).toEqual([]);
    };
    /** A bounded indoor frame first, every time: its openings must not mask the frame after it. */
    const bounded = (): void => {
      begin(r, view());
      expect(opaque(r).filter((x) => x === 'clearDepth 0')).toHaveLength(1);
    };
    bounded();
    begin(r, view({ cellAt: () => 0 }));
    expect(r.w.backdrop.active).toBe(false);
    none();
    bounded();
    begin(r, view({ cellAt: (x, y) => (Math.abs(x - CAM[0]) < 1e-9 && Math.abs(y - CAM[2]) < 1e-9 ? CELL_A : CELL_C) }));
    expect(r.w.backdrop.active).toBe(false);
    none();
    bounded();
    r.a.setBackdropClip(false);
    begin(r, view());
    none();
    r.a.setBackdropClip(true);
    for (const f of [view({ mode: 0 }), view({ mode: 2 }), view({ landscape: false }), null]) {
      bounded();
      begin(r, f);
      r.w.opaqueSplit = 1; // the guard is the frame's kind, whatever split the list fill left behind
      none();
    }
  });

  it('with the switch off the frame issues exactly the calls it issues with the clip\'s mask taken away', () => {
    const on = world(), off = world();
    begin(on, view());
    begin(off, view({ mask: false }));
    const a = opaque(on), b = opaque(off);
    expect(b.filter((x) => x.startsWith('clearDepth') || x.startsWith('box') || x === 'scissor on')).toEqual([]);
    expect(a.slice(a.indexOf('draw'))).toEqual(b.slice(b.indexOf('draw')));
    expect(a.filter((x) => x === 'draw')).toEqual(b.filter((x) => x === 'draw'));
    expect(a.filter((x) => x === 'clear')).toHaveLength(b.filter((x) => x === 'clear').length); // the same whole-buffer depth clear
    expect(a.filter((x) => x === 'clear?').length).toBeGreaterThan(0);
    expect(b.filter((x) => x === 'clear?')).toEqual([]);
  });

  it('with no landscape record the cells are never masked, and with no cell record nothing is', () => {
    const r = world(false);
    begin(r, view({ drawn: [CELL_A] }));
    expect(r.w.opaqueSplit).toBe(0);
    expect(r.w.backdrop.active).toBe(true);
    expect(opaque(r).filter((x) => x.startsWith('clearDepth') || x.startsWith('box') || x.startsWith('clear'))).toEqual([]);
    withSky(r); // openings that show only sky: no mask, so the sky is not held either
    expect(trace(r, () => r.a.drawSky(TARGET, 0)).filter((x) => x.startsWith('box') || x === 'scissor on')).toEqual([]);
    // No cell record: nothing draws after a depth clear, so nothing would cover the outside of the openings, and the sky stays whole too. (A loaded viewer cell
    // always files records, so the empty list is made by hand.)
    const only = world();
    begin(only, view());
    expect(only.w.backdrop.active).toBe(true);
    only.w.opaqueCount = only.w.opaqueSplit;
    withSky(only);
    expect(opaque(only).filter((x) => x.startsWith('clearDepth') || x.startsWith('box') || x === 'clear')).toEqual([]);
    expect(trace(only, () => only.a.drawSky(TARGET, 0)).filter((x) => x.startsWith('box') || x === 'scissor on')).toEqual([]);
  });

  it('a landscape draw that throws leaves no scissor on and the clear depth at 1; a restored context masks the next frame the same way', () => {
    const r = world();
    begin(r, view());
    const real = r.fake.gl.drawElements;
    (r.fake.gl as { drawElements: unknown }).drawElements = () => { throw new Error('boom'); };
    const s = trace(r, () => expect(() => r.a.drawOpaque(TARGET)).toThrow('boom'));
    (r.fake.gl as { drawElements: unknown }).drawElements = real;
    expect(s.filter((x) => x.startsWith('clearDepth')).at(-1)).toBe('clearDepth 1');
    expect(scissorOn(s)).toBe(false);
    begin(r, view());
    const before = opaque(r);
    r.a.restoreContext();
    expect(r.a.finishPrograms()).toBeNull();
    begin(r, view());
    const after = opaque(r);
    expect(after.slice(0, after.indexOf('draw'))).toEqual(before.slice(0, before.indexOf('draw')));
  });

  it('the sky before the world is scissored to the rectangle round the openings, with the scissor off again before the sky probe; the sky after it is not', () => {
    const r = world();
    begin(r, view());
    withSky(r);
    const [a, b] = boxes(r);
    const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0] + a[2], b[0] + b[2]), y1 = Math.max(a[1] + a[3], b[1] + b[3]);
    const s = trace(r, () => r.a.drawSky(TARGET, 0));
    expect(s.filter((x) => x !== 'scissor off')).toEqual([`box ${x0} ${y0} ${x1 - x0} ${y1 - y0}`, 'scissor on', 'draw', 'clearDepth 123']);
    expect(s.lastIndexOf('scissor off')).toBeGreaterThan(s.indexOf('draw'));
    expect(s.lastIndexOf('scissor off')).toBeLessThan(s.indexOf('clearDepth 123'));
    expect(trace(r, () => r.a.drawSky(TARGET, 1)).filter((x) => x.startsWith('box') || x === 'scissor on')).toEqual([]);
    begin(r, view({ mask: false }));
    expect(trace(r, () => r.a.drawSky(TARGET, 0)).filter((x) => x.startsWith('box') || x === 'scissor on')).toEqual([]);
    // Every edge of the union comes from a rectangle that is not the first.
    begin(r, view());
    const m = r.a as unknown as { openingRects(t: DrawTarget): number; openingPx: Int32Array };
    m.openingRects = () => { [[100, 100, 50, 50], [10, 20, 30, 30], [200, 300, 10, 10]].forEach((q, i) => m.openingPx.set(q, i * 4)); return 3; };
    expect(trace(r, () => r.a.drawSky(TARGET, 0))).toContain('box 10 20 200 290');
  });

  it('the mask turns depth and colour writes on for its clears: the sky pass before it leaves depth writes off', () => {
    const r = world();
    begin(r, view());
    const gl = r.fake.gl, cache = (r.a as unknown as { cache: { depthMask(on: boolean): void; colorMask(r: boolean, g: boolean, b: boolean, a: boolean): void } }).cache;
    const from = r.fake.log.length;
    cache.depthMask(false);
    cache.colorMask(false, false, false, false);
    r.a.drawOpaque(TARGET);
    const calls = r.fake.since(from), first = calls.findIndex((c) => c.name === 'clear' && c.args[0] === (gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT));
    expect(first).toBeGreaterThan(0);
    const before = calls.slice(0, first), last = (name: string): unknown[] | undefined => before.filter((c) => c.name === name).at(-1)?.args;
    expect(last('depthMask')).toEqual([true]);
    expect(last('colorMask')).toEqual([true, true, true, true]);
  });

  it('the host writes both switches into the record each frame; a boolean-like override counts, and the scissor GPU probe takes the mask', () => {
    const rec: { clipOtherCells?: boolean; maskOpenings?: boolean } = {};
    try {
      expect(setIndoorClip(0, 0)).toEqual({ cells: false, mask: false });
      applyIndoorClipSwitches(rec);
      expect(rec).toEqual({ clipOtherCells: false, maskOpenings: false });
      expect(setIndoorClip(1, 1)).toEqual({ cells: true, mask: true });
      applyIndoorClipSwitches(rec, 'none');
      expect(rec).toEqual({ clipOtherCells: true, maskOpenings: true });
      applyIndoorClipSwitches(rec, 'scissor');
      expect(rec).toEqual({ clipOtherCells: true, maskOpenings: false });
      expect(setIndoorClip(undefined, false)).toEqual({ cells: true, mask: false });
    } finally { setIndoorClip(null, null); }
  });

  it('a sky draw that throws leaves no scissor on; a dungeon frame has no sky and touches nothing', () => {
    const r = world();
    begin(r, view());
    withSky(r, true);
    const s = trace(r, () => expect(() => r.a.drawSky(TARGET, 0)).toThrow('sky'));
    expect(s).toContain('scissor on');
    expect(scissorOn(s)).toBe(false);
    begin(r, view({ mode: 2 }));
    expect(trace(r, () => r.a.drawSky(TARGET, 0))).toEqual([]);
  });

  it('the mask and the sky\'s scissor allocate nothing per frame', () => {
    const r = world();
    begin(r, view());
    const m = r.a as unknown as { maskOutsideOpenings(t: DrawTarget): void; scissorToOpenings(t: DrawTarget): boolean };
    r.fake.setQuiet(true);
    try {
      const res = allocPerFrame(() => { m.maskOutsideOpenings(TARGET); m.scissorToOpenings(TARGET); });
      const control = positiveControl();
      expect(control.bytesPerFrame).toBeGreaterThan(64);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
    } finally { r.fake.setQuiet(false); }
  }, 120_000);
});
