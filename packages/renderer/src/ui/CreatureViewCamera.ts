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

/**
 * Kept ONLY for the GL smoke page (tools/lib/acgl2-smoke-page.ts compares acgl2's offscreen readback with this encode of the retired three.js path; that page is
 * C13b's, delete both together). No front door or in-game view calls it any more: acgl2's readback is already display-encoded.
 */
const LINEAR_TO_SRGB_BYTE: Uint8Array = (() => {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    lut[i] = Math.round(Math.min(1, Math.max(0, s)) * 255);
  }
  return lut;
})();

/**
 * Copy a `readRenderTargetPixels` buffer (bottom-up rows, linear RGB) into
 * top-down canvas ImageData, encoding RGB to sRGB as the on-screen
 * framebuffer would. Alpha is coverage and passes through unchanged.
 */
export function copyRenderTargetToImageData(pixels: Uint8Array, width: number, height: number, out: Uint8ClampedArray): void {
  const row = width * 4;
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * row;
    const dst = y * row;
    for (let i = 0; i < row; i += 4) {
      out[dst + i] = LINEAR_TO_SRGB_BYTE[pixels[src + i]];
      out[dst + i + 1] = LINEAR_TO_SRGB_BYTE[pixels[src + i + 1]];
      out[dst + i + 2] = LINEAR_TO_SRGB_BYTE[pixels[src + i + 2]];
      out[dst + i + 3] = pixels[src + i + 3];
    }
  }
}
