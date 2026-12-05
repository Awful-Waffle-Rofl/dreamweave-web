/**
 * DreamWeave world pins: pure placement and distance text. No scene objects.
 * World axes follow serverPositionToWorld: x east, y height, z grows NORTH (AC y), so a bearing takes dzSouth = -dz.
 */
import { cellIndexOf, isInteriorCellIndex } from '@ac/shared';
import { serverPositionToWorld } from '../../world/PositionCorrection.js';
import { PinFlag, type PinEntry } from './pinWire.js';

/** Slot colours, index = slot - 1. Initial values, tuned in-game with the owner. */
export const PIN_COLORS: readonly string[] = ['#ff4a4a', '#4a9bff', '#46e07a', '#ffc23a', '#b46bff'];

/** Beyond this horizontal distance (metres) a beam is drawn at a clamped point along the bearing. */
export const PIN_FAR_DISTANCE = 1500;

export interface Vec3 { x: number; y: number; z: number }

/** Pin position in three.js world axes. */
export function pinWorld(e: PinEntry): Vec3 {
  const w = serverPositionToWorld(e.cellId, e.x, e.y);
  return { x: w.worldX, y: e.z, z: w.worldZ };
}

/** True when a beam should be drawn: not hidden, not indoor, not another realm, and the viewer is outdoors. */
export function beamVisible(e: PinEntry, viewerIndoors: boolean): boolean {
  if (viewerIndoors) return false;
  return (e.flags & (PinFlag.Hidden | PinFlag.Indoor | PinFlag.OtherRealm)) === 0;
}

/** Whether a cell id is an interior cell (for callers deciding viewerIndoors). */
export function isInteriorCell(cellId: number): boolean {
  return isInteriorCellIndex(cellIndexOf(cellId));
}

/**
 * Where to draw a beam. Within min(PIN_FAR_DISTANCE, 0.8 * cameraFar) horizontally the true position is used;
 * beyond it the point sits on that limit along the horizontal bearing and keeps the pin's own Y.
 * `distance` is always the true 3D distance, for the label.
 */
export function beamPlacement(
  viewer: Vec3, pin: Vec3, cameraFar: number,
): { x: number; y: number; z: number; distance: number; far: boolean } {
  const dx = pin.x - viewer.x;
  const dz = pin.z - viewer.z;
  const horiz = Math.hypot(dx, dz);
  const distance = Math.hypot(dx, pin.y - viewer.y, dz);
  const limit = Math.min(PIN_FAR_DISTANCE, 0.8 * cameraFar);
  if (horiz <= limit) return { x: pin.x, y: pin.y, z: pin.z, distance, far: false };
  const k = limit / horiz;
  return { x: viewer.x + dx * k, y: pin.y, z: viewer.z + dz * k, distance, far: true };
}

/** `312 m` under 1000, else `1.4 km`. */
export function formatPinDistance(metres: number): string {
  const rounded = Math.round(metres);
  if (rounded < 1000) return `${rounded} m`;
  return `${(metres / 1000).toFixed(1)} km`;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

/** 8-way compass bearing from metres east and metres SOUTH. */
export function bearing8(dxEast: number, dzSouth: number): typeof COMPASS[number] {
  const deg = (Math.atan2(dxEast, -dzSouth) * 180) / Math.PI;
  return COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
}
