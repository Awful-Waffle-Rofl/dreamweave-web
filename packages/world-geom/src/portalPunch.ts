/**
 * Portal punch rule and constants (three-free), shared by the three.js renderer and the acgl2 renderer.
 * The meshes and materials that use them stay in the renderer's world/PortalPunch.ts.
 */

/** The stencil bit the punch writes and terrain tests. */
export const PORTAL_PUNCH_STENCIL_BIT = 0x80;

/**
 * DrawPortalPolyInternal's z for the punch pass (maxZ1 = 7, bit 0 set):
 * ___real_3f7fffef = 0.99999899 in D3D's [0, 1] depth range, i.e.
 * 2·z − 1 in GL's [−1, 1] NDC.
 */
export const PORTAL_PUNCH_D3D_Z = 0.99999899;

/** DrawPortalPolyInternal's guard constants (±12.0, ___real_4028000000000000). */
const RETAIL_PORTAL_EDGE = 12;

interface Vec3 { x: number; y: number; z: number }

/**
 * DrawPortalPolyInternal skips a portal polygon whose vertices ALL lie on
 * x = 12, x = −12, y = 12 or y = −12 (model-local coords). True when the
 * polygon is drawn.
 */
export function retailPortalPunchDrawn(localVerts: readonly Vec3[]): boolean {
  if (localVerts.length === 0) return false;
  let allXPos = true, allXNeg = true, allYPos = true, allYNeg = true;
  for (const v of localVerts) {
    if (v.x !== RETAIL_PORTAL_EDGE) allXPos = false;
    if (v.x !== -RETAIL_PORTAL_EDGE) allXNeg = false;
    if (v.y !== RETAIL_PORTAL_EDGE) allYPos = false;
    if (v.y !== -RETAIL_PORTAL_EDGE) allYNeg = false;
  }
  return !allXPos && !allXNeg && !allYPos && !allYNeg;
}
