import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * Which object record a three root's part state is written into (C1a-2, the only copy since C1b-3f-3). The host links the local player's model, a static's anchor and a held copy's root to the
 * `ObjectRecord` they stand for (a server object has no root since C1b-3f-5: its record is its only state); the part writers in ObjectTranslucency / PartMaterialState then write the state to the record
 * (`objectPart`, `recordPart`), which is what the acgl2 object feed reads. The link is by ROOT object, kept in a WeakMap (never on `userData`: `Object3D.clone`
 * serialises userData, and a clone - the paperdoll figure, the examine portrait - has no record and must write none). A part is linked through its PARENT: a
 * held copy's `part_N` hangs under a `wielded_<n>` node, which is linked to the COPY's own record (`HeldRecords`, C1b-1), so a write to the copy never reaches the holder's record.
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

/** The root `rec` is linked from now, or undefined (a record nobody mirrors). */
export function linkedRoot(rec: ObjectRecord): Root | undefined { return rootOf.get(rec); }

/**
 * C5b: who writes a record's part frames. The host's animation step writes them for every record with `wantPartFrames` > 0; an emitter that starts riding a part asks for
 * this frame's now (`requestPartFrames`), because its first read comes before the next animation step. The host installs the writer once (`setPartFramePublisher`);
 * `root` is the owner's three root (the writer finds the object by it), `rec` its record.
 */
type PartFramePublisher = (root: Root, rec: ObjectRecord) => void;
let publisher: PartFramePublisher | null = null;
export function setPartFramePublisher(fn: PartFramePublisher | null): void { publisher = fn; }
export function requestPartFrames(root: Root, rec: ObjectRecord): void {
  if (publisher !== null) publisher(root, rec);
  if (staticPublisher !== null) staticPublisher(root, rec);
}

/**
 * C3-sc: the same request for a DAT static's or scenery's script anchor (`world/StaticAnchorRecords`), which has its own writer: the server objects' publisher ignores a root
 * it does not know, and this one ignores every root that is not a static anchor.
 */
let staticPublisher: PartFramePublisher | null = null;
export function setStaticPartFramePublisher(fn: PartFramePublisher | null): void { staticPublisher = fn; }
