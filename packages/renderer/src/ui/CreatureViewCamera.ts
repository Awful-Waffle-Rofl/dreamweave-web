/**
 * CORE.18.f — the one camera + heading convention for the UI's own 3D views
 * (UIElement_Viewport / CreatureMode): the inventory paperdoll 0x100001d5,
 * the chargen appearance / summary views (gmCG3DView) and the examine
 * portrait (BasicCreatureExamineUI).
 *
 * The views are drawn by acgl2's creature views (dreamweave/acgl2/creatureViews.ts), whose
 * camera takes the retail AC position directly; what stays here is the shared constants
 * and the AC-to-GameUI mapping:
 *
 *  - the retail camera position (AC metres, z up) maps with `acToThree`;
 *  - every retail view sets direction (0, 0, 0) (CreatureMode::
 *    SetCameraDirection @ 00453730: euler_set_rotate(0,0,0) — look along the
 *    frame's +y, level), i.e. three +z;
 *  - the figure's heading goes through Frame::set_heading @ 00535e40
 *    (forward = (sin h, cos h, 0), h in degrees: 0 north, 90 east); the
 *    model faces three +z (AC +y) at rotation.y 0, so rotation.y = h in
 *    radians (verification/core17kbbac/yaw-probe: rotation 0 shows the face
 *    to a camera on +z, π/2 turns it to +x);
 *  - CreatureMode's FOV is m_fFOVRadians = π/4, vertical (CreatureMode ctor
 *    @ 00454390, Render::SetFOVInternal @ 0054b340 derives vdst from the
 *    viewport height).
 */

/** An AC-frame vector (x east/right, y north/forward, z up). */
export type AcVec3 = readonly [number, number, number];

/** CreatureMode::m_fFOVRadians — π/4, vertical. */
export const CREATURE_MODE_FOV_RADIANS = 0.7853982;
export const CREATURE_MODE_FOV_DEGREES = 45;

/** Render::SetFOVRad @ 0054b2d0 — znear = 0.1. */
export const CREATURE_MODE_NEAR = 0.1;

/** AC (x, y, z) → three (x, z, y) — the world's own mapping (SetupModelRenderer). */
export function acToThree(v: AcVec3): [number, number, number] {
  return [v[0], v[2], v[1]];
}

/**
 * AC heading (degrees, Frame::set_heading: 0 = +y, 90 = +x, clockwise seen
 * from above) → the model's three.js rotation.y. Heading 180 (facing a
 * camera due south, the retail views' arrangement) is π.
 */
export function headingToModelYaw(headingDegrees: number): number {
  return (headingDegrees * Math.PI) / 180;
}

/** BasicCreatureExamineUI::Init @ 004ab9c0 — CPhysicsObj::set_heading(191.3679). */
export const EXAMINE_HEADING_DEG = 191.3679;
/** BasicCreatureExamineUI::Init — SetLight(DISTANT_LIGHT, 2.0, (0.3, 1.9, 0.65)). */
export const EXAMINE_LIGHT_INTENSITY = 2.0;
export const EXAMINE_LIGHT_DIRECTION: AcVec3 = [0.3, 1.9, 0.65];
/** 0x3f9a827a — 1 / (2·tan(π/8)): the distance that fits a height into CreatureMode's vertical FOV. */
export const EXAMINE_FIT_FACTOR = 1.2071068;

/**
 * BasicCreatureExamineUI::Init's camera: from the headed clone's bounding
 * box (AC min/max), fit the box's height — or its width scaled to the
 * viewport's aspect when that is the larger — into the vertical FOV, and
 * stand that far back from the box's front face (centre.y − depth/2), at
 * the box centre, looking +y.
 */
export function examineCameraPosition(
  min: AcVec3, max: AcVec3, width: number, height: number,
): [number, number, number] {
  const sx = max[0] - min[0];
  const sy = max[1] - min[1];
  let sz = max[2] - min[2];
  const aspect = height / width;
  if (sz / sx < aspect) sz = sx * aspect;
  const fit = sz * EXAMINE_FIT_FACTOR;
  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const cz = (min[2] + max[2]) / 2;
  return [cx, cy - (fit + sy * 0.5), cz];
}
