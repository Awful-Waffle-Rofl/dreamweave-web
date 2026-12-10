/**
 * Draw census: the per-frame steps main.ts runs before the world draw, mirrored for a parked player and a
 * still camera (tools/lib/draw-census/world.ts builds the world). Every block cites the main.ts line it copies
 * (this tree). Outdoors only: the census spot must be outside every interior cell, and settle()
 * refuses a pose whose camera lands in one (the two-pass indoor view, main.ts:3023-3038, is not mirrored).
 */
import * as THREE from 'three';
import { TerrainManager } from '../../../packages/renderer/src/terrain/TerrainManager.js';
import { TerrainCollision } from '../../../packages/shared/src/physics/TerrainCollision.js';
import { RetailCameraRig } from '../../../packages/renderer/src/scene/RetailCameraRig.js';
import { CAMERA_DEFAULT_PIVOT_Z, CAMERA_IN_HEAD_Y, DEFAULT_VIEWER_BACK, DEFAULT_VIEWER_UP } from '../../../packages/renderer/src/scene/RetailCamera.js';
import { cameraGateView } from '../../../packages/renderer/src/scene/IndoorView.js';
import { applySurfaceCellVisibility, objectCellDrawn, type SurfaceCellClip, type SurfaceView } from '../../../packages/renderer/src/world/buildingCells.js';
import { setCellStencilClip } from '../../../packages/renderer/src/world/PortalPunch.js';
import { FAR_INTERIOR_DREAMWEAVE_DEFAULT } from '../../../packages/renderer/src/dreamweave/world/farBuildingInterior.js';
import { DOORWAY_FLOOD_DREAMWEAVE_DEFAULT, DOORWAY_PLANES_DREAMWEAVE_DEFAULT, DoorwayRectCull, doorwayCullConditions, doorwayCullEnabled, doorwayFloodMode, type DoorwayFloodMode } from '../../../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { syncFurnitureClip } from '../../../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip, type ObjectClipObject } from '../../../packages/renderer/src/dreamweave/world/objectClip.js';
import type { CensusWorld } from './world.js';

/** A camera pose: the default retail rig behind a player at (x, z) facing `yaw`, or a recorded live camera. */
export type CensusPose =
  | { kind: 'rig'; x: number; z: number; yaw: number }
  | { kind: 'recorded'; x: number; z: number; feetY: number; matrixWorld: number[]; projectionMatrix: number[] };

export interface FrameState {
  /** Player (pivot) position, three world: x east, z = AC north. */
  playerX: number;
  playerZ: number;
  feetY: number;
  /** main.ts currentSurfaceCellId: 0 outdoors. */
  surfaceCellId: number;
  /** The replayed server objects (ServerObjectManager), or null when none are modeled. */
  objects?: {
    updateInteriorVisibility(cellDrawn: (objCellId: number) => boolean | undefined): void;
    getAllObjects(): Map<number, ObjectClipObject>;
    ownGuids(): readonly number[];
  } | null;
  /** The DreamWeave doorway-rectangle wall cull (main.ts:22528); default on, as the DreamWeave edition ships it. */
  doorwayCull?: boolean;
  /**
   * The DreamWeave doorway flood (main.ts applyDoorwayRectCull's flood inputs, dreamweave/world/doorwayFlood.ts): 'on' walks each open doorway's
   * rooms, 'dry' computes and tags without hiding, 'off' is the union of every punch. Default: the edition's default (off until the live checks pass).
   */
  doorwayFlood?: DoorwayFloodMode;
  /**
   * The doorway planes stage (dreamweave/world/portalViews.ts, main.ts applyDoorwayRectCull's planes input): 'on' re-tests the walls, furniture and parts stage 1 kept against the doorway as
   * world half-spaces. Absent = the DreamWeave edition's default (on).
   */
  doorwayPlanes?: DoorwayFloodMode;
  /**
   * The far-interior rule (dreamweave/world/farBuildingInterior.ts, main.ts updateSurfaceCellVisibility's interiorLevel): a building's doorway gates open only while its current
   * degrade level has doorway polygons. Absent = the DreamWeave edition's default (on).
   */
  farInterior?: boolean;
  /** The DreamWeave furniture clip (main.ts applyDoorwayRectCull's syncFurnitureClip); default on. */
  furnitureClip?: boolean;
  /** The DreamWeave server-object clip (main.ts applyDoorwayRectCull's safeSyncObjectClip); default on. */
  objectClip?: boolean;
}

/** main.ts:3115-3136 feedTerrainCollision, into a collision of the census's own (the player's ground height). */
export function terrainHeightAt(world: CensusWorld, x: number, z: number): number {
  const tc = new TerrainCollision();
  const { blockX, blockY } = TerrainManager.worldToBlock(x, z);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bx = blockX + dx, by = blockY + dy;
      if (bx < 0 || bx > 0xff || by < 0 || by > 0xff) continue;
      const lbMesh = world.terrainManager.getMesh(TerrainManager.blockToFileId(bx, by));
      if (lbMesh) tc.setLandblock(bx, by, { heights: Array.from({ length: 81 }, (_, i) => lbMesh.geometry.positions[i * 3 + 1]), blockX: bx, blockY: by });
    }
  }
  const h = tc.getHeightAt(x, z);
  if (h === null) throw new Error(`no terrain under (${x}, ${z}): the block is not loaded`);
  return h;
}

/**
 * Stream terrain and landblock objects around the player and settle every queued load (main.ts:22298-22325:
 * terrainRenderer.update, streamAround, pump). The live game pumps under a time budget over many frames; the
 * census pumps until nothing more builds, which is the settled scene a parked player sees.
 */
export function streamSettled(world: CensusWorld, x: number, z: number, yaw: number): void {
  world.terrainRenderer.update(x, z);
  world.terrainRenderer.finishDeferredVisuals();
  const { blockX: bx, blockY: by } = TerrainManager.worldToBlock(x, z);
  world.landblockObjects.streamAround(bx, by);
  const viewer = { x, z, dirX: -Math.sin(yaw), dirZ: -Math.cos(yaw) };
  let last = -1;
  for (let i = 0; i < 64; i++) {
    world.landblockObjects.pump(bx, by, viewer);
    const c = world.landblockObjects.census();
    const sig = c.blocks * 1e6 + c.shownBlocks * 1e3 + c.cellMeshesBuilt;
    if (sig === last) return;
    last = sig;
  }
  throw new Error('landblock streamer did not settle in 64 pumps');
}

const rig = new RetailCameraRig();
const rigPivot = new THREE.Vector3();
const ZERO_V = { x: 0, y: 0, z: 0 };

/**
 * Place the world camera. A rig pose runs the shipped RetailCameraRig for a fresh viewer (its sought frame is
 * its target frame: no easing), at the retail default offset (RetailCamera.ts DEFAULT_VIEWER_BACK / _UP),
 * as main.ts:22086-22121 calls it for a player standing still on level ground with Align-to-slope off. The
 * camera collision sweep (main.ts:22122-22162) is not mirrored: an open spot never clips the boom.
 */
export function placeCamera(world: CensusWorld, pose: CensusPose, feetY: number): void {
  const cam = world.sceneManager.camera;
  if (pose.kind === 'recorded') {
    const m = new THREE.Matrix4().fromArray(pose.matrixWorld);
    m.decompose(cam.position, cam.quaternion, cam.scale);
    cam.updateMatrixWorld(true);
    cam.projectionMatrix.fromArray(pose.projectionMatrix);
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    return;
  }
  rig.reset();
  rig.update({
    pivot: rigPivot.set(pose.x, feetY + CAMERA_DEFAULT_PIVOT_Z, pose.z),
    facing: pose.yaw, lookingDown: false, trackTarget: null, orbit: 0,
    back: DEFAULT_VIEWER_BACK, up: DEFAULT_VIEWER_UP,
    inHead: false, inHeadAhead: CAMERA_IN_HEAD_Y, lookPitch: 0, align: false,
    velocity: ZERO_V, contactNormal: null, tStiffness: 0.45, rStiffness: 0.45, dt: 1 / 60,
  });
  cam.position.copy(rig.soughtPosition);
  cam.quaternion.copy(rig.soughtQuaternion);
  cam.updateMatrixWorld(true);
}

const surfaceView: SurfaceView = {
  viewpoints: [{ x: 0, y: 0, z: 0 }],
  frustum: Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 0 })),
};
const surfaceCellClip: SurfaceCellClip<THREE.Object3D> = { enabled: true, set: (mesh, on) => { setCellStencilClip(mesh, on); } };
const emptyPvs = new Set<number>();
const viewerPos = new THREE.Vector3();
/** main.ts appliedSurfaceCellGeneration, per world. */
const applied = new WeakMap<CensusWorld, number>();
/** main.ts doorwayRectCull, per world (it owns the wall meshes it hid). */
const doorwayCulls = new WeakMap<CensusWorld, DoorwayRectCull>();

/**
 * One frame's pre-draw work for a parked outdoor player (main.ts frameStep, in its order):
 *   :21990 updateBuildingShells; :22195-22211 sky follows the camera, viewer light off outdoors;
 *   :22363 / :2945-2981 surface-cell visibility (outdoors: no current cell, empty PVS, camera portal gate,
 *   doorway clip on); :22369-22375 server objects in env cells follow their cell; :22486-22498 degrade levels for parts, the three pools and cell furniture;
 *   :22527-22528 the DreamWeave furniture clip and doorway-rectangle cull, :22537 its afterRender (outdoors: no indoor view, doorway clip on).
 * Then SceneManager.render (frameHook / indoor / plain, SceneManager.ts:373-386).
 */
export function frameStep(world: CensusWorld, st: FrameState, dt = 1 / 60): void {
  const lbo = world.landblockObjects;
  lbo.updateBuildingShells(st.playerX, st.playerZ);
  const cam = world.sceneManager.camera;
  cam.updateMatrixWorld();
  cam.getWorldPosition(viewerPos);

  // main.ts:22195-22198 - the sky (clock held by freezeTimeOfDay: update re-applies the frozen phase).
  world.skybox.setPlayerOutside(true);
  world.skybox.update(dt);
  world.skybox.updateSkyObjectPositions(viewerPos);
  // main.ts:22210-22211 - the viewer light is active only inside a cell.
  world.viewerLight.visible = false;

  // main.ts:2945-2981 updateSurfaceCellVisibility, outdoors.
  if (lbo.landscapeVisible) {
    let found = 0;
    if (st.surfaceCellId !== 0 || lbo.buildingShells.some((b) => b.wasInside)) {
      found = world.outdoorCollision.nextBodyCell(st.surfaceCellId, st.playerX, st.playerZ, st.feetY);
    }
    if (found !== 0) throw new Error(`census spot is inside interior cell 0x${found.toString(16)}: only outdoor spots are modeled`);
    // The PVS (empty outdoors) and the retire pass rerun only when the cell or the block set changed (main.ts:2970-2985).
    if (applied.get(world) !== lbo.surfaceCellGeneration) {
      applied.set(world, lbo.surfaceCellGeneration);
      lbo.retireSurfaceCells(((Math.floor(st.playerX / 192) & 0xff) << 8) | (Math.floor(st.playerZ / 192) & 0xff));
    }
    cameraGateView(cam, surfaceView);
    // main.ts updateSurfaceCellVisibility: the far-interior rule's level pick is every part's (DegradeLod.levelFor).
    surfaceView.interiorLevel = (st.farInterior ?? FAR_INTERIOR_DREAMWEAVE_DEFAULT) ? (chain, distance) => world.degradeLod.levelFor(chain, distance) : undefined;
    surfaceCellClip.enabled = true;
    applySurfaceCellVisibility(lbo.surfaceCellRegistry, -1, emptyPvs, surfaceView, surfaceCellClip);
  }
  // main.ts:22369-22375 (DECOMP.interior-objects-culled) - an env-cell object draws only with its cell, so it
  // follows the cell pass just run (outdoors: no dungeon stream, the surface building-cell rule only).
  st.objects?.updateInteriorVisibility((cellId) => objectCellDrawn(cellId, null, lbo.surfaceCellRegistry));

  // main.ts:22486-22498 - degrade levels from the camera position.
  world.degradeLod.tick(dt);
  world.degradeLod.updateParts(viewerPos, world.sceneManager.scene);
  world.sceneryPool.updateLod(viewerPos);
  world.staticsPool.updateLod(viewerPos);
  world.buildingsPool.updateLod(viewerPos);
  world.envCellRenderer.updateFurnitureLod(viewerPos);

  // main.ts:22527-22528 - updateIndoorView (outdoors: no indoor view, settle() refuses a camera in a cell), then
  // applyDoorwayRectCull (main.ts:2917-2923): the doorway clip is on and the stub context has a stencil buffer.
  // main.ts applyDoorwayRectCull: the furniture clip's hooks first (dreamweave/world/furnitureClip.ts).
  syncFurnitureClip(st.furnitureClip !== false, lbo.surfaceCellRegistry);
  // Then the server-object clip, after updateInteriorVisibility above (dreamweave/world/objectClip.ts).
  syncObjectClip(st.objectClip !== false && !!st.objects, st.objects ? st.objects.getAllObjects().values() : [], lbo.surfaceCellRegistry,
    st.objects ? st.objects.ownGuids() : []);
  let cull = doorwayCulls.get(world);
  if (!cull) { cull = new DoorwayRectCull(); doorwayCulls.set(world, cull); }
  // main.ts runDoorwayRectCull: the flood's mode, its cell data (EnvCellRenderer) and the surface-cell generation.
  cull.floodMode = st.doorwayFlood ?? doorwayFloodMode(DOORWAY_FLOOD_DREAMWEAVE_DEFAULT, null, false);
  cull.planesMode = st.doorwayPlanes ?? doorwayFloodMode(DOORWAY_PLANES_DREAMWEAVE_DEFAULT, null, false);
  cull.floodData = (id) => world.envCellRenderer.getCellCollisionData(id);
  cull.floodGeneration = lbo.surfaceCellGeneration;
  // The census calls frame(), not main.ts's safeFrame(): a throw here must fail the census run, not be absorbed.
  cull.frame(doorwayCullEnabled(doorwayCullConditions({
    pageSwitch: st.doorwayCull !== false, debugOn: true, clipEnabled: true, landscapeVisible: lbo.landscapeVisible,
    indoorView: null, renderer: world.sceneManager.renderer,
  })), lbo.surfaceCellRegistry, cam);
}

/** main.ts right after sceneManager.render(): the furniture hidden for that draw shows again. */
export function afterDraw(world: CensusWorld): void {
  doorwayCulls.get(world)?.afterRender();
}
