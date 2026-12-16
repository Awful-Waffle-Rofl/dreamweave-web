import type { In, Out } from './types.js';

export function add<T extends Out>(out: T, a: In, b: In): T { out[0] = a[0] + b[0]; out[1] = a[1] + b[1]; out[2] = a[2] + b[2]; return out; }
export function sub<T extends Out>(out: T, a: In, b: In): T { out[0] = a[0] - b[0]; out[1] = a[1] - b[1]; out[2] = a[2] - b[2]; return out; }
export function scale<T extends Out>(out: T, a: In, s: number): T { out[0] = a[0] * s; out[1] = a[1] * s; out[2] = a[2] * s; return out; }
export function dot(a: In, b: In): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function cross<T extends Out>(out: T, a: In, b: In): T {
  const ax = a[0], ay = a[1], az = a[2], bx = b[0], by = b[1], bz = b[2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
  return out;
}
export function lengthSq(a: In): number { return a[0] * a[0] + a[1] * a[1] + a[2] * a[2]; }
export function length(a: In): number { return Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]); }
/** Vector3.normalize: a zero vector stays zero (divides by `length || 1`). */
export function normalize<T extends Out>(out: T, a: In): T {
  const l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) || 1;
  out[0] = a[0] / l; out[1] = a[1] / l; out[2] = a[2] / l;
  return out;
}
export function distanceSq(a: In, b: In): number {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}
export function distance(a: In, b: In): number { return Math.sqrt(distanceSq(a, b)); }
/** Vector3.applyMatrix4: a column-major affine/projective transform of a point, with the perspective divide. */
export function applyMatrix4<T extends Out>(out: T, a: In, m: In): T {
  const x = a[0], y = a[1], z = a[2];
  const w = 1 / (m[3] * x + m[7] * y + m[11] * z + m[15]);
  out[0] = (m[0] * x + m[4] * y + m[8] * z + m[12]) * w;
  out[1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) * w;
  out[2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) * w;
  return out;
}
/** Vector3.applyQuaternion (q assumed unit length). */
export function applyQuaternion<T extends Out>(out: T, a: In, q: In): T {
  const vx = a[0], vy = a[1], vz = a[2];
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + qy * tz - qz * ty;
  out[1] = vy + qw * ty + qz * tx - qx * tz;
  out[2] = vz + qw * tz + qx * ty - qy * tx;
  return out;
}
