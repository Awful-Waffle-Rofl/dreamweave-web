/**
 * @ac/acgl2 appearance (A3.1): an ObjDesc's texture changes and composite palette become surface slots and texture layers, and the object's SurfaceRemap.
 * No dats: surfaces are hand-written bytes behind a fake portal, the texture decoder is replaced by a counting stub that hands back small images, and the
 * model is a three-triangle mesh (one triangle per surface) added through `ModelLib.addCellObject`, so the library, the texture arrays, the surface records,
 * the dynamic band, the cull and the draw list are all the real ones. The real-dat golden against three.js is tests/verify-acgl2-appearance-dat.ts.
 *
 * What is pinned: the per-part remap pairs reach the draw records (slot AND bucket), a part with no change of its own keeps the model's surface, layers and
 * slots are shared, refcounted and given back (1000 create / destroy cycles leak none, the grace list holds its bound and revives without a decode), an
 * ObjDesc change takes the new references before it drops the old, removal through the band alone gives everything back, a full texture array degrades to
 * the model's own surface and recovers, and the frame path allocates nothing with a per-part remap in place.
 */
import { TestNode } from './_harness/testNode.js';
import { describe, expect, it } from 'vitest';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.js';
import { ItemType } from '@ac/shared';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { hashPaletteColors, markPalettedImage } from '../packages/world-geom/src/index.js';
import {
  Acgl2, AppearanceLib, ModelLib, OVERRIDE_GRACE_LIMIT, RECOMMENDED_DYNAMIC_PARTS, SurfaceRemap, REC_INTS, TextureArrays,
  type AppearanceInput, type OverrideBinding,
} from '../packages/acgl2/src/index.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { blockId, frame, matrix } from './_harness/acgl2WorldRig.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };

/** Surface file bytes: type, texture, palette (the image / clip layout), then translucency, luminosity, diffuse. */
function surfaceBytes(type: number, tex: number, pal: number): Uint8Array {
  const d = new DataView(new ArrayBuffer(24));
  d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, pal, true);
  d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
  return new Uint8Array(d.buffer);
}

const S_PALETTED = 0x08000001, S_PLAIN = 0x08000002, S_CLIP = 0x08000003;
const TEX_A = 0x06000001, TEX_B = 0x06000002, TEX_C = 0x06000003, TEX_A2 = 0x06000011, TEX_B2 = 0x06000012;

function palette(seed: number): number[] { return Array.from({ length: 2048 }, (_, i) => (0xff000000 | ((i * 7 + seed * 13) & 0xffffff)) >>> 0); }

interface Rig {
  a: Acgl2;
  lib: ModelLib;
  app: AppearanceLib;
  /** One decode per call: the number of image decodes the stub was asked for. */
  decodes: { plain: number; palette: number };
  chain: number;
  fake: ReturnType<typeof createFakeGl>;
  /** The fake portal's files: a test can add a surface and build a second model from it. */
  files: Map<number, Uint8Array>;
}

function rig(opts: { textures?: ConstructorParameters<typeof TextureArrays>[3]; dynamicParts?: number } = {}): Rig {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: opts.dynamicParts ?? RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const files = new Map<number, Uint8Array>([
    [S_PALETTED, surfaceBytes(0x2, TEX_A, 0x04000001)],
    [S_PLAIN, surfaceBytes(0x2, TEX_B, 0)],
    [S_CLIP, surfaceBytes(0x4, TEX_C, 0x04000003)],
  ]);
  const portal: DatFileSource = { getFileData: (id: number) => (files.get(id)?.buffer as ArrayBuffer | undefined) ?? null, hasFile: (id: number) => files.has(id) };
  const textures = opts.textures ? new TextureArrays(fake.gl, a.cache, a.caps, opts.textures) : a.textures!;
  const lib = new ModelLib({ portal }, a.arena!, textures, a.surfaces!);
  a.world!.store = lib;
  const decodes = { plain: 0, palette: 0 };
  // TEX_A2 is 8x8, every other texture 4x4: the replacement layer lives in ANOTHER bucket than the model's own, so a draw record that kept the old bucket is wrong
  const img = (seed: number, paletted: boolean, size = 4): { data: Uint8Array; width: number; height: number } => {
    const data = new Uint8Array(size * size * 4).fill(seed & 255);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    const image = { data, width: size, height: size };
    return paletted ? markPalettedImage(image) : image;
  };
  const dec = lib.decoder as unknown as Record<string, unknown>;
  dec.getRGBA = (tex: number, pal: number | undefined) => { decodes.plain++; return img(tex + (pal ?? 0), pal !== undefined, tex === TEX_A2 ? 8 : 4); };
  dec.getRGBAWithPalette = (tex: number, colors: number[]) => { decodes.palette++; return img(tex + colors[5], true); };
  // The model: one mesh, one triangle per surface (ordinals 0..2), as a chain a part can use.
  const positions = new Float32Array(27), normals = new Float32Array(27), uvs = new Float32Array(18), indices = new Uint16Array(9);
  for (let t = 0; t < 3; t++) {
    positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0], t * 9);
    for (let k = 0; k < 3; k++) normals[t * 9 + k * 3 + 1] = 1;
    indices.set([t * 3, t * 3 + 1, t * 3 + 2], t * 3);
  }
  const { chain } = lib.addCellObject({ positions, normals, uvs, indices, surfaceIndices: [0, 2, 4] }, [S_PALETTED, S_PLAIN, S_CLIP]);
  decodes.plain = 0; decodes.palette = 0; // the model's own three surfaces decoded above; what is counted from here is the appearance's
  return { a, lib, app: new AppearanceLib(a.world!.dyn!, lib), decodes, chain, fake, files };
}

/** An object of `n` parts, every part the model above (so every part draws the same three surfaces), Setup part indices 0..n-1. */
/** A one-triangle model over one new surface file (4x4 texture `tex`), built after the rig: its own surface needs a layer of its own. */
function addTinyModel(r: Rig, surfaceId: number, tex: number): void {
  r.files.set(surfaceId, surfaceBytes(0x2, tex, 0));
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]);
  r.lib.addCellObject({ positions, normals, uvs: new Float32Array(6), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [0] }, [surfaceId]);
}

function addCreature(r: Rig, n = 3, objId = 0x02000001, indices?: number[]): number {
  const parts = Array.from({ length: n }, (_, k) => ({ gfxId: 0x01000000 + k, chain: r.chain, local: matrix(0, 0, 0), index: indices?.[k] ?? k, scale: null }));
  // chains[].refs is the owner of the part list in a real library; the hand-built record borrows the chain, so count its uses
  r.lib.chains[r.chain].refs += n;
  const h = r.a.world!.dyn!.addObject({ objId, parts, key: objId, refs: 0 });
  expect(h).toBeGreaterThanOrEqual(0);
  r.a.world!.dyn!.setObjectPose(h, matrix(60, 0, 40));
  return h;
}

const F = frame([50, 5, -30]);
function recordsOf(r: Rig, part: number): Array<{ slot: number; bucket: number }> {
  const w = r.a.world!, out: Array<{ slot: number; bucket: number }> = [];
  for (let k = 0; k < w.opaqueCount; k++) {
    const o = k * REC_INTS;
    if (w.opaqueList[o + 2] === part) out.push({ bucket: w.opaqueList[o + 1], slot: w.opaqueList[o + 3] });
  }
  return out.sort((x, y) => x.slot - y.slot);
}
function rowsOf(r: Rig, h: number): number[] {
  const o = { first: 0, count: 0 }; r.a.world!.dyn!.rowsOf(h, o);
  return Array.from({ length: o.count }, (_, k) => o.first + k);
}
function layersInUse(r: Rig): number {
  const t = r.lib['textures' as keyof ModelLib] as unknown as TextureArrays;
  let n = 0; for (let b = 0; b < t.bucketCount; b++) n += t.liveLayers(b);
  return n;
}
function modelSlots(r: Rig): number[] { return [...r.lib.chainSlots(r.chain)].sort((x, y) => x - y); }
const slotOfSurface = (r: Rig, id: number): number => modelSlots(r).find((s) => r.lib.slotSurface(s)!.surfaceId === id)!;

describe('SurfaceRemap: per-part pairs', () => {
  it('a pair for one part wins over a pair for every part; a part with neither finds nothing; find() still answers for any part (the A3.0 contract)', () => {
    const rm = new SurfaceRemap([
      { from: 7, toSlot: 70, toBucket: 1, part: 2 },
      { from: 7, toSlot: 71, toBucket: 1 },
      { from: 8, toSlot: 80, toBucket: 2, part: 0 },
      { from: 7, toSlot: 72, toBucket: 3, part: 2 },
    ]);
    const to = (slot: number, ord: number): number => { const j = rm.findAt(slot, ord); return j < 0 ? -1 : rm.toSlot[j]; };
    expect(to(7, 2)).toBe(70);          // the part's own pair (the first of two for that slot), not the global one
    expect(to(7, 0)).toBe(71);          // another part falls to the pair for every part
    expect(to(7, 5)).toBe(71);          // a part past the last named one too
    expect(to(8, 0)).toBe(80);
    expect(to(8, 1)).toBe(-1);          // a part-0 pair is not for part 1
    expect(to(9, 0)).toBe(-1);
    expect(to(7, -1)).toBe(71);         // no ordinal (a static part never asks, but a bad one must not index out of range)
    expect(rm.toSlot[rm.find(8)]).toBe(80);
    expect(new SurfaceRemap([{ from: 3, toSlot: 4, toBucket: 5 }]).findAt(3, 9)).toBe(0); // a remap with no part pair: the A3.0 shape
  });
});

describe('appearance: the draw records receive the object\'s own slot and bucket', () => {
  it('a texture change on ONE part reaches that part\'s records only; the other parts and a second object of the same model keep the model\'s surface', () => {
    const r = rig();
    const w = r.a.world!;
    w.addBlock(blockId(0, 0));
    const h = addCreature(r, 3), other = addCreature(r, 3, 0x02000002);
    w.dyn!.setObjectPose(other, matrix(70, 0, 40));
    const own = modelSlots(r);
    w.cull(F);
    const before = rowsOf(r, h).map((row) => recordsOf(r, row));
    for (const recs of before) expect(recs.map((x) => x.slot)).toEqual(own);
    const input: AppearanceInput = { perPartTextureOverrides: new Map([[1, new Map([[TEX_A, TEX_A2]])]]) };
    expect(r.app.set(h, input)).toBe(true);
    w.cull(F);
    const rows = rowsOf(r, h);
    const res = r.app.resolvedOf(h);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ part: 1, partIndex: 1, surfaceId: S_PALETTED, clamp: false, image: `t:${TEX_A2}:67108865:0:0` });
    expect(res[0].from).toBe(slotOfSurface(r, S_PALETTED));
    expect(recordsOf(r, rows[0]).map((x) => x.slot)).toEqual(own);
    expect(recordsOf(r, rows[2]).map((x) => x.slot)).toEqual(own);
    expect(recordsOf(r, rowsOf(r, other)[1]).map((x) => x.slot)).toEqual(own);
    const mine = recordsOf(r, rows[1]);
    const changed = mine.find((x) => !own.includes(x.slot))!;
    expect(changed.slot).toBe(res[0].slot);
    expect(changed.bucket).toBe(res[0].bucket);
    expect(changed.bucket).not.toBe(recordsOf(r, rows[0])[0].bucket); // the 8x8 replacement is in another texture array than the model's 4x4 surfaces
    expect(mine.map((x) => x.slot).filter((s) => own.includes(s))).toEqual(own.filter((s) => s !== slotOfSurface(r, S_PALETTED)));
    // the slot's surface record names the layer the image holds (what the shader reads)
    const sh = r.a.surfaces!.tex.shadow;
    expect(sh[res[0].slot * 8]).toBe(res[0].bucket);
    expect(r.decodes).toEqual({ plain: 1, palette: 0 });
    // clearing restores
    r.app.set(h, null);
    w.cull(F);
    expect(recordsOf(r, rows[1]).map((x) => x.slot)).toEqual(own);
    expect(r.app.stats).toMatchObject({ objects: 0, held: 0 });
  });

  it('texture changes are addressed by the SETUP part index, not by the part\'s position in the record (a Setup part with no geometry leaves a gap)', () => {
    const r = rig();
    r.a.world!.addBlock(blockId(0, 0));
    const h = addCreature(r, 3, 0x02000001, [2, 5, 7]);          // positions 0, 1, 2 are Setup parts 2, 5, 7
    r.app.set(h, { perPartTextureOverrides: new Map([[5, new Map([[TEX_A, TEX_A2]])], [1, new Map([[TEX_A, TEX_B2]])]]) }); // 5 names position 1; 1 names no part at all
    const res = r.app.resolvedOf(h);
    expect(res.map((x) => [x.part, x.partIndex])).toEqual([[1, 5]]);
    expect(res[0].image).toBe(`t:${TEX_A2}:67108865:0:0`);
  });

  it('two parts that draw the SAME surface with different changes each get their own slot (a per-object remap could not say this)', () => {
    const r = rig();
    r.a.world!.addBlock(blockId(0, 0));
    const h = addCreature(r, 3);
    r.app.set(h, { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, TEX_A2]])], [2, new Map([[TEX_A, TEX_B2]])]]) });
    r.a.world!.cull(F);
    const rows = rowsOf(r, h);
    const from = slotOfSurface(r, S_PALETTED);
    const slotsAt = rows.map((row) => recordsOf(r, row).map((x) => x.slot));
    const s0 = slotsAt[0].find((s) => !modelSlots(r).includes(s))!, s2 = slotsAt[2].find((s) => !modelSlots(r).includes(s))!;
    expect(s0).not.toBe(s2);
    expect(slotsAt[1]).toContain(from);
    expect(slotsAt[0]).not.toContain(from);
    expect(slotsAt[2]).not.toContain(from);
  });

  it('a composite palette recolours every part: one binding per (surface, image) shared by all parts, the palette hash in the image id, the alpha-test reference of a paletted layer', () => {
    const r = rig();
    r.a.world!.addBlock(blockId(0, 0));
    const h = addCreature(r, 4);
    const pal = palette(1);
    r.app.set(h, { paletteColors: pal });
    r.a.world!.cull(F);
    const res = r.app.resolvedOf(h);
    expect(res).toHaveLength(4 * 3);                              // every part x every surface slot
    expect(new Set(res.map((x) => x.slot)).size).toBe(3);         // three bindings, shared by the four parts
    const hash = hashPaletteColors(pal);
    expect(res.every((x) => x.image.includes(`:${hash}:`))).toBe(true);
    expect(res.find((x) => x.surfaceId === S_CLIP)!.image).toBe(`t:${TEX_C}:${hash}:1:0`);
    expect(r.lib.overrideStats).toEqual({ bindings: 3, inUse: 3, grace: 0 });
    expect(r.decodes.palette).toBe(3);                            // decoded once per image, not per part
    const clipRow = r.a.surfaces!.tex.shadow.slice(res.find((x) => x.surfaceId === S_CLIP)!.slot * 8, res.find((x) => x.surfaceId === S_CLIP)!.slot * 8 + 8);
    expect(clipRow[2]).toBeCloseTo(100 / 255, 5);                 // alphaRef of a paletted clip map (retail's s_256AlphaTestRef 100), not the 200 of an unpaletted one
  });

  it('a change that resolves to the image the surface already has, and an untextured surface, produce no pair', () => {
    const r = rig();
    const h = addCreature(r, 2);
    r.app.set(h, { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, TEX_A]])], [1, new Map([[0x06009999, TEX_A2]])]]) }); // same texture; a texture no surface of the model names
    expect(r.app.resolvedOf(h)).toHaveLength(0);
    expect(r.lib.overrideStats.bindings).toBe(0);
    expect(r.decodes).toEqual({ plain: 0, palette: 0 });
  });
});

describe('appearance: layers and slots are shared, counted and given back', () => {
  it('two objects with the same appearance share every binding and decode once; the layer goes only after the last user and the grace list', () => {
    const r = rig();
    const pal = palette(2);
    const a = addCreature(r, 2), b = addCreature(r, 2, 0x02000002);
    r.app.set(a, { paletteColors: pal });
    const used = layersInUse(r);
    r.app.set(b, { paletteColors: palette(2) });                  // equal content, another array
    expect(layersInUse(r)).toBe(used);
    expect(r.decodes.palette).toBe(3);
    expect(r.app.resolvedOf(a).map((x) => x.slot)).toEqual(r.app.resolvedOf(b).map((x) => x.slot));
    r.lib.overrideGraceLimit = 0;
    r.a.world!.dyn!.removeObject(a);                              // through the band alone: the removal hook gives the references back
    expect(layersInUse(r)).toBe(used);                            // b still holds them
    r.a.world!.dyn!.removeObject(b);
    expect(layersInUse(r)).toBe(used - 3);
    expect(r.lib.overrideStats).toEqual({ bindings: 0, inUse: 0, grace: 0 });
    expect(r.app.stats).toMatchObject({ objects: 0, held: 0 });
  });

  it('grace: an appearance that comes back soon decodes nothing and takes the same slots; the LRU bound holds and evicts the OLDEST first', () => {
    const r = rig();
    r.lib.overrideGraceLimit = 6;
    const make = (seed: number): { h: number; slots: number[] } => {
      const h = addCreature(r, 1);
      r.app.set(h, { paletteColors: palette(seed) });
      return { h, slots: r.app.resolvedOf(h).map((x) => x.slot) };
    };
    const first = make(10);
    r.a.world!.dyn!.removeObject(first.h);
    expect(r.lib.overrideStats.grace).toBe(3);
    const d0 = r.decodes.palette;
    const again = make(10);                                       // revived from grace: no decode, the same slots
    expect(r.decodes.palette).toBe(d0);
    expect(again.slots).toEqual(first.slots);
    expect(r.lib.overrideStats).toEqual({ bindings: 3, inUse: 3, grace: 0 });
    r.a.world!.dyn!.removeObject(again.h);
    // fill the grace list past its bound with other appearances: 3 bindings each, bound 6
    for (let s = 11; s < 16; s++) { const m = make(s); r.a.world!.dyn!.removeObject(m.h); expect(r.lib.overrideStats.grace).toBeLessThanOrEqual(6); }
    expect(r.lib.overrideStats.grace).toBe(6);
    expect(r.lib.overrideStats.bindings).toBe(6);
    const d1 = r.decodes.palette;
    make(15);                                                     // the newest are still there ...
    expect(r.decodes.palette).toBe(d1);
    make(10);                                                     // ... the oldest (seed 10, then 11) were evicted: decoded again
    expect(r.decodes.palette).toBe(d1 + 3);
  });

  it('churn: 1000 create / change / destroy cycles leak no layer, no slot, no binding and no appearance record; the grace list stays within its bound', () => {
    const r = rig();
    const w = r.a.world!;
    const baselineLayers = layersInUse(r);
    const slots0 = (r.lib as unknown as { nextSlot: number }).nextSlot;
    const live: number[] = [];
    let maxGrace = 0, maxLayers = 0;
    for (let i = 0; i < 1000; i++) {
      const h = addCreature(r, 1 + (i % 4), 0x02000000 + (i % 7));
      r.app.set(h, i % 3 === 0 ? { paletteColors: palette(i % 40) } : { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, 0x06000100 + (i % 25)]])]]), paletteColors: i % 3 === 1 ? palette(i % 9) : undefined });
      if (i % 5 === 0) r.app.set(h, { paletteColors: palette((i + 1) % 40) }); // an ObjDesc change
      live.push(h);
      if (live.length > 8) w.dyn!.removeObject(live.shift()!);
      maxGrace = Math.max(maxGrace, r.lib.overrideStats.grace);
      maxLayers = Math.max(maxLayers, layersInUse(r));
    }
    while (live.length) w.dyn!.removeObject(live.pop()!);
    expect(r.app.stats).toEqual({ objects: 0, held: 0, refused: 0, pending: 0 });
    expect(r.lib.overrideStats.inUse).toBe(0);
    expect(r.lib.overrideStats.grace).toBeLessThanOrEqual(OVERRIDE_GRACE_LIMIT);
    expect(maxGrace).toBeLessThanOrEqual(OVERRIDE_GRACE_LIMIT);
    r.lib.flushGrace();
    expect(r.lib.overrideStats).toEqual({ bindings: 0, inUse: 0, grace: 0 });
    expect(layersInUse(r)).toBe(baselineLayers);                  // every layer is back (the model's own surfaces were never held by an override)
    expect(maxLayers).toBeGreaterThan(baselineLayers + 10);       // the loop really held layers: the zero above is not an idle loop's
    expect((r.lib as unknown as { nextSlot: number }).nextSlot - slots0).toBeLessThanOrEqual(8 * 3 + OVERRIDE_GRACE_LIMIT + 3 * 4); // slots are reused, not minted per cycle
    expect(w.dyn!.stats.objects).toBe(0);
  }, 120_000);

  it('an ObjDesc change holds the new references before it drops the old: an image both sets name keeps its layer and decodes once', () => {
    const r = rig();
    r.lib.overrideGraceLimit = 0;
    const h = addCreature(r, 1);
    r.app.set(h, { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, TEX_A2], [TEX_B, TEX_B2]])]]) });
    const first = r.app.resolvedOf(h).map((x) => ({ image: x.image, slot: x.slot }));
    expect(first).toHaveLength(2);
    const d = r.decodes.plain;
    r.app.set(h, { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, TEX_A2]])]]) });  // B's change gone, A's kept
    expect(r.decodes.plain).toBe(d);                                // A2 was never released and decoded again
    const now = r.app.resolvedOf(h);
    expect(now).toHaveLength(1);
    expect(now[0].slot).toBe(first.find((x) => x.image.includes(String(TEX_A2)))!.slot);
    expect(r.lib.overrideStats).toEqual({ bindings: 1, inUse: 1, grace: 0 });
    r.app.set(h, { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, TEX_B2]])]]) });  // a different texture: the old binding goes (limit 0), the new is made
    expect(r.lib.overrideStats).toEqual({ bindings: 1, inUse: 1, grace: 0 });
    expect(r.decodes.plain).toBe(d + 1);
  });

  it('a stale or dead handle is refused, and a queued appearance for an object that is removed before its turn is dropped', () => {
    const r = rig();
    const h = addCreature(r, 1);
    expect(r.app.queue(h, { paletteColors: palette(3) })).toBe(true);
    expect(r.app.isPending(h)).toBe(true);
    r.a.world!.dyn!.removeObject(h);
    expect(r.app.isPending(h)).toBe(false);
    expect(r.app.pump(5)).toBe(0);
    expect(r.app.set(h, { paletteColors: palette(3) })).toBe(false);
    expect(r.app.queue(h, null)).toBe(false);
    const h2 = addCreature(r, 1);
    expect(h2).not.toBe(h);
    expect(r.app.resolvedOf(h2)).toHaveLength(0);                   // the reused slot carries nothing of the removed object's
  });

  it('queue + pump resolve a crowd a few at a time, the newest request for a handle wins, and an unresolved object draws the model\'s surfaces', () => {
    const r = rig();
    r.a.world!.addBlock(blockId(0, 0));
    const hs = [addCreature(r, 1), addCreature(r, 1, 0x02000002), addCreature(r, 1, 0x02000003)];
    for (const h of hs) r.app.queue(h, { paletteColors: palette(4) });
    r.app.queue(hs[0], { paletteColors: palette(5) });            // replaces the first request
    r.a.world!.cull(F);
    expect(recordsOf(r, rowsOf(r, hs[1])[0]).map((x) => x.slot)).toEqual(modelSlots(r));
    expect(r.app.pump(2)).toBe(2);
    expect(r.app.stats.pending).toBe(1);
    expect(r.app.pump(2)).toBe(1);
    expect(r.app.stats.pending).toBe(0);
    expect(r.app.resolvedOf(hs[0])[0].image).toContain(hashPaletteColors(palette(5)));
    expect(r.app.resolvedOf(hs[1])[0].image).toContain(hashPaletteColors(palette(4)));
  });
});

describe('appearance: a crowd', () => {
  it('every character of a crowd that outgrows one texture bucket is fully dressed (a robe kept the model\'s bare chest: its two 256x256 textures found their bucket full)', () => {
    const r = rig(); // the page's own arrays; every palette is its own 4x4 images, on a device with 256 layers per array
    const crowd = Array.from({ length: 120 }, (_, i) => { const h = addCreature(r, 1, 0x02000001 + i); r.app.set(h, { paletteColors: palette(100 + i) }); return h; });
    expect(layersInUse(r)).toBeGreaterThan(256);                  // the crowd really is past one bucket
    expect(crowd.filter((h) => !r.app.complete(h) || r.app.resolvedOf(h).length !== 3)).toEqual([]);
    expect(r.app.stats.refused).toBe(0);
    const last = crowd[crowd.length - 1];
    r.a.world!.addBlock(blockId(0, 0));
    r.a.world!.cull(F);
    const drawn = recordsOf(r, rowsOf(r, last)[0]);
    const mine = r.app.resolvedOf(last).map((x) => ({ slot: x.slot, bucket: x.bucket })).sort((x, y) => x.slot - y.slot);
    expect(drawn).toEqual(mine);                                  // the draw binds the bucket the layer is in
    expect(new Set(crowd.flatMap((h) => r.app.resolvedOf(h).map((x) => x.bucket))).size).toBeGreaterThan(1);
  });
});

describe('appearance: a full texture array degrades to the model\'s surface and recovers', () => {
  it('refused pairs keep the model\'s own slot (never a missing layer), count as refused, and are retried once a layer was freed; the grace list is flushed before giving up', () => {
    // 4x4 images: a byte budget of 9 layers in all. The model's own three surfaces hold 3 of them, so room is left for two appearance sets of three.
    const r = rig({ textures: { maxTotalBytes: 9 * 4 * 4 * 4, startLayers: 9 } });
    r.lib.overrideGraceLimit = 64;
    const a = addCreature(r, 1), b = addCreature(r, 1, 0x02000002);
    r.app.set(a, { paletteColors: palette(20) });                 // 3 layers
    const old = addCreature(r, 1, 0x02000003);
    r.app.set(old, { paletteColors: palette(21) });               // 3 more: the budget is spent (3 + 3 + 3)
    r.a.world!.dyn!.removeObject(old);                            // into grace, still holding 3 layers
    expect(layersInUse(r)).toBe(9);
    r.app.set(b, { paletteColors: palette(22) });                 // refused at first, the grace flush makes room, so it succeeds
    expect(r.app.complete(b)).toBe(true);
    expect(r.app.resolvedOf(b)).toHaveLength(3);
    // now genuinely full: a holds 3, b holds 3
    const c = addCreature(r, 1, 0x02000004);
    r.app.set(c, { paletteColors: palette(23) });
    expect(r.app.complete(c)).toBe(false);
    expect(r.app.resolvedOf(c)).toHaveLength(0);
    expect(r.app.stats.refused).toBe(3);
    r.a.world!.addBlock(blockId(0, 0));
    r.a.world!.cull(F);
    expect(recordsOf(r, rowsOf(r, c)[0]).map((x) => x.slot)).toEqual(modelSlots(r));  // the model's own surfaces, not a hole
    expect(r.app.retryRefused()).toBe(0);                         // nothing freed yet: no point decoding again
    r.lib.overrideGraceLimit = 0;
    r.a.world!.dyn!.removeObject(a);                              // frees 3 layers
    expect(r.app.retryRefused()).toBe(1);
    expect(r.app.complete(c)).toBe(true);
    expect(r.app.resolvedOf(c)).toHaveLength(3);
  });
});

describe('appearance: review hardening (A3.1 review of #476)', () => {
  it('F2: a refused model layer reclaims the grace list on the next beginLoad, so the degraded binding upgrades instead of waiting on unrelated frees', () => {
    const r = rig({ textures: { maxTotalBytes: 9 * 4 * 4 * 4 + 9 * 2 * 2 * 4, startLayers: 9 } });
    r.lib.overrideGraceLimit = 64;
    const a = addCreature(r, 1), old = addCreature(r, 1, 0x02000003);
    r.app.set(a, { paletteColors: palette(20) });
    r.app.set(old, { paletteColors: palette(21) });               // 3 model + 3 + 3: what is left of the budget holds a 2x2 bucket, no tenth 4x4 layer
    r.a.world!.dyn!.removeObject(old);                            // 3 layers idle in grace
    expect(r.lib.overrideStats.grace).toBe(3);
    addTinyModel(r, 0x08000010, 0x06000020);                      // no room at full size: it draws a shrunk copy, degraded
    expect(r.lib.stats.degradedBindings).toBe(1);
    expect(r.lib.stats.pressure).toBe(false);                     // the shrunk copy fitted: it is `reclaim`, not pressure, that gives the grace list back
    r.lib.beginLoad();                                            // the shrunk copy is upgraded into the room the grace list gives back
    expect(r.lib.overrideStats.grace).toBe(0);
    expect(r.lib.stats.degradedBindings).toBe(0);
  });

  it('F3: two different palettes that hash alike get two bindings (distinct id, own layer), the same palette content shares one, and both are given back', () => {
    const r = rig();
    const from = slotOfSurface(r, S_PALETTED);
    const p1 = palette(1), p2 = palette(2), p1again = p1.slice();
    const b1 = r.lib.overrideFor(from, undefined, p1, 'COLLIDE') as OverrideBinding;
    const b2 = r.lib.overrideFor(from, undefined, p2, 'COLLIDE') as OverrideBinding;
    const b3 = r.lib.overrideFor(from, undefined, p1again, 'COLLIDE') as OverrideBinding;
    expect(b2).not.toBe(b1);
    expect(b2.key).not.toBe(b1.key);
    expect(b2.imageId).not.toBe(b1.imageId);
    expect(b2.slot).not.toBe(b1.slot);
    expect(b3).toBe(b1);                                          // same content: shared, not a third binding
    expect(b1.refs).toBe(2);
    expect(r.decodes.palette).toBe(2);                            // one decode per distinct palette
    expect(r.lib.overrideStats.bindings).toBe(2);
    // the stored palette is a private copy: changing the caller's array later cannot turn a hit into a miss
    p1[5] ^= 1;
    expect(r.lib.overrideFor(from, undefined, p1again, 'COLLIDE')).toBe(b1);
    for (const b of [b1, b1, b1, b2]) r.lib.releaseOverride(b);
    r.lib.flushGrace();
    expect(r.lib.overrideStats.bindings).toBe(0);
  });

  it('F4: a throw midway through set() gives back what that call took and leaves the previous appearance alone; an empty pump allocates nothing', () => {
    const r = rig();
    const h = addCreature(r, 3);
    r.app.set(h, { paletteColors: palette(30) });
    const before = r.lib.overrideStats.inUse, held = r.app.stats.held, resolved = r.app.resolvedOf(h);
    let n = 0;
    const real = r.lib.slotSurface.bind(r.lib);
    r.lib.slotSurface = (slot: number) => { if (++n === 4) throw new Error('boom'); return real(slot); };
    expect(() => r.app.set(h, { paletteColors: palette(31) })).toThrow('boom');
    r.lib.slotSurface = real;
    expect(r.lib.overrideStats.inUse).toBe(before);               // only the previous appearance's bindings are in use: nothing leaked
    expect(r.app.stats.held).toBe(held);
    expect(r.app.resolvedOf(h)).toBe(resolved);
    r.app.release(h);
    expect(r.lib.overrideStats.inUse).toBe(0);
    // pump with nothing queued: no allocation per call
    for (let i = 0; i < 20000; i++) r.app.pump();
    expect(youngGrowth(() => { r.app.pump(); }, 30000, 5000)).toBeLessThan(100_000); // the measuring itself costs about 2.5 KB a window; one array per call would add 30000 x 16 bytes or more
    expect(controlGrowth()).toBeGreaterThan(250_000);
  });
});

describe('appearance: the frame path allocates nothing with a per-part remap in place', () => {
  it('cull + draw over objects carrying per-part remaps allocates nothing once warm; the probe sees an allocation when one is added', () => {
    const r = rig();
    const w = r.a.world!;
    [0, 1].forEach((bx) => w.addBlock(blockId(bx, 0)));
    const hs: number[] = [];
    for (let k = 0; k < 20; k++) {
      const h = addCreature(r, 4, 0x02000100 + k);
      r.app.set(h, k % 2 === 0 ? { paletteColors: palette(k % 4) } : { perPartTextureOverrides: new Map([[1, new Map([[TEX_A, TEX_A2]])], [3, new Map([[TEX_B, TEX_B2]])]]) });
      hs.push(h);
    }
    const entry = new Float64Array(16); entry[0] = entry[5] = entry[10] = entry[15] = 1;
    const f = frame([100, 30, -60]);
    let t = 0;
    const once = (): void => {
      t++;
      for (let k = 0; k < hs.length; k++) { entry[12] = 20 + k * 6 + (t & 1); entry[13] = 1; entry[14] = 30 + k; w.dyn!.setObjectPose(hs[k], entry); }
      r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    };
    try {
      for (let i = 0; i < 4; i++) once();
      r.fake.setQuiet(true);
      for (let i = 0; i < 6000; i++) once();
      const delta = youngGrowth(once, 6000);
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000);
      expect(controlGrowth()).toBeGreaterThan(250_000);
      let keep: Float64Array | null = null;
      expect(youngGrowth(() => { once(); keep = new Float64Array(32); }, 6000)).toBeGreaterThan(250_000);
      void keep;
      expect(w.dyn!.stats.posed).toBeGreaterThan(0);
      expect(w.opaqueCount).toBeGreaterThan(0);
    } finally { r.fake.setQuiet(false); }
  }, 180_000);
});

// ------------------------------------------------------------------------------------------------ the host feed against the real library (A3.3, #478)

describe('appearance: the A3.3 object feed driving the real AppearanceLib', () => {
  /** The feed's target over the real dynamic band: what `ServerObjects.create` / `remove` do to the band, without a Setup. */
  function target(r: Rig): Acgl2ObjectTarget {
    const dyn = r.a.world!.dyn!;
    const t: Acgl2ObjectTarget = {
      create: (init: { setupId: number }): number => addCreature(r, 1, init.setupId),
      setPose: (h: number, entry: ArrayLike<number>): boolean => { dyn.setObjectPose(h, entry as never); return true; },
      attach: (): boolean => false,
      detach: (): boolean => false,
      setTranslucency: (): boolean => true,
      setLuminosity: (): boolean => true,
      setDiffuse: (): boolean => true,
      hide: (): boolean => true,
      remove: (h: number): boolean => { dyn.removeObject(h); return true; },
      isFiled: (h: number): boolean => dyn.isFiled(h),
      setScale: (): boolean => true,
      setPhysicsState: (): boolean => true,
    };
    return t;
  }
  function feedOf(r: Rig, world: Map<number, FeedObject>): Acgl2ObjectFeed {
    const feed = new Acgl2ObjectFeed({
      objects: () => world, frames: () => null, cellHeld: () => true,
      appearanceOf: (o) => ({ paletteColors: palette(o.guid & 0xff) }),
    }, (where, err) => { throw new Error(`${where}: ${String(err)}`); });
    feed.attach(target(r), r.app);
    return feed;
  }
  function obj(guid: number, setupId: number): FeedObject {
    const mesh = new TestNode();
    const part = new TestNode(); part.name = 'part_0'; part.add(new TestNode()); mesh.add(part);
    mesh.position.set(60, 0, 40);
    return {
      guid, setupId, record: recordFromRoot(mesh), itemType: ItemType.Creature, objectDescFlags: 0, mesh, basePalette: 0x04000001, subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 4 }],
      textureChanges: [], animPartChanges: [], wielderId: 0, placement: undefined, translucency: 0,
    } as unknown as FeedObject;
  }

  it('N5: an ObjDescEvent (new arrays and mesh) takes the old handle out and dresses the new one: the library holds one object\'s bindings, and removal gives them all back', () => {
    const r = rig();
    r.a.world!.addBlock(blockId(0, 0));
    const world = new Map<number, FeedObject>();
    const o = obj(0x80000501, 0x02000001);
    world.set(o.guid, o);
    const feed = feedOf(r, world);
    for (let f = 1; f <= 3; f++) feed.update(f, { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true });
    const one = r.app.stats.held;
    expect(one).toBeGreaterThan(0);
    expect(r.app.stats.objects).toBe(1);
    const first = feed.handleOf(o.guid);
    expect(first).toBeGreaterThanOrEqual(0);
    const fresh = obj(o.guid, o.setupId);
    const next = { ...o, record: fresh.record, subPalettes: [{ paletteId: 0x04000003, offset: 0, length: 4 }] } as FeedObject;
    world.set(o.guid, next);
    for (let f = 4; f <= 6; f++) feed.update(f, { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true });
    expect(feed.handleOf(o.guid)).not.toBe(first);
    expect(r.app.stats.objects).toBe(1); // the old object's appearance was released with its handle
    expect(r.app.stats.held).toBe(one);
    world.clear();
    feed.update(7, { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true });
    expect(r.app.stats.objects).toBe(0);
    expect(r.app.stats.held).toBe(0);
  });

  it('N2: with the texture array full the real library answers set() true but complete() false: a CREATURE is drawn partly dressed (zero missing) and dressed again once room is freed; an ITEM is kept out with nothing leaked until then', () => {
    const r = rig({ textures: { maxTotalBytes: 9 * 4 * 4 * 4, startLayers: 9 } });
    r.a.world!.addBlock(blockId(0, 0));
    r.lib.overrideGraceLimit = 0;
    const world = new Map<number, FeedObject>();
    const objs = [0x80000511, 0x80000512, 0x80000513].map((g, i) => obj(g, 0x02000001 + i));
    for (const o of objs) world.set(o.guid, o);
    const feed = feedOf(r, world);
    const knobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };
    for (let f = 1; f <= 4; f++) feed.update(f, knobs);
    expect(feed.handleOf(objs[0].guid)).toBeGreaterThanOrEqual(0);
    expect(feed.handleOf(objs[1].guid)).toBeGreaterThanOrEqual(0);
    const third = feed.handleOf(objs[2].guid);
    expect(third).toBeGreaterThanOrEqual(0); // drawn although the library could not bind every surface
    expect(r.app.complete(feed.handleOf(objs[0].guid))).toBe(true);
    expect(r.app.complete(third)).toBe(false);
    expect(r.app.stats.objects).toBe(3);
    world.delete(objs[0].guid); // frees three layers
    for (let f = 5; f < 5 + 70; f++) feed.update(f, knobs); // past the redress wait
    expect(feed.handleOf(objs[2].guid)).toBe(third); // never rebuilt
    expect(r.app.complete(third)).toBe(true);
    // the control: an item in the same full array is refused and holds nothing (it stays on three)
    const r2 = rig({ textures: { maxTotalBytes: 9 * 4 * 4 * 4, startLayers: 9 } });
    r2.a.world!.addBlock(blockId(0, 0));
    r2.lib.overrideGraceLimit = 0;
    const w2 = new Map<number, FeedObject>();
    const fill = [0x80000521, 0x80000522].map((g, i) => obj(g, 0x02000001 + i));
    for (const o of fill) w2.set(o.guid, o);
    const it2 = obj(0x80000523, 0x02000003); (it2 as { itemType: number }).itemType = ItemType.Misc; w2.set(it2.guid, it2);
    const feed2 = feedOf(r2, w2);
    for (let f = 1; f <= 4; f++) feed2.update(f, knobs);
    expect(feed2.handleOf(it2.guid)).toBe(-1);
    expect(r2.app.stats.objects).toBe(2);
  });
});
