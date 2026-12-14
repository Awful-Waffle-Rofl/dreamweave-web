/**
 * acgl2 missing-content census counters on the acgl2 world's stats (`WorldStats`): `waterCellsDrawn` and `skyGradientDrawn` (the env-cell pair is in
 * tests/verify-acgl2-cell-frame.ts). Each has a positive control: it goes above 0 when the thing is listed and stays 0 when it is not. The expected values come from
 * the hand-built terrain words and the gradient state set here, never from the draw path's own output. No dats, fake GL.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
import { countWaterCells } from '../packages/acgl2/src/world/World.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const id = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xffff) >>> 0;
const WATER_TYPE = 0x10, LAND_TYPE = 0x01;

/** A CellLandblock file whose 81 terrain words all carry `terrainType` (bits 2-6), with flat heights. */
function landblockBytes(blockId: number, terrainType: number): ArrayBuffer {
  const buf = new ArrayBuffer(252);
  const dv = new DataView(buf);
  dv.setUint32(0, blockId, true);
  dv.setUint32(4, 0, true);
  for (let i = 0; i < 81; i++) dv.setUint16(8 + i * 2, terrainType << 2, true);
  for (let i = 0; i < 81; i++) dv.setUint8(8 + 162 + i, 10);
  return buf;
}

function world(typeOf: (blockId: number) => number, quiet?: { fake?: ReturnType<typeof createFakeGl> }): Acgl2 {
  const fake = createFakeGl();
  if (quiet) quiet.fake = fake;
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const region = {
    landDefs: { landHeightTable: new Float32Array(256).map((_, i) => i * 2) },
    terrainInfo: { landSurfaces: { texMerge: { terrainDesc: [], cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [], baseTexSize: 32 } } },
  };
  a.attachDats({ cell: { getFileData: (fileId: number) => landblockBytes(fileId, typeOf(fileId)) }, portal: { getFileData: () => null }, region } as unknown as Acgl2Dats);
  return a;
}

function topDown(x: number, z: number, height: number, frameNo = 1): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -x, -z, -height, 1]);
  const f = 1 / Math.tan((150 * Math.PI) / 360), near = 1, far = 40000;
  const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array([x, height, z]),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo,
  };
}

describe('countWaterCells', () => {
  const words = (f: (col: number, row: number) => number): number[] => { const t = new Array<number>(81).fill(0); for (let c = 0; c < 9; c++) for (let r = 0; r < 9; r++) t[c * 9 + r] = f(c, r) << 2; return t; };
  it('counts the cells whose base type is water: all 64, none, a single water vertex (a minority corner is land), and a half-block split (32 cells with four water corners; a 2-2 tie is land)', () => {
    expect(countWaterCells(words(() => WATER_TYPE))).toBe(64);
    expect(countWaterCells(words(() => LAND_TYPE))).toBe(0);
    expect(countWaterCells(words((c, r) => (c === 4 && r === 4 ? WATER_TYPE : LAND_TYPE)))).toBe(0);
    expect(countWaterCells(words((c) => (c >= 4 ? WATER_TYPE : LAND_TYPE)))).toBe(32);
  });
  it('is 0 for a missing or short terrain array', () => {
    expect(countWaterCells(undefined)).toBe(0);
    expect(countWaterCells([1, 2, 3])).toBe(0);
  });
});

describe('WorldStats.waterCellsDrawn', () => {
  const target = { framebuffer: null, width: 64, height: 64 };
  const centre = 0x80 * 192 + 96;
  it('is 64 per drawn all-water block and 0 for land (positive control and negative control)', () => {
    for (const [type, want] of [[WATER_TYPE, 128], [LAND_TYPE, 0]] as const) {
      const q: { fake?: ReturnType<typeof createFakeGl> } = {};
      const a = world(() => type, q);
      for (const bx of [0x80, 0x81]) expect(a.loadBlock(id(bx, 0x80), false)).toBe(true);
      a.beginFrame(topDown(centre + 96, centre, 3000));
      const from = q.fake!.log.length;
      a.drawOpaque(target);
      expect(a.world!.stats.blocksDrawn, `type ${type}`).toBe(2); // the land world was drawn too: its 0 is not an undrawn world
      // the counted land records reached GL: one record per block in the list, and drawElements ran (not only a counter bump)
      expect(a.world!.opaqueCount, `type ${type}`).toBeGreaterThanOrEqual(2);
      expect(q.fake!.since(from).filter((c) => c.name === 'drawElements').length, `type ${type}`).toBeGreaterThanOrEqual(1);
      expect(a.world!.stats.waterCellsDrawn, `type ${type}`).toBe(want);
    }
  });
  it('terrain attached but no current mesh: the block is drawn yet lists nothing and counts 0 water', () => {
    const q: { fake?: ReturnType<typeof createFakeGl> } = {};
    const a = world(() => WATER_TYPE, q);
    a.loadBlock(id(0x80, 0x80), false);
    const f = topDown(centre, centre, 3000);
    a.beginFrame(f);
    expect(a.world!.stats.waterCellsDrawn).toBe(64); // control: the same block counts while its mesh is current
    const baseline = a.world!.opaqueCount;
    expect(baseline).toBeGreaterThanOrEqual(1);
    const w = a.world as unknown as { terrain: Array<{ current: unknown } | null>; slotOf(id: number): number };
    w.terrain[w.slotOf(id(0x80, 0x80))]!.current = null;
    a.world!.cull(f);
    expect(a.world!.stats.blocksDrawn).toBe(1);
    expect(a.world!.stats.waterCellsDrawn).toBe(0);
    expect(a.world!.opaqueCount).toBeLessThan(baseline);
  });
  it('counts only the blocks in view and resets each frame', () => {
    const a = world((b) => (((b >>> 24) & 0xff) === 0x80 ? WATER_TYPE : LAND_TYPE));
    for (const bx of [0x80, 0x81]) a.loadBlock(id(bx, 0x80), false);
    a.beginFrame(topDown(centre + 96, centre, 3000));
    expect(a.world!.stats.waterCellsDrawn).toBe(64);
    a.beginFrame(topDown(centre + 100000, centre, 200, 2)); // looking far away from both blocks
    expect(a.world!.stats.blocksDrawn).toBe(0);
    expect(a.world!.stats.waterCellsDrawn).toBe(0);
  });
  it('a block that is dropped no longer counts', () => {
    const a = world(() => WATER_TYPE);
    a.loadBlock(id(0x80, 0x80), false);
    a.beginFrame(topDown(centre, centre, 3000));
    expect(a.world!.stats.waterCellsDrawn).toBe(64);
    a.unloadBlock(id(0x80, 0x80));
    a.beginFrame(topDown(centre, centre, 3000, 2));
    expect(a.world!.stats.waterCellsDrawn).toBe(0);
  });
  it('allocates nothing per frame (with a positive control for the probe)', () => {
    const q: { fake?: ReturnType<typeof createFakeGl> } = {};
    const a = world(() => WATER_TYPE, q);
    a.loadBlock(id(0x80, 0x80), false);
    const f = topDown(centre, centre, 3000);
    const once = (): void => { a.beginFrame(f); a.drawOpaque(target); };
    for (let i = 0; i < 6; i++) once();
    expect(a.world!.stats.waterCellsDrawn).toBe(64);
    q.fake!.setQuiet(true);
    const got = allocPerFrame(once, { frames: 500, warmup: 20_000 });
    let keep: unknown = null;
    const ctl = allocPerFrame(() => { once(); keep = { a: a.world!.opaqueCount, c: new Float64Array(4) }; }, { frames: 500, warmup: 20_000 });
    expect(keep).not.toBeNull();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(CONTROL_MIN_BYTES_PER_FRAME / 4);
  });
});

describe('WorldStats.skyGradientDrawn', () => {
  const TARGET = { framebuffer: null, width: 64, height: 48 };
  const quad = { p: [-1, -1, 1, 1, -1, 1, 0, 1, 1], i: [0, 1, 2] };
  function setup() {
    const r = rig();
    const g = r.a.skyGradient!;
    g.setGeometry(quad.p, quad.i);
    g.setState(5, 50, 5, 0.5, 0.6, 0.9, 10, 0.2, 0.3, 0.4, 2.5);
    const sky = (pass: 0 | 1 = 0): number => { r.a.beginFrame(frame([5, 50, 5])); return r.a.drawSky(TARGET, pass); };
    return { r, g, sky };
  }
  it('is 1 once the gradient draws and 0 while it is inactive, in pass 1, and on the next frame that does not draw it', () => {
    const { r, g, sky } = setup();
    g.active = false;
    sky();
    expect(r.w.stats.skyGradientDrawn).toBe(0);
    g.active = true;
    expect(sky()).toBe(1);
    expect(r.w.stats.skyGradientDrawn).toBe(1);
    sky(1);
    expect(r.w.stats.skyGradientDrawn).toBe(0); // pass 1 never draws it, and the frame reset the counter
    expect(sky()).toBe(1);
    expect(r.w.stats.skyGradientDrawn).toBe(1);
    g.active = false;
    sky();
    expect(r.w.stats.skyGradientDrawn).toBe(0);
  });
  it('stays 0 with no sphere handed over (active but nothing to draw)', () => {
    const r = rig();
    r.a.skyGradient!.active = true;
    r.a.beginFrame(frame([5, 50, 5]));
    expect(r.a.drawSky(TARGET, 0)).toBe(0);
    expect(r.w.stats.skyGradientDrawn).toBe(0);
  });
  it('a frame that never calls drawSky reports 0 even after a frame that did', () => {
    const { r, g, sky } = setup();
    g.active = true;
    sky();
    expect(r.w.stats.skyGradientDrawn).toBe(1);
    r.a.beginFrame(frame([5, 50, 5]));
    expect(r.w.stats.skyGradientDrawn).toBe(0);
  });
});
