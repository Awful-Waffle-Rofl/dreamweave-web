import { nearestPartHit, selfWinsPick, type PickHit, type PickPart, type PickRay } from '@ac/world-geom/pickGeom.js';

/**
 * SWEEP1006B.player-input.player-own-body-can-t — whether SmartBox's find
 * under the ray is the player itself. Retail's mouse-select test
 * (CPhysicsPart::Draw @ 0050d7a0 → Render's hit test) checks every drawn
 * part with a physics id, the player's included, and keeps the nearest, so
 * the player is found when its model is hit and nearer than `target` (the
 * nearest server object's hit distance; none = the player wins). The model
 * is only drawn in third person: the caller passes no parts for an invisible
 * one, and an invisible model is never found.
 *
 * `selfParts` are the player's own parts (OwnBodyPick.ownBodyParts), each with
 * the id a hit on it resolves to: a held copy's item guid, 0 for the body. The
 * hit is the nearest part's (pickGeom.nearestPartHit), `id` naming what was found,
 * as any holder's held copy finds the item (heldCopyGuidAt).
 */
export function selfHitUnderRay(ray: PickRay, selfParts: ArrayLike<PickPart> | null | undefined, targetDistance: number | undefined): PickHit | null {
  if (!selfParts || selfParts.length === 0) return null;
  const self = nearestPartHit(ray, selfParts);
  if (!self) return null;
  return selfWinsPick(self.distance, targetDistance) ? self : null;
}
