/**
 * The camera on its chase boom at FULL zoom-out, pitched down through the steep angles, for the distance-rule continuity walks (fog origin, grass lattice centre, water anchor).
 *
 * The farthest zoom CameraController allows is CAMERA_FAR_LIMIT of HORIZONTAL distance, so the boom is CAMERA_FAR_LIMIT / cos(elevation) long: 38.6 m at 75 degrees, 64 m at about 81 degrees, about 100 m at the
 * steepest elevation the camera is held at (CAMERA_MAX_ELEVATION, 84.3 degrees; a request past it is clamped, which is why a walk to 88 degrees ends on a plateau). A normal player move (Raise / Lower or the mouse
 * pitch) walks through all of it.
 */
import { CAMERA_FAR_LIMIT, CAMERA_MAX_ELEVATION } from '../../packages/renderer/src/scene/RetailCamera.js';

export type V3 = [number, number, number];

/** One camera position per pitch step, the character fixed at `char`, the camera `yawDeg` around it. */
export function boomPitchWalk(char: readonly number[], opts: { yawDeg?: number; fromDeg?: number; toDeg?: number; stepDeg?: number } = {}): { cams: V3[]; offsets: number[] } {
  const { yawDeg = 30, fromDeg = 75, toDeg = 88, stepDeg = 0.05 } = opts;
  const y = (yawDeg * Math.PI) / 180;
  const cams: V3[] = [], offsets: number[] = [];
  for (let d = fromDeg; d <= toDeg + 1e-9; d += stepDeg) {
    const e = Math.min((d * Math.PI) / 180, CAMERA_MAX_ELEVATION); // the camera is never held steeper than this
    const h = CAMERA_FAR_LIMIT; // horizontal distance behind the character at full zoom-out
    const cam: V3 = [char[0] - Math.sin(y) * h, char[1] + h * Math.tan(e), char[2] - Math.cos(y) * h];
    cams.push(cam);
    offsets.push(Math.hypot(char[0] - cam[0], char[1] - cam[1], char[2] - cam[2]));
  }
  return { cams, offsets };
}

/** The point a frame measures its distance rule from: the camera plus the offset it wrote (zeros: the camera itself). */
export const originPoint = (cam: readonly number[], rel: readonly number[]): V3 => [cam[0] + rel[0], cam[1] + rel[1], cam[2] + rel[2]];

/**
 * The worst step-to-step jump of the measured point beyond what the camera's own step explains. The origin is either the character (fixed) or a point at most 64 m out along the line from the camera to it, so
 * between two steps it moves by at most about twice the camera's (3D) step; a hard switch between the character and the camera moves it by up to 64 m in ONE step. `axes` selects the coordinates of the
 * ORIGIN compared (the grass lattice centre is x and z only); the camera's step is always measured in all three.
 */
export function worstJump(cams: readonly V3[], origins: readonly V3[], axes: readonly number[] = [0, 1, 2]): number {
  let worst = 0;
  for (let i = 1; i < cams.length; i++) {
    const step = Math.hypot(cams[i][0] - cams[i - 1][0], cams[i][1] - cams[i - 1][1], cams[i][2] - cams[i - 1][2]);
    const move = Math.hypot(...axes.map((a) => origins[i][a] - origins[i - 1][a]));
    worst = Math.max(worst, move - 2 * step);
  }
  return worst;
}

/** The OLD rule, for the positive control only: the character's offset while it is within 64 m of the camera, none (the camera itself) past it. */
export function oldHardSwitchRel(char: readonly number[], cam: readonly number[]): V3 {
  const d: V3 = [char[0] - cam[0], char[1] - cam[1], char[2] - cam[2]];
  return Math.hypot(...d) <= 64 ? d : [0, 0, 0];
}

/** One camera position per yaw (72 by default), the character fixed, the boom at full zoom-out pitched `pitchDeg` down: the boom is CAMERA_FAR_LIMIT / cos(pitch) long, the horizontal part of it rotates, the vertical part does not. */
export function boomYawSweep(char: readonly number[], opts: { pitchDeg?: number; yawStepDeg?: number } = {}): V3[] {
  const { pitchDeg = 83, yawStepDeg = 5 } = opts;
  const e = Math.min((pitchDeg * Math.PI) / 180, CAMERA_MAX_ELEVATION), h = CAMERA_FAR_LIMIT;
  const cams: V3[] = [];
  for (let yd = 0; yd < 360; yd += yawStepDeg) { const y = (yd * Math.PI) / 180; cams.push([char[0] - Math.sin(y) * h, char[1] + h * Math.tan(e), char[2] - Math.cos(y) * h]); }
  return cams;
}

/** The first revision's clamp, for the positive control only: the whole offset scaled to 64 m long (it scales the rotating horizontal part too, so the origin swings with the yaw). */
export function proportionalClampRel(char: readonly number[], cam: readonly number[]): V3 {
  const d: V3 = [char[0] - cam[0], char[1] - cam[1], char[2] - cam[2]];
  const len = Math.hypot(...d);
  const k = len <= 64 ? 1 : 64 / len;
  return [d[0] * k, d[1] * k, d[2] * k];
}

/** The largest spread (max - min) over the points on each axis. */
export function spread(points: readonly V3[], axes: readonly number[] = [0, 1, 2]): number {
  return Math.max(...axes.map((a) => Math.max(...points.map((p) => p[a])) - Math.min(...points.map((p) => p[a]))));
}
