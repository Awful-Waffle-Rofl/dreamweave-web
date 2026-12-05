/**
 * The UseSubject ItemHolder::UseObject @ 00588a80 reads for a guid, from whichever record of ours holds the
 * object (main.ts's sendUseActionNow). Pulled out of main.ts so it can be tested.
 *
 * Our own character has no record here: it is no ServerObject (the object manager never holds it) and no
 * world / non-world CreateObject is kept for it (handleObjectCreateOrUpdate skips aceCharGuid). With no subject
 * main.ts sent the Use blindly, so a double-click on our own body put a Use of the player's guid on the wire.
 * Retail's UseObject sees the player's own weenie (ItemUseable No), so DetermineUseResult / UseObject end at
 * `param_1 == GetPlayerID()` and nothing is sent. ACE answers no UseDone to a Use of oneself (its MoveTo toward
 * the mover's own physics object never completes), so the unpaired Use left the busy count, and the hourglass
 * cursor, raised for good.
 */
import { isComponentPack, ownedUseSubject, containedUseSubject, USEABLE_NO, type UseSubject, type OwnedUseItem } from './UseObject.js';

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
 * `isPlayer && guid == player` -> 0, which UseObject ends silently.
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
