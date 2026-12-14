import { invert4Into } from '../cameraMatrices.js';
import type { In, Out } from './types.js';

export function identity<T extends Out>(out: T): T {
  for (let i = 0; i < 16; i++) out[i] = 0;
  out[0] = 1; out[5] = 1; out[10] = 1; out[15] = 1;
  return out;
}
/** Matrix4.compose: position, quaternion (x, y, z, w), scale. */
export function compose<T extends Out>(out: T, position: In, q: In, scl: In): T {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = scl[0], sy = scl[1], sz = scl[2];
  out[0] = (1 - (yy + zz)) * sx; out[1] = (xy + wz) * sx; out[2] = (xz - wy) * sx; out[3] = 0;
  out[4] = (xy - wz) * sy; out[5] = (1 - (xx + zz)) * sy; out[6] = (yz + wx) * sy; out[7] = 0;
  out[8] = (xz + wy) * sz; out[9] = (yz - wx) * sz; out[10] = (1 - (xx + yy)) * sz; out[11] = 0;
  out[12] = position[0]; out[13] = position[1]; out[14] = position[2]; out[15] = 1;
  return out;
}
/** Matrix4.decompose of an affine matrix into position, quaternion and scale (any of the three outs may be null to skip it). */
export function decompose(m: In, outPosition: Out | null, outQuat: Out | null, outScale: Out | null): void {
  let sx = Math.sqrt(m[0] * m[0] + m[1] * m[1] + m[2] * m[2]);
  const sy = Math.sqrt(m[4] * m[4] + m[5] * m[5] + m[6] * m[6]);
  const sz = Math.sqrt(m[8] * m[8] + m[9] * m[9] + m[10] * m[10]);
  const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) sx = -sx;
  if (outPosition) { outPosition[0] = m[12]; outPosition[1] = m[13]; outPosition[2] = m[14]; }
  if (outScale) { outScale[0] = sx; outScale[1] = sy; outScale[2] = sz; }
  if (!outQuat) return;
  const isx = 1 / sx, isy = 1 / sy, isz = 1 / sz;
  const m11 = m[0] * isx, m21 = m[1] * isx, m31 = m[2] * isx;
  const m12 = m[4] * isy, m22 = m[5] * isy, m32 = m[6] * isy;
  const m13 = m[8] * isz, m23 = m[9] * isz, m33 = m[10] * isz;
  // Quaternion.setFromRotationMatrix.
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    outQuat[3] = 0.25 / s; outQuat[0] = (m32 - m23) * s; outQuat[1] = (m13 - m31) * s; outQuat[2] = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    outQuat[3] = (m32 - m23) / s; outQuat[0] = 0.25 * s; outQuat[1] = (m12 + m21) / s; outQuat[2] = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    outQuat[3] = (m13 - m31) / s; outQuat[0] = (m12 + m21) / s; outQuat[1] = 0.25 * s; outQuat[2] = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    outQuat[3] = (m21 - m12) / s; outQuat[0] = (m13 + m31) / s; outQuat[1] = (m23 + m32) / s; outQuat[2] = 0.25 * s;
  }
}
/** out = a * b (column-major, Matrix4.multiplyMatrices). `out` may alias a or b. */
export function multiply<T extends Out>(out: T, a: In, b: In): T {
  const a11 = a[0], a12 = a[4], a13 = a[8], a14 = a[12];
  const a21 = a[1], a22 = a[5], a23 = a[9], a24 = a[13];
  const a31 = a[2], a32 = a[6], a33 = a[10], a34 = a[14];
  const a41 = a[3], a42 = a[7], a43 = a[11], a44 = a[15];
  const b11 = b[0], b12 = b[4], b13 = b[8], b14 = b[12];
  const b21 = b[1], b22 = b[5], b23 = b[9], b24 = b[13];
  const b31 = b[2], b32 = b[6], b33 = b[10], b34 = b[14];
  const b41 = b[3], b42 = b[7], b43 = b[11], b44 = b[15];
  out[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
  out[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
  out[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
  out[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;
  out[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
  out[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
  out[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
  out[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;
  out[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
  out[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
  out[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
  out[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;
  out[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
  out[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
  out[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
  out[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
  return out;
}
/** Matrix4.invert (reuses cameraMatrices' invert4Into): all zeros for a singular matrix. `out` may alias `m`. */
export function invert<T extends Out>(out: T, m: In): T { return invert4Into(out, m); }
/** Matrix4.makePerspective, WebGL depth range, no reversed depth. */
export function makePerspective<T extends Out>(out: T, left: number, right: number, top: number, bottom: number, near: number, far: number): T {
  const x = 2 * near / (right - left);
  const y = 2 * near / (top - bottom);
  const a = (right + left) / (right - left);
  const b = (top + bottom) / (top - bottom);
  const c = -(far + near) / (far - near);
  const d = (-2 * far * near) / (far - near);
  out[0] = x; out[4] = 0; out[8] = a; out[12] = 0;
  out[1] = 0; out[5] = y; out[9] = b; out[13] = 0;
  out[2] = 0; out[6] = 0; out[10] = c; out[14] = d;
  out[3] = 0; out[7] = 0; out[11] = -1; out[15] = 0;
  return out;
}
/**
 * Matrix4.lookAt: the ROTATION block of `out` (elements 0-2, 4-6, 8-10) is the basis looking from `eye` toward `target`
 * with `up`. Like three it leaves the other elements alone (translation, bottom row): start from identity() or a prior matrix.
 */
export function lookAt<T extends Out>(out: T, eye: In, target: In, up: In): T {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  if (zx * zx + zy * zy + zz * zz === 0) zz = 1;
  let l = Math.sqrt(zx * zx + zy * zy + zz * zz) || 1;
  zx /= l; zy /= l; zz /= l;
  const ux = up[0], uy = up[1], uz = up[2];
  let xx = uy * zz - uz * zy, xy = uz * zx - ux * zz, xz = ux * zy - uy * zx;
  if (xx * xx + xy * xy + xz * xz === 0) {
    if (Math.abs(uz) === 1) zx += 0.0001; else zz += 0.0001;
    l = Math.sqrt(zx * zx + zy * zy + zz * zz) || 1;
    zx /= l; zy /= l; zz /= l;
    xx = uy * zz - uz * zy; xy = uz * zx - ux * zz; xz = ux * zy - uy * zx;
  }
  l = Math.sqrt(xx * xx + xy * xy + xz * xz) || 1;
  xx /= l; xy /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  out[0] = xx; out[4] = yx; out[8] = zx;
  out[1] = xy; out[5] = yy; out[9] = zy;
  out[2] = xz; out[6] = yz; out[10] = zz;
  return out;
}
