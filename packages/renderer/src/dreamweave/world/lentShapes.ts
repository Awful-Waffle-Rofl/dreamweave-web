/**
 * The collider's side of the standing creature shapes (dreamweave/world/standingCollision.ts): what
 * DungeonCollision.guests holds for one remote move, and the merge that puts it behind the registered shapes.
 * Types only from the collider, so DungeonCollision can import this file.
 */
import type { CylinderObstacle, SphereObstacle } from '../../world/DungeonCollision.js';

export interface LentShapes {
  cylinders: readonly CylinderObstacle[];
  spheres: readonly SphereObstacle[];
}

/**
 * The registered shapes a query found, then the lent ones: the order they had when the lent ones were registered last
 * (CollisionGrid returns registration order). `statics` null: none are registered. With no static in the answer `lent` is
 * returned itself; else both are written into `into` by index, so nothing is allocated once `into` has grown.
 */
export function staticsThenLent<T>(statics: Iterable<T> | null, lent: readonly T[], into: T[]): Iterable<T> {
  if (statics === null) return lent;
  let n = 0;
  for (const s of statics) into[n++] = s;
  if (n === 0) return lent;
  for (let i = 0; i < lent.length; i++) into[n++] = lent[i];
  if (into.length !== n) into.length = n;
  return into;
}
