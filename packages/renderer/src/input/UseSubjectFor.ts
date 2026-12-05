/**
 * The UseSubject ItemHolder::UseObject @ 00588a80 reads for a guid, from whichever record of ours holds the
 * object (main.ts's sendUseActionNow). Pulled out of main.ts so it can be tested.
 *
 * Our own character has no record here: it is no ServerObject (the object manager never holds it) and no
 * world / non-world CreateObject is kept for it (handleObjectCreateOrUpdate skips aceCharGuid). With no subject
 * main.ts sent the Use blindly, so a double-click on our own body put a Use of the player's guid on the wire.
 * Retail's UseObject sees the player's own weenie (ItemUseable No): CPlayerSystem::UsingItem runs first (an owned
 * container opens in the inventory, so the main pack opens), then DetermineUseResult returns 0 and UseObject ends at
 * `param_1 == GetPlayerID()` with no Use sent. ACE answers no UseDone to a Use of oneself (its MoveTo toward
 * the mover's own physics object never completes), so the unpaired Use left the busy count, and the hourglass
 * cursor, raised for good.
 */
import {
  isComponentPack, ownedUseSubject, containedUseSubject, decideUseObject, usingItemEffects, USEABLE_NO,
  type UseSubject, type OwnedUseItem, type UseObjectContext, type UseObjectRules, type UseDecision, type UsingItemEffects,
} from './UseObject.js';

/** PublicWeenieDesc._bitfield: ObjectDescriptionFlag.Player. */
const BF_PLAYER = 0x8;
/** ITEM_TYPE creature. */
const TYPE_CREATURE = 0x10;

/** The subset of a world object or kept CreateObject UseObject reads. */
export interface UseRecordLike {
  name?: string;
  containerId?: number;
  wielderId?: number;
  objectDescFlags?: number;
  itemsCapacity?: number;
  containersCapacity?: number;
  itemType?: number;
  combatUse?: number;
  validLocations?: number;
  wieldedLocation?: number;
  usable?: number;
  weenieClassId?: number;
}

export interface UseSubjectSources {
  /** Our character's guid (null before login). */
  playerGuid: number | null;
  playerName: string;
  /** Worn or carried item with this guid. */
  ownedItem(guid: number): OwnedUseItem | null | undefined;
  /** A carried item we stored in a chest. */
  storedItem(guid: number): (OwnedUseItem & { containerId?: number }) | null | undefined;
  /** The ServerObject for a world object. */
  worldObject(guid: number): UseRecordLike | null | undefined;
  /** A CreateObject kept without a world object (world record, chest content). */
  record(guid: number): UseRecordLike | null | undefined;
  componentPackWcids: ReadonlySet<number>;
}

/**
 * The UseSubject of our own character: the player weenie (wcid 1) carries ItemUseable 1 (No), ItemsCapacity 102 and
 * ContainersCapacity 20 (ace_world weenie_properties_int). The capacities matter: with none, DetermineUseResult @ 00588460
 * takes a free-standing object to case 2 (pick up), and with them it falls through to the useability test, then to
 * `isPlayer && guid == player` -> 0, which UseObject ends with no Use sent (decision `silent`).
 */
export function selfUseSubject(guid: number, name: string): UseSubject {
  return {
    guid, name, containerId: 0, wielderId: 0, bitfield: BF_PLAYER, itemsCapacity: 102, containersCapacity: 20,
    itemType: TYPE_CREATURE, combatUse: 0, validLocations: 0, location: 0, useability: USEABLE_NO,
    ownedByPlayer: true, isPlayer: true,
  };
}

/** The PublicWeenieDesc UseObject reads, from whichever record holds the object; null when none does. */
export function useSubjectFor(guid: number, s: UseSubjectSources): UseSubject | null {
  if (s.playerGuid !== null && guid === s.playerGuid) return selfUseSubject(guid, s.playerName);
  const owned = s.ownedItem(guid);
  if (owned) return ownedUseSubject(guid, owned, s.playerGuid ?? 0);
  // A carried item we stored in a chest: the same weenie, now in that container.
  const stored = s.storedItem(guid);
  if (stored) return containedUseSubject(guid, stored, stored.containerId ?? 0);
  const o = s.worldObject(guid);
  // BUG.ac1999-placement-item-not-valid sweep - the object table's third part: an object created
  // without a world record (a Stuck or creature-typed object in a chest) is known to UseObject too.
  const src = s.record(guid) ?? null;
  if (!o && !src) return null;
  const flags = o?.objectDescFlags ?? src?.objectDescFlags ?? 0;
  return {
    guid, name: o?.name ?? src?.name ?? '', containerId: src?.containerId ?? 0, wielderId: o?.wielderId ?? 0,
    bitfield: flags, itemsCapacity: o?.itemsCapacity ?? src?.itemsCapacity ?? 0,
    containersCapacity: o?.containersCapacity ?? 0,
    itemType: o?.itemType ?? src?.itemType ?? 0, combatUse: src?.combatUse ?? 0,
    validLocations: src?.validLocations ?? 0, location: o?.wieldedLocation ?? 0,
    useability: o?.usable ?? src?.usable ?? 0, ownedByPlayer: guid === s.playerGuid,
    isPlayer: (flags & BF_PLAYER) !== 0,
    componentPack: isComponentPack(o?.weenieClassId ?? src?.weenieClassId ?? 0, s.componentPackWcids),
  };
}

/** What a double-click / Use key / context-menu Use of a guid does on the client, before any send. */
export type UseAction =
  /** No record knows the guid: ItemHolder_UseObject cannot run, the Use goes out as is (its UseDone is the server's). */
  | { kind: 'blind' }
  /** ItemHolder::UseObject's decision and UsingItem's client-side effects (an owned container opens the pack, ...). */
  | { kind: 'decided'; subject: UseSubject; decision: UseDecision; usingItem: UsingItemEffects | null };

/**
 * The shared tail of main.ts's sendUseActionNow: subject lookup, then decideUseObject and usingItemEffects over the
 * context the caller builds for that subject. main.ts sends the Use for a 'blind' action, or for a 'use' / 'confirm'
 * decision; every other decision sends nothing.
 */
export function resolveUseAction(
  guid: number, sources: UseSubjectSources, buildContext: (subject: UseSubject) => UseObjectContext, rules?: UseObjectRules,
): UseAction {
  const subject = useSubjectFor(guid, sources);
  if (!subject) return { kind: 'blind' };
  const ctx = buildContext(subject);
  return { kind: 'decided', subject, decision: decideUseObject(subject, ctx, rules), usingItem: usingItemEffects(subject, ctx, rules) };
}
