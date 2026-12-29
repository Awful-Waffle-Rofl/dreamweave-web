/**
 * The portal tunnel without the world: `tunnelFiles` (its files as plain data) and `createTunnelCore` (a viewport host with only the `mesh` program), against
 * the full `Acgl2` tunnel on the real dats. The dat blocks skip without the dats; the pipeline rows need none.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Acgl2, RECOMMENDED_DYNAMIC_PARTS, createTunnelCore, makeMeshPipelines, tunnelFiles,
  type Acgl2Dats, type FilterSpace, type PortalTunnel, type PortalTunnelFrame, type TextureArrays, type TunnelCore, type TunnelFiles,
} from '../packages/acgl2/src/index.js';
import { isClipCutout } from '../packages/acgl2/src/world/ModelLib.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { TEX_UNIT_ARRAY, TEX_UNIT_BLOCKS, TEX_UNIT_PARTS, TEX_UNIT_PART_UV, TEX_UNIT_SHADOW, TEX_UNIT_SURFACES, UBO_BINDING_FRAME, UBO_BINDING_HIGHLIGHT, UBO_BINDING_LIGHTS } from '../packages/acgl2/src/gl/Units.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { GfxObjDegradeInfo } from '../packages/dat-parser/src/file-types/GfxObjDegradeInfo.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import { SurfacePixelFormat, Texture } from '../packages/dat-parser/src/file-types/Texture.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { GOLDEN_PART_ROWS } from './_harness/acgl2ViewportGolden.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { ANISO_PNAME, createFakeGl, type FakeGl, type FakeGlOptions, type FakeTexture } from './_harness/acgl2FakeGl.ts';
import { lastFrameBlock } from './_harness/acgl2ViewportRig.ts';
import { frame as worldFrame } from './_harness/acgl2WorldRig.ts';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const W = 1280, H = 720;
const RECT = { x: 0, y: 0, width: W, height: H };
/** The golden clock readings, each with its own roll, fade ratio and field of view. */
const VIEWS: PortalTunnelFrame[] = Object.keys(GOLDEN_PART_ROWS).map((key, i) => ({
  nowMs: Number(key) * 1000,
  rollDeg: [0, 33.5, 180, 301, 77, 12, 340][i],
  viewDistanceRatio: [null, 1, 2.5, 120, 1000, null, 4][i],
  gameFovDeg: [undefined, undefined, 110, undefined, 90, 120, 100][i],
}));

describe('the mesh pipeline rows the full renderer and the tunnel core share', () => {
  it('the full table\'s mesh rows and the rows of makeMeshPipelines are retail\'s states, and the latter hold nothing else', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const full = a.standardPipelines()!;
    const rows = makeMeshPipelines(fake.gl, { mesh: full[0].program });
    expect(Object.keys(rows).map(Number)).toEqual([0, 1, 2, 6, 7, 8, 9]);
    const gl = fake.gl;
    const retail = [
      [0, true, gl.LESS, true, undefined, undefined],
      [1, true, gl.LESS, true, gl.ONE, gl.ONE_MINUS_SRC_ALPHA],
      [2, false, gl.LESS, true, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA],
      [2, false, gl.LESS, true, gl.SRC_ALPHA, gl.ONE],
      [2, false, gl.LESS, true, gl.ONE, gl.ONE],
      [2, false, gl.LESS, true, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA],
      [2, false, gl.LESS, true, gl.ONE_MINUS_SRC_ALPHA, gl.ONE],
    ];
    const state = (p: (typeof rows)[number]) => [p.pass, p.depthWrite, p.depthFunc, p.cullBack, p.blend?.src, p.blend?.dst];
    expect(Object.keys(rows).map((k) => state(full[Number(k)]))).toEqual(retail);
    expect(Object.keys(rows).map((k) => state(rows[Number(k)]))).toEqual(retail);
    for (const k of Object.keys(rows).map(Number)) {
      expect([rows[k].programMulti, rows[k].programFade, rows[k].programMultiFade], `row ${k} has no variant`).toEqual([undefined, undefined, undefined]);
      expect(rows[k].program, `row ${k}`).toBe(full[0].program);
    }
  });
});

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HAS_HIGHRES = HAS_DATS && existsSync(DAT_PATHS.highres);

interface Full { fake: FakeGl; a: Acgl2; tunnel: PortalTunnel }

/** Every GL object kind the core can make, as the fake names them: each one made must have been deleted. */
function expectAllFreed(fake: FakeGl): void {
  for (const kind of ['buffer', 'texture', 'program', 'shader', 'vao', 'sampler', 'framebuffer']) {
    expect(new Set(fake.deleted(kind)).size, kind).toBe(fake.created(kind).length);
  }
}

/** The enums a texture's state is made of. Each fake context numbers the ones it has no real value for as they are first read, so two are compared by NAME. */
const TEXTURE_ENUMS = [
  'TEXTURE_2D_ARRAY', 'RGBA8', 'SRGB8_ALPHA8', 'TEXTURE_MIN_FILTER', 'TEXTURE_MAG_FILTER', 'TEXTURE_WRAP_S', 'TEXTURE_WRAP_T', 'TEXTURE_BASE_LEVEL', 'TEXTURE_MAX_LEVEL',
  'LINEAR', 'NEAREST', 'LINEAR_MIPMAP_LINEAR', 'LINEAR_MIPMAP_NEAREST', 'CLAMP_TO_EDGE', 'REPEAT',
] as const;

/** One texture array bucket's GL state: its shape, how it was allocated and how it is sampled (filters, wrap, base and max level, anisotropy). */
function textureState(fake: FakeGl, arrays: TextureArrays, bucket: number) {
  const t = arrays.texture(bucket) as unknown as FakeTexture;
  const gl = fake.gl as unknown as Record<string, number>;
  const name = (v: unknown): unknown => TEXTURE_ENUMS.find((n) => gl[n] === v) ?? v;
  return { ...arrays.info(bucket), storage: t.storage!.map(name), params: Object.fromEntries(Object.entries(t.params).map(([k, v]) => [String(name(Number(k))), name(v)])) };
}

function fullTunnel(highRes: DatDatabase | null, gl: FakeGlOptions = {}, filterSpace?: FilterSpace): Full {
  const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
  const fake = createFakeGl(gl);
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, ...(filterSpace ? { textures: { filterSpace } } : {}) });
  expect(a.finishPrograms()).toBeNull();
  a.attachDats({ cell, portal, region, highRes } as unknown as Acgl2Dats);
  if (highRes) a.lib!.setHighRes(highRes); // what the first world frame does with the setting on
  return { fake, a, tunnel: a.createPortalTunnel({ ...RECT }) };
}

function coreTunnel(files: TunnelFiles): { fake: FakeGl; core: TunnelCore } {
  const fake = createFakeGl();
  return { fake, core: createTunnelCore(fake.gl, files, { width: W, height: H }) };
}

/** Everything one frame decides: the camera and light inputs, the Frame block, the sorted records, and per record its part row, surface row and texture size. */
function frameOf(fake: FakeGl, viewport: PortalTunnel['viewport'], parts: Float32Array, surfaces: Float32Array, info: (bucket: number) => unknown, from: number) {
  const records = viewport.recordsForTest();
  const all = [...records.opaque, ...records.alpha];
  const rows: number[][] = [], materials: number[][] = [], textures: unknown[] = [];
  for (let r = 0; r < all.length; r += 6) {
    const [, bucket, part, slot] = all.slice(r, r + 4);
    rows.push(Array.from(parts.slice(part * 16, part * 16 + 16)));
    materials.push(Array.from(surfaces.slice(slot * 8, slot * 8 + 8)));
    textures.push(info(bucket));
  }
  const f = viewport.lastFrame;
  return {
    camera: { view: Array.from(f.view), proj: Array.from(f.proj), cameraPos: Array.from(f.cameraPos), fov: f.fovDeg, near: f.near, aspect: f.aspect },
    light: { sunDir: Array.from(f.sunDir), sunColor: Array.from(f.sunColor), ambient: Array.from(f.ambient) },
    block: Array.from(lastFrameBlock(fake.log)!),
    opaque: Array.from(records.opaque), alpha: Array.from(records.alpha),
    rows, materials, textures,
    draws: fake.since(from).filter((c) => c.name === 'drawElements' || c.name === 'clear' || c.name === 'clearColor').map((c) => [c.name, ...c.args]),
    stats: { ...viewport.drawn },
  };
}

function fullFrame(full: Full, view: PortalTunnelFrame) {
  const from = full.fake.log.length;
  full.a.invalidateGlState();
  full.tunnel.render({ framebuffer: null }, view);
  return frameOf(full.fake, full.tunnel.viewport, full.a.parts!.tex.shadow as Float32Array, full.a.surfaces!.tex.shadow as Float32Array, (b) => textureState(full.fake, full.a.textures!, b), from);
}

function coreFrame(c: { fake: FakeGl; core: TunnelCore }, view: PortalTunnelFrame) {
  const from = c.fake.log.length;
  expect(c.core.draw(view)).not.toBeNull();
  const h = c.core.host;
  return frameOf(c.fake, c.core.viewport, h.parts.tex.shadow as Float32Array, h.surfaces.tex.shadow as Float32Array, (b) => textureState(c.fake, h.textures, b), from);
}

/** The level-0 bytes of every texture upload a context got, in a stable order. */
const uploads = (fake: FakeGl): string[] => fake.textures.flatMap((t) => t.uploads.filter((u) => u.w > 1 && u.d >= 1 && u.head).map((u) => `${u.level}:${u.w}x${u.h}:${u.bytes}:${u.head!.join(',')}`)).sort();

/**
 * What a draw of the `mesh` program needs bound, read off the whole call log at each `drawElements`: its three uniform blocks, its textures and the compare sampler
 * of its shadow sampler. The fake context does not refuse a draw with one missing; a real one does.
 */
function unboundAtDraws(fake: FakeGl): { draws: number; missing: string[] } {
  const blocks = new Map<unknown, unknown>(), samplers = new Map<unknown, unknown>(), textures = new Map<number, unknown>();
  const missing = new Set<string>();
  let unit = 0, draws = 0;
  for (const c of fake.log) {
    if (c.name === 'bindBufferBase') blocks.set(c.args[1], c.args[2]);
    else if (c.name === 'bindSampler') samplers.set(c.args[0], c.args[1]);
    else if (c.name === 'activeTexture') unit = (c.args[0] as number) - fake.gl.TEXTURE0;
    else if (c.name === 'bindTexture') textures.set(unit, c.args[1]);
    else if (c.name === 'drawElements') {
      draws++;
      for (const [name, b] of [['Frame', UBO_BINDING_FRAME], ['Lights', UBO_BINDING_LIGHTS], ['Highlight', UBO_BINDING_HIGHLIGHT]] as const) if (!blocks.get(b)) missing.add(`block ${name}`);
      for (const [name, u] of [['parts', TEX_UNIT_PARTS], ['partUv', TEX_UNIT_PART_UV], ['surfaces', TEX_UNIT_SURFACES], ['array', TEX_UNIT_ARRAY], ['blocks', TEX_UNIT_BLOCKS], ['shadow', TEX_UNIT_SHADOW]] as const) if (!textures.get(u)) missing.add(`texture ${name}`);
      if (!samplers.get(TEX_UNIT_SHADOW)) missing.add('shadow compare sampler');
    }
  }
  return { draws, missing: [...missing] };
}

/** A map that records (and refuses) a read or a question about an id neither map holds. An id the OTHER map holds is answered as absent: the dat's own "not in this file" (a high-resolution texture is asked of portal.dat first). */
class GuardMap extends Map<number, ArrayBuffer> {
  constructor(from: Map<number, ArrayBuffer>, private readonly outside: string[], private readonly known: Set<number>) {
    super();
    for (const [k, v] of from) super.set(k, v);
  }
  override get(id: number): ArrayBuffer | undefined {
    const v = super.get(id);
    if (v === undefined && !this.known.has(id)) { this.outside.push(`get ${id.toString(16)}`); throw new Error(`read outside the tunnel files: ${id.toString(16)}`); }
    return v;
  }
  override has(id: number): boolean {
    if (!this.known.has(id)) { this.outside.push(`has ${id.toString(16)}`); throw new Error(`asked outside the tunnel files: ${id.toString(16)}`); }
    return super.has(id);
  }
}

function guarded(files: TunnelFiles, outside: string[]): TunnelFiles {
  const known = new Set([...files.portal.keys(), ...(files.highRes?.keys() ?? [])]);
  return { portal: new GuardMap(files.portal, outside, known), highRes: files.highRes ? new GuardMap(files.highRes, outside, known) : null };
}

const bytesOf = (m: Map<number, ArrayBuffer> | null): number => [...(m?.values() ?? [])].reduce((n, b) => n + b.byteLength, 0);

describe.skipIf(!HAS_DATS)('tunnelFiles on the real dats', () => {
  let files: TunnelFiles;
  beforeAll(() => { files = tunnelFiles({ portal: openDat(DAT_PATHS.portal), highRes: null })!; });

  it('returns the DidMapper, Setup, Animation and the models down to their textures and palettes, as the dat holds them', () => {
    expect(files.highRes).toBeNull();
    for (const id of [0x25000010, 0x02000306, 0x030005ac, 0x0100080b, 0x08000c31, 0x08000c32]) expect(files.portal.has(id), id.toString(16)).toBe(true);
    const types = new Set([...files.portal.keys()].map((id) => id >>> 24));
    for (const t of [0x01, 0x02, 0x03, 0x05, 0x06, 0x08, 0x25]) expect(types.has(t), `type ${t.toString(16)}`).toBe(true);
    const portal = openDat(DAT_PATHS.portal);
    for (const [id, bytes] of files.portal) expect(Buffer.from(bytes).equals(Buffer.from(portal.getFileData(id)!)), id.toString(16)).toBe(true);
    console.log(`[tunnel files] ${files.portal.size} files, ${bytesOf(files.portal)} bytes: ${[...files.portal].map(([id, b]) => `${id.toString(16)}=${b.byteLength}`).join(' ')}`);
  });

  it('none of its textures is JPEG: the async decode that needs a document is never asked for', () => {
    const textures = [...files.portal].filter(([id]) => id >>> 24 === 0x06).map(([, b]) => Texture.read(new DatReader(b)));
    expect(textures.length).toBeGreaterThan(0);
    for (const t of textures) expect(t.format, t.id.toString(16)).not.toBe(SurfacePixelFormat.PFID_CUSTOM_RAW_JPEG);
  });

  it('survives a structured clone with its buffers transferred, and the source keeps its own', () => {
    const real = openDat(DAT_PATHS.portal);
    const own = new Map<number, ArrayBuffer>();
    // a store that hands out its own buffer each time, as a streamed resident source may
    const source = { getFileData: (id: number) => { if (!own.has(id)) { const d = real.getFileData(id); if (d) own.set(id, d); } return own.get(id) ?? null; }, hasFile: (id: number) => real.hasFile(id) };
    const got = tunnelFiles({ portal: source, highRes: null })!;
    const sizes = [...own.values()].map((b) => b.byteLength);
    const clone = structuredClone(got, { transfer: [...got.portal.values()] });
    expect(bytesOf(clone.portal)).toBe(bytesOf(files.portal));
    expect([...own.values()].map((b) => b.byteLength)).toEqual(sizes);
  });

  it('streamed: null while a file is on its way, each call asking one level deeper, then the same files as from the whole dat', () => {
    const real = openDat(DAT_PATHS.portal);
    const resident = new Set<number>(), asked = new Set<number>();
    const streamed = {
      getFileData: (id: number) => {
        if (resident.has(id)) return real.getFileData(id);
        if (real.hasFile(id)) { asked.add(id); noteDatMiss(); }
        return null;
      },
      hasFile: (id: number) => real.hasFile(id),
    };
    let got: TunnelFiles | null = null, rounds = 0;
    while (got === null && rounds < 20) {
      got = tunnelFiles({ portal: streamed, highRes: null });
      rounds++;
      for (const id of asked) resident.add(id); // they arrive
      asked.clear();
    }
    expect(rounds).toBeGreaterThan(3);
    expect(got).not.toBeNull();
    expect([...got!.portal.keys()].sort()).toEqual([...files.portal.keys()].sort());
  });

  it('a file the dat does not hold is left out, not waited for', () => {
    const real = openDat(DAT_PATHS.portal);
    const without = (gone: number) => ({ getFileData: (id: number) => (id === gone ? null : real.getFileData(id)), hasFile: (id: number) => id !== gone && real.hasFile(id) });
    const got = tunnelFiles({ portal: without(0x25000010), highRes: null })!;
    expect(got).not.toBeNull();
    expect(got.portal.has(0x25000010)).toBe(false);
    expect(got.portal.has(0x02000306)).toBe(true); // the shipped ids, as PortalTunnel falls back to
  });

  it('building and drawing the tunnel from them reads nothing outside them', () => {
    const outside: string[] = [];
    const c = coreTunnel(guarded(files, outside));
    for (const view of VIEWS) expect(c.core.draw(view)!.records).toBeGreaterThan(0);
    expect(outside).toEqual([]);
    c.core.dispose();
  });

  it('the guard can fail: with one texture taken out the build reads outside', () => {
    const outside: string[] = [];
    const short = new Map(files.portal);
    short.delete([...short.keys()].find((id) => id >>> 24 === 0x06)!);
    try { coreTunnel(guarded({ portal: short, highRes: null }, outside)); } catch { /* it may also refuse to build */ }
    expect(outside.length).toBeGreaterThan(0);
  });

  it('files that cannot make the tunnel are refused, and a refused build leaves no GL object behind', () => {
    const short = new Map(files.portal);
    short.delete(0x030005ac);
    const fake = createFakeGl();
    for (let i = 0; i < 3; i++) {
      expect(() => createTunnelCore(fake.gl, { portal: short, highRes: null }, { width: W, height: H })).toThrow(/incomplete/);
      expectAllFreed(fake);
    }
    for (const kind of ['buffer', 'texture', 'program', 'sampler']) expect(fake.created(kind).length, kind).toBeGreaterThanOrEqual(3);
    const bad = createFakeGl({ failLink: true });
    expect(() => createTunnelCore(bad.gl, files, { width: W, height: H })).toThrow(/failed to link/);
    expectAllFreed(bad);
  });

  it('with `opaqueAlpha` an alpha context is taken: each frame ends by writing alpha 1 only, and `clear` writes nothing but transparent black', () => {
    const fake = createFakeGl();
    Object.defineProperty(fake.gl, 'getContextAttributes', { value: () => ({ alpha: true, depth: true }) });
    const core = createTunnelCore(fake.gl, files, { width: W, height: H, opaqueAlpha: true });
    const tail = (run: () => void): unknown[] => {
      const from = fake.log.length;
      run();
      return fake.log.slice(from).map((c) => [c.name, ...c.args]).filter(([n]) => n === 'colorMask' || n === 'clearColor' || n === 'clear').slice(-4);
    };
    const frame = tail(() => { core.draw(VIEWS[0]); });
    expect(frame).toEqual([['colorMask', false, false, false, true], ['clearColor', 0, 0, 0, 1], ['clear', fake.gl.COLOR_BUFFER_BIT], ['colorMask', true, true, true, true]]);
    const cleared = tail(() => { core.clear(); });
    expect(cleared.slice(-2)).toEqual([['clearColor', 0, 0, 0, 0], ['clear', fake.gl.COLOR_BUFFER_BIT]]);
    core.dispose();
  });

  it('a context with no depth buffer, or with an alpha channel, is refused before anything is made', () => {
    const build = (attributes: WebGLContextAttributes) => {
      const fake = createFakeGl();
      Object.defineProperty(fake.gl, 'getContextAttributes', { value: () => attributes });
      return { fake, make: () => createTunnelCore(fake.gl, files, { width: W, height: H }) };
    };
    for (const [attributes, why] of [[{ alpha: false, depth: false }, /depth buffer/], [{ alpha: true, depth: true }, /opaque context/]] as const) {
      const c = build(attributes);
      expect(c.make).toThrow(why);
      expect(c.fake.created('buffer')).toHaveLength(0);
    }
    const good = build({ alpha: false, depth: true }).make();
    expect(good.draw(VIEWS[0])).not.toBeNull();
    good.dispose();
  });

  // Retail's tunnel parts have no degrade list, so a real GfxObj that has one (and its real list and levels) stands in for the part.
  it('a part with a degrade list brings the list, every level and their surfaces, and the core builds from them', () => {
    const real = openDat(DAT_PATHS.portal);
    const parse = (id: number) => new GfxObj(new DatReader(real.getFileData(id)!));
    let stand: { id: number; list: number; levels: number[] } | null = null;
    for (const id of real.listFileIds(0x01)) {
      const gfx = parse(id);
      if (!gfx.didDegrade) continue;
      const data = real.getFileData(gfx.didDegrade);
      const levels = data ? GfxObjDegradeInfo.read(new DatReader(data)).degrades.map((l) => l.gfxObjId).filter((l) => l !== 0 && l !== 0xffffffff) : [];
      if (levels.includes(id) && levels.some((l) => l !== id && !files.portal.has(l))) { stand = { id, list: gfx.didDegrade, levels }; break; }
    }
    expect(stand).not.toBeNull();
    const PART = 0x0100080b;
    const source = { getFileData: (id: number) => real.getFileData(id === PART ? stand!.id : id), hasFile: (id: number) => real.hasFile(id === PART ? stand!.id : id) };
    const got = tunnelFiles({ portal: source, highRes: null })!;
    expect(got.portal.has(stand!.list), 'the degrade list').toBe(true);
    for (const level of stand!.levels) {
      expect(got.portal.has(level), `level ${level.toString(16)}`).toBe(true);
      for (const surface of parse(level).surfaces) if (surface !== 0) expect(got.portal.has(surface), `surface ${surface.toString(16)}`).toBe(true);
    }
    const outside: string[] = [];
    const c = coreTunnel(guarded(got, outside));
    expect(c.core.draw(VIEWS[0])!.records).toBeGreaterThan(0);
    expect(c.core.host.lib.chains.some((chain) => chain.degrades !== null)).toBe(true);
    expect(outside).toEqual([]);
    c.core.dispose();
  });
});

describe.skipIf(!HAS_DATS)('createTunnelCore draws what the full Acgl2 tunnel draws', () => {
  let full: Full;
  let c: { fake: FakeGl; core: TunnelCore };
  let files: TunnelFiles;

  beforeAll(() => {
    files = tunnelFiles({ portal: openDat(DAT_PATHS.portal), highRes: null })!;
    full = fullTunnel(null);
    c = coreTunnel(files);
    full.tunnel.start(0);
    c.core.start(0);
  });

  it('at the 7 golden clock readings: the same part rows, light, camera, Frame block, draw records, materials and draw calls', () => {
    expect(VIEWS).toHaveLength(7);
    for (const view of VIEWS) {
      const want = fullFrame(full, view), got = coreFrame(c, view);
      expect(got, `t=${view.nowMs}`).toEqual(want);
      expect(got.opaque.length).toBeGreaterThan(0);
      expect(got.alpha.length).toBeGreaterThan(0);
      expect(got.draws.filter((d) => d[0] === 'drawElements').length).toBeGreaterThan(1);
      // and both are the FROZEN part matrices: the records' part rows, in order, are the Setup's two parts
      const h = c.core.host, shadow = h.parts.tex.shadow as Float32Array;
      const used = [...new Set([...got.opaque, ...got.alpha].filter((_, i) => i % 6 === 2))].sort((x, y) => x - y);
      expect(used).toHaveLength(2);
      for (const [k, row] of GOLDEN_PART_ROWS[String(view.nowMs / 1000)].entries()) {
        for (let e = 0; e < 12; e++) expect(Math.abs(shadow[used[k] * 16 + e] - row[e]), `golden part ${k} element ${e}`).toBeLessThan(1e-4);
      }
    }
    expect(uploads(c.fake)).toEqual(uploads(full.fake));
    expect(uploads(c.fake).length).toBeGreaterThan(0);
    expect(c.core.host.textures.maxMipLevels).toBe(4); // retail's chain length (the states compared above hold its TEXTURE_MAX_LEVEL)
  });

  // The settings the renderer applies to the tunnel's textures, given to the full renderer the way the game gives them: the filter space at construction, the rest
  // on the frame input. Foliage and Multiple Pass Alpha are on in the frame too: neither may change a viewport (no cut-out surface, and the standard table).
  it('with every texture setting off its default: the same sampler state, storage, Frame block and draws as the full renderer', () => {
    const gl: FakeGlOptions = { extensions: ['EXT_texture_filter_anisotropic'] };
    const settings = { anisotropy: 8, mipFilter: 'nearest' as const, mipBias: -1.4, environmentTextureShift: 1, fullMipChain: true };
    const other = fullTunnel(null, gl, 'linear');
    other.a.beginFrame({ ...worldFrame([0, 0, 0]), ...settings, environmentHighRes: null, foliageA2c: true, multiPassAlpha: true });
    const fake = createFakeGl(gl);
    const core = createTunnelCore(fake.gl, files, { width: W, height: H, filterSpace: 'linear', ...settings });
    other.tunnel.start(0);
    core.start(0);
    const got = coreFrame({ fake, core }, VIEWS[2]);
    expect(got).toEqual(fullFrame(other, VIEWS[2]));
    expect(uploads(fake)).toEqual(uploads(other.fake));
    for (const src of fake.shaderSources()) expect(other.fake.shaderSources()).toContain(src);
    // and the settings did take: none of this is the default state
    expect(got.block[23]).toBeCloseTo(-1.4, 5);
    const textures = core.host.textures;
    expect([textures.anisotropy, textures.mipFilter, textures.baseShift, textures.maxMipLevels]).toEqual([8, 'nearest', 1, 0]);
    const state = got.textures[0] as ReturnType<typeof textureState>;
    expect(state.storage[2]).toBe('SRGB8_ALPHA8');
    expect(['TEXTURE_MIN_FILTER', 'TEXTURE_BASE_LEVEL', String(ANISO_PNAME)].map((p) => state.params[p])).toEqual(['LINEAR_MIPMAP_NEAREST', 1, 8]);
    for (const [id, bytes] of files.portal) if (id >>> 24 === 0x08) expect(isClipCutout(Surface.read(new DatReader(bytes)).type), id.toString(16)).toBe(false);
    core.dispose();
  });

  it('every draw finds the program\'s uniform blocks, textures and shadow compare sampler bound, as the full renderer\'s does', () => {
    for (const f of [c.fake, full.fake]) {
      const got = unboundAtDraws(f);
      expect(got.draws).toBeGreaterThan(7);
      expect(got.missing).toEqual([]);
    }
  });

  it('compiles the mesh program alone, from the text the full renderer compiles', () => {
    expect(c.fake.created('program')).toHaveLength(1);
    const mine = c.fake.shaderSources();
    expect(mine).toHaveLength(2);
    for (const src of mine) expect(full.fake.shaderSources()).toContain(src);
  });

  it('builds and draws with no document and no window', () => {
    expect(typeof document).toBe('undefined');
    expect(typeof window).toBe('undefined');
    const d = coreTunnel(files);
    expect(d.core.draw(VIEWS[0])!.records).toBeGreaterThan(0);
    d.core.dispose();
  });

  it('a lost context draws nothing; restore builds it all again, the animation keeping its start', () => {
    const d = coreTunnel(files);
    d.core.start(1000);
    const view = { ...VIEWS[0], nowMs: 1500 };
    const before = coreFrame(d, view);
    d.fake.setOptions({ contextLost: true });
    expect(d.core.draw(view)).toBeNull();
    d.fake.setOptions({ contextLost: false });
    expect(d.core.draw(view), 'restored but not rebuilt').toBeNull();
    const viewport = d.core.viewport, programs = d.fake.created('program').length, deleted = d.fake.deleted('buffer').length;
    d.core.restore();
    expect(d.core.viewport).not.toBe(viewport);
    expect(d.fake.created('program')).toHaveLength(programs + 1);
    expect(d.fake.deleted('buffer')).toHaveLength(deleted); // the dead context's objects are not touched
    const after = coreFrame(d, view);
    expect({ ...after, draws: [] }).toEqual({ ...before, draws: [] });
    expect(after.rows).not.toEqual(coreFrame(d, { ...view, nowMs: 1000 }).rows); // 0.5 s into the loop, not frame 0
  });

  it('a restore that fails leaves nothing that can draw, until a later one succeeds', () => {
    const d = coreTunnel(files);
    expect(d.core.draw(VIEWS[0])).not.toBeNull();
    d.fake.setOptions({ contextLost: true });
    expect(d.core.draw(VIEWS[0])).toBeNull();
    d.fake.setOptions({ contextLost: false, failLink: true });
    expect(() => d.core.restore()).toThrow(/failed to link/);
    expect(d.core.draw(VIEWS[0])).toBeNull();
    d.fake.setOptions({ failLink: false });
    d.core.restore();
    expect(d.core.draw(VIEWS[0])!.records).toBeGreaterThan(0);
    d.core.dispose();
  });

  it('a loss that no draw fell into is heard from the canvas', () => {
    const fake = createFakeGl();
    const canvas = new EventTarget();
    Object.defineProperty(fake.gl, 'canvas', { value: canvas });
    const core = createTunnelCore(fake.gl, files, { width: W, height: H });
    expect(core.draw(VIEWS[0])).not.toBeNull();
    canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(core.draw(VIEWS[0])).toBeNull();
    core.restore();
    expect(core.draw(VIEWS[0])).not.toBeNull();
    core.dispose();
  });

  it('the canvas holds one loss listener while the core lives, none after dispose, and a refused build never adds one', () => {
    const live = new Set<unknown>();
    let added = 0;
    const canvas = {
      addEventListener: (type: string, fn: unknown) => { if (type === 'webglcontextlost') { live.add(fn); added++; } },
      removeEventListener: (type: string, fn: unknown) => { if (type === 'webglcontextlost') live.delete(fn); },
    };
    const build = (given: TunnelFiles) => {
      const fake = createFakeGl();
      Object.defineProperty(fake.gl, 'canvas', { value: canvas });
      return createTunnelCore(fake.gl, given, { width: W, height: H });
    };
    const short = new Map(files.portal);
    short.delete(0x030005ac);
    expect(() => build({ portal: short, highRes: null })).toThrow(/incomplete/);
    expect(added).toBe(0);
    const core = build(files);
    expect(live.size).toBe(1);
    core.restore();
    expect(live.size).toBe(1);
    core.dispose();
    expect(live.size).toBe(0);
  });

  it('resize moves the rect and the lens aspect; an empty size is refused', () => {
    const d = coreTunnel(files);
    d.core.resize(800, 800);
    d.core.draw(VIEWS[0]);
    expect(d.core.viewport.rect).toEqual({ x: 0, y: 0, width: 800, height: 800 });
    expect(d.core.viewport.lastFrame.aspect).toBe(1);
    expect(() => d.core.resize(0, 800)).toThrow(/positive/);
    d.core.restore();
    d.core.draw(VIEWS[0]);
    expect(d.core.viewport.lastFrame.aspect).toBe(1);
  });

  it('dispose frees every GL object the core made, and nothing draws afterwards', () => {
    const d = coreTunnel(files);
    d.core.draw(VIEWS[0]);
    d.core.dispose();
    expectAllFreed(d.fake);
    for (const kind of ['buffer', 'texture', 'program', 'vao', 'sampler']) expect(d.fake.created(kind).length, kind).toBeGreaterThan(0);
    expect(d.core.draw(VIEWS[0])).toBeNull();
  });
});

describe.skipIf(!HAS_HIGHRES)('with the high-resolution setting on', () => {
  it('the files carry the high-resolution copies, reading stays inside them, and the frame and textures are the full renderer\'s', () => {
    const highRes = openDat(DAT_PATHS.highres);
    const files = tunnelFiles({ portal: openDat(DAT_PATHS.portal), highRes })!;
    const plain = tunnelFiles({ portal: openDat(DAT_PATHS.portal), highRes: null })!;
    const extra = [...files.portal.keys(), ...files.highRes!.keys()].filter((id) => !plain.portal.has(id));
    console.log(`[tunnel files, high-res] portal ${files.portal.size} files ${bytesOf(files.portal)} bytes, highres ${files.highRes!.size} files ${bytesOf(files.highRes)} bytes, extra ${extra.map((id) => id.toString(16)).join(' ')}`);
    expect(extra.length).toBeGreaterThan(0);
    const outside: string[] = [];
    const c = coreTunnel(guarded(files, outside));
    const full = fullTunnel(highRes);
    full.tunnel.start(0);
    c.core.start(0);
    expect(coreFrame(c, VIEWS[2])).toEqual(fullFrame(full, VIEWS[2]));
    expect(uploads(c.fake)).toEqual(uploads(full.fake));
    expect(c.core.host.lib.highResBindings).toBeGreaterThan(0);
    expect(outside).toEqual([]);
  });
});
