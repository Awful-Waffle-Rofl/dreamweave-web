/**
 * DreamWeave fork: equip auto-replace (owner ruling 2026-12-07, switch `equipAutoReplace()` in ../edition.ts).
 *
 * Retail's AutoWear refuses a covered slot ("You must remove your X to wear that", naming the FIRST blocker, sending
 * nothing). ACE never dequips for the client: a wield whose ClothingPriority overlaps an equipped item fails with
 * InventoryServerSaveFailed (Creature_Equipment.cs GetEquippedClothingArmor: every equipped item whose priority
 * shares a bit with the new item's). So the client takes off EVERY such item, one placement per server
 * confirmation, and sends the wear once none is left. The sequence rides the same pending-record + retry point the
 * weapon / jewelry auto-wield already uses (main.ts `pendingAutoWield`, mode 'wear').
 *
 * Everything here is pure or takes its effects as injected deps, so the tests need no main.ts.
 */

import type { PaperdollDropObject, PaperdollEquippedObject, PaperdollDropOutcome } from '../../inventory/PaperdollDragObject.js';
import { ATTEMPT_FAILED_VERB, InventoryRequest, autoWieldMovingLine } from '@ac/shared';
import { equipAutoReplace } from '../edition.js';
import { requirementStatuses, type RequirementData, type ViewerSnapshot } from '../ui/itemPopover/requirements.js';

/**
 * The equipped items that stand in the way of wearing `obj`: every one (other than `obj` itself) whose
 * ClothingPriority shares a bit with obj's. A hauberk over a breastplate plus sleeves has two.
 */
export function autoWearBlockers(
  obj: Pick<PaperdollDropObject, 'id' | 'clothingPriority'>,
  equipped: readonly PaperdollEquippedObject[],
): PaperdollEquippedObject[] {
  const priority = (obj.clothingPriority ?? 0) >>> 0;
  if (priority === 0) return [];
  return equipped.filter((e) => e.id !== obj.id && (((e.clothingPriority ?? 0) >>> 0) & priority) !== 0);
}

/**
 * How the double-click's AutoSort calls AutoWield for a jewelry / weapon bit. Retail: silent, and keepOccupant (the
 * "You're already wearing jewelry on both wrists." line instead of moving the occupant). With auto-replace the
 * occupant of the preferred slot goes to the pack and the item takes its place; the preferred side is Right, which
 * the inventory paperdoll draws on the screen-LEFT (INVENTORY_FLANK_SLOTS), and an empty slot is always tried first
 * (resolveAutoWield: prefer, then the other side, then block the preferred).
 */
export function autoSortWieldOptions(): { silent: true; keepOccupant: boolean } {
  return { silent: true, keepOccupant: !equipAutoReplace() };
}

/** ACE's line for a ground object wielded outside peace (Player_Inventory.cs, HandleActionGetAndWieldItem). */
export const WEAR_NOT_AT_PEACE_LINE = 'Cannot pick that up and wield it while not at peace!';

export interface WearRefusalFacts {
  /** The item's display name (NAME_APPROPRIATE). */
  itemName: string;
  /** What the non-replace path says for a covered wear: "You must remove your <first blocker> to wear that". */
  blockedLine: string;
  /** Listed in a secure trade. */
  inTrade: boolean;
  /** An object off the ground (the server picks it up and wears it). */
  ground: boolean;
  /** Not at peace (combat mode other than NonCombat). */
  inCombat: boolean;
  /** The cached appraisal of the item, or null when there is none (then nothing is known and the wear proceeds). */
  appraisal: RequirementData | null;
  viewer: ViewerSnapshot | null;
}

/**
 * Checked before the FIRST dequip of a replacing wear. Stripping the covering pieces and then being refused would
 * leave the player unarmored, so every refusal the client can foresee is raised up front:
 *  - an item listed in a trade: the non-replace path's covered-wear line;
 *  - a ground object while not at peace: ACE's own line;
 *  - a cached appraisal showing an unmet wield requirement (requirementStatuses, which gives no mark when unsure,
 *    and none under a PvP-template waiver the client cannot see: the viewer snapshot never sets `wieldWaived`, so a
 *    templated player's issued kit above their level is refused here although the server would wear it): the
 *    client's own wield-failure line, "The %s can't be wielded".
 * No cached appraisal: proceed (nothing is known). Null = no refusal.
 */
export function wearReplaceRefusal(f: WearRefusalFacts): string | null {
  if (f.inTrade) return f.blockedLine;
  if (f.ground && f.inCombat) return WEAR_NOT_AT_PEACE_LINE;
  if (f.appraisal && f.viewer) {
    const statuses = requirementStatuses(f.appraisal, f.viewer);
    if (Object.entries(statuses).some(([k, v]) => k.startsWith('wield:') && v === 'unmet')) {
      return ATTEMPT_FAILED_VERB[InventoryRequest.Wield]!.template.replace('%s', f.itemName);
    }
  }
  return null;
}

/** What a dequip of one blocker did: whether a placement went out, where it goes, and the blocker's display name. */
export interface WearDequipResult {
  sent: boolean;
  /** The container the placement chose (a side pack when the main pack is full); null when none was chosen. */
  containerId: number | null;
  name: string;
}

export interface WearStepDeps {
  /** The wear decision for the item now (acceptPaperdollDrop on the band); `skipGate` drops the request gate on a retry. */
  decide(skipGate: boolean): PaperdollDropOutcome;
  /** Take one equipped item off to the pack (AttemptToPlaceInContainer). null when it is not equipped any more. */
  dequip(blockerId: number): WearDequipResult | null;
  /** The line a blocker that cannot be taken off gets: "You must remove your <name> to wear that". */
  blockedLine(blockerId: number): string;
  /** Called once, before the first dequip: a line refusing the whole wear (see wearReplaceRefusal), or null. */
  refusal(firstBlockerId: number): string | null;
  /** Send the wear (GetAndWieldItem with the whole mask + the optimistic equip). */
  sendWear(location: number): boolean;
  /** A player-visible line. */
  say(line: string): void;
  /** Record (or clear, null) the pending wear for the server's confirmation. */
  pend(pending: { blockingId: number; containerId: number } | null): void;
}

/**
 * One step of a wear with replacement. `seen` holds the blockers already dequipped by this wear (the loop guard:
 * a blocker that comes back is not taken off twice). `retry` is true for the step a dequip's confirmation fires.
 * Returns true when the gesture was consumed (something was sent or said).
 */
export function runWearStep(deps: WearStepDeps, seen: Set<number>, retry: boolean): boolean {
  deps.pend(null);
  const out = deps.decide(retry);
  if (out.notice) { deps.say(out.notice); return true; }
  if (out.wearReplace) {
    if (!retry && seen.size === 0) {
      const refused = deps.refusal(out.wearReplace.blockerIds[0]);
      if (refused) { deps.say(refused); return true; }
    }
    const next = out.wearReplace.blockerIds.find((id) => !seen.has(id));
    // Every blocker was taken off once and one is back: stop, never loop, and say what is in the way.
    if (next === undefined) { deps.say(deps.blockedLine(out.wearReplace.blockerIds[0])); return true; }
    seen.add(next);
    const r = deps.dequip(next);
    // The blocker is gone from our record (or nothing can be sent): nothing was taken off; say what is in the way.
    if (!r) { deps.say(deps.blockedLine(next)); return true; }
    if (r.sent && r.containerId !== null) deps.pend({ blockingId: next, containerId: r.containerId });
    // "Moving X to your backpack", with " - cannot unwield the X" when nothing went out (a full pack): the wear is NOT sent.
    deps.say(autoWieldMovingLine(r.name, r.sent));
    return true;
  }
  if (out.wieldLocation === null) return false;
  return deps.sendWear(out.wieldLocation);
}
