import type * as THREE from 'three';
import type { ServerObject } from '../../world/ServerObjectManager.js';
import type { Acgl2PickRay } from './objectFeed.js';
import type { OwnPickHit } from '../../world/PickOcclusion.js';

/**
 * The mouse find over server objects when acgl2 draws some of them (M5, A5.3).
 *
 * Retail finds under the mouse while the scene DRAWS: `CPhysicsPart::Draw @ 0050d7a0` marks the parts of objects with an id and
 * `Render::GfxObjUnderSelectionRay @ 0054c740` (from `RenderDeviceD3D::DrawMesh @ 005a0860`) keeps the nearest drawn part under `Render::pick_ray @ 0054b610`.
 * acgl2 holds the objects it draws as plain data, so it answers for them (`Acgl2ObjectFeed.pick`, over the last frame's drawn parts at their drawn level), and
 * three's raycast answers for the objects still on three; the nearest of the two is the find. Then retail's UI-hidden rule (`RecvNotice_SmartBoxObjectFound @ 004e5ad0`):
 * a nearest object that is UI-hidden is NOTHING found, it never falls through to what is behind it.
 *
 * The local player (A4.7b) is in the feed but is no ServerObject: when it (or an item in its hand) is acgl2's nearest hit, the find returns null for it (nothing is looked
 * up for its guid) and the answer goes to `own` when the caller gave one (C1b-3e-2); `findUnderRay` then applies the retail own-body rule (`ownFindUnderRay`) against the
 * distance of the find, so the player is found only when nearer than a server object three still answers for.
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
/** acgl2's answer as a find, reused (the caller reads the find at once, as `main.ts` does). */
const acglHit: { obj: ServerObject; distance: number } = { obj: null as unknown as ServerObject, distance: 0 };
/** The skip predicate three's raycast gets, made once per feed rather than once per pick. */
let filterFeed: Acgl2PickFeed | null = null;
let filterFn: ((guid: number) => boolean) | undefined;
/** The closure is made here, not in `drawnFilterOf`: a V8 function whose body defines a closure allocates its context on EVERY call, whether or not the closure runs (~40 B per pick measured). */
function makeDrawnFilter(feed: Acgl2PickFeed): (guid: number) => boolean { return (guid: number): boolean => feed.isDrawn(guid); }
function drawnFilterOf(feed: Acgl2PickFeed): (guid: number) => boolean {
  if (filterFeed !== feed || filterFn === undefined) { filterFeed = feed; filterFn = makeDrawnFilter(feed); }
  return filterFn;
}

/**
 * `threeOff` (M6, `Acgl2Installation.threeDrawsNothing()`: the hook being installed): three draws nothing in the world frame, so an object acgl2 did not draw is absent and
 * three's raycast over objects is NOT asked, whether or not the feed is attached. acgl2's own half then answers only when `drewFrame` is true (acgl2 drew the last frame to the
 * end): after a frame three drew alone, or a failure, the feed's last-frame pick data is stale and nothing is found. Once acgl2 is off `threeOff` is false and three picks
 * again. The local player's own hit comes from acgl2's answer (`own`), not a raycast.
 *
 * `ServerObjectManager.pickAtScreenPos` for a host that draws some objects with acgl2: acgl2 answers for the objects its feed drew, three for the rest.
 * With the feed detached (or drawing nothing) this is exactly `pickAtScreenPos`. When acgl2's answer wins, the returned find is a reused record: read it at once.
 * acgl2's half allocates nothing per call (three's raycast for the rest allocates as it always has).
 */
export function acgl2FindUnderRay(
  feed: Acgl2PickFeed | null,
  objects: Acgl2PickObjects,
  raycaster: THREE.Raycaster,
  threeOff = false,
  drewFrame = true,
  own?: OwnPickHit,
): { obj: ServerObject; distance: number } | null {
  if (own !== undefined) own.guid = 0;
  const isDrawn = feed !== null && feed.attached ? drawnFilterOf(feed) : undefined;
  const three = threeOff ? null : objects.pickNearest(raycaster, isDrawn);
  let hit: { obj: ServerObject; distance: number } | null = null;
  if (feed !== null && feed.attached && (!threeOff || drewFrame)) {
    // The raycaster's own vectors by reference (a double copied into a reused object's field can box a heap number per store), and near / far stored only
    // when they change (in practice never: the host's raycaster keeps three's defaults).
    scratchRay.origin = raycaster.ray.origin; scratchRay.direction = raycaster.ray.direction;
    if (scratchRay.near !== raycaster.near) scratchRay.near = raycaster.near;
    if (scratchRay.far !== raycaster.far) scratchRay.far = raycaster.far;
    const a = feed.pick(scratchRay);
    const obj = a === null ? undefined : objects.getAllObjects().get(a.guid);
    if (a !== null && obj !== undefined) { acglHit.obj = obj; acglHit.distance = a.distance; hit = acglHit; }
    else if (a !== null && own !== undefined) { own.guid = a.guid; own.distance = a.distance; } // the player, or an item in its hand: no ServerObject
  }
  return mergeFinds(hit, three);
}
