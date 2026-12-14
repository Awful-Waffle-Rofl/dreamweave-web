/**
 * @ac/world-geom math/ (vec3, quat, mat4, box3, sphere) against three.js on random inputs from a fixed seed, to 1e-9.
 * This test may import three; the module under test must not (verify-world-geom-math-three-free.ts).
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { vec3, quat, mat4, box3, sphere } from '@ac/world-geom/math/index.js';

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
const tv = (a: ArrayLike<number>) => new THREE.Vector3(a[0], a[1], a[2]);
const randQuat = (): number[] => {
  const q = new THREE.Quaternion(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize();
  return [q.x, q.y, q.z, q.w];
};
const tq = (a: ArrayLike<number>) => new THREE.Quaternion(a[0], a[1], a[2], a[3]);
const randMat = (): number[] => new THREE.Matrix4().compose(tv(v3()), tq(randQuat()), new THREE.Vector3(rnd(0.3, 3), rnd(0.3, 3), rnd(0.3, 3))).elements.slice();
const tm = (a: ArrayLike<number>) => new THREE.Matrix4().fromArray(Array.from(a));
const near = (got: { [i: number]: number }, want: ArrayLike<number>) => {
  for (let i = 0; i < want.length; i++) expect(Math.abs(got[i] - want[i])).toBeLessThan(TOL);
};
const each = (fn: () => void) => { for (let i = 0; i < N; i++) fn(); };
const boxArr = (b: THREE.Box3) => [...b.min.toArray(), ...b.max.toArray()];

describe('world-geom math vs three', () => {
  it('vec3 add, sub, scale, dot, cross, length, distance, normalize', () => each(() => {
    const a = v3(), b = v3(), s = rnd();
    near(vec3.add([0, 0, 0], a, b), tv(a).add(tv(b)).toArray());
    near(vec3.sub([0, 0, 0], a, b), tv(a).sub(tv(b)).toArray());
    near(vec3.scale([0, 0, 0], a, s), tv(a).multiplyScalar(s).toArray());
    near(vec3.cross([0, 0, 0], a, b), tv(a).cross(tv(b)).toArray());
    near(vec3.normalize([0, 0, 0], a), tv(a).normalize().toArray());
    expect(Math.abs(vec3.dot(a, b) - tv(a).dot(tv(b)))).toBeLessThan(TOL);
    expect(Math.abs(vec3.length(a) - tv(a).length())).toBeLessThan(TOL);
    expect(Math.abs(vec3.distance(a, b) - tv(a).distanceTo(tv(b)))).toBeLessThan(TOL);
  }));
  it('vec3 normalize of zero stays zero; out may alias the input', () => {
    expect(Array.from(vec3.normalize(new Float64Array(3), [0, 0, 0]))).toEqual([0, 0, 0]);
    const a = [3, 0, 4];
    expect(vec3.normalize(a, a)).toBe(a);
    near(a, [0.6, 0, 0.8]);
  });
  it('vec3 applyMatrix4 (affine and perspective) and applyQuaternion', () => each(() => {
    const a = v3(), m = randMat(), q = randQuat();
    near(vec3.applyMatrix4([0, 0, 0], a, m), tv(a).applyMatrix4(tm(m)).toArray());
    const p = new THREE.Matrix4().makePerspective(-1, 1, 0.6, -0.6, 0.1, 500).elements.slice();
    const f = [a[0], a[1], -Math.abs(a[2]) - 1];
    near(vec3.applyMatrix4([0, 0, 0], f, p), tv(f).applyMatrix4(tm(p)).toArray());
    near(vec3.applyQuaternion([0, 0, 0], a, q), tv(a).applyQuaternion(tq(q)).toArray());
  }));
  it('quat setFromAxisAngle, multiply, slerp, invert', () => each(() => {
    const axis = tv(v3()).normalize(), ang = rnd(-7, 7);
    near(quat.setFromAxisAngle([0, 0, 0, 0], axis.toArray(), ang), new THREE.Quaternion().setFromAxisAngle(axis, ang).toArray());
    const a = randQuat(), b = randQuat(), t = R();
    near(quat.multiply([0, 0, 0, 0], a, b), tq(a).multiply(tq(b)).toArray());
    near(quat.slerp([0, 0, 0, 0], a, b, t), tq(a).slerp(tq(b), t).toArray());
    near(quat.invert([0, 0, 0, 0], a), tq(a).invert().toArray());
  }));
  it('quat slerp of near-identical quaternions takes the lerp branch like three', () => {
    const a = randQuat();
    const b = tq(a).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 1e-4)).toArray();
    near(quat.slerp([0, 0, 0, 0], a, b, 0.37), tq(a).slerp(tq(b), 0.37).toArray());
  });
  it('quat setFromEuler for every order', () => each(() => {
    const x = rnd(-4, 4), y = rnd(-4, 4), z = rnd(-4, 4);
    for (const order of ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'] as const) {
      near(quat.setFromEuler([0, 0, 0, 0], x, y, z, order), new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, order)).toArray());
    }
    near(quat.setFromEuler([0, 0, 0, 0], x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z)).toArray());
  }));
  it('mat4 compose, decompose, multiply, invert', () => each(() => {
    const p = v3(), q = randQuat(), s = [rnd(0.3, 3), rnd(0.3, 3), rnd(0.3, 3)];
    const m = mat4.compose(new Float64Array(16), p, q, s);
    near(m, new THREE.Matrix4().compose(tv(p), tq(q), tv(s)).elements);
    const op = [0, 0, 0], oq = [0, 0, 0, 0], os = [0, 0, 0];
    mat4.decompose(m, op, oq, os);
    const tp = new THREE.Vector3(), tqq = new THREE.Quaternion(), ts = new THREE.Vector3();
    tm(m).decompose(tp, tqq, ts);
    near(op, tp.toArray()); near(oq, tqq.toArray()); near(os, ts.toArray());
    const m2 = randMat();
    near(mat4.multiply(new Float64Array(16), m, m2), tm(m).multiply(tm(m2)).elements);
    const aliased = Float64Array.from(m);
    mat4.multiply(aliased, aliased, m2);
    near(aliased, tm(m).multiply(tm(m2)).elements);
    near(mat4.invert(new Float64Array(16), m), tm(m).invert().elements);
  }));
  it('mat4 decompose of a mirrored (negative determinant) matrix matches three', () => {
    const m = mat4.compose(new Float64Array(16), [1, 2, 3], randQuat(), [-1.5, 2, 0.7]);
    const os = [0, 0, 0], oq = [0, 0, 0, 0];
    mat4.decompose(m, null, oq, os);
    const ts = new THREE.Vector3(), tqq = new THREE.Quaternion();
    tm(m).decompose(new THREE.Vector3(), tqq, ts);
    near(os, ts.toArray());
    near(oq, tqq.toArray());
  });
  it('mat4 makePerspective and lookAt', () => each(() => {
    const n = rnd(0.01, 1), far = rnd(10, 5000), l = rnd(-2, -0.1), r = rnd(0.1, 2), t = rnd(0.1, 2), b = rnd(-2, -0.1);
    near(mat4.makePerspective(new Float64Array(16), l, r, t, b, n, far), new THREE.Matrix4().makePerspective(l, r, t, b, n, far).elements);
    const eye = v3(), target = v3(), up = tv(v3()).normalize().toArray();
    near(mat4.lookAt(mat4.identity(new Float64Array(16)), eye, target, up), new THREE.Matrix4().lookAt(tv(eye), tv(target), tv(up)).elements);
  }));
  it('mat4 lookAt degenerate cases (eye == target, up parallel to the view) match three', () => {
    const cases: number[][][] = [[[1, 2, 3], [1, 2, 3], [0, 1, 0]], [[0, 5, 0], [0, 0, 0], [0, 1, 0]], [[0, 0, 5], [0, 0, 0], [0, 0, 1]]];
    for (const [eye, target, up] of cases) {
      near(mat4.lookAt(mat4.identity(new Float64Array(16)), eye, target, up), new THREE.Matrix4().lookAt(tv(eye), tv(target), tv(up)).elements);
    }
  });
  it('box3 setFromPoints, expandByPoint, intersectsBox, containsPoint, applyMatrix4', () => each(() => {
    const pts = Array.from({ length: 6 }, v3);
    const tb = new THREE.Box3().setFromPoints(pts.map(tv));
    const b = box3.setFromPoints(new Float64Array(6), pts.flat());
    near(b, boxArr(tb));
    const p = v3();
    near(box3.expandByPoint(new Float64Array(6), b, p), boxArr(tb.clone().expandByPoint(tv(p))));
    expect(box3.containsPoint(b, p)).toBe(tb.containsPoint(tv(p)));
    const pts2 = Array.from({ length: 4 }, () => [rnd(-4, 4), rnd(-4, 4), rnd(-4, 4)]);
    const tb2 = new THREE.Box3().setFromPoints(pts2.map(tv));
    expect(box3.intersectsBox(b, box3.setFromPoints(new Float64Array(6), pts2.flat()))).toBe(tb.intersectsBox(tb2));
    const m = randMat();
    near(box3.applyMatrix4(new Float64Array(6), b, m), boxArr(tb.clone().applyMatrix4(tm(m))));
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
    const ts = new THREE.Sphere(tv(c), r);
    const got = sphere.applyMatrix4(new Float64Array(4), [...c, r], m);
    const tr = ts.clone().applyMatrix4(tm(m));
    near(got, [...tr.center.toArray(), tr.radius]);
    const c2 = v3(), r2 = rnd(0.1, 8), p = v3();
    expect(sphere.intersectsSphere([...c, r], [...c2, r2])).toBe(ts.intersectsSphere(new THREE.Sphere(tv(c2), r2)));
    expect(sphere.containsPoint([...c, r], p)).toBe(ts.containsPoint(tv(p)));
  }));

  describe('edge cases vs three', () => {
    it('singular mat4.invert (a zero row) matches three', () => {
      const m = randMat();
      for (let c = 0; c < 4; c++) m[c * 4 + 1] = 0; // zero the y row
      near(mat4.invert(new Float64Array(16), m), tm(m).clone().invert().elements);
    });
    it('quat slerp with b = -a, at t = 0 and at t = 1 matches three', () => each(() => {
      const a = randQuat(), neg = a.map((x) => -x), b = randQuat();
      for (const t of [0, 1, rnd(0, 1)]) {
        near(quat.slerp(new Float64Array(4), a, neg, t), tq(a).slerp(tq(neg), t).toArray());
        near(quat.slerp(new Float64Array(4), a, b, t), tq(a).slerp(tq(b), t).toArray());
      }
    }));
    it('box3 makeEmpty then expandByPoint, and setFromPoints with no points, match three', () => {
      const p = v3();
      near(box3.expandByPoint(new Float64Array(6), box3.makeEmpty(new Float64Array(6)), p), boxArr(new THREE.Box3().makeEmpty().expandByPoint(tv(p))));
      // Infinities: compare exactly (Infinity - Infinity is NaN in near()).
      expect(Array.from(box3.setFromPoints(new Float64Array(6), []))).toEqual(boxArr(new THREE.Box3().setFromPoints([])));
    });
    it('mat4 lookAt into a matrix that already holds a translation writes only the rotation block, like three', () => each(() => {
      const eye = v3(), target = v3(), up = tv(v3()).normalize().toArray(), base = randMat();
      const got = Float64Array.from(base);
      mat4.lookAt(got, eye, target, up);
      near(got, new THREE.Matrix4().fromArray(base).lookAt(tv(eye), tv(target), tv(up)).elements);
    }));
    it('out may alias an input: quat multiply and slerp, vec3 cross and applyMatrix4, box3 / sphere applyMatrix4, mat4 invert', () => each(() => {
      const qa = randQuat(), qb = randQuat(), t = rnd(0, 1);
      let o = Float64Array.from(qa);
      expect(quat.multiply(o, o, qb)).toBe(o);
      near(o, tq(qa).multiply(tq(qb)).toArray());
      o = Float64Array.from(qa);
      quat.slerp(o, o, qb, t);
      near(o, tq(qa).slerp(tq(qb), t).toArray());
      const a = v3(), b = v3(), m = randMat();
      o = Float64Array.from(a);
      vec3.cross(o, o, b);
      near(o, tv(a).cross(tv(b)).toArray());
      o = Float64Array.from(b);
      vec3.cross(o, a, o);
      near(o, tv(a).cross(tv(b)).toArray());
      o = Float64Array.from(a);
      vec3.applyMatrix4(o, o, m);
      near(o, tv(a).applyMatrix4(tm(m)).toArray());
      const bx = Float64Array.from(box3.setFromPoints(new Float64Array(6), [...v3(), ...v3(), ...v3()]));
      const want = boxArr(new THREE.Box3(tv(bx.slice(0, 3)), tv(bx.slice(3, 6))).applyMatrix4(tm(m)));
      box3.applyMatrix4(bx, bx, m);
      near(bx, want);
      const c = v3(), r = rnd(0.1, 6);
      const sp = Float64Array.from([...c, r]);
      const tr = new THREE.Sphere(tv(c), r).applyMatrix4(tm(m));
      sphere.applyMatrix4(sp, sp, m);
      near(sp, [...tr.center.toArray(), tr.radius]);
      const inv = Float64Array.from(m);
      mat4.invert(inv, inv);
      near(inv, tm(m).clone().invert().elements);
    }));
  });
});
