import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * The records of held copies. A held item is drawn by acgl2 as a copy attached to its holder's part, and the copy is an `ObjectRecord` of its own, listed on the holder's record
 * (`held`): that is all of it (C1b-3d-3: there is no scene-graph copy any more; the three `wielded_<ParentLocation>` node, its `part_N` children and the node walks that found them
 * are gone). The copy's guid, location and placement ride on the record; its Setup and ObjScale are `heldCopyInfo`; its pose is composed from the holder's by `world/HeldCopyPose`.
 *
 * Copy records come from a pool kept here, not from the guid map of the object store: an item has an object record of its own (its own mesh, which is out of the world while it is
 * held), and a copy of the same guid must not share it. A copy replaced by a new copy of the same item gets a different record, so the feed sees a new copy.
 *
 * Retail's held item is a child on the holder's CHILDLIST (`CPhysicsObj::set_parent`, `CHILDLIST::add_child @ 0051b270` APPENDS): every wield files its copy on the HOLDER's own record, so
 * two items at the same location (an atlatl and its dart) are two siblings. A copy never holds another copy (fdf0e334's three tree did that only through a `part_N` name collision, when
 * `getObjectByName` found a part of another copy: a defect, not a design). This module is the one writer of a holder's `held` list.
 *
 * Three-free, no scene graph.
 */
const pool: ObjectRecord[] = [];
/** The holder whose list a copy record is on. */
const holderOf = new WeakMap<ObjectRecord, ObjectRecord>();

/** What the pose of a copy is composed from besides its record (C1b-3d-2): the item's Setup and its own ObjScale (the copy's `heldGuid`, `heldLoc` and `heldPlacement` are on the record). A script's ScaleHook ramp rewrites `objScale` (`setHeldCopyScale`). */
export interface HeldCopyInfo { setupId: number; objScale: number; /** The item's own PhysicsDesc Translucency (the floor a script's translucency clamps to, C5c); 0 when it has none. */ translucency: number }
const infoOf = new WeakMap<ObjectRecord, HeldCopyInfo>();

/** The Setup and ObjScale the copy `rec` was filed with, or undefined (not a copy, or filed without them: it then has no composed pose). */
export function heldCopyInfo(rec: ObjectRecord): HeldCopyInfo | undefined { return infoOf.get(rec); }

/** The holder record a copy record is listed on, or undefined. */
export function holderRecordOf(copy: ObjectRecord): ObjectRecord | undefined { return holderOf.get(copy); }

/** The copy of item `guid` anywhere on `holder`'s list (and, for a copy that holds copies, below it), or undefined. */
export function findHeldCopy(holder: ObjectRecord, guid: number): ObjectRecord | undefined {
  const held = holder.held;
  for (let i = 0; i < held.length; i++) {
    if (held[i].heldGuid === guid) return held[i];
    const deeper = findHeldCopy(held[i], guid);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

/**
 * The wield step's record write: item `guid` is held by `holder` at `loc`, built with `placement` (NaN = none), from the Setup and ObjScale in `info` (without it the copy has no composed pose). An earlier copy of the SAME item
 * anywhere under the holder is replaced (`CPhysicsObj::set_parent` takes the object off its previous holder; several different children can share a location): `release` runs on it
 * BEFORE its record goes back to the pool, so its scripts are stopped while the record is still theirs (a stop after the drop finds a pooled record that the next copy is handed). The new copy
 * gets a record of its own, appended to the list. Returns it. Not per frame.
 */
export function fileHeldCopy(
  holder: ObjectRecord, guid: number, loc: number, placement: number, info: (Omit<HeldCopyInfo, 'translucency'> & { translucency?: number }) | undefined, release?: (copy: ObjectRecord) => void,
): ObjectRecord {
  for (let prior = findHeldCopy(holder, guid); prior !== undefined; prior = findHeldCopy(holder, guid)) {
    const n = holder.held.length;
    dropHeldCopy(prior, release);
    if (holder.held.length === n) holder.held.splice(holder.held.indexOf(prior), 1); // a record pushed on the list by hand (a test fixture), not filed here: dropHeldCopy leaves it, so take it off or this never ends
  }
  const r = pool.pop() ?? new ObjectRecord();
  holder.held.push(r);
  holderOf.set(r, holder);
  r.heldGuid = guid; r.heldLoc = loc; r.heldPlacement = placement;
  r.objScale = info !== undefined && info.objScale > 0 ? info.objScale : 1;
  if (info !== undefined) infoOf.set(r, { setupId: info.setupId, objScale: r.objScale, translucency: info.translucency !== undefined && info.translucency > 0 ? Math.min(1, info.translucency) : 0 }); // filed without them (a test fixture): the copy has no composed pose
  return r;
}

/** `copy` is gone (unwielded, replaced, or its holder deleted): it leaves its holder's list, `release` runs while the record is still its own, and the record goes back to the pool with the copies it holds. A record that is no copy does nothing. */
export function dropHeldCopy(copy: ObjectRecord, release?: (copy: ObjectRecord) => void): void {
  const h = holderOf.get(copy);
  if (h === undefined) return; // not a copy (an object's or the player's own record must never be pooled)
  for (let i = copy.held.length - 1; i >= 0; i--) dropHeldCopy(copy.held[i], release);
  release?.(copy);
  const i = h.held.indexOf(copy);
  if (i >= 0) h.held.splice(i, 1);
  holderOf.delete(copy);
  infoOf.delete(copy);
  copy.reset();
  pool.push(copy);
}

/**
 * The holder's copies all go (the holder is deleted, or its mesh could not be rebuilt): every copy record returns to the pool and the list empties. `release` runs on each before it is
 * reset. A copy that is not stopped here is stopped by the epoch sweep in PhysicsScriptPlayer.update (`reset` bumps the epoch).
 */
export function dropHeldRecordsOf(holder: ObjectRecord, release?: (copy: ObjectRecord) => void): void {
  const held = holder.held;
  for (let i = held.length - 1; i >= 0; i--) dropHeldCopy(held[i], release);
  held.length = 0;
}

/** A ScaleHook ramp moved the copy's scale: the pose composes from it from now on. False when `copy` is no copy. */
export function setHeldCopyScale(copy: ObjectRecord, value: number): boolean {
  const info = infoOf.get(copy);
  if (info === undefined) return false;
  const v = value > 0 && value < Infinity ? value : 1;
  info.objScale = v;
  copy.objScale = v;
  return true;
}

/** The records pooled for the next copy (a test reads it to see none leaked). */
export function heldRecordPoolSize(): number { return pool.length; }
