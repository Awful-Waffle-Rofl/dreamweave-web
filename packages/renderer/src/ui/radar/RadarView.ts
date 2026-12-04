/**
 * Square radar view math (pure functions, no DOM). Conventions match
 * blipScreenPosition in ../RadarBlips.ts: dx metres east, dz metres SOUTH,
 * heading in compass radians (0 = north, clockwise), canvas y grows down.
 */

export const RADAR_ZOOM_MIN = 10;
export const RADAR_ZOOM_MAX = 200;
export const RADAR_ZOOM_DEFAULT = 75;
export const RADAR_ZOOM_STEP = 1.15;

export const RADAR_SIZE_MIN = 120;
export const RADAR_SIZE_MAX = 480;
export const RADAR_SIZE_DEFAULT = 180;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Wheel zoom: deltaY > 0 zooms out (larger radius), < 0 zooms in, 0 unchanged. */
export function zoomAfterWheel(viewRadius: number, deltaY: number): number {
  if (deltaY === 0) return viewRadius;
  const next = deltaY > 0 ? viewRadius * RADAR_ZOOM_STEP : viewRadius / RADAR_ZOOM_STEP;
  return clamp(next, RADAR_ZOOM_MIN, RADAR_ZOOM_MAX);
}

/** Rotate a world offset into the player's frame (same rotation as blipScreenPosition). */
function rotateIntoPlayerFrame(dx: number, dz: number, headingRad: number): { rx: number; rz: number } {
  const cosH = Math.cos(-headingRad);
  const sinH = Math.sin(-headingRad);
  return { rx: dx * cosH - dz * sinH, rz: dx * sinH + dz * cosH };
}

/**
 * World offset to canvas px, centre at (half, half), view radius mapped to
 * `half` px. Not truncated. Null when outside the square [0, 2*half].
 */
export function projectBlip(
  dx: number, dz: number, headingRad: number, viewRadius: number, half: number,
): { x: number; y: number } | null {
  const { rx, rz } = rotateIntoPlayerFrame(dx, dz, headingRad);
  const ppm = half / viewRadius;
  const x = half + rx * ppm;
  const y = half + rz * ppm;
  if (x < 0 || x > 2 * half || y < 0 || y > 2 * half) return null;
  return { x, y };
}

/** Feed range so the feed's circle covers the square's corners. */
export function feedRangeFor(viewRadius: number): number {
  return viewRadius * Math.SQRT2;
}

/** Where the ray from the centre toward a world direction meets the square inset by `inset` px. */
export function compassEdgePoint(
  dirEast: number, dirSouth: number, headingRad: number, half: number, inset: number,
): { x: number; y: number } {
  const { rx, rz } = rotateIntoPlayerFrame(dirEast, dirSouth, headingRad);
  const m = Math.max(Math.abs(rx), Math.abs(rz));
  if (m === 0) return { x: half, y: half };
  const t = (half - inset) / m;
  return { x: half + rx * t, y: half + rz * t };
}

/**
 * Drag the bottom-left grip: the top-right corner stays fixed, size follows the
 * dominant pointer axis (left or down grows, right or up shrinks; ties use the x axis). Result is clamped to size limits and the screen.
 */
export function resizeFromBottomLeft(
  start: { left: number; top: number; size: number },
  pointerDx: number, pointerDy: number, screenW: number, screenH: number,
): { left: number; top: number; size: number } {
  const right = start.left + start.size;
  const growX = -pointerDx;
  const growY = pointerDy;
  const delta = Math.abs(growX) >= Math.abs(growY) ? growX : growY;
  let size = clamp(start.size + delta, RADAR_SIZE_MIN, RADAR_SIZE_MAX);
  size = Math.min(size, right, Math.max(RADAR_SIZE_MIN, screenH - start.top));
  size = Math.max(size, Math.min(RADAR_SIZE_MIN, size));
  return { left: right - size, top: start.top, size };
}
