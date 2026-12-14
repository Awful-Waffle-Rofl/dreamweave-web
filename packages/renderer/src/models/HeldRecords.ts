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

/** What the pose of a copy is composed from besides its record (C1b-3d-2): the item's Setup and its own ObjScale (the copy's `heldGuid`, `heldLoc` and `heldPlacement` are on the record). */
export interface HeldCopyInfo { setupId: number; objScale: number }
const infoOf = new WeakMap<ObjectRecord, HeldCopyInfo>();

/** The Setup and ObjScale the copy `rec` was filed with, or undefined (not a copy, or filed without them: it then has no composed pose). */
export function heldCopyInfo(rec: ObjectRecord): HeldCopyInfo | undefined { return infoOf.get(rec); }

/** The holder record a copy record is listed on, or undefined. */
export function holderRecordOf(copy: ObjectRecord): ObjectRecord | undefined { return holderOf.get(copy); }

/**
 * `copy` is a held copy of item `guid` hanging at `loc`, built with `placement` (NaN = none), on the holder whose record is `holder`. Idempotent: the same copy keeps its record.
 * This is the one writer of a holder's `held` list (C1b-3d-1): the wield step (`attachHeldChild`) calls it for the copy it hangs; nothing walks the tree to find copies.
 */
export function holdCopyRecord(holder: ObjectRecord, copy: Root, guid: number, loc: number, placement: number, info?: HeldCopyInfo): ObjectRecord {
  let r = linkedRecord(copy);
  if (r === undefined || holder.held.indexOf(r) < 0) {
    if (r !== undefined) dropHeldRecord(copy); // listed on another holder (a copy moved): its old list forgets it
    r = pool.pop() ?? new ObjectRecord();
    linkPartRecord(copy, r);
    holder.held.push(r);
    holderOf.set(r, holder);
  }
  r.heldGuid = guid; r.heldLoc = loc; r.heldPlacement = placement;
  if (info !== undefined) infoOf.set(r, info); else infoOf.delete(r);
  return r;
}

/** `copy` is gone (or no longer held): its record stops mirroring it, leaves every holder's list and goes back to the pool. A copy with no record does nothing. The unwield, a replaced copy, a destroyed holder and an orphaned copy of an appearance rebuild all end here. */
export function dropHeldRecord(copy: Root): void {
  const r = linkedRecord(copy);
  if (r === undefined || !holderOf.has(r)) return; // not a copy (an object's or the player's own record must never be pooled)
  dropHeldRecordsOf(r); // a dart on its atlatl: the copy's own copies go with it
  unlinkPartRecord(copy);
  const h = holderOf.get(r);
  if (h !== undefined) { const i = h.held.indexOf(r); if (i >= 0) h.held.splice(i, 1); holderOf.delete(r); }
  infoOf.delete(r);
  r.reset();
  pool.push(r);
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
    infoOf.delete(r);
    r.reset();
    pool.push(r);
  }
  held.length = 0;
}

/** The records pooled for the next copy (a test reads it to see none leaked). */
export function heldRecordPoolSize(): number { return pool.length; }
