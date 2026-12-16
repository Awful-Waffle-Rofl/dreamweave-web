import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/** An owner of an object record, as the part-frame publishers see it (a record itself since C14z: no three root is left). */
type Root = object;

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
