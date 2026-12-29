/**
 * @ac/acgl2 buildMipChain gives the same bytes as a plain box filter, written here the slow and obvious way: every output texel is the mean of a 2x2 block of the level
 * above (a side of 1 texel repeats it, the last column or row of an odd side is dropped), rounded half up, in gamma space or with the colour channels in linear light.
 */
import { describe, expect, it } from 'vitest';
import { buildMipChain, type FilterSpace } from '../packages/acgl2/src/gl/TextureArrays.js';

const toLinear = Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return Math.fround(c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
});
const toSrgbByte = (v: number): number => Math.round(Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)) * 255);

function referenceChain(level0: Uint8Array, w: number, h: number, space: FilterSpace): number[][] {
  const chain: number[][] = [Array.from(level0)];
  let pw = w, ph = h;
  while (pw > 1 || ph > 1) {
    const cw = Math.max(1, Math.floor(pw / 2)), ch = Math.max(1, Math.floor(ph / 2));
    const src = chain[chain.length - 1];
    const at = (x: number, y: number, c: number): number => src[(Math.min(y, ph - 1) * pw + Math.min(x, pw - 1)) * 4 + c];
    const dst: number[] = [];
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        for (let c = 0; c < 4; c++) {
          const four = [at(2 * x, 2 * y, c), at(2 * x + 1, 2 * y, c), at(2 * x, 2 * y + 1, c), at(2 * x + 1, 2 * y + 1, c)];
          dst.push(space === 'linear' && c < 3
            ? toSrgbByte(four.reduce((sum, v) => sum + toLinear[v], 0) / 4)
            : Math.floor(four.reduce((sum, v) => sum + v, 0) / 4 + 0.5));
        }
      }
    }
    chain.push(dst);
    pw = cw; ph = ch;
  }
  return chain;
}

/** A seeded generator (no Math.random: the gameplay scan refuses the token), with the extremes over-represented so the rounding and lane edges are hit. */
function noise(seed: number): (n: number) => Uint8Array {
  let s = seed;
  const next = (): number => { s = (s * 48271) % 2147483647; return s; };
  return (n) => Uint8Array.from({ length: n }, () => { const k = next() % 8; return k === 0 ? 0 : k === 1 ? 255 : next() & 255; });
}

const SIZES: Array<[number, number]> = [
  [1, 1], [2, 1], [1, 2], [2, 2], [3, 3], [1, 7], [7, 1], [1, 64], [64, 1], [3, 5], [5, 3], [8, 2], [2, 8], [13, 9], [16, 16], [17, 31], [33, 32], [64, 48], [100, 75], [128, 128], [255, 257],
];

describe.each(['gamma', 'linear'] as const)('acgl2 buildMipChain bytes (%s)', (space) => {
  it('matches the plain box filter at every level, for random images at many sizes', () => {
    const make = noise(space === 'gamma' ? 11 : 12);
    for (const [w, h] of SIZES) {
      const l0 = make(w * h * 4);
      const got = buildMipChain(l0, w, h, space);
      expect(got[0]).toBe(l0); // level 0 is the caller's array, not a copy
      expect(got.map((level) => Array.from(level)), `${w}x${h}`).toEqual(referenceChain(l0, w, h, space));
    }
  });

  it('takes a level 0 that is a view at an unaligned byte offset', () => {
    const make = noise(13);
    for (const offset of [1, 2, 3]) {
      const backing = make(8 * 6 * 4 + offset);
      const l0 = backing.subarray(offset);
      expect(buildMipChain(l0, 8, 6, space).map((level) => Array.from(level))).toEqual(referenceChain(l0, 8, 6, space));
    }
  });

  it('gives the extremes exactly: all 255 stays 255, all 0 stays 0, and a half rounds up', () => {
    for (const v of [0, 255]) {
      for (const level of buildMipChain(new Uint8Array(16 * 16 * 4).fill(v), 16, 16, space)) expect(Array.from(level).every((b) => b === v)).toBe(true);
    }
    const half = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1]); // alpha mean 0.5
    expect(buildMipChain(half, 2, 2, space)[1][3]).toBe(1);
  });

  it('refuses a level 0 of the wrong length with the same message', () => {
    expect(() => buildMipChain(new Uint8Array(10), 2, 2, space)).toThrow('buildMipChain: 10 bytes for 2x2');
  });
});
