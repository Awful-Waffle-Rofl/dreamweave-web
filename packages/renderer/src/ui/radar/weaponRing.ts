/**
 * Radar weapon range ring: the ring sits at the wielded missile weapon's real range (from its appraised
 * WeaponProfile), else RING_DEFAULT_METERS. A placeholder velocity (an un-estimated 1.0 or 0, see
 * appraisedMissileVelocity) is "no velocity stored", so it keeps the default ring.
 */
import { EquipMask, getMaxMissileRange, missileVelocityKnown } from '@ac/shared';
import type { EquippedItem } from '@ac/shared';

export interface WeaponProfileRaw { maxVelocity: number; estimated: number }

export const RING_DEFAULT_METERS = 75;

/** The launcher or thrown weapon in the missile slot (same test as CombatAmmoCount's pick), else null. */
export function wieldedMissileGuid(equipped: readonly EquippedItem[]): number | null {
  const launcher = equipped.find((e) => (e.slot & EquipMask.MissileWeapon) !== 0);
  return launcher ? launcher.id : null;
}

export function weaponRingMeters(equipped: readonly EquippedItem[], profiles: ReadonlyMap<number, WeaponProfileRaw>): number {
  const guid = wieldedMissileGuid(equipped);
  if (guid === null) return RING_DEFAULT_METERS;
  const p = profiles.get(guid);
  if (!p || !missileVelocityKnown(p.maxVelocity, p.estimated)) return RING_DEFAULT_METERS;
  return getMaxMissileRange(p.maxVelocity);
}

/** The wielded missile weapon's guid when it has no profile and was not asked for yet (recorded in `requested`), else null. */
export function appraisalToRequest(
  equipped: readonly EquippedItem[],
  profiles: ReadonlyMap<number, WeaponProfileRaw>,
  requested: Set<number>,
): number | null {
  const guid = wieldedMissileGuid(equipped);
  if (guid === null || profiles.has(guid) || requested.has(guid)) return null;
  requested.add(guid);
  return guid;
}
