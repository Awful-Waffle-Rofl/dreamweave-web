/**
 * BUG.melee-cylinder-distance-ignores-height — ACE's real CylinderDistance
 * (Physics/Common/Position.cs:100-114, NOT the StickyManager-only
 * CylinderDistanceNoZ at :133-137) is:
 *
 *   offset = otherPos - pos                      (full 3D offset)
 *   reach  = offset.Length() - (radius + otherRadius)
 *   diffZ  = pos.Z <= otherPos.Z
 *              ? otherPos.Z - (pos.Z + height)
 *              : pos.Z - (otherPos.Z + otherHeight)
 *   if diffZ > 0 && reach > 0:  sqrt(diffZ² + reach²)
 *   if diffZ < 0 && reach < 0: -sqrt(diffZ² + reach²)
 *   else:                       reach
 *
 * `dx`/`dy`/`dz` are the target-minus-attacker offset in Three.js axes
 * (dy = AC's Z/height axis, matching getMissileTargetDistance's convention).
 * `attackerHeight`/`targetHeight` are each entity's SetupModel.height * scale
 * (PhysicsObj.GetHeight()) — the collision cylinder's height, not eye height.
 */
export function getMeleeCylinderDistance(
  dx: number,
  dy: number,
  dz: number,
  attackerRadius: number,
  attackerHeight: number,
  targetRadius: number,
  targetHeight: number,
): number {
  const offsetLength = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const reach = offsetLength - (attackerRadius + targetRadius);
  const diffZ = dy >= 0
    ? dy - attackerHeight
    : -dy - targetHeight;
  if (diffZ > 0 && reach > 0) return Math.sqrt(diffZ * diffZ + reach * reach);
  if (diffZ < 0 && reach < 0) return -Math.sqrt(diffZ * diffZ + reach * reach);
  return reach;
}
