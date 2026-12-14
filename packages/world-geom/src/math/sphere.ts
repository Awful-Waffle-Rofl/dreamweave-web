import type { In, Out } from './types.js';

/** Sphere.applyMatrix4: the center transformed as a point, the radius scaled by the matrix's largest axis scale. `out` may alias `s`. */
export function applyMatrix4<T extends Out>(out: T, s: In, m: In): T {
  const x = s[0], y = s[1], z = s[2], r = s[3];
  const w = 1 / (m[3] * x + m[7] * y + m[11] * z + m[15]);
  out[0] = (m[0] * x + m[4] * y + m[8] * z + m[12]) * w;
  out[1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) * w;
  out[2] = (m[2] * x + m[6] * y + m[10] * z + m[14]) * w;
  const sx = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
  const sy = m[4] * m[4] + m[5] * m[5] + m[6] * m[6];
  const sz = m[8] * m[8] + m[9] * m[9] + m[10] * m[10];
  out[3] = r * Math.sqrt(Math.max(sx, sy, sz));
  return out;
}
/** Sphere.intersectsSphere (touching counts). */
export function intersectsSphere(a: In, b: In): boolean {
  const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  const rs = a[3] + b[3];
  return dx * dx + dy * dy + dz * dz <= rs * rs;
}
/** Sphere.containsPoint (surface counts). */
export function containsPoint(s: In, p: In): boolean {
  const dx = s[0] - p[0], dy = s[1] - p[1], dz = s[2] - p[2];
  return dx * dx + dy * dy + dz * dz <= s[3] * s[3];
}
