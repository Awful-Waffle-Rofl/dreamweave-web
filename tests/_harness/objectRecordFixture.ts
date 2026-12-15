import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { linkPartRecord, linkedRecord } from '../../packages/renderer/src/models/PartRecordLink.ts';
import { scriptAnchor } from '../../packages/renderer/src/effects/ScriptAnchors.ts';
import { refreshRecord } from './nodePartWriters.ts';

/** The slice of a scene root `recordFromRoot` reads. */
interface RootLike {
  /** Present on a scene node: the part nodes the record is filed from. */
  children?: unknown;
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  scale: { x: number };
}

/**
 * A server object's record for a fixture root: the place, rotation and scale the fixture built the root with, the env cell (an int32; 0 = outdoors) and drawn. The feed reads
 * the record, never the root, for all of these (C1a-1); the tests then write the record the way the host's manager does.
 *
 * C1a-2: when the root is a scene node the record is also LINKED to it (as ServerObjectManager does when it builds a mesh) and the root's part nodes are filed into the part
 * slots, so the real part writers (setPartTranslucency, setObjectTranslucency, setPartMaterialValue) write the record the feed reads. A test that writes a part flag on a
 * node by hand files it with `recordPart(part)` (what those writers end with).
 */
export function recordFromRoot(root: RootLike, cellId = 0, drawn = true): ObjectRecord {
  const r = new ObjectRecord();
  r.pos[0] = root.position.x; r.pos[1] = root.position.y; r.pos[2] = root.position.z;
  r.quat[0] = root.quaternion.x; r.quat[1] = root.quaternion.y; r.quat[2] = root.quaternion.z; r.quat[3] = root.quaternion.w;
  r.objScale = root.scale.x;
  r.cellId = cellId | 0;
  r.drawn = drawn;
  r.geometry = true; // the fixture hands the object a built root: its build produced parts
  if (Array.isArray(root.children)) { linkPartRecord(root, r); refreshRecord(root as never); }
  return r;
}

/**
 * The record a script plays on for a fixture root. A server object has no scene node (C1b-3f-5), so the script player writes its part state through the object's own record
 * (`heldShape`); a fixture root that `recordFromRoot` filed is played through that record. A root with no record (a loose anchor) plays on its node anchor as before.
 */
export function recAnchor(root: object): ReturnType<typeof scriptAnchor> {
  return (linkedRecord(root as never) as ReturnType<typeof scriptAnchor> | undefined) ?? scriptAnchor(root as never);
}
