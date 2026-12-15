import type { In } from './types.js';
import { setFromEuler, slerp, type EulerOrder } from './quat.js';

/**
 * A three-free x / y / z vector and x / y / z / w quaternion OBJECT, for the call sites that hold named components and mutate them in place (the camera rig, the camera controller's
 * pose, the sun aim): the same fields and the same method names as three's Vector3 and Quaternion, so a three object satisfies the type structurally (tests and tools that still
 * build one pass it in), and each method does three r186's arithmetic operation for operation, so a swap from the three class is bit for bit. The tuple functions (vec3, quat) stay the
 * convention for anything that holds a Float64Array; this is the object wrapper over them. Only the methods those call sites use are here: add more with three's own formula.
 */
export class Vec3 {
  constructor(public x = 0, public y = 0, public z = 0) {}

  set(x: number, y: number, z: number): this { this.x = x; this.y = y; this.z = z; return this; }
  copy(v: { readonly x: number; readonly y: number; readonly z: number }): this { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone(): Vec3 { return new Vec3(this.x, this.y, this.z); }
  fromArray(a: In, offset = 0): this { this.x = a[offset]!; this.y = a[offset + 1]!; this.z = a[offset + 2]!; return this; }

  add(v: { readonly x: number; readonly y: number; readonly z: number }): this { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  sub(v: { readonly x: number; readonly y: number; readonly z: number }): this { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
  addScaledVector(v: { readonly x: number; readonly y: number; readonly z: number }, s: number): this { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
  multiplyScalar(s: number): this { this.x *= s; this.y *= s; this.z *= s; return this; }
  /** three's applyQuaternion (a unit quaternion): v + 2 * q.xyz x (q.xyz x v + w v), as three expands it. */
  applyQuaternion(q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): this {
    const vx = this.x, vy = this.y, vz = this.z;
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    this.x = vx + qw * tx + qy * tz - qz * ty;
    this.y = vy + qw * ty + qz * tx - qx * tz;
    this.z = vz + qw * tz + qx * ty - qy * tx;
    return this;
  }
  setY(y: number): this { this.y = y; return this; }
  divideScalar(s: number): this { return this.multiplyScalar(1 / s); }
  angleTo(v: { readonly x: number; readonly y: number; readonly z: number }): number {
    const den = Math.sqrt(this.lengthSq() * (v.x * v.x + v.y * v.y + v.z * v.z));
    if (den === 0) return Math.PI / 2;
    return Math.acos(Math.min(1, Math.max(-1, this.dot(v) / den)));
  }
  setScalar(s: number): this { this.x = s; this.y = s; this.z = s; return this; }
  toArray(out: number[] = [], offset = 0): number[] { out[offset] = this.x; out[offset + 1] = this.y; out[offset + 2] = this.z; return out; }
  equals(v: { readonly x: number; readonly y: number; readonly z: number }): boolean { return v.x === this.x && v.y === this.y && v.z === this.z; }
  addVectors(a: { readonly x: number; readonly y: number; readonly z: number }, b: { readonly x: number; readonly y: number; readonly z: number }): this { this.x = a.x + b.x; this.y = a.y + b.y; this.z = a.z + b.z; return this; }
  subVectors(a: { readonly x: number; readonly y: number; readonly z: number }, b: { readonly x: number; readonly y: number; readonly z: number }): this { this.x = a.x - b.x; this.y = a.y - b.y; this.z = a.z - b.z; return this; }
  dot(v: { readonly x: number; readonly y: number; readonly z: number }): number { return this.x * v.x + this.y * v.y + this.z * v.z; }
  cross(v: { readonly x: number; readonly y: number; readonly z: number }): this { return this.crossVectors(this, v); }
  crossVectors(a: { readonly x: number; readonly y: number; readonly z: number }, b: { readonly x: number; readonly y: number; readonly z: number }): this {
    const ax = a.x, ay = a.y, az = a.z, bx = b.x, by = b.y, bz = b.z;
    this.x = ay * bz - az * by; this.y = az * bx - ax * bz; this.z = ax * by - ay * bx; return this;
  }
  /** three's applyMatrix4 (an affine or projective matrix, column-major `e`): the w divide included. */
  applyMatrix4(m: { readonly elements: ArrayLike<number> }): this {
    const x = this.x, y = this.y, z = this.z, e = m.elements;
    const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
    this.x = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
    this.y = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
    this.z = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
    return this;
  }
  /** three's `project(camera)` for a world camera RECORD (`view` and `projection`, column-major; the projection carries the CORE.18 mirror): the point in NDC. */
  project(cam: { readonly view: ArrayLike<number>; readonly projection: ArrayLike<number> }): this {
    return this.applyMatrix4({ elements: cam.view }).applyMatrix4({ elements: cam.projection });
  }
  setFromMatrixPosition(m: { readonly elements: ArrayLike<number> }): this { const e = m.elements; this.x = e[12]; this.y = e[13]; this.z = e[14]; return this; }
  /** three's applyAxisAngle (a unit axis). */
  applyAxisAngle(axis: { readonly x: number; readonly y: number; readonly z: number }, angle: number): this {
    const half = angle / 2, sn = Math.sin(half);
    return this.applyQuaternion({ x: axis.x * sn, y: axis.y * sn, z: axis.z * sn, w: Math.cos(half) });
  }
  negate(): this { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
  /** `this += (v - this) * alpha`. */
  lerp(v: { readonly x: number; readonly y: number; readonly z: number }, alpha: number): this {
    this.x += (v.x - this.x) * alpha; this.y += (v.y - this.y) * alpha; this.z += (v.z - this.z) * alpha; return this;
  }
  /** `this = v1 + (v2 - v1) * alpha`. */
  lerpVectors(v1: { readonly x: number; readonly y: number; readonly z: number }, v2: { readonly x: number; readonly y: number; readonly z: number }, alpha: number): this {
    this.x = v1.x + (v2.x - v1.x) * alpha; this.y = v1.y + (v2.y - v1.y) * alpha; this.z = v1.z + (v2.z - v1.z) * alpha; return this;
  }

  lengthSq(): number { return this.x * this.x + this.y * this.y + this.z * this.z; }
  length(): number { return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z); }
  /** three's normalize: multiply by `1 / (length || 1)` (NOT a divide per component: the last bit differs), so a zero vector stays zero. */
  normalize(): this { return this.multiplyScalar(1 / (this.length() || 1)); }
  distanceToSquared(v: { readonly x: number; readonly y: number; readonly z: number }): number {
    const dx = this.x - v.x, dy = this.y - v.y, dz = this.z - v.z;
    return dx * dx + dy * dy + dz * dz;
  }
  distanceTo(v: { readonly x: number; readonly y: number; readonly z: number }): number { return Math.sqrt(this.distanceToSquared(v)); }
}

const scratchQ = new Float64Array(4);
const scratchA = new Float64Array(4);
const scratchB = new Float64Array(4);

/** A quaternion object (x, y, z, w; unit). `setFromEuler` and `slerp` are world-geom's quat functions (three r186's arithmetic). */
export class Quat {
  constructor(public x = 0, public y = 0, public z = 0, public w = 1) {}

  set(x: number, y: number, z: number, w: number): this { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): this { this.x = q.x; this.y = q.y; this.z = q.z; this.w = q.w; return this; }
  clone(): Quat { return new Quat(this.x, this.y, this.z, this.w); }
  setFromAxisAngle(axis: { readonly x: number; readonly y: number; readonly z: number }, angle: number): this {
    const half = angle / 2, sn = Math.sin(half);
    this.x = axis.x * sn; this.y = axis.y * sn; this.z = axis.z * sn; this.w = Math.cos(half); return this;
  }
  multiply(q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): this { return this.multiplyQuaternions(this, q); }
  multiplyQuaternions(a: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }, b: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): this {
    const qax = a.x, qay = a.y, qaz = a.z, qaw = a.w, qbx = b.x, qby = b.y, qbz = b.z, qbw = b.w;
    this.x = qax * qbw + qaw * qbx + qay * qbz - qaz * qby;
    this.y = qay * qbw + qaw * qby + qaz * qbx - qax * qbz;
    this.z = qaz * qbw + qaw * qbz + qax * qby - qay * qbx;
    this.w = qaw * qbw - qax * qbx - qay * qby - qaz * qbz;
    return this;
  }
  dot(q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): number { return this.x * q.x + this.y * q.y + this.z * q.z + this.w * q.w; }
  angleTo(q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): number {
    const d = Math.abs(Math.min(1, Math.max(-1, this.x * q.x + this.y * q.y + this.z * q.z + this.w * q.w)));
    return 2 * Math.acos(d);
  }
  invert(): this { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
  toArray(out: number[] = [], offset = 0): number[] { out[offset] = this.x; out[offset + 1] = this.y; out[offset + 2] = this.z; out[offset + 3] = this.w; return out; }

  /** Euler angles in radians in `order` (three's Quaternion.setFromEuler of an Euler set the same way). */
  setFromEuler(x: number, y: number, z: number, order: EulerOrder = 'XYZ'): this {
    setFromEuler(scratchQ, x, y, z, order);
    this.x = scratchQ[0]!; this.y = scratchQ[1]!; this.z = scratchQ[2]!; this.w = scratchQ[3]!;
    return this;
  }

  /** Spherical interpolation toward `qb` by `t` (in place). */
  slerp(qb: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }, t: number): this {
    scratchA[0] = this.x; scratchA[1] = this.y; scratchA[2] = this.z; scratchA[3] = this.w;
    scratchB[0] = qb.x; scratchB[1] = qb.y; scratchB[2] = qb.z; scratchB[3] = qb.w;
    slerp(scratchQ, scratchA, scratchB, t);
    this.x = scratchQ[0]!; this.y = scratchQ[1]!; this.z = scratchQ[2]!; this.w = scratchQ[3]!;
    return this;
  }
}
