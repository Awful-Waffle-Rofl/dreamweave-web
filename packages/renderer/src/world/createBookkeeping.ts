/**
 * What the client keeps about a CreateObject beside the world table: whether it knows an id that has no world record, what follows
 * every create, and what a delete forgets. main.ts and the create line's test client (tests/_harness/createLaneClient.ts) both call
 * these, so the two cannot drift apart.
 */
import type { CreateObjectData } from '@ac/network';

/** The ids the client knows without a world record: our pack, worn items, an open container's contents, a create that stored nothing. */
export interface NonWorldObjects {
  created: Set<number>;
  records: {
    has(guid: number): boolean;
    remember(data: CreateObjectData): number[];
    forget(guid: number): void;
    forgetContainedIn(guid: number): number[];
  };
  inventoryHas(guid: number): boolean;
}

export function heldWithoutWorldRecord(known: NonWorldObjects, guid: number): boolean {
  return known.created.has(guid) || known.records.has(guid) || known.inventoryHas(guid);
}

/** After every CreateObject / UpdateObject that ran: note where the object ended up, then replay what was parked for it. */
export function finishCreate(
  known: NonWorldObjects,
  data: CreateObjectData,
  playerGuid: number | null,
  hasWorldRecord: boolean,
  parked: { replayFor(guid: number, now: number): void },
  now: number,
): void {
  if (data.guid !== playerGuid) {
    if (hasWorldRecord) { known.created.delete(data.guid); known.records.forget(data.guid); }
    else { known.created.add(data.guid); for (const g of known.records.remember(data)) known.created.delete(g); }
  }
  parked.replayFor(data.guid, now);
}

/** A DeleteObject: the id, and whatever was kept as contained in it. */
export function forgetWithoutWorldRecord(known: NonWorldObjects, guid: number): void {
  known.created.delete(guid);
  known.records.forget(guid);
  for (const g of known.records.forgetContainedIn(guid)) known.created.delete(g);
}
