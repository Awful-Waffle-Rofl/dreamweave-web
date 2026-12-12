/**
 * An AC part or object frame as a world-space matrix, three-free: AC is Z-up, the renderers are Y-up, so a frame's
 * origin (x, y, z) becomes (x, z, y), its orientation quaternion (x, y, z, w) becomes (-x, -z, -y, w) and its
 * per-axis scale (x, y, z) becomes (x, z, y). The result is the column-major 4x4 `Matrix4.compose` builds from
 * that translation, rotation and scale, with the same arithmetic (so a three.js `Matrix4().fromArray()` of it equals
 * the matrix the renderer composed before this was carved out; renderer terrain/SceneryInstancer getPartList).
 */

/** The fields of an AC frame origin and of a part scale. */
export interface AcFrameVec3 { x: number; y: number; z: number }
/** An AC frame orientation (not normalised by this module, as three's compose does not). */
export interface AcFrameQuat { x: number; y: number; z: number; w: number }

/**
 * The column-major 4x4 matrix (a fresh Float64Array(16)) of an AC frame in the Y-up world space.
 * `scale` is the part's AC scale; omitted (or falsy) means unit scale.
 */
export function acFrameMatrix(origin: AcFrameVec3, quat: AcFrameQuat, scale?: AcFrameVec3 | null): Float64Array {
  const px = origin.x, py = origin.z, pz = origin.y;
  const x = -quat.x, y = -quat.z, z = -quat.y, w = quat.w;
  const sx = scale ? scale.x : 1, sy = scale ? scale.z : 1, sz = scale ? scale.y : 1;

  // Matrix4.compose(position, quaternion, scale), verbatim.
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  const te = new Float64Array(16);
  te[0] = (1 - (yy + zz)) * sx;
  te[1] = (xy + wz) * sx;
  te[2] = (xz - wy) * sx;
  te[3] = 0;

  te[4] = (xy - wz) * sy;
  te[5] = (1 - (xx + zz)) * sy;
  te[6] = (yz + wx) * sy;
  te[7] = 0;

  te[8] = (xz + wy) * sz;
  te[9] = (yz - wx) * sz;
  te[10] = (1 - (xx + yy)) * sz;
  te[11] = 0;

  te[12] = px;
  te[13] = py;
  te[14] = pz;
  te[15] = 1;
  return te;
}
