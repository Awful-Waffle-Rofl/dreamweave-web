/**
 * DreamWeave fork: which objects the automation may treat as attackable: Auto Fight, the walker, and RynthLink's attack
 * actions (its targeted casts do not ask; the server refuses a harmful one).
 *
 * The server sends one friendly creature with the Attackable flag and no pet owner: the Allegiance Avatar that fights beside
 * its members in the Gauntlet and the private world events. The flag is there so the client lets a player heal and buff it
 * (ACE GauntletAvatarFighter.ClientAttackable); every player attack on it is refused (Player.CanDamage, RefusesPlayerHarm).
 * On the wire it therefore reads as a monster, and only its weenie class id tells it apart: the yellow radar colour it
 * carries is also worn by real enemies (the Guardian Statues, for example).
 *
 * The player's own targeting keeps using isObjectAttackable, so the Avatar can still be selected and healed by hand.
 */
import { isObjectAttackable, type AttackableTarget } from '../../input/InteractionSystem.js';

/** ACE GauntletAvatarFighter.FighterWcid (Content/sql/weenies/1008504 Allegiance Avatar (Gauntlet).sql). */
export const ALLEGIANCE_AVATAR_FIGHTER_WCID = 1008504;

/** isObjectAttackable for the automation: never a friendly the server only describes as attackable. */
export function isAutomationTarget(o: AttackableTarget & { weenieClassId: number }, playerFlags = 0): boolean {
  return o.weenieClassId !== ALLEGIANCE_AVATAR_FIGHTER_WCID && isObjectAttackable(o, playerFlags);
}
