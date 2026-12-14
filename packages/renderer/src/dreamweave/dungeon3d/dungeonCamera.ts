/**
 * Dungeon 3D View camera, the screen side (pure; no three.js): the look-at basis of the orbit camera and the two things the window needs from it on the CPU,
 * which are placing a label (a point to a pixel) and the wheel's cursor ray (a pixel to a point on the ground plane). The picture itself is drawn by acgl2 from
 * the same eye, target, field of view and planes (`Dungeon3DView.render` hands them to `Viewport.setLookAt`), so both agree by construction. Scene frame: y up,
 * north at -Z (`dungeonFrame.ts`), an unmirrored right-handed camera that looks down its local -Z, as `THREE.PerspectiveCamera.lookAt` builds it.
 */
import type { V3 } from './dungeonFrame';

/** The camera's lens: the vertical field of view in degrees, and the near and far planes in metres. */
export const DUNGEON_FOV_DEG = 45;
export const DUNGEON_NEAR = 0.5;
export const DUNGEON_FAR = 600;

export interface LookCamera {
  ex: number; ey: number; ez: number;
  /** Unit axes: forward (toward the target), right and up. */
  fx: number; fy: number; fz: number;
  rx: number; ry: number; rz: number;
  ux: number; uy: number; uz: number;
  /** tan(fov / 2) and the aspect (width / height). */
  tanHalf: number;
  aspect: number;
}

export function newLookCamera(): LookCamera {
  return { ex: 0, ey: 0, ez: 0, fx: 0, fy: 0, fz: -1, rx: 1, ry: 0, rz: 0, ux: 0, uy: 1, uz: 0, tanHalf: Math.tan((DUNGEON_FOV_DEG * Math.PI) / 360), aspect: 1 };
}

/** Fill `c` for a camera at `eye` looking at (tx, ty, tz) with +Y up, in a view of `aspect`. A target on the eye keeps the default axes. */
export function lookCameraInto(c: LookCamera, eye: V3, tx: number, ty: number, tz: number, aspect: number): LookCamera {
  c.ex = eye.x; c.ey = eye.y; c.ez = eye.z; c.aspect = aspect;
  let fx = tx - eye.x, fy = ty - eye.y, fz = tz - eye.z;
  let l = Math.sqrt(fx * fx + fy * fy + fz * fz);
  if (l === 0) { fx = 0; fy = 0; fz = -1; l = 1; }
  fx /= l; fy /= l; fz /= l;
  // right = forward x up, with up = (0, 1, 0)
  let rx = -fz, rz = fx;
  let rl = Math.sqrt(rx * rx + rz * rz);
  if (rl === 0) { rx = 1; rz = 0; rl = 1; } // straight up or down: any horizontal axis will do (the orbit's pitch stops short of it)
  rx /= rl; rz /= rl;
  c.fx = fx; c.fy = fy; c.fz = fz;
  c.rx = rx; c.ry = 0; c.rz = rz;
  // up = right x forward
  c.ux = 0 * fz - rz * fy; c.uy = rz * fx - rx * fz; c.uz = rx * fy - 0 * fx;
  return c;
}

export interface Projected { x: number; y: number; z: number; visible: boolean }

/**
 * A scene point as normalised device coordinates (x right, y up, both -1..1 on screen), and `visible`: in front of the near plane and behind the far one (what
 * `Vector3.project` called `-1 < z < 1`). `z` is the depth along the view axis in metres. Allocates nothing.
 */
export function projectInto(c: LookCamera, x: number, y: number, z: number, out: Projected): Projected {
  const dx = x - c.ex, dy = y - c.ey, dz = z - c.ez;
  const zv = dx * c.fx + dy * c.fy + dz * c.fz;
  out.z = zv;
  out.visible = zv > DUNGEON_NEAR && zv < DUNGEON_FAR;
  const d = zv > 1e-9 ? zv : 1e-9;
  out.x = (dx * c.rx + dy * c.ry + dz * c.rz) / (d * c.tanHalf * c.aspect);
  out.y = (dx * c.ux + dy * c.uy + dz * c.uz) / (d * c.tanHalf);
  return out;
}

/** The cursor ray (NDC) on the plane y = ty, or null when it misses (parallel, or behind the camera). */
export function rayOnPlaneInto(c: LookCamera, ndcX: number, ndcY: number, ty: number, out: V3): V3 | null {
  const sx = ndcX * c.tanHalf * c.aspect, sy = ndcY * c.tanHalf;
  const dx = c.fx + c.rx * sx + c.ux * sy;
  const dy = c.fy + c.ry * sx + c.uy * sy;
  const dz = c.fz + c.rz * sx + c.uz * sy;
  if (!(Math.abs(dy) > 1e-6)) return null;
  const t = (ty - c.ey) / dy;
  if (!(t > 0) || !Number.isFinite(t)) return null;
  out.x = c.ex + dx * t; out.y = ty; out.z = c.ez + dz * t;
  return out;
}
