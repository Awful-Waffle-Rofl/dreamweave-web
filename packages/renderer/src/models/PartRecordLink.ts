import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * Which object record a three root's part state is mirrored into (C1a-2). The host links a server object's root (and the local player's model) to its
 * `ObjectRecord` when it builds the mesh; the part writers in ObjectTranslucency / PartMaterialState then write the same state to the record
 * (`recordPart`, `recordRoot`), which is what the acgl2 object feed reads. The link is by ROOT object, kept in a WeakMap (never on `userData`: `Object3D.clone`
 * serialises userData, and a clone - the paperdoll figure, the examine portrait - has no record and must write none). A part is linked through its PARENT: a
 * held copy's `part_N` hangs under a `wielded_<n>` node, which is never linked, so a write to the copy never reaches the holder's record.
 *
 * The host unlinks a root before its record goes back to the store's pool (`unlinkPartRecord`): a record is reused by the next object, so a stale root
 * (an old mesh a script still anchors on) must not write into it.
 */
/** A scene root (a three `Object3D`; typed as any object so this module imports no three: the three-import ratchet counts every importer). */
type Root = object;
const links = new WeakMap<Root, ObjectRecord>();
/** The root a record is linked from now (a record mirrors one root: a rebuilt model takes it over, and the old model stops writing it). */
const rootOf = new WeakMap<ObjectRecord, Root>();

/** `root`'s part state is mirrored into `rec` from now on (a root has one record; linking again replaces it). */
export function linkPartRecord(root: Root, rec: ObjectRecord): void {
  const old = rootOf.get(rec);
  if (old !== undefined && old !== root) links.delete(old);
  links.set(root, rec);
  rootOf.set(rec, root);
}

/** `root` no longer writes any record. */
export function unlinkPartRecord(root: Root): void {
  const rec = links.get(root);
  links.delete(root);
  if (rec !== undefined && rootOf.get(rec) === root) rootOf.delete(rec);
}

/** The record `root` mirrors into, or undefined. */
export function linkedRecord(root: Root): ObjectRecord | undefined { return links.get(root); }
