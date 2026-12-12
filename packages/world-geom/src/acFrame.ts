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
 * `scale` is the part's AC scale; omitted (or falsy) means unit scale. Allocates one array per call; per-frame code uses
 * `acFrameMatrixInto`, which writes the identical 16 elements into a caller-owned array.
 */
export function acFrameMatrix(origin: AcFrameVec3, quat: AcFrameQuat, scale?: AcFrameVec3 | null): Float64Array {
  return acFrameMatrixInto(new Float64Array(16), origin, quat, scale);
}

/**
 * `acFrameMatrix` without the allocation: writes the 16 elements into `out` (any ArrayLike-writable of length >= 16, such as a
 * Float64Array, Float32Array or number[]; a Float32Array rounds on store) and returns it. Element for element the same
 * arithmetic as `acFrameMatrix`, which delegates here.
 */
export function acFrameMatrixInto<T extends { [i: number]: number }>(out: T, origin: AcFrameVec3, quat: AcFrameQuat, scale?: AcFrameVec3 | null): T {
  const px = origin.x, py = origin.z, pz = origin.y;
  const x = -quat.x, y = -quat.z, z = -quat.y, w = quat.w;
  const sx = scale ? scale.x : 1, sy = scale ? scale.z : 1, sz = scale ? scale.y : 1;

  // Matrix4.compose(position, quaternion, scale), verbatim.
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;

  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;

  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;

  out[12] = px;
  out[13] = py;
  out[14] = pz;
  out[15] = 1;
  return out;
}

/**
 * out = a * b for column-major 4x4 matrices (the product `Matrix4.multiplyMatrices(a, b)` builds: apply b, then a), written
 * into the caller's array with no allocation. `out` may be `a` or `b`: every input element is read before the first store.
 */
export function mul4Into<T extends { [i: number]: number }>(out: T, a: ArrayLike<number>, b: ArrayLike<number>): T {
  const a11 = a[0], a21 = a[1], a31 = a[2], a41 = a[3];
  const a12 = a[4], a22 = a[5], a32 = a[6], a42 = a[7];
  const a13 = a[8], a23 = a[9], a33 = a[10], a43 = a[11];
  const a14 = a[12], a24 = a[13], a34 = a[14], a44 = a[15];
  const b11 = b[0], b21 = b[1], b31 = b[2], b41 = b[3];
  const b12 = b[4], b22 = b[5], b32 = b[6], b42 = b[7];
  const b13 = b[8], b23 = b[9], b33 = b[10], b43 = b[11];
  const b14 = b[12], b24 = b[13], b34 = b[14], b44 = b[15];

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
