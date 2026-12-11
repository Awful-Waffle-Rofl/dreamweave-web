/**
 * BUG.bunker-camera-in-head — the surface camera boom's collision sweep with
 * retail's cell rule (SmartBox::update_viewer @ 00453ce0: CTransition with
 * init_object(player, 0x5c) IsViewer | PathClipped | FreeRotate |
 * PerfectClip, the 0.3 m viewer sphere, from the player's cell).
 *
 * Outdoors the boom meets everything: building shells and land objects
 * (DungeonCollision's render meshes and cylinders) and the terrain. From an
 * env cell the viewer meets its cell's geometry always, and the land cells
 * only out through an outside portal (viewerLandFrom); the terrain then only
 * where the step crosses its plane (viewerTerrainStepCollides). Before this,
 * from the stairs of a classic town bunker (A9B4 0x187) or the top of the end
 * of retail drudge statue ramp (A9B4 0x176–0x178) the terrain overhead and
 * the hut's / pedestal's shell clipped the whole boom and the camera sat in
 * the player's head.
 */
import type * as THREE from 'three';
import type { TerrainCollision } from '@ac/shared';
import { DungeonCollision } from '../world/DungeonCollision.js';
import { CAMERA_FAR_LIMIT, CAMERA_MAX_ELEVATION, CAMERA_MIN_BOOM, viewerBeginsIndoors, viewerLandFrom } from './RetailCamera.js';

/** What the sweep reads: the surface collision world (shells, cells, land objects), the terrain, each cell's SeenOutside flag. */
export interface SurfaceViewerWorld {
  collision: Pick<DungeonCollision, 'getCameraDistance' | 'findCellContaining' | 'viewerReachesLand' | 'viewerReachesLandFrom' | 'viewerSphereContact'>;
  terrain: Pick<TerrainCollision, 'getCameraDistance'>;
  seenOutside(cellId: number): boolean;
}

/** surfaceViewerDistance's land probe state: the boom's start and unit direction, read by `reachesLandAt` (a frame never nests). */
const reach: { collision: Pick<DungeonCollision, 'viewerReachesLand'> | null; px: number; py: number; pz: number; ux: number; uy: number; uz: number; r: number } =
  { collision: null, px: 0, py: 0, pz: 0, ux: 0, uy: 0, uz: 0, r: 0 };
function reachesLandAt(t: number): boolean {
  return reach.collision!.viewerReachesLand(reach.px + reach.ux * t, reach.pz + reach.uz * t, reach.py + reach.uy * t, reach.r);
}
function setTerrainViewer(landFrom: number) { terrainViewer.landFrom = landFrom; terrainViewer.beganIndoors = true; return terrainViewer; }
function setSphereSurface(landFrom: number) { sphereSurface.landFrom = landFrom; return sphereSurface; }
/** The options objects the terrain and sphere stages take, reused (they read them at once and keep nothing). */
const terrainViewer = { landFrom: 0, beganIndoors: false };
const sphereSurface = { landFrom: 0 };

/**
 * The clipped boom length from `pivot` (THREE world) along (behindX, behindY
 * up, behindZ) for a sought length `maxDist`, with the player in
 * `playerCellId` (an outdoor cell, or a surface building's env cell).
 */
export function surfaceViewerDistance(
  world: SurfaceViewerWorld, playerCellId: number, pivot: THREE.Vector3,
  behindX: number, behindY: number, behindZ: number, maxDist: number,
): number {
  let landFrom = 0;
  let beganIndoors = false;
  if ((playerCellId & 0xffff) >= 0x100) {
    // AC global (x, y, z up) = THREE (x, z, y).
    const pivotCell = world.collision.findCellContaining(pivot.x, pivot.z, pivot.y, playerCellId);
    beganIndoors = viewerBeginsIndoors(playerCellId, pivotCell, world.seenOutside(playerCellId));
    const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
    if (beganIndoors && len > 0.001) {
      const ux = behindX / len, uy = behindY / len, uz = behindZ / len;
      const r = DungeonCollision.VIEWER_SPHERE_RADIUS;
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
  // The mesh ray (render meshes and cylinders) and the terrain, as before.
  const ray = Math.min(
    world.collision.getCameraDistance(pivot, behindX, behindZ, maxDist, behindY, landFrom, CAMERA_MIN_BOOM),
    world.terrain.getCameraDistance(pivot.x, pivot.y, pivot.z, behindX, behindZ, maxDist, behindY,
      beganIndoors ? setTerrainViewer(landFrom) : undefined),
  );
  // Then the 0.3 m viewer sphere over the physics collision: building shells, env cells and their statics, land
  // objects and scenery (BUG.camera-wall-clip-surface). `landFrom` carries the cell rule into the sweep: from an env
  // cell the land cells (shells, land objects, scenery) count only from the step that reaches them.
  const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
  if (!(len > 0.001) || !(ray > 0)) return ray;
  const sphere = world.collision.viewerSphereContact(pivot, behindX / len, behindY / len, behindZ / len, ray, setSphereSurface(landFrom));
  return sphere < ray ? Math.min(ray, Math.max(sphere, CAMERA_MIN_BOOM)) : ray;
}

/**
 * BUG.camera-wall-clip - the clipped boom length from `pivot` (THREE world) along (behindX, behindY up, behindZ) in a
 * dungeon (a landblock of env cells only): getCameraDistance's answer for the cells' render meshes and cylinders,
 * then the 0.3 m viewer SPHERE swept against the cells' BSPs and their static objects' part BSPs
 * (DungeonCollision.viewerSphereContact), whichever is nearer. The mesh ray alone left the camera in a floor-to-ceiling
 * pilaster standing behind the player (statics are no render mesh of the dungeon group) and a few centimetres off a
 * wall the boom ran along.
 */
export function dungeonViewerDistance(
  collision: Pick<DungeonCollision, 'getCameraDistance' | 'viewerSphereContact'>, pivot: THREE.Vector3,
  behindX: number, behindY: number, behindZ: number, maxDist: number,
): number {
  const ray = collision.getCameraDistance(pivot, behindX, behindZ, maxDist, behindY, 0, CAMERA_MIN_BOOM);
  const len = Math.sqrt(behindX * behindX + behindY * behindY + behindZ * behindZ);
  if (!(len > 0.001) || !(ray > 0)) return ray;
  const sphere = collision.viewerSphereContact(pivot, behindX / len, behindY / len, behindZ / len, ray);
  // The ray and the sphere share the CAMERA_MIN_BOOM floor (no 0.5 m): a player standing 0.48 m off a wall with the boom
  // running into it has a sphere contact at 0.2 m, and the viewer sits there - the retail answer, the player fading
  // out as the viewer closes (CameraSet::UpdateCamera) - where a 0.5 m boom puts the eye 0.1 m inside the wall.
  // Never longer than the ray: a contact nearer than the floor does not lift the boom past an earlier clip.
  return sphere < ray ? Math.min(ray, Math.max(sphere, CAMERA_MIN_BOOM)) : ray;
}

/**
 * The viewer's cell for SmartBox::RenderNormalMode @ 00453aa0 (outdoors:
 * useSunlightSet(1), LScape::draw; else DrawInside from the cell): where the
 * viewer sphere ended, not the player's cell. 0 = outdoors.
 *
 * SmartBox::update_viewer @ 00453ce0 moves the 0.3 m viewer sphere from the
 * player's cell to the sought position with a CTransition and takes
 * `sphere_path.curr_cell`: the cell changes only through a portal
 * (CEnvCell::find_transit_cells @ 0052c820), so the viewer is outdoors only
 * once the path left an env cell through an OUTSIDE portal. A camera that
 * merely stopped inside a wall or past a corner is still in the cell it
 * last occupied (the cell's own BSP held the sphere), and a transition that
 * fails outright falls back to the player's position and cell
 * (set_viewer(player->m_position, 1)). Before BUG.camera-door-threshold the
 * rule here was "uncontained camera + SeenOutside player cell = outdoors",
 * and every cell of a SeenOutside building (all 123 cells of Holtburg's A9B4
 * are) flipped the frame outdoors - viewer light off, single ordinary pass -
 * the moment the boom ended in a wall's thickness.
 *
 * Here the pivot-to-camera segment stands in for the transition: walk it in
 * viewer-radius steps tracking the env cell (findCellContaining from the
 * last one); when the next point is in no cell, the viewer has left through
 * an outside portal iff the sphere at the last contained point reaches the
 * land cells (viewerReachesLandFrom: within a radius of an outside portal
 * plane of any cell of that cell's array, the find_transit_cells test), else
 * the cell holds it and the walk goes on past the gap.
 *
 * BUG.doorway-pvs-over-terrain - an outdoor player's viewer is not always
 * outdoors: the transition from a land cell enters a building's cells through
 * its portals, so a camera trailing back through a doorway (or into a counter
 * window) as the player steps out is in that SeenOutside cell, and the frame
 * is drawn from it (PView::DrawInside). The boom is clipped by the shells, so
 * a camera inside one got there through an opening: containment stands in
 * for the transition.
 *
 * `pivot` is the boom's start (THREE world: the point 1.5 m over the player's
 * feet), the camera the clipped viewer position.
 */
export function surfaceViewerCell(
  world: Pick<SurfaceViewerWorld, 'seenOutside'> & { collision: Pick<DungeonCollision, 'findCellContaining' | 'viewerReachesLandFrom'> },
  playerCellId: number, camera: THREE.Vector3, pivot: THREE.Vector3,
): number {
  if ((playerCellId & 0xffff) < 0x100) {
    const cell = world.collision.findCellContaining(camera.x, camera.z, camera.y);
    return cell !== 0 && world.seenOutside(cell) ? cell : playerCellId;
  }
  const direct = world.collision.findCellContaining(camera.x, camera.z, camera.y, playerCellId);
  if (direct !== 0) return direct;
  const r = DungeonCollision.VIEWER_SPHERE_RADIUS;
  const dx = camera.x - pivot.x, dy = camera.y - pivot.y, dz = camera.z - pivot.z;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  // No boom path (a pivot never set this session, or one a teleport left far behind): retail's failed transition
  // keeps the player's cell, and a walk of thousands of steps is not made for it.
  if (!(len <= MAX_VIEWER_PATH)) return playerCellId;
  const steps = Math.min(MAX_VIEWER_STEPS, Math.max(1, Math.ceil(len / r)));
  let held = 0;
  let lx = pivot.x, ly = pivot.y, lz = pivot.z;
  let leftTested = false; // the last point in a cell has been tested against its cell array's outside portals
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = pivot.x + dx * t, y = pivot.y + dy * t, z = pivot.z + dz * t;
    // AC global (x, y, z up) = THREE (x, z, y).
    const c = world.collision.findCellContaining(x, z, y, held || playerCellId);
    if (c !== 0) { held = c; lx = x; ly = y; lz = z; leftTested = false; continue; }
    if (held === 0) continue; // before the segment's first cell: nothing has been left yet
    // A gap after a cell. The transition moves the sphere on in steps and, at each, looks for the land cells over the
    // cell array of the cell it holds (CEnvCell::find_transit_cells): left through an outside portal iff the sphere at
    // the last point in a cell, or at any sample since (the gap can be a metre of wall or niche before the portal), is within a radius of an outside portal plane of
    // any cell of that array. Not so: a wall's thickness or a seam between two cells, and the path goes on - the next
    // cell it enters (or the end of it) decides, never the first gap sample alone.
    if (!leftTested) {
      leftTested = true;
      if (world.collision.viewerReachesLandFrom(lx, lz, ly, r, held)) return 0;
    }
    if (world.collision.viewerReachesLandFrom(x, z, y, r, held)) return 0;
  }
  // The path never left a cell by an outside portal, or never was in one: the cell it last held (retail's failed
  // transition keeps the player's cell).
  return held !== 0 ? held : playerCellId;
}

/**
 * The longest pivot-to-camera path (metres) that is a boom: the farthest zoom CameraController.zoomTick allows is
 * CAMERA_FAR_LIMIT of horizontal distance, so at the steepest elevation the boom is held at (CAMERA_MAX_ELEVATION) the
 * boom itself is CAMERA_FAR_LIMIT / cos(elevation), about 100 m, plus a metre of margin (level it is 10 m). A pivot that a
 * teleport left farther behind than this is no path. The cap ignores the map view, whose boom reaches 450 m: that path is
 * no boom here and falls back to the player's cell, the same as retail's failed transition.
 */
export const MAX_VIEWER_PATH = CAMERA_FAR_LIMIT / Math.cos(CAMERA_MAX_ELEVATION) + 1;
/** The most radius-steps a viewer path is walked in (MAX_VIEWER_PATH over the 0.3 m viewer radius: about 340). */
const MAX_VIEWER_STEPS = Math.ceil(MAX_VIEWER_PATH / DungeonCollision.VIEWER_SPHERE_RADIUS);
