/**
 * The world map bake (map/bake/worldMapBake.ts) on synthetic landblocks: no DATs.
 * Expected values are re-derived here from the tone formula with literal numbers,
 * not by calling the module's helpers.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FULL_SIZE, OVERVIEW_SIZE } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import {
  bakeWorldMap, buildGrainTile, downscale, GRAIN_TILE,
  type WorldMapLandblock, type WorldMapSource,
} from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';

const S = FULL_SIZE;
const LAND_TYPE = 1;
const LAND_RGB: [number, number, number] = [100, 200, 100];
const ROAD_RGB: [number, number, number] = [128, 100, 70];
const FLAT_TERRAIN = (type: number, road = 0): number => (type << 2) | road;

/** The prototype's tone, written out with literal numbers; bytes truncate as Uint8Array does. */
function toneRef([r0, g0, b0]: readonly number[]): [number, number, number] {
  const l = 0.3 * r0 + 0.59 * g0 + 0.11 * b0;
  const r = l + (r0 - l) * 0.45, g = l + (g0 - l) * 0.45, b = l + (b0 - l) * 0.45;
  const f = (v: number): number => Math.floor(Math.min(255, v));
  return [f(r * 0.82 + 232 * 0.18 + 6), f(g * 0.82 + 214 * 0.18), f(b * 0.82 * 0.9 + 170 * 0.18)];
}

function lb(terrain: (x: number, y: number) => number, height: (x: number, y: number) => number = () => 0): WorldMapLandblock {
  const t: number[] = [], h: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) { t[x * 9 + y] = terrain(x, y); h[x * 9 + y] = height(x, y); }
  return { terrain: t, heights: h };
}

function source(blocks: Map<string, WorldMapLandblock>, buildings: Map<string, Array<{ x: number; y: number }>> = new Map()): WorldMapSource {
  const types = 32;
  return {
    readLandblock: (x, y) => blocks.get(`${x},${y}`) ?? null,
    readBuildings: (x, y) => buildings.get(`${x},${y}`) ?? [],
    heightTable: Array.from({ length: 256 }, (_, i) => i),
    terrainColors: Array.from({ length: types }, (_, t) => (t === LAND_TYPE ? LAND_RGB : [10, 10, 10])),
    grain: Array.from({ length: types }, () => new Float32Array(GRAIN_TILE * GRAIN_TILE)),
    roadColor: ROAD_RGB,
  };
}

const px = (img: Uint8ClampedArray, x: number, y: number): number[] => { const o = (y * S + x) * 4; return [img[o], img[o + 1], img[o + 2], img[o + 3]]; };
const sha = (b: Uint8ClampedArray): string => createHash('sha256').update(b).digest('hex');
const one = (l: WorldMapLandblock, buildings: Array<{ x: number; y: number }> = []): WorldMapSource =>
  source(new Map([['0,0', l]]), new Map([['0,0', buildings]]));

describe('worldMapBake on synthetic landblocks', () => {
  const flat = bakeWorldMap(one(lb(() => FLAT_TERRAIN(LAND_TYPE))));

  it('is FULL_SIZE square, opaque RGBA', () => {
    expect(flat.length).toBe(S * S * 4);
    expect(px(flat, 0, 0)[3]).toBe(255);
    expect(px(flat, S - 1, S - 1)[3]).toBe(255);
  });

  it('flat land comes out as the toned region colour', () => {
    expect(px(flat, 7, S - 8)).toEqual([...toneRef(LAND_RGB), 255]);
    expect(px(flat, 0, S - 1)).toEqual([...toneRef(LAND_RGB), 255]);
  });

  it('landblock (0,0) is bottom-left: land there, missing colour at the top-left', () => {
    expect(px(flat, 8, S - 8)).toEqual([...toneRef(LAND_RGB), 255]);
    expect(px(flat, 8, 8)).toEqual([...toneRef([0x1d, 0x21, 0x3b]), 255]);
    // one landblock up and right of (0,0) is image-left of / above it: (1,1) starts 16 px right, 16 px up
    const b11 = bakeWorldMap(source(new Map([['1,1', lb(() => FLAT_TERRAIN(LAND_TYPE))]])));
    expect(px(b11, 16, S - 17)).toEqual([...toneRef(LAND_RGB), 255]);
    expect(px(b11, 15, S - 17)).toEqual([...toneRef([0x1d, 0x21, 0x3b]), 255]);
    expect(px(b11, 16, S - 16)).toEqual([...toneRef([0x1d, 0x21, 0x3b]), 255]);
  });

  it('a sea vertex block and a fresh-water block get their colours', () => {
    const sea = bakeWorldMap(one(lb(() => FLAT_TERRAIN(19))));
    expect(px(sea, 5, S - 6)).toEqual([46, 78, 92, 255]);
    const fresh = bakeWorldMap(one(lb(() => FLAT_TERRAIN(17))));
    expect(px(fresh, 5, S - 6)).toEqual([60, 98, 110, 255]);
    const faux = bakeWorldMap(one(lb(() => FLAT_TERRAIN(22))));
    expect(px(faux, 5, S - 6)).toEqual([60, 98, 110, 255]);
  });

  it('a road between two road vertices draws a line over the land', () => {
    // road along y = 3 from x = 2 to x = 3: one image segment (4, S-6) to (6, S-6)
    const img = bakeWorldMap(one(lb((x, y) => FLAT_TERRAIN(LAND_TYPE, y === 3 && x >= 2 && x <= 3 ? 1 : 0))));
    const land = toneRef(LAND_RGB);
    // pixel (5, S-6) centre is 0.5 below the line: coverage min(1, 0.55 + 0.5 - 0.5) = 0.55, alpha 0.85
    const a = 0.55 * 0.85;
    const want = land.map((v, i) => Math.floor(v * (1 - a) + ROAD_RGB[i] * a));
    expect(px(img, 5, S - 6).slice(0, 3)).toEqual(want);
    expect(px(img, 5, S - 7).slice(0, 3)).toEqual(want);
    expect(px(img, 5, S - 6).slice(0, 3)).not.toEqual(land);
    expect(px(img, 5, S - 10).slice(0, 3)).toEqual(land); // well away from the line
    expect(px(img, 10, S - 6).slice(0, 3)).toEqual(land); // past the segment's end
  });

  it('a building at a known origin lands on its expected pixel', () => {
    // origin (24 m, 48 m) -> (2, 4) px from the landblock's south-west corner -> pixel (2, S-4)
    const img = bakeWorldMap(one(lb(() => FLAT_TERRAIN(LAND_TYPE)), [{ x: 24, y: 48 }]));
    for (const [x, y] of [[1, S - 5], [2, S - 5], [1, S - 4], [2, S - 4]]) expect(px(img, x, y)).toEqual([74, 48, 34, 255]);
    const land = toneRef(LAND_RGB);
    const halo = [236, 222, 190];
    const want = land.map((v, i) => Math.floor(v * 0.65 + halo[i] * 0.35));
    expect(px(img, 3, S - 6).slice(0, 3)).toEqual(want); // halo ring, top-right
    expect(px(img, 0, S - 3).slice(0, 3)).toEqual(want); // halo ring, bottom-left (dy = 1)
    expect(px(img, 4, S - 4).slice(0, 3)).toEqual(land); // outside the halo
  });

  it('a slope facing north-west is brighter than flat, and than one facing south-east', () => {
    // height index = 50 + 3x - 3y: rises to the east and falls to the north, so the surface faces north-west
    const nw = bakeWorldMap(one(lb(() => FLAT_TERRAIN(LAND_TYPE), (x, y) => 50 + 3 * x - 3 * y)));
    const se = bakeWorldMap(one(lb(() => FLAT_TERRAIN(LAND_TYPE), (x, y) => 50 - 3 * x + 3 * y)));
    const lum = (p: number[]): number => 0.3 * p[0] + 0.59 * p[1] + 0.11 * p[2];
    const [pnw, pflat, pse] = [px(nw, 8, S - 8), px(flat, 8, S - 8), px(se, 8, S - 8)].map(lum);
    expect(pnw).toBeGreaterThan(pflat);
    expect(pflat).toBeGreaterThan(pse);
  });

  it('is deterministic: baking twice gives the same bytes', () => {
    const l = lb((x, y) => FLAT_TERRAIN(x > 4 ? 19 : LAND_TYPE, y === 2 ? 1 : 0), (x, y) => 40 + x * y);
    expect(sha(bakeWorldMap(one(l, [{ x: 100, y: 60 }])))).toBe(sha(bakeWorldMap(one(l, [{ x: 100, y: 60 }]))));
  });
});

describe('downscale', () => {
  it('averages each box of source pixels', () => {
    // 4x4 -> 2x2: top-left box holds 0, 40, 80, 120 in red
    const src = new Uint8ClampedArray(4 * 4 * 4).fill(255);
    const set = (x: number, y: number, r: number): void => { src[(y * 4 + x) * 4] = r; };
    set(0, 0, 0); set(1, 0, 40); set(0, 1, 80); set(1, 1, 120);
    const out = downscale(src, 4, 2);
    expect(out.length).toBe(2 * 2 * 4);
    expect(out[0]).toBe(60);
    expect(out[4]).toBe(255);
    expect(out[3]).toBe(255);
  });

  it('refuses a size that is not a multiple', () => {
    expect(() => downscale(new Uint8ClampedArray(9 * 9 * 4), 9, 2)).toThrow(RangeError);
  });

  it('FULL_SIZE divides evenly into OVERVIEW_SIZE', () => {
    expect(FULL_SIZE % OVERVIEW_SIZE).toBe(0);
  });
});

describe('buildGrainTile', () => {
  it('a flat texture gives a flat (zero) tile and a ramp gives values in [-1, 1] with zero mean', () => {
    const w = 128, h = 128;
    const flatTex = new Uint8Array(w * h * 4).fill(120);
    expect(Array.from(buildGrainTile(flatTex, w, h)).every((v) => v === 0)).toBe(true);
    const ramp = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; ramp[o] = ramp[o + 1] = ramp[o + 2] = x * 2; ramp[o + 3] = 255; }
    const g = buildGrainTile(ramp, w, h);
    expect(g.length).toBe(GRAIN_TILE * GRAIN_TILE);
    expect(Math.max(...g)).toBeLessThanOrEqual(1);
    expect(Math.min(...g)).toBeGreaterThanOrEqual(-1);
    expect(Math.abs(g.reduce((a, b) => a + b, 0) / g.length)).toBeLessThan(0.01);
  });
});
