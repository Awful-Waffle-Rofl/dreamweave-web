import { selfWinsPick } from '@ac/world-geom/pickGeom.js';

/**
 * SWEEP1006B.player-input.player-own-body-can-t - whether SmartBox's find
 * under the ray is the player itself. Retail's mouse-select test
 * (CPhysicsPart::Draw @ 0050d7a0 -> Render's hit test) checks every drawn
 * part with a physics id, the player's included, and keeps the nearest, so
 * the player is found when its model is hit and nearer than `target` (the
 * nearest server object's hit distance; none = the player wins). The model
 * is only drawn in third person: a faded-out one is never found.
 *
 * C1b-3e-2: the player is in acgl2's object layer like every object, so the layer's
 * pick (`Acgl2ObjectFeed.pick`, over the parts the last frame drew) already names it,
 * or the item in its hand (a held copy answers with the item's guid). `acgl2FindUnderRay`
 * hands that answer over as `OwnPickHit` when it is no ServerObject; this applies the
 * retail rule to it. The three raycast over the model's mesh nodes (OwnBodyPick) is gone.
 */

/** What acgl2's find answered that is no ServerObject: the player (its guid) or an item in its hand (the item's guid), and how far. guid 0 = nothing. */
export interface OwnPickHit { guid: number; distance: number }

/** The own find of the last `ownFindUnderRay` (reused): `id` is the held item's guid, 0 for the body. */
const found = { id: 0, distance: 0 };

/**
 * The player (or what it holds) under the ray, or null: `own` is acgl2's nearest non-ServerObject hit, `selfGuid` the player's guid, `visible` whether the model is
 * drawn at all (a fully faded one is not found), `targetDistance` the nearest server object's hit (undefined = none, the player wins), `holds` whether a guid is an item in the player's hand.
 */
export function ownFindUnderRay(
  own: OwnPickHit, selfGuid: number, visible: boolean, targetDistance: number | undefined, holds: (guid: number) => boolean,
): { readonly id: number; readonly distance: number } | null {
  // A guid that is neither the player nor an item in its hand (an object the layer still held as the host dropped it) is no own find.
  if (!visible || own.guid === 0 || (own.guid !== selfGuid && !holds(own.guid))) return null;
  if (!selfWinsPick(own.distance, targetDistance)) return null;
  found.id = own.guid === selfGuid ? 0 : own.guid;
  found.distance = own.distance;
  return found;
}

/** What the host answers for the own find: the player's guid (0 = none yet), whether its model is drawn and findable, and whether a guid is an item in its hand. */
export interface OwnFindHost {
  selfGuid(): number;
  findable(): boolean;
  holds(guid: number): boolean;
}

/**
 * The host's own find, composed once: every caller (the mouse find, the drop-on-item find, the debug probe) asks `find(targetDistance)` after `acgl2FindUnderRay` filled `hit`,
 * so the argument order and the player's guid / findable / holds sources live here and in the one `host` main.ts builds, and the test drives this same function.
 * `targetDistance` is the nearest server object's hit distance (undefined = none). Allocates nothing per call.
 */
export function createOwnFind(host: OwnFindHost, hit: OwnPickHit): (targetDistance: number | undefined) => { readonly id: number; readonly distance: number } | null {
  return (targetDistance) => {
    const self = host.selfGuid();
    return self === 0 ? null : ownFindUnderRay(hit, self, host.findable(), targetDistance, host.holds);
  };
}
