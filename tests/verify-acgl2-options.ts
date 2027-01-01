/**
 * Every retail graphics option row that affects what acgl2 draws, from the option to what acgl2 RECEIVES and DOES, changed at runtime (no reload).
 *
 * The chain under test is the host's real one: the real option classes (TextureSamplerPrefs, DegradeLod, DetailTexturing, TerrainManager +
 * TerrainRenderer + the feed hub) -> `acgl2OptionSources` / `FrameInputBuilder` (the host's per-frame answers) -> the real `Acgl2` on the fake GL
 * harness. main.ts only supplies the live objects; the README table in packages/acgl2 names each row's consumer.
 *
 * Rows covered here: Landscape Draw Distance, Landscape Texture Detail, Environment Texture Detail, Texture Filtering (mip filter, Sharp bias,
 * anisotropy), Degrade Distance, Adaptive Degrade (+ Bias), Distant Terrain Detail, and the carried-but-pending rows (Environment / Landscape
 * Detail Textures, Multiple Pass Alpha).
 */
import { TestCamera, TestLight } from './_harness/testNode.js';
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import { describe, expect, it } from 'vitest';
import {
  Acgl2, BatchTable, PIPE_MESH_OPAQUE, bucketBaseLevel, GlStateCache, TextureArrays,
  type ChainRec, type FrameInput, type MeshArena, type ModelStore,
} from '../packages/acgl2/src/index.js';
import { FRAME_BYTES, FRAME_OFFSET } from '../packages/acgl2/src/gl/Ubo.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { acgl2FrameSources } from '../packages/renderer/src/dreamweave/acgl2/optionSources.js';
import { Acgl2FeedHub, type Acgl2WorldFeed } from '../packages/renderer/src/dreamweave/acgl2/feed.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { ac1999LightCapsOf as ac1999LightCaps } from '../packages/world-geom/src/degrade.js';
import { DetailTexturing } from '../packages/renderer/src/models/DetailTexturing.js';
import { TextureSamplerPrefs, SHARP_MIP_LOD_BIAS } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import { TerrainStreamer } from '../packages/renderer/src/terrain/TerrainStreamer.js';
import { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';
import { LANDSCAPE_DRAW_DISTANCE_VALUES, normalizeLandscapeDrawDistance } from '../packages/renderer/src/world/LandscapeDrawDistance.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

// ------------------------------------------------------------------------------------------------------------------ the host-side rig

interface HostRig {
  fake: ReturnType<typeof createFakeGl>;
  a: Acgl2;
  prefs: TextureSamplerPrefs;
  degrade: DegradeLod;
  detail: DetailTexturing;
  state: { multiPassAlpha: boolean; farLodScheme: 'retail' | 'medium' | 'high'; farSceneryRow: boolean; rainDrops: boolean };
  /** The option rows as the install reads them. */
  sources: ReturnType<typeof acgl2FrameSources>;
  build: () => FrameInput;
}

function hostRig(opts: { ac1999LightPool?: boolean } = {}): HostRig {
  const fake = createFakeGl({ extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 16 });
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  // Own instances, never the module singletons: nothing leaks to or from another test class.
  const prefs = new TextureSamplerPrefs();
  prefs.setMaxAnisotropy(16);
  const degrade = new DegradeLod(null);
  const detail = new DetailTexturing();
  const state = { multiPassAlpha: false, farLodScheme: 'retail' as 'retail' | 'medium' | 'high', farSceneryRow: false, rainDrops: false };
  const camera = new TestCamera(60, 1.5, 0.5, 2000);
  camera.updateMatrixWorld();
  const sun = new TestLight();
  // The host's own source set, built from the real classes: what main.ts passes (acgl2FrameSources) is what is tested.
  const sources = acgl2FrameSources({
    degrade, textures: prefs, detail, ac1999LightPool: opts.ac1999LightPool,
    farLodScheme: () => state.farLodScheme, farSceneryRow: () => state.farSceneryRow, rainDrops: () => state.rainDrops, multiPassAlpha: () => state.multiPassAlpha, highResDb: () => null,
  });
  const builder = new FrameInputBuilder({ camera: recordOfCamera(camera), ...sources });
  return { fake, a, prefs, degrade, detail, state, sources, build: () => builder.build(true) };
}

const frameFloats = (r: HostRig): Float32Array => {
  const bytes = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!;
  return new Float32Array(bytes.buffer, bytes.byteOffset, FRAME_BYTES / 4);
};

const img = (w: number, h: number): Uint8Array => new Uint8Array(w * h * 4).fill(100);

describe('the rows the install joins with a knob', () => {
  it('Distant Trees and the preset\'s rain drops are passed through, read live', () => {
    const r = hostRig(), seen = () => [r.sources.farSceneryRow?.(), r.sources.rainDrops?.()];
    expect(seen()).toEqual([false, false]);
    r.state.rainDrops = true; expect(seen()).toEqual([false, true]);
    r.state.rainDrops = false; r.state.farSceneryRow = true; expect(seen()).toEqual([true, false]);
  });
});

// ------------------------------------------------------------------------------------------------------------------ TextureArrays

describe('acgl2 TextureArrays: mip filter and base level', () => {
  function arraysRig() {
    const fake = createFakeGl({ extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 16 });
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, {});
    return { fake, arrays };
  }
  const param = (fake: ReturnType<typeof createFakeGl>, name: string): number[] => fake.textures.map((t) => t.params[String(fake.gl[name as 'TEXTURE_BASE_LEVEL'])]).filter((v) => v !== undefined);

  it('the retail floor: the largest shift <= the wanted one that keeps both sides at or above min_tex_size (8), within the mip chain', () => {
    expect(bucketBaseLevel(64, 64, 0, 7)).toBe(0);
    expect(bucketBaseLevel(64, 64, 2, 7)).toBe(2);
    expect(bucketBaseLevel(64, 64, 9, 7)).toBe(3); // 64 >> 3 = 8 is the floor
    expect(bucketBaseLevel(16, 16, 3, 5)).toBe(1);
    expect(bucketBaseLevel(8, 8, 3, 4)).toBe(0); // already at the floor
    expect(bucketBaseLevel(4, 4, 3, 3)).toBe(0); // under the floor: a side already smaller keeps its size
    expect(bucketBaseLevel(256, 8, 3, 9)).toBe(0); // one side at the floor: no shift (a base level cannot change the aspect ratio)
  });

  it('the base shift is a live base level on every existing texture and on ones made later, set once, and costs no GL while it holds', () => {
    const r = arraysRig();
    r.arrays.acquire('a', { width: 64, height: 64 }, img(64, 64));
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_BASE_LEVEL')).toEqual([]); // the default level 0 is never written
    r.arrays.setBaseShift(2);
    const from = r.fake.log.length;
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_BASE_LEVEL')).toEqual([2]);
    expect(r.fake.since(from).filter((c) => c.name === 'texParameteri').length).toBe(1);
    const quiet = r.fake.log.length;
    r.arrays.setBaseShift(2);
    r.arrays.flush();
    expect(r.fake.log.length).toBe(quiet);
    r.arrays.acquire('b', { width: 128, height: 128 }, img(128, 128)); // made after: gets the level at creation
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_BASE_LEVEL')).toEqual([2, 2]);
    r.arrays.setBaseShift(0); // back to full size
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_BASE_LEVEL')).toEqual([0, 0]);
    expect(r.arrays.baseLevelOf(0)).toBe(0);
  });

  it('an invalid shift is 0; a context loss gives the recreated texture its level again', () => {
    const r = arraysRig();
    r.arrays.setBaseShift(Number.NaN); expect(r.arrays.baseShift).toBe(0);
    r.arrays.setBaseShift(-3); expect(r.arrays.baseShift).toBe(0);
    r.arrays.setBaseShift(1.9); expect(r.arrays.baseShift).toBe(1);
    r.arrays.acquire('a', { width: 64, height: 64 }, img(64, 64));
    r.arrays.flush();
    r.arrays.contextLost();
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_BASE_LEVEL')).toEqual([1, 1]); // both GL textures (the lost one and the new one) carry it
  });

  it('the mip filter: linear (default) / nearest / none are the three minification filters, set live, once per change', () => {
    const r = arraysRig();
    const gl = r.fake.gl;
    r.arrays.acquire('a', { width: 16, height: 16 }, img(16, 16));
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MIN_FILTER')).toEqual([gl.LINEAR_MIPMAP_LINEAR]);
    r.arrays.setMipFilter('nearest');
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MIN_FILTER')).toEqual([gl.LINEAR_MIPMAP_NEAREST]);
    r.arrays.setMipFilter('none');
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MIN_FILTER')).toEqual([gl.LINEAR]);
    const quiet = r.fake.log.length;
    r.arrays.setMipFilter('none');
    r.arrays.flush();
    expect(r.fake.log.length).toBe(quiet);
    r.arrays.setMipFilter('bogus' as never);
    expect(r.arrays.mipFilter).toBe('linear');
    for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) { // names every object inherits are not filters
      r.arrays.setMipFilter(inherited as never);
      expect(r.arrays.mipFilter, inherited).toBe('linear');
    }
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MIN_FILTER')).toEqual([gl.LINEAR_MIPMAP_LINEAR]); // every unknown name, inherited ones included, is the default 'linear' on the texture too
    const held = r.fake.log.length;
    r.arrays.flush();
    expect(r.fake.log.length, 'a held filter costs no GL').toBe(held);
    r.arrays.setMipFilter('nearest');
    r.arrays.acquire('b', { width: 32, height: 32 }, img(32, 32)); // made while nearest is wanted
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MIN_FILTER')).toEqual([gl.LINEAR_MIPMAP_NEAREST, gl.LINEAR_MIPMAP_NEAREST]);
  });

  it('the retail chain length: the sampler may use 4 mip levels from the top level (ImgTex::CreateD3DTexture @ 0053edb0), live, and not at all by default', () => {
    const r = arraysRig();
    r.arrays.acquire('big', { width: 64, height: 64 }, img(64, 64)); // 7 levels
    r.arrays.acquire('tiny', { width: 8, height: 8 }, img(8, 8)); // 4 levels: the cap reaches the end of its chain
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MAX_LEVEL')).toEqual([]); // no cap by default: the GL default samples the whole stored chain
    r.arrays.setMaxMipLevels(4);
    r.arrays.flush();
    expect(r.arrays.maxMipLevels).toBe(4);
    expect(param(r.fake, 'TEXTURE_MAX_LEVEL')).toEqual([3]); // the 64 px texture: levels 0..3 (64, 32, 16, 8 px); the 8 px one already ends at level 3
    expect([0, 1].map((b) => r.arrays.maxLevelOf(b))).toEqual([3, 3]);
    r.arrays.setBaseShift(2); // the top level is now level 2 (16 px): four levels from it are 2..5
    r.arrays.flush();
    expect(r.arrays.maxLevelOf(0)).toBe(5);
    expect(param(r.fake, 'TEXTURE_MAX_LEVEL')).toEqual([5]);
    const quiet = r.fake.log.length;
    r.arrays.flush();
    expect(r.fake.log.length).toBe(quiet);
    r.arrays.setMaxMipLevels(0); // back to the whole stored chain
    r.arrays.flush();
    expect(param(r.fake, 'TEXTURE_MAX_LEVEL')).toEqual([6]);
    r.arrays.setMaxMipLevels(Number.NaN);
    expect(r.arrays.maxMipLevels).toBe(0);
  });

  it('acgl2 caps the model and surface arrays at retail\'s 4 levels', () => {
    const r = hostRig();
    expect(r.a.textures!.maxMipLevels).toBe(4);
  });
});

// ------------------------------------------------------------------------------------------------------------------ Texture Filtering

describe('Texture Filtering row reaches acgl2 (mip filter, Sharp bias, anisotropy), live', () => {
  it('Bilinear / Trilinear / Sharp / Anisotropic: what the texture arrays and the Frame block hold after each change', () => {
    const r = hostRig();
    r.a.textures!.acquire('t', { width: 16, height: 16 }, img(16, 16));
    const gl = r.fake.gl;
    const arrayTextures = () => r.fake.textures.filter((t) => t.storage !== null && t.storage[0] === gl.TEXTURE_2D_ARRAY); // the model / surface arrays; the palette and light textures keep their own filters
    const minFilters = (): number[] => arrayTextures().map((t) => t.params[String(gl.TEXTURE_MIN_FILTER)]);
    const frame = (): void => { r.a.beginFrame(r.build()); r.a.textures!.flush(); };
    // Trilinear (the retail default, value 1)
    r.prefs.set({ textureFiltering: 1 });
    frame();
    expect(r.a.textures!.mipFilter).toBe('linear');
    expect(r.a.textures!.anisotropy).toBe(1);
    expect(frameFloats(r)[FRAME_OFFSET.mipBias]).toBe(0);
    expect(minFilters()).toEqual([gl.LINEAR_MIPMAP_LINEAR]);
    // Bilinear (0): the mip filter drops to POINT
    r.prefs.set({ textureFiltering: 0 });
    frame();
    expect(r.a.textures!.mipFilter).toBe('nearest');
    expect(minFilters()).toEqual([gl.LINEAR_MIPMAP_NEAREST]);
    expect(frameFloats(r)[FRAME_OFFSET.mipBias]).toBe(0);
    // Sharp (2): linear mips plus the -1.4 LOD bias in the Frame block
    r.prefs.set({ textureFiltering: 2 });
    frame();
    expect(r.a.textures!.mipFilter).toBe('linear');
    expect(minFilters()).toEqual([gl.LINEAR_MIPMAP_LINEAR]);
    expect(frameFloats(r)[FRAME_OFFSET.mipBias]).toBeCloseTo(SHARP_MIP_LOD_BIAS, 5);
    expect(r.a.textures!.anisotropy).toBe(1);
    // Anisotropic (3): the device cap, and the bias is back to 0
    r.prefs.set({ textureFiltering: 3 });
    frame();
    expect(r.a.textures!.anisotropy).toBe(16);
    expect(frameFloats(r)[FRAME_OFFSET.mipBias]).toBe(0);
    // Enhanced's anisotropy boost reaches acgl2 through the same source
    r.prefs.set({ textureFiltering: 1 });
    r.prefs.setAnisotropyBoost(true);
    frame();
    expect(r.a.textures!.anisotropy).toBe(16);
  });


  it('the 1999 era rule (bilinear, no mips) is the "none" mip filter and bias 0, whatever Texture Filtering holds', () => {
    const p = new TextureSamplerPrefs();
    p.set({ textureFiltering: 2 });
    p.setSamplingRule('bilinearNoMips');
    expect(p.effectiveMipFilter()).toBe('none');
    expect(p.mipLodBias).toBe(0);
    expect(p.effectiveAnisotropy()).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------ texture detail rows

describe('Landscape / Environment Texture Detail rows reach acgl2, live', () => {
  it('Landscape Texture Detail: the terrain texture coordinates per cell in the Frame block (merged size / 512) for every menu value', () => {
    const r = hostRig();
    const expected: Array<[number, number]> = [[4, 0.125], [3, 0.5], [2, 1], [1, 2], [0, 2]]; // Very Low .. Very High: 64, 256, 512, 1024, 1024 px per cell
    for (const [level, scale] of expected) {
      r.prefs.set({ landscapeTextureDetail: level });
      r.a.beginFrame(r.build());
      expect(frameFloats(r)[FRAME_OFFSET.landTexScale], `level ${level}`).toBe(scale);
    }
  });

  it('Environment Texture Detail: the base level of the model / surface arrays, floored at the retail minimum, never on a texture already at it', () => {
    const r = hostRig();
    r.a.textures!.acquire('big', { width: 64, height: 64 }, img(64, 64));
    r.a.textures!.acquire('mid', { width: 16, height: 16 }, img(16, 16));
    r.a.textures!.acquire('tiny', { width: 8, height: 8 }, img(8, 8));
    const levels = (): number[] => [0, 1, 2].map((b) => r.a.textures!.baseLevelOf(b));
    // menu values [Very Low 4, Low 3, Medium 2, High 1, Very High 0] -> shifts [3, 2, 1, 0, 0] relative to the High default
    const expected: Array<[number, number, number[]]> = [[4, 3, [3, 1, 0]], [3, 2, [2, 1, 0]], [2, 1, [1, 1, 0]], [1, 0, [0, 0, 0]], [0, 0, [0, 0, 0]]];
    for (const [level, shift, base] of expected) {
      r.prefs.set({ environmentTextureDetail: level });
      r.a.beginFrame(r.build());
      r.a.textures!.flush();
      expect(r.a.textures!.baseShift, `level ${level}`).toBe(shift);
      expect(levels(), `level ${level}`).toEqual(base);
      const written = r.fake.textures.filter((t) => t.storage !== null && t.storage[0] === r.fake.gl.TEXTURE_2D_ARRAY).map((t) => t.params[String(r.fake.gl.TEXTURE_BASE_LEVEL)] ?? 0);
      expect(written.length, `level ${level}`).toBe(3); // one array per size bucket, each holding the level its bucket resolved to
      expect([...written].sort(), `level ${level}`).toEqual([...base].sort()); // the arrays are created in bucket order, but the pin is the set of levels
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------ degrade rows

describe('Degrade Distance / Adaptive Degrade (+ Bias) rows reach acgl2: the picked level changes', () => {
  const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
  function degradeRig(opts: { ac1999LightPool?: boolean } = {}) {
    const r = hostRig(opts);
    const w = r.a.world!;
    const batches = new BatchTable();
    const meshes: Array<{ batchStart: number; batchEnd: number; ordered: boolean; cx: number; cy: number; cz: number; radius: number; triangles: number }> = [];
    const chains: ChainRec[] = [];
    const geoms: Array<{ geom: Parameters<MeshArena['add']>[0]; resolve: (s: number) => { slot: number; list: 'opaque' | 'clip' | 'alpha' }; row: number }> = [];
    const store: ModelStore = {
      batches, meshes, chains,
      rebuildArena(arena) { for (const g of geoms) { const rec = arena.add(g.geom, g.resolve); rec.batches.forEach((b, k) => { batches.first[g.row + k] = b.firstIndex; batches.count[g.row + k] = b.count; }); } },
    };
    w.store = store;
    const addMesh = (nTri: number): number => {
      const positions = new Float32Array(nTri * 9), normals = new Float32Array(nTri * 9), uvs = new Float32Array(nTri * 6), indices = new Uint16Array(nTri * 3);
      const surf: number[] = [];
      for (let t = 0; t < nTri; t++) { positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0], t * 9); for (let k = 0; k < 3; k++) normals[t * 9 + k * 3 + 1] = 1; indices.set([t * 3, t * 3 + 1, t * 3 + 2], t * 3); surf.push(t); }
      const geom = { positions, normals, uvs, indices, surfaceIndices: surf };
      const resolve = (s: number): { slot: number; list: 'opaque' | 'clip' | 'alpha' } => ({ slot: s, list: 'opaque' });
      const rec = r.a.arena!.add(geom, resolve);
      const start = batches.n;
      geoms.push({ geom, resolve, row: start });
      for (const b of rec.batches) batches.push(PIPE_MESH_OPAQUE, 0, b.surfaceSlot, b.firstIndex, b.count);
      meshes.push({ batchStart: start, batchEnd: batches.n, ordered: false, cx: 0, cy: 0, cz: 0, radius: 1, triangles: nTri });
      return meshes.length - 1;
    };
    const near = addMesh(1), far = addMesh(2);
    // Level 0 draws one batch, level 1 two: the opaque record count says which level was picked.
    chains.push({ gfxId: 0x01000001, degrades: [lod(1, 0, 100, 200), lod(2, 100, 1e9, 1e9)], levelMesh: Int32Array.from([near, far]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: near, key: 0, refs: 0, dead: false });
    const slot = w.addBlock(0x00000000);
    w.addPart(slot, 0, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 96, 0, 100, 1]), 96, 0, 100, 1); // a building part: its own distance decides
    // The host frame carries the option answers; the camera pose (distance 140 from the part, looking down +z) is the harness's.
    const f = 1 / Math.tan((60 * Math.PI) / 360), n = 0.5, fa = 2000, asp = 1.5;
    const proj = new Float32Array([f / asp, 0, 0, 0, 0, f, 0, 0, 0, 0, (fa + n) / (n - fa), -1, 0, 0, (2 * fa * n) / (n - fa), 0]);
    // `dist` is how far the viewer stands from the part (z 100), default 140 m.
    const levelCount = (dist = 140, over: { objectDistance2dSq?: number } = {}): number => {
      const cam = [96, 0, 100 - dist];
      const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, -cam[0], -cam[1], cam[2], 1]);
      const fr = { ...r.build(), ...over, view, proj, cameraPos: new Float64Array(cam) };
      w.cull(fr);
      return w.opaqueCount;
    };
    return { r, levelCount, world: w };
  }

  it('Degrade Distance: the slider shifts every level threshold out (the part at 140 m counts as 140 - DD): far level at 0 and 30, near level from 50', () => {
    const { r, levelCount } = degradeRig();
    r.degrade.setPrefs({ adaptiveDegrade: false, adaptiveDegradeBias: 0, degradeDistance: 0 });
    expect(levelCount()).toBe(2); // 140 m is past level 0's 100 m ideal distance
    r.degrade.setPrefs({ degradeDistance: 30 });
    expect(r.degrade.effectiveDegradeDistance).toBe(30);
    expect(levelCount()).toBe(2); // 110 m: still past it
    r.degrade.setPrefs({ degradeDistance: 50 });
    expect(r.degrade.effectiveDegradeDistance).toBe(50);
    expect(levelCount()).toBe(1); // 90 m: level 0
    r.degrade.setPrefs({ degradeDistance: 0, adaptiveDegradeBias: 1 });
    expect(levelCount()).toBe(1); // bias +1 pushes level 0 out to its max distance (200 m): 140 m is level 0
    r.degrade.setPrefs({ degradeDistance: 100 });
    r.degrade.degradeDistanceShift = false; // an era with no Degrade Distance shift sends 0
    expect(r.degrade.effectiveDegradeDistance).toBe(0);
  });

  it('Adaptive Degrade Bias: with Adaptive Degrade off the slider IS the bias acgl2 picks the level with (+1 near, -1 far)', () => {
    const { r, levelCount } = degradeRig();
    r.degrade.setPrefs({ adaptiveDegrade: false, degradeDistance: 0, adaptiveDegradeBias: 1 });
    expect(levelCount()).toBe(1);
    r.degrade.setPrefs({ adaptiveDegradeBias: -1 });
    expect(levelCount()).toBe(2);
    r.degrade.setPrefs({ adaptiveDegradeBias: 1 });
    expect(levelCount()).toBe(1);
  });

  it('Adaptive Degrade: switching it on hands acgl2 the controller\'s deg_mul instead of the slider', () => {
    const { r, levelCount } = degradeRig();
    r.degrade.setPrefs({ adaptiveDegrade: false, degradeDistance: 0, adaptiveDegradeBias: 1 });
    expect(r.build().degMul).toBe(1);
    expect(levelCount()).toBe(1);
    r.degrade.setPrefs({ adaptiveDegrade: true });
    expect(r.build().degMul).toBe(r.degrade.controller.degMul);
    expect(r.build().degMul).not.toBe(1);
    expect(levelCount()).toBe(2); // the controller starts at 0: the far level at 140 m
  });

  // A5.4 (inside this describe: it shares `degradeRig`)
  describe('Adaptive Degrade end to end (A5.4): the host DegMulController\'s frame rate answer reaches acgl2 as FrameInput.degMul, the picked level and the object degrade distance', () => {
  /** acgl2's own `Render::object_distance_2dsq` of the last cull (World derives it from the frame's degMul; private, read as state the frame left). */
  const odSqOf = (w: unknown): number => (w as { odSq: number }).odSq;
  const tick = (d: { tick(dt: number): void }, fps: number, n: number): void => { for (let i = 0; i < n; i++) d.tick(1 / fps); };

  it('5 fps drives deg_mul to -1 (near parts degrade at 60 m), 60 fps back to +1 (a part at 190 m keeps level 0): degMul, level and object distance follow the controller each time', () => {
    const { r, levelCount, world } = degradeRig();
    r.degrade.setPrefs({ adaptiveDegrade: true, degradeDistance: 0 });
    expect(r.degrade.controller.degMul).toBe(0);
    expect(levelCount(60)).toBe(1); // deg_mul 0: level 0 reaches its 100 m ideal distance
    expect(odSqOf(world)).toBe(25); // retail starts object_distance_2dsq at 25.0 UNSQUARED ($E235 @ 007060c0) until the first CalcDegLevel update: the controller's value, not 625

    tick(r.degrade, 5, 40); // Render::CalcDegLevel @ 0054caf0: "very low" frame rate pushes deg_mul down 0.15 a frame to the clamp
    expect(r.degrade.controller.degMul).toBe(-1);
    expect(r.build().degMul).toBe(-1); // what acgl2 receives
    expect(levelCount(60)).toBe(2); // bias -1 pulls level 0's limit in to its min distance (0): even 60 m shows the far level
    expect(odSqOf(world)).toBe(64); // SetDegradeLevelInternal @ 0054c3c0: 8 m squared
    expect(odSqOf(world)).toBe(r.degrade.objectDistance2dSq); // and it is the controller's own value

    tick(r.degrade, 60, 440); // the smoothed rate climbs past 25 fps: "very high" pushes +0.1 a frame to the clamp
    expect(r.degrade.controller.degMul).toBe(1);
    expect(r.build().degMul).toBe(1);
    expect(levelCount(190)).toBe(1); // bias +1: level 0 reaches its max distance (200 m)
    expect(odSqOf(world)).toBe(2500); // 50 m squared
    expect(odSqOf(world)).toBe(r.degrade.objectDistance2dSq);

    tick(r.degrade, 5, 60); // and back: the chain is live both ways, not a one-way latch
    expect(r.degrade.controller.degMul).toBe(-1);
    expect(levelCount(60)).toBe(2);
    expect(odSqOf(world)).toBe(64);
  });

  it('object distance: acgl2 holds the value three compares with, for every Adaptive Degrade x slider x controller state (retail takes it from the controller, never from the bias slider)', () => {
    const { r, levelCount, world } = degradeRig();
    const stages: Array<[string, () => void]> = [
      ['startup', () => {}],
      ['5 fps', () => tick(r.degrade, 5, 40)],
      ['60 fps', () => tick(r.degrade, 60, 440)],
    ];
    const seen = new Set<number>(), seenParticle = new Set<number>(), seenMul = new Set<number>();
    for (const [name, advance] of stages) {
      r.degrade.setPrefs({ adaptiveDegrade: true, degradeDistance: 0 });
      advance();
      for (const adaptive of [true, false]) for (const slider of [-1, -0.5, 0, 0.5, 1]) {
        r.degrade.setPrefs({ adaptiveDegrade: adaptive, adaptiveDegradeBias: slider, degradeDistance: 0 });
        levelCount();
        const label = `${name}, adaptive ${adaptive}, slider ${slider}`;
        expect(odSqOf(world), label).toBe(r.degrade.objectDistance2dSq);
        expect(r.build().objectDistance2dSq, label).toBe(r.degrade.objectDistance2dSq);
        // the host mapping of the other two controller values (retail: SetDegradeLevelInternal sets all of them from deg_mul, never from the slider)
        expect(r.build().particleDistance2dSq, label).toBe(r.degrade.controller.particleDistance2dSq);
        expect(r.build().controllerDegMul, label).toBe(r.degrade.controller.degMul);
        seen.add(odSqOf(world)); seenParticle.add(r.build().particleDistance2dSq!); seenMul.add(r.build().controllerDegMul!);
      }
    }
    expect([...seenParticle].sort((x, y) => x - y)).toEqual([16, 64, 625]); // startup 16 unsquared, deg_mul -1 -> 8 m squared, +1 -> 25 m squared
    expect([...seenMul].sort((x, y) => x - y)).toEqual([-1, 0, 1]);
    expect([...seen].sort((x, y) => x - y)).toEqual([25, 64, 2500]); // startup 25, deg_mul -1 -> 8 m squared, +1 -> 50 m squared: the cases really differ
  });

  it('light caps: acgl2 holds the caps three reads (the controller\'s derived max static / dynamic lights) for every Adaptive Degrade x slider x controller state, never the slider\'s', () => {
    const { r } = degradeRig();
    const none = { ids: new Uint32Array(0), count: 0 };
    r.a.setCellFrame({ mode: 0, frameNo: 1, landscape: true, drawn: none, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: none, pool: none } as never);
    const capsOf = (): [number, number] => { const a = r.a as unknown as { maxStatic: number; maxDynamic: number }; return [a.maxStatic, a.maxDynamic]; };
    const stages: Array<[string, () => void]> = [
      ['startup', () => {}],
      ['5 fps', () => tick(r.degrade, 5, 40)],
      ['60 fps', () => tick(r.degrade, 60, 440)],
    ];
    const seen = new Set<string>();
    for (const [name, advance] of stages) {
      r.degrade.setPrefs({ adaptiveDegrade: true, degradeDistance: 0 });
      advance();
      for (const adaptive of [true, false]) for (const slider of [-1, -0.5, 0, 0.5, 1]) {
        r.degrade.setPrefs({ adaptiveDegrade: adaptive, adaptiveDegradeBias: slider, degradeDistance: 0 });
        r.a.beginFrame(r.build()); // the caps are read where cells are drawn, so a cell frame is active
        const want = r.degrade.controller.derived;
        expect(capsOf(), `${name}, adaptive ${adaptive}, slider ${slider}`).toEqual([want.maxStaticLights, Math.min(want.maxDynamicLights, 16)]);
        seen.add(capsOf().join('/'));
      }
    }
    expect([...seen].sort()).toEqual(['20/5', '40/7', '60/10']); // startup 40/7, deg_mul -1 -> 20/5, +1 -> 60/10: the cases really differ
  });

  it('light caps, 1999 era: with the host\'s 1999 light pool acgl2 holds the caps three reads (ac1999LightCaps: static trunc(20 + 10 p), dynamic trunc(7 + 3 p) / trunc(7 + 2 p)) for every Adaptive Degrade x slider x controller state; the era flips the same degMul cleanly both ways', () => {
    const { r } = degradeRig({ ac1999LightPool: true });
    const none = { ids: new Uint32Array(0), count: 0 };
    r.a.setCellFrame({ mode: 0, frameNo: 1, landscape: true, drawn: none, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: none, pool: none } as never);
    const capsOf = (): [number, number] => { const a = r.a as unknown as { maxStatic: number; maxDynamic: number }; return [a.maxStatic, a.maxDynamic]; };
    const stages: Array<[string, () => void]> = [['startup', () => {}], ['5 fps', () => tick(r.degrade, 5, 40)], ['60 fps', () => tick(r.degrade, 60, 440)]];
    const seen = new Set<string>();
    for (const [name, advance] of stages) {
      r.degrade.setPrefs({ adaptiveDegrade: true, degradeDistance: 0 });
      advance();
      for (const adaptive of [true, false]) for (const slider of [-1, 0, 1]) {
        r.degrade.setPrefs({ adaptiveDegrade: adaptive, adaptiveDegradeBias: slider, degradeDistance: 0 });
        const f = r.build();
        expect(f.ac1999LightCaps).toBe(true); // the host mapping of the flag
        r.a.beginFrame(f);
        const want = ac1999LightCaps(r.degrade.controller.degMul); // three's own function, over three's own controller value
        expect(capsOf(), `${name}, adaptive ${adaptive}, slider ${slider}`).toEqual([want.maxStaticLights, Math.min(want.maxDynamicLights, 16)]);
        seen.add(capsOf().join('/'));
      }
    }
    expect([...seen].sort()).toEqual(['10/5', '20/7', '30/10']); // startup 20/7, deg_mul -1 -> 10/5, +1 -> 30/10
    // the era flips at the same deg_mul: the cache keys on both
    const f = r.build();
    r.a.beginFrame({ ...f, ac1999LightCaps: false });
    expect(capsOf()).toEqual([60, 10]); // ToD / EoR rule at deg_mul +1
    r.a.beginFrame({ ...f, ac1999LightCaps: true });
    expect(capsOf()).toEqual([30, 10]);
    expect(hostRig().build().ac1999LightCaps).toBe(false); // a host without the 1999 pool
  });

  it('light caps follow the controller across frames with and without cells: a no-cells frame does not read them, and the next cells frame sees the controller\'s current value', () => {
    const { r } = degradeRig();
    const none = { ids: new Uint32Array(0), count: 0 };
    const cells = (): void => r.a.setCellFrame({ mode: 0, frameNo: 1, landscape: true, drawn: none, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: none, pool: none } as never);
    const capsOf = (): [number, number] => { const a = r.a as unknown as { maxStatic: number; maxDynamic: number }; return [a.maxStatic, a.maxDynamic]; };
    r.degrade.setPrefs({ adaptiveDegrade: true, degradeDistance: 0 });
    tick(r.degrade, 5, 40); // deg_mul -1
    r.a.beginFrame(r.build()); // no cell frame yet: the caps are not touched
    expect(capsOf()).toEqual([40, 7]);
    cells();
    r.a.beginFrame(r.build());
    expect(capsOf()).toEqual([20, 5]);
    r.a.clearCellFrame();
    tick(r.degrade, 60, 440); // deg_mul +1 while no cells are drawn
    r.a.beginFrame(r.build());
    expect(capsOf()).toEqual([20, 5]); // still the last cells frame's value: nothing reads it here
    cells();
    r.a.beginFrame(r.build());
    expect(capsOf()).toEqual([60, 10]); // the first cells frame after the change recomputes
  });

  it('a frame without the host value derives it from degMul, one with it uses it as given, and they switch cleanly both ways (no stale cache)', () => {
    const { r, levelCount, world } = degradeRig();
    r.degrade.setPrefs({ adaptiveDegrade: false, adaptiveDegradeBias: 1, degradeDistance: 0 });
    levelCount(140, { objectDistance2dSq: 49 });
    expect(odSqOf(world)).toBe(49);
    levelCount(140, { objectDistance2dSq: undefined });
    expect(odSqOf(world)).toBe(2500); // derived from degMul 1 (50 m squared)
    levelCount(140, { objectDistance2dSq: 49 });
    expect(odSqOf(world)).toBe(49);
    levelCount(140, { objectDistance2dSq: undefined });
    expect(odSqOf(world)).toBe(2500); // the same degMul as the frame before the host value: the derived value must come back
  });

  it('with Adaptive Degrade off the controller\'s ticks change nothing acgl2 receives: the slider is the bias', () => {
    const { r, levelCount } = degradeRig();
    r.degrade.setPrefs({ adaptiveDegrade: false, degradeDistance: 0, adaptiveDegradeBias: 0.5 });
    tick(r.degrade, 5, 40);
    expect(r.degrade.controller.degMul).toBe(0);
    expect(r.build().degMul).toBe(0.5);
    expect(levelCount(60)).toBe(1);
  });
});
});

// ------------------------------------------------------------------------------------------------------------------ Landscape Draw Distance

describe('Landscape Draw Distance row reaches acgl2: the set of blocks it is given', () => {
  function drawRig() {
    // The REAL TerrainManager and TerrainStreamer on flat synthetic landblocks (no dats), the real feed hub following the landblock events record, a recording feed standing in for the world.
    const loaded = new Set<number>();
    const feed: Acgl2WorldFeed = {
      loadBlock: (id) => { loaded.add(id); return true; },
      setObjectsLoaded: () => {},
      unloadBlock: (id) => { loaded.delete(id); },
    };
    const events = new LandblockEvents();
    const hub = new Acgl2FeedHub(undefined, events);
    hub.attach(feed);
    const manager = new TerrainManager({ loadRadius: 3 });
    manager.init({ hasFile: () => true, getReader: () => ({}) }, { read: () => ({ heights: new Array(81).fill(0), terrain: new Array(81).fill(0) }) as never });
    const streamer = new TerrainStreamer(manager, events);
    const x = 0x80 * 192 + 96, z = 0x80 * 192 + 96;
    // main.ts's applyLandscapeDrawDistance: the menu value, normalised, becomes the manager's radius, and the grid is re-run around the player.
    const choose = (menuValue: number): void => { manager.setLoadRadius(normalizeLandscapeDrawDistance(menuValue)); streamer.update(x, z); hub.sync(); };
    return { loaded, choose, hub };
  }

  it('every menu value is (2R+1)^2 blocks, growing and shrinking at runtime with the feed told exactly the difference', () => {
    const r = drawRig();
    const counts: number[] = [];
    for (const v of LANDSCAPE_DRAW_DISTANCE_VALUES.slice(0, 5)) { r.choose(v); counts.push(r.loaded.size); }
    expect(counts).toEqual(LANDSCAPE_DRAW_DISTANCE_VALUES.slice(0, 5).map((v) => (2 * v + 1) ** 2));
    const ids = (radius: number): number[] => { const out: number[] = []; for (let dx = -radius; dx <= radius; dx++) for (let dy = -radius; dy <= radius; dy++) out.push(TerrainManager.blockToFileId(0x80 + dx, 0x80 + dy)); return out.sort(); };
    expect([...r.loaded].sort()).toEqual(ids(15)); // Very High = 15
    r.choose(5); // back down to Low: the 11x11 window, the rest unloaded
    expect([...r.loaded].sort()).toEqual(ids(5));
    expect(r.hub.counts.landblocks).toBe(121);
  });

  it('an invalid or zero menu value is retail\'s default 8 (LScape::SetMidRadius refuses <= 0)', () => {
    const r = drawRig();
    r.choose(0);
    expect(r.loaded.size).toBe(17 * 17);
    r.choose(Number.NaN);
    expect(r.loaded.size).toBe(17 * 17);
  });
});

// ------------------------------------------------------------------------------------------------------------------ Distant Terrain Detail and the pending rows

describe('Distant Terrain Detail and the carried rows reach acgl2', () => {
  it('Distant Terrain Detail: the scheme in force reaches the world, and a change re-plans (the world holds the new scheme)', () => {
    const r = hostRig();
    expect(r.a.world!.farLodScheme).toBe('retail');
    for (const s of ['medium', 'high', 'retail'] as const) {
      r.state.farLodScheme = s;
      r.a.beginFrame(r.build());
      expect(r.a.world!.farLodScheme, s).toBe(s);
    }
  });

  it('Environment Detail Textures drives acgl2\'s building and env-cell detail (the Frame block\'s tilings); Landscape Detail Textures and Multiple Pass Alpha are carried into Acgl2.options', () => {
    const r = hostRig();
    const img = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(120) };
    r.a.detail!.set('building', { gid: 0x5001787, tiling: 3 }, img);
    r.a.detail!.set('environment', { gid: 0x5001788, tiling: 5 }, img);
    const tilings = (): number[] => { const f = frameFloats(r); return [f[FRAME_OFFSET.detailBuilding], f[FRAME_OFFSET.detailEnvironment]]; };
    r.a.beginFrame(r.build());
    expect(r.build().detailTexturing).toBe(true); // a fresh DetailTexturing: the option is on (the EoL default)
    expect(tilings()).toEqual([3, 5]);
    expect(r.a.options).toEqual({ landscapeDetailTextures: false, multiPassAlpha: false, multiPassAlphaDepthFirst: true }); // the 1999 landscape box is off
    r.detail.setEnabled(false); // the option off, live: both tilings drop to 0 in the Frame block
    r.state.multiPassAlpha = true;
    r.a.beginFrame(r.build());
    expect(r.build().detailTexturing).toBe(false);
    expect(tilings()).toEqual([0, 0]);
    expect(r.a.options).toEqual({ landscapeDetailTextures: false, multiPassAlpha: true, multiPassAlphaDepthFirst: true });
    r.detail.setEnabled(true);
    r.a.beginFrame(r.build());
    expect(tilings()).toEqual([3, 5]);
    r.detail.setLandscapeRule({ fadeMinZ: 0, fadeMaxZ: 1 });
    r.detail.setLandscapeEnabled(true);
    r.a.beginFrame(r.build());
    expect(r.a.options.landscapeDetailTextures).toBe(true); // carried only: acgl2 draws no landscape detail (retail's pass is off in the EoL client)
    // omitted fields are the field defaults (a host that sends none: the tools' smoke pages)
    const bare: FrameInput = { ...r.build() };
    delete bare.detailTexturing; delete bare.landscapeDetailTextures; delete bare.multiPassAlpha; delete bare.mipFilter; delete bare.mipBias; delete bare.environmentTextureShift; delete bare.farLodScheme;
    r.a.beginFrame(bare);
    expect(r.a.options).toEqual({ landscapeDetailTextures: true, multiPassAlpha: false, multiPassAlphaDepthFirst: true });
    expect(tilings()).toEqual([0, 0]); // an omitted detailTexturing draws what acgl2 drew before the option existed
    expect(r.a.textures!.mipFilter).toBe('linear');
    expect(r.a.textures!.baseShift).toBe(0);
    expect(r.a.world!.farLodScheme).toBe('retail');
    expect(frameFloats(r)[FRAME_OFFSET.mipBias]).toBe(0);
  });
});
