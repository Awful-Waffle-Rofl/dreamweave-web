/**
 * DreamWeave quest direction marker: the pure screen math (no DOM, no three). The marker is a screen-space HUD element for the
 * tracked quest pin, so it still shows when walls or doors hide the beam. A target in view gets a diamond at its projected point;
 * a target off-screen or behind the camera gets an arrow clamped to an inset edge of the viewport, pointing toward it.
 */

/** Nearer than this (metres, 3D) the marker hides: the player is at the target. */
export const QUEST_DIRECTION_HIDE_RADIUS = 4;
/** The marker's centre keeps this many pixels from every viewport edge. */
export const QUEST_DIRECTION_EDGE_INSET = 48;
/** Metres above the pin's ground point the in-view diamond is drawn (so it floats over a doorway or NPC, not in the floor). */
export const QUEST_DIRECTION_LIFT = 2;

export type QuestDirectionKind = 'hidden' | 'inview' | 'edge';

/** Reused result: `x`, `y` are CSS pixels from the viewport's top-left; `angle` is the arrow's heading in radians (0 = right, pi/2 = down). */
export interface QuestDirectionPlacement {
  kind: QuestDirectionKind;
  x: number;
  y: number;
  angle: number;
}

export function makePlacement(): QuestDirectionPlacement { return { kind: 'hidden', x: 0, y: 0, angle: 0 }; }

/** True when the marker is wanted at `distance` metres: beyond the hide radius. */
export function questDirectionWanted(distance: number, hideRadius: number = QUEST_DIRECTION_HIDE_RADIUS): boolean {
  return distance > hideRadius;
}

/**
 * Place a target given in the camera's VIEW space (x right, y up, the camera looks down -z), with the projection's focal terms
 * `p0` and `p5` (projectionMatrix.elements[0] and [5]: 1/(aspect*tan(fov/2)) and 1/tan(fov/2)). Writes into `out` and returns it.
 *
 * In front (z < 0) and inside the inset viewport: kind 'inview' at the projected pixel. Otherwise kind 'edge': the direction from the
 * viewport centre toward the target (for a target behind the camera the view-space (x, y) direction is used unprojected, which is
 * the projected vector flipped, so the arrow points the way to turn), scaled to meet the inset rectangle. Directly behind
 * (x and y both ~0) the arrow points down, at the lower edge. `viewInset` is the inset that counts as in view when the arrows stand on
 * a ring further in than that.
 */
export function placeDirection(
  vx: number, vy: number, vz: number, p0: number, p5: number,
  width: number, height: number, inset: number, out: QuestDirectionPlacement, viewInset: number = inset,
): QuestDirectionPlacement {
  const cx = width / 2, cy = height / 2;
  const halfW = Math.max(cx - inset, 1), halfH = Math.max(cy - inset, 1);
  let dx: number, dy: number; // pixel offset from the centre, y down
  if (vz < 0) {
    const inv = -1 / vz;
    dx = vx * p0 * inv * cx;
    dy = -vy * p5 * inv * cy;
    if (Math.abs(dx) <= Math.max(cx - viewInset, 1) && Math.abs(dy) <= Math.max(cy - viewInset, 1)) {
      out.kind = 'inview'; out.x = cx + dx; out.y = cy + dy; out.angle = 0;
      return out;
    }
  } else {
    dx = vx * p0 * cx;
    dy = -vy * p5 * cy;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) { dx = 0; dy = 1; }
  }
  const ax = Math.abs(dx), ay = Math.abs(dy);
  const t = Math.min(ax > 1e-9 ? halfW / ax : Infinity, ay > 1e-9 ? halfH / ay : Infinity);
  out.kind = 'edge';
  out.x = cx + dx * t;
  out.y = cy + dy * t;
  out.angle = Math.atan2(dy, dx);
  return out;
}
