/**
 * @ac/acgl2 appearance on a second viewport's objects (A4.8c.0). `AppearanceLib` used to write an object's surface remap into the WORLD band, while a
 * viewport's fill reads the remap its own band keeps (`Viewport.setRemap`), so a dressed paperdoll drew undressed. `Acgl2.attachDats` now gives the
 * library a router that sends a handle's remap to the viewport that holds it. Everything here is the real Acgl2 (attachDats on a fake portal, the real
 * ModelLib, texture arrays, surface records, the viewport's fill and the world's cull); only the decoder and the model are hand-built, as in
 * tests/verify-acgl2-appearance.ts.
 *
 * What is pinned, always through the DRAW RECORDS (what the viewport's fill and the world's cull emit), never through Appearance's own state:
 *  - a dressed viewport object's records carry the replacement surface slot and bucket;
 *  - per part: two parts drawing one surface with different changes get different slots in the viewport (the fill asks `findAt(slot, part)`);
 *  - a world object is unaffected by a viewport object's dressing, and the other way round, and both can be dressed at once;
 *  - clearing the appearance and removing the object clear the viewport's remap (a later object that reuses the slot draws undressed);
 *  - the references an appearance holds come back when the viewport object is removed.
 */
import { describe, expect, it } from 'vitest';
import { markPalettedImage } from '../packages/world-geom/src/index.js';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, REC_INTS, creatureEntryInto, type ObjectRec, type Viewport } from '../packages/acgl2/src/index.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { blockId, frame, matrix } from './_harness/acgl2WorldRig.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const F = frame([50, 5, -30]);

function surfaceBytes(type: number, tex: number, pal: number): Uint8Array {
  const d = new DataView(new ArrayBuffer(24));
  d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, pal, true);
  d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
  return new Uint8Array(d.buffer);
}
const S_PALETTED = 0x08000001, S_PLAIN = 0x08000002;
const TEX_A = 0x06000001, TEX_B = 0x06000002, TEX_A2 = 0x06000011, TEX_B2 = 0x06000012;
const GFX = 0x01000001;

interface Rec { slot: number; bucket: number; part: number }

function build() {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const files = new Map<number, Uint8Array>([[S_PALETTED, surfaceBytes(0x2, TEX_A, 0x04000001)], [S_PLAIN, surfaceBytes(0x2, TEX_B, 0)]]);
  const portal: DatFileSource = { getFileData: (id: number) => (files.get(id)?.buffer as ArrayBuffer | undefined) ?? null, hasFile: (id: number) => files.has(id) };
  a.attachDats({ cell: { getFileData: () => null }, portal, region: { terrainInfo: { landSurfaces: { texMerge: null } } } } as never);
  const lib = a.lib!;
  const img = (seed: number, paletted: boolean, size = 4): { data: Uint8Array; width: number; height: number } => {
    const data = new Uint8Array(size * size * 4).fill(seed & 255);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    const image = { data, width: size, height: size };
    return paletted ? markPalettedImage(image) : image;
  };
  const dec = lib.decoder as unknown as Record<string, unknown>;
  dec.getRGBA = (tex: number, pal: number | undefined) => img(tex + (pal ?? 0), pal !== undefined, tex === TEX_A2 ? 8 : 4);
  dec.getRGBAWithPalette = (tex: number, colors: number[]) => img(tex + colors[5], true);
  // one mesh, one opaque triangle per surface (S_PALETTED, S_PLAIN)
  const positions = new Float32Array(18), normals = new Float32Array(18), uvs = new Float32Array(12), indices = new Uint16Array(6);
  for (let t = 0; t < 2; t++) {
    positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0], t * 9);
    for (let k = 0; k < 3; k++) normals[t * 9 + k * 3 + 1] = 1;
    indices.set([t * 3, t * 3 + 1, t * 3 + 2], t * 3);
  }
  const { chain } = lib.addCellObject({ positions, normals, uvs, indices, surfaceIndices: [0, 2] }, [S_PALETTED, S_PLAIN]);
  // a creature of `n` parts, every part the model above: `objectFor` of the GfxObj id hands it to the viewport's `objects.create` and to `dyn.addObject`
  const recFor = (n: number): ObjectRec => {
    lib.chains[chain].refs += n;
    return { objId: GFX, parts: Array.from({ length: n }, (_, k) => ({ gfxId: 0x01000000 + k, chain, local: matrix(0, 0, 0), index: k, scale: null })), key: GFX, refs: 0 };
  };
  let want = 3;
  (lib as unknown as { objectFor: () => ObjectRec }).objectFor = () => recFor(want);
  const modelSlots = [...lib.chainSlots(chain)].sort((x, y) => x - y);
  const viewportObject = (vp: Viewport, parts = 3): number => {
    want = parts;
    const h = vp.objects.create({ setupId: GFX });
    expect(h).toBeGreaterThanOrEqual(0);
    vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0, 2, 0], 0));
    return h;
  };
  const worldObject = (parts = 3): number => {
    want = parts;
    const h = a.world!.dyn!.addObject(recFor(parts));
    expect(h).toBeGreaterThanOrEqual(0);
    a.world!.dyn!.setObjectPose(h, matrix(60, 0, 40));
    return h;
  };
  a.world!.addBlock(blockId(0, 0));
  const vpRecords = (vp: Viewport): Rec[] => {
    vp.render(TARGET);
    const { opaque } = vp.recordsForTest(), out: Rec[] = [];
    for (let o = 0; o < opaque.length; o += REC_INTS) out.push({ bucket: opaque[o + 1], part: opaque[o + 2], slot: opaque[o + 3] });
    return out;
  };
  const worldRecords = (): Rec[] => {
    a.world!.cull(F);
    const w = a.world!, out: Rec[] = [];
    for (let k = 0; k < w.opaqueCount; k++) { const o = k * REC_INTS; out.push({ bucket: w.opaqueList[o + 1], part: w.opaqueList[o + 2], slot: w.opaqueList[o + 3] }); }
    return out;
  };
  const rowsOf = (h: number): number[] => { const o = { first: 0, count: 0 }; a.world!.dyn!.rowsOf(h, o); return Array.from({ length: o.count }, (_, k) => o.first + k); };
  const slotOfSurface = (id: number): number => modelSlots.find((s) => lib.slotSurface(s)!.surfaceId === id)!;
  return { a, lib, vpRecords, worldRecords, rowsOf, viewportObject, worldObject, modelSlots, slotOfSurface };
}

const paletteInput = (seed: number): { paletteColors: number[] } => ({ paletteColors: Array.from({ length: 2048 }, (_, i) => (0xff000000 | ((i * 7 + seed * 13) & 0xffffff)) >>> 0) });
const notOwn = (r: Rec[], own: number[]): Rec[] => r.filter((x) => !own.includes(x.slot));

describe('appearance on a viewport object (A4.8c.0)', () => {
  it('a dressed viewport object draws the replacement slot and bucket from the viewport\'s fill; undressed it draws the model\'s own', () => {
    const t = build();
    const vp = t.a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 64 } });
    const h = t.viewportObject(vp);
    vp.setCamera([0, -5, 1]);
    const before = t.vpRecords(vp);
    expect(before.map((x) => x.slot).sort((x, y) => x - y)).toEqual([...t.modelSlots, ...t.modelSlots, ...t.modelSlots].sort((x, y) => x - y)); // 3 parts x 2 surfaces, all own
    expect(t.a.appearance!.set(h, paletteInput(1))).toBe(true);
    const res = t.a.appearance!.resolvedOf(h);
    expect(res).toHaveLength(3 * 2);
    const after = t.vpRecords(vp);
    expect(after).toHaveLength(before.length);
    expect(notOwn(after, t.modelSlots)).toHaveLength(after.length);                       // every record is a replacement: nothing is left undressed
    expect(new Set(after.map((x) => x.slot))).toEqual(new Set(res.map((x) => x.slot)));
    for (const x of after) {                                                              // and the bucket travels with the slot
      const r = res.find((y) => y.slot === x.slot)!;
      expect(x.bucket).toBe(r.bucket);
    }
    // clearing restores the model's own surfaces
    expect(t.a.appearance!.set(h, null)).toBe(true);
    expect(t.vpRecords(vp).map((x) => x.slot).sort((x, y) => x - y)).toEqual(before.map((x) => x.slot).sort((x, y) => x - y));
  });

  it('a per-part texture change reaches only its own part in the viewport, and two parts that draw one surface differently get different slots', () => {
    const t = build();
    const vp = t.a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 64 } });
    const h = t.viewportObject(vp, 3);
    vp.setCamera([0, -5, 1]);
    const from = t.slotOfSurface(S_PALETTED);
    t.a.appearance!.set(h, { perPartTextureOverrides: new Map([[0, new Map([[TEX_A, TEX_A2]])], [2, new Map([[TEX_A, TEX_B2]])]]) });
    const first = vpFirstRow(t, h), recs = t.vpRecords(vp);
    const slotsOf = (part: number): number[] => recs.filter((x) => x.part === first + part).map((x) => x.slot);
    const s0 = slotsOf(0).find((s) => !t.modelSlots.includes(s))!, s2 = slotsOf(2).find((s) => !t.modelSlots.includes(s))!;
    expect(s0).toBeDefined(); expect(s2).toBeDefined();
    expect(s0).not.toBe(s2);                       // find(slot) would have given part 2 part 0's replacement
    expect(slotsOf(1)).toContain(from);            // the part with no change keeps the model's surface
    expect(slotsOf(0)).not.toContain(from);
    expect(slotsOf(2)).not.toContain(from);
  });

  it('a world object is unaffected by a viewport object\'s dressing, a viewport object by the world\'s, and both can be dressed at once', () => {
    const t = build();
    const vp = t.a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 64 } });
    const hv = t.viewportObject(vp, 2), hw = t.worldObject(2);
    vp.setCamera([0, -5, 1]);
    const own = t.modelSlots;
    t.a.appearance!.set(hv, paletteInput(1));
    expect(notOwn(t.worldRecords(), own)).toHaveLength(0);                                // the world's two objects' records are all the model's own
    expect(t.worldRecords()).toHaveLength(2 * 2);
    expect(notOwn(t.vpRecords(vp), own)).toHaveLength(2 * 2);                             // the viewport's are all dressed
    t.a.appearance!.set(hv, null);
    t.a.appearance!.set(hw, paletteInput(2));
    expect(notOwn(t.vpRecords(vp), own)).toHaveLength(0);                                 // now the other way round
    const wr = t.worldRecords();
    expect(notOwn(wr, own)).toHaveLength(wr.length);
    expect(wr).toHaveLength(2 * 2);
    t.a.appearance!.set(hv, paletteInput(1));                                             // both dressed at once, each from its own side
    expect(notOwn(t.vpRecords(vp), own)).toHaveLength(2 * 2);
    expect(notOwn(t.worldRecords(), own)).toHaveLength(2 * 2);
  });

  it('removing a dressed viewport object clears both sides: its references come back and a later object in the same slot draws undressed', () => {
    const t = build();
    const vp = t.a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 64 } });
    const hv = t.viewportObject(vp, 2), hw = t.worldObject(2);
    vp.setCamera([0, -5, 1]);
    t.a.appearance!.set(hv, paletteInput(1));
    t.a.appearance!.set(hw, paletteInput(1));
    expect(t.a.appearance!.stats.objects).toBe(2);
    expect(t.lib.overrideStats.inUse).toBeGreaterThan(0);
    vp.objects.remove(hv);
    expect(t.a.appearance!.stats.objects).toBe(1);                                        // dropped through DynamicParts.onRemoved
    const h2 = t.viewportObject(vp, 2);                                                   // the lowest free slot: the removed object's
    expect(h2 % t.a.world!.dyn!.cap).toBe(hv % t.a.world!.dyn!.cap);
    expect(notOwn(t.vpRecords(vp), t.modelSlots)).toHaveLength(0);                        // no remap left behind in the viewport's band
    t.a.world!.dyn!.removeObject(hw);
    expect(t.a.appearance!.stats).toMatchObject({ objects: 0, held: 0 });
    const h3 = t.worldObject(2);
    expect(notOwn(t.worldRecords(), t.modelSlots)).toHaveLength(0);                       // and none in the world's
    expect(h3).toBeGreaterThanOrEqual(0);
    expect(t.rowsOf(h3)).toHaveLength(2);
  });
});

/** The band row of an object's first part: the viewport's records name parts by band row. */
function vpFirstRow(t: ReturnType<typeof build>, h: number): number { return t.rowsOf(h)[0]; }
