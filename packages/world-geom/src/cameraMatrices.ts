/**
 * The world camera as plain matrices, three-free: the lens (field of view and near plane from the Config preference, the
 * viewport and the portal zoom), the projection with the CORE.18 mirror, and the view matrix from a pose. The three.js client
 * got these from its PerspectiveCamera (scene/SceneManager.ts applyGameFov, the retired scene/WorldMirror.ts mirrorCameraX, the camera's
 * matrixWorldInverse); the acgl2 renderer has no camera object and calls these instead.
 *
 * Every function repeats three r186's arithmetic operation for operation (PerspectiveCamera.updateProjectionMatrix, then the
 * mirror's premultiply by scale(-1, 1, 1); Matrix4.compose and invert), so the matrices are three's own bit for bit, the sign
 * of zero included. All matrices are column-major, written into any indexable (Float64Array, Float32Array, number[]).
 *
 * Axes follow the renderer: three space (Y up), the camera looks down its local -Z. The mirror negates clip-space x so
 * Dereth is not drawn as its east-west mirror image (the retired scene/WorldMirror.ts explained why it is a projection matter).
 */

/**
 * The world camera's vertical field of view (degrees) for the Config "Field of View" preference. SmartBox::SetDefaultFov
 * @ 00451e60 stores the preference in radians as m_fGameFOV, and every frame SmartBox passes
 * Render::SetFOVRad(m_fGameFOV / (m_ViewportAspectRatio - 0.1)) (0x3dcccccd), which PrimD3DRender::SetFOVInternal hands to
 * D3DXMatrixPerspectiveFovLH as the VERTICAL angle. At 16:9 the default 90 gives 53.6 degrees vertical. SetFOVRad rejects angles
 * outside (0, pi): null, so the caller keeps the previous projection, as retail does.
 */
export function retailVerticalFovDeg(gameFovDeg: number, aspect: number): number | null {
  const rad = (gameFovDeg * Math.PI / 180) / (aspect - 0.1);
  if (!(rad > 0 && rad < Math.PI)) return null;
  return rad * 180 / Math.PI;
}

/**
 * The field-of-view scale a view-plane distance override gives: Render::SetFOVInternal keeps vdist = ty / tan(fov/2), so at
 * distance v the half-angle's tangent is tan(fov0/2) * g / v, where g is the game's own distance. Returns the vertical FOV
 * (degrees) for base `fovDeg` at ratio g / v, capped below 180 (three.js cannot project 180 degrees).
 */
export function fovForViewDistanceRatio(fovDeg: number, ratio: number): number {
  const half = Math.atan(Math.tan((fovDeg * Math.PI) / 360) * ratio);
  return Math.min(179, (half * 360) / Math.PI);
}

/** Smallest near plane (metres) the portal zoom may shrink to. */
export const ZOOM_NEAR_FLOOR = 1e-4;

/**
 * The near-plane distance that keeps the near clip's screen footprint what it is at the game's own FOV when the vertical FOV
 * changes from `baseFovDeg` to `zoomedFovDeg`: near scales by tan(base/2) / tan(zoomed/2). Without this the portal-arrival
 * zoom (up to 179 degrees) clips floor geometry closer than the fixed near plane, and that clipped region covers a large share
 * of the screen and shows the clear colour. The price is depth precision, confined to the zoom's brief duration, when distant
 * geometry is compressed to the centre. Clamped to [ZOOM_NEAR_FLOOR, baseNear]; never grows past the base.
 */
export function nearForFovChange(baseNear: number, baseFovDeg: number, zoomedFovDeg: number): number {
  const scaled = (baseNear * Math.tan((baseFovDeg * Math.PI) / 360)) / Math.tan((zoomedFovDeg * Math.PI) / 360);
  if (!Number.isFinite(scaled)) return baseNear;
  return Math.min(baseNear, Math.max(ZOOM_NEAR_FLOOR, scaled));
}

/** The vertical field of view (degrees) and near plane the world camera uses. */
export interface WorldLens { fovDeg: number; near: number }

/**
 * SceneManager.applyGameFov: the lens for the Config field-of-view preference at a viewport `aspect`, the un-zoomed `baseNear`
 * and the portal zoom `viewDistanceRatio` (null: none). null when retail rejects the angle: keep the previous lens.
 */
export function worldCameraLens(gameFovDeg: number, aspect: number, baseNear: number, viewDistanceRatio: number | null): WorldLens | null {
  const v = retailVerticalFovDeg(gameFovDeg, aspect);
  if (v === null) return null;
  if (viewDistanceRatio === null) return { fovDeg: v, near: baseNear };
  const zoomed = fovForViewDistanceRatio(v, viewDistanceRatio);
  // The portal zoom opens the FOV to ~179 degrees; the near plane scales with it so the floor beside the camera is not clipped.
  return { fovDeg: zoomed, near: nearForFovChange(baseNear, v, zoomed) };
}

/**
 * Matrix4.invert (three r186, after gl-matrix): `out` = the inverse of `m`, or all zeros for a singular matrix. `out` may be `m`.
 * Returns `out`.
 */
export function invert4Into<T extends { [i: number]: number }>(out: T, m: ArrayLike<number>): T {
  const n11 = m[0], n21 = m[1], n31 = m[2], n41 = m[3];
  const n12 = m[4], n22 = m[5], n32 = m[6], n42 = m[7];
  const n13 = m[8], n23 = m[9], n33 = m[10], n43 = m[11];
  const n14 = m[12], n24 = m[13], n34 = m[14], n44 = m[15];
  const t1 = n11 * n22 - n21 * n12;
  const t2 = n11 * n32 - n31 * n12;
  const t3 = n11 * n42 - n41 * n12;
  const t4 = n21 * n32 - n31 * n22;
  const t5 = n21 * n42 - n41 * n22;
  const t6 = n31 * n42 - n41 * n32;
  const t7 = n13 * n24 - n23 * n14;
  const t8 = n13 * n34 - n33 * n14;
  const t9 = n13 * n44 - n43 * n14;
  const t10 = n23 * n34 - n33 * n24;
  const t11 = n23 * n44 - n43 * n24;
  const t12 = n33 * n44 - n43 * n34;
  const det = t1 * t12 - t2 * t11 + t3 * t10 + t4 * t9 - t5 * t8 + t6 * t7;
  if (det === 0) { for (let i = 0; i < 16; i++) out[i] = 0; return out; }
  const detInv = 1 / det;
  out[0] = (n22 * t12 - n32 * t11 + n42 * t10) * detInv;
  out[1] = (n31 * t11 - n21 * t12 - n41 * t10) * detInv;
  out[2] = (n24 * t6 - n34 * t5 + n44 * t4) * detInv;
  out[3] = (n33 * t5 - n23 * t6 - n43 * t4) * detInv;
  out[4] = (n32 * t9 - n12 * t12 - n42 * t8) * detInv;
  out[5] = (n11 * t12 - n31 * t9 + n41 * t8) * detInv;
  out[6] = (n34 * t3 - n14 * t6 - n44 * t2) * detInv;
  out[7] = (n13 * t6 - n33 * t3 + n43 * t2) * detInv;
  out[8] = (n12 * t11 - n22 * t9 + n42 * t7) * detInv;
  out[9] = (n21 * t9 - n11 * t11 - n41 * t7) * detInv;
  out[10] = (n14 * t5 - n24 * t3 + n44 * t1) * detInv;
  out[11] = (n23 * t3 - n13 * t5 - n43 * t1) * detInv;
  out[12] = (n22 * t8 - n12 * t10 - n32 * t7) * detInv;
  out[13] = (n11 * t10 - n21 * t8 + n31 * t7) * detInv;
  out[14] = (n24 * t2 - n14 * t4 - n34 * t1) * detInv;
  out[15] = (n13 * t4 - n23 * t2 + n33 * t1) * detInv;
  return out;
}

/**
 * A camera pose: position and a quaternion (x, y, z, w), as the three.js camera holds them. `scale` is the camera object's own
 * scale (default 1, 1, 1; the shipped camera never has one): the view matrix leaves it out, as Camera.updateMatrixWorld does.
 */
export interface CameraPose {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  scale?: { x: number; y: number; z: number };
}

/** Matrix4.compose: position (px, py, pz), quaternion (x, y, z, w), scale (sx, sy, sz). */
function composeInto<T extends { [i: number]: number }>(
  out: T, px: number, py: number, pz: number, x: number, y: number, z: number, w: number, sx: number, sy: number, sz: number,
): T {
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  // The scale is multiplied in as compose does, also at (1, 1, 1): it never changes a value, but keeps three's -0 handling.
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

/** `out` = the camera's world matrix (Matrix4.compose of position, quaternion and scale). */
export function cameraWorldMatrixInto<T extends { [i: number]: number }>(out: T, pose: CameraPose): T {
  const q = pose.quaternion, p = pose.position, sc = pose.scale;
  return composeInto(out, p.x, p.y, p.z, q.x, q.y, q.z, q.w, sc ? sc.x : 1, sc ? sc.y : 1, sc ? sc.z : 1);
}

const scratchWorld = new Float64Array(16);
const scratchRot = new Float64Array(16);

/**
 * `out` = the view matrix, three's `camera.matrixWorldInverse`. Camera.updateMatrixWorld decomposes the world matrix and, unless
 * its scale comes out exactly (1, 1, 1) (rounding in a unit quaternion's matrix often leaves it a ulp off), rebuilds the matrix
 * from the decomposed position and rotation at unit scale before inverting it; this does the same, so the result is bit for bit.
 */
export function cameraViewMatrixInto<T extends { [i: number]: number }>(out: T, pose: CameraPose): T {
  const w = cameraWorldMatrixInto(scratchWorld, pose);
  // Matrix4.decompose.
  const det = w[0] * (w[5] * w[10] - w[9] * w[6]) - w[4] * (w[1] * w[10] - w[9] * w[2]) + w[8] * (w[1] * w[6] - w[5] * w[2]);
  if (det === 0) return invert4Into(out, w);
  let sx = Math.sqrt(w[0] * w[0] + w[1] * w[1] + w[2] * w[2]);
  const sy = Math.sqrt(w[4] * w[4] + w[5] * w[5] + w[6] * w[6]);
  const sz = Math.sqrt(w[8] * w[8] + w[9] * w[9] + w[10] * w[10]);
  if (det < 0) sx = -sx;
  if (sx === 1 && sy === 1 && sz === 1) return invert4Into(out, w);
  const isx = 1 / sx, isy = 1 / sy, isz = 1 / sz;
  const m11 = w[0] * isx, m21 = w[1] * isx, m31 = w[2] * isx;
  const m12 = w[4] * isy, m22 = w[5] * isy, m32 = w[6] * isy;
  const m13 = w[8] * isz, m23 = w[9] * isz, m33 = w[10] * isz;
  // Quaternion.setFromRotationMatrix.
  let qx: number, qy: number, qz: number, qw: number;
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s; qx = (m32 - m23) * s; qy = (m13 - m31) * s; qz = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    qw = (m32 - m23) / s; qx = 0.25 * s; qy = (m12 + m21) / s; qz = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    qw = (m13 - m31) / s; qx = (m12 + m21) / s; qy = 0.25 * s; qz = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    qw = (m21 - m12) / s; qx = (m13 + m31) / s; qy = (m23 + m32) / s; qz = 0.25 * s;
  }
  composeInto(scratchRot, w[12], w[13], w[14], qx, qy, qz, qw, 1, 1, 1);
  return invert4Into(out, scratchRot);
}

/**
 * `out` = the perspective projection three's PerspectiveCamera builds (zoom 1, no view offset or film offset, WebGL depth range)
 * for a vertical `fovDeg`, `aspect` (width / height), `near` and `far`; with `mirrorX` (the default: the world camera) it is
 * premultiplied by scale(-1, 1, 1), the CORE.18 mirror, exactly as the retired WorldMirror.mirrorCameraX did.
 */
export function cameraProjectionInto<T extends { [i: number]: number }>(out: T, fovDeg: number, aspect: number, near: number, far: number, mirrorX = true): T {
  const DEG2RAD = Math.PI / 180;
  const top = near * Math.tan(DEG2RAD * 0.5 * fovDeg) / 1;
  const height = 2 * top;
  const width = aspect * height;
  const left = -0.5 * width;
  const right = left + width, bottom = top - height;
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
  if (mirrorX) {
    // Matrix4.premultiply(scale(-1, 1, 1)): the mirror times the projection, every product and sum as three computes it.
    for (let col = 0; col < 4; col++) {
      const p0 = out[col * 4], p1 = out[col * 4 + 1], p2 = out[col * 4 + 2], p3 = out[col * 4 + 3];
      out[col * 4] = -1 * p0 + 0 * p1 + 0 * p2 + 0 * p3;
      out[col * 4 + 1] = 0 * p0 + 1 * p1 + 0 * p2 + 0 * p3;
      out[col * 4 + 2] = 0 * p0 + 0 * p1 + 1 * p2 + 0 * p3;
      out[col * 4 + 3] = 0 * p0 + 0 * p1 + 0 * p2 + 1 * p3;
    }
  }
  return out;
}

/** The projection's inverse (three's `projectionMatrixInverse`, for unprojecting a screen point). */
export function cameraProjectionInverseInto<T extends { [i: number]: number }>(out: T, projection: ArrayLike<number>): T {
  return invert4Into(out, projection);
}

/**
 * The world camera's two matrices as a screen-space overlay needs them: `view` (world to camera, three's `matrixWorldInverse`, from `cameraViewMatrixInto`) and `projection`
 * (three's `projectionMatrix`, with the mirror, from `cameraProjectionInto`), both column-major and read in place, so a host can hand over the same two arrays every frame.
 */
export interface CameraMatrices {
  readonly view: ArrayLike<number>;
  readonly projection: ArrayLike<number>;
}

/** A point, written in place. */
export interface PointOut { x: number; y: number; z: number }

/** `out` = (x, y, z) through the matrix `m` the way `Vector3.applyMatrix4` does it (affine part, then the perspective divide), operation for operation. Returns `out`. */
export function applyMatrix4Point<T extends PointOut>(out: T, m: ArrayLike<number>, x: number, y: number, z: number): T {
  const w = 1 / (m[3] * x + m[7] * y + m[11] * z + m[15]);
  out.x = (m[0] * x + m[4] * y + m[8] * z + m[12]) * w;
  out.y = (m[1] * x + m[5] * y + m[9] * z + m[13]) * w;
  out.z = (m[2] * x + m[6] * y + m[10] * z + m[14]) * w;
  return out;
}

/** `out` = the world point (x, y, z) in camera space (`Vector3.applyMatrix4(camera.matrixWorldInverse)`). Returns `out`. */
export function worldToViewInto<T extends PointOut>(out: T, cam: CameraMatrices, x: number, y: number, z: number): T {
  return applyMatrix4Point(out, cam.view, x, y, z);
}

/** `out` = the world point (x, y, z) in normalised device coordinates (`Vector3.project(camera)`: the view matrix, then the projection). Returns `out`. */
export function worldToNdcInto<T extends PointOut>(out: T, cam: CameraMatrices, x: number, y: number, z: number): T {
  applyMatrix4Point(out, cam.view, x, y, z);
  return applyMatrix4Point(out, cam.projection, out.x, out.y, out.z);
}

/** The two world-camera matrices an NDC unprojection reads: `world` (three's `matrixWorld`) and `projectionInverse` (`projectionMatrixInverse`), column-major. A `CameraRecord` is one. */
export interface CameraUnprojection {
  readonly world: ArrayLike<number>;
  readonly projectionInverse: ArrayLike<number>;
}

/** A ray's two points, written in place (`PickRay`'s `origin` and `direction`). */
export interface RayOut { origin: PointOut; direction: PointOut }

/**
 * `out` = the world ray through a point of the view in normalised device coordinates, as `THREE.Raycaster.setFromCamera(ndc, perspectiveCamera)` makes it (three r186), operation for
 * operation: the origin is the camera's position (translation of `world`), the direction the unit vector from there to the NDC point (x, y, 0.5) unprojected
 * (`projectionInverse`, then `world`, each with the perspective divide). The CORE.18 mirror is in the projection, so a point on the screen's right is east of a camera facing north.
 * Returns `out`; allocates nothing.
 */
export function rayThroughNdcInto<T extends RayOut>(out: T, cam: CameraUnprojection, ndcX: number, ndcY: number): T {
  const w = cam.world, o = out.origin, d = out.direction;
  o.x = w[12]; o.y = w[13]; o.z = w[14];
  applyMatrix4Point(d, cam.projectionInverse, ndcX, ndcY, 0.5);
  applyMatrix4Point(d, w, d.x, d.y, d.z);
  d.x -= o.x; d.y -= o.y; d.z -= o.z;
  // Vector3.normalize: divideScalar(length || 1), i.e. multiplyScalar(1 / length).
  const inv = 1 / (Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z) || 1);
  d.x *= inv; d.y *= inv; d.z *= inv;
  return out;
}

/** The six frustum planes' float count: right, left, bottom, top, far, near (three's `Frustum.planes` order), each as normal x, y, z then the constant. */
export const FRUSTUM_PLANE_FLOATS = 24;

/**
 * `out` = the six planes of the frustum a view-projection matrix `m` bounds, as `THREE.Frustum.setFromProjectionMatrix` writes them (WebGL depth range, three r186): every plane's
 * normal points into the frustum, normalised, so `nx * x + ny * y + nz * z + d >= 0` is inside. Order: right, left, bottom, top, far, near; each plane is `out[4i .. 4i+4)` = nx, ny, nz, d.
 * Plane.normalize's arithmetic is repeated (one reciprocal of the length, multiplied through), so the planes are three's own bit for bit. Returns `out`.
 */
export function frustumPlanesInto<T extends { [i: number]: number }>(out: T, m: ArrayLike<number>): T {
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3];
  const m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
  const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11];
  const m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15];
  const set = (i: number, x: number, y: number, z: number, w: number): void => {
    const inv = 1.0 / Math.sqrt(x * x + y * y + z * z);
    out[i] = x * inv; out[i + 1] = y * inv; out[i + 2] = z * inv; out[i + 3] = w * inv;
  };
  set(0, m3 - m0, m7 - m4, m11 - m8, m15 - m12);
  set(4, m3 + m0, m7 + m4, m11 + m8, m15 + m12);
  set(8, m3 + m1, m7 + m5, m11 + m9, m15 + m13);
  set(12, m3 - m1, m7 - m5, m11 - m9, m15 - m13);
  set(16, m3 - m2, m7 - m6, m11 - m10, m15 - m14);
  set(20, m3 + m2, m7 + m6, m11 + m10, m15 + m14);
  return out;
}

/** True when a sphere (centre cx, cy, cz, radius r) touches the frustum `planes` (`frustumPlanesInto`): `Frustum.intersectsSphere`, no plane further than `r` behind the centre. */
export function frustumIntersectsSphere(planes: ArrayLike<number>, cx: number, cy: number, cz: number, r: number): boolean {
  const negR = -r;
  for (let i = 0; i < 24; i += 4) {
    if (planes[i] * cx + planes[i + 1] * cy + planes[i + 2] * cz + planes[i + 3] < negR) return false;
  }
  return true;
}
