/**
 * The contact a landing leaves, held until the ground search can carry the body itself.
 *
 * The airborne sweep (world/AirborneBody.ts) lands on things the grounded floor search does not see: a server object
 * with no physics BSP (a lifestone: floorObjectRegistrar leaves it out), a wedge between two faces. Retail keeps the
 * contact plane of the landing until a transition moves the body (CPhysicsObj::SetPositionInternal @ 00515330 sets it
 * only when one ran), so a standing body stays where it came down. This is that bridge:
 *
 *  - while x / z have not changed, the ground height is the held one;
 *  - a body that moves off an object support has that ONE object added to the ground search, so it walks on its top
 *    and steps down when it leaves;
 *  - a wedge ends on the first move, and the walk-off rule decides;
 *  - an object that is gone, has moved or stops no body any more ends the contact, and the body falls.
 *
 * With nothing held the ground search's answer is passed through untouched. Pure: the caller supplies the searches.
 */
import type { AirSupport } from '../world/AirborneBody.js';
import type { CollisionKey } from '../world/DungeonCollision.js';

type Point = { x: number; y: number; z: number };

export interface HeldContact {
  /** Where the body came to rest (three.js world x / z). */
  x: number; z: number;
  /** Its feet height there. */
  feetY: number;
  support: AirSupport;
  /** Where a server object under the body stood then; null for any other support. */
  at: Point | null;
}

export interface HeldFloor {
  /** The frame's ground search under the body, as it runs with nothing held. */
  floor(): number | null;
  /** The same search with the server object `key` in it too. */
  floorWith(key: CollisionKey): number | null;
  /**
   * Where the server object of `key` stands now; null when it is gone or no longer stops the body; undefined when
   * `key` names no server object (a static: it is always there and the ground search has it already).
   */
  objectAt(key: CollisionKey): Point | null | undefined;
}

export interface HeldGround {
  ground: number | null;
  /** The contact to keep for the next frame; null = none. */
  held: HeldContact | null;
  /** The support went from under the body: it falls from the held height, however small the drop. */
  fell: boolean;
}

/** An object that moved this far (m) is not where the body stands on it. */
const OBJECT_MOVED_M = 0.01;
/** The ground search and the held height this close (m) are the same surface: the search takes over. */
const SAME_GROUND_M = 0.01;
/** An object raises the ground search's answer by more than this while it carries the body, m. */
const CARRIES_M = 0.001;

export function holdContact(feet: Point, support: AirSupport, at: Point | null): HeldContact {
  return { x: feet.x, z: feet.z, feetY: feet.y, support, at: at ? { x: at.x, y: at.y, z: at.z } : null };
}

/** The ground under the body at (x, z) this frame, and what is left held. */
export function heldGround(held: HeldContact | null, x: number, z: number, src: HeldFloor): HeldGround {
  if (!held) return { ground: src.floor(), held: null, fell: false };
  const key = held.support.kind === 'object' ? held.support.key : null;
  const at = key === null ? undefined : src.objectAt(key);
  if (at === null || (at && held.at && Math.hypot(at.x - held.at.x, at.y - held.at.y, at.z - held.at.z) > OBJECT_MOVED_M)) {
    const ground = src.floor();
    // Something else at the same height still carries the body: nothing went.
    const fell = ground === null || ground < held.feetY - SAME_GROUND_M;
    return { ground, held: null, fell };
  }
  if (x === held.x && z === held.z) {
    // A surface of the world the search sees too needs no bridge, and the search notices it moving (a door).
    if (held.support.kind === 'world') {
      const ground = src.floor();
      if (ground !== null && Math.abs(ground - held.feetY) <= SAME_GROUND_M) return { ground, held: null, fell: false };
    }
    return { ground: held.feetY, held, fell: false };
  }
  const ground = src.floor();
  if (key === null) return { ground, held: null, fell: false };
  const on = src.floorWith(key);
  if (on !== null && (ground === null || on > ground + CARRIES_M)) {
    return { ground: on, held: { ...held, x, z, feetY: on }, fell: false };
  }
  return { ground, held: null, fell: false };
}
