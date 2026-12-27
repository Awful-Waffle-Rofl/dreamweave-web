/**
 * The grass CARD's sun-shadow receiver (shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS_CARD): a tuft averages five map taps over its footprint on the ground, so a fleck of light moves it a fifth of the
 * way and a shadow edge fades it in steps, where the one tap at its root switched the whole tuft in one frame. The SHIPPED GLSL text is run here (tests/_harness/glslEval.ts); the only stand-in is the
 * map fetch. The GPU compile is tools/glsl-compile-check.ts (the `+receive` programs).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GRASS_ALL_PROGRAMS, grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_SHADOW_RECEIVE_GRASS, GLSL_SHADOW_RECEIVE_GRASS_CARD, GRASS_CARD_SHADOW_PAD_M } from '../packages/acgl2/src/shaders/shadow.js';
import { SH_SOFT_DEFAULT, SH_SOFT_WIDTHS_M } from '../packages/world-geom/src/shadowFit.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { preCardShadow } from './_harness/preCardShadow.ts';
import { preGlowGrass } from './_harness/preGlowGrass.ts';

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

/** The card's footprint radius: half the shipped card width (0.4 m) plus the pad. */
const R = 0.2 + GRASS_CARD_SHADOW_PAD_M;
const TAPS = 5;

/** The card receiver (`card`) and the one-tap receiver it replaced (`one`), over uniforms `names` and the fetch `texture`. */
function receivers(names: Record<string, GVal>, texture: (m: GVal, c: GVal) => GVal) {
  const gCoord = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowCoord'), { names });
  const gFactor = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowFactor'), { names });
  const tap = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS_CARD, 'grassShadowCardTap'), { names, fns: { texture } });
  const card = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS_CARD, 'grassShadowVisCard'), { names, fns: { grassShadowCoord: gCoord, grassShadowFactor: gFactor, grassShadowCardTap: tap } });
  const one = glslFunction(fnText(GLSL_SHADOW_RECEIVE_GRASS, 'grassShadowVis'), { names, fns: { grassShadowCoord: gCoord, grassShadowFactor: gFactor, texture } });
  return { card: (rel: number[], n: number[], r = R): number => card(rel, n, r) as number, one: (rel: number[], n: number[]): number => one(rel, n) as number, coord: (rel: number[], n: number[]): number[] => gCoord(rel, n) as number[] };
}

/** A top-down sun over a 2048 map with 3.5 cm texels: map x from world x, map y from world z, depth from the height. Column-major, like the GL uniform. */
const SIZE = 2048, TEXEL_M = 0.035, SPAN = SIZE * TEXEL_M;
const MAT = [1 / SPAN, 0, 0, 0, 0, 0, 0.004, 0, 0, 1 / SPAN, 0, 0, 0.5, 0.5, 0.5, 1];
const names = (strength = 1, mat: number[] = MAT): Record<string, GVal> => ({ u_shMat: mat, u_shA: [1, strength, 0, 0], u_shSun: [0, 1, 0], u_shMap: 0 });
const UP = [0, 1, 0];

describe('the card receiver averages its taps', () => {
  /** A fetch that answers lit for the first `k` taps of a call and shadowed after. */
  const firstLit = (k: number) => { let i = 0; return { texture: (): GVal => (i++ < k ? 1 : 0), calls: (): number => i }; };

  it('takes five taps; k of them lit gives k / 5 of the way, at every strength', () => {
    for (const strength of [1, 0.7, 0.4]) for (let k = 0; k <= TAPS; k++) {
      const f = firstLit(k);
      const got = receivers(names(strength), f.texture).card([1, 0, 2], UP);
      expect(f.calls()).toBe(TAPS);
      expect(got, `k ${k} strength ${strength}`).toBeCloseTo(1 + strength * (k / TAPS - 1), 12);
    }
  });

  it('where every tap agrees the factor is exactly the one-tap one: 1 when lit, the same number when shadowed, and a shared PCF fraction', () => {
    for (const strength of [1, 0.7, 0.4]) {
      const lit = receivers(names(strength), () => 1), dark = receivers(names(strength), () => 0), part = receivers(names(strength), () => 0.25);
      expect(lit.card([1, 0, 2], UP)).toBe(1);
      expect(lit.card([1, 0, 2], UP)).toBe(lit.one([1, 0, 2], UP));
      expect(dark.card([1, 0, 2], UP)).toBe(dark.one([1, 0, 2], UP));
      expect(part.card([1, 0, 2], UP)).toBeCloseTo(part.one([1, 0, 2], UP), 12);
    }
  });

  it('shadows off returns 1 before any matrix or fetch', () => {
    const r = receivers({ u_shA: [0, 0.7, 0.1, 0.002] }, () => { throw new Error('fetched'); }); // no u_shMat, no u_shSun: reading either throws
    expect(r.card([1, 0, 2], UP)).toBe(1);
  });

  it('the root tap is the shared receiver\'s coordinate: the normal offset toward the sun, then the depth bias', () => {
    const u = { ...names(), u_shA: [1, 1, 0.5, 0.01], u_shSun: [0.6, 0.64, 0.48] };
    const len = Math.hypot(0.5, 1, 0.3), n = [-0.5 / len, 1 / len, 0.3 / len], rel = [1, 2, -3];
    const plain = [0, 1, 2].map((row) => [...rel, 1].reduce((sum, v, col) => sum + MAT[col * 4 + row]! * v, 0));
    for (const normal of [n, n.map((v) => -v)]) {
      const seen: number[][] = [];
      const r = receivers(u, (_m, c) => { seen.push([...(c as readonly number[])]); return 1; });
      r.card(rel, normal);
      const want = r.coord(rel, normal);
      for (let i = 0; i < 3; i++) {
        expect(seen[0]![i], `component ${i}, n ${normal[1]! > 0 ? 'up' : 'down'}`).toBeCloseTo(want[i]!, 12);
        expect(Math.abs(want[i]! - plain[i]!), `the offset and bias move component ${i}`).toBeGreaterThan(0.001);
      }
    }
  });

  it('a tap outside the map counts as lit and is not fetched; the taps inside still count', () => {
    const edge = SPAN / 2; // world x of the map's right edge
    let calls = 0;
    const r = receivers(names(), () => { calls++; return 0; });
    const atEdge = r.card([edge, 0, 0], UP); // the root on the edge: the root and the two taps toward -x are inside, the two toward +x are outside
    expect(calls).toBe(3);
    expect(atEdge).toBeCloseTo(2 / TAPS, 12);
    calls = 0;
    expect(r.card([edge + 1, 0, 0], UP)).toBe(1);
    expect(calls).toBe(0);
    calls = 0;
    expect(r.card([-edge, 0, 0], UP)).toBeCloseTo(2 / TAPS, 12); // the low x edge: the two taps toward -x are outside
    expect(calls).toBe(3);
    // the height is the map's depth here (0.004 y + 0.5), so it leaves the map past y = 125 and y = -125
    for (const y of [126, -126]) {
      calls = 0;
      expect(r.card([0, y, 0], UP), `y ${y}`).toBe(1);
      expect(calls, `y ${y}`).toBe(0);
    }
    for (const y of [124, -124]) {
      calls = 0;
      expect(r.card([0, y, 0], UP), `y ${y}`).toBe(0);
      expect(calls, `control y ${y}`).toBe(TAPS);
    }
  });
});

/**
 * The map's compare fetch over a straight shadow edge: texels whose centre has `dot(dir) > at` are lit, and the fetch is the 2 x 2 bilinear average of the four texels round the sample, which is what a
 * LINEAR compare sampler does.
 */
function edgeFetch(dir: readonly [number, number], edge: { at: number }): (m: GVal, c: GVal) => GVal {
  return (_m, c) => {
    const [cx, cy] = c as readonly number[];
    const px = cx! * SIZE - 0.5, py = cy! * SIZE - 0.5, ix = Math.floor(px), iy = Math.floor(py), fx = px - ix, fy = py - iy;
    const lit = (i: number, j: number): number => (((i + 0.5) / SIZE - 0.5) * SPAN * dir[0] + ((j + 0.5) / SIZE - 0.5) * SPAN * dir[1] > edge.at ? 1 : 0);
    return (lit(ix, iy) * (1 - fx) + lit(ix + 1, iy) * fx) * (1 - fy) + (lit(ix, iy + 1) * (1 - fx) + lit(ix + 1, iy + 1) * fx) * fy;
  };
}

/** Sweep the edge across the card in 1 cm steps: the factor at each step. */
function sweep(degrees: number, root: number[], which: 'card' | 'one'): number[] {
  const a = (degrees * Math.PI) / 180, dir: [number, number] = [Math.cos(a), Math.sin(a)], edge = { at: 0 };
  const r = receivers(names(), edgeFetch(dir, edge));
  const mid = root[0]! * dir[0] + root[2]! * dir[1];
  return Array.from({ length: 101 }, (_, i) => { edge.at = mid + (i - 50) * 0.01; return r[which](root, UP); });
}
const maxStep = (v: number[]): number => Math.max(...v.slice(1).map((x, i) => Math.abs(x - v[i]!)));
/** Metres of sweep from the last fully lit step to the first fully shadowed one. */
const width = (v: number[]): number => (v.findIndex((x) => x < 1e-9) - v.lastIndexOf(1)) * 0.01;
const ROOTS = [[0.013, 0, -0.007], [1.2345, 0, -3.21], [-7.0175, 0, 4.4]];

describe('a straight shadow edge swept across a card', () => {
  it('along x, z and both diagonals the factor falls from 1 to 0 and no 1 cm step is larger than one tap in five', () => {
    for (const root of ROOTS) for (const deg of [0, 45, 90, 135, 180, 225, 270, 315]) {
      const v = sweep(deg, root, 'card');
      expect(v[0]).toBe(1); expect(v[v.length - 1]).toBe(0);
      v.slice(1).forEach((x, i) => expect(x, `monotonic at ${deg} step ${i}`).toBeLessThanOrEqual(v[i]! + 1e-12));
      expect(maxStep(v), `${deg} deg`).toBeLessThanOrEqual(1 / TAPS + 1e-9);
      expect(width(v), `${deg} deg fade width`).toBeGreaterThanOrEqual(0.35);
    }
  });

  it('at every angle it stays monotonic, and no step takes more than the three taps that share a line', () => {
    let worst = 0;
    for (let deg = 0; deg < 360; deg += 3) {
      const v = sweep(deg, ROOTS[0]!, 'card');
      v.slice(1).forEach((x, i) => expect(x).toBeLessThanOrEqual(v[i]! + 1e-12));
      worst = Math.max(worst, maxStep(v));
    }
    expect(worst).toBeLessThanOrEqual(3 / TAPS + 1e-9);
    expect(width(sweep(27, ROOTS[0]!, 'card'))).toBeGreaterThanOrEqual(0.35);
  });

  it('control: the one-tap receiver goes the whole way within one texel', () => {
    for (const root of ROOTS) for (const deg of [0, 45, 90]) {
      const v = sweep(deg, root, 'one');
      expect(v[0]).toBe(1); expect(v[v.length - 1]).toBe(0);
      expect(width(v), `${deg} deg`).toBeLessThanOrEqual(2 * TEXEL_M + 0.01);
      expect(maxStep(v), `${deg} deg`).toBeGreaterThan(1 / TAPS);
    }
  });
});

describe('the taps lie on the ground', () => {
  // A tilted light matrix whose three map axes mix the world axes, so a wrong offset component cannot hide.
  const TILTED = [0.02, 0, 0.001, 0, 0.004, 0.003, 0.004, 0, 0, 0.018, 0.002, 0, 0.5, 0.5, 0.5, 1];
  /** World offset of each tap from the root's own tap, recovered by inverting the matrix's linear part. */
  function offsets(n: number[], r: number): number[][] {
    const seen: number[][] = [];
    receivers(names(1, TILTED), (_m, c) => { seen.push([...(c as readonly number[])]); return 1; }).card([1, 2, -3], n, r);
    const m = (row: number, col: number): number => TILTED[col * 4 + row]!;
    const det = (a: number[][]): number => a[0]![0]! * (a[1]![1]! * a[2]![2]! - a[1]![2]! * a[2]![1]!) - a[0]![1]! * (a[1]![0]! * a[2]![2]! - a[1]![2]! * a[2]![0]!) + a[0]![2]! * (a[1]![0]! * a[2]![1]! - a[1]![1]! * a[2]![0]!);
    const A = [0, 1, 2].map((row) => [0, 1, 2].map((col) => m(row, col)));
    const solve = (b: number[]): number[] => [0, 1, 2].map((col) => det(A.map((line, row) => line.map((x, k) => (k === col ? b[row]! : x)))) / det(A));
    return seen.map((c) => solve(c.map((v, i) => v - seen[0]![i]!)));
  }

  it('on every slope each offset is in the ground plane, r metres out horizontally, and the four are a square round the root', () => {
    const s = 1 / Math.sqrt(5);
    const want = [[0, 0], [2 * s, s], [-2 * s, -s], [-s, 2 * s], [s, -2 * s]].map(([x, z]) => [x! * R, z! * R]);
    let rose = 0;
    for (const [sx, sz] of [[0, 0], [0.5, 0], [0, -0.8], [0.6, 0.4], [-1.2, 0.9]]) {
      const len = Math.hypot(sx!, 1, sz!), n = [-sx! / len, 1 / len, -sz! / len];
      const o = offsets(n, R);
      expect(o.length).toBe(TAPS);
      o.forEach((d, i) => {
        expect(d[0]! * n[0]! + d[1]! * n[1]! + d[2]! * n[2]!, `off the plane, slope ${sx} ${sz} tap ${i}`).toBeCloseTo(0, 5);
        expect(d[0]!).toBeCloseTo(want[i]![0]!, 5);
        expect(d[2]!).toBeCloseTo(want[i]![1]!, 5);
        if (Math.abs(d[1]!) > 0.05) rose++;
      });
    }
    expect(rose).toBeGreaterThan(8); // the sloped cases really do leave the horizontal
  });
});

describe('the programs', () => {
  const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
  /** `<vertex hash>, <fragment hash>` of every receiver-ON grass program of origin/main 43b6d9c0f, from `grassProgramSources(GRASS_ALL_PROGRAMS, true)`. */
  const GOLDEN_ONE_TAP: Readonly<Record<string, readonly [string, string]>> = {
    grass: ['33b9702051e77e71', 'a8057b10b919564e'],
    grassBlade: ['1b4df5c95001c96e', '22e1b30efe31c8aa'],
    grassCard: ['7398dff42c5b52c4', 'a750ec5bb0c4b990'],
    grassShell: ['f477f9ddb5ca8479', '982edab2a74c346a'],
  };

  it('only the card vertex with the receiver changed: the other three keep their text, and the card is the one-tap card with the footprint average in place of the tap', () => {
    const got = grassProgramSources(GRASS_ALL_PROGRAMS, true);
    expect(got.map((p) => p.name)).toEqual([...GRASS_ALL_PROGRAMS]);
    for (const p of got) { const vertex = preGlowGrass(p.vertex); expect([sha(p.name === 'grassCard' ? preCardShadow(vertex) : vertex), sha(p.fragment)], p.name).toEqual(GOLDEN_ONE_TAP[p.name]); } // the glow edits are undone first
  });

  it('the card with the receiver calls the average once, with half its width plus half the shipped soft edge; nothing else has it', () => {
    for (const receive of [false, true]) for (const p of grassProgramSources(GRASS_ALL_PROGRAMS, receive)) {
      const has = receive && p.name === 'grassCard';
      expect(p.vertex.includes('grassShadowVisCard'), `${p.name} ${receive}`).toBe(has);
      if (has) {
        expect(p.vertex.split('grassShadowVisCard(vec3(').length - 1).toBe(1);
        expect(p.vertex).toContain(`nrm, 0.5 * W + ${GRASS_CARD_SHADOW_PAD_M}));`);
        expect(p.vertex.split('grassShadowVis(vec3(').length - 1).toBe(0);
      }
    }
    expect(GRASS_CARD_SHADOW_PAD_M).toBeCloseTo(SH_SOFT_WIDTHS_M[SH_SOFT_DEFAULT]! / 2, 12);
  });
});
