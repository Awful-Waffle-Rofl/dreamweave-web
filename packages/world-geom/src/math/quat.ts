import type { In, Out } from './types.js';

export type EulerOrder = 'XYZ' | 'YXZ' | 'ZXY' | 'ZYX' | 'YZX' | 'XZY';

export function identity<T extends Out>(out: T): T { out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1; return out; }
/** Quaternion.setFromAxisAngle (axis assumed normalized). */
export function setFromAxisAngle<T extends Out>(out: T, axis: In, angle: number): T {
  const half = angle / 2, s = Math.sin(half);
  out[0] = axis[0] * s; out[1] = axis[1] * s; out[2] = axis[2] * s; out[3] = Math.cos(half);
  return out;
}
/** Quaternion.multiplyQuaternions: out = a * b. */
export function multiply<T extends Out>(out: T, a: In, b: In): T {
  const qax = a[0], qay = a[1], qaz = a[2], qaw = a[3];
  const qbx = b[0], qby = b[1], qbz = b[2], qbw = b[3];
  out[0] = qax * qbw + qaw * qbx + qay * qbz - qaz * qby;
  out[1] = qay * qbw + qaw * qby + qaz * qbx - qax * qbz;
  out[2] = qaz * qbw + qaw * qbz + qax * qby - qay * qbx;
  out[3] = qaw * qbw - qax * qbx - qay * qby - qaz * qbz;
  return out;
}
/** Quaternion.slerp as in three r186 (acos form, lerp + normalize below dot 0.9995): out = slerp(a, b, t). */
export function slerp<T extends Out>(out: T, a: In, b: In, t: number): T {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  let x = b[0], y = b[1], z = b[2], w = b[3];
  let d = ax * x + ay * y + az * z + aw * w;
  if (d < 0) { x = -x; y = -y; z = -z; w = -w; d = -d; }
  let s = 1 - t;
  if (d < 0.9995) {
    const theta = Math.acos(d);
    const sin = Math.sin(theta);
    s = Math.sin(s * theta) / sin;
    t = Math.sin(t * theta) / sin;
    out[0] = ax * s + x * t; out[1] = ay * s + y * t; out[2] = az * s + z * t; out[3] = aw * s + w * t;
  } else {
    const ox = ax * s + x * t, oy = ay * s + y * t, oz = az * s + z * t, ow = aw * s + w * t;
    const l = Math.sqrt(ox * ox + oy * oy + oz * oz + ow * ow);
    if (l === 0) { out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1; } else { const il = 1 / l; out[0] = ox * il; out[1] = oy * il; out[2] = oz * il; out[3] = ow * il; } // Quaternion.normalize multiplies by 1 / length (a divide per component differs in the last bit)
  }
  return out;
}
/** Quaternion.setFromEuler (radians); `order` defaults to three's 'XYZ'. */
export function setFromEuler<T extends Out>(out: T, x: number, y: number, z: number, order: EulerOrder = 'XYZ'): T {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  switch (order) {
    case 'XYZ':
      out[0] = s1 * c2 * c3 + c1 * s2 * s3; out[1] = c1 * s2 * c3 - s1 * c2 * s3; out[2] = c1 * c2 * s3 + s1 * s2 * c3; out[3] = c1 * c2 * c3 - s1 * s2 * s3; break;
    case 'YXZ':
      out[0] = s1 * c2 * c3 + c1 * s2 * s3; out[1] = c1 * s2 * c3 - s1 * c2 * s3; out[2] = c1 * c2 * s3 - s1 * s2 * c3; out[3] = c1 * c2 * c3 + s1 * s2 * s3; break;
    case 'ZXY':
      out[0] = s1 * c2 * c3 - c1 * s2 * s3; out[1] = c1 * s2 * c3 + s1 * c2 * s3; out[2] = c1 * c2 * s3 + s1 * s2 * c3; out[3] = c1 * c2 * c3 - s1 * s2 * s3; break;
    case 'ZYX':
      out[0] = s1 * c2 * c3 - c1 * s2 * s3; out[1] = c1 * s2 * c3 + s1 * c2 * s3; out[2] = c1 * c2 * s3 - s1 * s2 * c3; out[3] = c1 * c2 * c3 + s1 * s2 * s3; break;
    case 'YZX':
      out[0] = s1 * c2 * c3 + c1 * s2 * s3; out[1] = c1 * s2 * c3 + s1 * c2 * s3; out[2] = c1 * c2 * s3 - s1 * s2 * c3; out[3] = c1 * c2 * c3 - s1 * s2 * s3; break;
    case 'XZY':
      out[0] = s1 * c2 * c3 - c1 * s2 * s3; out[1] = c1 * s2 * c3 - s1 * c2 * s3; out[2] = c1 * c2 * s3 + s1 * s2 * c3; out[3] = c1 * c2 * c3 + s1 * s2 * s3; break;
  }
  return out;
}
/** Quaternion.invert: the conjugate (exact inverse for a unit quaternion). */
export function invert<T extends Out>(out: T, a: In): T { out[0] = -a[0]; out[1] = -a[1]; out[2] = -a[2]; out[3] = a[3]; return out; }
