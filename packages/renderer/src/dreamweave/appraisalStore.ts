/**
 * DreamWeave fork: which examination records the client keeps (main.ts agentAppraisals). The pack is examined at the start
 * of a run, so a plain oldest-first limit dropped the healing kits once 500 looted items had been looked at, and the
 * planners no longer knew them for kits.
 */
export const APPRAISAL_LIMIT = 500;

/**
 * Called before `guid`'s answer is set. Drops records of things not carried, oldest first, until the new one fits in
 * `limit`; a carried record is never dropped, so more than `limit` of them go over it. `records` is left oldest first:
 * the answered one is set again at the end, and a carried one that comes up is moved there, so it is not asked about
 * again until it comes round (each call looks at each record once at most).
 */
export function makeRoomForAppraisal<V>(records: Map<number, V>, guid: number, carried: (guid: number) => boolean, limit = APPRAISAL_LIMIT): void {
  records.delete(guid);
  let left = records.size;
  for (const [key, record] of records) {
    if (left-- === 0 || records.size < limit) return;
    records.delete(key);
    if (carried(key)) records.set(key, record);
  }
}

/** Whether an object is the player's own: in a pack (any of them), or worn or wielded. */
export function carriedBy(player: { inventory: { getItem(id: number): unknown }; equipment: { getAll(): ReadonlyArray<{ id: number }> } }): (guid: number) => boolean {
  return (guid) => player.inventory.getItem(guid) !== undefined || player.equipment.getAll().some((e) => e.id >>> 0 === guid);
}
