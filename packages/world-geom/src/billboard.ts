/**
 * CPhysicsPart::calc_draw_frame @ 0050dfa0 (the billboard degrade modes), three-free: the world rotation a part is drawn with
 * once its degrade level re-orients it toward the viewer. The three.js renderer (models/DegradeLod.ts keeps a Vector3 and
 * Quaternion wrapper) and the acgl2 renderer share this copy.
 *
 * Frames: everything here is in RENDER space (Y-up, the three.js axes; AC's (x, y, z) is (x, z, y) here, see acFrame.ts). A
 * rotation is a unit quaternion `{x, y, z, w}` in render axes, the same orientation `acFrameMatrix` builds a matrix from. The
 * result is a world rotation in those axes; a part posed from a matrix keeps its translation and scale and swaps only the
 * rotation block for this one.
 *
 * Every operation is the same arithmetic, in the same order, as the three.js Vector3 / Matrix4 / Quaternion calls the renderer
 * made before this was carved out (crossVectors, normalize as multiplyScalar(1 / (length || 1)), makeBasis +
 * setFromRotationMatrix, applyQuaternion), so the output is bit-identical to the renderer's.
 */
import { DegradeMode, type Vec3Like } from './degrade.js';

/** A plain quaternion in render axes (not required to be normalised on input; the output is a unit rotation or the input copied). */
export interface QuatLike { x: number; y: number; z: number; w: number }

/** Whether the level's degrade_mode re-orients the part toward the viewer. */
export function isBillboardMode(mode: number): boolean {
  return mode === DegradeMode.Billboard || mode === DegradeMode.AroundX
    || mode === DegradeMode.AroundY || mode === DegradeMode.AroundZ;
}

// AC local axis (x, y, z) -> render local axis column (x, z, y); the third column follows the right-handed cyclic order
// axis -> target -> third that Frame::rotate_around_axis_to_vector's `local_c = {2, 0, 1}` table encodes
// (AC: x->z->y, y->x->z, z->y->x) after the Y/Z swap.
const AXIS_SLOTS: Record<number, [number, number, number]> = {
  [DegradeMode.AroundX]: [0, 1, 2], // AC x = render X; target AC z = render Y; third = Z
  [DegradeMode.AroundY]: [2, 0, 1], // AC y = render Z; target AC x = render X; third = Y
  [DegradeMode.AroundZ]: [1, 2, 0], // AC z = render Y; target AC y = render Z; third = X
};

// Scratch vectors (no allocation per call): d heading, a axis, x target, y third. Plain number triples [x, y, z].
const d: [number, number, number] = [0, 0, 0];
const a: [number, number, number] = [0, 0, 0];
const x: [number, number, number] = [0, 0, 0];
const y: [number, number, number] = [0, 0, 0];
// The three basis columns of the axis modes, rewritten per call (a per-call array would allocate every frame for every axis-locked part).
const cols: (readonly number[])[] = [a, x, y];

/** Vector3.normalize(): multiplyScalar(1 / (length || 1)). */
function normalize(v: [number, number, number]): void {
  const s = 1 / (Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1);
  v[0] *= s; v[1] *= s; v[2] *= s;
}

/** Vector3.crossVectors(p, q) into `o`. */
function cross(o: [number, number, number], p: readonly number[], q: readonly number[]): void {
  const ax = p[0], ay = p[1], az = p[2];
  const bx = q[0], by = q[1], bz = q[2];
  o[0] = ay * bz - az * by;
  o[1] = az * bx - ax * bz;
  o[2] = ax * by - ay * bx;
}

/** Matrix4.makeBasis(c0, c1, c2) then Quaternion.setFromRotationMatrix, into `out`. */
function basisToQuat(out: QuatLike, c0: readonly number[], c1: readonly number[], c2: readonly number[]): QuatLike {
  const m11 = c0[0], m12 = c1[0], m13 = c2[0];
  const m21 = c0[1], m22 = c1[1], m23 = c2[1];
  const m31 = c0[2], m32 = c1[2], m33 = c2[2];
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    out.w = 0.25 / s;
    out.x = (m32 - m23) * s;
    out.y = (m13 - m31) * s;
    out.z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    out.w = (m32 - m23) / s;
    out.x = 0.25 * s;
    out.y = (m12 + m21) / s;
    out.z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    out.w = (m13 - m31) / s;
    out.x = (m12 + m21) / s;
    out.y = 0.25 * s;
    out.z = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    out.w = (m21 - m12) / s;
    out.x = (m13 + m31) / s;
    out.y = (m23 + m32) / s;
    out.z = 0.25 * s;
  }
  return out;
}

function copyQuat(out: QuatLike, q: QuatLike): QuatLike {
  out.x = q.x; out.y = q.y; out.z = q.z; out.w = q.w;
  return out;
}

/**
 * CPhysicsPart::calc_draw_frame @ 0050dfa0 in render space: given the part's world rotation, its world position and the viewer
 * position, write into `out` (and return) the world rotation the level is drawn with. Mode 1 (Normal), a non-degrade mode, or a
 * degenerate viewer direction copies `worldRotation` unchanged. `out` may be `worldRotation`.
 *
 * `viewer_heading` is the direction FROM the viewer TO the part: CPhysicsPart::UpdateViewerDistance @ 0050e030 takes it from
 * `Position::get_offset(&Render::viewer_pos, ..., &this->pos, sort_center)` @ 0050d920, which returns (part point + block offset)
 * - viewer origin (and CPhysicsObj::UpdateViewerDistance @ 00510b30 the same for the object origin). So the drawn frame's heading
 * axis points AWAY from the viewer and the viewer sees the GfxObj from its -Y side, the side the DAT's quads are textured for
 * (e.g. the particle quad 0x010016C8: u grows with +x, v with -z, unmirrored only when seen from -y).
 *
 * - Billboard (2): Frame::set_vector_heading - AC local +Y (render local +Z) along the viewer heading, pitch included, roll 0
 *   (euler_set_rotate(pitch, 0, yaw)): the quad's local X stays horizontal.
 * - AroundX/Y/Z (3/4/5): the heading projected onto the plane perpendicular to the chosen local axis becomes the next local axis;
 *   the axis itself is kept, the third is their cross product. A viewer straight along the axis (normalize_check_small) leaves the
 *   frame alone.
 */
export function billboardRotationInto(
  mode: number,
  worldRotation: QuatLike,
  worldPosition: Vec3Like,
  viewerPosition: Vec3Like,
  out: QuatLike,
): QuatLike {
  d[0] = worldPosition.x - viewerPosition.x;
  d[1] = worldPosition.y - viewerPosition.y;
  d[2] = worldPosition.z - viewerPosition.z;
  if (d[0] * d[0] + d[1] * d[1] + d[2] * d[2] < 1e-12) return copyQuat(out, worldRotation);
  normalize(d);
  if (mode === DegradeMode.Billboard) {
    // up = (0, 1, 0); x = up cross d
    x[0] = 1 * d[2] - 0 * d[1];
    x[1] = 0 * d[0] - 0 * d[2];
    x[2] = 0 * d[1] - 1 * d[0];
    if (x[0] * x[0] + x[1] * x[1] + x[2] * x[2] < 1e-12) return copyQuat(out, worldRotation);
    normalize(x);
    cross(y, d, x);
    return basisToQuat(out, x, y, d);
  }
  const slots = AXIS_SLOTS[mode];
  if (!slots) return copyQuat(out, worldRotation);
  const axisSlot = slots[0], targetSlot = slots[1], thirdSlot = slots[2];
  // a = unit axis along the chosen local axis, rotated by worldRotation (Vector3.applyQuaternion)
  const vx = axisSlot === 0 ? 1 : 0, vy = axisSlot === 1 ? 1 : 0, vz = axisSlot === 2 ? 1 : 0;
  const qx = worldRotation.x, qy = worldRotation.y, qz = worldRotation.z, qw = worldRotation.w;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  a[0] = vx + qw * tx + qy * tz - qz * ty;
  a[1] = vy + qw * ty + qz * tx - qx * tz;
  a[2] = vz + qw * tz + qx * ty - qy * tx;
  const dot = a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
  // x = d + a * -dot (Vector3.addScaledVector)
  x[0] = d[0]; x[1] = d[1]; x[2] = d[2];
  x[0] += a[0] * -dot; x[1] += a[1] * -dot; x[2] += a[2] * -dot;
  if (x[0] * x[0] + x[1] * x[1] + x[2] * x[2] < 1e-10) return copyQuat(out, worldRotation);
  normalize(x);
  cross(y, a, x);
  cols[axisSlot] = a; cols[targetSlot] = x; cols[thirdSlot] = y;
  return basisToQuat(out, cols[0], cols[1], cols[2]);
}
