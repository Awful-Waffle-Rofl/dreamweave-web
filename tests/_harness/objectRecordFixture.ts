import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/** The slice of a scene root `recordFromRoot` reads (structural, so this helper imports nothing from three). */
interface RootLike {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
  scale: { x: number };
}

/**
 * A server object's record for a fixture root: the place, rotation and scale the fixture built the root with, the env cell (an int32; 0 = outdoors) and drawn. The feed reads
 * the record, never the root, for all of these (C1a-1); the tests then write the record the way the host's manager does.
 */
export function recordFromRoot(root: RootLike, cellId = 0, drawn = true): ObjectRecord {
  const r = new ObjectRecord();
  r.pos[0] = root.position.x; r.pos[1] = root.position.y; r.pos[2] = root.position.z;
  r.quat[0] = root.quaternion.x; r.quat[1] = root.quaternion.y; r.quat[2] = root.quaternion.z; r.quat[3] = root.quaternion.w;
  r.objScale = root.scale.x;
  r.cellId = cellId | 0;
  r.drawn = drawn;
  return r;
}
