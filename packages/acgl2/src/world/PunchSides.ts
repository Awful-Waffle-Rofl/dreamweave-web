/**
 * The side data of a doorway punch (`World.addPunchMesh` `sides`): one 7-number record per portal polygon, [index offset into the punch range, index count,
 * nx, ny, nz, d, requirePositive (0 | 1)], the polygon's plane in the punch mesh's own space (n . p + d, n unit). Shared by the building punch (WorldLoader) and the
 * env-cell outside-portal punch (CellLib), which both draw a polygon only from its enterable side: `PView::ConstructView(CBldPortal*, CPolygon*) @ 005a59a0`
 * returns before `D3DPolyRender::DrawPortalPolyInternal @ 0059bc90` unless the render viewpoint is on that side.
 *
 * Polarity: `CBldPortal::UnPack @ 0053bc40` and `CCellPortal::UnPack @ 0053bab0` both set `portal_side = (~flags >> 1) & 1`, so flags bit 0x2 SET is
 * portal_side 0, which `ConstructView` accepts only when the viewer is POSITIVE (n . p + d > 0.0002; a viewer within 0.0002 of the plane is IN_PLANE, which `ConstructView` rejects for both sides; `punchSideOpen` follows world-geom's `gateOpen` and passes it, a 0.4 mm band); bit 0x2
 * CLEAR is portal_side 1, which needs NEGATIVE. `requirePositive` is therefore `(flags & 0x2) !== 0`.
 */
import { makeGatePortalPoly, PORTAL_PLANE_EPSILON } from '@ac/world-geom';

/** Numbers per polygon in a `sides` array. */
export const PUNCH_SIDE_STRIDE = 7;

type Vec3 = { x: number; y: number; z: number };

/**
 * The record of one polygon. `vs` are the polygon's vertices in AC coordinates, winding order (the plane is CPolygon::make_plane's); the punch mesh holds them as
 * (x, z, y), the same plane with its normal's y and z swapped, so a viewer's side is unchanged. `flags` undefined (a source that does not carry them) or a
 * degenerate polygon (no plane) gives a record that never gates.
 */
export function doorwaySide(vs: readonly Vec3[], flags: number | undefined, offset: number, count: number): number[] {
  const gp = flags === undefined ? null : makeGatePortalPoly(vs as Vec3[], flags);
  if (!gp) return [offset, count, 0, 0, 0, 0, 1];
  return [offset, count, gp.plane.nx, gp.plane.nz, gp.plane.ny, gp.plane.d, gp.requirePositive ? 1 : 0];
}

/**
 * A punch's polygon planes (mesh space, see above) placed by a part's column-major matrix `m` (rotation, per-axis scale and translation; a building or cell
 * is never mirrored or sheared). The normal of a plane under M = R S (S a diagonal scale) is the inverse transpose, n' ~ R S^-1 n = sum(col_i * n_i / |col_i|^2),
 * renormalised; the plane keeps passing through the placed point nearest the local origin, so d' = -n' . (M p0) with p0 = -d n.
 */
export function placePunchPlanes(sides: ArrayLike<number>, m: ArrayLike<number>): Float64Array {
  const out = new Float64Array(sides.length);
  const l0 = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
  const l1 = m[4] * m[4] + m[5] * m[5] + m[6] * m[6];
  const l2 = m[8] * m[8] + m[9] * m[9] + m[10] * m[10];
  const k0 = l0 > 1e-24 ? 1 / l0 : 0, k1 = l1 > 1e-24 ? 1 / l1 : 0, k2 = l2 > 1e-24 ? 1 / l2 : 0;
  for (let k = 0; k + PUNCH_SIDE_STRIDE - 1 < sides.length; k += PUNCH_SIDE_STRIDE) {
    const nx = sides[k + 2], ny = sides[k + 3], nz = sides[k + 4], d = sides[k + 5];
    out[k] = sides[k]; out[k + 1] = sides[k + 1]; out[k + 6] = sides[k + 6];
    const a = nx * k0, b = ny * k1, c = nz * k2;
    let wx = m[0] * a + m[4] * b + m[8] * c, wy = m[1] * a + m[5] * b + m[9] * c, wz = m[2] * a + m[6] * b + m[10] * c;
    const len = Math.sqrt(wx * wx + wy * wy + wz * wz);
    if (len < 1e-12) continue; // a zero normal: never gates (dist stays 0)
    wx /= len; wy /= len; wz /= len;
    const px = -d * nx, py = -d * ny, pz = -d * nz;
    const qx = m[0] * px + m[4] * py + m[8] * pz + m[12], qy = m[1] * px + m[5] * py + m[9] * pz + m[13], qz = m[2] * px + m[6] * py + m[10] * pz + m[14];
    out[k + 2] = wx; out[k + 3] = wy; out[k + 4] = wz; out[k + 5] = -(wx * qx + wy * qy + wz * qz);
  }
  return out;
}

/**
 * Whether polygon record `k` of a (mesh-space or placed) planes array is on its enterable side for a viewer at (x, y, z) in the SAME space: the test `World.pushPunch`
 * makes per polygon. `requirePositive` (portal_side 0) opens on dist >= -PORTAL_PLANE_EPSILON, the other side on dist <= PORTAL_PLANE_EPSILON (world-geom's `gateOpen`).
 */
export function punchSideOpen(planes: ArrayLike<number>, k: number, x: number, y: number, z: number): boolean {
  const dist = planes[k + 2] * x + planes[k + 3] * y + planes[k + 4] * z + planes[k + 5];
  return planes[k + 6] !== 0 ? dist >= -PORTAL_PLANE_EPSILON : dist <= PORTAL_PLANE_EPSILON;
}
