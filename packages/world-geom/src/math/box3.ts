import type { In, Out } from './types.js';

/** Box3.makeEmpty. */
export function makeEmpty<T extends Out>(out: T): T {
  out[0] = out[1] = out[2] = Infinity;
  out[3] = out[4] = out[5] = -Infinity;
  return out;
}
export function isEmpty(b: In): boolean { return b[3] < b[0] || b[4] < b[1] || b[5] < b[2]; }
/** Box3.expandByPoint. */
export function expandByPoint<T extends Out>(out: T, b: In, p: In): T {
  out[0] = Math.min(b[0], p[0]); out[1] = Math.min(b[1], p[1]); out[2] = Math.min(b[2], p[2]);
  out[3] = Math.max(b[3], p[0]); out[4] = Math.max(b[4], p[1]); out[5] = Math.max(b[5], p[2]);
  return out;
}
/** Box3.setFromPoints over a flat [x, y, z, x, y, z, ...] list (`count` points, default all). */
export function setFromPoints<T extends Out>(out: T, points: In, count: number = Math.floor(points.length / 3)): T {
  makeEmpty(out);
  for (let i = 0; i < count; i++) {
    const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
    if (x < out[0]) out[0] = x; if (y < out[1]) out[1] = y; if (z < out[2]) out[2] = z;
    if (x > out[3]) out[3] = x; if (y > out[4]) out[4] = y; if (z > out[5]) out[5] = z;
  }
  return out;
}
/** Box3.intersectsBox (touching counts). */
export function intersectsBox(a: In, b: In): boolean {
  return !(b[3] < a[0] || b[0] > a[3] || b[4] < a[1] || b[1] > a[4] || b[5] < a[2] || b[2] > a[5]);
}
/** Box3.containsPoint (boundary counts). */
export function containsPoint(b: In, p: In): boolean {
  return !(p[0] < b[0] || p[0] > b[3] || p[1] < b[1] || p[1] > b[4] || p[2] < b[2] || p[2] > b[5]);
}
/** Box3.applyMatrix4: the axis-aligned box of the 8 transformed corners; an empty box stays as it is. `out` may alias `b`. */
export function applyMatrix4<T extends Out>(out: T, b: In, m: In): T {
  if (isEmpty(b)) { if (out !== b) for (let i = 0; i < 6; i++) out[i] = b[i]; return out; }
  const x0 = b[0], y0 = b[1], z0 = b[2], x1 = b[3], y1 = b[4], z1 = b[5];
  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (let i = 0; i < 8; i++) {
    const x = i & 4 ? x1 : x0, y = i & 2 ? y1 : y0, z = i & 1 ? z1 : z0;
    const w = 1 / (m[3] * x + m[7] * y + m[11] * z + m[15]);
    const tx = (m[0] * x + m[4] * y + m[8] * z + m[12]) * w;
    const ty = (m[1] * x + m[5] * y + m[9] * z + m[13]) * w;
    const tz = (m[2] * x + m[6] * y + m[10] * z + m[14]) * w;
    if (tx < mnx) mnx = tx; if (ty < mny) mny = ty; if (tz < mnz) mnz = tz;
    if (tx > mxx) mxx = tx; if (ty > mxy) mxy = ty; if (tz > mxz) mxz = tz;
  }
  out[0] = mnx; out[1] = mny; out[2] = mnz; out[3] = mxx; out[4] = mxy; out[5] = mxz;
  return out;
}
