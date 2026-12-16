/**
 * acgl2 texture budget: a surface whose texture finds no room in the arrays is drawn from a SHRUNK copy of the texture, never as a flat colour, and the budget a
 * bucket reserves is bytes, not a fixed 16 layers.
 *
 * The bug (owner report 2026-12-13): after a session had visited a few areas the arrays' 128 MiB level-0 budget was spent, mostly on layers nobody used (a bucket
 * for a rare 512x512 size opened with 16 layers = 16 MiB for 3 live textures), and every texture acquired after that fell to `solidAcquire(0xcccccc)`: a conifer's canopy
 * drew as one lit grey polygon, lavender at dusk, while its trunk (acquired earlier) kept its texture. The checks here use the REAL TextureArrays on the fake GL and the
 * REAL ModelLib over a synthetic portal (Surface files built byte by byte, the decoder answering with generated images), so what they pin is the layer each binding ends
 * up holding, not a mock's answer.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MAX_TOTAL_BYTES, START_BUCKET_BYTES, TextureArrays } from '../packages/acgl2/src/gl/TextureArrays.js';
import { ModelLib, SHRINK_STEPS_MAX } from '../packages/acgl2/src/world/ModelLib.js';
import { SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { markPalettedImage } from '../packages/world-geom/src/TextureDecoder.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const MIB = 1024 * 1024;
const px = (w: number, h: number, v: number): Uint8Array => new Uint8Array(w * h * 4).fill(v);

/** A Surface file: type, texture id, palette id, translucency, luminosity, diffuse. */
function surfaceFile(type: number, tex: number): ArrayBuffer {
  const b = new ArrayBuffer(24);
  const dv = new DataView(b);
  dv.setUint32(0, type, true); dv.setUint32(4, tex, true); dv.setUint32(8, 0, true);
  dv.setFloat32(12, 0, true); dv.setFloat32(16, 0, true); dv.setFloat32(20, 1, true);
  return b;
}

interface Rig {
  lib: ModelLib;
  arrays: TextureArrays;
  /** Surface ids by name; each draws its own texture (`texOf`) of size `sizes[name]`. */
  sid: Record<string, number>;
  records: Map<number, { bucket: number; layer: number; alphaRef: number }>;
}

/** A ModelLib on real texture arrays holding at most `budget` bytes, with one clip-map surface per entry of `sizes` (name -> [w, h]). */
function rig(budget: number, sizes: Record<string, [number, number]>, paletted = false, sameTexture: Record<string, string> = {}): Rig {
  const fake = createFakeGl();
  // startBucketBytes 512 KiB: a 512x512 bucket opens with ONE layer and a 256x256 one with two, so the budget arithmetic below is exact.
  const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, { maxTotalBytes: budget, startBucketBytes: 512 * 1024 });
  const files = new Map<number, ArrayBuffer>();
  const sid: Record<string, number> = {};
  const texSize = new Map<number, [number, number]>();
  let n = 0;
  const texId: Record<string, number> = {};
  for (const [name, wh] of Object.entries(sizes)) {
    const id = 0x08000000 + ++n, tex = sameTexture[name] ? texId[sameTexture[name]] : 0x05000000 + n;
    texId[name] = tex; sid[name] = id; files.set(id, surfaceFile(SurfaceType.Base1ClipMap, tex)); texSize.set(tex, wh);
  }
  const records = new Map<number, { bucket: number; layer: number; alphaRef: number }>();
  const surfaces = { set: (slot: number, r: { bucket: number; layer: number; alphaRef: number }) => { records.set(slot, { ...r }); }, tex: { shadow: new Float32Array(1024) } };
  const lib = new ModelLib({ portal: { getFileData: (id: number) => files.get(id) ?? null } as never }, null as never, arrays, surfaces as never);
  const dec = (lib as unknown as { decoder: { getRGBA: (id: number) => unknown } }).decoder;
  dec.getRGBA = (id: number) => {
    const [w, h] = texSize.get(id)!;
    const img = { data: px(w, h, 90), width: w, height: h };
    return paletted ? markPalettedImage(img) : img;
  };
  return { lib, arrays, sid, records };
}

describe('acgl2 texture arrays: a new bucket reserves bytes, not 16 layers', () => {
  it('the default budget is 512 MiB of level-0 bytes (owner decision 2026-12-13), and a TextureArrays built with no option reports it', () => {
    expect(MAX_TOTAL_BYTES).toBe(512 * MIB);
    const fake = createFakeGl();
    expect(new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, {}).summary().budgetBytes).toBe(512 * MIB);
  });

  it('a 512x512 bucket opens with 2 layers (START_BUCKET_BYTES), a 64x64 one with the usual 16', () => {
    const fake = createFakeGl();
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, {});
    const big = arrays.acquire('big', { width: 512, height: 512 }, px(512, 512, 1))!;
    const small = arrays.acquire('small', { width: 64, height: 64 }, px(64, 64, 1))!;
    expect(arrays.layerCapacity(big.bucket)).toBe(START_BUCKET_BYTES / (512 * 512 * 4)); // 2
    expect(arrays.layerCapacity(big.bucket)).toBe(2);
    expect(arrays.layerCapacity(small.bucket)).toBe(16);
    expect(arrays.summary().heldBytes).toBe(2 * 512 * 512 * 4 + 16 * 64 * 64 * 4);
  });

  it('a layer bigger than the start bytes still gets one layer, and a bucket grows by doubling up to its limit', () => {
    const fake = createFakeGl();
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, { startBucketBytes: 1 });
    const h = arrays.acquire('a', { width: 8, height: 8 }, px(8, 8, 1))!;
    expect(arrays.layerCapacity(h.bucket)).toBe(1);
    for (let i = 0; i < 5; i++) arrays.acquire(`b${i}`, { width: 8, height: 8 }, px(8, 8, 1));
    expect(arrays.layerCapacity(h.bucket)).toBe(8); // 1 -> 2 -> 4 -> 8 for six live layers
  });

  it('the rare sizes no longer starve the next size: three 512-class buckets with one texture each leave room for a fourth size under a 7 MiB budget', () => {
    // Before: each of these buckets reserved 16 layers (16 MiB at 512x512), so the first one already passed a 7 MiB budget.
    const fake = createFakeGl();
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, { maxTotalBytes: 7 * MIB });
    const a = arrays.acquire('a', { width: 512, height: 512, wrap: 'repeat' }, px(512, 512, 1));
    const b = arrays.acquire('b', { width: 512, height: 512, wrap: 'clamp' }, px(512, 512, 2));
    const c = arrays.acquire('c', { width: 256, height: 512, wrap: 'clamp' }, px(256, 512, 3));
    const d = arrays.acquire('d', { width: 128, height: 128, wrap: 'clamp' }, px(128, 128, 4));
    expect([a, b, c, d].every((h) => h !== null)).toBe(true);
  });
});

describe('acgl2 texture arrays: growth takes what the budget holds when a doubling does not fit', () => {
  it('a bucket at capacity 2 under a 3.5 MiB budget takes a third 512x512 layer at full size (the doubling to 4 would pass the budget, 3 does not), keeping 0.5 MiB of headroom', () => {
    const fake = createFakeGl();
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, { maxTotalBytes: 3.5 * MIB, startBucketBytes: 512 * 1024 });
    const key = { width: 512, height: 512, wrap: 'repeat' as const };
    const a = arrays.acquire('a', key, px(512, 512, 1))!;
    arrays.acquire('b', key, px(512, 512, 2));
    expect(arrays.layerCapacity(a.bucket)).toBe(2);
    const c = arrays.acquire('c', key, px(512, 512, 3));
    expect(c).not.toBeNull();
    expect(arrays.layerCapacity(a.bucket)).toBe(3);
    expect(arrays.summary().heldBytes).toBe(3 * MIB);
    expect(arrays.acquire('d', key, px(512, 512, 4))).toBeNull(); // the last 0.5 MiB is the headroom, not a layer
  });

  it('N1: the extension leaves one start bucket free, so a nearly spent budget still opens a small new bucket size', () => {
    const fake = createFakeGl();
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits, { maxTotalBytes: 3 * MIB, startBucketBytes: 512 * 1024 });
    const key = { width: 512, height: 512, wrap: 'repeat' as const };
    arrays.acquire('a', key, px(512, 512, 1));
    arrays.acquire('b', key, px(512, 512, 2)); // capacity 2 = 2 MiB of the 3
    arrays.acquire('c', key, px(512, 512, 3)); // the extension may not spend the last 0.5 MiB
    expect(arrays.acquire('small', { width: 64, height: 64, wrap: 'clamp' }, px(64, 64, 4))).not.toBeNull();
  });
});

describe('acgl2 ModelLib: a texture the arrays cannot hold at full size is drawn from a shrunk copy, not a flat colour', () => {
  // A 3.5 MiB budget, 1 MiB per 512x512 layer: the repeat bucket opens with 1 layer, doubles to 2, grows to 3 (the doubling to 4 does not fit, so it takes what is left, 3 MiB), and a FOURTH
  // 512x512 image finds no room at full size. The 0.5 MiB left holds a shrunk 256x256 bucket (2 layers of 256 KiB).
  const BUDGET = 3.5 * MIB;

  it('PIN: the surface that finds the arrays full holds a layer of its OWN texture, half size, with the alpha-test reference unchanged', () => {
    const r = rig(BUDGET, { trunk: [512, 512], canopy: [512, 512], third: [512, 512], fourth: [512, 512] });
    for (const k of ['trunk', 'canopy', 'third']) r.lib.surfaceBinding(r.sid[k], false); // the 512 bucket now holds 3 full layers (3 MiB of the 3.5)
    expect(r.lib.stats.degradedBindings).toBe(0);
    const b3 = r.lib.surfaceBinding(r.sid.fourth, false);
    const rec = r.records.get(b3.slot)!;
    const bucket = r.arrays.summary().buckets[rec.bucket];
    expect([bucket.w, bucket.h]).toEqual([256, 256]); // the shrunk copy, in a bucket of its own size
    expect(rec.alphaRef).toBeGreaterThan(0); // a clip surface keeps its alpha test
    expect(r.lib.stats.degradedBindings).toBe(1); // shrunk = not at full quality, so it is retried when a layer comes free
    // the texel the layer holds is the texture's, not the 0xcccccc fallback (the solid colour has its own 1x1 bucket, 'c:cccccc')
    expect(r.arrays.summary().buckets.some((x) => x.w === 1 && x.h === 1)).toBe(false);
  });

  it('PIN: with no room for any shrunk size either, the surface still ends on the solid colour (the last resort is unchanged)', () => {
    // 100 bytes holds the solid colour's 1x1 bucket (16 layers x 4 bytes) and nothing else.
    const r = rig(100, { only: [512, 512] });
    const b = r.lib.surfaceBinding(r.sid.only, false);
    const rec = r.records.get(b.slot)!;
    const bucket = r.arrays.summary().buckets[rec.bucket];
    expect([bucket.w, bucket.h]).toEqual([1, 1]);
    expect(r.lib.stats.degradedBindings).toBe(1);
    // T1: a refusal that reaches the last resort IS memory pressure: the next load evicts every idle object
    expect(r.lib.stats.pressure).toBe(true);
    (r.lib as unknown as { idle: Set<unknown> }).idle.add({ key: 'probe', parts: [] });
    expect(r.lib.stats.idleObjects).toBe(1);
    r.lib.beginLoad();
    expect(r.lib.stats.idleObjects).toBe(0);
  });

  it('a shrunk copy is shared by every surface that shrinks the same image, and is released with its last user', () => {
    const r = rig(BUDGET, { x: [512, 512], a: [512, 512], b: [512, 512], c: [512, 512], d: [512, 512] }, false, { d: 'c' }); // c and d are two surfaces over ONE texture
    for (const k of ['x', 'a', 'b']) r.lib.surfaceBinding(r.sid[k], false);
    const bc = r.lib.surfaceBinding(r.sid.c, false);
    const live = (): number => r.arrays.summary().buckets.reduce((n, x) => n + x.live, 0);
    const before = live();
    const sizeOf = (slot: number): number => r.arrays.summary().buckets[r.records.get(slot)!.bucket].w;
    expect(sizeOf(bc.slot)).toBe(256); // c's copy is a real shrunk layer, not the 1x1 solid colour
    const bd = r.lib.surfaceBinding(r.sid.d, false);
    expect(sizeOf(bd.slot)).toBe(256);
    expect(bd.slot).not.toBe(bc.slot); // two surfaces, two slots
    expect(live()).toBe(before); // ... over one shrunk layer
    expect(r.records.get(bd.slot)!.layer).toBe(r.records.get(bc.slot)!.layer);
    expect(r.records.get(bd.slot)!.bucket).toBe(r.records.get(bc.slot)!.bucket);
    const unref = (slot: number): void => (r.lib as unknown as { unrefBinding(slot: number): void }).unrefBinding(slot);
    unref(bc.slot);
    expect(live()).toBe(before); // d still holds it
    unref(bd.slot);
    expect(live()).toBe(before - 1);
  });

  it('upgrade: when a layer comes free the shrunk binding moves to the full-size image in place, and the shrunk layer is given back', () => {
    const r = rig(BUDGET, { a: [512, 512], b: [512, 512], x: [512, 512], c: [512, 512] });
    const ba = r.lib.surfaceBinding(r.sid.a, false);
    r.lib.surfaceBinding(r.sid.b, false);
    r.lib.surfaceBinding(r.sid.x, false);
    const bc = r.lib.surfaceBinding(r.sid.c, false);
    expect(r.lib.stats.degradedBindings).toBe(1);
    const shrunkBucket = r.records.get(bc.slot)!.bucket;
    expect(r.arrays.summary().buckets[shrunkBucket].w).toBe(256); // before the upgrade it samples the shrunk copy
    expect(r.arrays.summary().buckets[shrunkBucket].live).toBe(1);
    // free `a` (its mesh went): the full-size 512 bucket has a free layer again
    (r.lib as unknown as { unrefBinding(slot: number): void }).unrefBinding(ba.slot);
    r.lib.beginLoad();
    expect(r.lib.stats.degradedBindings).toBe(0);
    const bucket = r.arrays.summary().buckets[r.records.get(bc.slot)!.bucket];
    expect([bucket.w, bucket.h]).toEqual([512, 512]);
    expect(r.records.get(bc.slot)!.bucket).not.toBe(shrunkBucket);
    expect(r.arrays.summary().buckets[shrunkBucket].live).toBe(0); // the half-size copy was released
  });

  it('a paletted clip image keeps its paletted alpha reference when shrunk (the copy is a new object, so the tag has to be carried over)', () => {
    const plain = rig(BUDGET, { a: [512, 512], b: [512, 512], x: [512, 512], c: [512, 512] }, false);
    const pal = rig(BUDGET, { a: [512, 512], b: [512, 512], x: [512, 512], c: [512, 512] }, true);
    for (const x of [plain, pal]) for (const k of ['a', 'b', 'x', 'c']) x.lib.surfaceBinding(x.sid[k], false);
    const ref = (x: Rig): number => x.records.get(x.lib.surfaceBinding(x.sid.c, false).slot)!.alphaRef;
    expect(ref(pal)).not.toBe(ref(plain)); // alphaTestRef(true) differs from alphaTestRef(false)
  });

  it('R2: a no-op override on a shrunk binding returns null and adds no layer (the shrunk copy is held as <id>~n, the override compares against the base id)', () => {
    const r = rig(BUDGET, { a: [512, 512], b: [512, 512], x: [512, 512], c: [512, 512] });
    for (const k of ['a', 'b', 'x']) r.lib.surfaceBinding(r.sid[k], false);
    const bc = r.lib.surfaceBinding(r.sid.c, false);
    expect(r.lib.stats.degradedBindings).toBe(1);
    const live = (): number => r.arrays.summary().buckets.reduce((n, y) => n + y.live, 0);
    const before = live();
    expect(r.lib.overrideFor(bc.slot, undefined, undefined, '')).toBeNull();
    expect(live()).toBe(before);
  });

  it('R3: a shrink that found room is not memory pressure, so idle objects survive the next beginLoad', () => {
    const r = rig(BUDGET, { a: [512, 512], b: [512, 512], x: [512, 512], c: [512, 512] });
    for (const k of ['a', 'b', 'x', 'c']) r.lib.surfaceBinding(r.sid[k], false);
    expect(r.lib.stats.degradedBindings).toBe(1);
    expect(r.lib.stats.pressure).toBe(false);
    const idle = r.lib as unknown as { idle: Set<unknown> };
    idle.idle.add({ key: 'probe', parts: [] }); // an idle object the next load would evict under pressure
    expect(r.lib.stats.idleObjects).toBe(1);
    r.lib.beginLoad();
    expect(r.lib.stats.idleObjects).toBe(1);
  });

  it('SHRINK_STEPS_MAX bounds the halvings', () => {
    expect(SHRINK_STEPS_MAX).toBe(4);
  });
});
