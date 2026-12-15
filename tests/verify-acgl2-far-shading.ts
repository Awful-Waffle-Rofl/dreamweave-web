/**
 * acgl2 far shading (DreamWeave Enhanced `farShading`, docs/acgl2-dropped-enhanced.md section 10): a reduced (far) terrain block is lit from the full-resolution normals.
 * Each link of the path is pinned:
 *   1. the BUILD option: `buildTerrainGeometry(..., fullResNormals)` changes a reduced block's normals and nothing else, and off is the retail coarse normals (hand-derived goldens);
 *   2. the CONSUMER: the real World passes `FrameInput.farShading` to the build (a spy on the real `buildTerrainGeometry` over the Holtburg dats), and a cached mesh is not rebuilt;
 *   3. the host's rule (the effect) and that the frame input carries the record.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as Terrain from '../packages/acgl2/src/world/Terrain.js';
import { Acgl2, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
import { farLodBlock, type BlockLod, type LayerTexMerge } from '../packages/world-geom/src/index.js';
import { createFarShadingRecord } from '../packages/world-geom/src/records/farShading.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { FarShadingHost } from '../packages/renderer/src/dreamweave/acgl2/farShadingHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';

// The real build, observed: every call the World makes goes through this wrapper (the module namespace is the spy's home so World.ts's import sees it).
vi.mock('../packages/acgl2/src/world/Terrain.js', async (orig) => {
  const real = await orig<typeof import('../packages/acgl2/src/world/Terrain.js')>();
  return { ...real, buildTerrainGeometry: vi.fn(real.buildTerrainGeometry) };
});

const MERGE: LayerTexMerge = {
  terrainDesc: [{ terrainType: 1, terrainTex: { texGID: 0x05001401, texTiling: 1 } }] as LayerTexMerge['terrainDesc'],
  cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [],
};

describe('buildTerrainGeometry: the fullResNormals option', () => {
  // A flat block at height 0 with ONE raised vertex at grid point (1, 1) (raw 20 = 40 m). The side-1 block samples only the four corners, which are all height 0, so its coarse
  // normals are exactly straight along Y. The full-resolution grid has a hill next to corner (0, 0), so that corner's full-resolution normal tilts away from straight.
  const heights = new Array(81).fill(0);
  heights[1 * 9 + 1] = 20;
  const src = { landblockId: 0xa9b4ffff, heights, terrain: new Array(81).fill(0) };
  const far: BlockLod = farLodBlock('retail', 6, 0);
  const near: BlockLod = { sideCells: 8, dir: 0 as BlockLod['dir'] };

  it('the far offset used here is a reduced block', () => {
    expect(far.sideCells).toBeLessThan(8);
  });
  it('off (the default) is the retail coarse normals: a flat corner points exactly along Y', () => {
    const g = Terrain.buildTerrainGeometry(src, farLodBlock('retail', 9, 9), MERGE);
    const n = g.geom.normals;
    for (let v = 0; v < n.length / 3; v++) { expect(Math.abs(n[v * 3]), `x ${v}`).toBe(0); expect(Math.abs(n[v * 3 + 1]), `y ${v}`).toBe(1); expect(Math.abs(n[v * 3 + 2]), `z ${v}`).toBe(0); }
  });
  it('on: the corner beside the hill takes a tilted normal; control: off is flat there (so the tilt is the option, not the data)', () => {
    const lod = farLodBlock('retail', 9, 9);
    expect(lod.sideCells).toBe(1);
    const off = Terrain.buildTerrainGeometry(src, lod, MERGE, false).geom.normals;
    const on = Terrain.buildTerrainGeometry(src, lod, MERGE, true).geom.normals;
    expect(Math.abs(off[1])).toBe(1); // vertex 0 = grid (0, 0)
    expect(Math.abs(on[1])).toBeLessThan(0.99);
    expect(Math.hypot(on[0], on[1], on[2])).toBeCloseTo(1, 5);
    // the far corner (side, side) has no hill beside it: its full-resolution normal is straight too
    const last = (on.length / 3 - 1) * 3;
    expect(Math.abs(on[last + 1])).toBe(1);
  });
  it('on changes only the normals: positions, uvs, indices and the layer words are identical', () => {
    const lod = farLodBlock('retail', 9, 9);
    const a = Terrain.buildTerrainGeometry(src, lod, MERGE, false), b = Terrain.buildTerrainGeometry(src, lod, MERGE, true);
    expect(Array.from(b.geom.positions)).toEqual(Array.from(a.geom.positions));
    expect(Array.from(b.geom.uvs)).toEqual(Array.from(a.geom.uvs));
    expect(Array.from(b.geom.indices)).toEqual(Array.from(a.geom.indices));
    expect(Array.from(b.words)).toEqual(Array.from(a.words));
    expect([b.minY, b.maxY, b.side]).toEqual([a.minY, a.maxY, a.side]);
    expect(Array.from(b.geom.normals)).not.toEqual(Array.from(a.geom.normals));
  });
  it('a full-resolution block (side 8) is the same either way: it already has its own normals', () => {
    const a = Terrain.buildTerrainGeometry(src, near, MERGE, false), b = Terrain.buildTerrainGeometry(src, near, MERGE, true);
    expect(Array.from(b.geom.normals)).toEqual(Array.from(a.geom.normals));
  });
});

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const blockId = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xffff) >>> 0;

function topDown(x: number, z: number, height: number, frameNo: number, farShading: boolean | undefined): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -x, -z, -height, 1]);
  const f = 1 / Math.tan((120 * Math.PI) / 360), near = 1, far = 20000;
  const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array([x, height, z]),
    env: { sunDir: new Float32Array([0.3, 0.8, 0.4]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo, ...(farShading === undefined ? {} : { farShading }),
  };
}

vi.setConfig({ testTimeout: 300_000 });

describe.skipIf(!HAS_DATS)('the World hands FrameInput.farShading to the terrain build (Holtburg dats)', () => {
  let dats: Acgl2Dats;
  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    dats = { cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats;
  }, 300_000);

  const spy = Terrain.buildTerrainGeometry as unknown as ReturnType<typeof vi.fn>;
  const run = (farShading: boolean | undefined, frames: number): Acgl2 => {
    const a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
    for (let dx = -4; dx <= 4; dx++) for (let dy = -4; dy <= 4; dy++) a.loadBlock(blockId(0xa9 + dx, 0xb4 + dy), false);
    const target = { framebuffer: null, width: 32, height: 32 };
    for (let i = 0; i < frames; i++) { a.beginFrame(topDown(0xa9 * 192 + 96, 0xb4 * 192 + 96, 600, i + 1, farShading)); a.drawOpaque(target); a.drawAlpha(target); }
    return a;
  };
  const flags = (): boolean[] => spy.mock.calls.map((c) => c[3] as boolean);

  it('on: every block the frames build is built with fullResNormals true, including reduced ones; omitted: false', () => {
    spy.mockClear();
    const a = run(true, 40);
    expect(spy.mock.calls.length).toBeGreaterThan(20);
    expect(a.world!.farShading).toBe(true);
    expect(flags().every((f) => f === true)).toBe(true);
    expect(spy.mock.calls.some((c) => (c[1] as BlockLod).sideCells < 8), 'control: the run built at least one reduced block').toBe(true);
    spy.mockClear();
    const b = run(undefined, 40);
    expect(spy.mock.calls.length).toBeGreaterThan(20);
    expect(b.world!.farShading).toBe(false);
    expect(flags().every((f) => f === false)).toBe(true);
  });
  it('a key change takes effect for blocks built afterwards: already-built (cached) blocks are NOT rebuilt', () => {
    spy.mockClear();
    const a = run(false, 40);
    const built = spy.mock.calls.length;
    const target = { framebuffer: null, width: 32, height: 32 };
    spy.mockClear();
    for (let i = 0; i < 20; i++) { a.beginFrame(topDown(0xa9 * 192 + 96, 0xb4 * 192 + 96, 600, 100 + i, true)); a.drawOpaque(target); a.drawAlpha(target); }
    expect(a.world!.farShading).toBe(true);
    expect(spy.mock.calls.length, `no block that settled (${built} built) is rebuilt by the flip alone`).toBe(0);
    // a block loaded after the flip is built with it
    a.loadBlock(blockId(0xa9 + 6, 0xb4), false);
    for (let i = 0; i < 20; i++) { a.beginFrame(topDown(0xa9 * 192 + 96, 0xb4 * 192 + 96, 600, 200 + i, true)); a.drawOpaque(target); a.drawAlpha(target); }
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(flags().every((f) => f === true)).toBe(true);
  });
});

describe('the host: the switch and the frame input', () => {
  it('FarShadingHost follows the farShading effect and clears after the frame', () => {
    const record = createFarShadingRecord();
    const h = new FarShadingHost({ record });
    h.frame({ effects: { farShading: true } } as never); expect(record.on).toBe(true);
    h.frame({ effects: { farShading: false } } as never); expect(record.on).toBe(false);
    h.frame({ effects: { farShading: true } } as never); h.endFrame(); expect(record.on).toBe(false);
  });
  it('the frame input carries the record as FrameInput.farShading', () => {
    const record = createFarShadingRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), farShading: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true; expect(b.build(true).farShading).toBe(true);
    record.on = false; expect(b.build(true).farShading).toBe(false);
  });
});
