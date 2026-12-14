/**
 * Enhanced Graphics (Wave B seam): the world state effects may read, behind one interface so the phases
 * never import main.ts's closures. main.ts builds it once with createGfxWorldEnv; tests use NULL_ENV or
 * a plain object. Sealed-interior and sun state are read only through here.
 */
import type * as THREE from 'three';
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import type { FogExtension } from '../../effects/SkyboxRenderer.js';
import { skyFog as sharedFog, type SkyFogRecord, type SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';
import { createSkyDiscRecord, type SkyDiscRecord } from '@ac/world-geom/records/skyDisc.js';
import type { ServerObject } from '../../world/ServerObjectManager.js';
import type { GfxLandHeights } from './horizon/landHeights.js';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { backdropVisible, backdropVisibleMemo, type IndoorViewContext } from '../../scene/IndoorView.js';

export type { GfxLandHeights } from './horizon/landHeights.js';

/**
 * One loaded landblock's terrain as the water field reads it (structural: TerrainManager's LandblockMesh).
 * The block is file id `id`: blockX = (id >> 24) & 0xff, blockY = (id >> 16) & 0xff, world offset
 * (blockX * 192, 0, blockY * 192). Vertex (col, row) of the 9x9 grid is index col * 9 + row; cell (col, row) of
 * the 8x8 grid is index col * 8 + row.
 */
export interface GfxTerrainBlock {
  /** Per-cell BASE terrain type (64 entries, TexMerge's base pick): what the cell's base material is. */
  readonly cellTerrainTypes: readonly number[];
  /** Per-cell corner terrain types (256 entries, cell * 4 + corner, corners SW, SE, NE, NW). */
  readonly cellCornerTerrainTypes: readonly number[];
  /** Block-local vertex positions (81 * 3): x = col * 24, y = height, z = row * 24. */
  readonly geometry: { readonly positions: Float32Array };
}

/** The retail fallback sky gradient's colours as SkyboxRenderer stores them (the fog colour, and the dimmed zenith). */
export interface GfxSkyColors {
  /** SkyboxRenderer.horizonColor: the fog colour. */
  readonly horizon: THREE.Color;
  /** SkyboxRenderer.skyColor: the fog colour times (0.35 + sun brightness * 0.5). */
  readonly zenith: THREE.Color;
}

export interface GfxWorldEnv {
  /** The sky lights record (`records/skyLight`: the sun direction, colour and level, SkyboxRenderer's light tick writes it), or null when there is none. */
  sun(): SkyLightsRecord | null;
  /** The viewer is in a sealed interior (SkyboxRenderer.isSealedInterior): no landscape, no sky. */
  sealedInterior(): boolean;
  /** A Setup's model (SetupModelRenderer.loadSetupModel), or null. */
  loadSetupModel(id: number): SetupModel | null;
  /** Every server object known now (ServerObjectManager.getAllObjects), or none before login. */
  serverObjects(): Iterable<ServerObject>;
  /** The missiles in flight (ServerObjectManager.liveProjectileObjects: tracked projectiles that still have the Missile bit), or none. */
  liveProjectiles(): Iterable<ServerObject>;
  /** The local player's model root, or null before it exists. */
  playerRoot(): THREE.Object3D | null;
  /** UiEffects of an item the player has equipped, from the player's own equipment list. */
  ownItemUiEffects(guid: number): number | undefined;
  /** The sky-object group (SkyboxRenderer.skyObjectsGroup; not the discs, see `skyDiscs`) holding the retail star dome, or null before the sky exists. */
  skyObjects(): THREE.Object3D | null;
  /** The sun and moon discs of the sky in force (`records/skyDisc`, SkyboxRenderer.discs): the source images skydetail bakes and the sun the High sun aim measures. Empty before the sky exists. */
  skyDiscs(): SkyDiscRecord;
  /** The in-game time of day, 0 = midnight, 0.5 = noon (SkyboxRenderer.currentTimeOfDay). */
  timeOfDay(): number;
  /** SkyboxRenderer.alwaysDaylight: the Always Daylight option is on (the sun light is GetLighting(0.5) whatever the clock). */
  alwaysDaylight(): boolean;
  /** Seconds of retail cloud scroll (SkyboxRenderer.cloudTime; held by freezeTimeOfDay), 0 before the sky exists. */
  cloudTime(): number;
  /** The absolute game day the day group was chosen for (SkyboxRenderer.currentAbsoluteDay; steps at midnight), 0 before the sky exists. */
  absoluteDay(): number;
  /** Weather is drawn (SkyboxRenderer.isWeatherEnabled; off, every weather sky object is hidden). True before the sky exists. */
  weatherEnabled(): boolean;
  /** The indoor-view multipass is drawing (SceneManager.indoorView is non-null), including its outside backdrop pass. */
  indoorView(): boolean;
  /**
   * False only while the indoor-view multipass is drawing and its landscape backdrop pass will not run this frame (retail's gate: no outside portal of the viewer's cells is
   * in view and the near plane stays in the viewer's cell, scene/IndoorView.ts backdropVisible): then the frame draws the viewer's cells and what stands in them and nothing
   * else, and the sun reaches none of it (`envcell` and `cellobject` are the no-sun kinds). True outdoors, in a sealed interior and whenever the backdrop draws. It reads this frame's
   * camera, so call it after the camera's matrices are current; it is not free (a portal frustum test, nine cell lookups), so ask once per frame.
   */
  outdoorSurfacesInView(): boolean;
  /** The fallback sky gradient's colours, or null before the sky exists. */
  skyColors(): GfxSkyColors | null;
  /** Every loaded landblock's terrain by file id (TerrainManager.getLoadedMeshes), or none before the world loads. */
  terrainBlocks(): ReadonlyMap<number, GfxTerrainBlock>;
  /** The streamed terrain radius R in landblocks (TerrainManager.getLoadRadius; the grid is (2R+1)^2 blocks), 0 before the world loads. */
  terrainLoadRadius(): number;
  /** The scene camera (SceneManager.camera), or null before it exists. */
  camera(): THREE.PerspectiveCamera | null;
  /** The world camera record (`records/camera`: pose, lens and matrices, the camera every reader reads; SceneManager.cameraRecord), or null before it exists. Optional: an env without one has no shadow fit. */
  cameraRecord?(): CameraRecord | null;
  /** The adapted landscape draw distance in landblocks (what main passes to terrainManager.setLoadRadius). */
  effectiveDrawDistance(): number;
  /**
   * The draw distance in landblocks whose terrain is loaded AND drawn now: the radius of the last terrain update, or 0 while
   * an arrival's deferred terrain visuals are still pending (the pools draw none of them until its one flush). Lags
   * effectiveDrawDistance after a raise or a teleport. Infinity when unknown (NULL_ENV, no source): no lag, the
   * effective draw distance alone applies.
   */
  loadedDrawDistance(): number;
  /**
   * The fog host (SkyboxRenderer), or null before the sky exists. `restoreRetailFog` (when the host has it) writes the
   * retail distances the last extended fog tick replaced back on the fog object now, for when no fog tick will run.
   * `reapplyFog` (when the host has it) runs a fog tick now, so a changed extension value reaches the fog at once.
   */
  fogHost(): { setFogExtension(ext: FogExtension | null): void; restoreRetailFog?(): void; reapplyFog?(): void } | null;
  /** False while DisableDistanceFog (or the fog system) has switched the fog record off. */
  distanceFogEnabled(): boolean;
  /** Map View is on (SceneManager.isFogSystemDisabled). */
  mapView(): boolean;
  /** An environs (EnvironChange) fog override is active (SkyboxRenderer.environOverrideState is set). */
  fogOverrideActive(): boolean;
  /** The environs override's blend, 0 at its start to 1 and above at full (SkyboxRenderer.environOverrideTransition); 0 without one. */
  fogOverrideTransition(): number;
  /** The active day group's DAT index (SkyboxRenderer.dayGroupIndex), -1 without one. */
  dayGroup(): number;
  /** The sky's last fog tick applied world fog (SkyboxRenderer.worldFogActive: both keyframes have world_fog); true without a sky. */
  worldFogActive(): boolean;
  /**
   * The read-only landblock source the horizon ring builds from (horizon/landHeights.ts: TerrainManager.readBlock, which
   * neither loads nor caches a block, and the terrain types' mean texture colours), or null before the world exists.
   */
  landHeights(): GfxLandHeights | null;
  /** The centre block of the loaded terrain grid (TerrainManager.getLoadedCentre), or null before the first terrain update. */
  terrainCentre(): { x: number; y: number } | null;
}

const EMPTY_BLOCKS: ReadonlyMap<number, GfxTerrainBlock> = new Map();
const NO_DISCS: SkyDiscRecord = Object.freeze(createSkyDiscRecord());

/** The env with nothing in it: no sun, outdoors, no models, no objects. */
export const NULL_ENV: GfxWorldEnv = Object.freeze({
  sun: () => null,
  sealedInterior: () => false,
  loadSetupModel: () => null,
  serverObjects: () => [],
  liveProjectiles: () => [],
  playerRoot: () => null,
  ownItemUiEffects: () => undefined,
  skyObjects: () => null,
  skyDiscs: () => NO_DISCS,
  timeOfDay: () => 0.5,
  alwaysDaylight: () => false,
  cloudTime: () => 0,
  absoluteDay: () => 0,
  weatherEnabled: () => true,
  indoorView: () => false,
  outdoorSurfacesInView: () => true,
  ambient: () => null,
  skyColors: () => null,
  terrainBlocks: () => EMPTY_BLOCKS,
  terrainLoadRadius: () => 0,
  camera: () => null,
  cameraRecord: () => null,
  effectiveDrawDistance: () => 8,
  loadedDrawDistance: () => Infinity,
  fogHost: () => null,
  distanceFogEnabled: () => true,
  mapView: () => false,
  fogOverrideActive: () => false,
  fogOverrideTransition: () => 0,
  dayGroup: () => -1,
  worldFogActive: () => true,
  landHeights: () => null,
  terrainCentre: () => null,
});

/** The main.ts objects the env reads (structural, so tests pass plain objects). Getters for the ones main creates late. */
export interface GfxWorldEnvSources {
  skybox: { readonly lights: SkyLightsRecord | null; readonly isSealedInterior: boolean;
    readonly skyObjectsGroup?: THREE.Object3D | null; readonly discs?: SkyDiscRecord; readonly currentTimeOfDay?: number; readonly alwaysDaylight?: boolean; readonly cloudTime?: number; readonly currentAbsoluteDay?: number; readonly isWeatherEnabled?: boolean;
    readonly horizonColor?: THREE.Color; readonly skyColor?: THREE.Color;
    setFogExtension?(ext: FogExtension | null): void; restoreRetailFog?(): void; reapplyFog?(): void;
    readonly environOverrideState?: unknown; readonly environOverrideTransition?: number; readonly dayGroupIndex?: number;
    readonly worldFogActive?: boolean };
  setupModels: { loadSetupModel(id: number): SetupModel | null };
  serverObjects: () => { getAllObjects(): Map<number, ServerObject>; liveProjectileObjects?(): Iterable<ServerObject> } | null | undefined;
  playerRoot: () => THREE.Object3D | null | undefined;
  equipment: () => { getAll(): ReadonlyArray<{ id: number; uiEffects?: number }> } | null | undefined;
  /** SceneManager (its indoorView field). Absent: never indoors. */
  indoorView?: () => unknown;
  /** TerrainManager. Absent: no blocks. */
  terrain?: () => {
    getLoadedMeshes(): ReadonlyMap<number, GfxTerrainBlock>; getLoadRadius(): number;
    getLoadedCentre?(): { blockX: number; blockY: number } | null;
  } | null | undefined;
  /** The horizon ring's landblock source (horizon/landHeights.ts createLandHeights). Absent: none. */
  landHeights?: () => GfxLandHeights | null;
  /** The sky fog record (`records/skyLight`) whose `on` is `distanceFogEnabled`. Absent: the shared one. */
  fog?: SkyFogRecord;
  /** The scene manager's camera and map-view state (structural: env.ts never imports SceneManager). */
  sceneManager?: { readonly camera: THREE.PerspectiveCamera | null | undefined; readonly cameraRecord?: CameraRecord;
    readonly isFogSystemDisabled: boolean;
    /** The indoor view and the render counter: `outdoorSurfacesInView` reads them (`indoorBackdropOf` below). Absent: never indoors. */
    readonly indoorView?: IndoorViewContext | null; readonly renderSerial?: number };
  /** The last applied (adapted) draw distance in landblocks. */
  effectiveDrawDistance?: () => number;
  /** The loaded-and-drawn draw distance in landblocks. Absent: Infinity (no lag known). */
  loadedDrawDistance?: () => number;
}

/**
 * Whether the indoor view the scene manager holds draws the landscape backdrop this frame, by the very test renderIndoorView applies (scene/IndoorView.ts backdropVisible, on the same
 * context and camera), or null with no indoor view. The env's `outdoorSurfacesInView` reads it off the `sceneManager` source main.ts already hands `createGfxWorldEnv`, so there is no
 * separate wiring line to lose. With the scene manager's render counter the answer is shared with renderIndoorView's own ask (backdropVisibleMemo), so the test runs once a frame. The
 * camera's matrices must be current when it is called (the shadow gate updates them first).
 */
export function indoorBackdropOf(
  sm: { readonly indoorView?: IndoorViewContext | null; readonly camera?: THREE.Camera | null; readonly renderSerial?: number } | null | undefined,
): boolean | null {
  if (!sm) return null;
  const view = sm.indoorView, cam = sm.camera;
  if (!view || !cam) return null;
  return sm.renderSerial === undefined ? backdropVisible(cam, view) : backdropVisibleMemo(cam, view, sm.renderSerial);
}

export function createGfxWorldEnv(src: GfxWorldEnvSources): GfxWorldEnv {
  const fogRec = src.fog ?? sharedFog;
  // One wrapper for the env's lifetime: haze reads fogHost() every frame, so it must not allocate.
  const fogHost: ReturnType<GfxWorldEnv['fogHost']> = typeof src.skybox.setFogExtension === 'function'
    ? {
      setFogExtension: (e) => src.skybox.setFogExtension!(e),
      ...(typeof src.skybox.restoreRetailFog === 'function' ? { restoreRetailFog: () => src.skybox.restoreRetailFog!() } : {}),
      ...(typeof src.skybox.reapplyFog === 'function' ? { reapplyFog: () => src.skybox.reapplyFog!() } : {}),
    } : null;
  let lastCentre: { x: number; y: number } | null = null;
  return {
    sun: () => src.skybox.lights ?? null,
    sealedInterior: () => src.skybox.isSealedInterior,
    loadSetupModel: (id) => src.setupModels.loadSetupModel(id),
    serverObjects: () => src.serverObjects()?.getAllObjects().values() ?? [],
    liveProjectiles: () => src.serverObjects()?.liveProjectileObjects?.() ?? [],
    playerRoot: () => src.playerRoot() ?? null,
    skyObjects: () => src.skybox.skyObjectsGroup ?? null,
    skyDiscs: () => src.skybox.discs ?? NO_DISCS,
    timeOfDay: () => src.skybox.currentTimeOfDay ?? 0.5,
    alwaysDaylight: () => src.skybox.alwaysDaylight ?? false,
    cloudTime: () => src.skybox.cloudTime ?? 0,
    absoluteDay: () => src.skybox.currentAbsoluteDay ?? 0,
    weatherEnabled: () => src.skybox.isWeatherEnabled ?? true,
    camera: () => src.sceneManager?.camera ?? null,
    cameraRecord: () => src.sceneManager?.cameraRecord ?? null,
    effectiveDrawDistance: () => src.effectiveDrawDistance?.() ?? 8,
    loadedDrawDistance: () => src.loadedDrawDistance?.() ?? Infinity,
    fogHost: () => fogHost,
    distanceFogEnabled: () => (src.sceneManager ? fogRec.on : true),
    mapView: () => src.sceneManager?.isFogSystemDisabled ?? false,
    fogOverrideActive: () => src.skybox.environOverrideState != null,
    fogOverrideTransition: () => src.skybox.environOverrideTransition ?? 0,
    dayGroup: () => src.skybox.dayGroupIndex ?? -1,
    worldFogActive: () => src.skybox.worldFogActive ?? true,
    ownItemUiEffects: (guid) => src.equipment()?.getAll().find((e) => e.id === guid)?.uiEffects,
    indoorView: () => src.indoorView?.() != null,
    outdoorSurfacesInView: () => indoorBackdropOf(src.sceneManager) !== false,
    skyColors: () => (src.skybox.horizonColor && src.skybox.skyColor
      ? { horizon: src.skybox.horizonColor, zenith: src.skybox.skyColor } : null),
    terrainBlocks: () => src.terrain?.()?.getLoadedMeshes() ?? EMPTY_BLOCKS,
    terrainLoadRadius: () => src.terrain?.()?.getLoadRadius() ?? 0,
    landHeights: () => src.landHeights?.() ?? null,
    terrainCentre: () => {
      // Read every frame by the horizon ring: hand back the same object while the centre is unchanged.
      const c = src.terrain?.()?.getLoadedCentre?.();
      if (!c) return null;
      if (!lastCentre || lastCentre.x !== c.blockX || lastCentre.y !== c.blockY) lastCentre = { x: c.blockX, y: c.blockY };
      return lastCentre;
    },
  };
}
