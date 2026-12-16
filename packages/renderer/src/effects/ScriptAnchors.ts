import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * Which script anchors are a world record rather than a server object's: a DAT static's or scenery's script anchor (`world/StaticAnchorRecords`) and a SETUP sky object's
 * (`effects/SkyAnchors`). `PhysicsScriptPlayer` keys every table by the `ObjectRecord` INSTANCE of the object it runs on; a marked record is one the script player writes
 * its scale and spin on and rides with no node (C14z: there are no three nodes any more). This module imports no three.
 */
const staticAnchors = new WeakSet<ObjectRecord>();

/** `rec` is a DAT static's or scenery's (or a sky object's) script anchor: the script player writes its scale and spin on the record and rides it. */
export function markStaticAnchor(rec: ObjectRecord): void { staticAnchors.add(rec); }
/** `rec` is handed back to its store: it is no static anchor any more (a pooled record is reused by another object). */
export function unmarkStaticAnchor(rec: ObjectRecord): void { staticAnchors.delete(rec); }
export function isStaticAnchor(rec: ObjectRecord): boolean { return staticAnchors.has(rec); }
