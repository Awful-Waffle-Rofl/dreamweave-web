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
import { autoWieldMovingLine } from '@ac/shared';
import { equipAutoReplace } from '../edition.js';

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
    const next = out.wearReplace.blockerIds.find((id) => !seen.has(id));
    if (next === undefined) return true; // every blocker was taken off once and one is back: stop, never loop
    seen.add(next);
    const r = deps.dequip(next);
    if (!r) return true;
    if (r.sent && r.containerId !== null) deps.pend({ blockingId: next, containerId: r.containerId });
    // "Moving X to your backpack", with " - cannot unwield the X" when nothing went out (a full pack): the wear is NOT sent.
    deps.say(autoWieldMovingLine(r.name, r.sent));
    return true;
  }
  if (out.wieldLocation === null) return false;
  return deps.sendWear(out.wieldLocation);
}
