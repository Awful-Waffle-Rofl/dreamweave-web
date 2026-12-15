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
import type { TerrainCollision } from '@ac/shared';
import { dungeonBoomDistance, surfaceBoomDistance, type BoomVec3 } from '@ac/world-geom/cameraBoom.js';
import { DungeonCollision } from '../world/DungeonCollision.js';
import { CAMERA_FAR_LIMIT, CAMERA_MAX_ELEVATION } from './RetailCamera.js';

/** What the sweep reads: the surface collision world (shells, cells, land objects), the terrain, each cell's SeenOutside flag. */
export interface SurfaceViewerWorld {
  collision: Pick<DungeonCollision, 'getCameraDistance' | 'findCellContaining' | 'viewerReachesLand' | 'viewerReachesLandFrom' | 'viewerSphereContact' | 'knowsOutsidePortals'>;
  terrain: Pick<TerrainCollision, 'getCameraDistance'>;
  seenOutside(cellId: number): boolean;
}

/**
 * The clipped boom length from `pivot` (THREE world) along (behindX, behindY
 * up, behindZ) for a sought length `maxDist`, with the player in
 * `playerCellId` (an outdoor cell, or a surface building's env cell).
 * The composition is @ac/world-geom's surfaceBoomDistance (three-free); this is its entry for the renderer's vectors (anything with x, y, z).
 */
export function surfaceViewerDistance(
  world: SurfaceViewerWorld, playerCellId: number, pivot: BoomVec3,
  behindX: number, behindY: number, behindZ: number, maxDist: number,
): number {
  return surfaceBoomDistance(world, playerCellId, pivot, behindX, behindY, behindZ, maxDist);
}

/**
 * BUG.camera-wall-clip - the clipped boom length from `pivot` (THREE world) along (behindX, behindY up, behindZ) in a
 * dungeon (a landblock of env cells only): getCameraDistance's answer for the cells' render meshes and cylinders,
 * then the 0.3 m viewer SPHERE swept against the cells' BSPs and their static objects' part BSPs
 * (DungeonCollision.viewerSphereContact), whichever is nearer. The composition is @ac/world-geom's dungeonBoomDistance.
 */
export function dungeonViewerDistance(
  collision: Pick<DungeonCollision, 'getCameraDistance' | 'viewerSphereContact'>, pivot: BoomVec3,
  behindX: number, behindY: number, behindZ: number, maxDist: number,
): number {
  return dungeonBoomDistance(collision, pivot, behindX, behindY, behindZ, maxDist);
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
  world: Pick<SurfaceViewerWorld, 'seenOutside'> & { collision: Pick<DungeonCollision, 'findCellContaining' | 'viewerReachesLandFrom' | 'knowsOutsidePortals'> },
  playerCellId: number, camera: BoomVec3, pivot: BoomVec3,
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
    // BUG.doorway-flash - a pivot in no cell begins the path in the player's cell: update_viewer's AdjustPosition of the
    // pivot failed, so the transition starts from player->cell (SmartBox::update_viewer @ 00453ce0), and the land test
    // below runs from the pivot itself. The drawn player (and so the pivot) trails the physics position that picked the
    // cell by part of an animation step; on the frame the body crosses a doorway's portal the pivot is still just
    // outside it, and the walk used to skip every sample as "before the first cell" and fall through to the player's
    // cell: one frame drawn from inside with the camera out on the street.
    // The reach is the land test's: the pivot within a viewer radius (0.3 m) of the player cell array's outside portal
    // area. The smoother's lag is at most one step (about 0.13 m at a run), so the pivot is that close on the crossing
    // frame; a pivot trailing farther (0.4 m and up) is not reached and keeps the player's cell, as before this fix
    // (pinned by BUG.doorway-flash's lag-bound test). A player cell whose portals the collision does not know (not
    // registered, or registered without them) would answer "reached" for anything: it keeps the old walk.
    if (held === 0) {
      if (!world.collision.knowsOutsidePortals(playerCellId)) continue;
      held = playerCellId;
    }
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
  // The path never left a cell by an outside portal: the cell it last held (the player's, for a path that began in
  // none and never entered one: retail's failed transition keeps the player's cell).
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
