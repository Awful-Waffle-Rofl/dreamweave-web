import type * as THREE from 'three';
import type { ServerObject } from '../../world/ServerObjectManager.js';
import type { Acgl2PickRay } from './objectFeed.js';

/**
 * The mouse find over server objects when acgl2 draws some of them (M5, A5.3).
 *
 * Retail finds under the mouse while the scene DRAWS: `CPhysicsPart::Draw @ 0050d7a0` marks the parts of objects with an id and
 * `Render::GfxObjUnderSelectionRay @ 0054c740` (from `RenderDeviceD3D::DrawMesh @ 005a0860`) keeps the nearest drawn part under `Render::pick_ray @ 0054b610`.
 * acgl2 holds the objects it draws as plain data, so it answers for them (`Acgl2ObjectFeed.pick`, over the last frame's drawn parts at their drawn level), and
 * three's raycast answers for the objects still on three; the nearest of the two is the find. Then retail's UI-hidden rule (`RecvNotice_SmartBoxObjectFound @ 004e5ad0`):
 * a nearest object that is UI-hidden is NOTHING found, it never falls through to what is behind it.
 *
 * The local player is not fed to acgl2 yet: `findUnderRay` still tests its model on three's own path against the distance this returns.
 */

/** What the find needs of acgl2's object feed. */
export interface Acgl2PickFeed {
  readonly attached: boolean;
  isDrawn(guid: number): boolean;
  pick(ray: Acgl2PickRay): { readonly guid: number; readonly distance: number } | null;
}

/** What the find needs of the host's object manager (`ServerObjectManager`). */
export interface Acgl2PickObjects {
  pickNearest(raycaster: THREE.Raycaster, skip?: (guid: number) => boolean): { obj: ServerObject; distance: number } | null;
  getAllObjects(): ReadonlyMap<number, ServerObject>;
}

/** The nearest of acgl2's find and three's, by distance: three wins only when strictly nearer (acgl2's hit stands on a tie, as the first of equals does). The UI-hidden rule applies to the winner. */
export function mergeFinds(
  acgl2: { obj: ServerObject; distance: number } | null,
  three: { obj: ServerObject; distance: number } | null,
): { obj: ServerObject; distance: number } | null {
  const best = acgl2 === null ? three : three === null ? acgl2 : three.distance < acgl2.distance ? three : acgl2;
  return best !== null && !best.obj.uiHidden ? best : null;
}

const scratchRay: Acgl2PickRay = { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity };

/**
 * `ServerObjectManager.pickAtScreenPos` for a host that draws some objects with acgl2: acgl2 answers for the objects its feed drew, three for the rest.
 * With the feed detached (or drawing nothing) this is exactly `pickAtScreenPos`.
 */
export function acgl2FindUnderRay(
  feed: Acgl2PickFeed | null,
  objects: Acgl2PickObjects,
  raycaster: THREE.Raycaster,
): { obj: ServerObject; distance: number } | null {
  const isDrawn = feed !== null && feed.attached ? (guid: number): boolean => feed.isDrawn(guid) : undefined;
  const three = objects.pickNearest(raycaster, isDrawn);
  let hit: { obj: ServerObject; distance: number } | null = null;
  if (feed !== null && feed.attached) {
    const r = raycaster.ray;
    scratchRay.origin.x = r.origin.x; scratchRay.origin.y = r.origin.y; scratchRay.origin.z = r.origin.z;
    scratchRay.direction.x = r.direction.x; scratchRay.direction.y = r.direction.y; scratchRay.direction.z = r.direction.z;
    scratchRay.near = raycaster.near; scratchRay.far = raycaster.far;
    const a = feed.pick(scratchRay);
    const obj = a === null ? undefined : objects.getAllObjects().get(a.guid);
    if (a !== null && obj !== undefined) hit = { obj, distance: a.distance };
  }
  return mergeFinds(hit, three);
}
