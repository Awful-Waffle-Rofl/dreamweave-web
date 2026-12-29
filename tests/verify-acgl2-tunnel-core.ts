/**
 * The portal tunnel without the world: `tunnelFiles` (its files as plain data) and `createTunnelCore` (a viewport host with only the `mesh` program), against
 * the full `Acgl2` tunnel on the real dats. The dat blocks skip without the dats; the pipeline rows need none.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Acgl2, RECOMMENDED_DYNAMIC_PARTS, createTunnelCore, makeMeshPipelines, tunnelFiles, type Acgl2Dats, type PortalTunnel, type PortalTunnelFrame, type TunnelCore, type TunnelFiles,
} from '../packages/acgl2/src/index.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { TEX_UNIT_ARRAY, TEX_UNIT_BLOCKS, TEX_UNIT_PARTS, TEX_UNIT_PART_UV, TEX_UNIT_SHADOW, TEX_UNIT_SURFACES, UBO_BINDING_FRAME, UBO_BINDING_HIGHLIGHT, UBO_BINDING_LIGHTS } from '../packages/acgl2/src/gl/Units.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SurfacePixelFormat, Texture } from '../packages/dat-parser/src/file-types/Texture.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { GOLDEN_PART_ROWS } from './_harness/acgl2ViewportGolden.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl, type FakeGl } from './_harness/acgl2FakeGl.ts';
import { lastFrameBlock } from './_harness/acgl2ViewportRig.ts';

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
  it('the full table\'s mesh rows are the rows of makeMeshPipelines, and its table holds nothing else', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const full = a.standardPipelines()!;
    const rows = makeMeshPipelines(fake.gl, { mesh: full[0].program });
    expect(Object.keys(rows).map(Number)).toEqual([0, 1, 2, 6, 7, 8, 9]);
    for (const k of Object.keys(rows).map(Number)) {
      const { programMulti: _m, programFade: _f, programMultiFade: _mf, ...want } = full[k];
      const { programMulti: m, programFade: f, programMultiFade: mf, ...got } = rows[k];
      expect(got, `row ${k}`).toEqual(want);
      expect([m, f, mf], `row ${k} has no variant`).toEqual([undefined, undefined, undefined]);
    }
    const gl = fake.gl;
    expect(rows.map((p) => [p.pass, p.depthWrite, p.depthFunc, p.cullBack, p.blend?.src, p.blend?.dst]).filter(Boolean)).toEqual([
      [0, true, gl.LESS, true, undefined, undefined],
      [1, true, gl.LESS, true, gl.ONE, gl.ONE_MINUS_SRC_ALPHA],
      [2, false, gl.LESS, true, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA],
      [2, false, gl.LESS, true, gl.SRC_ALPHA, gl.ONE],
      [2, false, gl.LESS, true, gl.ONE, gl.ONE],
      [2, false, gl.LESS, true, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA],
      [2, false, gl.LESS, true, gl.ONE_MINUS_SRC_ALPHA, gl.ONE],
    ]);
  });
});

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HAS_HIGHRES = HAS_DATS && existsSync(DAT_PATHS.highres);

interface Full { fake: FakeGl; a: Acgl2; tunnel: PortalTunnel }

function fullTunnel(highRes: DatDatabase | null): Full {
  const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
  const region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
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
  return frameOf(full.fake, full.tunnel.viewport, full.a.parts!.tex.shadow as Float32Array, full.a.surfaces!.tex.shadow as Float32Array, (b) => full.a.textures!.info(b), from);
}

function coreFrame(c: { fake: FakeGl; core: TunnelCore }, view: PortalTunnelFrame) {
  const from = c.fake.log.length;
  expect(c.core.draw(view)).not.toBeNull();
  const h = c.core.host;
  return frameOf(c.fake, c.core.viewport, h.parts.tex.shadow as Float32Array, h.surfaces.tex.shadow as Float32Array, (b) => h.textures.info(b), from);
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
      // the fake hands out no sampler object (createSampler answers undefined), so: bound at some point and not put back to none
      if (!samplers.has(TEX_UNIT_SHADOW) || samplers.get(TEX_UNIT_SHADOW) === null) missing.add('shadow compare sampler');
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

  it('files that cannot make the tunnel are refused', () => {
    const short = new Map(files.portal);
    short.delete(0x030005ac);
    expect(() => coreTunnel({ portal: short, highRes: null })).toThrow(/incomplete/);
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
    const viewport = d.core.viewport, programs = d.fake.created('program').length, deleted = d.fake.deleted('buffer').length;
    d.core.restore();
    expect(d.core.viewport).not.toBe(viewport);
    expect(d.fake.created('program')).toHaveLength(programs + 1);
    expect(d.fake.deleted('buffer')).toHaveLength(deleted); // the dead context's objects are not touched
    const after = coreFrame(d, view);
    expect({ ...after, draws: [] }).toEqual({ ...before, draws: [] });
    expect(after.rows).not.toEqual(coreFrame(d, { ...view, nowMs: 1000 }).rows); // 0.5 s into the loop, not frame 0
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
    for (const kind of ['buffer', 'texture', 'program', 'shader', 'vertexArray']) {
      expect(new Set(d.fake.deleted(kind)).size, kind).toBe(d.fake.created(kind).length);
    }
    expect(d.fake.created('buffer').length).toBeGreaterThan(0);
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
