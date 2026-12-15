/**
 * acgl2 static light bake for env cells (A2.3): `bakeCellColors`, `StaticLightPool`, `CellBakeCache`, and the arena path the colours travel.
 *
 * GOLDENS are computed live from two sources that are NOT the code under test: the JS mirror of three.js's env-cell shader term
 * (`tests/_harness/acgl2CellBakeMirror.ts`, written from the GLSL with literal constants) and `@ac/world-geom` lightingMath's `retailStaticPointLight`.
 * The dat-dependent twin over real Holtburg and dungeon cells is tests/verify-acgl2-cell-bake-dat.ts.
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MeshArena, VERTEX_BYTES, VERTEX_COLOR_WORD, VERTEX_FLOATS, type BatchList, type MeshGeometryInput } from '../packages/acgl2/src/gl/MeshArena.js';
import {
  CellBakeCache, DEFAULT_MAX_CELLS_PER_UPDATE, MAX_STATIC_LIGHTS, SEALED_CELL_AMBIENT, STATIC_LIGHT_STRIDE, StaticLightPool, bakeCellColors, type CellBakeResult, type CellBakeSource,
} from '../packages/acgl2/src/world/CellBake.js';
import { cellVertexLight } from '../packages/acgl2/src/shaders/cellLightMirror.js';
import { DUNGEON_LIGHT_MINIMUM, retailStaticPointLight, retailStaticPointLightInto } from '../packages/world-geom/src/lightingMath.js';
import { byteMatches, threeEnvcellTerm, toThreeLight, unpackRgb, type V3 } from './_harness/acgl2CellBakeMirror.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

function seeded(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A room 8 x 3 x 8 m in cell-local render axes (Y up): six faces of 5 x 5 vertices with inward normals, plus 40 seeded vertices with random unit normals. */
function room(): { positions: Float32Array; normals: Float32Array } {
  const pos: number[] = [], nrm: number[] = [];
  const W = 8, H = 3, D = 8;
  const face = (origin: V3, u: V3, v: V3, n: V3): void => {
    for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) {
      pos.push(origin[0] + u[0] * i / 4 + v[0] * j / 4, origin[1] + u[1] * i / 4 + v[1] * j / 4, origin[2] + u[2] * i / 4 + v[2] * j / 4);
      nrm.push(n[0], n[1], n[2]);
    }
  };
  face([0, 0, 0], [W, 0, 0], [0, 0, D], [0, 1, 0]); // floor
  face([0, H, 0], [W, 0, 0], [0, 0, D], [0, -1, 0]); // ceiling
  face([0, 0, 0], [W, 0, 0], [0, H, 0], [0, 0, 1]);
  face([0, 0, D], [W, 0, 0], [0, H, 0], [0, 0, -1]);
  face([0, 0, 0], [0, 0, D], [0, H, 0], [1, 0, 0]);
  face([W, 0, 0], [0, 0, D], [0, H, 0], [-1, 0, 0]);
  const r = seeded(77);
  for (let i = 0; i < 40; i++) {
    pos.push(r() * W, r() * H, r() * D);
    const n: V3 = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1];
    const l = Math.hypot(n[0], n[1], n[2]);
    nrm.push(n[0] / l, n[1] / l, n[2] / l);
  }
  return { positions: new Float32Array(pos), normals: new Float32Array(nrm) };
}

interface Frame { origin: V3; yaw: number; q: [number, number, number, number] }
const IDENTITY: Frame = { origin: [0, 0, 0], yaw: 0, q: [0, 0, 0, 1] };
/** Holtburg-scale: landblock (0xA9, 0xB4) origin plus an in-block offset, a 37 degree yaw about the render Y axis. */
const PLACED: Frame = (() => {
  const yaw = 37 * Math.PI / 180;
  return { origin: [0xa9 * 192 + 71.25, -11.5, 0xb4 * 192 + 40.75], yaw, q: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] };
})();

/** Rotation about +Y by `yaw` (independent of the quaternion code under test). */
function rotY(yaw: number, v: V3): V3 {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]];
}
const toWorld = (f: Frame, v: V3): V3 => { const r = rotY(f.yaw, v); return [f.origin[0] + r[0], f.origin[1] + r[1], f.origin[2] + r[2]]; };

interface RawLight { local: V3; rgb: V3; intensity: number; falloff: number }
/** 14 lights in and around the room: low and high intensity (the 100 one saturates), colours across the range, falloffs 2..7. */
function rawLights(): RawLight[] {
  const r = seeded(4242);
  const out: RawLight[] = [];
  for (let i = 0; i < 14; i++) {
    out.push({
      local: [r() * 12 - 2, r() * 5 - 1, r() * 12 - 2],
      rgb: [0.3 + r() * 0.7, 0.2 + r() * 0.8, r()],
      intensity: i === 3 ? 100 : 0.4 + r() * 5,
      falloff: 2 + r() * 5,
    });
  }
  return out;
}

function poolFor(f: Frame, lights: readonly RawLight[]): StaticLightPool {
  const pool = new StaticLightPool();
  for (const l of lights) { const w = toWorld(f, l.local); pool.add(w[0], w[1], w[2], l.rgb[0], l.rgb[1], l.rgb[2], l.intensity, l.falloff); }
  return pool;
}
const sourceFor = (f: Frame, g: { positions: Float32Array; normals: Float32Array }): CellBakeSource => ({ positions: g.positions, normals: g.normals, origin: f.origin, orientation: f.q });

describe('acgl2 cell bake: per-vertex colours against the three.js env-cell term', () => {
  const geom = room();
  const lights = rawLights();
  const vc = geom.positions.length / 3;

  for (const [name, frame] of [['an identity frame', IDENTITY], ['a placed, yawed cell at Holtburg scale', PLACED]] as const) {
    for (const [ambName, ambient] of [['no ambient', null], ['the sealed ambient', SEALED_CELL_AMBIENT]] as const) {
      for (const back of [false, true]) {
        it(`${name}, ${ambName}, lit with ${back ? '-N (the reversed copy)' : 'N'}: every channel is within one byte step of the mirror`, () => {
          const pool = poolFor(frame, lights);
          const out = bakeCellColors(sourceFor(frame, geom), pool, undefined, { ambient, negateNormals: back });
          expect(out.length).toBe(vc);
          const three = lights.map((l) => toThreeLight(toWorld(frame, l.local), l.rgb, l.intensity, l.falloff));
          const amb: V3 = ambient ? [ambient[0], ambient[1], ambient[2]] : [0, 0, 0];
          let high = 0, mid = 0;
          for (let v = 0; v < vc; v++) {
            const p = toWorld(frame, [geom.positions[v * 3], geom.positions[v * 3 + 1], geom.positions[v * 3 + 2]]);
            const n = rotY(frame.yaw, [geom.normals[v * 3], geom.normals[v * 3 + 1], geom.normals[v * 3 + 2]]);
            const want = threeEnvcellTerm(three, p, n, amb, back);
            const got = unpackRgb(out[v]);
            expect(out[v] >>> 24, `alpha of vertex ${v}`).toBe(255);
            for (let c = 0; c < 3; c++) {
              expect(byteMatches(got[c], want[c]), `vertex ${v} channel ${c}: byte ${got[c]} vs ${want[c] * 255}`).toBe(true);
              if (got[c] >= 200) high++; else if (got[c] > (ambient ? 51 : 0)) mid++;
            }
          }
          // not a trivial fixture: some channels are bright and most sit between black and white
          expect(high).toBeGreaterThan(5);
          expect(mid).toBeGreaterThan(100);
        });
      }
    }
  }

  it('an identity frame equals the clamped sum of world-geom retailStaticPointLight, byte for byte', () => {
    const pool = poolFor(IDENTITY, lights);
    const out = bakeCellColors(sourceFor(IDENTITY, geom), pool);
    for (let v = 0; v < vc; v++) {
      const p: V3 = [geom.positions[v * 3], geom.positions[v * 3 + 1], geom.positions[v * 3 + 2]];
      const n: V3 = [geom.normals[v * 3], geom.normals[v * 3 + 1], geom.normals[v * 3 + 2]];
      const sum: V3 = [0, 0, 0];
      for (const l of lights) {
        const t = retailStaticPointLight(p, n, l.local, l.rgb, l.intensity, l.falloff);
        sum[0] += t[0]; sum[1] += t[1]; sum[2] += t[2];
      }
      const want = sum.map((x) => Math.floor(Math.fround(Math.min(1, Math.max(0, x))) * 255));
      expect(unpackRgb(out[v]), `vertex ${v}`).toEqual(want);
    }
  });

  it('a placed cell equals the same cell with its vertices carried to world space and an identity frame (the light -> local step is exact enough)', () => {
    const pool = poolFor(PLACED, lights);
    const world = new Float64Array(vc * 3), wn = new Float64Array(vc * 3);
    for (let v = 0; v < vc; v++) {
      const p = toWorld(PLACED, [geom.positions[v * 3], geom.positions[v * 3 + 1], geom.positions[v * 3 + 2]]);
      const n = rotY(PLACED.yaw, [geom.normals[v * 3], geom.normals[v * 3 + 1], geom.normals[v * 3 + 2]]);
      world.set(p, v * 3); wn.set(n, v * 3);
    }
    const a = bakeCellColors(sourceFor(PLACED, geom), pool);
    const b = bakeCellColors({ positions: world, normals: wn }, pool);
    for (let v = 0; v < vc; v++) {
      const x = unpackRgb(a[v]), y = unpackRgb(b[v]);
      for (let c = 0; c < 3; c++) expect(Math.abs(x[c] - y[c]), `vertex ${v} channel ${c}`).toBeLessThanOrEqual(1);
    }
  });

  it('no lights: the colour is black (ambient none) or the ambient alone; an out-of-range light changes nothing', () => {
    const pool = new StaticLightPool();
    const g = { positions: new Float32Array([1, 1, 1]), normals: new Float32Array([0, 1, 0]) };
    expect(unpackRgb(bakeCellColors(g, pool)[0])).toEqual([0, 0, 0]);
    expect(unpackRgb(bakeCellColors(g, pool, undefined, { ambient: [0.5, 0.25, 1] })[0])).toEqual([127, 63, 255]);
    pool.add(100, 100, 100, 1, 1, 1, 5, 3);
    expect(unpackRgb(bakeCellColors(g, pool)[0])).toEqual([0, 0, 0]);
  });

  it('refuses mismatched arrays and a wrong out length', () => {
    const pool = new StaticLightPool();
    expect(() => bakeCellColors({ positions: new Float32Array(6), normals: new Float32Array(3) }, pool)).toThrow(/disagree/);
    expect(() => bakeCellColors({ positions: new Float32Array(6), normals: new Float32Array(6) }, pool, new Uint32Array(3))).toThrow(/out length/);
  });
});

describe('acgl2 cell bake: the sealed-cell ambient', () => {
  it('is white DUNGEON_LIGHT_MINIMUM, which is 0.2 (acclient.exe .rdata 0x79b7fc)', () => {
    expect(DUNGEON_LIGHT_MINIMUM).toBe(0.2);
    expect(Array.from(SEALED_CELL_AMBIENT)).toEqual([0.2, 0.2, 0.2]);
  });

  it('a sealed cell\'s out-of-reach vertex bakes to 0.2 white (byte 51), and the default bake carries no ambient', () => {
    const pool = new StaticLightPool();
    pool.add(0, 0, 0, 1, 1, 1, 1, 1); // reaches nothing near (50, 50, 50)
    const g = { positions: new Float32Array([50, 50, 50]), normals: new Float32Array([0, 1, 0]) };
    expect(unpackRgb(bakeCellColors(g, pool, undefined, { ambient: SEALED_CELL_AMBIENT })[0])).toEqual([51, 51, 51]);
    expect(unpackRgb(bakeCellColors(g, pool)[0])).toEqual([0, 0, 0]);
  });

  it('baking the ambient in, or leaving it to the Frame block, gives the same pixel colour (within a step): the cell program adds Frame.ambient to the baked colour', () => {
    const geom = room();
    const pool = poolFor(IDENTITY, rawLights());
    const withAmb = bakeCellColors(sourceFor(IDENTITY, geom), pool, undefined, { ambient: SEALED_CELL_AMBIENT });
    const bare = bakeCellColors(sourceFor(IDENTITY, geom), pool);
    for (let v = 0; v < geom.positions.length / 3; v++) {
      const baked = unpackRgb(bare[v]).map((b) => b / 255);
      const shader = cellVertexLight([0, 0, 0], [0, 1, 0], baked, [0.2, 0.2, 0.2], [], null); // what the cell program computes with Frame.ambient 0.2
      const bakedIn = unpackRgb(withAmb[v]);
      for (let c = 0; c < 3; c++) expect(Math.abs(bakedIn[c] - shader[c] * 255), `vertex ${v} channel ${c}`).toBeLessThanOrEqual(1.01);
    }
  });
});

describe('acgl2 StaticLightPool', () => {
  it('stores lights in order, counts, clears, and refuses past the cap, a non-finite value or a negative colour, intensity or falloff', () => {
    const p = new StaticLightPool();
    expect(p.add(1, 2, 3, 0.1, 0.2, 0.3, 4, 5)).toBe(0);
    expect(Array.from(p.data.subarray(0, STATIC_LIGHT_STRIDE))).toEqual([1, 2, 3, 0.1, 0.2, 0.3, 4, 5]);
    for (let k = 0; k < 8; k++) {
      const args = [1, 2, 3, 0.1, 0.2, 0.3, 4, 5];
      args[k] = k % 2 ? Infinity : NaN;
      expect((p.add as (...a: number[]) => number).apply(p, args), `argument ${k}`).toBe(-1);
    }
    expect(p.refused).toBe(8);
    expect(p.count).toBe(1);
    // a negative colour channel, intensity or falloff would subtract light from the cell: refused (zero is fine)
    for (let k = 3; k < 8; k++) {
      const args = [1, 2, 3, 0.1, 0.2, 0.3, 4, 5];
      args[k] = -0.5;
      expect((p.add as (...a: number[]) => number).apply(p, args), `negative argument ${k}`).toBe(-1);
    }
    expect(p.refused).toBe(13);
    expect(p.count).toBe(1);
    expect(p.add(1, 2, 3, 0, 0, 0, 0, 0)).toBe(1);
    p.clear();
    expect(p.count).toBe(0);
    for (let i = 0; i < MAX_STATIC_LIGHTS; i++) expect(p.add(i, 0, 0, 1, 1, 1, 1, 1)).toBe(i);
    expect(p.add(0, 0, 0, 1, 1, 1, 1, 1)).toBe(-1);
    expect(p.count).toBe(MAX_STATIC_LIGHTS);
  });
});

/** Four vertices of a floor patch at y = 0 facing up, one metre apart. */
function patch(): CellBakeSource {
  return { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]) };
}

describe('acgl2 CellBakeCache: the rebake trigger is the pooled static count (retail: burnedInStaticLights)', () => {
  it('bakes at load, does nothing while the count holds, rebakes every stale cell when it changes, and rewrites the same arrays in place', () => {
    const pool = new StaticLightPool();
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    const cache = new CellBakeCache(pool);
    const a = cache.bake(1, patch());
    const b = cache.bake(2, patch());
    expect(a.bakedCount).toBe(1);
    const first = Array.from(a.colors);
    expect(first.every((w) => unpackRgb(w)[0] > 0)).toBe(true);
    const seen: number[] = [];
    expect(cache.update((k) => seen.push(k))).toBe(0);
    expect(seen).toEqual([]);
    expect(cache.isStale(1)).toBe(false);

    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4); // a second identical light: count 2
    expect(cache.isStale(1)).toBe(true);
    expect(cache.update((k, r) => { seen.push(k); expect(r.bakedCount).toBe(2); })).toBe(2);
    expect(seen).toEqual([1, 2]);
    expect(cache.get(1)).toBe(a); // same object, same typed array
    expect(a.colors).toBe(cache.get(1)!.colors);
    expect(Array.from(a.colors)).not.toEqual(first); // twice the light
    expect(cache.update((k) => seen.push(k))).toBe(0); // settled
    expect(cache.stats.rebakes).toBe(2);
    void b;
  });

  it('a pool refilled with a different light at the SAME count rebakes the cell that light reaches (retail compares the count only; here the content decides, owner playtest 2026-12-15), and leaves alone a cell it cannot reach; invalidateAll forces all', () => {
    const pool = new StaticLightPool();
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    pool.add(300, 1, 300, 1, 1, 1, 2, 4); // reaches neither cell below
    const cache = new CellBakeCache(pool);
    const r = cache.bake(1, patch());
    // a second cell 500 m away: nothing in this pool reaches it, before or after
    const far = cache.bake(2, { ...patch(), origin: [500, 0, 0] });
    const before = Array.from(r.colors), farBefore = Array.from(far.colors);
    pool.clear();
    pool.add(0.5, 1, 0.5, 1, 0, 0, 2, 4); // red now, same place; same count
    pool.add(300, 1, 300, 1, 1, 1, 2, 4);
    expect(cache.isStale(1)).toBe(true);
    expect(cache.isStale(2)).toBe(false);
    expect(cache.update(() => undefined)).toBe(1);
    expect(Array.from(r.colors)).not.toEqual(before);
    expect(unpackRgb(r.colors[0])[1]).toBe(0);
    expect(Array.from(far.colors)).toEqual(farBefore);
    // the far light swapped for another far one at the same count: neither cell can see the difference, so nothing is rebaked
    const rebakes = cache.stats.rebakes;
    pool.clear();
    pool.add(0.5, 1, 0.5, 1, 0, 0, 2, 4);
    pool.add(310, 1, 290, 0, 1, 0, 3, 4);
    expect(cache.update(() => undefined)).toBe(0);
    expect(cache.stats.rebakes).toBe(rebakes);
    expect(cache.isStale(1)).toBe(false);
    cache.invalidateAll();
    expect(cache.update(() => undefined)).toBe(2);
  });

  describe('the reach test is the bake\'s own range, taken from the cell\'s bounding sphere (a too-small sphere leaves a lit wall dark: the dangerous direction)', () => {
    /** A wide strip: local x 0..16, so the bounding sphere is centred 8 m from either end with radius 8.0003 (the strip is 1 m deep). */
    function strip(): CellBakeSource {
      return { positions: new Float32Array([0, 0, 0, 16, 0, 0, 0, 0, 1, 16, 0, 1]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]) };
    }
    const FALLOFF = 4; // bake range = falloff * 1.3 = 5.2 m
    /** A cache with one baked cell and a one-lamp pool of a lamp that reaches nothing; `swap` then puts `lamp` in the pool at the same count. */
    function rig(src: CellBakeSource): { cache: CellBakeCache; pool: StaticLightPool; res: CellBakeResult; swap: (x: number, y: number, z: number) => void } {
      const pool = new StaticLightPool();
      pool.add(900, 1, 900, 1, 1, 1, 2, FALLOFF);
      const cache = new CellBakeCache(pool);
      const res = cache.bake(1, src);
      return { cache, pool, res, swap: (x, y, z) => { pool.clear(); pool.add(x, y, z, 1, 1, 1, 2, FALLOFF); } };
    }

    it('a lamp farther than falloff*1.3 from the CENTRE but within it of a far wall vertex rebakes the cell, and the rebake really lights that wall', () => {
      const r = rig(strip());
      const before = Array.from(r.res.colors);
      r.swap(-4.5, 1, 0); // 4.61 m from vertex (0,0,0): in range. 12.54 m from the centre (8,0,0): beyond falloff*1.3 (5.2) and beyond falloff*1.3 + 8 only if the radius is lost
      expect(r.cache.isStale(1)).toBe(true);
      expect(r.cache.update(() => undefined)).toBe(1);
      expect(Array.from(r.res.colors)).not.toEqual(before);
      expect(r.res.colors[0] >>> 0).not.toBe(0xff000000);
    });

    it('a lamp beyond falloff*1.3 + the radius of the cell cannot reach any vertex and leaves the cell alone', () => {
      const r = rig(strip());
      const before = Array.from(r.res.colors);
      r.swap(-6, 1, 0); // 6.08 m from the nearest vertex (range 5.2), 14.04 m from the centre (5.2 + 8.0003 = 13.2)
      expect(r.cache.isStale(1)).toBe(false);
      expect(r.cache.update(() => undefined)).toBe(0);
      expect(Array.from(r.res.colors)).toEqual(before);
    });

    it('a rotated, placed cell: the sphere centre follows the frame (origin + rotate(orientation, local centre)), not the unrotated position', () => {
      const s = Math.SQRT1_2; // 90 degrees about the render Y axis: local +x maps to world -z
      const r = rig({ ...strip(), origin: [100, 0, 100], orientation: [0, s, 0, s] });
      const before = Array.from(r.res.colors);
      // World vertices: (100,0,100) and (100,0,84). The lamp is 3.5 m from the second and 21 m from the UNROTATED centre (108,0,100): only a rotated centre (100,0,92) reaches it.
      r.swap(100, 1, 80.5);
      expect(r.cache.isStale(1)).toBe(true);
      expect(r.cache.update(() => undefined)).toBe(1);
      expect(Array.from(r.res.colors)).not.toEqual(before);
      expect(r.res.colors[1] >>> 0).not.toBe(0xff000000); // local vertex (16,0,0): the one the lamp lights
    });
  });

  it('the pool signatures stay within 30 bits (a value above 2^30 is a heap number in a 31-bit-Smi build and is allocated again on every read of the frame path)', () => {
    const LIMIT = 0x40000000, rnd = seeded(5);
    const pool = new StaticLightPool();
    for (let round = 0; round < 40; round++) {
      pool.clear();
      expect(pool.sig).toBe(0);
      for (let i = 0; i < 60; i++) pool.add(rnd() * 1000, rnd() * 50, rnd() * 1000, rnd(), rnd(), rnd(), 1 + rnd(), 2 + rnd() * 10);
      expect(pool.sig).toBeGreaterThanOrEqual(0);
      expect(pool.sig).toBeLessThan(LIMIT);
      for (let i = 0; i < pool.count; i++) { expect(pool.hashes[i]).toBeGreaterThanOrEqual(0); expect(pool.hashes[i]).toBeLessThan(LIMIT); }
    }
    // the per-cell reach signature is stored in the entry: a swap that reaches the cell must not leave a value above the limit behind
    const cache = new CellBakeCache(pool);
    cache.bake(1, patch());
    for (let round = 0; round < 40; round++) {
      pool.clear();
      for (let i = 0; i < 20; i++) pool.add(rnd() * 3, rnd() * 3, rnd() * 3, rnd(), rnd(), rnd(), 1 + rnd(), 4 + rnd() * 10);
      cache.update(() => undefined);
      const e = (cache as unknown as { entries: Map<number, { relSig: number; seenPoolSig: number }> }).entries.get(1)!;
      expect(e.relSig).toBeGreaterThanOrEqual(0); expect(e.relSig).toBeLessThan(LIMIT);
      expect(e.seenPoolSig).toBeGreaterThanOrEqual(0); expect(e.seenPoolSig).toBeLessThan(LIMIT);
    }
  });

  it('a cell baked after the count moved is current and is not rebaked again; release forgets it', () => {
    const pool = new StaticLightPool();
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    const cache = new CellBakeCache(pool);
    cache.bake(1, patch());
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    cache.bake(2, patch()); // baked at count 2
    const seen: number[] = [];
    expect(cache.update((k) => seen.push(k))).toBe(1);
    expect(seen).toEqual([1]);
    expect(cache.release(2)).toBe(true);
    expect(cache.release(2)).toBe(false);
    expect(cache.size).toBe(1);
    expect(cache.isStale(2)).toBe(true); // unknown cell
  });

  it('maxCells spreads a big change over several calls; a cell waiting its turn keeps its old colours', () => {
    const pool = new StaticLightPool();
    const cache = new CellBakeCache(pool);
    for (let k = 0; k < 5; k++) cache.bake(k, patch());
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    const seen: number[] = [];
    expect(cache.update((k) => seen.push(k), 2)).toBe(2);
    expect(cache.update((k) => seen.push(k), 2)).toBe(2);
    expect(cache.isStale(4)).toBe(true);
    expect(cache.update((k) => seen.push(k), 2)).toBe(1);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(cache.update((k) => seen.push(k), 2)).toBe(0);
    expect(cache.isStale(4)).toBe(false);
  });

  it('back: true also bakes the -N colours and keeps them in step on a rebake; the cache keeps its own copy of the frame and ambient', () => {
    const pool = new StaticLightPool();
    pool.add(0.5, -1, 0.5, 1, 1, 1, 2, 4); // BELOW the patch: only the -N face is lit
    const cache = new CellBakeCache(pool);
    const frame = new Float64Array([0, 0, 0]);
    const amb = [0, 0, 0];
    const r = cache.bake(1, { ...patch(), origin: frame }, { back: true, ambient: amb });
    expect(unpackRgb(r.colors[0])).toEqual([0, 0, 0]); // N faces up and the light is below: wrap = (cos + 0.5) / 1.5 < 0, nothing
    const lowFront = unpackRgb(r.colors[0])[0], lowBack = unpackRgb(r.backColors![0])[0];
    expect(lowBack).toBeGreaterThan(lowFront);
    frame[1] = 1000; amb[0] = 1; // mutating the caller's arrays after the bake changes nothing
    pool.add(0.5, -1, 0.5, 1, 1, 1, 2, 4);
    cache.update(() => undefined);
    expect(unpackRgb(r.colors[0])[0]).toBeLessThan(255);
    expect(unpackRgb(r.backColors![0])[0]).toBeGreaterThan(lowBack); // two lights now, and still lit by the ORIGINAL frame
    expect(cache.bake(1, patch(), { back: false }).backColors).toBeNull();
  });
});

describe('acgl2 CellBakeCache: every stale cell is rebaked, whatever order the counts come in (F1)', () => {
  const light = (pool: StaticLightPool): void => { pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4); };
  const fill = (pool: StaticLightPool, n: number): void => { pool.clear(); for (let i = 0; i < n; i++) light(pool); };

  it('A: a cell baked while the count was elsewhere is rebaked when the count returns to the last settled value', () => {
    const pool = new StaticLightPool();
    fill(pool, 3);
    const cache = new CellBakeCache(pool);
    cache.bake(1, patch());
    expect(cache.update(() => undefined)).toBe(0);
    fill(pool, 5);
    const two = cache.bake(2, patch()); // loaded while the pool held 5
    expect(two.bakedCount).toBe(5);
    fill(pool, 3);
    const seen: number[] = [];
    expect(cache.update((k) => seen.push(k))).toBe(1);
    expect(seen).toEqual([2]);
    expect(cache.isStale(1)).toBe(false);
    expect(cache.isStale(2)).toBe(false);
    expect(two.bakedCount).toBe(3);
    expect(Array.from(two.colors)).toEqual(Array.from(cache.get(1)!.colors)); // the same colours a cell baked at 3 lights has
  });

  it('B: a partial maxCells pass followed by the count returning to the settled value still rebakes the cells it had moved', () => {
    const pool = new StaticLightPool();
    fill(pool, 1);
    const cache = new CellBakeCache(pool);
    for (let k = 0; k < 4; k++) cache.bake(k, patch());
    expect(cache.update(() => undefined)).toBe(0);
    fill(pool, 2);
    expect(cache.update(() => undefined, 2)).toBe(2); // cells 0 and 1 now at 2, cells 2 and 3 still at 1
    fill(pool, 1);
    const seen: number[] = [];
    expect(cache.update((k) => seen.push(k))).toBe(2);
    expect(seen).toEqual([0, 1]);
    for (let k = 0; k < 4; k++) { expect(cache.isStale(k), `cell ${k}`).toBe(false); expect(cache.get(k)!.bakedCount).toBe(1); }
    for (let k = 1; k < 4; k++) expect(Array.from(cache.get(k)!.colors)).toEqual(Array.from(cache.get(0)!.colors));
    expect(cache.update(() => undefined)).toBe(0); // and the zero-work frame is back
  });

  it('a cell released and baked again, or an empty cache, never leaves the shortcut claiming a count the cells do not have', () => {
    const pool = new StaticLightPool();
    fill(pool, 2);
    const cache = new CellBakeCache(pool);
    cache.bake(1, patch()); cache.bake(2, patch());
    cache.update(() => undefined);
    cache.release(1); cache.release(2);
    fill(pool, 4);
    cache.bake(3, patch());
    fill(pool, 2);
    expect(cache.update(() => undefined)).toBe(1);
    expect(cache.isStale(3)).toBe(false);
  });
});

describe('acgl2 CellBakeCache: the per-frame cost is bounded by default (F3)', () => {
  it('the default is 8 cells per update: a count change over 20 cells spreads across frames and every cell converges', () => {
    expect(DEFAULT_MAX_CELLS_PER_UPDATE).toBe(8);
    const pool = new StaticLightPool();
    const cache = new CellBakeCache(pool);
    for (let k = 0; k < 20; k++) cache.bake(k, patch());
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    const perFrame: number[] = [];
    for (let f = 0; f < 6; f++) perFrame.push(cache.update(() => undefined));
    expect(perFrame).toEqual([8, 8, 4, 0, 0, 0]);
    for (let k = 0; k < 20; k++) expect(cache.isStale(k), `cell ${k}`).toBe(false);
    // Infinity is still an explicit choice
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    expect(cache.update(() => undefined, Infinity)).toBe(20);
  });
});

describe('acgl2 CellBakeCache: back colours are baked unless declined (F2) and a re-bake keeps the caller\'s result object (F7)', () => {
  it('bake() without options bakes backColors; back: false is the explicit opt-out', () => {
    const pool = new StaticLightPool();
    const cache = new CellBakeCache(pool);
    expect(cache.bake(1, patch()).backColors).not.toBeNull();
    expect(cache.bake(2, patch(), { back: false }).backColors).toBeNull();
  });

  it('bake() on a held key returns the SAME result object, rewriting arrays in place when the shape holds and replacing them (not the object) when it changes', () => {
    const pool = new StaticLightPool();
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    const cache = new CellBakeCache(pool);
    const r1 = cache.bake(1, patch());
    const colors1 = r1.colors;
    const again = cache.bake(1, patch());
    expect(again).toBe(r1);
    expect(again.colors).toBe(colors1); // same shape: same typed array
    const noBack = cache.bake(1, patch(), { back: false });
    expect(noBack).toBe(r1);
    expect(r1.backColors).toBeNull();
    const withBack = cache.bake(1, patch(), { back: true });
    expect(withBack).toBe(r1);
    expect(r1.backColors).not.toBeNull();
    const bigger = cache.bake(1, { positions: new Float32Array(18), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]) });
    expect(bigger).toBe(r1);
    expect(r1.colors.length).toBe(6);
    expect(r1.backColors!.length).toBe(6);
    expect(cache.size).toBe(1);
    expect(cache.stats.cells).toBe(1);
    expect(r1.bakedCount).toBe(1);
  });
});

describe('acgl2 retailStaticPointLightInto is the one copy of the equation (F4)', () => {
  it('equals retailStaticPointLight over a seeded grid, including lights out of range and behind the surface, and overwrites a dirty out', () => {
    const r = seeded(99);
    const out = new Float64Array([9, 9, 9]);
    let reached = 0, missed = 0;
    for (let i = 0; i < 300; i++) {
      const v: V3 = [r() * 20 - 10, r() * 20 - 10, r() * 20 - 10];
      const n0: V3 = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1];
      const l = Math.hypot(n0[0], n0[1], n0[2]);
      const n: V3 = [n0[0] / l, n0[1] / l, n0[2] / l];
      const lp: V3 = [v[0] + r() * 8 - 4, v[1] + r() * 8 - 4, v[2] + r() * 8 - 4];
      const c: V3 = [r(), r(), r()];
      const intensity = r() * 6, falloff = 0.5 + r() * 4;
      const want = retailStaticPointLight(v, n, lp, c, intensity, falloff);
      retailStaticPointLightInto(v, n, lp, c, intensity, falloff, out);
      expect(Array.from(out), `case ${i}`).toEqual(want);
      if (want[0] + want[1] + want[2] > 0) reached++; else missed++;
    }
    expect(reached).toBeGreaterThan(50);
    expect(missed).toBeGreaterThan(50);
  });
});

describe('acgl2 cell bake reaches the arena: first fill, back colours, rebake through updateColors', () => {
  function resolve(): { slot: number; list: BatchList } { return { slot: 0, list: 'opaque' }; }

  /** Two triangles over the patch's four vertices, the first double-sided. */
  function geometry(colors: Uint32Array, backColors: Uint32Array | null): MeshGeometryInput {
    const p = patch();
    const g: MeshGeometryInput = {
      positions: p.positions as Float32Array, normals: p.normals as Float32Array, uvs: new Float32Array(8), colors, indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
      surfaceIndices: [1, 1], doubleSided: [true, false],
    };
    if (backColors) g.backColors = backColors;
    return g;
  }
  const word = (bytes: Uint8Array, vertex: number): number => new Uint32Array(bytes.buffer, bytes.byteOffset + vertex * VERTEX_BYTES, VERTEX_FLOATS)[VERTEX_COLOR_WORD];

  it('the baked words are the words in the vertex buffer, the reversed copies carry the -N bake, and a count change rewrites them', () => {
    const fake = createFakeGl();
    const glc = new GlStateCache(fake.gl);
    const arena = new MeshArena(fake.gl);
    const pool = new StaticLightPool();
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4); // above the patch: lights the N face, not the -N face
    const cache = new CellBakeCache(pool);
    const baked = cache.bake(7, patch(), { back: true });
    const mesh = arena.add(geometry(baked.colors, baked.backColors), resolve, { recolorable: true });
    arena.upload(glc);
    let bytes = fake.bufferBytes(arena.vertexBuffer)!;
    for (let v = 0; v < 4; v++) expect(word(bytes, mesh.vertexBase + v)).toBe(baked.colors[v]);
    // triangle 0 uses vertices 0, 1, 2; their reversed copies are 4, 5, 6 and take the -N colours
    for (let v = 0; v < 3; v++) expect(word(bytes, mesh.vertexBase + 4 + v)).toBe(baked.backColors![v]);
    expect(baked.backColors![0]).not.toBe(baked.colors[0]);

    pool.add(0.5, 0.6, 0.5, 1, 1, 1, 2, 4);
    const old = Array.from(baked.colors);
    expect(cache.update((_k, r: CellBakeResult) => arena.updateColors(mesh.id, r.colors, r.backColors ?? undefined))).toBe(1);
    arena.upload(glc);
    bytes = fake.bufferBytes(arena.vertexBuffer)!;
    expect(Array.from(baked.colors)).not.toEqual(old);
    for (let v = 0; v < 4; v++) expect(word(bytes, mesh.vertexBase + v)).toBe(baked.colors[v]);
    for (let v = 0; v < 3; v++) expect(word(bytes, mesh.vertexBase + 4 + v)).toBe(baked.backColors![v]);
  });
});

describe('acgl2 cell bake: no per-frame allocation (a bake runs only when the count changes)', () => {
  it('update() with an unchanged pool, and the pool/cache getters, allocate nothing over thousands of frames', () => {
    const pool = new StaticLightPool();
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    const cache = new CellBakeCache(pool);
    for (let k = 0; k < 20; k++) cache.bake(k, patch(), { back: true });
    let rebaked = 0;
    const cb = (): void => { rebaked++; };
    const once = (): void => { cache.update(cb); cache.isStale(3); };
    // a pool change first: the cells rebake over three frames (8 per call), and the frames after that must be zero-work again
    pool.add(0.5, 1, 0.5, 1, 1, 1, 2, 4);
    for (let i = 0; i < 3; i++) once();
    expect(rebaked).toBe(20);
    rebaked = 0;
    for (let i = 0; i < 5; i++) once();
    const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
    const measure = (fn: () => void): number => {
      let d = -1;
      for (let k = 0; k < 6 && d < 0; k++) { const before = young(); fn(); d = young() - before; }
      return d;
    };
    for (let i = 0; i < 3000; i++) once();
    const frames = (n: number, extra?: () => void): void => { for (let i = 0; i < n; i++) { once(); if (extra) extra(); } };
    const delta = measure(() => frames(4000));
    expect(rebaked).toBe(0);
    expect(delta).toBeGreaterThanOrEqual(0);
    expect(delta).toBeLessThan(50_000); // one 16-byte allocation per frame would be 64 KB
    let keep: unknown = null;
    const control = measure(() => frames(4000, () => { keep = { a: pool.count, b: () => keep }; }));
    void keep;
    expect(control).toBeGreaterThan(200_000);
  }, 60_000);
});
