/**
 * A chase camera for the distance-rule tests: `boom` metres behind a character (horizontally) at `yawDeg`, 1.5 m above its feet, looking at a point 1 m above them. The view carries the CORE.18 mirror (row 0
 * negated) like the FrameInput's, and the projection is a plain f64 perspective one. Turning in place is a change of `yawDeg` with the character fixed: it moves the camera on a circle about the character.
 */
const UP = [0, 1, 0];

const norm = (v: number[]): number[] => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export interface Lens { fov: number; aspect: number; near: number; far: number }
export interface Cam {
  pos: number[]; view: Float64Array; proj: Float64Array;
  /** The camera's forward, right and up in world space, and the half-extents of the view at depth 1 (tan of the half field of view, horizontal then vertical). */
  f: number[]; r: number[]; u: number[]; tx: number; ty: number;
}

export const DEFAULT_LENS: Lens = { fov: 60, aspect: 16 / 9, near: 0.1, far: 4000 };

export function chaseCam(char: readonly number[], yawDeg: number, boom: number, lens: Lens = DEFAULT_LENS): Cam {
  const yaw = (yawDeg * Math.PI) / 180;
  const pos = [char[0] - Math.sin(yaw) * boom, char[1] + 1.5, char[2] - Math.cos(yaw) * boom];
  const f = norm([char[0] - pos[0], char[1] + 1 - pos[1], char[2] - pos[2]]);
  const r = norm(cross(f, UP)), u = cross(r, f);
  const rows = [r, u, [-f[0], -f[1], -f[2]]];
  const view = new Float64Array(16);
  for (let row = 0; row < 3; row++) {
    for (let c = 0; c < 3; c++) view[c * 4 + row] = rows[row][c];
    view[12 + row] = -dot(rows[row], pos);
  }
  view[15] = 1;
  for (const i of [0, 4, 8, 12]) view[i] = -view[i];
  const ty = Math.tan((lens.fov * Math.PI) / 360), tx = ty * lens.aspect, n = lens.near, fa = lens.far;
  const proj = new Float64Array(16);
  proj[0] = 1 / tx; proj[5] = 1 / ty; proj[10] = -(fa + n) / (fa - n); proj[11] = -1; proj[14] = (-2 * fa * n) / (fa - n);
  return { pos, view, proj, f, r, u, tx, ty };
}

/** Whether a sphere is CLEARLY on screen: its centre is inside the view shrunk to `shrink` of the half-angles and at least `minDepth` ahead, so no frustum rule can differ about it. */
export function clearlyOnScreen(c: Cam, p: ArrayLike<number>, shrink = 0.85, minDepth = 3): boolean {
  const q = [p[0] - c.pos[0], p[1] - c.pos[1], p[2] - c.pos[2]];
  const z = dot(q, c.f);
  if (z < minDepth) return false;
  return Math.abs(dot(q, c.r)) <= z * c.tx * shrink && Math.abs(dot(q, c.u)) <= z * c.ty * shrink;
}
