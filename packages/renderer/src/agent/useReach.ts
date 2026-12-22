/**
 * The use range of a walk's goal, as the server measures a use (ACE Player.IsWithinUseRadiusOf: cylinder distance,
 * edge to edge, no wall test). It limits the window / counter spot a route may end on (cellPath.findRouteViaOutside)
 * and is what "arrived at the counter" is judged by (AgentApi.walkTo).
 */
import { getMeleeCylinderDistance } from '../controllers/meleeCylinderDistance.js';

/** The goal object's use range and the two bodies a use is measured between. */
export interface UseReach {
  /** Where the object stands (its feet), in the frame of the points it is judged against (z up). */
  at: { x: number; y: number; z: number };
  /** Its use radius (the server's `UseRadius ?? 0.6`), its collision radius and height, and your own, metres. */
  range: number; radius: number; height: number; selfRadius: number; selfHeight: number;
}

/** Whether a body with its feet at `from` is within the object's use range. */
export function withinUseReach(from: { x: number; y: number; z: number }, r: UseReach): boolean {
  // (getMeleeCylinderDistance takes the height difference second.)
  return getMeleeCylinderDistance(r.at.x - from.x, r.at.z - from.z, r.at.y - from.y, r.selfRadius, r.selfHeight, r.radius, r.height) <= r.range;
}
