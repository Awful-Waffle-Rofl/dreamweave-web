/**
 * The grass receiver is the land receiver, per blade: this runs the SHIPPED GLSL text of both (the grass vertex helpers `grassShadowCoord` / `grassShadowVis` / `grassShadowLight`, and the land's
 * `shadowCoord`, `sunShareD` and `shadedLight`) on the same inputs over a grid and requires the same map coordinate, the same inside/outside verdict and the same light. The only stand-in is the map
 * fetch: a function of the map coordinate that changes with every coordinate component, so a coordinate that differs in the third decimal (the normal offset's sign, the depth bias) reads a different
 * tap and fails here. The grid has normals that face the sun and normals that face away from it, a positive normal offset (`u_shA.z`), and points just inside and just outside every edge of [0,1].
 * That is the ONE-TAP receiver (the blade programs). The card's receiver averages taps over the tuft (GLSL_SHADOW_RECEIVE_GRASS_CARD), so it matches the land only away from shadow edges: the
 * last case runs it over a map that is constant in large regions, on the grid points whose footprint stays inside one region.
 */
import { describe, expect, it } from 'vitest';
import { GLSL_SHADOW_FRAGMENT, GLSL_SHADOW_RECEIVE_GRASS, GLSL_SHADOW_RECEIVE_GRASS_CARD, GLSL_SHADOW_VERTEX } from '../packages/acgl2/src/shaders/shadow.ts';
import { preSoftShadow } from './_harness/preSoftShadow.ts'; // the land receiver with its one hardware tap, which the grass mirrors
import { glslFunction, type GVal } from './_harness/glslEval.ts';

/** One function's text out of a GLSL block (comments removed, braces balanced). */
function fnText(src: string, name: string): string {
  const text = src.replace(/\/\/.*$/gm, '');
  const m = new RegExp(`\\b(?:float|vec3|vec4) ${name}\\(`).exec(text);
  if (!m) throw new Error(`no ${name} in the GLSL`);
  const open = text.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(m.index, i + 1);
  }
  throw new Error(`${name}: unbalanced braces`);
}

// A map matrix (column-major, like the GL uniform) with the three axes unlike each other: x' = 0.02 x + 0.5, y' = 0.02 z + 0.5, z' = 0.004 y + 0.5 (so the edges sit at x, z = +-25 and y = +-125).
const MAT = [0.02, 0, 0, 0, 0, 0, 0.004, 0, 0, 0.02, 0, 0, 0.5, 0.5, 0.5, 1];
const SUNS: ReadonlyArray<readonly number[]> = [[0, 1, 0], [0.6, 0.8, 0], [0, 0.6, 0.8]];
/** The stand-in fetch: any change to any coordinate component changes the value (fractions of three different frequencies). */
const tap = (c: GVal): number => { const v = c as readonly number[]; const f = v[0] * 7.31 + v[1] * 3.17 + v[2] * 11.93; return 0.05 + 0.9 * (f - Math.floor(f)); };

function receivers(uShA: number[], sun: readonly number[]) {
  const names = { u_shMat: MAT, u_shA: uShA, u_shSun: sun, u_shMap: 0, u_sunColor: [0.5, 0.4, 0.3, 1], u_sunDir: [...sun, 0] } as Record<string, GVal>;
  const texture = (_m: GVal, c: GVal): GVal => tap(c);
  const gCoord = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowCoord'), { names });
  const gFactor = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowFactor'), { names });
  const gLight = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowLight'), { names });
  const gVis = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowVis'), { names, fns: { grassShadowCoord: gCoord, grassShadowFactor: gFactor, texture } });
  const lCoord = glslFunction(fnText(GLSL_SHADOW_VERTEX, 'shadowCoord'), { names });
  const lShare = glslFunction(fnText(GLSL_SHADOW_VERTEX, 'sunShareD'), { names });
  return {
    gCoord, gVis, gLight,
    /** The land's whole chain at one vertex: the vertex stage's `v_sh` and `v_sunShare`, then the fragment stage's `shadedLight`. */
    land: (rel: number[], n: readonly number[], light: number[]): number[] => {
      const v_sh = lCoord(rel, n), v_sunShare = lShare(n, 1);
      const shaded = glslFunction(fnText(preSoftShadow(GLSL_SHADOW_FRAGMENT), 'shadedLight'), { names: { ...names, v_sh, v_sunShare }, fns: { texture } });
      return shaded(light) as number[];
    },
    lCoord,
  };
}

const EDGE_XZ = [-25.3, -25.05, -24.95, -24.7, 0, 24.7, 24.95, 25.05, 25.3];
const EDGE_Y = [-126.5, -125.9, -124.5, -60, 0, 124.4, 125.1, 126, 127];
const NORMALS: ReadonlyArray<readonly number[]> = [[0, 1, 0], [0, -1, 0], [0.6, 0.8, 0], [-0.6, -0.8, 0], [0.8, -0.6, 0], [0, 0.28, 0.96], [0, -0.28, -0.96]];
const SHA: ReadonlyArray<number[]> = [[1, 0.7, 0.1, 0.002], [1, 1, 0.5, 0.01], [1, 0.4, 0.05, 0.0005]]; // on, strength, normal offset (m, > 0), depth bias
const LIGHT = [0.62, 0.55, 0.48];

describe('the grass receiver matches the land receiver (the shipped GLSL of both, evaluated over a grid)', () => {
  it('the map coordinate (normal offset toward the sun, then the depth bias) and the inside verdict equal the land\'s, and the light equals the land\'s shadedLight', () => {
    let points = 0, inside = 0, outside = 0, awayFromSun = 0, towardSun = 0;
    const outsideBy = { x: 0, y: 0, z: 0 };
    for (const sun of SUNS) for (const a of SHA) {
      const r = receivers(a, sun);
      for (const n of NORMALS) for (const x of EDGE_XZ) for (const z of [EDGE_XZ[1], EDGE_XZ[4], EDGE_XZ[7]]) for (const y of EDGE_Y) {
        const rel = [x, y, z];
        const g = r.gCoord(rel, n) as number[];
        const lc = r.lCoord(rel, n) as number[];
        const lz = lc[2] - a[3]; // the land fragment takes the bias off the interpolated coordinate
        expect(g[0], 'x').toBeCloseTo(lc[0], 9); expect(g[1], 'y').toBeCloseTo(lc[1], 9); expect(g[2], 'z (bias applied)').toBeCloseTo(lz, 9);
        const landInside = lc[0] >= 0 && lc[0] <= 1 && lc[1] >= 0 && lc[1] <= 1 && lz >= 0 && lz <= 1;
        expect(g[3], `inside at ${JSON.stringify(rel)} n ${JSON.stringify(n)}`).toBe(landInside ? 1 : 0);
        const f = r.gVis(rel, n) as number;
        const got = r.gLight(LIGHT, n, f) as number[], want = r.land(rel, n, LIGHT);
        got.forEach((v, i) => { expect(v, `light ${i} at ${JSON.stringify(rel)} n ${JSON.stringify(n)} sun ${JSON.stringify(sun)} shA ${JSON.stringify(a)}`).toBeCloseTo(want[i], 9); expect(v).toBeGreaterThanOrEqual(0); });
        points++;
        if (landInside) inside++; else { outside++; if (lc[0] < 0 || lc[0] > 1) outsideBy.x++; if (lc[1] < 0 || lc[1] > 1) outsideBy.y++; if (lz < 0 || lz > 1) outsideBy.z++; }
        if (n.reduce((s, v, i) => s + v * sun[i], 0) >= 0) towardSun++; else awayFromSun++;
      }
    }
    // The grid reaches what it claims to: both sides of every edge, normals both ways round, a positive offset in every case.
    expect(points).toBe(SUNS.length * SHA.length * NORMALS.length * EDGE_XZ.length * 3 * EDGE_Y.length);
    expect(inside).toBeGreaterThan(points / 20);
    expect(outside).toBeGreaterThan(points / 10);
    expect(outsideBy.x).toBeGreaterThan(100); expect(outsideBy.y).toBeGreaterThan(100); expect(outsideBy.z).toBeGreaterThan(100);
    expect(towardSun).toBeGreaterThan(points / 5);
    expect(awayFromSun).toBeGreaterThan(points / 5);
    expect(SHA.every((a) => a[2] > 0)).toBe(true);
  });

  it('a normal facing away from the sun is flipped toward it before the offset: both receivers read the same coordinate for n and -n', () => {
    const r = receivers([1, 0.7, 0.5, 0.002], [0, 1, 0]);
    const rel = [3, 10, -4], n = [0.28, 0.96, 0];
    expect(r.gCoord(rel, n)).toEqual(r.gCoord(rel, [-n[0], -n[1], -n[2]]));
    expect(r.lCoord(rel, n)).toEqual(r.lCoord(rel, [-n[0], -n[1], -n[2]]));
    // and the offset really moves the coordinate (so equality above is not two zeros): a larger offset reads a different one
    const far = receivers([1, 0.7, 2, 0.002], [0, 1, 0]);
    expect(far.gCoord(rel, n)).not.toEqual(r.gCoord(rel, n));
  });

  it('the card receiver equals the land receiver wherever its whole footprint sits in one region of the map (away from shadow and map edges)', () => {
    const RADIUS = 0.27;
    // Map regions (constant compare results) with their borders at world x = 10.3 and z = -7.7, off every grid point; the map edges are at x, z = +-25 and y = +-125.
    const region = (c: GVal): number => { const [x, y] = c as readonly number[]; return [1, 0, 0.25, 0.75][(x! > 0.02 * 10.3 + 0.5 ? 1 : 0) + (y! > 0.02 * -7.7 + 0.5 ? 2 : 0)]!; };
    const texture = (_m: GVal, c: GVal): GVal => region(c);
    let points = 0; const seen = new Set<number>();
    for (const sun of SUNS) for (const a of SHA) {
      const names = { u_shMat: MAT, u_shA: a, u_shSun: sun, u_shMap: 0, u_sunColor: [0.5, 0.4, 0.3, 1], u_sunDir: [...sun, 0] } as Record<string, GVal>;
      const coord = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowCoord'), { names });
      const factor = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowFactor'), { names });
      const tapFn = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS_CARD, 'grassShadowCardTap'), { names, fns: { texture } });
      const card = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS_CARD, 'grassShadowVisCard'), { names, fns: { grassShadowCoord: coord, grassShadowFactor: factor, grassShadowCardTap: tapFn } });
      const gLight = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowLight'), { names });
      const lCoord = glslFunction(fnText(GLSL_SHADOW_VERTEX, 'shadowCoord'), { names });
      const lShare = glslFunction(fnText(GLSL_SHADOW_VERTEX, 'sunShareD'), { names });
      // Each point is farther than the footprint plus the largest normal offset from every border.
      for (const n of NORMALS) for (const x of [-24, -18, -6.2, 0, 4.1, 9.2, 11.4, 17.5, 24]) for (const z of [-24, -8.8, -6.6, 0, 24]) for (const y of [-120, -60, 0, 40, 120]) {
        const rel = [x, y, z];
        const v_sh = lCoord(rel, n), v_sunShare = lShare(n, 1);
        const shaded = glslFunction(fnText(preSoftShadow(GLSL_SHADOW_FRAGMENT), 'shadedLight'), { names: { ...names, v_sh, v_sunShare }, fns: { texture } });
        const f = card(rel, n, RADIUS) as number;
        const got = gLight(LIGHT, n, f) as number[], want = shaded(LIGHT) as number[];
        got.forEach((v, i) => expect(v, `light ${i} at ${JSON.stringify(rel)} n ${JSON.stringify(n)}`).toBeCloseTo(want[i]!, 9));
        points++; seen.add(Math.round(f * 1000));
      }
    }
    expect(points).toBe(SUNS.length * SHA.length * NORMALS.length * 9 * 5 * 5);
    expect(seen.size).toBeGreaterThanOrEqual(5); // lit, shadowed and part-shadowed regions at several strengths, not one constant
  });

  it('shadows off (u_shA.x = 0) returns exactly the light on both sides: factor 1 and no change', () => {
    const r = receivers([0, 0.7, 0.1, 0.002], [0, 1, 0]);
    expect(r.gVis([0, 0, 0], [0, 1, 0])).toBe(1);
    expect(r.gLight(LIGHT, [0, 1, 0], 1)).toEqual(LIGHT);
    expect(r.land([0, 0, 0], [0, 1, 0], LIGHT)).toEqual(LIGHT);
  });
});
