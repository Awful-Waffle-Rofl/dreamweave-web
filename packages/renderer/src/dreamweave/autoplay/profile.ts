/**
 * DreamWeave fork, auto-play: the routine profile Auto Fight (and Patrol) runs, built in memory each time it is
 * turned on and never stored. VirindiTank's generated [Default] macro profile (ui/automation/VTankWindow.ts: the
 * template plus generateLoadout's Items and Consumables), with buffing and looting off unless asked for (`assist`: the
 * panel's Buff and Loot switches, agent/macro/assist.ts) and Monster Range the largest engage range the loadout can produce; the engage filter (engage.ts) narrows it per target to the
 * style in use. Navigation only with a patrol route.
 *
 * `weapon` (weaponPick.ts): the one weapon the run fights with, named on the Monsters tab's <DEFAULT> row (by name and
 * object id), so VTank's <AUTO> weapon ladder never picks another carried weapon per monster. `offhand`: the primary
 * set's offhand (a shield or a dual-wield weapon), named on the same row by name and id, so the macro keeps it worn
 * (combatPlan equipFor puts it back if it comes off; isTwoHanded drops it beside a two-handed weapon). The planner finds
 * it among everything carried (combatPlan findItem), so it needs no Items-tab entry.
 */
import { emptyVtankData, type Route, type RoutineProfile } from '@ac/shared';
import { buffAssistSettings, lootAssistSettings } from '../../agent/macro/assist.js';
import type { Loadout } from '../../agent/macro/defaultLoadout.js';
import type { AutoPlayAssist } from './controller.js';
import { MELEE_ENGAGE_M } from './engage.js';

export const AUTO_PROFILE_NAME = 'DreamWeave Auto';

/** The auto profile's UseSpecialAmmo: None (VTank's default), so no special ammunition is fired (weaponPick.ts counts by it). */
export const AUTO_USE_SPECIAL_AMMO = 0;

export function buildAutoProfile(loadout: Loadout, patrol?: Route, opts: {
  combat?: boolean; maxEngageM?: number; weapon?: { name: string; id: number }; offhand?: { name: string; id: number };
  /** Buff and Loot; absent: both off. */
  assist?: AutoPlayAssist;
  /** The caster the buff assist prefers when none is in hand (the run's own wand). */
  buffWandId?: number;
} = {}): RoutineProfile {
  const buff = opts.assist?.buff === true;
  // Loot needs kills: a run that does not fight (Nav only) loots nothing.
  const loot = opts.combat !== false ? opts.assist?.loot ?? null : null;
  const attackDistance = Math.max(MELEE_ENGAGE_M, opts.maxEngageM ?? MELEE_ENGAGE_M);
  const vtank = emptyVtankData();
  const w = opts.weapon;
  const off = opts.offhand;
  if (w) {
    vtank.monsters = vtank.monsters.map((row) => (row.name !== '<DEFAULT>' ? row
      : { ...row, weapon: w.name, weaponId: w.id >>> 0, ...(off ? { offhand: off.name, offhandId: off.id >>> 0 } : {}) }));
  }
  return {
    name: AUTO_PROFILE_NAME,
    modules: { buffs: buff, vitals: true, combat: opts.combat !== false, looting: !!loot, navigation: !!patrol, inventory: false, service: false },
    initialState: 'Default',
    states: [{ name: 'Default', rules: [] }],
    loot: loot ?? [],
    buffSets: [],
    routes: patrol ? [patrol] : [],
    ...(patrol ? { navRoute: patrol.name } : {}),
    macro: true,
    ruleFiring: 'once',
    // AutoCraftItems off: VTank's item crafting is replaced by the macro's ammoCraftStep (DreamWeaveAmmoCraft, vtMacro.ts).
    // AutoAttackPower and UseRecklessness off: every swing and shot takes the power / accuracy bar the player set (attackPower.ts
    // answers 'bar', AgentApi.attack reads the combat bar), never VTank's own full bar or its 0.11-0.9 Recklessness clamp.
    // DreamWeaveBarHeight: the swing height is the combat bar's too (attackBar.ts), not DefaultMeleeAttackHeight or a size-based Low swing.
    // DreamWeaveStickyTarget: the fight stays on one monster until it dies or cannot be hit (stickyTarget.ts).
    settings: {
      EnableBuffing: false, EnableLooting: false, AttackDistance: attackDistance, EnableNav: !!patrol, AutoCraftItems: false, DreamWeaveAmmoCraft: opts.combat !== false, UseSpecialAmmo: AUTO_USE_SPECIAL_AMMO,
      AutoAttackPower: false, UseRecklessness: false, DreamWeaveStickyTarget: true, DreamWeaveBarHeight: true,
      // DreamWeaveKeepWeapon: a refused wield of the pinned weapon is asked again after 5 s, and the fight waits meanwhile rather than using the caster in hand or bare hands (vtMacro.ts).
      DreamWeaveKeepWeapon: true,
      // DreamWeaveAlwaysArcs: a caster casts a castable arc whenever one exists (an arc that hits radiates to nearby enemies), combatPlan.ts.
      DreamWeaveAlwaysArcs: true,
      // Every walk steers at the client's turn rate, not by snapping the heading (dreamweave/autoplay/steer.ts); a patrol route is rolled through,
      // its points reached a run's reach early (outdoors every point; a dungeon tour's, steer.ts legRolls, only where the next is on
      // the same storey and the way is straight: the walk stops at a doorway as it always did).
      DreamWeaveSteerTurn: true, DreamWeaveRollingRoute: !!patrol,
      // Health, stamina and mana kits are used from a 25% success chance (owner ruling 2026-12-22), not VTank's 95%: a failed kit is retried.
      MinimumHealKitSuccessChance: 25,
      ...(buff ? buffAssistSettings(true, opts.buffWandId) : {}),
      ...(loot ? lootAssistSettings(true) : {}),
    },
    vtank: { ...vtank, items: [...loadout.items], consumables: [...loadout.consumables] },
  };
}
