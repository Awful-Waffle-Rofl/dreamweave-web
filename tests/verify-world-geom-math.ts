/**
 * @ac/world-geom math/ (vec3, quat, mat4, box3, sphere) against golden values recorded from three.js on random inputs from a fixed
 * seed, to 1e-9. The values in tests/fixtures/world-geom-math-oracle.json are the outputs three.js (the oracle, before the three
 * cutover) gave for exactly the inputs this file generates, consumed in call order; the file itself no longer imports three.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vec3, quat, mat4, box3, sphere } from '@ac/world-geom/math/index.js';

const GOLDEN: unknown[] = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/world-geom-math-oracle.json'), 'utf8'));
let cursor = 0;
const dec = (v: unknown): unknown => (typeof v === 'string' ? Number(v) : Array.isArray(v) ? v.map(dec) : v);
/** The next recorded oracle value. */
const W = (): any => dec(GOLDEN[cursor++]);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const N = 200;
const TOL = 1e-9;
const R = rng(0xace1);
const rnd = (lo = -10, hi = 10) => lo + (hi - lo) * R();
const v3 = (): number[] => [rnd(), rnd(), rnd()];
const unitV = (a: number[]): number[] => { const k = 1 / Math.hypot(a[0], a[1], a[2]); return [a[0] * k, a[1] * k, a[2] * k]; };
const randQuat = (): number[] => {
  const q = [rnd(-1, 1), rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)];
  const k = 1 / Math.hypot(q[0], q[1], q[2], q[3]);
  return [q[0] * k, q[1] * k, q[2] * k, q[3] * k];
};
const randMat = (): number[] => Array.from(mat4.compose(new Float64Array(16), v3(), randQuat(), [rnd(0.3, 3), rnd(0.3, 3), rnd(0.3, 3)]));
const near = (got: { [i: number]: number }, want: ArrayLike<number>) => {
  for (let i = 0; i < want.length; i++) expect(Math.abs(got[i] - want[i])).toBeLessThan(TOL);
};
const each = (fn: () => void) => { for (let i = 0; i < N; i++) fn(); };

describe('world-geom math vs three (recorded)', () => {
  it('vec3 add, sub, scale, dot, cross, length, distance, normalize', () => each(() => {
    const a = v3(), b = v3(), s = rnd();
    near(vec3.add([0, 0, 0], a, b), W());
    near(vec3.sub([0, 0, 0], a, b), W());
    near(vec3.scale([0, 0, 0], a, s), W());
    near(vec3.cross([0, 0, 0], a, b), W());
    near(vec3.normalize([0, 0, 0], a), W());
    expect(Math.abs(vec3.dot(a, b) - W())).toBeLessThan(TOL);
    expect(Math.abs(vec3.length(a) - W())).toBeLessThan(TOL);
    expect(Math.abs(vec3.distance(a, b) - W())).toBeLessThan(TOL);
  }));
  it('vec3 normalize of zero stays zero; out may alias the input', () => {
    expect(Array.from(vec3.normalize(new Float64Array(3), [0, 0, 0]))).toEqual([0, 0, 0]);
    const a = [3, 0, 4];
    expect(vec3.normalize(a, a)).toBe(a);
    near(a, [0.6, 0, 0.8]);
  });
  it('vec3 applyMatrix4 (affine and perspective) and applyQuaternion', () => each(() => {
    const a = v3(), m = randMat(), q = randQuat();
    near(vec3.applyMatrix4([0, 0, 0], a, m), W());
    const p = mat4.makePerspective(new Float64Array(16), -1, 1, 0.6, -0.6, 0.1, 500);
    const f = [a[0], a[1], -Math.abs(a[2]) - 1];
    near(vec3.applyMatrix4([0, 0, 0], f, p), W());
    near(vec3.applyQuaternion([0, 0, 0], a, q), W());
  }));
  it('quat setFromAxisAngle, multiply, slerp, invert', () => each(() => {
    const axis = unitV(v3()), ang = rnd(-7, 7);
    near(quat.setFromAxisAngle([0, 0, 0, 0], axis, ang), W());
    const a = randQuat(), b = randQuat(), t = R();
    near(quat.multiply([0, 0, 0, 0], a, b), W());
    near(quat.slerp([0, 0, 0, 0], a, b, t), W());
    near(quat.invert([0, 0, 0, 0], a), W());
  }));
  it('quat slerp of near-identical quaternions takes the lerp branch like three', () => {
    const a = randQuat();
    const b = Array.from(quat.multiply([0, 0, 0, 0], a, quat.setFromAxisAngle([0, 0, 0, 0], [0, 1, 0], 1e-4)));
    near(quat.slerp([0, 0, 0, 0], a, b, 0.37), W());
  });
  it('quat setFromEuler for every order', () => each(() => {
    const x = rnd(-4, 4), y = rnd(-4, 4), z = rnd(-4, 4);
    for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
      near(quat.setFromEuler([0, 0, 0, 0], x, y, z, order), W());
    }
    near(quat.setFromEuler([0, 0, 0, 0], x, y, z), W());
  }));
  it('mat4 compose, decompose, multiply, invert', () => each(() => {
    const p = v3(), q = randQuat(), s = [rnd(0.3, 3), rnd(0.3, 3), rnd(0.3, 3)];
    const m = mat4.compose(new Float64Array(16), p, q, s);
    near(m, W());
    const op = [0, 0, 0], oq = [0, 0, 0, 0], os = [0, 0, 0];
    mat4.decompose(m, op, oq, os);
    near(op, W()); near(oq, W()); near(os, W());
    const m2 = randMat();
    near(mat4.multiply(new Float64Array(16), m, m2), W());
    const aliased = Float64Array.from(m);
    mat4.multiply(aliased, aliased, m2);
    near(aliased, W());
    near(mat4.invert(new Float64Array(16), m), W());
  }));
  it('mat4 decompose of a mirrored (negative determinant) matrix matches three', () => {
    const m = mat4.compose(new Float64Array(16), [1, 2, 3], randQuat(), [-1.5, 2, 0.7]);
    const os = [0, 0, 0], oq = [0, 0, 0, 0];
    mat4.decompose(m, null, oq, os);
    near(os, W());
    near(oq, W());
  });
  it('mat4 makePerspective and lookAt', () => each(() => {
    const n = rnd(0.01, 1), far = rnd(10, 5000), l = rnd(-2, -0.1), r = rnd(0.1, 2), t = rnd(0.1, 2), b = rnd(-2, -0.1);
    near(mat4.makePerspective(new Float64Array(16), l, r, t, b, n, far), W());
    const eye = v3(), target = v3(), up = unitV(v3());
    near(mat4.lookAt(mat4.identity(new Float64Array(16)), eye, target, up), W());
  }));
  it('mat4 lookAt degenerate cases (eye == target, up parallel to the view) match three', () => {
    const cases: number[][][] = [[[1, 2, 3], [1, 2, 3], [0, 1, 0]], [[0, 5, 0], [0, 0, 0], [0, 1, 0]], [[0, 0, 5], [0, 0, 0], [0, 0, 1]]];
    for (const [eye, target, up] of cases) {
      near(mat4.lookAt(mat4.identity(new Float64Array(16)), eye, target, up), W());
    }
  });
  it('box3 setFromPoints, expandByPoint, intersectsBox, containsPoint, applyMatrix4', () => each(() => {
    const pts = Array.from({ length: 6 }, v3);
    const b = box3.setFromPoints(new Float64Array(6), pts.flat());
    near(b, W());
    const p = v3();
    near(box3.expandByPoint(new Float64Array(6), b, p), W());
    expect(box3.containsPoint(b, p)).toBe(W());
    const pts2 = Array.from({ length: 4 }, () => [rnd(-4, 4), rnd(-4, 4), rnd(-4, 4)]);
    expect(box3.intersectsBox(b, box3.setFromPoints(new Float64Array(6), pts2.flat()))).toBe(W());
    const m = randMat();
    near(box3.applyMatrix4(new Float64Array(6), b, m), W());
  }));
  it('box3 touching boxes intersect; an empty box transforms to itself', () => {
    expect(box3.intersectsBox([0, 0, 0, 1, 1, 1], [1, 0, 0, 2, 1, 1])).toBe(true);
    expect(box3.intersectsBox([0, 0, 0, 1, 1, 1], [1.0001, 0, 0, 2, 1, 1])).toBe(false);
    const e = box3.makeEmpty(new Float64Array(6));
    expect(box3.isEmpty(e)).toBe(true);
    expect(Array.from(box3.applyMatrix4(new Float64Array(6), e, randMat()))).toEqual(Array.from(e));
  });
  it('sphere applyMatrix4, intersectsSphere, containsPoint', () => each(() => {
    const c = v3(), r = rnd(0.1, 6), m = randMat();
    const got = sphere.applyMatrix4(new Float64Array(4), [...c, r], m);
    near(got, W());
    const c2 = v3(), r2 = rnd(0.1, 8), p = v3();
    expect(sphere.intersectsSphere([...c, r], [...c2, r2])).toBe(W());
    expect(sphere.containsPoint([...c, r], p)).toBe(W());
  }));

  describe('edge cases vs three', () => {
    it('singular mat4.invert (a zero row) matches three', () => {
      const m = randMat();
      for (let c = 0; c < 4; c++) m[c * 4 + 1] = 0; // zero the y row
      near(mat4.invert(new Float64Array(16), m), W());
    });
    it('quat slerp with b = -a, at t = 0 and at t = 1 matches three', () => each(() => {
      const a = randQuat(), neg = a.map((x) => -x), b = randQuat();
      for (const t of [0, 1, rnd(0, 1)]) {
        near(quat.slerp(new Float64Array(4), a, neg, t), W());
        near(quat.slerp(new Float64Array(4), a, b, t), W());
      }
    }));
    it('box3 makeEmpty then expandByPoint, and setFromPoints with no points, match three', () => {
      const p = v3();
      near(box3.expandByPoint(new Float64Array(6), box3.makeEmpty(new Float64Array(6)), p), W());
      // Infinities: compare exactly (Infinity - Infinity is NaN in near()).
      expect(Array.from(box3.setFromPoints(new Float64Array(6), []))).toEqual(W());
    });
    it('mat4 lookAt into a matrix that already holds a translation writes only the rotation block, like three', () => each(() => {
      const eye = v3(), target = v3(), up = unitV(v3()), base = randMat();
      const got = Float64Array.from(base);
      mat4.lookAt(got, eye, target, up);
      near(got, W());
    }));
    it('out may alias an input: quat multiply and slerp, vec3 cross and applyMatrix4, box3 / sphere applyMatrix4, mat4 invert', () => each(() => {
      const qa = randQuat(), qb = randQuat(), t = rnd(0, 1);
      let o = Float64Array.from(qa);
      expect(quat.multiply(o, o, qb)).toBe(o);
      near(o, W());
      o = Float64Array.from(qa);
      quat.slerp(o, o, qb, t);
      near(o, W());
      const a = v3(), b = v3(), m = randMat();
      o = Float64Array.from(a);
      vec3.cross(o, o, b);
      near(o, W());
      o = Float64Array.from(b);
      vec3.cross(o, a, o);
      near(o, W());
      o = Float64Array.from(a);
      vec3.applyMatrix4(o, o, m);
      near(o, W());
      const bx = Float64Array.from(box3.setFromPoints(new Float64Array(6), [...v3(), ...v3(), ...v3()]));
      const want = W();
      box3.applyMatrix4(bx, bx, m);
      near(bx, want);
      const c = v3(), r = rnd(0.1, 6);
      const sp = Float64Array.from([...c, r]);
      sphere.applyMatrix4(sp, sp, m);
      near(sp, W());
      const inv = Float64Array.from(m);
      mat4.invert(inv, inv);
      near(inv, W());
    }));
  });
  it('consumed every recorded oracle value', () => { expect(cursor).toBe(GOLDEN.length); });
});
