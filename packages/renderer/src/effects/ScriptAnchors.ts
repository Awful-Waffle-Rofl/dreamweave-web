import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { linkedRecord, linkedRoot } from '../models/PartRecordLink.js';

/**
 * C1b-3b: what a script, hook or emitter is anchored on. `PhysicsScriptPlayer` keys every table by the `ObjectRecord` INSTANCE of the object it runs on (the same record acgl2 draws,
 * and the one the part writers and `RecordEmitterFrame` already follow), not by a three node. A rebuilt mesh therefore changes nothing about the key.
 *
 * Which record an object has:
 *  - a server object: its own (`ServerObject.record`); the local player: the store's `self` record; a DAT static or scenery anchor: the record `StaticAnchorRecords` links it to;
 *  - a held copy: the COPY's own record (`HeldRecords`; it has no node, C1b-3d-3), never its holder's;
 *  - anything else that still has only a three node (a sky object): a LOOSE record from the private store below. It is linked to nothing,
 *    so nobody writes its pose and its emitters follow the node (`scriptAnchorNode`).
 *
 * C13c: a DAT static's or scenery's script anchor and the local player's anchor have no node any more. A static anchor is a record of `world/StaticAnchorRecords` (marked below, so the
 * script player rides its record: its pose is the record's, its spin and scale are written to it); the player's is the store's `self` record.
 *
 * `scriptAnchor(node)` answers all of them from a node, for the callers that still hold one; a caller that has the record uses it. This module imports no three.
 */
/** A three node (anything but a record): `ObjectRecord` has a numeric `epoch`, so a record is refused at compile time and a `scriptAnchor(record)` cannot silently mint a loose record. */
export type AnchorNode = object & { readonly epoch?: never };
type Node = AnchorNode;

const loose = new ObjectRecordStore();
const looseOf = new WeakMap<Node, ObjectRecord>();
const nodeOfLoose = new WeakMap<ObjectRecord, Node>();
let nextLooseGuid = 1;

/** The record `node` is scripted through: the one it is linked to, else its loose record (made on first ask). */
const staticAnchors = new WeakSet<ObjectRecord>();

/** `rec` is a DAT static's or scenery's script anchor (world/StaticAnchorRecords): the script player writes its scale and spin on the record and rides it with no node. */
export function markStaticAnchor(rec: ObjectRecord): void { staticAnchors.add(rec); }
/** `rec` is handed back to its store: it is no static anchor any more (a pooled record is reused by another object). */
export function unmarkStaticAnchor(rec: ObjectRecord): void { staticAnchors.delete(rec); }
export function isStaticAnchor(rec: ObjectRecord): boolean { return staticAnchors.has(rec); }

export function scriptAnchor(node: Node): ObjectRecord {
  if (node instanceof ObjectRecord) throw new Error('scriptAnchor takes a three node, not a record: a record is already the anchor');
  const linked = linkedRecord(node);
  if (linked !== undefined) return linked;
  let rec = looseOf.get(node);
  if (rec === undefined) {
    rec = loose.acquire(nextLooseGuid++);
    looseOf.set(node, rec);
    nodeOfLoose.set(rec, node);
  }
  return rec;
}

/** The record `node` is scripted through, or undefined when it has none yet (never makes a loose one). */
export function scriptAnchorIfAny(node: Node): ObjectRecord | undefined {
  return linkedRecord(node) ?? looseOf.get(node);
}

/** The three node a record's scripts act on (its mesh root, or the loose record's node), or undefined: the record has no node (the object is gone, or has not been built). */
export function scriptAnchorNode(rec: ObjectRecord): Node | undefined {
  return linkedRoot(rec) ?? nodeOfLoose.get(rec);
}

/** Whether `rec` is a loose record (no pose of its own: its emitters follow its node). */
export function isLooseAnchor(rec: ObjectRecord): boolean {
  return nodeOfLoose.has(rec);
}

/** `node` is gone: its loose record, if it has one, goes back. The script player must have stopped it first (`stopForAnchor`). */
export function releaseScriptAnchor(node: Node): void {
  const rec = looseOf.get(node);
  if (rec === undefined) return;
  looseOf.delete(node);
  nodeOfLoose.delete(rec);
  loose.remove(rec.guid);
}

/**
 * `from` was rebuilt as `to` (the object's mesh was replaced): a loose record follows its node. A LINKED record is re-linked by whoever rebuilds the mesh
 * (`linkPartRecord`), so there is nothing to do for it. Returns the record.
 */
export function rebindScriptAnchor(from: Node, to: Node): ObjectRecord {
  const rec = scriptAnchor(from);
  if (looseOf.get(from) === rec) {
    looseOf.delete(from);
    looseOf.set(to, rec);
    nodeOfLoose.set(rec, to);
  }
  return rec;
}
