import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { linkPartRecord, linkedRecord, linkedRoot, unlinkPartRecord } from './PartRecordLink.js';

/**
 * The records of held copies (C1b-1). A held item is drawn as a copy hung on its holder's part (`wielded_<ParentLocation>`, WieldedItemVisual), and each copy has an
 * `ObjectRecord` of its own: linked to the copy's root (so the part writers, which find the record by a part's PARENT, file the copy's parts into it) and listed on the
 * holder's record (`held`), which is what the acgl2 object feed reads. The copy's guid, location and placement ride on its record.
 *
 * Copy records come from a pool kept here, not from the guid map of the object store: an item has an object record of its own (its own mesh, which is out of the world while
 * it is held), and a copy of the same guid must not share it. A copy replaced by a new copy of the same item gets a different record, so the feed sees a new copy.
 *
 * Three-free (the roots are typed as plain objects): the host walks its scene tree, this module only keeps the records.
 */
type Root = object;
const pool: ObjectRecord[] = [];
/** The holder whose list a copy record is on. */
const holderOf = new WeakMap<ObjectRecord, ObjectRecord>();

/** `copy` is a held copy of item `guid` hanging at `loc`, built with `placement` (NaN = none), on the holder whose record is `holder`. Idempotent: the same copy keeps its record. */
export function holdCopyRecord(holder: ObjectRecord, copy: Root, guid: number, loc: number, placement: number): ObjectRecord {
  let r = linkedRecord(copy);
  if (r === undefined || holder.held.indexOf(r) < 0) {
    if (r !== undefined) dropHeldRecord(copy); // listed on another holder (a copy moved): its old list forgets it
    r = pool.pop() ?? new ObjectRecord();
    linkPartRecord(copy, r);
    holder.held.push(r);
    holderOf.set(r, holder);
  }
  r.heldGuid = guid; r.heldLoc = loc; r.heldPlacement = placement;
  return r;
}

/** `copy` is gone (or no longer held): its record stops mirroring it, leaves every holder's list and goes back to the pool. A copy with no record does nothing. */
export function dropHeldRecord(copy: Root): void {
  const r = linkedRecord(copy);
  if (r === undefined || !holderOf.has(r)) return; // not a copy (an object's or the player's own record must never be pooled)
  dropHeldRecordsOf(r); // a dart on its atlatl: the copy's own copies go with it
  unlinkPartRecord(copy);
  const h = holderOf.get(r);
  if (h !== undefined) { const i = h.held.indexOf(r); if (i >= 0) h.held.splice(i, 1); holderOf.delete(r); }
  r.reset();
  pool.push(r);
}

/** The holder keeps only the copies whose roots are in `keep`: every other copy record is handed back (the copy left the tree). */
export function pruneHeldRecords(holder: ObjectRecord, keep: readonly Root[]): void {
  const held = holder.held;
  for (let i = held.length - 1; i >= 0; i--) {
    const r = held[i];
    const root = linkedRoot(r);
    if (root !== undefined && keep.indexOf(root) >= 0) continue;
    if (root !== undefined) dropHeldRecord(root);
    else { dropHeldRecordsOf(r); held.splice(i, 1); holderOf.delete(r); r.reset(); pool.push(r); }
  }
}

/**
 * The holder's copies all go (the holder is deleted, or its mesh dropped): every copy record stops mirroring its root and returns to the pool, the list empties.
 * Whoever calls it owns that the copies' roots are going too.
 */
export function dropHeldRecordsOf(holder: ObjectRecord): void {
  const held = holder.held;
  for (let i = held.length - 1; i >= 0; i--) {
    const r = held[i];
    dropHeldRecordsOf(r); // a dart on its atlatl
    const root = linkedRoot(r);
    if (root !== undefined) unlinkPartRecord(root);
    holderOf.delete(r);
    r.reset();
    pool.push(r);
  }
  held.length = 0;
}

/** The records pooled for the next copy (a test reads it to see none leaked). */
export function heldRecordPoolSize(): number { return pool.length; }
