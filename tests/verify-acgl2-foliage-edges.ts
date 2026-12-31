/**
 * Leaf edges, the two halves that live in the model library (owner report 2026-12-31: a dashed line floating beside redwood branches, pale outlines around leaves). The third half, the depth cut, is
 * in verify-acgl2-multipass-alpha.ts.
 *
 *   1. world/CardEdges.ts: a wrapped cut-out card that ends at its picture's border on an axis clamps that axis, so the filter cannot pick up the opposite border.
 *   2. world/HiddenColour.ts: a pale colour stored under transparent texels is replaced by the leaf's, so neither the filter nor the mip chain mixes it into the edge.
 *
 * Both are checked as functions, then through the REAL ModelLib, MeshArena and TextureArrays on the fake GL (what the binding holds, what wrap mode the texture gets, what UVs the mesh carries).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MeshArena } from '../packages/acgl2/src/gl/MeshArena.js';
import { TextureArrays, buildMipChain } from '../packages/acgl2/src/gl/TextureArrays.js';
import { ModelLib, clipImageCode, isClipCutout } from '../packages/acgl2/src/world/ModelLib.js';
import { WRAP_CLAMP, WRAP_CLAMP_U, WRAP_CLAMP_V, borderPeriod, cardEdges, moveCardUvs } from '../packages/acgl2/src/world/CardEdges.js';
import { fillHiddenColour, hiddenBrightness } from '../packages/acgl2/src/world/HiddenColour.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { Surface, SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { buildGfxObjGeometry } from '../packages/world-geom/src/index.js';
import { markPalettedImage, type RgbaImage } from '../packages/world-geom/src/TextureDecoder.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { dataPath, openDat } from './_harness/dat.ts';

const PORTAL = dataPath('dat/client_portal.dat');
const REF = 200;

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 1. the cards

describe('borderPeriod: an axis that ends at the border of one picture, or not', () => {
  it.each([
    ['the whole picture', 0, 1, 0],
    ['the next picture along', 1, 2, 1],
    ['one end at a border', 0.35, 1, 0],
    ['close enough for a coarse mip to reach across (the redwood card starts at 0.011)', 0.011, 0.9, 0],
    ['past the border by a modelling error', -0.002, 1.004, 0],
    ['two pictures: it tiles', 0, 2, null],
    ['across a border', 0.6, 1.4, null],
    ['clear of both borders: nothing to bleed', 0.2, 0.8, null],
    ['a constant in the middle (the scrolling cut-out 0x01002A65 has v 0.5)', 0.5, 0.5, null],
  ])('%s', (_name, lo, hi, want) => { expect(borderPeriod(lo, hi)).toBe(want); });
});

/** Two quads, surface 0 then 1, sharing the vertices of their common edge (2 and 3). `uv` per vertex. */
function twoQuads(uv: number[][]) {
  return {
    positions: Float32Array.from([0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 2, 0, 0, 2, 1, 0]), normals: new Float32Array(18).fill(1), uvs: Float32Array.from(uv.flat()),
    indices: [0, 1, 2, 2, 1, 3, 2, 3, 4, 4, 3, 5], surfaceIndices: [0, 0, 1, 1], clampUV: [false, false, false, false],
  };
}

describe('cardEdges and moveCardUvs', () => {
  const uv = [[1, 0], [1, 3], [2, 0], [2, 3], [3, 0], [3, 3]]; // surface 0: u 1..2, surface 1: u 2..3, both tile in v

  it('a card that ends at the border in u and tiles in v clamps u only; the other axis of the same rule gives v, and both give the plain clamp', () => {
    expect(cardEdges(twoQuads(uv), (s) => s === 0)).toEqual(new Map([[0, { wrap: WRAP_CLAMP_U, du: 1, dv: 0 }]]));
    expect(cardEdges(twoQuads(uv.map(([u, v]) => [v, u])), (s) => s === 0)).toEqual(new Map([[0, { wrap: WRAP_CLAMP_V, du: 0, dv: 1 }]]));
    expect(cardEdges(twoQuads(uv.map(([u, v]) => [u, v / 3])), (s) => s === 0)!.get(0)).toEqual({ wrap: WRAP_CLAMP, du: 1, dv: 0 });
  });

  it('nothing changes for a surface that is not a cut-out, one retail clamps already, or one that tiles both ways', () => {
    expect(cardEdges(twoQuads(uv), () => false)).toBeNull();
    expect(cardEdges({ ...twoQuads(uv), clampUV: [true, true, true, true] }, () => true)).toBeNull();
    expect(cardEdges(twoQuads(uv.map(([u, v]) => [u * 2, v])), () => true)).toBeNull();
  });

  it('the moved card runs 0 to 1 on vertices of its own; the batch it shared an edge with keeps its UVs, and no corner moves in space', () => {
    const g = twoQuads(uv), idx = g.indices.slice();
    const v = moveCardUvs(g, idx, (t) => g.surfaceIndices[t], cardEdges(g, (s) => s === 0)!);
    const corner = (a: Float32Array, i: number, per: number) => Array.from(a.subarray(idx[i] * per, idx[i] * per + per));
    for (let i = 0; i < idx.length; i++) {
      const o = g.indices[i];
      expect(corner(v.positions, i, 3)).toEqual(Array.from(g.positions.subarray(o * 3, o * 3 + 3)));
      expect(corner(v.uvs, i, 2), `corner ${i}`).toEqual(i < 6 ? [uv[o][0] - 1, uv[o][1]] : uv[o]);
    }
    expect(v.positions.length / 3).toBe(6 + 4); // the four corners of the moved quad, once each
  });

  it('a card already at 0 to 1 needs no new vertex: the arrays come back as they are', () => {
    const g = twoQuads(uv.map(([u, v]) => [u - 1, v])), idx = g.indices.slice();
    expect(moveCardUvs(g, idx, (t) => g.surfaceIndices[t], cardEdges(g, (s) => s === 0)!)).toBe(g);
    expect(idx).toEqual(g.indices);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 2. the hidden colour

/** 32x32: a solid square leaf (8..23) of `leaf`, everything else transparent and `hidden`. */
function leafImage(leaf: [number, number, number], hidden: [number, number, number]): RgbaImage {
  const data = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const on = x >= 8 && x < 24 && y >= 8 && y < 24;
    data.set(on ? [...leaf, 255] : [...hidden, 0], (y * 32 + x) * 4);
  }
  return { data, width: 32, height: 32 };
}
const alphas = (d: Uint8Array): number[] => Array.from(d).filter((_, i) => i % 4 === 3);
/** The brightest red byte of any texel that shows at all, over the levels the sampler can blend into an edge. */
const brightestShown = (img: RgbaImage): number => {
  let m = 0;
  for (const l of buildMipChain(img.data, img.width, img.height)) for (let i = 0; i < l.length; i += 4) if (l[i + 3] > 0) m = Math.max(m, l[i]);
  return m;
};

describe('fillHiddenColour', () => {
  const GREEN: [number, number, number] = [60, 90, 40], WHITE: [number, number, number] = [245, 246, 242];
  // An odd-sized leaf border so that a mip texel mixes leaf and hidden texels.
  const offset = (img: RgbaImage): RgbaImage => { const d = new Uint8Array(img.data.length); d.set(img.data.subarray(0, img.data.length - 4), 4); return { ...img, data: d }; };

  it('white under the transparent texels is replaced by the leaf colour everywhere, so no mip level shows it', () => {
    const img = offset(leafImage(GREEN, WHITE)), before = img.data.slice();
    expect(brightestShown(img)).toBeGreaterThan(100); // control: the plain chain does carry the white into texels that show
    const out = fillHiddenColour(img, REF);
    expect(brightestShown(out)).toBe(GREEN[0]);
    expect(hiddenBrightness(out, REF)).toBe(0);
    expect(alphas(out.data)).toEqual(alphas(before)); // the shape of the leaf is untouched
    expect(img.data).toEqual(before); // the decoder shares its images: never written in place
  });

  it('a half-transparent texel that carries the white takes the leaf colour too and keeps its alpha', () => {
    const img = leafImage(GREEN, WHITE), i = (16 * 32 + 7) * 4;
    img.data.set([150, 165, 140, 90], i);
    expect(Array.from(fillHiddenColour(img, REF).data.subarray(i, i + 4))).toEqual([...GREEN, 90]);
  });

  it('a darker or an equal hidden colour, an image with no transparent texel and one with no solid texel are returned as they are', () => {
    for (const img of [leafImage(GREEN, [0, 0, 0]), leafImage(GREEN, GREEN)]) expect(fillHiddenColour(img, REF)).toBe(img);
    const solid = leafImage(GREEN, WHITE), empty = leafImage(GREEN, WHITE);
    for (let i = 3; i < solid.data.length; i += 4) { solid.data[i] = 255; empty.data[i] = 0; }
    expect(fillHiddenColour(solid, REF)).toBe(solid);
    expect(fillHiddenColour(empty, REF)).toBe(empty);
  });

  it('two leaves of different colours each fill their own surroundings', () => {
    const img = leafImage(GREEN, WHITE);
    for (let y = 8; y < 24; y++) for (let x = 8; x < 24; x++) img.data.set(x < 16 ? [100, 20, 20, 255] : [20, 20, 100, 255], (y * 32 + x) * 4);
    const out = fillHiddenColour(img, REF).data, at = (x: number, y: number) => Array.from(out.subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 3));
    expect(at(7, 12)).toEqual([100, 20, 20]);
    expect(at(24, 12)).toEqual([20, 20, 100]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 3. through the real library

function surfaceFile(type: number, tex: number): ArrayBuffer {
  const dv = new DataView(new ArrayBuffer(24));
  dv.setUint32(0, type, true); dv.setUint32(4, tex, true); dv.setFloat32(20, 1, true);
  return dv.buffer;
}

function rig(files: { getFileData: (id: number) => ArrayBuffer | null }) {
  const fake = createFakeGl(), cache = new GlStateCache(fake.gl);
  const arrays = new TextureArrays(fake.gl, cache, fake.limits, {});
  const surfaces = { set: () => { /* the records are not looked at */ }, tex: { shadow: new Float32Array(4096) } };
  const lib = new ModelLib({ portal: files } as never, new MeshArena(fake.gl), arrays, surfaces as never);
  /** The [S, T] wrap a binding's texture was made with, read from the GL log. */
  const wrapOf = (bucket: number): string[] => {
    arrays.flush();
    const gl = fake.gl, name = (v: unknown): string => (v === gl.CLAMP_TO_EDGE ? 'clamp' : v === gl.REPEAT ? 'repeat' : String(v));
    const sets = fake.log.filter((c) => c.name === 'texParameteri' && (c.args[1] === gl.TEXTURE_WRAP_S || c.args[1] === gl.TEXTURE_WRAP_T));
    return [name(sets[bucket * 2].args[2]), name(sets[bucket * 2 + 1].args[2])]; // one S and one T per bucket, in bucket order: one flush makes them all
  };
  return { lib, arrays, wrapOf };
}

describe('through ModelLib', () => {
  const FILES = new Map<number, ArrayBuffer>([[0x08000001, surfaceFile(SurfaceType.Base1ClipMap, 0x05000001)], [0x08000002, surfaceFile(SurfaceType.Base1Image, 0x05000001)]]);
  const synth = (image: () => RgbaImage) => {
    const r = rig({ getFileData: (id) => FILES.get(id) ?? null });
    (r.lib as unknown as { decoder: { getRGBA: () => RgbaImage } }).decoder.getRGBA = image;
    return r;
  };
  const level0 = (a: TextureArrays, id: string): Uint8Array => (a as unknown as { byId: Map<string, { levels: Uint8Array[] }> }).byId.get(id)!.levels[0];

  it('the four wrap codes make four textures with those wraps on S and T; retail\'s boolean still names the first two', () => {
    const r = synth(() => leafImage([60, 90, 40], [0, 0, 0]));
    const b = [false, true, WRAP_CLAMP_U, WRAP_CLAMP_V].map((w) => r.lib.surfaceBinding(0x08000001, w));
    expect(new Set(b.map((x) => x.slot)).size).toBe(4);
    expect(b.map((x) => x.imageId)).toEqual([0, 1, 2, 3].map((w) => `t:${0x05000001}:0:1:${w}`));
    expect([0, 1, 2, 3].map((i) => r.wrapOf(i))).toEqual([['repeat', 'repeat'], ['clamp', 'clamp'], ['clamp', 'repeat'], ['repeat', 'clamp']]);
    expect(b.map((x) => r.lib.slotSurface(x.slot)!.surfaceId)).toEqual([0x08000001, 0x08000001, 0x08000001, 0x08000001]);
    expect(b.map((x) => r.lib.slotSurface(x.slot)!.clamp)).toEqual([false, true, false, false]);
  });

  it('a cut-out\'s layer holds the filled image; an opaque surface on the same picture and a paletted cut-out hold theirs untouched', () => {
    const img = leafImage([60, 90, 40], [245, 246, 242]);
    const r = synth(() => img);
    r.lib.surfaceBinding(0x08000001, false); r.lib.surfaceBinding(0x08000002, false);
    expect(Array.from(level0(r.arrays, `t:${0x05000001}:0:1:0`).subarray(0, 4))).toEqual([60, 90, 40, 0]);
    expect(Array.from(level0(r.arrays, `t:${0x05000001}:0:0:0`).subarray(0, 4))).toEqual([245, 246, 242, 0]);
    const p = synth(() => markPalettedImage(leafImage([60, 90, 40], [245, 246, 242])));
    p.lib.surfaceBinding(0x08000001, false);
    expect(Array.from(level0(p.arrays, `t:${0x05000001}:0:1:0`).subarray(0, 4))).toEqual([245, 246, 242, 0]);
  });
});

describe('one picture on surfaces of different types', () => {
  const pale = (): RgbaImage => leafImage([60, 90, 40], [245, 246, 242]);
  const TEST = 0x08000001, BLEND = 0x08000003, ADD = 0x08000004;
  const files = new Map<number, ArrayBuffer>([[TEST, surfaceFile(SurfaceType.Base1ClipMap, 0x05000001)], [BLEND, surfaceFile(SurfaceType.Base1ClipMap | SurfaceType.Alpha, 0x05000001)], [ADD, surfaceFile(SurfaceType.Base1ClipMap | SurfaceType.Additive, 0x05000001)]]);
  const held = (order: number[]) => {
    const r = rig({ getFileData: (id) => files.get(id) ?? null });
    (r.lib as unknown as { decoder: { getRGBA: () => RgbaImage } }).decoder.getRGBA = pale;
    const ids = new Map(order.map((s) => [s, r.lib.surfaceBinding(s, false).imageId]));
    const at = (s: number) => Array.from((r.arrays as unknown as { byId: Map<string, { levels: Uint8Array[] }> }).byId.get(ids.get(s)!)!.levels[0].subarray(0, 4));
    return { ids, at };
  };

  it('an alpha-tested and a blended surface share one filled layer, whichever loads first (the jungle canopy 0x05002601 has both)', () => {
    for (const order of [[TEST, BLEND], [BLEND, TEST]]) {
      const h = held(order);
      expect(h.ids.get(TEST)).toBe(h.ids.get(BLEND));
      expect(h.at(TEST), order.map((x) => x.toString(16)).join()).toEqual([60, 90, 40, 0]);
    }
  });

  it('an additive one ignores alpha and would show the filled colour: it keeps the picture as stored, on a layer of its own', () => {
    for (const order of [[TEST, ADD], [ADD, TEST]]) {
      const h = held(order);
      expect(h.at(ADD)).toEqual([245, 246, 242, 0]);
      expect(h.at(TEST)).toEqual([60, 90, 40, 0]);
    }
    expect([0, SurfaceType.Base1Image, SurfaceType.Base1ClipMap, 0x104, 0x10104, 0x10004].map(clipImageCode)).toEqual([0, 0, 1, 1, 1, 2]);
  });
});

describe('a wrapped card through meshFor', () => {
  /** One quad on a stippled (so wrapped) surface, u 1 to 2 and v 0 to 3: the shape of the shipped cards, without the game files. */
  const mesh = (type: number) => {
    const r = rig({ getFileData: (id) => (id === 0x08000001 ? surfaceFile(type, 0x05000001) : null) });
    const at = [[0, 0], [0, 1], [1, 1], [1, 0]], n = { x: 0, y: 0, z: 1 };
    const gfx = {
      surfaces: [0x08000001], drawingBSP: null,
      vertexArray: { vertices: new Map(at.map(([x, y], i) => [i, { origin: { x, y, z: 0 }, normal: n, uvs: [{ u: 1 + x, v: 3 * y }] }])) },
      polygons: [{ vertexIndices: [0, 1, 2, 3], posUVIndices: [0, 0, 0, 0], negUVIndices: [], posSurface: 0, negSurface: 0, sidesType: 1, stippling: 1 }],
    };
    const priv = r.lib as unknown as { decoder: { getRGBA: () => RgbaImage }; loadGfx: () => unknown };
    priv.decoder.getRGBA = () => leafImage([60, 90, 40], [0, 0, 0]);
    priv.loadGfx = () => gfx;
    const m = r.lib.meshes[r.lib.meshFor(0x01000001, false)];
    const uv = Array.from(m.geom.indices as ArrayLike<number>, (i) => [m.geom.uvs[i * 2], m.geom.uvs[i * 2 + 1]]);
    return { image: r.lib.slotSurface(m.slots[0])!.imageId, u: [Math.min(...uv.map((x) => x[0])), Math.max(...uv.map((x) => x[0]))], v: [Math.min(...uv.map((x) => x[1])), Math.max(...uv.map((x) => x[1]))] };
  };

  it('a cut-out clamps u, tiles v, and its UVs move to 0..1; an opaque surface on the same card is untouched', () => {
    expect(mesh(SurfaceType.Base1ClipMap)).toEqual({ image: `t:${0x05000001}:0:1:${WRAP_CLAMP_U}`, u: [0, 1], v: [0, 3] });
    expect(mesh(SurfaceType.Base1Image)).toEqual({ image: `t:${0x05000001}:0:0:0`, u: [1, 2], v: [0, 3] });
  });
});

describe.skipIf(!existsSync(PORTAL))('the shipped models', () => {
  const portal = existsSync(PORTAL) ? openDat(PORTAL) : (null as never);

  it('the redwood branch cards (0x010036DA, 0x010036DB) clamp u and still tile v', () => {
    const r = rig(portal);
    for (const id of [0x010036da, 0x010036db]) {
      const m = r.lib.meshes[r.lib.meshFor(id, false)], leaf = m.slots.map((s) => r.lib.slotSurface(s)!).filter((s) => s.surface && isClipCutout(s.surface.type));
      expect(leaf.length, id.toString(16)).toBeGreaterThan(0);
      expect(leaf.every((s) => s.imageId.endsWith(`:${WRAP_CLAMP_U}`)), leaf.map((s) => s.imageId).join()).toBe(true);
    }
  });

  it('a card modelled one picture along (0x01002195, u and v 1 to 2) clamps both ways and its mesh carries UVs from 0 to 1', () => {
    const r = rig(portal);
    const m = r.lib.meshes[r.lib.meshFor(0x01002195, false)], gfx = new GfxObj(new DatReader(portal.getFileData(0x01002195)!));
    let lo = Infinity, hi = -Infinity, n = 0;
    for (let t = 0; t < m.geom.surfaceIndices.length; t++) {
      const key = m.geom.surfaceIndices[t];
      if (!isClipCutout(Surface.read(new DatReader(portal.getFileData(gfx.surfaces[key >> 2])!)).type)) continue;
      expect(key & 3).toBe(WRAP_CLAMP); n++;
      for (let i = 0; i < 6; i++) { const c = m.geom.uvs[m.geom.indices[t * 3 + (i >> 1)] * 2 + (i & 1)]; lo = Math.min(lo, c); hi = Math.max(hi, c); }
    }
    expect(n).toBeGreaterThan(0);
    expect(lo).toBeGreaterThanOrEqual(-0.01); expect(lo).toBeLessThan(0.07);
    expect(hi).toBeLessThanOrEqual(1.01); expect(hi).toBeGreaterThan(0.93);
  });

  it('the one cut-out a script scrolls (0x01002A65) keeps its wrap: a clamped axis would freeze it', () => {
    const geo = buildGfxObjGeometry(new GfxObj(new DatReader(portal.getFileData(0x01002a65)!)));
    expect(geo.clampUV.some((c) => !c)).toBe(true); // control: it is a wrapped card
    expect(cardEdges(geo, () => true)).toBeNull();
  });
});
