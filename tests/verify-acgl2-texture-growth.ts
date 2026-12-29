/**
 * @ac/acgl2 TextureArrays growth: a full bucket's new texture takes the old one's layers by a GPU copy instead of a second upload of each from the CPU.
 *
 * The fake GL records every call with its data, so `gpu()` replays the log into texture contents (uploads write bytes, copies move what the source texture holds) and
 * the grown texture is compared with the CPU chain of every live layer, level by level.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { TextureArrays, mipLevelCount, type FilterSpace, type TextureArraysOptions } from '../packages/acgl2/src/gl/TextureArrays.js';
import { ANISO_PNAME, createFakeGl, type FakeGl, type FakeGlOptions, type FakeTexture } from './_harness/acgl2FakeGl.ts';

const SIZE = { width: 8, height: 8 };
const LEVELS = mipLevelCount(8, 8);

function rig(opts: TextureArraysOptions = {}, fakeOpts: FakeGlOptions = {}) {
  const fake = createFakeGl(fakeOpts);
  const cache = new GlStateCache(fake.gl);
  const arrays = new TextureArrays(fake.gl, cache, fake.limits, { startLayers: 2, ...opts });
  return { fake, cache, arrays };
}
type Rig = ReturnType<typeof rig>;

/** A different random image per name, alpha included (a seeded generator: the gameplay scan refuses Math.random). */
function image(name: string, w = 8, h = 8): Uint8Array {
  let s = 1;
  for (const ch of name) s = (s * 131 + ch.charCodeAt(0)) % 2147483647;
  return Uint8Array.from({ length: w * h * 4 }, () => { s = (s * 48271) % 2147483647; return s & 255; });
}

const add = (r: Rig, id: string, cutoutRef = 0) => r.arrays.acquire(id, SIZE, image(id), cutoutRef)!;

/** What each array texture holds after the logged calls: "level:layer" -> bytes. A copy from a texel nothing wrote, or from a deleted texture, throws. */
function gpu(fake: FakeGl): Map<unknown, Map<string, number[]>> {
  const gl = fake.gl;
  const held = new Map<unknown, Map<string, number[]>>();
  const bound = new Map<number, unknown>();
  const attached = new Map<unknown, { tex: unknown; key: string }>();
  const deleted = new Set<unknown>();
  let unit = gl.TEXTURE0 as number;
  let readFb: unknown = null;
  const of = (tex: unknown): Map<string, number[]> => { if (!held.has(tex)) held.set(tex, new Map()); return held.get(tex)!; };
  for (const { name, args } of fake.log) {
    if (name === 'activeTexture') unit = args[0] as number;
    else if (name === 'bindTexture' && args[0] === gl.TEXTURE_2D_ARRAY) bound.set(unit, args[1]);
    else if (name === 'deleteTexture') deleted.add(args[0]);
    else if (name === 'bindFramebuffer' && args[0] === gl.READ_FRAMEBUFFER) readFb = args[1];
    else if (name === 'framebufferTextureLayer') attached.set(readFb, { tex: args[2], key: `${args[3] as number}:${args[4] as number}` });
    else if (name === 'texSubImage3D') of(bound.get(unit)).set(`${args[1] as number}:${args[4] as number}`, Array.from(args[10] as Uint8Array));
    else if (name === 'copyTexSubImage3D') {
      const from = attached.get(readFb)!;
      if (deleted.has(from.tex)) throw new Error('copy from a deleted texture');
      const bytes = of(from.tex).get(from.key);
      if (!bytes) throw new Error(`copy of a texel nothing wrote (${from.key})`);
      of(bound.get(unit)).set(`${args[1] as number}:${args[4] as number}`, bytes.slice());
    }
  }
  return held;
}

/** Every live layer of `ids` holds, on the bucket's current texture, exactly its CPU chain. */
function expectHeld(r: Rig, ids: Array<[string, number]>): void {
  const tex = gpu(r.fake).get(r.arrays.texture(0))!;
  for (const [id, layer] of ids) {
    const chain = r.arrays.levelsOf(id)!;
    expect(chain.length).toBe(LEVELS);
    chain.forEach((level, l) => expect(tex.get(`${l}:${layer}`), `${id} layer ${layer} level ${l}`).toEqual(Array.from(level)));
  }
}

const count = (r: Rig, name: string, from = 0): number => r.fake.count(name, from);

describe.each(['gamma', 'linear'] as const)('acgl2 TextureArrays growth copy (%s)', (filterSpace: FilterSpace) => {
  it('the grown texture holds every live layer byte for byte over two growths, and the handles stay', () => {
    const r = rig({ filterSpace });
    const a = add(r, 'a'), b = add(r, 'b');
    r.arrays.flush();
    const first = r.arrays.texture(0);
    const c = add(r, 'c');
    r.arrays.flush();
    expect(r.arrays.texture(0)).not.toBe(first);
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2]]);
    const d = add(r, 'd'), e = add(r, 'e');
    r.arrays.flush();
    expect(r.arrays.layerCapacity(0)).toBe(8);
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2], ['d', 3], ['e', 4]]);
    expect([a, b, c, d, e].map((h) => [h.bucket, h.layer])).toEqual([[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]]);
    expect(add(r, 'a')).toEqual(a);
    const storage = (r.arrays.texture(0) as unknown as FakeTexture).storage!;
    expect(storage[2]).toBe(filterSpace === 'linear' ? r.fake.gl.SRGB8_ALPHA8 : r.fake.gl.RGBA8);
  });

  it('copies the old layers on the GPU and uploads only the new ones', () => {
    const r = rig({ filterSpace });
    add(r, 'a'); add(r, 'b');
    r.arrays.flush();
    const mark = r.fake.log.length;
    add(r, 'c');
    r.arrays.flush();
    expect(count(r, 'copyTexSubImage3D', mark)).toBe(2 * LEVELS);
    const uploads = r.fake.since(mark).filter((call) => call.name === 'texSubImage3D');
    expect(uploads.map((u) => [u.args[1], u.args[4]])).toEqual(Array.from({ length: LEVELS }, (_, l) => [l, 2]));
  });
});

describe('acgl2 TextureArrays growth copy: what changed since the last upload wins', () => {
  it('a layer freed and taken again in the growth flush holds the new image, a freed one is not copied', () => {
    const r = rig();
    add(r, 'a'); add(r, 'b');
    r.arrays.flush();
    r.arrays.release('a');
    add(r, 'z'); // takes layer 0
    add(r, 'c'); // grows
    const mark = r.fake.log.length;
    r.arrays.flush();
    expect(count(r, 'copyTexSubImage3D', mark)).toBe(LEVELS); // b alone
    expectHeld(r, [['z', 0], ['b', 1], ['c', 2]]);

    r.arrays.release('b'); // its texels are in the current texture, but nothing lives there
    add(r, 'd'); add(r, 'e'); add(r, 'f');
    r.arrays.release('f'); // acquired and given back before the flush
    const again = r.fake.log.length;
    r.arrays.flush();
    const from = r.fake.since(again).filter((call) => call.name === 'framebufferTextureLayer').map((call) => call.args[4]);
    expect([...new Set(from)].sort()).toEqual([0, 2]); // z and c, never the free layer
    expectHeld(r, [['z', 0], ['d', 1], ['c', 2], ['e', 3]]);
  });

  it('a coverage chain switched in the growth flush is uploaded, and a later growth copies it', () => {
    const r = rig();
    add(r, 'a', 200); add(r, 'b');
    r.arrays.flush();
    const box = r.arrays.levelsOf('a')!;
    r.arrays.setCoverageMips(true);
    r.arrays.stepCoverage(1000);
    expect(r.arrays.chainOf('a')).toBe('coverage');
    expect(r.arrays.levelsOf('a')!.slice(1)).not.toEqual(box.slice(1)); // the switch changes bytes, or this proves nothing
    add(r, 'c');
    r.arrays.flush();
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2]]);

    add(r, 'd'); add(r, 'e');
    const mark = r.fake.log.length;
    r.arrays.flush();
    expect(count(r, 'copyTexSubImage3D', mark)).toBe(3 * LEVELS);
    expect(r.arrays.chainOf('a')).toBe('coverage');
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2], ['d', 3], ['e', 4]]);
  });
});

describe('acgl2 TextureArrays growth copy: the GL side', () => {
  it('reads through a framebuffer of its own, which it unbinds and deletes', () => {
    const r = rig();
    add(r, 'a'); add(r, 'b');
    r.arrays.flush();
    const mark = r.fake.log.length;
    add(r, 'c');
    r.arrays.flush();
    const binds = r.fake.since(mark).filter((call) => call.name === 'bindFramebuffer');
    expect(binds.map((call) => call.args[0])).toEqual([r.fake.gl.READ_FRAMEBUFFER, r.fake.gl.READ_FRAMEBUFFER]);
    expect(binds[1].args[1]).toBeNull();
    expect(r.fake.deleted('framebuffer')).toEqual(r.fake.created('framebuffer'));
    expect(r.fake.deleted('texture').length).toBe(1);
  });

  it('counts every GL call it makes in the cache stats, with the question, the copy and the lost-context check', () => {
    const r = rig();
    for (const ids of [['a', 'b'], ['c']]) {
      for (const id of ids) add(r, id);
      r.cache.resetFrame();
      const mark = r.fake.log.length;
      r.arrays.flush();
      expect(r.cache.stats.glCalls).toBe(r.fake.log.length - mark);
    }
  });

  it('asks whether a framebuffer can read once per context, with the first texture it makes, never in a growth', () => {
    const r = rig();
    add(r, 'a'); add(r, 'b'); r.arrays.flush();
    expect(count(r, 'checkFramebufferStatus')).toBe(1);
    add(r, 'c'); r.arrays.flush();
    add(r, 'd'); add(r, 'e'); r.arrays.flush();
    r.arrays.acquire('wide', { width: 16, height: 8 }, image('wide', 16, 8)); r.arrays.flush(); // another size, a new texture
    expect(count(r, 'checkFramebufferStatus')).toBe(1);
    r.arrays.contextLost();
    r.arrays.flush();
    expect(count(r, 'checkFramebufferStatus')).toBe(2);
  });

  it('uploads every live layer instead when a framebuffer cannot read the array', () => {
    const r = rig({}, { incompleteFramebuffer: true });
    add(r, 'a'); add(r, 'b'); r.arrays.flush();
    add(r, 'c');
    const mark = r.fake.log.length;
    r.arrays.flush();
    expect(count(r, 'copyTexSubImage3D', mark)).toBe(0);
    expect(count(r, 'createFramebuffer', mark)).toBe(0);
    expect(count(r, 'texSubImage3D', mark)).toBe(3 * LEVELS);
    expect(r.fake.deleted('framebuffer')).toEqual(r.fake.created('framebuffer'));
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2]]);
  });

  it('after a context loss uploads everything from the CPU copies and copies nothing', () => {
    const r = rig();
    add(r, 'a'); add(r, 'b'); r.arrays.flush();
    add(r, 'c'); // a growth is waiting
    r.arrays.contextLost();
    const mark = r.fake.log.length;
    r.arrays.flush();
    expect(count(r, 'copyTexSubImage3D', mark)).toBe(0);
    expect(count(r, 'checkFramebufferStatus', mark)).toBe(1); // a new context is asked again
    expect(count(r, 'texSubImage3D', mark)).toBe(3 * LEVELS);
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2]]);
  });

  it('issues nothing but the question while the context is lost, and keeps the work', () => {
    const r = rig();
    add(r, 'a'); add(r, 'b'); r.arrays.flush();
    add(r, 'c');
    r.fake.setOptions({ contextLost: true });
    const mark = r.fake.log.length;
    r.arrays.flush();
    expect(r.fake.names(mark)).toEqual(['isContextLost']);
    expect(r.arrays.pendingLayers).toBeGreaterThan(0);
    r.fake.setOptions({ contextLost: false });
    r.arrays.flush();
    expect(r.arrays.pendingLayers).toBe(0);
    expectHeld(r, [['a', 0], ['b', 1], ['c', 2]]);
  });

  it('a flush with nothing to do issues no GL call', () => {
    const r = rig();
    add(r, 'a'); add(r, 'b'); r.arrays.flush();
    add(r, 'c'); r.arrays.flush();
    const mark = r.fake.log.length;
    r.arrays.flush();
    expect(r.fake.names(mark)).toEqual([]);
  });

  it('the new texture carries the sampler state: anisotropy, mip filter, base and max level, wrap', () => {
    const r = rig({}, { extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 16 });
    const clamp = { ...SIZE, width: 16, height: 16, wrap: 'clamp' as const };
    const take = (id: string) => r.arrays.acquire(id, clamp, image(id, 16, 16))!;
    r.arrays.setAnisotropy(8); r.arrays.setMipFilter('nearest'); r.arrays.setBaseShift(1); r.arrays.setMaxMipLevels(2);
    take('a'); take('b'); r.arrays.flush();
    const first = r.arrays.texture(0) as unknown as FakeTexture;
    const before = { ...first.params };
    take('c'); r.arrays.flush();
    const grown = r.arrays.texture(0) as unknown as FakeTexture;
    expect(grown).not.toBe(first);
    const gl = r.fake.gl;
    expect(grown.params).toEqual(before);
    // the old texture's level range is opened before it is read, so levels the sampler cap hides are still readable
    expect(first.params[String(gl.TEXTURE_BASE_LEVEL)]).toBe(0);
    expect(first.params[String(gl.TEXTURE_MAX_LEVEL)]).toBe(4);
    expect(grown.params[String(ANISO_PNAME)]).toBe(8);
    expect(grown.params[String(gl.TEXTURE_BASE_LEVEL)]).toBe(1);
    expect(grown.params[String(gl.TEXTURE_MAX_LEVEL)]).toBe(2);
    expect(grown.params[String(gl.TEXTURE_MIN_FILTER)]).toBe(gl.LINEAR_MIPMAP_NEAREST);
    expect(grown.params[String(gl.TEXTURE_WRAP_S)]).toBe(gl.CLAMP_TO_EDGE);
    // levels outside the sampler's range are stored levels too, and are copied
    expect(r.fake.since(0).filter((call) => call.name === 'copyTexSubImage3D' && call.args[1] === 0).length).toBe(2);
    expect(r.fake.since(0).filter((call) => call.name === 'copyTexSubImage3D' && call.args[1] === 4).length).toBe(2);
  });
});
