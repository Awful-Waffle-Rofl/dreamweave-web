/**
 * Billboard degrade modes for the world model (retail CPhysicsPart::calc_draw_frame @ 0050dfa0), three-free: the part-pose helpers `World`
 * uses to re-orient a part toward the viewer every frame. The rotation itself is `@ac/world-geom` `billboardRotationInto` (shared with the
 * three.js renderer); this file only decomposes a part's world matrix once at load and composes the re-oriented matrix per frame.
 *
 * The arithmetic is, operation for operation, three.js `Matrix4.decompose` / `Matrix4.compose` / `Quaternion.setFromRotationMatrix`, the calls the
 * three.js scenery pool made (deleted in C3-sc / C3-cl; `SceneryInstancePool.orientRow`: decompose the master matrix, swap the rotation for `billboardRotation`, compose
 * with the same position and scale), so acgl2 draws the pose that renderer drew.
 *
 * Everything here writes into caller-owned scratch: nothing allocates, so the per-frame pass stays allocation-free.
 */
import { isBillboardMode, type QuatLike } from '@ac/world-geom';

/**
 * Matrix4.decompose on a column-major affine matrix: position into `pos[0..2]`, rotation into `q`, scale into `scale[0..2]` (x negated when the
 * determinant is negative, as three.js does).
 */
export function decomposeInto(m: ArrayLike<number>, pos: Float64Array, q: QuatLike, scale: Float64Array): void {
  let sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  // Matrix4.determinant on the upper 3x3 (the affine bottom row is (0, 0, 0, 1)).
  const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) sx = -sx;
  pos[0] = m[12]; pos[1] = m[13]; pos[2] = m[14];
  scale[0] = sx; scale[1] = sy; scale[2] = sz;
  const isx = 1 / sx, isy = 1 / sy, isz = 1 / sz;
  // The rotation block with each column divided by its scale (three.js scales the copy in place; here the nine entries are read inline).
  const m11 = m[0] * isx, m21 = m[1] * isx, m31 = m[2] * isx;
  const m12 = m[4] * isy, m22 = m[5] * isy, m32 = m[6] * isy;
  const m13 = m[8] * isz, m23 = m[9] * isz, m33 = m[10] * isz;
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    q.w = 0.25 / s;
    q.x = (m32 - m23) * s;
    q.y = (m13 - m31) * s;
    q.z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    q.w = (m32 - m23) / s;
    q.x = 0.25 * s;
    q.y = (m12 + m21) / s;
    q.z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    q.w = (m13 - m31) / s;
    q.x = (m12 + m21) / s;
    q.y = 0.25 * s;
    q.z = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    q.w = (m21 - m12) / s;
    q.x = (m13 + m31) / s;
    q.y = (m23 + m32) / s;
    q.z = 0.25 * s;
  }
}

/** Matrix4.compose(position, quaternion, scale) into the column-major `out` (16 floats). */
export function composeInto(out: Float64Array, pos: Float64Array, q: QuatLike, scale: Float64Array): void {
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = scale[0], sy = scale[1], sz = scale[2];
  out[0] = (1 - (yy + zz)) * sx; out[1] = (xy + wz) * sx; out[2] = (xz - wy) * sx; out[3] = 0;
  out[4] = (xy - wz) * sy; out[5] = (1 - (xx + zz)) * sy; out[6] = (yz + wx) * sy; out[7] = 0;
  out[8] = (xz + wy) * sz; out[9] = (yz - wx) * sz; out[10] = (1 - (xx + yy)) * sz; out[11] = 0;
  out[12] = pos[0]; out[13] = pos[1]; out[14] = pos[2]; out[15] = 1;
}

/** Whether any level of a degrade chain re-orients its part toward the viewer (`isBillboardMode` over the chain's levels). */
export function chainHasBillboard(degrades: ReadonlyArray<{ degradeMode: number }> | null): boolean {
  if (!degrades) return false;
  for (let l = 0; l < degrades.length; l++) if (isBillboardMode(degrades[l].degradeMode)) return true;
  return false;
}
