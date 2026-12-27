/**
 * Square radar view math (pure functions, no DOM). Conventions match
 * blipScreenPosition in ../RadarBlips.ts: dx metres east, dz metres SOUTH,
 * heading in compass radians (0 = north, clockwise), canvas y grows down.
 */

import { TOOLBAR_WIDTH } from '../FloatyWindowModel.js';

export const RADAR_ZOOM_MIN = 10;
export const RADAR_ZOOM_MAX = 200;
export const RADAR_ZOOM_DEFAULT = 75;
export const RADAR_ZOOM_STEP = 1.15;

export const RADAR_SIZE_MIN = 120;
export const RADAR_SIZE_MAX = 480;
/** As wide as the toolbar and the panels, so the lower-right column lines up. */
export const RADAR_SIZE_DEFAULT = TOOLBAR_WIDTH;
/** The side at which the zoom is the view radius. It fixes the map scale, whatever the default side is. */
export const RADAR_ZOOM_REF_SIZE = 180;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Zoom by `notches` wheel notches (signed like deltaY: positive zooms out; fractions for a touchpad), clamped. */
export function zoomAfterNotches(viewRadius: number, notches: number): number {
  if (notches === 0 || !Number.isFinite(notches)) return viewRadius;
  return clamp(viewRadius * RADAR_ZOOM_STEP ** notches, RADAR_ZOOM_MIN, RADAR_ZOOM_MAX);
}

/** Wheel zoom: deltaY > 0 zooms out (larger radius), < 0 zooms in, 0 unchanged; one step per call. */
export function zoomAfterWheel(viewRadius: number, deltaY: number): number {
  return zoomAfterNotches(viewRadius, Math.sign(deltaY));
}

/**
 * World offset to canvas px with the heading already turned into cos/sin of -heading and ppm = half / viewRadius
 * (a per-frame caller hoists both). Writes `out` and returns true, or returns false (out untouched) outside the
 * square [0, 2*half]. Allocation-free.
 */
export function projectBlipRotatedInto(
  out: { x: number; y: number }, dx: number, dz: number,
  cosNegH: number, sinNegH: number, ppm: number, half: number,
): boolean {
  const rx = dx * cosNegH - dz * sinNegH;
  const rz = dx * sinNegH + dz * cosNegH;
  const x = half + rx * ppm;
  const y = half + rz * ppm;
  if (x < 0 || x > 2 * half || y < 0 || y > 2 * half) return false;
  out.x = x;
  out.y = y;
  return true;
}

/** projectBlip writing into `out` (true when inside the square). Allocation-free. */
export function projectBlipInto(
  out: { x: number; y: number }, dx: number, dz: number, headingRad: number, viewRadius: number, half: number,
): boolean {
  return projectBlipRotatedInto(out, dx, dz, Math.cos(-headingRad), Math.sin(-headingRad), half / viewRadius, half);
}

/**
 * World offset to canvas px, centre at (half, half), view radius mapped to
 * `half` px. Not truncated. Null when outside the square [0, 2*half].
 */
export function projectBlip(
  dx: number, dz: number, headingRad: number, viewRadius: number, half: number,
): { x: number; y: number } | null {
  const out = { x: 0, y: 0 };
  return projectBlipInto(out, dx, dz, headingRad, viewRadius, half) ? out : null;
}

/** Feed range so the feed's circle covers the square's corners. */
export function feedRangeFor(viewRadius: number): number {
  return viewRadius * Math.SQRT2;
}

/** compassEdgePoint writing into `out`. Allocation-free. */
export function compassEdgeInto(
  out: { x: number; y: number }, dirEast: number, dirSouth: number, headingRad: number, half: number, inset: number,
): void {
  const cosH = Math.cos(-headingRad);
  const sinH = Math.sin(-headingRad);
  const rx = dirEast * cosH - dirSouth * sinH;
  const rz = dirEast * sinH + dirSouth * cosH;
  const m = Math.max(Math.abs(rx), Math.abs(rz));
  if (m === 0) { out.x = half; out.y = half; return; }
  const t = (half - inset) / m;
  out.x = half + rx * t;
  out.y = half + rz * t;
}

/** Where the ray from the centre toward a world direction meets the square inset by `inset` px. */
export function compassEdgePoint(
  dirEast: number, dirSouth: number, headingRad: number, half: number, inset: number,
): { x: number; y: number } {
  const out = { x: 0, y: 0 };
  compassEdgeInto(out, dirEast, dirSouth, headingRad, half, inset);
  return out;
}

/**
 * Drag the bottom-left grip: the top-right corner stays fixed, size follows the
 * dominant pointer axis (left or down grows, right or up shrinks; ties use the x axis). Result is clamped to size limits and the screen.
 */
export function resizeFromBottomLeft(
  start: { left: number; top: number; size: number },
  pointerDx: number, pointerDy: number, screenW: number, screenH: number,
): { left: number; top: number; size: number } {
  const right = Math.min(start.left + start.size, screenW);
  const growX = -pointerDx;
  const growY = pointerDy;
  const delta = Math.abs(growX) >= Math.abs(growY) ? growX : growY;
  let size = clamp(start.size + delta, RADAR_SIZE_MIN, RADAR_SIZE_MAX);
  size = Math.min(size, right, Math.max(RADAR_SIZE_MIN, screenH - start.top));
  return { left: right - size, top: start.top, size };
}
