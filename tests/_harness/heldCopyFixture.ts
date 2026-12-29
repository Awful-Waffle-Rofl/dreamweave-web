import { dropHeldCopy, fileHeldCopy } from '../../packages/renderer/src/models/HeldRecords.ts';
import { linkPartRecord, linkedRecord, unlinkPartRecord } from './testNode.js';
import { refreshRecord } from './nodePartWriters.ts';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/** The slice of a scene node the held-copy helpers touch (no three import: a fixture node is any object of this shape). */
interface NodeLike { name: string; userData: Record<string, unknown>; parent: NodeLike | null }

/** The record each fixture copy node stands for (the node is only the test's handle: since C1b-3d-3 a held copy is a record, there is no copy node in the scene). */
const recordOf = new WeakMap<object, ObjectRecord>();

/**
 * File a held copy the way the wield step does (`HeldRecords.fileHeldCopy`): on the record of the root `part` hangs under (the holder's), for the item `copy.userData.wieldedGuid`
 * at the location in `copy.name` (`wielded_<loc>`), at the placement in `copy.userData.acWieldedPlacement` when it carries one. The copy node is NOT hung in the scene (there is no
 * copy node any more); it is the test's handle for `takeCopyOff` and `copyRecord(copy)`, and stands in for a record-side part writer: the part writers find the copy's record through it.
 */
export function hangCopy(part: NodeLike, copy: NodeLike): ObjectRecord {
  const parent = part.parent;
  const holder = parent === null ? undefined : linkedRecord(parent);
  if (holder === undefined) throw new Error('hangCopy: the part\'s root has no record');
  const placement = copy.userData.acWieldedPlacement;
  // A name that is not `wielded_<digits>` would file the copy at no location, and it would never attach: a "not attached" assertion would then pass for the wrong reason.
  const loc = /^wielded_(\d+)$/.exec(copy.name)?.[1];
  if (loc === undefined) throw new Error(`hangCopy: the copy node's name must be wielded_<decimal location>, got ${copy.name}`);
  const r = fileHeldCopy(holder, copy.userData.wieldedGuid as number, Number(loc), typeof placement === 'number' ? placement : NaN, { setupId: 0, objScale: 1 });
  recordOf.set(copy, r);
  // The feed still reads a copy record's part slots (a record-side writer may fill them later): the fixture's copy node stands in for that writer, so its parts file into the copy's record.
  linkPartRecord(copy, r);
  refreshRecord(copy as never);
  return r;
}

/** The record `hangCopy` filed for `copy`. */
export function copyRecord(copy: object): ObjectRecord | undefined { return recordOf.get(copy); }

/** Hand the copy's record back, as the unwield does (`dropHeldCopy`). */
export function takeCopyOff(copy: NodeLike): void {
  const r = recordOf.get(copy);
  unlinkPartRecord(copy);
  if (r !== undefined) dropHeldCopy(r);
  recordOf.delete(copy);
}
