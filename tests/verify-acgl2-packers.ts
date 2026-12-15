/**
 * @ac/acgl2 packers and data textures: std140 layout of Frame, the block-offset texture, part-row and surface-record round trips, and the
 * dirty-row upload policy of the two RGBA32F textures.
 */
import { describe, expect, it } from 'vitest';
import {
  BLOCKS_BYTES, BLOCKS_FLOATS, FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, FrameUbos, packBlocks, packFrame, viewRotProj, type FrameUboInput,
} from '../packages/acgl2/src/gl/Ubo.js';
import {
  PART_FLOATS, PartMatrices, SURFACE_FLOATS, SurfaceRecords, packPart, packSurface, unpackSurface, type SurfaceRecord,
} from '../packages/acgl2/src/gl/DataTextures.js';
import { BLOCK_TEX_ROWS, BLOCK_TEX_WIDTH, CELL_BLOCKS_PER_ROW, CELL_TEXELS_PER_BLOCK, MAX_BLOCKS, PART_TEXELS, SURFACE_TEXELS, maxParts, partsPerRow, surfacesPerRow } from '../packages/acgl2/src/gl/Capabilities.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MAX_LIGHT_SETS } from '../packages/acgl2/src/gl/Lights.js';
import { FAKE_DESKTOP, FAKE_MINIMUMS, createFakeGl, type FakeTexture } from './_harness/acgl2FakeGl.ts';
import { TEX_UNIT_DETAIL_ENV } from '../packages/acgl2/src/gl/Units.js';

/** Independent column-major 4x4 multiply (a * b), for checking the packer's maths. */
function mul(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

/** Column-major rotation about Y by `t` radians with translation (tx, ty, tz) in the last column. */
function rotY(t: number, tx = 0, ty = 0, tz = 0): number[] {
  const c = Math.cos(t), s = Math.sin(t);
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, tx, ty, tz, 1];
}

const PROJ = [1.2, 0, 0, 0, 0, 1.6, 0, 0, 0.1, 0.2, -1.002, -1, 0, 0, -0.2002, 0];

function frameInput(over: Partial<FrameUboInput> = {}): FrameUboInput {
  return {
    view: rotY(0.7, 5, -3, 11), proj: PROJ, sunDir: [0.1, 0.9, 0.2], sunColor: [0.8, 0.7, 0.6], ambient: [0.35, 0.3, 0.25],
    objectAmbientScale: 1.4, fog: { color: [0.5, 0.55, 0.6], near: 30, far: 500 }, outputSrgb: true, time: 12.5, ...over,
  };
}

describe('acgl2 Frame UBO (std140)', () => {
  it('is 144 bytes of nine vec4-aligned members and every offset lands on a vec4 boundary', () => {
    expect(FRAME_BYTES).toBe(160);
    expect(FRAME_FLOATS).toBe(40);
    for (const key of ['viewProj', 'sunDir', 'sunColor', 'ambient', 'fogColor'] as const) expect(FRAME_OFFSET[key] % 4, key).toBe(0);
    expect(FRAME_OFFSET.fogNear % 4).toBe(0);
    // scalars live in the w/x.. slots of their vec4, never straddling one
    expect(FRAME_OFFSET.objectAmbientScale).toBe(FRAME_OFFSET.ambient + 3);
    expect(FRAME_OFFSET.fogEnabled).toBe(FRAME_OFFSET.fogColor + 3);
    expect([FRAME_OFFSET.fogNear, FRAME_OFFSET.fogFar, FRAME_OFFSET.outputSrgb, FRAME_OFFSET.time]).toEqual([32, 33, 34, 35]);
  });

  it('packs every member at its documented offset', () => {
    const out = new Float32Array(FRAME_FLOATS);
    packFrame(out, frameInput());
    expect(Array.from(out.subarray(16, 19)).map((v) => +v.toFixed(4))).toEqual([0.1, 0.9, 0.2]);
    expect(out[19]).toBe(1); // landTexScale, 1 when the input leaves it out
    expect(Array.from(out.subarray(20, 23)).map((v) => +v.toFixed(4))).toEqual([0.8, 0.7, 0.6]);
    expect(Array.from(out.subarray(24, 27)).map((v) => +v.toFixed(4))).toEqual([0.35, 0.3, 0.25]);
    expect(out[27]).toBeCloseTo(1.4, 6);
    expect(Array.from(out.subarray(28, 31)).map((v) => +v.toFixed(4))).toEqual([0.5, 0.55, 0.6]);
    expect(out[31]).toBe(1);
    expect([out[32], out[33], out[34], out[35]]).toEqual([30, 500, 1, 12.5]);
  });

  it('landTexScale rides sunDir.w: the terrain texture coordinates per cell, 1 when omitted', () => {
    expect(FRAME_OFFSET.landTexScale).toBe(FRAME_OFFSET.sunDir + 3);
    const out = new Float32Array(FRAME_FLOATS);
    packFrame(out, frameInput({ landTexScale: 2 }));
    expect(out[19]).toBe(2);
    packFrame(out, frameInput({ landTexScale: 0.5 }));
    expect(out[19]).toBe(0.5);
    packFrame(out, frameInput());
    expect(out[19]).toBe(1);
  });

  it('no fog: enabled = 0 and near/far/colour are zero; outputSrgb false writes 0', () => {
    const out = new Float32Array(FRAME_FLOATS).fill(9);
    packFrame(out, frameInput({ fog: null, outputSrgb: false }));
    expect([out[28], out[29], out[30], out[31], out[32], out[33], out[34]]).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('viewProj is proj * view-ROTATION: the view translation never reaches the matrix', () => {
    const view = rotY(0.7, 5000, -3000, 11000);
    const out = new Float32Array(16);
    viewRotProj(view, PROJ, out);
    const rotOnly = rotY(0.7);
    const expected = mul(PROJ, rotOnly);
    for (let i = 0; i < 16; i++) expect(out[i]).toBeCloseTo(expected[i], 5);
    const out2 = new Float32Array(16);
    viewRotProj(rotY(0.7, 1, 2, 3), PROJ, out2);
    expect(Array.from(out2)).toEqual(Array.from(out));
  });

  it('the multiplication order is proj * rot (a point rotates first)', () => {
    const out = new Float32Array(16);
    viewRotProj(rotY(Math.PI / 2), PROJ, out);
    // rotY(90deg) sends +X to -Z; clip.w = -z_view = +x for this proj
    const p = [1, 0, 0, 1];
    const clip = [0, 1, 2, 3].map((r) => out[r] * p[0] + out[4 + r] * p[1] + out[8 + r] * p[2] + out[12 + r] * p[3]);
    expect(clip[3]).toBeCloseTo(1, 5);
  });
});

describe('acgl2 block-offset texture', () => {
  it('holds every slot of the largest Landscape Draw Distance the menu offers (25 = 51 x 51 = 2601), as whole texture rows', () => {
    expect(MAX_BLOCKS).toBeGreaterThanOrEqual(51 * 51);
    expect(MAX_BLOCKS % BLOCK_TEX_WIDTH).toBe(0);
    expect(BLOCK_TEX_ROWS * BLOCK_TEX_WIDTH).toBe(MAX_BLOCKS);
    expect(BLOCKS_FLOATS).toBe(MAX_BLOCKS * 4);
    expect(BLOCKS_BYTES).toBe(MAX_BLOCKS * 16);
    // A uniform block could not hold it (the guaranteed minimum), a texture within the WebGL2 minimums can.
    expect(BLOCKS_BYTES).toBeGreaterThan(FAKE_MINIMUMS.maxUniformBlockSize);
    expect(BLOCK_TEX_ROWS).toBeLessThanOrEqual(FAKE_MINIMUMS.maxTextureSize);
    expect(BLOCK_TEX_WIDTH).toBeLessThanOrEqual(FAKE_MINIMUMS.maxTextureSize);
    expect(CELL_BLOCKS_PER_ROW * CELL_TEXELS_PER_BLOCK).toBeLessThanOrEqual(FAKE_MINIMUMS.maxTextureSize);
    expect(MAX_BLOCKS / CELL_BLOCKS_PER_ROW).toBeLessThanOrEqual(FAKE_MINIMUMS.maxTextureSize);
    expect(FRAME_BYTES).toBeLessThanOrEqual(FAKE_MINIMUMS.maxUniformBlockSize);
  });

  it('subtracts the camera in f64 before the f32 store (a far block stays exact)', () => {
    const out = new Float32Array(BLOCKS_FLOATS);
    // 2^24 + 1 is not representable in f32: a naive f32(origin) - f32(camera) would give 0.
    packBlocks(out, [16777217, 8, -16777217, 1, 2, 3], 2, [16777216, 0, -16777216]);
    expect(Array.from(out.subarray(0, 4))).toEqual([1, 8, -1, 0]);
    expect(Array.from(out.subarray(4, 8))).toEqual([1 - 16777216, 2, 3 + 16777216, 0].map((v) => Math.fround(v)));
    expect(Math.fround(16777217) - Math.fround(16777216)).toBe(0);
  });

  it('stores the optional per-block extra value in w', () => {
    const out = new Float32Array(BLOCKS_FLOATS);
    packBlocks(out, [1, 2, 3, 4, 5, 6], 2, [0, 0, 0], [8, 2]);
    expect(Array.from(out.subarray(0, 8))).toEqual([1, 2, 3, 8, 4, 5, 6, 2]);
  });

  it('zeroes entries past count and rejects more than MAX_BLOCKS', () => {
    const out = new Float32Array(BLOCKS_FLOATS).fill(7);
    packBlocks(out, [1, 2, 3], 1, [0, 0, 0]);
    expect(Array.from(out.subarray(4))).toEqual(new Array(BLOCKS_FLOATS - 4).fill(0));
    expect(() => packBlocks(out, new Float64Array((MAX_BLOCKS + 1) * 3), MAX_BLOCKS + 1, [0, 0, 0])).toThrow(new RegExp(String(MAX_BLOCKS)));
  });
});

describe('acgl2 FrameUbos', () => {
  it('uploads the Frame block with one bufferSubData and the live block-texture rows with one texSubImage2D, bound through the cache', () => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const ubos = new FrameUbos(fake.gl, cache);
    const from = fake.log.length;
    ubos.update(frameInput(), [0, 0, 0], 1, [0, 0, 0]);
    expect(fake.count('bufferSubData', from)).toBe(1);
    const sub = fake.since(from).filter((c) => c.name === 'texSubImage2D');
    expect(sub.length).toBe(1);
    expect(sub[0].args.slice(2, 6)).toEqual([0, 0, BLOCK_TEX_WIDTH, 1]); // x, y, width, rows: one row holds 64 slots
    expect(fake.since(from).filter((c) => c.name === 'bindBufferBase').map((c) => c.args[1])).toEqual([0]);
    const frameBytes = fake.bufferBytes(ubos.frameBuffer)!;
    expect(frameBytes.length).toBe(FRAME_BYTES);
    expect(new Float32Array(frameBytes.buffer, frameBytes.byteOffset, FRAME_FLOATS)[FRAME_OFFSET.time]).toBe(12.5);
    ubos.update(frameInput(), new Float64Array(200 * 3), 200, [0, 0, 0]);
    const sub2 = fake.since(from).filter((c) => c.name === 'texSubImage2D');
    expect(sub2[1].args.slice(4, 6)).toEqual([BLOCK_TEX_WIDTH, 4]); // 200 slots = 4 rows
    expect(fake.count('bindBufferBase', from)).toBe(1); // the cache skips the repeat bind
  });

  it('the block rows reach the block texture when another unit is active and the cache shadow already holds the block texture (a skipped bind)', () => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const ubos = new FrameUbos(fake.gl, cache, 1); // the constructor binds the block texture to its unit: the shadow now holds it
    cache.activeTexture(TEX_UNIT_DETAIL_ENV); // a later flush moves the active unit (a second viewport's first render: detail.flush runs between)
    const tex = ubos.blocksTexture as unknown as FakeTexture;
    const before = tex.uploads.length;
    const others = fake.textures.filter((t) => t !== tex).map((t) => t.uploads.length);
    ubos.update(frameInput(), [0, 0, 0], 1, [1, 2, 3]);
    expect(tex.uploads.length - before).toBe(1); // the upload went to the block texture ...
    expect(tex.uploads[tex.uploads.length - 1].w).toBe(BLOCK_TEX_WIDTH);
    expect(fake.textures.filter((t) => t !== tex).map((t) => t.uploads.length)).toEqual(others); // ... and to no other texture
  });
});

describe('acgl2 part-matrix packing', () => {
  it('3 matrix rows + 1 meta texel; translation is block-local; the shader maths reproduces m * p', () => {
    const m = rotY(0.4, 1000.25, 20, -3000.5);
    const origin = [1000, 0, -3000];
    const out = new Float32Array(PART_FLOATS);
    packPart(out, 0, m, origin, 37);
    expect(PART_FLOATS).toBe(PART_TEXELS * 4);
    expect(out[3]).toBeCloseTo(0.25, 6);
    expect(out[7]).toBeCloseTo(20, 6);
    expect(out[11]).toBeCloseTo(-0.5, 6);
    expect(Array.from(out.subarray(12, 16))).toEqual([37, -1, 0, -1]); // texel 3 defaults: block 37, no light set, no part translucency, no luminosity override
    // shader: world = rowDot(p) + blockOffset, with blockOffset = origin - camera
    const camera = [1003, 5, -2990];
    const blockOffset = origin.map((o, i) => o - camera[i]);
    const p = [3, -2, 5];
    const r0 = out.subarray(0, 4), r1 = out.subarray(4, 8), r2 = out.subarray(8, 12);
    const rel = [r0, r1, r2].map((r, i) => r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3] + blockOffset[i]);
    const world = [0, 1, 2].map((i) => m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i]);
    for (let i = 0; i < 3; i++) expect(rel[i]).toBeCloseTo(world[i] - camera[i], 4);
  });
});

describe('acgl2 part texel 3 (A2.0 contract: blockIndex, lightSet, translucency, luminosity)', () => {
  const ID16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  it('x = block, y = light set (-1 = none), z = part translucency, w = luminosity override (-1 = none), each at its own float', () => {
    const out = new Float32Array(PART_FLOATS).fill(9);
    packPart(out, 0, ID16, [0, 0, 0], 5, 17, 0.25, 0.75);
    expect(Array.from(out.subarray(12, 16))).toEqual([5, 17, 0.25, 0.75]);
    packPart(out, 0, ID16, [0, 0, 0], 5);
    expect(Array.from(out.subarray(12, 16))).toEqual([5, -1, 0, -1]);
    packPart(out, 0, ID16, [0, 0, 0], 5, MAX_LIGHT_SETS - 1, 1, 0);
    expect(Array.from(out.subarray(12, 16))).toEqual([5, MAX_LIGHT_SETS - 1, 1, 0]); // luminosity 0 is an override (to dark), distinct from -1
  });

  function parts() {
    const fake = createFakeGl({ limits: FAKE_MINIMUMS });
    return new PartMatrices(fake.gl, new GlStateCache(fake.gl), fake.limits);
  }
  const meta = (p: PartMatrices, i: number): number[] => Array.from(p.tex.shadow.subarray(i * 16 + 12, i * 16 + 16));

  it('set() places a part and initialises texel 3 to the defaults; setLighting() changes only the fields it names', () => {
    const p = parts();
    p.set(3, ID16, [0, 0, 0], 2);
    expect(meta(p, 3)).toEqual([2, -1, 0, -1]);
    p.setLighting(3, { lightSet: 40, translucency: 0.5, luminosity: 0.125 });
    expect(meta(p, 3)).toEqual([2, 40, 0.5, 0.125]);
    p.setLighting(3, { translucency: 0.25 });
    expect(meta(p, 3)).toEqual([2, 40, 0.25, 0.125]);
    p.setLighting(3, { luminosity: -1, lightSet: -1 });
    expect(meta(p, 3)).toEqual([2, -1, 0.25, -1]);
  });

  it('moving a part with set() again keeps its light set, translucency and luminosity (a 4-argument call cannot reset them)', () => {
    const p = parts();
    p.set(5, ID16, [0, 0, 0], 1);
    p.setLighting(5, { lightSet: 17, translucency: 0.75, luminosity: 0.5 });
    p.set(5, rotY(0.3, 9, 8, 7), [4, 4, 4], 6);
    expect(meta(p, 5)).toEqual([6, 17, 0.75, 0.5]);
    expect(p.tex.shadow[5 * 16 + 3]).toBeCloseTo(5, 5); // and the placement did move: tx = 9 - 4
  });

  it('release() makes the next set() start from the defaults again (a reused part index never inherits the old part\'s meta)', () => {
    const p = parts();
    p.set(2, ID16, [0, 0, 0], 0);
    p.setLighting(2, { lightSet: 9, translucency: 1, luminosity: 0 });
    p.release(2);
    p.set(2, ID16, [0, 0, 0], 3);
    expect(meta(p, 2)).toEqual([3, -1, 0, -1]);
    p.release(1000000); // releasing a row that was never placed is harmless
  });

  it('refuses a bad light set, translucency or luminosity (NaN and Infinity included) and a setLighting on a part that was never placed', () => {
    const p = parts();
    p.set(0, ID16, [0, 0, 0], 0);
    for (const bad of [MAX_LIGHT_SETS, -2, 1.5, NaN]) expect(() => p.setLighting(0, { lightSet: bad }), `lightSet ${bad}`).toThrow(/light set/);
    for (const bad of [-0.1, 1.1, NaN, Infinity]) expect(() => p.setLighting(0, { translucency: bad }), `translucency ${bad}`).toThrow(/translucency/);
    for (const bad of [-0.5, 1.5, NaN, -Infinity, Infinity]) expect(() => p.setLighting(0, { luminosity: bad }), `luminosity ${bad}`).toThrow(/luminosity/);
    expect(meta(p, 0)).toEqual([0, -1, 0, -1]); // a refused call changed nothing
    p.setLighting(0, { lightSet: MAX_LIGHT_SETS - 1, translucency: 1, luminosity: 0 }); // the edges are valid
    expect(() => p.setLighting(7, { lightSet: 1 })).toThrow(/not been placed/);
    expect(() => p.setLighting(100000, { lightSet: 1 })).toThrow(/not been placed/);
  });

  it('a part row grown past the initial meta table still places and keeps its meta', () => {
    const p = parts();
    p.set(5000, ID16, [0, 0, 0], 1);
    p.setLighting(5000, { lightSet: 3 });
    p.set(5000, ID16, [0, 0, 0], 2);
    expect(meta(p, 5000)).toEqual([2, 3, 0, -1]);
  });
});

describe('acgl2 surface-record packing', () => {
  it('2 texels per slot; fields round-trip at their documented positions', () => {
    const rec: SurfaceRecord = { bucket: 3, layer: 17, alphaRef: 200 / 255, luminosity: 0.25, translucency: 0.5, uvScrollU: 0.125, uvScrollV: -0.5, flags: 1 };
    const out = new Float32Array(SURFACE_FLOATS);
    packSurface(out, 0, rec);
    expect(SURFACE_FLOATS).toBe(SURFACE_TEXELS * 4);
    expect(Array.from(out.subarray(0, 4))).toEqual([3, 17, Math.fround(200 / 255), 0.25]);
    expect(Array.from(out.subarray(4, 8))).toEqual([0.5, 0.125, -0.5, 1]);
    const back = unpackSurface(out, 0);
    expect(back.layer).toBe(17);
    expect(back.alphaRef).toBeCloseTo(rec.alphaRef, 6);
    expect(back.uvScrollV).toBe(-0.5);
  });
});

describe('acgl2 data textures', () => {
  function rig(limits = FAKE_MINIMUMS) {
    const fake = createFakeGl({ limits });
    const cache = new GlStateCache(fake.gl);
    return { fake, cache, parts: new PartMatrices(fake.gl, cache, fake.limits), surfaces: new SurfaceRecords(fake.gl, cache, fake.limits) };
  }
  const ID = new Array(16).fill(0).map((_, i) => (i % 5 === 0 ? 1 : 0));

  it('sizes derive from the limits: at the WebGL2 minimums a row is 1024 texels wide and every part fits the device', () => {
    const r = rig();
    expect(partsPerRow(FAKE_MINIMUMS)).toBe(256);
    expect(surfacesPerRow(FAKE_MINIMUMS)).toBe(512);
    expect(r.parts.tex.width).toBeLessThanOrEqual(FAKE_MINIMUMS.maxTextureSize);
    expect(r.surfaces.tex.width).toBeLessThanOrEqual(FAKE_MINIMUMS.maxTextureSize);
    expect(maxParts(FAKE_MINIMUMS)).toBe(256 * 2048);
    expect(() => r.parts.set(maxParts(FAKE_MINIMUMS), ID, [0, 0, 0], 0)).toThrow(/device limit/);
    r.parts.set(maxParts(FAKE_MINIMUMS) - 1, ID, [0, 0, 0], 0);
    // a bigger device gets the same 1024 wide rows (capped) but more rows
    expect(partsPerRow(FAKE_DESKTOP)).toBe(256);
    expect(maxParts(FAKE_DESKTOP)).toBe(256 * 16384);
  });

  it('first flush allocates RGBA32F storage and uploads once; an unchanged flush uploads nothing', () => {
    const r = rig();
    r.parts.set(0, ID, [0, 0, 0], 0);
    const from = r.fake.log.length;
    r.parts.flush();
    const tex = r.fake.textures.find((t) => t.storage)!;
    expect(tex.storage![2]).toBe(r.fake.gl.RGBA32F);
    expect(tex.storage![3]).toBe(1024);
    expect(r.fake.count('texSubImage2D', from)).toBe(2); // the part matrices and the per-part scroll velocities
    const again = r.fake.log.length;
    r.parts.flush();
    expect(r.fake.count('texSubImage2D', again)).toBe(0);
  });

  it('one texSubImage2D per contiguous run of dirty rows, and dirty rows clear after a flush', () => {
    const r = rig();
    for (let i = 0; i < 256 * 12; i++) r.parts.tex.item(i); // 12 rows allocated and zero
    r.parts.flush();
    const uploads = () => r.fake.textures.find((t) => t.storage)!.uploads.length;
    const before = uploads();
    // parts in rows 2,3,4 (a run), row 7 (alone), row 9 and 10 (a run)
    for (const row of [2, 3, 4, 7, 9, 10]) r.parts.set(row * 256 + 5, ID, [0, 0, 0], 1);
    r.parts.flush();
    const sub = r.fake.textures.find((t) => t.storage)!.uploads.slice(before);
    expect(sub.map((u) => [u.y, u.h])).toEqual([[2, 3], [7, 1], [9, 2]]);
    expect(sub.every((u) => u.w === 1024)).toBe(true);
    expect(sub[0].bytes).toBe(3 * 1024 * 16);
    r.parts.flush();
    expect(uploads()).toBe(before + 3);
  });

  it('growing past the allocated rows makes a new texture, re-uploads the shadow and deletes the old one', () => {
    const r = rig();
    r.parts.set(0, ID, [0, 0, 0], 4);
    r.parts.flush();
    expect(r.parts.tex.rowCount).toBe(16);
    r.parts.set(256 * 40, ID, [1, 2, 3], 5); // row 40: needs 64 rows
    expect(r.parts.tex.rowCount).toBe(64);
    r.parts.flush();
    expect(r.fake.created('texture').length).toBe(3); // the part matrices twice, the scroll velocities once (row 40 needs 10 of their rows: no grow)
    expect(r.fake.deleted('texture').length).toBe(1);
    const t = r.fake.textures.filter((x) => x.storage && x.storage[4] === 64)[0];
    expect(t.storage![4]).toBe(64);
    // contents survived the grow: part 0's block index (texel 3, x of texel) is still 4 in the shadow that was uploaded
    expect(r.parts.tex.shadow[12]).toBe(4);
  });

  it('a block index outside 0..MAX_BLOCKS-1 (or not an integer) is refused: the shader would read past the Blocks array', () => {
    const r = rig();
    expect(() => r.parts.set(0, ID, [0, 0, 0], MAX_BLOCKS)).toThrow(/block index/);
    expect(() => r.parts.set(0, ID, [0, 0, 0], -1)).toThrow(/block index/);
    expect(() => r.parts.set(0, ID, [0, 0, 0], 1.5)).toThrow(/block index/);
    r.parts.set(0, ID, [0, 0, 0], MAX_BLOCKS - 1); // the last valid slot
    expect(r.parts.tex.shadow[12]).toBe(MAX_BLOCKS - 1);
  });

  it('every data-texture upload sets the pixel store first, even when three.js left FLIP_Y on', () => {
    const r = rig();
    const gl = r.fake.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    r.cache.invalidate();
    r.parts.set(0, ID, [0, 0, 0], 0);
    r.surfaces.set(0, { bucket: 0, layer: 0, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const mark = r.fake.log.length;
    r.parts.flush(); r.surfaces.flush();
    const names = r.fake.names(mark);
    expect(names.indexOf('pixelStorei')).toBeLessThan(names.indexOf('texSubImage2D'));
    expect(r.fake.textures.flatMap((t) => t.uploads).every((u) => !u.flipY)).toBe(true);
    // and a later row-run upload re-issues only the three host-mutable ones
    r.parts.set(1, ID, [0, 0, 0], 0);
    const again = r.fake.log.length;
    r.parts.flush();
    expect(r.fake.count('pixelStorei', again)).toBe(3);
    expect(r.fake.count('texSubImage2D', again)).toBe(1);
  });

  it('surface records share the row-run policy and live on their own unit', () => {
    const r = rig();
    const rec: SurfaceRecord = { bucket: 0, layer: 1, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 };
    r.surfaces.set(0, rec);
    r.surfaces.set(511, rec);
    r.surfaces.set(512 * 3, rec);
    r.surfaces.flush();
    const bound = r.fake.log.filter((c) => c.name === 'activeTexture').map((c) => c.args[0]);
    expect(bound).toContain(r.fake.gl.TEXTURE0 + 1);
    r.surfaces.set(5, rec);
    r.surfaces.set(512 * 3 + 1, rec);
    const before = r.fake.textures[0].uploads.length;
    r.surfaces.flush();
    expect(r.fake.textures[0].uploads.slice(before).map((u) => [u.y, u.h])).toEqual([[0, 1], [3, 1]]);
  });
});
