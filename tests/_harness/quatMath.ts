/**
 * three-free quaternion readers for tests (the camera rig's quaternions are world-geom `Quat` objects, not three Quaternions): `eulerYXZ` is three's
 * `new Euler().setFromQuaternion(q, 'YXZ')` (Matrix4.makeRotationFromQuaternion, then Euler.setFromRotationMatrix in YXZ order), `quatAngleTo` is `Quaternion.angleTo`.
 */
export interface QuatLike { readonly x: number; readonly y: number; readonly z: number; readonly w: number }

export function eulerYXZ(q: QuatLike): { x: number; y: number; z: number } {
  const { x, y, z, w } = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  const m11 = 1 - (yy + zz), m13 = xz + wy;
  const m21 = xy + wz, m22 = 1 - (xx + zz), m23 = yz - wx;
  const m31 = xz - wy, m33 = 1 - (xx + yy);
  const ex = Math.asin(-Math.max(-1, Math.min(1, m23)));
  if (Math.abs(m23) < 0.9999999) return { x: ex, y: Math.atan2(m13, m33), z: Math.atan2(m21, m22) };
  return { x: ex, y: Math.atan2(-m31, m11), z: 0 };
}

export function quatAngleTo(a: QuatLike, b: QuatLike): number {
  return 2 * Math.acos(Math.abs(Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w))));
}
