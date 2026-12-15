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
