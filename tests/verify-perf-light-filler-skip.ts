/**
 * The filler skip (perf-lab gap 6, follow-up to the lights.total8 bound): DatLightBudget pads the point-light total to one constant with zero-intensity black
 * "filler" lights, and the per-vertex light loop used to evaluate every one of them in full. They now carry distance 0 and the retail light term rejects a
 * light whose distance is <= 0 on its first line. The OUTPUT must not change, for any light and for every point-light rule, so this runs the shipped GLSL numerically
 * (the GLSL-subset evaluator) against the same function with the guard line removed (the pre-skip code), over a grid of lights, points and normals.
 */
import { describe, it, expect } from 'vitest';
import {
  GLSL_AC_POINT_LIGHT_FN, ENVCELL_DEFINE, POINT_1999_DEFINE, patchLambertVertex,
} from '../packages/renderer/src/models/RetailLighting.js';
import { SMOOTH_POOL_FN, pxPoolLight, type PxPoolLight } from '../packages/renderer/src/dreamweave/gfx/smooth/index.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import * as THREE from 'three';

const GUARD = /^\s*if \( light\.distance <= 0\.0 \) return vec3\( 0\.0 \);\s*$/m;

/** Resolve `#ifdef NAME` / `#else` / `#endif` against a set of defined names (the only directives acPointLight uses). */
function resolve(src: string, defined: ReadonlySet<string>): string {
  const out: string[] = [];
  const stack: Array<{ cond: boolean; taken: boolean }> = [];
  const live = (): boolean => stack.every((f) => f.cond);
  for (const raw of src.split('\n')) {
    const t = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#ifdef\s+(\w+)/))) { const c = live() && defined.has(m[1]); stack.push({ cond: c, taken: c }); }
    else if (/^#else\b/.test(t)) { const f = stack.at(-1)!; f.cond = !f.taken; f.taken = true; }
    else if (/^#endif\b/.test(t)) stack.pop();
    else if (live()) out.push(raw);
  }
  return out.join('\n');
}

const VARIANTS: ReadonlyArray<{ name: string; defined: ReadonlySet<string> }> = [
  { name: 'object (3.x Lambert D3D term)', defined: new Set() },
  { name: 'envcell (static torch branch)', defined: new Set([ENVCELL_DEFINE]) },
  { name: '1999 rule', defined: new Set([POINT_1999_DEFINE]) },
];

interface L { position: number[]; color: number[]; distance: number; decay: number }
const filler = (distance: number): L => ({ position: [0, 0, 0], color: [0, 0, 0], distance, decay: 1 });
const lights: Array<{ tag: string; l: L }> = [
  { tag: 'filler (shipped, distance 0)', l: filler(0) },
  { tag: 'filler (pre-skip, distance 1)', l: filler(1) },
  { tag: 'zero-range real light', l: { position: [0.5, 0.2, 0], color: [0.9, 0.7, 0.4], distance: 0, decay: 1 } },
  { tag: 'zero-range static light', l: { position: [0.5, 0.2, 0], color: [0.9, 0.7, 0.4], distance: 0, decay: -80 } },
  { tag: 'dynamic light', l: { position: [0.5, 0.2, 0], color: [0.9, 0.7, 0.4], distance: 7, decay: 1 } },
  { tag: 'short static light', l: { position: [0.5, 0.2, 0], color: [0.9, 0.7, 0.4], distance: 4, decay: -80 } },
  { tag: 'long static light', l: { position: [-1, 1, 0.3], color: [0.5, 0.6, 0.9], distance: 12, decay: -40 } },
];
const dirs: number[][] = [[0, 1, 0], [0.6, 0.8, 0], [1, 0, 0], [0.6, -0.8, 0], [0, 0, 1], [-1, 0, 0]];
const points: number[][] = [[0, 0, 0], [1e-5, 0, 0], [0.3, 0, 0], [1, 0, 0], [-2.5, 1, 0], [3, 3, 0], [-6, 0, 2], [10, 0, 0], [30, 5, 0]];

describe('filler skip: the retail point-light term is output-identical with the early-out', () => {
  for (const v of VARIANTS) {
    const shipped = resolve(GLSL_AC_POINT_LIGHT_FN, v.defined);
    const preSkip = shipped.replace(GUARD, '');
    it(`${v.name}: the early-out is present in the shipped term and absent from the pre-skip reference`, () => {
      expect(GUARD.test(shipped)).toBe(true);
      expect(GUARD.test(preSkip)).toBe(false);
      expect(preSkip.length).toBeLessThan(shipped.length);
    });
    it(`${v.name}: new == pre-skip for every light, point and normal; a filler and a zero-range light give exactly 0`, () => {
      const fNew = glslFunction(shipped), fOld = glslFunction(preSkip);
      let checked = 0, nonZero = 0;
      for (const { tag, l } of lights) for (const p of points) for (const n of dirs) {
        const a = fNew(l as unknown as GVal, p, n) as number[];
        const b = fOld(l as unknown as GVal, p, n) as number[];
        expect([tag, p, n, a]).toEqual([tag, p, n, b]);
        if (l.distance <= 0 || (l.color[0] === 0 && l.color[1] === 0 && l.color[2] === 0)) expect(a).toEqual([0, 0, 0]);
        checked++; if (a[0] > 0) nonZero++;
      }
      expect(checked).toBe(lights.length * points.length * dirs.length);
      expect(nonZero).toBeGreaterThan(20); // the grid reaches real contributions, so equality is not vacuous
    });
  }
});

describe('filler skip: the soft pool term (High, envcell) is output-identical with the early-out, and its TS reference matches', () => {
  const guard = /^\s*if \( light\.distance <= 0\.0 \) return vec3\( 0\.0 \);\s*$/m;
  const fn = (src: string): string => src.split('\n').slice(0, src.split('\n').findIndex((l, i) => i > 0 && /^\t}\s*$/.test(l)) + 1).join('\n');
  const body = fn(SMOOTH_POOL_FN);
  it('the shipped body carries the guard; with it removed it is the pre-skip body', () => {
    expect(guard.test(body)).toBe(true);
  });
  it('new == pre-skip == pxPoolLight over fillers, a zero-range light and real lights', () => {
    const fNew = glslFunction(body), fOld = glslFunction(body.replace(guard, ''));
    const pxl: Array<{ tag: string; l: PxPoolLight }> = [
      { tag: 'filler', l: { position: [0, 0, 0], color: [0, 0, 0], distance: 0, decay: 1 } },
      { tag: 'zero-range', l: { position: [0, 0, 0], color: [0.9, 0.7, 0.4], distance: 0, decay: 1 } },
      { tag: 'zero-range static', l: { position: [0, 0, 0], color: [0.9, 0.7, 0.4], distance: 0, decay: -80 } },
      { tag: 'dynamic', l: { position: [0, 0, 0], color: [0.9, 0.7, 0.4], distance: 7, decay: 1 } },
      { tag: 'static', l: { position: [0, 0, 0], color: [0.9, 0.7, 0.4], distance: 5, decay: -80 } },
    ];
    let nonZero = 0;
    for (const { tag, l } of pxl) for (const dist of [1e-5, 0.5, 1, 2.5, 4, 6, 9]) for (const n of dirs) for (const r99 of [0, 1]) {
      const p = [-dist, 0, 0];
      const a = fNew(l as unknown as GVal, p, n, r99) as number[];
      const b = fOld(l as unknown as GVal, p, n, r99) as number[];
      expect([tag, dist, n, r99, a]).toEqual([tag, dist, n, r99, b]);
      const ts = pxPoolLight(l, p as [number, number, number], n as [number, number, number], r99 === 1);
      for (let c = 0; c < 3; c++) expect([tag, dist, n, r99, c, a[c]]).toEqual([tag, dist, n, r99, c, expect.closeTo(ts[c], 9)]);
      if (a[0] > 0) nonZero++;
    }
    expect(nonZero).toBeGreaterThan(10);
  });
});

describe('filler skip: the cellobject sphere test rejects a zero-range light before its sphere maths', () => {
  const vsrc = THREE.ShaderLib.lambert.vertexShader;
  it('cellobject vertex shader: acPartLit returns false first for a light with distance <= 0, then the unchanged tests follow', () => {
    const v = patchLambertVertex(vsrc, 'cellobject');
    const i = v.indexOf('bool acPartLit(');
    expect(i).toBeGreaterThan(0);
    const g = v.indexOf('if ( light.distance <= 0.0 ) return false;', i);
    const r = v.indexOf('if ( r < 0.0 ) return true;', i);
    expect(g).toBeGreaterThan(i);
    expect(g).toBeLessThan(r);
  });
});
