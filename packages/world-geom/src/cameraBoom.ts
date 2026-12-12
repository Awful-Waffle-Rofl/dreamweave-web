/**
 * Three-free third-person camera BOOM: the collision answer that shortens the camera distance when geometry stands between
 * the player's pivot and the sought camera position. Extracted for the acgl2 renderer (M6, three.js goes away), behaviour
 * neutral: the three.js client calls these pieces from DungeonCollision.getCameraDistance and ViewerBoom, and every answer
 * is pinned against values recorded from the code before the move (tests/verify-world-geom-boom.ts).
 *
 * The boom is three stages, the nearest contact wins, then a floor:
 *   1. a RAY from the pivot along the boom against the render meshes of buildings and cells (both faces; a building shell or
 *      land object counts only from `landFrom` along the boom when the viewer began in an env cell) and against scenery
 *      cylinders (a 2D disc test padded by 0.25 m): `boomRayDistance` (parts) and `boomCylinderBest` (one cylinder);
 *   2. the terrain leg (@ac/shared TerrainCollision.getCameraDistance, already three-free);
 *   3. the 0.3 m viewer SPHERE swept over the physics collision (DungeonCollision.viewerSphereContact), kept only when it is
 *      nearer than the ray: `boomSphereClamp`.
 * `surfaceBoomDistance` and `dungeonBoomDistance` compose them as ViewerBoom did, over a `BoomCollision` the caller supplies.
 *
 * Which path the three.js client takes: the mesh stage of the ray STAYS on three's Raycaster (the meshes, their static-grid
 * broad phase and the double-siding of materials hang off the scene graph), so DungeonCollision still collects the hits with
 * three. What moved is everything that decides what a hit means (`boomLandMeshSkipped`, `boomApartHitSkipped`,
 * `boomRayAnswer`), the whole cylinder stage, the sphere clamp and the composition. `boomMeshDistance` is the same mesh stage
 * without a scene graph (it is `rayPartDistance` of pickGeom over plain parts, gated by the land rule); the tests prove it
 * returns three's own distance for every pose. acgl2 calls it directly.
 *
 * Retail (SmartBox::update_viewer @ 00453ce0) has no ray: it moves the viewer sphere with a CTransition. The ray plus sphere
 * pair here is the web client's approximation of that, unchanged by this move (see the README note).
 */
import { rayPartDistanceXyz, PICK_DOUBLE_SIDE, type PickPart, type PickRay } from './pickGeom.js';

/** The camera's viewer sphere radius (SmartBox viewer_sphere.radius), metres. */
export const BOOM_VIEWER_RADIUS = 0.3;
/** The physics epsilon the land-contact rule uses (acclient PhysicsGlobals EPSILON, 0.0002). */
export const BOOM_PHYSICS_EPSILON = 0.0002;
/** The padding a scenery cylinder gets in the ray stage, metres. */
export const BOOM_CYLINDER_PAD = 0.25;

/**
 * The shortest boom a collision clip leaves (m). Retail has no minimum: the viewer sphere stops where it first touches
 * and the player fades out as it closes (CameraSet::UpdateCamera). The viewer never sits exactly on the pivot only because
 * the look-at direction degenerates there.
 */
export const CAMERA_MIN_BOOM = 0.05;

export interface BoomVec3 { x: number; y: number; z: number }

/**
 * Whether the viewer's path begins in an env cell (SmartBox::update_viewer @ 00453ce0 starts the viewer sphere in the
 * player's cell). `pivotCellId` is the env cell containing the pivot, 0 for none; a sealed cell keeps the player's.
 */
export function viewerBeginsIndoors(playerCellId: number, pivotCellId: number, playerCellSeenOutside: boolean): boolean {
  if ((playerCellId & 0xffff) < 0x100) return false;
  return pivotCellId !== 0 || !playerCellSeenOutside;
}

/**
 * The boom distance at which a viewer that began in an env cell first reaches the land cells, or Infinity when it never
 * does within `maxDist`. The sphere is stepped along the boom in steps of its radius (the last step takes the remainder);
 * `reachesLand(t)` answers for the sphere centred `t` along the boom.
 */
export function viewerLandFrom(maxDist: number, radius: number, reachesLand: (t: number) => boolean): number {
  if (!(maxDist >= 0) || !(radius > 0)) return Infinity;
  for (let t = 0; ; t = Math.min(t + radius, maxDist)) {
    if (reachesLand(t)) return t;
    if (t >= maxDist) return Infinity;
  }
}

/** A contact at `surfaceDist` (the ray's, to the surface) counts as a land contact once the sphere centre would be at or past `landFrom`. */
export function boomLandContactCounts(surfaceDist: number, landFrom: number): boolean {
  return surfaceDist - BOOM_VIEWER_RADIUS >= landFrom - BOOM_PHYSICS_EPSILON;
}

/** A hit on a building shell / land object mesh is ignored before `landFrom` (landFrom 0: outdoors, everything counts). */
export function boomLandMeshSkipped(distance: number, landMesh: boolean, landFrom: number): boolean {
  return landFrom > 0 && landMesh && !boomLandContactCounts(distance, landFrom);
}

/** The second half of the rule for a source in an env cell apart from the pivot's: ignored unless the land cells are reached. */
export function boomApartHitSkipped(distance: number, landFrom: number): boolean {
  return landFrom === 0 || !boomLandContactCounts(distance, landFrom);
}

/**
 * The ray stage's answer from the nearest accepted contact: `reach` (maxDist + the sphere radius) means none; otherwise the
 * sphere centre stops a viewer radius short, never beyond `maxDist` and never below `minBoom`.
 */
export function boomRayAnswer(bestDist: number, reach: number, maxDist: number, minBoom: number): number {
  if (bestDist >= reach) return maxDist;
  return Math.min(maxDist, Math.max(bestDist - BOOM_VIEWER_RADIUS, minBoom));
}

/** The sphere stage's clamp: a sphere contact nearer than the ray's answer replaces it, floored at `minBoom` and never longer. */
export function boomSphereClamp(ray: number, sphere: number, minBoom: number): number {
  return sphere < ray ? Math.min(ray, Math.max(sphere, minBoom)) : ray;
}

/** A scenery / static cylinder obstacle as the ray stage reads it (DungeonCollision's CylinderObstacle has these fields). */
export interface BoomCylinder {
  x: number; z: number; radius: number; bottomY: number; topY: number;
  /** Key is an env cell static ('cs:'): in a cell. */
  inCell: boolean;
  /** The env cell the source is or stands in; 0 for none. */
  envCellId: number;
}

/** The pivot's view of "this env cell is apart from the pivot's group" (DungeonCollision.apart). */
export interface BoomApart { apart(envCellId: number): boolean }

/**
 * One cylinder's contribution to the ray stage: the boom's ground track against the disc of radius + 0.25 m. `dirX`/`dirZ`
 * are the unit horizontal direction, `toBoom` the boom length per horizontal metre. Returns the new nearest distance
 * (`bestDist` unchanged when the cylinder is not met, is above or below the pivot's height, contains the pivot's column, or
 * is ignored by the land / apart rule).
 */
export function boomCylinderBest(
  cyl: BoomCylinder, px: number, py: number, pz: number, dirX: number, dirZ: number, toBoom: number,
  landFrom: number, bestDist: number, apart: BoomApart,
): number {
  if (py < cyl.bottomY - 0.5 || py > cyl.topY + 0.5) return bestDist;
  const ox = px - cyl.x;
  const oz = pz - cyl.z;
  const r = cyl.radius + BOOM_CYLINDER_PAD;
  const b = ox * dirX + oz * dirZ;
  const c = ox * ox + oz * oz - r * r;
  if (c <= 0) return bestDist; // the pivot is inside the disc: keep the boom
  const disc = b * b - c;
  if (disc <= 0) return bestDist; // the ray misses
  const sqrtDisc = Math.sqrt(disc);
  const s1 = -b - sqrtDisc;
  const t1 = s1 * toBoom;
  if (landFrom > 0 && !cyl.inCell && !boomLandContactCounts(t1, landFrom)) return bestDist;
  if (cyl.envCellId !== 0 && apart.apart(cyl.envCellId) && (landFrom === 0 || !boomLandContactCounts(t1, landFrom))) return bestDist;
  return s1 > 0 && t1 < bestDist ? t1 : bestDist;
}

/** A render mesh of the boom's ray stage as a plain part: every face counts (the cast makes every material double sided). */
export interface BoomMeshPart extends PickPart {
  /** A building shell / land object mesh (a mesh under no env cell root). */
  landMesh: boolean;
  /** The env cell the mesh belongs to; -1 for none. */
  envCellId: number;
}

/**
 * The ray's mesh stage without a scene graph: the nearest accepted hit over `parts` along `ray` (origin the pivot, unit
 * direction, near 0, far = reach), or `ray.far` when none. Equal to DungeonCollision.getCameraDistance's three.js loop over
 * the sorted hits: that takes the first hit, in distance order, that the land and apart rules accept, which is the minimum
 * accepted distance over all parts.
 */
export function boomMeshDistance(parts: ArrayLike<BoomMeshPart>, ray: PickRay, landFrom: number, apart: BoomApart): number {
  const o = ray.origin, d = ray.direction;
  return boomMeshDistanceXyz(parts, o.x, o.y, o.z, d.x, d.y, d.z, ray.far, landFrom, apart);
}

/** boomMeshDistance with the ray as plain numbers (near 0): allocates nothing per call. */
export function boomMeshDistanceXyz(
  parts: ArrayLike<BoomMeshPart>, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number,
  landFrom: number, apart: BoomApart,
): number {
  let best = far;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    let gated = landFrom > 0 && p.landMesh;
    if (p.envCellId >= 0 && apart.apart(p.envCellId)) {
      if (landFrom === 0) continue; // every hit of the part is skipped
      gated = true;
    }
    // A hit counts when surface - radius >= landFrom - epsilon (boomLandContactCounts), tested inside the part's triangle loop.
    const dist = gated
      ? rayPartDistanceXyz(ox, oy, oz, dx, dy, dz, 0, far, p, landFrom - BOOM_PHYSICS_EPSILON, BOOM_VIEWER_RADIUS)
      : rayPartDistanceXyz(ox, oy, oz, dx, dy, dz, 0, far, p);
    if (dist < best) best = dist;
  }
  return best;
}

/**
 * DungeonCollision.getCameraDistance without three: the ray stage over plain parts and cylinders. `maxDist` is the sought
 * boom length, `behind*` the boom vector (x, y up, z). Same answer, bit for bit, as the three.js path for the same world.
 */
export function boomRayDistance(
  parts: ArrayLike<BoomMeshPart>, cylinders: ArrayLike<BoomCylinder>, apart: BoomApart, pivot: BoomVec3,
  behindX: number, behindZ: number, maxDist: number, behindY: number, landFrom: number, minBoom: number,
): number {
  const hLen = Math.sqrt(behindX * behindX + behindZ * behindZ);
  const len = Math.sqrt(hLen * hLen + behindY * behindY);
  if (len < 0.001) return maxDist;
  const reach = maxDist + BOOM_VIEWER_RADIUS;
  let bestDist = reach;
  if (parts.length > 0) {
    bestDist = boomMeshDistanceXyz(parts, pivot.x, pivot.y, pivot.z, behindX / len, behindY / len, behindZ / len, reach, landFrom, apart);
  }
  if (hLen > 0.001) {
    const dirX = behindX / hLen;
    const dirZ = behindZ / hLen;
    const toBoom = len / hLen;
    for (let i = 0; i < cylinders.length; i++) bestDist = boomCylinderBest(cylinders[i], pivot.x, pivot.y, pivot.z, dirX, dirZ, toBoom, landFrom, bestDist, apart);
  }
  return boomRayAnswer(bestDist, reach, maxDist, minBoom);
}

/** What the composition reads of the collision world (DungeonCollision's methods of these names). */
export interface BoomCollision {
  getCameraDistance(pivot: BoomVec3, behindX: number, behindZ: number, maxDist: number, behindY: number, landFrom: number, minBoom: number): number;
  findCellContaining(acX: number, acY: number, acZ: number, preferredCellId?: number): number;
  viewerReachesLand(x: number, y: number, z: number, radius: number): boolean;
  viewerSphereContact(pivot: BoomVec3, dx: number, dy: number, dz: number, limit: number, surface?: { landFrom: number }): number;
}

/** The terrain leg (TerrainCollision.getCameraDistance). */
export interface BoomTerrain {
  getCameraDistance(
    startX: number, startY: number, startZ: number, behindX: number, behindZ: number, maxDist: number, behindY?: number,
    viewer?: { landFrom: number; beganIndoors: boolean },
  ): number;
}

/** What the surface composition reads: the collision world, the terrain, each cell's SeenOutside flag. */
export interface BoomSurfaceWorld {
  collision: BoomCollision;
  terrain: BoomTerrain;
  seenOutside(cellId: number): boolean;
}

// surfaceBoomDistance's land probe state: the boom's start and unit direction, read by reachesLandAt (a frame never nests).
const reach: { collision: BoomCollision | null; px: number; py: number; pz: number; ux: number; uy: number; uz: number; r: number } =
  { collision: null, px: 0, py: 0, pz: 0, ux: 0, uy: 0, uz: 0, r: 0 };
function reachesLandAt(t: number): boolean {
  return reach.collision!.viewerReachesLand(reach.px + reach.ux * t, reach.pz + reach.uz * t, reach.py + reach.uy * t, reach.r);
}
// The options objects the terrain and sphere stages take, reused (they read them at once and keep nothing).
const terrainViewer = { landFrom: 0, beganIndoors: false };
const sphereSurface = { landFrom: 0 };
function setTerrainViewer(landFrom: number) { terrainViewer.landFrom = landFrom; terrainViewer.beganIndoors = true; return terrainViewer; }
function setSphereSurface(landFrom: number) { sphereSurface.landFrom = landFrom; return sphereSurface; }

/**
 * The clipped boom length from `pivot` (render world, y up) along (behindX, behindY up, behindZ) for a sought length
 * `maxDist`, with the player in `playerCellId` (an outdoor cell, or a surface building's env cell). From an env cell the
 * land cells (shells, land objects, scenery, terrain) count only from the step that reaches an outside portal (landFrom).
 */
export function surfaceBoomDistance(
  world: BoomSurfaceWorld, playerCellId: number, pivot: BoomVec3,
  behindX: number, behindY: number, behindZ: number, maxDist: number,
): number {
  let landFrom = 0;
  let beganIndoors = false;
  if ((playerCellId & 0xffff) >= 0x100) {
    // AC global (x, y, z up) = render (x, z, y).
    const pivotCell = world.collision.findCellContaining(pivot.x, pivot.z, pivot.y, playerCellId);
    beganIndoors = viewerBeginsIndoors(playerCellId, pivotCell, world.seenOutside(playerCellId));
    const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
    if (beganIndoors && len > 0.001) {
      const ux = behindX / len, uy = behindY / len, uz = behindZ / len;
      const r = BOOM_VIEWER_RADIUS;
      // One probe function for every frame (its inputs are in `reach`), so the call builds no closure.
      reach.collision = world.collision; reach.px = pivot.x; reach.py = pivot.y; reach.pz = pivot.z;
      reach.ux = ux; reach.uy = uy; reach.uz = uz; reach.r = r;
      try {
        landFrom = viewerLandFrom(maxDist, r, reachesLandAt);
      } finally {
        reach.collision = null; // never keep the world's collision alive past the call, even if a probe throws
      }
    }
  }
  // The mesh ray (render meshes and cylinders) and the terrain.
  const ray = Math.min(
    world.collision.getCameraDistance(pivot, behindX, behindZ, maxDist, behindY, landFrom, CAMERA_MIN_BOOM),
    world.terrain.getCameraDistance(pivot.x, pivot.y, pivot.z, behindX, behindZ, maxDist, behindY,
      beganIndoors ? setTerrainViewer(landFrom) : undefined),
  );
  // Then the viewer sphere over the physics collision; `landFrom` carries the cell rule into the sweep.
  const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
  if (!(len > 0.001) || !(ray > 0)) return ray;
  const sphere = world.collision.viewerSphereContact(pivot, behindX / len, behindY / len, behindZ / len, ray, setSphereSurface(landFrom));
  return boomSphereClamp(ray, sphere, CAMERA_MIN_BOOM);
}

/**
 * The clipped boom length in a dungeon (a landblock of env cells only): the ray over the cells' render meshes and cylinders,
 * then the viewer sphere over the cells' BSPs and their static objects, whichever is nearer. The ray and the sphere share
 * the CAMERA_MIN_BOOM floor, never longer than the ray.
 */
export function dungeonBoomDistance(
  collision: Pick<BoomCollision, 'getCameraDistance' | 'viewerSphereContact'>, pivot: BoomVec3,
  behindX: number, behindY: number, behindZ: number, maxDist: number,
): number {
  const ray = collision.getCameraDistance(pivot, behindX, behindZ, maxDist, behindY, 0, CAMERA_MIN_BOOM);
  const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
  if (!(len > 0.001) || !(ray > 0)) return ray;
  const sphere = collision.viewerSphereContact(pivot, behindX / len, behindY / len, behindZ / len, ray);
  return boomSphereClamp(ray, sphere, CAMERA_MIN_BOOM);
}

export { PICK_DOUBLE_SIDE as BOOM_PART_SIDE };
