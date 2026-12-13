/**
 * acgl2 with local dat streaming: a file that is "not yet" resident is retried when it arrives, never cached as absent (packages/acgl2/src/world/MissGate.ts).
 *
 * A streamed dat answers a read of a listed-but-not-resident file with null AND moves the miss epoch (`noteDatMiss`); a file the dat does not hold answers null with no
 * miss. These checks drive the REAL ModelLib / WorldLoader / CellLoader / Acgl2 over a fake streamed dat (a file that arrives when the test says so) and pin what the
 * world ends up holding or drawing after the arrival: the surface record's texture layer, the blocks drawn in a frame, the stabs a block filed, the cell a neighbour's
 * earlier miss must not hide. Each also has a control: a file the dat truly lacks costs no retry, and one that never arrives is given up on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { TextureArrays } from '../packages/acgl2/src/gl/TextureArrays.js';
import { Acgl2, BLOCK_SIZE, CellLib, CellLoader, ModelLib, WorldLoader, type Acgl2Dats, type CellData, type FrameInput, type ObjectRec } from '../packages/acgl2/src/index.js';
import { MISS_GIVE_UP_MS, readStruct, setMissClock, structuralMisses } from '../packages/acgl2/src/world/MissGate.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import type { CellStruct } from '../packages/dat-parser/src/file-types/Environment.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

afterEach(() => { setMissClock(null); vi.useRealTimers(); });

/** A streamed dat: a listed file reads null (and counts a miss) until `arrive`; an unlisted one reads null with no miss. */
class StreamedDat {
  readonly files = new Map<number, ArrayBuffer>();
  private readonly here = new Set<number>();
  reads = 0;
  add(id: number, bytes: ArrayBuffer, resident = false): this { this.files.set(id, bytes); if (resident) this.here.add(id); return this; }
  arrive(id: number): void { this.here.add(id); }
  getFileData(id: number): ArrayBuffer | null {
    this.reads++;
    const f = this.files.get(id);
    if (!f) return null;
    if (!this.here.has(id)) { noteDatMiss(); return null; }
    return f.slice(0);
  }
  hasFile(id: number): boolean { return this.files.has(id); }
}

// ------------------------------------------------------------------------------------------------------------------------------ textures

const px = (w: number, h: number, v: number): Uint8Array => new Uint8Array(w * h * 4).fill(v);
function surfaceFile(type: number, tex: number): ArrayBuffer {
  const b = new ArrayBuffer(24);
  const dv = new DataView(b);
  dv.setUint32(0, type, true); dv.setUint32(4, tex, true); dv.setUint32(8, 0, true);
  dv.setFloat32(12, 0, true); dv.setFloat32(16, 0, true); dv.setFloat32(20, 1, true);
  return b;
}
const SURF = 0x08000001, TEX = 0x05000001;

/** A ModelLib over real texture arrays and a resident Surface; its decoder answers like a streamed texture: null plus a miss until `tex.arrived`, null with no miss when `tex.lacking`. */
function texRig() {
  const fake = createFakeGl();
  const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, {});
  const portal = new StreamedDat().add(SURF, surfaceFile(SurfaceType.Base1ClipMap, TEX), true);
  const records = new Map<number, { bucket: number; layer: number }>();
  const surfaces = { set: (slot: number, r: { bucket: number; layer: number }) => { records.set(slot, { ...r }); }, tex: { shadow: new Float32Array(1024) } };
  const lib = new ModelLib({ portal: portal as never }, null as never, arrays, surfaces as never);
  const tex = { arrived: false, lacking: false, decodes: 0 };
  (lib as unknown as { decoder: { getRGBA: (id: number) => unknown } }).decoder.getRGBA = () => {
    tex.decodes++;
    if (tex.lacking) return null;
    if (!tex.arrived) { noteDatMiss(); return null; }
    return { data: px(64, 64, 90), width: 64, height: 64 };
  };
  const dims = (slot: number): [number, number] => { const bk = arrays.summary().buckets[records.get(slot)!.bucket]; return [bk.w, bk.h]; };
  return { lib, tex, dims };
}

describe('acgl2 ModelLib: a streamed texture that has not arrived is drawn flat, then upgraded when it arrives', () => {
  it('PIN: the surface record holds the texture layer after the arrival, and the flat colour before', () => {
    const r = texRig();
    const b = r.lib.surfaceBinding(SURF, false);
    expect(r.dims(b.slot)).toEqual([1, 1]); // the flat colour's 1x1 layer
    expect(r.lib.stats.degradedBindings).toBe(1); // waiting, not final
    r.tex.arrived = true;
    expect(r.lib.retryOnArrival()).toBe(1);
    expect(r.dims(b.slot)).toEqual([64, 64]); // the file's own texture, in the same slot the meshes already name
    expect(r.lib.stats.degradedBindings).toBe(0);
    const again = r.lib.surfaceBinding(SURF, false);
    expect(again.slot).toBe(b.slot); // the cached binding was upgraded in place, not replaced
  });

  it('a retry before the file arrives keeps waiting (and an arrival with nothing waiting decodes nothing)', () => {
    const r = texRig();
    const b = r.lib.surfaceBinding(SURF, false);
    const d0 = r.tex.decodes;
    expect(r.lib.retryOnArrival()).toBe(0); // some other file arrived: this one has not
    expect(r.tex.decodes).toBe(d0 + 1);
    expect(r.dims(b.slot)).toEqual([1, 1]);
    expect(r.lib.stats.degradedBindings).toBe(1);
    r.tex.arrived = true;
    expect(r.lib.retryOnArrival()).toBe(1);
    const done = r.tex.decodes;
    expect(r.lib.retryOnArrival()).toBe(0);
    expect(r.tex.decodes).toBe(done); // nothing waits any more: free
  });

  it('CONTROL: a texture the dat does not hold is final at once (flat colour, never retried)', () => {
    const r = texRig();
    r.tex.lacking = true;
    const b = r.lib.surfaceBinding(SURF, false);
    expect(r.dims(b.slot)).toEqual([1, 1]);
    expect(r.lib.stats.degradedBindings).toBe(0);
    const d0 = r.tex.decodes;
    r.lib.retryOnArrival(); r.lib.retryOnArrival();
    expect(r.tex.decodes).toBe(d0);
  });

  it('CONTROL: a texture that never arrives is given up on after MISS_GIVE_UP_MS, keeping its flat colour, and is not decoded again', () => {
    let now = 1000;
    setMissClock(() => now);
    const r = texRig();
    const b = r.lib.surfaceBinding(SURF, false);
    now += MISS_GIVE_UP_MS - 1;
    r.lib.retryOnArrival();
    expect(r.lib.stats.degradedBindings).toBe(1); // still within the window
    now += 2;
    r.lib.retryOnArrival();
    expect(r.lib.stats.degradedBindings).toBe(0);
    const d0 = r.tex.decodes;
    r.tex.arrived = true;
    r.lib.retryOnArrival();
    expect(r.tex.decodes).toBe(d0);
    expect(r.dims(b.slot)).toEqual([1, 1]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ blocks

const BX = 0x80, BY = 0x80;
const blockId = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xffff) >>> 0;
const infoId = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xfffe) >>> 0;
function landblockBytes(id: number, hasObjects: boolean): ArrayBuffer {
  const buf = new ArrayBuffer(252);
  const dv = new DataView(buf);
  dv.setUint32(0, id, true);
  dv.setUint32(4, hasObjects ? 1 : 0, true);
  for (let i = 0; i < 81; i++) dv.setUint8(8 + 162 + i, 10);
  return buf;
}
/** A LandblockInfo with one static (`stabId`) at the block's origin and no buildings. */
function infoBytes(id: number, stabId: number): ArrayBuffer {
  const buf = new ArrayBuffer(4 + 4 + 4 + 4 + 28 + 2 + 2);
  const dv = new DataView(buf);
  let o = 0;
  dv.setUint32(o, id, true); o += 4;
  dv.setUint32(o, 0, true); o += 4; // numCells
  dv.setUint32(o, 1, true); o += 4; // one stab
  dv.setUint32(o, stabId, true); o += 4;
  dv.setFloat32(o + 12, 1, true); // frame: origin (0,0,0), orientation w = 1
  return buf;
}
function streamedWorld(cell: StreamedDat): { a: Acgl2; frame: (n: number) => number } {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const region = {
    landDefs: { landHeightTable: new Float32Array(256).map((_, i) => i * 2) },
    terrainInfo: { landSurfaces: { texMerge: { terrainDesc: [], cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [], baseTexSize: 32 } } },
  };
  a.attachDats({ cell, portal: new StreamedDat(), region } as unknown as Acgl2Dats);
  const view = (x: number, z: number, h: number, frameNo: number): FrameInput => {
    const v = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -x, -z, -h, 1]);
    const f = 1 / Math.tan((150 * Math.PI) / 360), near = 1, far = 40000;
    const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
    return { view: v, proj, cameraPos: new Float64Array([x, h, z]), env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null }, degMul: 0, outputSrgb: true, frameNo } as FrameInput;
  };
  return {
    a,
    frame: (n: number) => {
      a.beginFrame(view(BX * BLOCK_SIZE + 96, BY * BLOCK_SIZE + 96, 800, n));
      a.drawOpaque({ framebuffer: null, width: 64, height: 64 });
      return a.world!.stats.blocksDrawn;
    },
  };
}

describe('acgl2 landblocks: terrain that has not arrived is loaded when the arrival signal fires', () => {
  it('PIN: the block is drawn after the real arrival signal (store-coalesced timer), and was not before', () => {
    vi.useFakeTimers();
    const cell = new StreamedDat().add(blockId(BX, BY), landblockBytes(blockId(BX, BY), false));
    const { a, frame } = streamedWorld(cell);
    expect(a.loadBlock(blockId(BX, BY), false)).toBe(false); // the file is on its way
    expect(frame(1)).toBe(0);
    cell.arrive(blockId(BX, BY));
    // The dat store calls noteDatMissResolved when a batch of reads lands; the listeners run after its 50 ms coalesce window.
    return import('../packages/dat-parser/src/streaming/DatMiss.js').then(({ noteDatMissResolved }) => {
      noteDatMissResolved();
      vi.advanceTimersByTime(60);
      expect(a.stats.blocksLoaded).toBe(1);
      expect(frame(2)).toBe(1);
      a.dispose();
    });
  });

  it('a block whose unload came before the arrival is not resurrected, and one the dat never holds costs no retry', () => {
    const cell = new StreamedDat().add(blockId(BX, BY), landblockBytes(blockId(BX, BY), false));
    const { a } = streamedWorld(cell);
    expect(a.loadBlock(blockId(BX, BY), false)).toBe(false);
    a.unloadBlock(blockId(BX, BY));
    cell.arrive(blockId(BX, BY));
    a.retryAfterArrival();
    expect(a.stats.blocksLoaded).toBe(0);
    // CONTROL: absent file, no miss, nothing remembered.
    expect(a.loadBlock(blockId(BX + 1, BY), false)).toBe(false);
    const reads = cell.reads;
    a.retryAfterArrival();
    expect(cell.reads).toBe(reads);
  });

  it('CONTROL: a block whose file never arrives is let go after MISS_GIVE_UP_MS', () => {
    let now = 5000;
    setMissClock(() => now);
    const cell = new StreamedDat().add(blockId(BX, BY), landblockBytes(blockId(BX, BY), false));
    const { a } = streamedWorld(cell);
    expect(a.loadBlock(blockId(BX, BY), false)).toBe(false);
    a.retryAfterArrival();
    const reads = cell.reads;
    expect(reads).toBeGreaterThan(1); // retried within the window
    now += MISS_GIVE_UP_MS + 1;
    a.retryAfterArrival(); // gives up (no read)
    const after = cell.reads;
    a.retryAfterArrival();
    expect(cell.reads).toBe(after);
    cell.arrive(blockId(BX, BY));
    a.retryAfterArrival();
    expect(a.stats.blocksLoaded).toBe(0);
  });
});

describe('acgl2 landblock objects: a model that was on its way when the block was built is filed when it arrives', () => {
  it('PIN: the block holds its static (and its parts) after the arrival, not before; built once, never cached as absent', () => {
    const id = blockId(BX, BY);
    const cell = new StreamedDat().add(id, landblockBytes(id, true), true).add(infoId(BX, BY), infoBytes(infoId(BX, BY), 0x02000001), true);
    const { a } = streamedWorld(cell);
    const lib = a.lib as ModelLib & { objectFor: ModelLib['objectFor'] };
    const model = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    let made: ObjectRec | null = null;
    lib.objectFor = (objId: number): ObjectRec | null => {
      if (objId !== 0x02000001) return null;
      if (readStruct(model, objId) === null) return null; // not here yet: nothing cached
      if (made) return made;
      const geom = {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), uvs: new Float32Array(8),
        indices: Uint32Array.from([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0], doubleSided: [false, false],
      };
      const { chain } = lib.addCellObject(geom, [0x08000001]);
      made = { objId, parts: [{ gfxId: 0x01000001, chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: objId, refs: 0 };
      return made;
    };
    const m0 = structuralMisses();
    expect(a.loadBlock(id, true)).toBe(true);
    expect(structuralMisses()).toBeGreaterThan(m0);
    expect(a.loader!.blocks.get(id)!.statics).toBe(0);
    expect(a.loader!.blocks.get(id)!.parts).toBe(0);
    model.arrive(0x02000001);
    a.retryAfterArrival();
    const info = a.loader!.blocks.get(id)!;
    expect(info.statics).toBe(1);
    expect(info.parts).toBeGreaterThan(0);
    const settled = structuralMisses();
    a.retryAfterArrival();
    expect(structuralMisses()).toBe(settled); // complete: not rebuilt on the next arrival
    expect(a.loader!.blocks.get(id)!.statics).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ cells

const CELL_A = 0xa9b40101, CELL_B = 0xa9b40102;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };
type V = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number): V => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
function cellData(x: number): CellData {
  const vertices = new Map<number, V>([[0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)]]);
  const polygons = new Map([[1, { stippling: 0, sidesType: 0, posSurface: 0, negSurface: 0, vertexIndices: [0, 1, 2, 3], posUVIndices: [0, 0, 0, 0], negUVIndices: [] as number[] }]]);
  return { cellStruct: { vertexArray: { vertices }, polygons } as unknown as CellStruct, source: { surfaces: [0x08000001], position: { origin: { x, y: 10, z: 0 }, orientation: Q_ID }, cellPortals: [], staticObjects: [] } };
}
function cellRig(cells: Map<number, CellData>, cellDat: StreamedDat) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const lib = new ModelLib({ portal: new StreamedDat() as never }, a.arena!, a.textures!, a.surfaces!);
  const w = a.world!;
  w.store = lib;
  const cellLib = new CellLib(lib, { cell: cellDat as never, portal: new StreamedDat() as never }, w);
  const loader = new WorldLoader(w, lib, { cell: cellDat as never, portal: new StreamedDat() as never, region: null as never }, a.arena!);
  // The reader is CellLib.read's contract (CellData or null) over the streamed cell dat: a not-yet file is a structural miss, as CellLib.read counts it.
  const reader = { read: (id: number): CellData | null => (readStruct(cellDat, id) === null ? null : cells.get(id) ?? null) };
  const cl = new CellLoader(w, lib, cellLib, reader, loader);
  return { cl, w };
}

describe('acgl2 cells: a cell that missed while a neighbour was open is built when it arrives', () => {
  it('PIN: the second cell loads after its file arrives, though its landblock still holds an open cell (the block cache must not keep the miss)', () => {
    const cellDat = new StreamedDat().add(CELL_A, new ArrayBuffer(4), true).add(CELL_B, new ArrayBuffer(4));
    const r = cellRig(new Map([[CELL_A, cellData(10)], [CELL_B, cellData(20)]]), cellDat);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.loadCell(CELL_B)).toBe(false); // on its way
    cellDat.arrive(CELL_B);
    expect(r.cl.loadCell(CELL_B)).toBe(true); // the host's retry (CELL_REFUSED_RETRY_FRAMES) now succeeds
    expect(r.w.cellOwnedParts(CELL_B).length).toBeGreaterThan(0);
  });

  it('CONTROL: a cell the dat does not hold stays a cached absence (no second read of it while a neighbour is open)', () => {
    const cellDat = new StreamedDat().add(CELL_A, new ArrayBuffer(4), true);
    const r = cellRig(new Map([[CELL_A, cellData(10)]]), cellDat);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.loadCell(CELL_B)).toBe(false);
    const reads = cellDat.reads;
    expect(r.cl.loadCell(CELL_B)).toBe(false);
    expect(cellDat.reads).toBe(reads);
  });
});
