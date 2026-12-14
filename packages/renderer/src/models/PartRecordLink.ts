import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * Which object record a three root's part state is written into (C1a-2, the only copy since C1b-3f-3). The host links a server object's root (and the local player's model) to its
 * `ObjectRecord` when it builds the mesh; the part writers in ObjectTranslucency / PartMaterialState then write the state to the record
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
  framePublishers.delete(root);
  if (rec !== undefined && rootOf.get(rec) === root) rootOf.delete(rec);
}

/**
 * C1b-3c: a SERVER object's root carries a writer of its record's part frames (the host's, ServerObjectManager.publishFrames), so a reader that measures the object's parts
 * (DegradeLod: a degrade distance and a billboard are taken from the part's pose) can have this step's pose written, because nothing poses the object's `part_N` nodes any more.
 * A root with none (a static anchor, the player's model, a held copy) is read from its nodes.
 */
const framePublishers = new WeakMap<Root, () => void>();
export function setRootFramePublisher(root: Root, fn: () => void): void { framePublishers.set(root, fn); }
/** Write `root`'s record's part frames from the animation's pose now; false when `root` has no writer (its nodes are the pose). */
export function publishRootFrames(root: Root): boolean {
  const f = framePublishers.get(root);
  if (f === undefined) return false;
  f();
  return true;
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
