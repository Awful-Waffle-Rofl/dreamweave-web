/**
 * A dat-free cell scene for allocation tests: two filed env cells (a room with a cube and a lamp, a room with a cube) through the real Acgl2 / World / CellLib /
 * CellLoader / bake with the dat reads stubbed, at ANY landblock prefix, so the same scene can be built with cell ids below 2^30 (Smi) and above 2^31 (what real dats
 * give: 0xA9B40101 is a heap number whenever it is not provably an int32). Same hand-built rooms as tests/verify-acgl2-cell-frame.ts.
 */
import {
  Acgl2, BLOCK_SIZE, CellLib, CellLoader, CellLightStore, ModelLib, WorldLoader, type CellData, type CellFrameInput, type FrameInput, type ObjectRec,
} from '../../packages/acgl2/src/index.js';
import type { CellStruct } from '../../packages/dat-parser/src/file-types/Environment.js';
import type { DatFileSource } from '../../packages/dat-parser/src/RangedDat.js';
import { createFakeGl } from './acgl2FakeGl.ts';

const NO_DAT: DatFileSource = { getFileData: () => null, hasFile: () => false };
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };
const IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

type Box = { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Box => ({ minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1 });
const LAMP_ID = 0x02000005;
/** Stab models: a 1 m cube, and a lamp (a cube whose Setup carries one white LightInfo, intensity 1, falloff 10, 1 m above its origin). */
const ANIM_LAMP_ID = 0x02000006;
const MODELS: Record<number, { gfx: number; box: Box; lit: boolean; anim?: number }> = {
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
function dungeon(CELL_A: number, CELL_B: number, CELL_C: number): Map<number, CellData> {
  return new Map<number, CellData>([
    [CELL_A, cellData({ x: 10, y: 10, z: 0 }, 0x0102, [{ id: 0x02000002, frame: frameAt(11, 11, 1) }, { id: LAMP_ID, frame: frameAt(12, 12, 1) }])],
    [CELL_B, cellData({ x: 14, y: 10, z: 0 }, 0x0101, [{ id: 0x02000002, frame: frameAt(16, 12, 1) }])],
    [CELL_C, cellData({ x: 100, y: 100, z: 0 }, 0xffff, [])],
  ]);
}

class StubLib extends ModelLib {
  private readonly made = new Map<number, ObjectRec>();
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
    const { chain } = this.addCellObject(geom, [0x08000001]);
    const rec: ObjectRec = { objId, parts: [{ gfxId: m.gfx, chain, local: IDENTITY, index: 0, scale: null }], key: objId, refs: 0 };
    this.made.set(objId, rec);
    return rec;
  }
}

/** An `Acgl2` whose cell side is wired to the stub (the real `attachDats` needs real dats): the same objects `attachDats` makes, built by hand. */
function rig(cells: Map<number, CellData>) {
  const expect = (v: unknown) => ({ toBeNull: () => { if (v !== null) throw new Error('acgl2 programs did not build: ' + String(v)); } });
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


/** The host's CellIdSet shape (ids, count, has). */
export class Ids {
  ids = new Uint32Array(64);
  count = 0;
  set(v: number[]): this { this.count = v.length; v.forEach((x, i) => { this.ids[i] = x; }); return this; }
  has(id: number): boolean { for (let i = 0; i < this.count; i++) if (this.ids[i] === id) return true; return false; }
}

export function cellFrameOf(mode: number, landscape: boolean, drawn: number[], pool: number[] = []): CellFrameInput & { drawn: Ids; pool: Ids } {
  return { mode, frameNo: 1, landscape, drawn: new Ids().set(drawn), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: new Ids().set(pool) };
}

export function frameInputAt(cam: [number, number, number], frameNo = 1): FrameInput {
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

export interface CellScene {
  a: Acgl2;
  fake: ReturnType<typeof createFakeGl>;
  /** The two filed cells' ids, `(prefix << 16 | 0x101)` and `... | 0x102`. */
  cellA: number; cellB: number;
  frame: FrameInput;
  cellFrame: CellFrameInput;
  /** One host frame: `setCellFrame` then `beginFrame`. */
  step: () => void;
}

/**
 * A dungeon-mode (mode 2) scene over landblock `prefix` (high 16 bits of every cell id): both cells loaded and drawn, both pooled, the viewer light on. `prefix` 0x0001 gives
 * Smi ids, 0x7001 ids between 2^30 and 2^31, 0xA9B4 the real Holtburg ids (above 2^31). Three live frames run first: the fake GL in quiet mode returns undefined from
 * create calls, so a lazily created GL object would otherwise be created again every frame and inflate every reading.
 */
export function buildCellScene(prefix: number): CellScene {
  const bx = prefix >>> 8, by = prefix & 255;
  const base = (prefix << 16) >>> 0;
  const A = (base | 0x101) >>> 0, B = (base | 0x102) >>> 0, C = (base | 0x103) >>> 0;
  const r = rig(dungeon(A, B, C));
  r.cl.loadCell(A); r.cl.loadCell(B);
  const ox = bx * BLOCK_SIZE, oz = by * BLOCK_SIZE;
  r.a.setViewerLight(true, ox + 12, oz + 12, 2, 1, 1, 1, 1, 8);
  const frame = frameInputAt([ox + 12, 2, oz - 20]);
  const cellFrame = cellFrameOf(2, false, [A, B], [A, B]);
  const a = r.a;
  const step = (): void => { a.setCellFrame(cellFrame); a.beginFrame(frame); };
  for (let i = 0; i < 3; i++) step();
  return { a, fake: r.fake, cellA: A, cellB: B, frame, cellFrame, step };
}
