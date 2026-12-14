/** Where a combat overlay hangs: the world point over a creature's head, and its place on the screen. */
import { worldToNdcInto, type CameraMatrices, type PointOut } from '@ac/world-geom/cameraMatrices.js';
import { nametagHeight, nametagObjectHeight } from '../../scene/Nametags.js';
import { FIRST_PERSON_ANCHOR_Y } from './constants.js';
import type { Vec3Like } from './types.js';

export interface ScreenPoint { x: number; y: number; visible: boolean }

/** Height of the head anchor above the object's origin: the Nametags rule, not a copy of it. */
export function headLiftM(physicsHeight: number | undefined, drawnHeight: number, heritage?: number): number {
  return nametagHeight(nametagObjectHeight(physicsHeight, drawnHeight), heritage);
}

const NDC_LIMIT = 1.1;

/**
 * Projects a world point to CSS pixels in `out`, with no allocation (`scratch` is the caller's). The camera's
 * matrices must be current. False, with `out.visible` false, when the point is behind the camera or well off screen.
 */
export function projectToScreen(
  world: Vec3Like, camera: CameraMatrices, vw: number, vh: number, scratch: PointOut, out: ScreenPoint,
): boolean {
  worldToNdcInto(scratch, camera, world.x, world.y, world.z);
  const ok = scratch.z <= 1 && Math.abs(scratch.x) <= NDC_LIMIT && Math.abs(scratch.y) <= NDC_LIMIT
    && Number.isFinite(scratch.x) && Number.isFinite(scratch.y);
  out.visible = ok;
  if (ok) {
    out.x = (scratch.x * 0.5 + 0.5) * vw;
    out.y = (-scratch.y * 0.5 + 0.5) * vh;
  }
  return ok;
}

/** First person: the player's own numbers sit at a fixed point, centred, 40% down the viewport. */
export function firstPersonAnchor(vw: number, vh: number, out: ScreenPoint): void {
  out.x = vw * 0.5;
  out.y = vh * FIRST_PERSON_ANCHOR_Y;
  out.visible = true;
}
