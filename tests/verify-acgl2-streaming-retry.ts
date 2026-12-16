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
import { Acgl2, BLOCK_SIZE, CellLib, CellLoader, ModelLib, OVERRIDE_REFUSED, WorldLoader, type Acgl2Dats, type CellData, type FrameInput, type ObjectRec } from '../packages/acgl2/src/index.js';
import { MISS_GIVE_UP_MS, MISS_POLL_MS, NO_MISSES, readStruct, setMissClock, startMissRecord, structuralMisses, takeMissRecord } from '../packages/acgl2/src/world/MissGate.js';
import { isWorldReady } from '../packages/acgl2/src/world/Readiness.js';
import { POLL_REBUILDS_PER_TICK } from '../packages/acgl2/src/world/WorldLoader.js';
import { DatDatabase, type DatResidentSource } from '../packages/dat-parser/src/DatDatabase.js';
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
  /** The store's resident peek (`DatDatabase.isResident`): no miss, no read, no copy. */
  isResident(id: number): boolean { return this.here.has(id); }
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
  const tex = { arrived: false, lacking: false, paletteMissing: false, decodes: 0 };
  (lib as unknown as { decoder: { getRGBA: (id: number) => unknown } }).decoder.getRGBA = () => {
    tex.decodes++;
    if (tex.lacking) return null;
    if (!tex.arrived) { noteDatMiss(); return null; }
    // TextureDecoder.getRGBA with the texture resident and its palette "not yet": a non-null image in the texture's default colours, and the epoch moved.
    if (tex.paletteMissing) noteDatMiss();
    return { data: px(64, 64, 90), width: 64, height: 64 };
  };
  const dims = (slot: number): [number, number] => { const bk = arrays.summary().buckets[records.get(slot)!.bucket]; return [bk.w, bk.h]; };
  const dimsOf = (bucket: number): [number, number] => { const bk = arrays.summary().buckets[bucket]; return [bk.w, bk.h]; };
  return { lib, tex, dims, dimsOf };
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

  it('a texture that has not arrived after MISS_GIVE_UP_MS leaves the per-arrival retry but is not forgotten: the slow poll takes it when it arrives at 3 minutes', () => {
    let now = 1000;
    setMissClock(() => now);
    const r = texRig();
    const b = r.lib.surfaceBinding(SURF, false);
    now += MISS_GIVE_UP_MS - 1;
    r.lib.retryOnArrival();
    expect(r.lib.stats.degradedBindings).toBe(1); // still within the window
    now += 2;
    const d0 = r.tex.decodes;
    r.lib.retryOnArrival(); // an arrival of some other file: this binding made no progress for the whole window, so it is not decoded per signal any more
    expect(r.tex.decodes).toBe(d0);
    expect(r.lib.stats.degradedBindings).toBe(1); // ... but it is still waiting, not final
    now += 60_000; // 3 minutes in: the file arrives
    r.tex.arrived = true;
    r.lib.retryOnArrival(); // a signal does not look at it either
    expect(r.dims(b.slot)).toEqual([1, 1]);
    now += MISS_POLL_MS;
    expect(r.lib.retryOnArrival(true)).toBe(1); // the slow poll does
    expect(r.dims(b.slot)).toEqual([64, 64]);
    expect(r.lib.stats.degradedBindings).toBe(0);
  });

  it('PIN: a texture decoded while its palette is "not yet" is not kept with the wrong colours (surfaceBinding): flat first, the real layer once the palette arrives', () => {
    const r = texRig();
    r.tex.arrived = true; r.tex.paletteMissing = true;
    const b = r.lib.surfaceBinding(SURF, false);
    expect(r.dims(b.slot)).toEqual([1, 1]); // not the 64x64 image decoded without its palette
    expect(r.lib.stats.degradedBindings).toBe(1);
    r.tex.paletteMissing = false;
    expect(r.lib.retryOnArrival()).toBe(1);
    expect(r.dims(b.slot)).toEqual([64, 64]);
  });

  it('PIN: a retry that again decodes without the palette keeps waiting (retryDegraded), and takes the layer when the palette is here', () => {
    const r = texRig();
    const b = r.lib.surfaceBinding(SURF, false); // texture itself not here yet
    r.tex.arrived = true; r.tex.paletteMissing = true; // the texture arrives first, its palette later
    expect(r.lib.retryOnArrival()).toBe(0);
    expect(r.dims(b.slot)).toEqual([1, 1]);
    expect(r.lib.stats.degradedBindings).toBe(1);
    r.tex.paletteMissing = false;
    expect(r.lib.retryOnArrival()).toBe(1);
    expect(r.dims(b.slot)).toEqual([64, 64]);
  });

  it('PIN: an override texture decoded while its palette is "not yet" is refused (the object keeps its look), then bound with the right layer', () => {
    const r = texRig();
    r.tex.arrived = true;
    const b = r.lib.surfaceBinding(SURF, false);
    r.tex.paletteMissing = true;
    const swap = new Map([[TEX, 0x05000002]]);
    expect(r.lib.overrideFor(b.slot, swap, undefined, '')).toBe(OVERRIDE_REFUSED);
    r.tex.paletteMissing = false;
    r.lib.retryOnArrival();
    const ob = r.lib.overrideFor(b.slot, swap, undefined, '');
    expect(ob).not.toBe(OVERRIDE_REFUSED);
    expect(ob).not.toBeNull();
    expect(r.dimsOf((ob as { bucket: number }).bucket)).toEqual([64, 64]);
  });

  it('a refused override is retried for good: the slow poll bumps the retry stamp long after MISS_GIVE_UP_MS, and the override is bound when the texture arrives', () => {
    let now = 1000;
    setMissClock(() => now);
    const r = texRig();
    r.tex.arrived = true;
    const b = r.lib.surfaceBinding(SURF, false);
    r.tex.arrived = false;
    const swap = new Map([[TEX, 0x05000002]]);
    expect(r.lib.overrideFor(b.slot, swap, undefined, '')).toBe(OVERRIDE_REFUSED);
    now += 3 * MISS_GIVE_UP_MS;
    expect(r.lib.overrideFor(b.slot, swap, undefined, '')).toBe(OVERRIDE_REFUSED); // never the surface's colour "for good"
    const stamp = r.lib.retryStamp;
    r.lib.retryOnArrival(); // a signal after a long silence on this one: no new retry for it
    expect(r.lib.retryStamp).toBe(stamp);
    r.lib.retryOnArrival(true);
    expect(r.lib.retryStamp).not.toBe(stamp);
    r.tex.arrived = true;
    expect(r.lib.overrideFor(b.slot, swap, undefined, '')).not.toBe(OVERRIDE_REFUSED);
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
function streamedWorld(cell: StreamedDat): { a: Acgl2; gl: WebGL2RenderingContext; frame: (n: number) => number } {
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
    gl: fake.gl,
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

  it('a block whose terrain file arrives 3 minutes late is still loaded (nothing is forgotten), by a signal or by the slow poll', () => {
    let now = 5000;
    setMissClock(() => now);
    const cell = new StreamedDat().add(blockId(BX, BY), landblockBytes(blockId(BX, BY), false));
    const { a } = streamedWorld(cell);
    expect(a.loadBlock(blockId(BX, BY), false)).toBe(false);
    const reads = cell.reads;
    a.retryAfterArrival();
    expect(cell.reads).toBe(reads); // the peek says the terrain file is not here: no read is spent on it
    now += 3 * MISS_GIVE_UP_MS;
    a.retryAfterArrival(true);
    expect(a.stats.blocksLoaded).toBe(0);
    cell.arrive(blockId(BX, BY));
    a.retryAfterArrival(true);
    expect(a.stats.blocksLoaded).toBe(1);
  });

  it('PIN: the slow poll runs on its own timer, with no arrival signal at all (a hidden tab, a store that failed and recovered)', () => {
    vi.useFakeTimers();
    const cell = new StreamedDat().add(blockId(BX, BY), landblockBytes(blockId(BX, BY), false));
    const { a } = streamedWorld(cell);
    expect(a.loadBlock(blockId(BX, BY), false)).toBe(false);
    cell.arrive(blockId(BX, BY)); // arrived, but the signal was lost
    vi.advanceTimersByTime(MISS_POLL_MS + 1);
    expect(a.stats.blocksLoaded).toBe(1);
    a.dispose();
    expect(vi.getTimerCount()).toBe(0); // the poll is stopped with the renderer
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

  /** A block with one static per entry of `models` (model id -> its streamed file); `objectFor` is the real chain's stand-in that answers null while the model is not here. */
  function blockWith(models: Map<number, StreamedDat>, count = 1) {
    const id = blockId(BX, BY);
    const stabs = [...models.keys()];
    const cell = new StreamedDat();
    const ids: number[] = [];
    for (let k = 0; k < count; k++) {
      const bid = blockId(BX + k, BY), iid = infoId(BX + k, BY);
      const info = new ArrayBuffer(12 + stabs.length * 32 + 4);
      const dv = new DataView(info);
      dv.setUint32(0, iid, true); dv.setUint32(8, stabs.length, true);
      stabs.forEach((sid, j) => { dv.setUint32(12 + j * 32, sid, true); dv.setFloat32(12 + j * 32 + 12, 1, true); });
      cell.add(bid, landblockBytes(bid, true), true).add(iid, info, true);
      ids.push(bid);
    }
    const { a, gl } = streamedWorld(cell);
    const lib = a.lib as ModelLib & { objectFor: ModelLib['objectFor'] };
    const made = new Map<number, ObjectRec>();
    lib.objectFor = (objId: number): ObjectRec | null => {
      const file = models.get(objId);
      if (!file || readStruct(file, objId) === null) return null;
      const have = made.get(objId); if (have) return have;
      const geom = {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), uvs: new Float32Array(8),
        indices: Uint32Array.from([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0], doubleSided: [false, false],
      };
      const { chain } = lib.addCellObject(geom, [0x08000001]);
      const rec: ObjectRec = { objId, parts: [{ gfxId: 0x01000001, chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: objId, refs: 0 };
      made.set(objId, rec);
      return rec;
    };
    return { a, gl, cell, id, ids };
  }

  it('progress extends the window: a block whose models arrive one by one stays on the per-signal retry past 2 minutes of wall time', () => {
    let now = 1000;
    setMissClock(() => now);
    const m1 = new StreamedDat().add(0x02000001, new ArrayBuffer(4)), m2 = new StreamedDat().add(0x02000002, new ArrayBuffer(4));
    const { a, id } = blockWith(new Map([[0x02000001, m1], [0x02000002, m2]]));
    expect(a.loadBlock(id, true)).toBe(true);
    expect(a.loader!.blocks.get(id)!.statics).toBe(0);
    now += 100_000; m1.arrive(0x02000001);
    a.retryAfterArrival();
    expect(a.loader!.blocks.get(id)!.statics).toBe(1); // one of two: the block made progress
    now += 100_000; // 200 s after the first miss, 100 s after the progress
    m2.arrive(0x02000002);
    a.retryAfterArrival(); // a signal, not the poll
    expect(a.loader!.blocks.get(id)!.statics).toBe(2);
  });

  it('a block that makes no progress for the whole window leaves the per-signal rebuild (no reads) but is still rebuilt by the slow poll when its model arrives', () => {
    let now = 1000;
    setMissClock(() => now);
    const m1 = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    const { a, cell, id } = blockWith(new Map([[0x02000001, m1]]));
    expect(a.loadBlock(id, true)).toBe(true);
    a.retryAfterArrival();
    const r0 = cell.reads;
    expect(r0).toBeGreaterThan(2);
    now += MISS_GIVE_UP_MS + 1;
    a.retryAfterArrival(); a.retryAfterArrival();
    expect(cell.reads).toBe(r0); // stuck: not rebuilt per signal
    now += 5 * MISS_GIVE_UP_MS;
    m1.arrive(0x02000001); // 10 minutes late
    a.retryAfterArrival();
    expect(a.loader!.blocks.get(id)!.statics).toBe(0);
    now += MISS_POLL_MS;
    a.retryAfterArrival(true);
    expect(a.loader!.blocks.get(id)!.statics).toBe(1);
  });

  it('PIN: the slow poll rebuilds a stuck block only when a file it missed is resident: 6 stuck blocks and no arrival cost no rebuild', () => {
    const m1 = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    const { a, cell, ids } = blockWith(new Map([[0x02000001, m1]]), 6);
    for (const id of ids) expect(a.loadBlock(id, true)).toBe(true);
    const r0 = cell.reads;
    a.retryAfterArrival(true); a.retryAfterArrival(true);
    expect(cell.reads).toBe(r0); // nothing was read, nothing rebuilt
  });

  it('PIN: when the file arrives the poll rebuilds the waiting blocks, at most POLL_REBUILDS_PER_TICK per tick (a signal rebuilds all of them)', () => {
    const m1 = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    const { a, ids } = blockWith(new Map([[0x02000001, m1]]), 6);
    for (const id of ids) a.loadBlock(id, true);
    m1.arrive(0x02000001);
    const done = (): number => ids.filter((id) => a.loader!.blocks.get(id)!.statics === 1).length;
    a.retryAfterArrival(true);
    expect(done()).toBe(POLL_REBUILDS_PER_TICK);
    a.retryAfterArrival(true);
    expect(done()).toBe(6);
    // The signal path takes every ready block at once.
    const m2 = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    const w2 = blockWith(new Map([[0x02000001, m2]]), 6);
    for (const id of w2.ids) w2.a.loadBlock(id, true);
    m2.arrive(0x02000001);
    w2.a.retryAfterArrival();
    expect(w2.ids.filter((id) => w2.a.loader!.blocks.get(id)!.statics === 1).length).toBe(6);
  });

  it('PIN: the poll timer does nothing while the GL context is lost, and runs again when it is back', () => {
    vi.useFakeTimers();
    const cell = new StreamedDat().add(blockId(BX, BY), landblockBytes(blockId(BX, BY), false));
    const { a, gl } = streamedWorld(cell);
    let lost = true;
    (gl as unknown as { isContextLost: () => boolean }).isContextLost = () => lost;
    expect(a.loadBlock(blockId(BX, BY), false)).toBe(false);
    cell.arrive(blockId(BX, BY));
    vi.advanceTimersByTime(MISS_POLL_MS + 1);
    expect(a.stats.blocksLoaded).toBe(0);
    lost = false;
    vi.advanceTimersByTime(MISS_POLL_MS);
    expect(a.stats.blocksLoaded).toBe(1);
    a.dispose();
  });

  it('PIN: the world-ready gate is NOT ready while a block waits on its terrain file or on a model, and is once both have arrived', () => {
    const settled = (a: Acgl2): boolean => isWorldReady({ ...a.readiness(), programsReady: true, uploadDebt: 0 }); // isolate the loader's part of the reading
    const id = blockId(BX, BY);
    const cell = new StreamedDat().add(id, landblockBytes(id, false));
    const t = streamedWorld(cell);
    expect(t.a.loadBlock(id, false)).toBe(false);
    expect(t.a.readiness().waitingBlocks).toBe(1);
    expect(settled(t.a)).toBe(false);
    cell.arrive(id);
    t.a.retryAfterArrival();
    expect(t.a.readiness().waitingBlocks).toBe(0);
    expect(settled(t.a)).toBe(true);
    const m1 = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    const w = blockWith(new Map([[0x02000001, m1]]), 1);
    expect(w.a.loadBlock(w.ids[0], true)).toBe(true);        // built, its model on its way
    expect(w.a.readiness().waitingBlocks).toBe(1);
    expect(settled(w.a)).toBe(false);
    m1.arrive(0x02000001);
    w.a.retryAfterArrival();
    expect(w.a.readiness().waitingBlocks).toBe(0);
    expect(settled(w.a)).toBe(true);
  });

  it('PIN: a pending block whose terrain file is not resident is not read again by the signal or the poll (no miss counted per tick)', () => {
    const id = blockId(BX, BY);
    const cell = new StreamedDat().add(id, landblockBytes(id, false));
    const { a } = streamedWorld(cell);
    expect(a.loadBlock(id, false)).toBe(false);
    const reads = cell.reads;
    a.retryAfterArrival(); a.retryAfterArrival(true); a.retryAfterArrival(true);
    expect(cell.reads).toBe(reads);
    cell.arrive(id);
    a.retryAfterArrival();
    expect(a.stats.blocksLoaded).toBe(1);
  });

  it('PIN: the arrival signal, like the poll timer, does nothing while the GL context is lost', () => {
    const id = blockId(BX, BY);
    const cell = new StreamedDat().add(id, landblockBytes(id, false));
    const { a, gl } = streamedWorld(cell);
    let lost = true;
    (gl as unknown as { isContextLost: () => boolean }).isContextLost = () => lost;
    expect(a.loadBlock(id, false)).toBe(false);
    cell.arrive(id);
    a.retryAfterArrival();
    expect(a.stats.blocksLoaded).toBe(0);
    lost = false;
    a.retryAfterArrival();
    expect(a.stats.blocksLoaded).toBe(1);
  });

  it('a block recorded with an empty wait set is rebuilt rather than stranded', () => {
    const m1 = new StreamedDat().add(0x02000001, new ArrayBuffer(4));
    const { a, ids } = blockWith(new Map([[0x02000001, m1]]), 1);
    a.loadBlock(ids[0], true);
    const inc = (a.loader as unknown as { incompleteBlocks: Map<number, { waits: unknown; progressAt: number }> }).incompleteBlocks;
    inc.set(ids[0], { waits: NO_MISSES, progressAt: 0 });
    a.retryAfterArrival(true);
    expect(inc.get(ids[0])!.waits).not.toBe(NO_MISSES); // it was rebuilt (and still waits on the real file)
  });

  it('a block whose terrain file arrives unparsable is dropped from the pending list: later signals read nothing more', () => {
    const id = blockId(BX, BY);
    const cell = new StreamedDat().add(id, new ArrayBuffer(4));
    const { a } = streamedWorld(cell);
    expect(a.loadBlock(id, false)).toBe(false);
    cell.arrive(id);
    a.retryAfterArrival();
    const reads = cell.reads;
    a.retryAfterArrival(); a.retryAfterArrival(true);
    expect(cell.reads).toBe(reads);
    expect(a.stats.blocksLoaded).toBe(0);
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

// ------------------------------------------------------------------------------------------------------------------------------ cell stabs (real ModelLib)

/** A GfxObj file: one surface, one triangle, a single-leaf drawing BSP (the same bytes the perf-cache-bounds test fabricates). */
function gfxObjFile(id: number, degradeId = 0): ArrayBuffer {
  const out: number[] = [];
  const u8 = (v: number): void => { out.push(v & 0xff); };
  const u16 = (v: number): void => { u8(v); u8(v >>> 8); };
  const u32 = (v: number): void => { u16(v & 0xffff); u16(v >>> 16); };
  const f32 = (v: number): void => { for (const b of new Uint8Array(new Float32Array([v]).buffer)) u8(b); };
  u32(id); u32(degradeId ? 0xa : 0x2); u8(1); u32(0x08000001); u32(1); u32(3);
  for (let i = 0; i < 3; i++) { u16(i); u16(1); f32(i); f32(0); f32(0); f32(0); f32(0); f32(1); f32(0); f32(0); }
  f32(0); f32(0); f32(0); // sort centre
  u8(1); u16(0); u8(3); u8(0); u32(1); u16(0); u16(0); u16(0); u16(1); u16(2); u8(0); u8(0); u8(0);
  for (const c of 'FAEL') u8(c.charCodeAt(0));
  u32(0);
  if (degradeId) u32(degradeId);
  return new Uint8Array(out).buffer;
}
/** A Setup file with one part (`gfxId`), no placement frames, no lights, no default animation. */
function setupFile(id: number, gfxId: number, defaultAnimation = 0): ArrayBuffer {
  const out: number[] = [];
  const u32 = (v: number): void => { for (let k = 0; k < 4; k++) out.push((v >>> (8 * k)) & 0xff); };
  const f32 = (v: number): void => { for (const b of new Uint8Array(new Float32Array([v]).buffer)) out.push(b); };
  u32(id); u32(0); u32(1); u32(gfxId);
  u32(0); u32(0); u32(0); u32(0); u32(0); // holding, connection, placement counts; cyl spheres, spheres
  f32(1); f32(1); f32(0.5); f32(0.5);
  for (let k = 0; k < 3; k++) f32(0); f32(1);
  for (let k = 0; k < 3; k++) f32(0); f32(1);
  u32(0); // lights
  u32(defaultAnimation);
  for (let k = 0; k < 4; k++) u32(0);
  return new Uint8Array(out).buffer;
}
const STAB_SETUP = 0x02000007, STAB_GFX = 0x01000007;

function stabCellRig(portal: StreamedDat, cellDat: StreamedDat, cells: Map<number, CellData>) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const lib = new ModelLib({ portal: portal as never }, a.arena!, a.textures!, a.surfaces!);
  const w = a.world!;
  w.store = lib;
  const cellLib = new CellLib(lib, { cell: cellDat as never, portal: portal as never }, w);
  const loader = new WorldLoader(w, lib, { cell: cellDat as never, portal: portal as never, region: null as never }, a.arena!);
  const reader = { read: (id: number): CellData | null => (readStruct(cellDat, id) === null ? null : cells.get(id) ?? null) };
  return { cl: new CellLoader(w, lib, cellLib, reader, loader), w, lib };
}

describe('acgl2 cells: a stab whose model is on its way when the cell is built is filed when the host retries', () => {
  const withStab = (): CellData => {
    const d = cellData(10);
    (d.source as { staticObjects: unknown }).staticObjects = [{ id: STAB_SETUP, frame: { origin: { x: 1, y: 1, z: 0 }, orientation: Q_ID } }];
    return d;
  };
  const portal = (): StreamedDat => new StreamedDat()
    .add(0x08000001, surfaceFile(0, 0), true).add(STAB_GFX, gfxObjFile(STAB_GFX), true).add(STAB_SETUP, setupFile(STAB_SETUP, STAB_GFX));

  it('PIN: the cell is refused (and holds nothing) while the Setup is on its way, then holds the stab, filed, after it arrives', () => {
    const p = portal();
    const cellDat = new StreamedDat().add(CELL_A, new ArrayBuffer(4), true);
    const r = stabCellRig(p, cellDat, new Map([[CELL_A, withStab()]]));
    expect(r.cl.loadCell(CELL_A)).toBe(false); // not held: the host's 30-frame retry asks again
    expect(r.cl.has(CELL_A)).toBe(false);
    expect(r.w.cellOwnedParts(CELL_A).length).toBe(0);
    expect(r.cl.liveCells).toBe(0);
    const held = JSON.stringify(r.lib.stats);
    for (let k = 0; k < 5; k++) expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect(JSON.stringify(r.lib.stats)).toBe(held); // the undo gives everything back: five more refused tries hold no more meshes, chains or bindings
    expect(r.w.cellOwnedParts(CELL_A).length).toBe(0);
    p.arrive(STAB_SETUP);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.stabsOf(CELL_A)!.filed).toEqual([0]);
    expect(r.cl.stabsOf(CELL_A)!.unfiled).toEqual([]);
    expect(r.w.cellOwnedParts(CELL_A).length).toBe(r.cl.info(CELL_A)!.parts); // the stab's part is held (before the arrival: none)
    expect(r.cl.info(CELL_A)!.parts).toBeGreaterThan(0);
    expect(r.cl.stats.stabs).toBe(1); // counted once, not once per attempt
  });

  it('CONTROL: a stab id the dat does not hold at all is a final noModel (the cell is held, nothing to retry)', () => {
    const p = new StreamedDat().add(0x08000001, surfaceFile(0, 0), true); // no Setup file listed
    const cellDat = new StreamedDat().add(CELL_A, new ArrayBuffer(4), true);
    const r = stabCellRig(p, cellDat, new Map([[CELL_A, withStab()]]));
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.stabsOf(CELL_A)!.unfiled).toEqual([{ index: 0, id: STAB_SETUP, reason: 'noModel' }]);
  });

  it('a stab whose GfxObj (not its Setup) is on its way is retried the same way', () => {
    const p = new StreamedDat().add(0x08000001, surfaceFile(0, 0), true).add(STAB_SETUP, setupFile(STAB_SETUP, STAB_GFX), true).add(STAB_GFX, gfxObjFile(STAB_GFX));
    const cellDat = new StreamedDat().add(CELL_A, new ArrayBuffer(4), true);
    const r = stabCellRig(p, cellDat, new Map([[CELL_A, withStab()]]));
    expect(r.cl.loadCell(CELL_A)).toBe(false);
    p.arrive(STAB_GFX);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.stabsOf(CELL_A)!.filed).toEqual([0]);
  });
});

describe('acgl2 cells: the stab-miss undo (two stabs, the first miss ends the build)', () => {
  const S1 = 0x02000007, G1 = 0x01000007, S2 = 0x02000008, G2 = 0x01000008;
  const twoStabs = (): CellData => {
    const d = cellData(10);
    (d.source as { staticObjects: unknown }).staticObjects = [
      { id: S1, frame: { origin: { x: 1, y: 1, z: 0 }, orientation: Q_ID } },
      { id: S2, frame: { origin: { x: 2, y: 2, z: 0 }, orientation: Q_ID } },
    ];
    return d;
  };
  const portal = (late: number, animated1 = false): StreamedDat => new StreamedDat()
    .add(0x08000001, surfaceFile(0, 0), true)
    .add(G1, gfxObjFile(G1), true).add(G2, gfxObjFile(G2), true)
    .add(S1, setupFile(S1, G1, animated1 ? 5 : 0), late !== S1).add(S2, setupFile(S2, G2), late !== S2);
  const cellDat = (): StreamedDat => new StreamedDat().add(CELL_A, new ArrayBuffer(4), true);

  it('PIN: the first stab files and the second misses: nothing stays behind (no parts, no meshes), five refused tries cost nothing, then both are filed', () => {
    const p = portal(S2);
    const r = stabCellRig(p, cellDat(), new Map([[CELL_A, twoStabs()]]));
    expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect(r.w.cellOwnedParts(CELL_A).length).toBe(0); // the filed first stab was taken back
    const held = JSON.stringify(r.lib.stats);
    for (let k = 0; k < 5; k++) expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect(JSON.stringify(r.lib.stats)).toBe(held);
    expect(r.cl.stats.stabs).toBe(0);
    p.arrive(S2);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.stabsOf(CELL_A)!.filed).toEqual([0, 1]);
    expect(r.cl.stats.stabs).toBe(2);
  });

  it('PIN: the first stab misses: the second (resident) is not built at all (the loop ends at the first miss)', () => {
    const p = portal(S1);
    const r = stabCellRig(p, cellDat(), new Map([[CELL_A, twoStabs()]]));
    const before = r.lib.stats;
    expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect(r.lib.stats.objects).toBe(before.objects); // no record was made for the second stab
    expect(r.lib.stats.meshes).toBe(before.meshes);
  });

  it('every counter the attempt moved is given back with the cell (an animated stab filed before the miss counts once, after the retry)', () => {
    const p = portal(S2, true);
    const r = stabCellRig(p, cellDat(), new Map([[CELL_A, twoStabs()]]));
    const zero = { ...r.cl.stats };
    expect(r.cl.loadCell(CELL_A)).toBe(false);
    expect({ ...r.cl.stats }).toEqual(zero);
    p.arrive(S2);
    expect(r.cl.loadCell(CELL_A)).toBe(true);
    expect(r.cl.stats.animatedSkipped).toBe(0);
    expect(r.cl.stats.animatedRest).toBe(1); // no static-animation layer in this rig: the animated stab is filed at its Resting frame, once
  });
});

describe('acgl2 cells: why a cell was refused', () => {
  it('Acgl2.lastRefusalWasMiss is true for a cell whose file is on its way, false for one the dat does not hold', () => {
    const cell = new StreamedDat().add(CELL_A, new ArrayBuffer(4));
    const { a } = streamedWorld(cell);
    expect(a.loadCell(CELL_A)).toBe(false);
    expect(a.lastRefusalWasMiss()).toBe(true);
    expect(a.loadCell(CELL_B)).toBe(false);
    expect(a.lastRefusalWasMiss()).toBe(false);
  });
});

describe('acgl2 streaming: bookkeeping that must not leak or allocate', () => {
  it('MissGate records nothing (and allocates nothing) for a load that misses no file, and names the file and its dat for one that does', () => {
    const dat = new StreamedDat().add(1, new ArrayBuffer(4), true).add(2, new ArrayBuffer(4));
    startMissRecord(); readStruct(dat, 1);
    expect(takeMissRecord()).toBe(NO_MISSES);
    startMissRecord(); readStruct(dat, 1); readStruct(dat, 2);
    const rec = takeMissRecord();
    expect(rec).not.toBe(NO_MISSES);
    expect([...rec.keys()]).toEqual([2]);
    expect(rec.get(2)).toBe(dat);
    expect(NO_MISSES.size).toBe(0);
  });

  it('surfacesPending does not read (so does not copy) a Surface the dat says is resident', () => {
    const r = texRig();
    const portal = (r.lib as unknown as { src: { portal: StreamedDat } }).src.portal;
    const reads = portal.reads;
    expect(r.lib.surfacesPending([SURF])).toBe(false);
    expect(portal.reads).toBe(reads);
  });

  it('a binding that waited for its texture and then finds its Surface gone stops counting as waiting (no leak in the awaiting counter)', () => {
    const r = texRig();
    r.lib.surfaceBinding(SURF, false);
    const lib = r.lib as unknown as { awaiting: number; src: { portal: StreamedDat } };
    expect(lib.awaiting).toBe(1);
    lib.src.portal.files.delete(SURF);
    r.lib.retryOnArrival();
    expect(lib.awaiting).toBe(0);
  });

  it('PIN: every undo restamps an orphan mesh: undone again later, it survives until MISS_GIVE_UP_MS after the LAST undo', () => {
    let now = 1000;
    setMissClock(() => now);
    const A = 0x01000010, B = 0x01000011, DEG = 0x34000010;
    const degrade = (): ArrayBuffer => {
      const b = new ArrayBuffer(8 + 2 * 20), dv = new DataView(b);
      dv.setUint32(0, DEG, true); dv.setUint32(4, 2, true);
      [A, B].forEach((g, k) => { dv.setUint32(8 + k * 20, g, true); dv.setFloat32(8 + k * 20 + 8, 10 * (k + 1), true); dv.setFloat32(8 + k * 20 + 12, 5 * (k + 1), true); dv.setFloat32(8 + k * 20 + 16, 20 * (k + 1), true); });
      return b;
    };
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const portal = new StreamedDat().add(0x08000001, surfaceFile(0, 0), true).add(A, gfxObjFile(A, DEG), true).add(DEG, degrade(), true).add(B, gfxObjFile(B));
    const lib = new ModelLib({ portal: portal as never }, a.arena!, a.textures!, a.surfaces!);
    expect(lib.chainFor(A, false)).toBe(-1);
    now += Math.floor(MISS_GIVE_UP_MS * 1.5);
    expect(lib.chainFor(A, false)).toBe(-1);                  // asked again, undone again: restamped
    now += Math.floor(MISS_GIVE_UP_MS * 0.6);
    lib.collect(0);
    expect(lib.stats.meshes).toBe(1);                         // 0.6 windows after the last undo, 2.1 after the first
    now += MISS_GIVE_UP_MS;
    lib.collect(0);
    expect(lib.stats.meshes).toBe(0);
  });

  it('PIN: meshes left at no references by an undone chain are swept by collect() once nobody asked again in MISS_GIVE_UP_MS, and reused when the retry comes in time', () => {
    let now = 1000;
    setMissClock(() => now);
    const A = 0x01000010, B = 0x01000011, DEG = 0x34000010;
    const degrade = (): ArrayBuffer => {
      const b = new ArrayBuffer(8 + 2 * 20), dv = new DataView(b);
      dv.setUint32(0, DEG, true); dv.setUint32(4, 2, true);
      [A, B].forEach((g, k) => { dv.setUint32(8 + k * 20, g, true); dv.setFloat32(8 + k * 20 + 8, 10 * (k + 1), true); dv.setFloat32(8 + k * 20 + 12, 5 * (k + 1), true); dv.setFloat32(8 + k * 20 + 16, 20 * (k + 1), true); });
      return b;
    };
    const mk = () => {
      const fake = createFakeGl();
      const a = new Acgl2({ gl: fake.gl });
      expect(a.finishPrograms()).toBeNull();
      const portal = new StreamedDat().add(0x08000001, surfaceFile(0, 0), true).add(A, gfxObjFile(A, DEG), true).add(DEG, degrade(), true).add(B, gfxObjFile(B));
      return { portal, lib: new ModelLib({ portal: portal as never }, a.arena!, a.textures!, a.surfaces!) };
    };
    const r = mk();
    expect(r.lib.chainFor(A, false)).toBe(-1); // the second level is on its way
    expect(r.lib.stats.meshes).toBe(1); // the first level's mesh is kept for the retry
    now += MISS_GIVE_UP_MS - 1000; r.lib.collect(0);
    expect(r.lib.stats.meshes).toBe(1);
    now += 2000; r.lib.collect(0);
    expect(r.lib.stats.meshes).toBe(0); // nobody asked again: freed (its arena range with it)
    // A retry in time reuses it.
    const r2 = mk();
    expect(r2.lib.chainFor(A, false)).toBe(-1);
    r2.portal.arrive(B);
    expect(r2.lib.chainFor(A, false)).toBeGreaterThanOrEqual(0);
    now += 10 * MISS_GIVE_UP_MS; r2.lib.collect(0);
    expect(r2.lib.stats.meshes).toBe(2); // held by the chain: never swept
  });

  it('PIN: a degrade level whose GfxObj missed builds no chain now, and the chain holds BOTH levels once its file lands (not one level for good)', () => {
    const A = 0x01000010, B = 0x01000011, DEG = 0x34000010;
    const degrade = (): ArrayBuffer => {
      const b = new ArrayBuffer(8 + 2 * 20), dv = new DataView(b);
      dv.setUint32(0, DEG, true); dv.setUint32(4, 2, true);
      [A, B].forEach((g, k) => { dv.setUint32(8 + k * 20, g, true); dv.setFloat32(8 + k * 20 + 8, 10 * (k + 1), true); dv.setFloat32(8 + k * 20 + 12, 5 * (k + 1), true); dv.setFloat32(8 + k * 20 + 16, 20 * (k + 1), true); });
      return b;
    };
    const mk = (levelBResident: boolean) => {
      const fake = createFakeGl();
      const a = new Acgl2({ gl: fake.gl });
      expect(a.finishPrograms()).toBeNull();
      const portal = new StreamedDat().add(0x08000001, surfaceFile(0, 0), true).add(A, gfxObjFile(A, DEG), true).add(DEG, degrade(), true).add(B, gfxObjFile(B), levelBResident);
      return { portal, lib: new ModelLib({ portal: portal as never }, a.arena!, a.textures!, a.surfaces!) };
    };
    // CONTROL: with both levels resident the chain is built at once, with a mesh for each level.
    const c0 = mk(true);
    const ok = c0.lib.chainFor(A, false);
    expect(ok).toBeGreaterThanOrEqual(0);
    expect(Array.from(c0.lib.chains[ok].levelMesh).every((m) => m >= 0)).toBe(true);
    expect(c0.lib.chains[ok].levelMesh.length).toBe(2);
    // The level-1 GfxObj missed: no chain (a chain cached now would draw level 0 only, for good) ...
    const r = mk(false);
    expect(r.lib.chainFor(A, false)).toBe(-1);
    expect(r.lib.chains.filter((c) => c && !c.dead).length).toBe(0);
    expect(r.lib.chainFor(A, false)).toBe(-1); // ... and asking again before the file lands is not remembered as absent
    // ... and when its file lands the chain is built with BOTH levels, the second a mesh of its own.
    r.portal.arrive(B);
    const got = r.lib.chainFor(A, false);
    expect(got).toBeGreaterThanOrEqual(0);
    const lv = Array.from(r.lib.chains[got].levelMesh);
    expect(lv.length).toBe(2);
    expect(lv[0]).toBeGreaterThanOrEqual(0);
    expect(lv[1]).toBeGreaterThanOrEqual(0);
    expect(lv[1]).not.toBe(lv[0]);
  });
});

describe('DatDatabase.isResident: the peek the poll uses', () => {
  const source = (isResident?: (id: number) => boolean): DatResidentSource => ({
    kind: 'resident', header: { blockSize: 0x400, dataSet: 0, dataSubset: 0, masterMapId: 0 },
    get: () => null, has: (id) => id === 1 || id === 2, listIds: () => [1, 2], count: 2, sizeOf: () => -1, ...(isResident ? { isResident } : {}),
  });
  it('answers from the store for a streamed dat, and null (cannot say) when the source has no peek', () => {
    const here = new Set([1]);
    const db = new DatDatabase(source((id) => here.has(id)));
    expect(db.isResident(1)).toBe(true);
    expect(db.isResident(2)).toBe(false);
    here.add(2);
    expect(db.isResident(2)).toBe(true);
    expect(new DatDatabase(source()).isResident(1)).toBeNull();
  });
});
