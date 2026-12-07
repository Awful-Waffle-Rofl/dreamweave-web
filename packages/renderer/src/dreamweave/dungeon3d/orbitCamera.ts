/**
 * Orbit camera math for the Dungeon 3D View window (pure; no three.js).
 * Scene is y-up, heading 0 = north = -Z. Yaw = -heading, so the camera starts
 * behind the player. Mutators allocate nothing.
 */
import type { V3 } from './dungeonFrame';

export interface OrbitState {
  tx: number; ty: number; tz: number;
  yaw: number; pitch: number; dist: number;
  follow: boolean;
}

const DEG = Math.PI / 180;
export const ORBIT_DEFAULT_PITCH = 45 * DEG;
export const ORBIT_DEFAULT_DIST = 48;
const PITCH_MIN = 10 * DEG;
const PITCH_MAX = 89 * DEG;
const DIST_MIN = 10;
const DIST_MAX = 180;
const ZOOM_FACTOR = 1.12;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export function resetOrbit(s: OrbitState, p: V3, headingRad: number, keep?: { pitch: number; dist: number }): void {
  s.follow = true;
  s.tx = p.x; s.ty = p.y; s.tz = p.z;
  s.yaw = -headingRad;
  s.pitch = keep ? clamp(keep.pitch, PITCH_MIN, PITCH_MAX) : ORBIT_DEFAULT_PITCH;
  s.dist = keep ? clamp(keep.dist, DIST_MIN, DIST_MAX) : ORBIT_DEFAULT_DIST;
}

export function orbitBy(s: OrbitState, dxPx: number, dyPx: number): void {
  s.yaw -= dxPx * 0.008;
  s.pitch = clamp(s.pitch + dyPx * 0.006, PITCH_MIN, PITCH_MAX);
}

/** Pan on the ground plane; clears follow. */
export function panBy(s: OrbitState, dxPx: number, dyPx: number, viewH: number): void {
  s.follow = false;
  const k = (s.dist / Math.max(1, viewH)) * 1.1;
  const sy = Math.sin(s.yaw);
  const cy = Math.cos(s.yaw);
  // right = (cos yaw, 0, -sin yaw); forward = (-sin yaw, 0, -cos yaw)
  s.tx += cy * -dxPx * k + -sy * dyPx * k;
  s.tz += -sy * -dxPx * k + -cy * dyPx * k;
}

/**
 * Wheel zoom: distance *= 1.12^notches (positive = out), clamped. When not
 * following and `hit` (the cursor ray on the target-height plane) is given,
 * the target moves so that hit stays under the cursor.
 */
export function zoomAt(s: OrbitState, notches: number, hit: V3 | null): void {
  const old = s.dist;
  const nd = clamp(old * Math.pow(ZOOM_FACTOR, notches), DIST_MIN, DIST_MAX);
  if (nd === old) return;
  if (!s.follow && hit) {
    const r = nd / old;
    s.tx = hit.x + (s.tx - hit.x) * r;
    s.ty = hit.y + (s.ty - hit.y) * r;
    s.tz = hit.z + (s.tz - hit.z) * r;
  }
  s.dist = nd;
}

export function followTo(s: OrbitState, p: V3): void {
  if (!s.follow) return;
  s.tx = p.x; s.ty = p.y; s.tz = p.z;
}

export function cameraPosition(s: OrbitState, out: V3): V3 {
  const cp = Math.cos(s.pitch);
  out.x = s.tx + s.dist * cp * Math.sin(s.yaw);
  out.y = s.ty + s.dist * Math.sin(s.pitch);
  out.z = s.tz + s.dist * cp * Math.cos(s.yaw);
  return out;
}
