/**
 * Retail's far zoom limit as a function of the camera pitch (CameraController.zoomTick: a Farther step is refused when
 * `boom * cos(orbitElevation) > CAMERA_FAR_LIMIT`, with orbitElevation = DEFAULT_VIEWER_ELEVATION - pitch). Raise/Lower change the pitch
 * without rechecking it, so a boom can be held at a pitch the zoom could not have reached; a scenario pins the pitch first and then zooms.
 */
import { CAMERA_FAR_LIMIT, DEFAULT_VIEWER_ELEVATION } from '../../scene/RetailCamera.js';

/** The longest boom (metres) the zoom can reach at `pitchRad` (+ up); Infinity when the viewer is level with or above the pivot line (cos <= 0). */
/** The default CameraController pitch limits (radians), applied by the pin before the zoom. */
export const DEFAULT_MIN_PITCH = -Math.PI / 2 + 0.1;
export const DEFAULT_MAX_PITCH = Math.PI / 2 - 0.1;

/** `pitchRad` clamped to the camera's pitch limits, as the pin applies it. */
export function clampPitch(pitchRad: number): number {
  return Math.max(DEFAULT_MIN_PITCH, Math.min(DEFAULT_MAX_PITCH, pitchRad));
}

export function farLimitBoom(pitchRad: number): number {
  const c = Math.cos(DEFAULT_VIEWER_ELEVATION - clampPitch(pitchRad));
  return c > 0 ? CAMERA_FAR_LIMIT / c : Infinity;
}
