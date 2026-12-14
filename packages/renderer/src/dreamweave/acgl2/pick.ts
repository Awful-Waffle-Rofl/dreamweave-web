import type { ServerObject } from '../../world/ServerObjectManager.js';
import type { Acgl2PickRay } from './objectFeed.js';
import type { OwnPickHit } from '../../world/PickOcclusion.js';

/**
 * The mouse find over server objects (M5, A5.3; P5: acgl2 alone).
 *
 * Retail finds under the mouse while the scene DRAWS: `CPhysicsPart::Draw @ 0050d7a0` marks the parts of objects with an id and
 * `Render::GfxObjUnderSelectionRay @ 0054c740` (from `RenderDeviceD3D::DrawMesh @ 005a0860`) keeps the nearest drawn part under `Render::pick_ray @ 0054b610`.
 * acgl2 holds the objects it draws as plain data, so it answers for them (`Acgl2ObjectFeed.pick`, over the last frame's drawn parts at their drawn level). three draws
 * nothing in the world frame (the hook is installed with the switch and stays installed), so an object acgl2 did not draw is absent: there is no second answer to merge.
 * Then retail's UI-hidden rule (`RecvNotice_SmartBoxObjectFound @ 004e5ad0`): a nearest object that is UI-hidden is NOTHING found, it never falls through to what is behind it.
 *
 * The local player (A4.7b) is in the feed but is no ServerObject: when it (or an item in its hand) is acgl2's nearest hit, the find returns null for it (nothing is looked
 * up for its guid) and the answer goes to `own` when the caller gave one (C1b-3e-2); `findUnderRay` then applies the retail own-body rule (`ownFindUnderRay`). `own` is cleared
 * by every call, and stays empty when the nearest hit is a server object (that object is the find, or the UI-hidden rule makes it nothing).
 */

/** What the find needs of acgl2's object feed. */
export interface Acgl2PickFeed {
  readonly attached: boolean;
  pick(ray: Acgl2PickRay): { readonly guid: number; readonly distance: number } | null;
}

/** What the find needs of the host's object manager (`ServerObjectManager`). */
export interface Acgl2PickObjects {
  getAllObjects(): ReadonlyMap<number, ServerObject>;
}

/** The slice of a raycaster the find reads: its ray and its near / far (the host's `THREE.Raycaster` has it; no three type is needed here). */
export interface PickRaycaster {
  readonly ray: { readonly origin: Acgl2PickRay['origin']; readonly direction: Acgl2PickRay['direction'] };
  readonly near: number;
  readonly far: number;
}

const scratchRay: Acgl2PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity };
/** acgl2's answer as a find, reused (the caller reads the find at once, as `main.ts` does). */
const acglHit: { obj: ServerObject; distance: number } = { obj: null as unknown as ServerObject, distance: 0 };

/**
 * The object under the ray, from acgl2's answer alone: `drewFrame` (`Acgl2Installation.drewFrame()`) is true when acgl2 drew the last frame to the end; after a clear frame or
 * a failure the feed's last-frame pick data is stale and nothing is found. A feed that is null or detached finds nothing. The UI-hidden rule applies to the nearest object.
 * When the answer is a find it is a reused record: read it at once. This allocates nothing per call.
 */
export function acgl2FindUnderRay(
  feed: Acgl2PickFeed | null,
  objects: Acgl2PickObjects,
  raycaster: PickRaycaster,
  drewFrame: boolean,
  own?: OwnPickHit,
): { obj: ServerObject; distance: number } | null {
  if (own !== undefined) own.guid = 0;
  if (feed === null || !feed.attached || !drewFrame) return null;
  // The raycaster's own vectors by reference (a double copied into a reused object's field can box a heap number per store), and near / far stored only
  // when they change (in practice never: the host's raycaster keeps three's defaults).
  scratchRay.origin = raycaster.ray.origin; scratchRay.direction = raycaster.ray.direction;
  if (scratchRay.near !== raycaster.near) scratchRay.near = raycaster.near;
  if (scratchRay.far !== raycaster.far) scratchRay.far = raycaster.far;
  const a = feed.pick(scratchRay);
  const obj = a === null ? undefined : objects.getAllObjects().get(a.guid);
  if (a !== null && obj === undefined && own !== undefined) { own.guid = a.guid; own.distance = a.distance; } // the player, or an item in its hand: no ServerObject (C1b-3e-2)
  if (a === null || obj === undefined || obj.uiHidden) return null;
  acglHit.obj = obj; acglHit.distance = a.distance;
  return acglHit;
}
