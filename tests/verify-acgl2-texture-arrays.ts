/**
 * @ac/acgl2 TextureArrays: buckets keyed by size/format/wrap, refcounted layers, growth, limits derived from the device
 * (tested at the WebGL2 minimums) and the mip chain builder.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MAX_GROUP_BYTES, TextureArrays, buildMipChain, mipLevelCount, mipSize } from '../packages/acgl2/src/gl/TextureArrays.js';
import { CellLayerTexture } from '../packages/acgl2/src/world/Terrain.js';
import { ANISO_PNAME, FAKE_MINIMUMS, createFakeGl, type FakeLimits, type FakeTexture } from './_harness/acgl2FakeGl.ts';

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
    const chain = buildMipChain(img(8, 2), 8, 2);
    expect(chain.map((c) => c.length / 4)).toEqual([16, 4, 2, 1]);
  });

  it('averages every channel in GAMMA space like retail (0 and 255 -> 128, not the 188 a linear-light average gives)', () => {
    const l0 = new Uint8Array([0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255]); // 2x2: columns black/white, alpha 0/255
    const chain = buildMipChain(l0, 2, 2);
    expect(Array.from(chain[1])).toEqual([128, 128, 128, 128]);
    // a hand-computed non-trivial case: one texel 40, three texels 200 -> (40 + 600) / 4 = 160
    const l1 = new Uint8Array(16).fill(200); l1[0] = 40;
    expect(buildMipChain(l1, 2, 2)[1][0]).toBe(160);
  });

  it('the linear-light chain (three.js\'s SRGB8_ALPHA8 sampler) is brighter: black and white average to 188, alpha stays a plain average', () => {
    const l0 = new Uint8Array([0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
    expect(Array.from(buildMipChain(l0, 2, 2, 'linear')[1])).toEqual([188, 188, 188, 128]);
    // the gap the filtering space makes on a mid-range noisy texel set (hand computed: lin(40) = 0.0212, lin(200) = 0.5776 -> mean 0.4385 -> encode 0.6932 -> 176.7)
    const l1 = new Uint8Array(16).fill(200); l1[0] = 40;
    expect(buildMipChain(l1, 2, 2, 'linear')[1][0]).toBe(177);
    expect(buildMipChain(l1, 2, 2)[1][0]).toBe(160); // the default stays retail's gamma average
  });

  it('rejects a level-0 of the wrong size', () => {
    expect(() => buildMipChain(new Uint8Array(10), 2, 2)).toThrow();
  });
});

describe('acgl2 TextureArrays', () => {
  it('one bucket per (width, height, format, wrap); layers handed out in order; the full chain uploads per layer', () => {
    const r = rig();
    const a = r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8))!;
    const b = r.arrays.acquire('b', { width: 8, height: 8 }, img(8, 8))!;
    const c = r.arrays.acquire('c', { width: 16, height: 8 }, img(16, 8))!;
    const d = r.arrays.acquire('d', { width: 8, height: 8, wrap: 'clamp' }, img(8, 8))!;
    expect([a, b].map((h) => [h.bucket, h.layer])).toEqual([[0, 0], [0, 1]]);
    expect(new Set([a.bucket, c.bucket, d.bucket]).size).toBe(3);
    expect(r.arrays.bucketCount).toBe(3);
    r.arrays.flush();
    const t = r.fake.textures.find((x) => x.storage)!;
    expect(t.storage![1]).toBe(4); // 8x8 -> 4 levels
    expect(t.storage![2]).toBe(r.fake.gl.RGBA8); // plain RGBA8, no sRGB decode on read (retail samples gamma-space texels)
    expect(r.fake.textures.some((x) => x.storage && x.storage[2] === r.fake.gl.SRGB8_ALPHA8)).toBe(false);
    expect(t.storage![5]).toBe(16); // START_LAYERS
    const layer1 = t.uploads.filter((u) => u.z === 1);
    expect(layer1.map((u) => [u.level, u.w, u.h, u.bytes])).toEqual([[0, 8, 8, 256], [1, 4, 4, 64], [2, 2, 2, 16], [3, 1, 1, 4]]);
    expect(r.arrays.info(d.bucket).wrap).toBe('clamp');
  });

  it('filterSpace \'linear\' (a measurement mode) stores SRGB8_ALPHA8 and uploads a LINEAR-LIGHT chain through acquire; the default uploads the gamma chain into RGBA8', () => {
    // 2x2, columns black / white: level 1 is 128 averaged on the bytes, 188 averaged in linear light.
    const l0 = new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
    const run = (space?: 'gamma' | 'linear') => {
      const r = rig();
      const arrays = new TextureArrays(r.fake.gl, r.cache, r.fake.limits, space ? { filterSpace: space } : {});
      arrays.acquire('a', { width: 2, height: 2 }, l0);
      arrays.flush();
      const t = r.fake.textures.find((x) => x.storage)!;
      return { format: t.storage![2], level1: t.uploads.find((u) => u.level === 1)!.head, gl: r.fake.gl, space: arrays.filterSpace };
    };
    const lin = run('linear');
    expect(lin.format).toBe(lin.gl.SRGB8_ALPHA8);
    expect(lin.level1).toEqual([188, 188, 188, 255]);
    expect(lin.space).toBe('linear');
    const def = run();
    expect(def.format).toBe(def.gl.RGBA8);
    expect(def.level1).toEqual([128, 128, 128, 255]);
    expect(def.space).toBe('gamma');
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
    // the same image id with the same size but another wrap used to hand back the old bucket's layer silently
    expect(() => r.arrays.acquire('y', { width: 4, height: 4, wrap: 'clamp' }, img(4, 4))).toThrow(/wrap/);
  });

  it('every upload runs with the pixel-store state it assumes, whatever three.js left behind', () => {
    const r = rig();
    const gl = r.fake.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); // what a default-flipY three texture leaves behind
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    r.cache.invalidate();
    r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8));
    const mark = r.fake.log.length;
    r.arrays.flush(); // a texSubImage3D with FLIP_Y set would throw in the fake, as it errors on a real context
    const names = r.fake.names(mark);
    expect(names.indexOf('pixelStorei')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('pixelStorei')).toBeLessThan(names.indexOf('texSubImage3D'));
    expect(r.fake.textures.flatMap((t) => t.uploads).every((u) => !u.flipY && !u.premultiply)).toBe(true);
    // a second flush re-issues only the three host-mutable pixel-store values (the other six hold in the shadow)
    const again = r.fake.log.length;
    r.arrays.acquire('b', { width: 8, height: 8 }, img(8, 8));
    r.arrays.flush();
    expect(r.fake.count('pixelStorei', again)).toBe(3);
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

  it('a full bucket doubles into a new texture, fills it with every live layer and frees the old texture', () => {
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
    // the three layers the old texture holds are copied on the GPU (verify-acgl2-texture-growth.ts checks the bytes), the two new ones uploaded
    expect(new Set(fresh.uploads.map((u) => u.z))).toEqual(new Set([3, 4]));
    expect(new Set(r.fake.log.filter((c) => c.name === 'copyTexSubImage3D').map((c) => c.args[4]))).toEqual(new Set([0, 1, 2]));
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

  describe('overflow buckets (robed players drew bare-chested: a size\'s one bucket was full while most of the budget was free)', () => {
    const KEY = { width: 4, height: 4 };
    const take = (r: ReturnType<typeof rig>, id: string, overflow = true) => r.arrays.acquire(id, KEY, img(4, 4), 0, overflow);

    it('an image past a full bucket opens another bucket of its size, which uploads to its own texture', () => {
      const r = rig({ maxArrayTextureLayers: 4 });
      const first = ['a', 'b', 'c', 'd'].map((id) => take(r, id)!);
      expect(first.map((h) => h.bucket)).toEqual([0, 0, 0, 0]);
      const e = take(r, 'e')!;
      expect(e).toEqual({ bucket: 1, layer: 0 });
      expect(r.arrays.info(1)).toEqual(r.arrays.info(0));
      expect(take(r, 'e')).toEqual(e); // the image is shared wherever it lives
      expect(r.arrays.refs('e')).toBe(2);
      r.arrays.flush();
      expect(r.arrays.texture(1)).not.toBeNull();
      expect(r.arrays.texture(1)).not.toBe(r.arrays.texture(0));
      expect((r.arrays.texture(1) as unknown as FakeTexture).uploads.some((u) => u.z === e.layer)).toBe(true);
    });

    it('a layer freed in an earlier bucket is used before a later bucket grows, and a third bucket opens only when both are full', () => {
      const r = rig({ maxArrayTextureLayers: 2 });
      for (const id of ['a', 'b', 'c']) take(r, id);
      r.arrays.release('a');
      expect(take(r, 'd')).toEqual({ bucket: 0, layer: 0 });
      expect(take(r, 'e')).toEqual({ bucket: 1, layer: 1 });
      expect(r.arrays.bucketCount).toBe(2);
      expect(take(r, 'f')).toEqual({ bucket: 2, layer: 0 });
    });

    it('a caller without overflow never reaches a later bucket, even when that one has room', () => {
      const r = rig({ maxArrayTextureLayers: 2 });
      for (const id of ['a', 'b', 'c']) take(r, id);
      expect(r.arrays.liveLayers(1)).toBe(1); // room for one more there
      expect(take(r, 'plain', false)).toBeNull();
      r.arrays.release('b');
      expect(take(r, 'plain', false)).toEqual({ bucket: 0, layer: 1 });
    });

    it('the byte budget still refuses, and a caller that does not ask for overflow is refused at the first full bucket', () => {
      const r = rig({ maxArrayTextureLayers: 2 }, { maxTotalBytes: 4 * 4 * 4 * 4 });
      for (const id of ['a', 'b']) take(r, id);
      expect(take(r, 'plain', false)).toBeNull();
      expect(r.arrays.bucketCount).toBe(1);
      expect(take(r, 'c')).not.toBeNull();
      expect(take(r, 'd')).not.toBeNull();
      expect(take(r, 'e')).toBeNull(); // 4 layers of 4x4 are the whole budget
      expect(r.arrays.bucketCount).toBe(2);
    });
  });

  it('rejects a chain with the wrong number of levels', () => {
    const r = rig();
    expect(() => r.arrays.acquire('a', { width: 8, height: 8 }, [img(8, 8), img(4, 4)])).toThrow(/mip levels/);
    const ok = buildMipChain(img(8, 8), 8, 8);
    expect(r.arrays.acquire('a', { width: 8, height: 8 }, ok)).not.toBeNull();
  });
});

describe('acgl2 TextureArrays: a skipped bind does not send the work to another unit', () => {
  // The cache skips a bind its shadow already holds WITHOUT making the unit active; another module (FrameUbos.update) may have made a different
  // unit active since. The layer uploads and the sampler changes must still reach the array texture.
  it('a pending layer and a mip filter change reach the bucket\'s texture while another unit is active', () => {
    const r = rig();
    const a = r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8))!;
    r.arrays.flush(); // the texture exists and the shadow holds it on the array unit
    const tex = r.arrays.texture(a.bucket) as unknown as FakeTexture;
    r.cache.activeTexture(6); // the block unit, as FrameUbos.update leaves it
    const before = tex.uploads.length;
    const b = r.arrays.acquire('b', { width: 8, height: 8 }, img(8, 8))!;
    expect(b.bucket).toBe(a.bucket);
    r.arrays.flush();
    expect(tex.uploads.length - before).toBe(mipLevelCount(8, 8)); // the new layer's whole chain, on the bucket's texture
    expect(tex.uploads.slice(before).every((u) => u.z === b.layer)).toBe(true);
    r.cache.activeTexture(6);
    r.arrays.setMipFilter('none');
    r.arrays.flush();
    expect(tex.params[String(r.fake.gl.TEXTURE_MIN_FILTER)]).toBe(r.fake.gl.LINEAR);
  });

  it('the terrain cell-layer rows reach the cell texture while another unit is active', () => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const cells = new CellLayerTexture(fake.gl, cache);
    cells.setRow(0, new Uint32Array(4).fill(7));
    cells.flush(); // created and bound: the shadow holds it on the cell unit
    const tex = cells.texture as unknown as FakeTexture;
    const before = tex.uploads.length;
    cache.activeTexture(6);
    cells.setRow(0, new Uint32Array(4).fill(9));
    cells.flush();
    expect(tex.uploads.length - before).toBe(1);
  });
});

describe('acgl2 TextureArrays anisotropy', () => {
  const aniso = (fake: ReturnType<typeof createFakeGl>): number[] => fake.textures.map((t) => t.params[String(ANISO_PNAME)]).filter((v) => v !== undefined);
  function anisoRig(maxAnisotropy = 16, ext = true) {
    const fake = createFakeGl({ extensions: ext ? ['EXT_texture_filter_anisotropic'] : [], maxAnisotropy });
    const cache = new GlStateCache(fake.gl);
    const arrays = new TextureArrays(fake.gl, cache, fake.limits, {});
    return { fake, arrays };
  }

  it('is isotropic by default: the level set is 1', () => {
    const r = anisoRig();
    r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8));
    r.arrays.flush();
    expect(r.arrays.anisotropy).toBe(1);
    expect(r.fake.textures.length).toBe(1);
    expect(aniso(r.fake)).toEqual([1]); // an explicit 1 (isotropic), never the device cap
  });

  it('a level is clamped to [1, the device cap] and set on a texture made after it', () => {
    const r = anisoRig(8);
    r.arrays.setAnisotropy(64);
    expect(r.arrays.maxAnisotropy).toBe(8);
    expect(r.arrays.anisotropy).toBe(8);
    r.arrays.setAnisotropy(0);
    expect(r.arrays.anisotropy).toBe(1);
    r.arrays.setAnisotropy(Number.NaN);
    expect(r.arrays.anisotropy).toBe(1);
    r.arrays.setAnisotropy(4);
    r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8));
    r.arrays.flush();
    expect(aniso(r.fake)).toEqual([4]);
  });

  it('a change reaches textures that already exist, once, and costs no GL calls while the level holds', () => {
    const r = anisoRig();
    r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8));
    r.arrays.acquire('b', { width: 16, height: 16 }, img(16, 16));
    r.arrays.flush();
    expect(aniso(r.fake)).toEqual([1, 1]);
    r.arrays.setAnisotropy(16);
    const from = r.fake.log.length;
    r.arrays.flush();
    expect(aniso(r.fake)).toEqual([16, 16]);
    const set = r.fake.since(from).filter((c) => c.name === 'texParameterf');
    expect(set.length).toBe(2);
    const quiet = r.fake.log.length;
    r.arrays.flush();
    r.arrays.setAnisotropy(16);
    r.arrays.flush();
    expect(r.fake.log.length).toBe(quiet); // nothing to do: not one GL call
  });

  it('a texture that grows or is restored after a context loss gets the level again', () => {
    const r = anisoRig();
    r.arrays.setAnisotropy(16);
    r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8));
    r.arrays.flush();
    r.arrays.contextLost();
    r.arrays.flush();
    expect(aniso(r.fake)).toEqual([16, 16]); // the second texture is the restored one
  });

  it('does nothing without the extension (the level reads back as 1)', () => {
    const r = anisoRig(16, false);
    r.arrays.setAnisotropy(16);
    expect(r.arrays.maxAnisotropy).toBe(1);
    expect(r.arrays.anisotropy).toBe(1);
    r.arrays.acquire('a', { width: 8, height: 8 }, img(8, 8));
    r.arrays.flush();
    expect(aniso(r.fake)).toEqual([]);
    expect(r.fake.count('texParameterf')).toBe(0);
  });
});
