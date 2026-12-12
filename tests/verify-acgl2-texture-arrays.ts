/**
 * @ac/acgl2 TextureArrays: buckets keyed by size/format/wrap, refcounted layers, growth, limits derived from the device
 * (tested at the WebGL2 minimums) and the mip chain builder.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MAX_GROUP_BYTES, TextureArrays, buildMipChain, mipLevelCount, mipSize } from '../packages/acgl2/src/gl/TextureArrays.js';
import { FAKE_MINIMUMS, createFakeGl, type FakeLimits } from './_harness/acgl2FakeGl.ts';

function rig(limits: Partial<FakeLimits> = {}, opts: { startLayers?: number; maxTotalBytes?: number } = {}) {
  const fake = createFakeGl({ limits });
  const cache = new GlStateCache(fake.gl);
  const arrays = new TextureArrays(fake.gl, cache, fake.limits, opts);
  return { fake, cache, arrays };
}

const img = (w: number, h: number, v = 100): Uint8Array => new Uint8Array(w * h * 4).fill(v);

describe('acgl2 mip chain', () => {
  it('level counts and sizes follow max(1, size >> level), including non-square', () => {
    expect(mipLevelCount(8, 8)).toBe(4);
    expect(mipLevelCount(8, 2)).toBe(4);
    expect(mipLevelCount(1, 1)).toBe(1);
    expect(mipSize(8, 2, 2)).toEqual([2, 1]);
    const chain = buildMipChain(img(8, 2), 8, 2, false);
    expect(chain.map((c) => c.length / 4)).toEqual([16, 4, 2, 1]);
  });

  it('averages RGB in linear light for sRGB (0 and 255 -> 188) and plainly for linear data (-> 128); alpha is always linear', () => {
    const l0 = new Uint8Array([0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255]); // 2x2: columns black/white, alpha 0/255
    const srgb = buildMipChain(l0, 2, 2, true);
    expect(Array.from(srgb[1])).toEqual([188, 188, 188, 128]);
    const lin = buildMipChain(l0, 2, 2, false);
    expect(Array.from(lin[1])).toEqual([128, 128, 128, 128]);
  });

  it('rejects a level-0 of the wrong size', () => {
    expect(() => buildMipChain(new Uint8Array(10), 2, 2, true)).toThrow();
  });
});

describe('acgl2 TextureArrays', () => {
  it('one bucket per (width, height, format, wrap); layers handed out in order; the full chain uploads per layer', () => {
    const r = rig();
    const a = r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8))!;
    const b = r.arrays.acquire('b', { width: 8, height: 8 }, img(8, 8))!;
    const c = r.arrays.acquire('c', { width: 16, height: 8 }, img(16, 8))!;
    const d = r.arrays.acquire('d', { width: 8, height: 8, wrap: 'clamp' }, img(8, 8))!;
    const e = r.arrays.acquire('e', { width: 8, height: 8, format: 'rgba8' }, img(8, 8))!;
    expect([a, b].map((h) => [h.bucket, h.layer])).toEqual([[0, 0], [0, 1]]);
    expect(new Set([a.bucket, c.bucket, d.bucket, e.bucket]).size).toBe(4);
    expect(r.arrays.bucketCount).toBe(4);
    r.arrays.flush();
    const t = r.fake.textures.find((x) => x.storage)!;
    expect(t.storage![1]).toBe(4); // 8x8 -> 4 levels
    expect(t.storage![2]).toBe(r.fake.gl.SRGB8_ALPHA8);
    expect(t.storage![5]).toBe(16); // START_LAYERS
    const layer1 = t.uploads.filter((u) => u.z === 1);
    expect(layer1.map((u) => [u.level, u.w, u.h, u.bytes])).toEqual([[0, 8, 8, 256], [1, 4, 4, 64], [2, 2, 2, 16], [3, 1, 1, 4]]);
    expect(r.fake.textures.map((x) => x.storage![2]).includes(r.fake.gl.RGBA8)).toBe(true);
    expect(r.arrays.info(d.bucket).wrap).toBe('clamp');
  });

  it('a repeated image id shares its layer and counts references; release frees at zero and the layer is reused', () => {
    const r = rig();
    const a = r.arrays.acquire('x', { width: 4, height: 4 }, img(4, 4))!;
    const again = r.arrays.acquire('x', { width: 4, height: 4 }, img(4, 4))!;
    expect(again).toEqual(a);
    expect(r.arrays.refs('x')).toBe(2);
    r.arrays.release('x');
    expect(r.arrays.liveLayers(a.bucket)).toBe(1);
    r.arrays.release('x');
    expect(r.arrays.liveLayers(a.bucket)).toBe(0);
    expect(r.arrays.refs('x')).toBe(0);
    const b = r.arrays.acquire('y', { width: 4, height: 4 }, img(4, 4))!;
    expect(b.layer).toBe(a.layer);
    expect(() => r.arrays.acquire('y', { width: 8, height: 8 }, img(8, 8))).toThrow(/another size/);
  });

  it('a later image uploads its one layer without re-creating the texture', () => {
    const r = rig();
    r.arrays.acquire('a', { width: 4, height: 4 }, img(4, 4));
    r.arrays.flush();
    const t = r.fake.textures[0];
    const before = t.uploads.length;
    r.arrays.acquire('b', { width: 4, height: 4 }, img(4, 4));
    r.arrays.flush();
    expect(r.fake.created('texture').length).toBe(1);
    expect(t.uploads.slice(before).map((u) => u.z)).toEqual([1, 1, 1]);
  });

  it('a full bucket doubles into a new texture, re-uploads every live layer and frees the old texture', () => {
    const r = rig({}, { startLayers: 2 });
    const hs = [0, 1, 2].map((i) => r.arrays.acquire(`i${i}`, { width: 4, height: 4 }, img(4, 4, 10 + i))!);
    expect(r.arrays.layerCapacity(0)).toBe(4);
    r.arrays.flush();
    expect(hs.map((h) => h.layer)).toEqual([0, 1, 2]);
    const t0 = r.arrays.texture(0);
    expect(t0).not.toBeNull();
    r.arrays.acquire('i3', { width: 4, height: 4 }, img(4, 4));
    r.arrays.acquire('i4', { width: 4, height: 4 }, img(4, 4)); // 5th layer: 4 -> 8
    expect(r.arrays.layerCapacity(0)).toBe(8);
    r.arrays.flush();
    expect(r.arrays.texture(0)).not.toBe(t0);
    expect(r.fake.deleted('texture')).toContain(t0);
    const fresh = r.fake.textures[r.fake.textures.length - 1];
    expect(fresh.storage![5]).toBe(8);
    expect(new Set(fresh.uploads.map((u) => u.z))).toEqual(new Set([0, 1, 2, 3, 4]));
  });

  describe('limits derive from the device (WebGL2 minimums)', () => {
    it('a bucket never exceeds MAX_ARRAY_TEXTURE_LAYERS: the 257th 4x4 image is refused', () => {
      const r = rig();
      for (let i = 0; i < FAKE_MINIMUMS.maxArrayTextureLayers; i++) expect(r.arrays.acquire(`i${i}`, { width: 4, height: 4 }, img(4, 4))).not.toBeNull();
      expect(r.arrays.acquire('over', { width: 4, height: 4 }, img(4, 4))).toBeNull();
      expect(r.arrays.layerCapacity(0)).toBe(256);
      r.arrays.release('i7');
      expect(r.arrays.acquire('again', { width: 4, height: 4 }, img(4, 4))).toEqual({ bucket: 0, layer: 7 });
    });

    it('an image over MAX_TEXTURE_SIZE is refused; a smaller device refuses what a bigger one takes', () => {
      expect(rig().arrays.maxLayersFor(2049, 4)).toBe(0);
      expect(rig().arrays.acquire('big', { width: 2049, height: 4 }, img(2049, 4))).toBeNull();
      const small = rig({ maxTextureSize: 1024 });
      expect(small.arrays.maxLayersFor(2048, 2048)).toBe(0);
      expect(rig().arrays.maxLayersFor(2048, 2048)).toBe(Math.floor(MAX_GROUP_BYTES / (2048 * 2048 * 4)));
    });

    it('layers per bucket follow the byte budget as well as the layer limit', () => {
      const r = rig();
      expect(r.arrays.maxLayersFor(512, 512)).toBe(48);
      expect(r.arrays.maxLayersFor(64, 64)).toBe(256);
      const fewer = rig({ maxArrayTextureLayers: 8 });
      expect(fewer.arrays.maxLayersFor(64, 64)).toBe(8);
    });

    it('the registry-wide byte cap refuses a new bucket that would pass it', () => {
      const r = rig({}, { maxTotalBytes: 16 * 8 * 8 * 4 + 10 });
      expect(r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8))).not.toBeNull();
      expect(r.arrays.acquire('b', { width: 16, height: 16 }, img(16, 16))).toBeNull();
    });
  });

  it('rejects a chain with the wrong number of levels', () => {
    const r = rig();
    expect(() => r.arrays.acquire('a', { width: 8, height: 8 }, [img(8, 8), img(4, 4)])).toThrow(/mip levels/);
    const ok = buildMipChain(img(8, 8), 8, 8, true);
    expect(r.arrays.acquire('a', { width: 8, height: 8 }, ok)).not.toBeNull();
  });
});
