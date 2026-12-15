import type { In } from './types.js';
import { compose, decompose, identity, invert, lookAt, multiply } from './mat4.js';

/**
 * A three-free 4x4 matrix OBJECT (column-major `elements`, f64), for the call sites and fixtures that hold a matrix and mutate it in place: the same field and method names as three's
 * Matrix4 for the handful of methods those use, each over world-geom's mat4 functions (three r186's arithmetic). Add a method here with three's formula when a caller needs one.
 */
export class Mat4 {
  readonly elements: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  /** Row-major arguments, as three's `set`. */
  set(n11: number, n12: number, n13: number, n14: number, n21: number, n22: number, n23: number, n24: number, n31: number, n32: number, n33: number, n34: number, n41: number, n42: number, n43: number, n44: number): this {
    const te = this.elements;
    te[0] = n11; te[4] = n12; te[8] = n13; te[12] = n14;
    te[1] = n21; te[5] = n22; te[9] = n23; te[13] = n24;
    te[2] = n31; te[6] = n32; te[10] = n33; te[14] = n34;
    te[3] = n41; te[7] = n42; te[11] = n43; te[15] = n44;
    return this;
  }
  identity(): this { identity(this.elements); return this; }
  copy(m: { readonly elements: ArrayLike<number> }): this { for (let i = 0; i < 16; i++) this.elements[i] = m.elements[i]!; return this; }
  clone(): Mat4 { return new Mat4().copy(this); }
  fromArray(a: In, offset = 0): this { for (let i = 0; i < 16; i++) this.elements[i] = a[offset + i]!; return this; }
  toArray(out: number[] = [], offset = 0): number[] { for (let i = 0; i < 16; i++) out[offset + i] = this.elements[i]!; return out; }
  compose(position: { readonly x: number; readonly y: number; readonly z: number }, q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }, scale: { readonly x: number; readonly y: number; readonly z: number }): this {
    compose(this.elements, [position.x, position.y, position.z], [q.x, q.y, q.z, q.w], [scale.x, scale.y, scale.z]);
    return this;
  }
  decompose(position: { x: number; y: number; z: number }, q: { x: number; y: number; z: number; w: number }, scale: { x: number; y: number; z: number }): this {
    const p = [0, 0, 0], r = [0, 0, 0, 1], s = [1, 1, 1];
    decompose(this.elements, p, r, s);
    position.x = p[0]!; position.y = p[1]!; position.z = p[2]!;
    q.x = r[0]!; q.y = r[1]!; q.z = r[2]!; q.w = r[3]!;
    scale.x = s[0]!; scale.y = s[1]!; scale.z = s[2]!;
    return this;
  }
  multiply(m: { readonly elements: ArrayLike<number> }): this { return this.multiplyMatrices(this, m); }
  multiplyMatrices(a: { readonly elements: ArrayLike<number> }, b: { readonly elements: ArrayLike<number> }): this {
    multiply(this.elements, a.elements, b.elements);
    return this;
  }
  invert(): this { invert(this.elements, this.elements.slice()); return this; }
  makeTranslation(x: number, y: number, z: number): this { return this.set(1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z, 0, 0, 0, 1); }
  makeScale(x: number, y: number, z: number): this { return this.set(x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1); }
  makeRotationFromQuaternion(q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): this { return this.compose({ x: 0, y: 0, z: 0 }, q, { x: 1, y: 1, z: 1 }); }
  /** The rotation block only (three's lookAt): the other elements are left alone. */
  lookAt(eye: { readonly x: number; readonly y: number; readonly z: number }, target: { readonly x: number; readonly y: number; readonly z: number }, up: { readonly x: number; readonly y: number; readonly z: number }): this {
    lookAt(this.elements, [eye.x, eye.y, eye.z], [target.x, target.y, target.z], [up.x, up.y, up.z]);
    return this;
  }
}
