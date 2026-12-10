/**
 * Draw census (tools/draw-census.ts): the world assembler. Builds the shipped world around one spot in Node -
 * the real SceneManager, the real builders (terrain, landblock objects, scenery / statics / building pools,
 * interior cells, sky) and a real THREE.WebGLRenderer on the recording stub context
 * (tests/_harness/stubGl.ts) - so three.js itself decides culling, groups, instancing and passes.
 *
 * v1 MIRRORS main.ts's world wiring (design decision: no upstream extraction, keep upstream diffs minimal).
 * Every mirrored block cites the main.ts line it copies, as of origin/main 51f10c9. When main.ts changes
 * the wiring, this file drifts silently: the live calibration (tools/draw-census-live.ts, --calibrate) is
 * what catches it, and the run JSON carries the calibration's age.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { DatDatabase } from '../../../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../../../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../../../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../../../packages/dat-parser/src/file-types/CellLandblock.js';
import { SceneManager } from '../../../packages/renderer/src/scene/SceneManager.js';
import { installMirrorAwareCulling, type MirrorCullingRenderer } from '../../../packages/renderer/src/scene/WorldMirror.js';
import { freezeStaticTransform } from '../../../packages/renderer/src/utils/freezeStatic.js';
import { TextureManager } from '../../../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../../../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../../../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../../../packages/renderer/src/models/SetupModelRenderer.js';
import { DegradeLod } from '../../../packages/renderer/src/models/DegradeLod.js';
import { detailTexturing } from '../../../packages/renderer/src/models/DetailTexturing.js';
import { AppearanceManager } from '../../../packages/renderer/src/models/AppearanceManager.js';
import { TerrainManager } from '../../../packages/renderer/src/terrain/TerrainManager.js';
import { TERRAIN_CULL_DREAMWEAVE_DEFAULT } from '../../../packages/renderer/src/dreamweave/perf/terrainCull.js';
import { OVERLAY_ARRAY_DREAMWEAVE_DEFAULT } from '../../../packages/renderer/src/dreamweave/perf/overlayArray.js';
import { TerrainRenderer, terrainMaterialHooks } from '../../../packages/renderer/src/terrain/TerrainRenderer.js';
import { SceneryInstancer } from '../../../packages/renderer/src/terrain/SceneryInstancer.js';
import { SceneryInstancePool } from '../../../packages/renderer/src/terrain/SceneryInstancePool.js';
import { EnvCellRenderer } from '../../../packages/renderer/src/world/EnvCellRenderer.js';
import { DungeonCollision } from '../../../packages/renderer/src/world/DungeonCollision.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../../../packages/renderer/src/world/ObjectCollision.js';
import { LandblockObjectStreamer, type BlockInstancePool } from '../../../packages/renderer/src/world/LandblockObjectStreamer.js';
import { createLandblockSceneryBuilder } from '../../../packages/renderer/src/world/LandblockScenery.js';
import { normalizeLandscapeDrawDistance } from '../../../packages/renderer/src/world/LandscapeDrawDistance.js';
import { SkyboxRenderer } from '../../../packages/renderer/src/effects/SkyboxRenderer.js';
import { createViewerLight } from '../../../packages/renderer/src/effects/ViewerLight.js';
import { recordTerrainMaterial } from '../../../packages/renderer/src/dreamweave/gfx/water/registry.js';
import { gfxStreamerDeps } from '../../../packages/renderer/src/dreamweave/gfx/worldHooks.js';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxInstallation } from '../../../packages/renderer/src/dreamweave/gfx/install.js';
import { createGfxWorldEnv, createReflectablesSource } from '../../../packages/renderer/src/dreamweave/gfx/env.js';
import { createGfxSettings, presetEffects } from '../../../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { createLandHeights } from '../../../packages/renderer/src/dreamweave/gfx/horizon/landHeights.js';
import type { GfxController, GfxPreset } from '../../../packages/renderer/src/dreamweave/gfx/contract.js';
import { createStubRenderer, type StubGl } from '../../../tests/_harness/stubGl.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** measure-perf's viewport (tools/measure-perf.ts:130). */
export const CENSUS_VIEWPORT = { width: 1568, height: 775 } as const;

/**
 * The extensions the stub context reports: what a desktop WebGL2 GPU (the live calibration target) has and three.js
 * or the gfx pipeline asks for. Without EXT_color_buffer_float the gfx pipeline falls back to 8-bit targets.
 */
export const CENSUS_GL_EXTENSIONS = ['KHR_parallel_shader_compile', 'EXT_color_buffer_float', 'EXT_color_buffer_half_float', 'OES_texture_float_linear', 'EXT_texture_filter_anisotropic'] as const;

/** The degrade preferences one tier row carries (dreamweave/gfx/qualityTiers.ts TIER_ROWS). */
export interface CensusDegradePrefs { degradeDistance: number; adaptiveDegradeBias: number; adaptiveDegrade: boolean }

export interface CensusWorldOptions {
  /** Landblock x / y of the spot. */
  blockX: number;
  blockY: number;
  /** Landscape Draw Distance (landblocks). */
  ldd: number;
  degrade: CensusDegradePrefs;
  /** Pinned deg_mul (live tools: ?degmul=1, utils/debugTools.ts harnessDegMulPin). */
  degMul: number;
  /** Render.BuildingDetailTextures for the tier (main.ts:2342 detailTexturing.setEnabled). */
  buildingDetailTextures: boolean;
  /** The sky's day group, pinned (the day hash is wall-clock seeded: SkyboxRenderer ctor). Default 0. */
  dayGroup?: number;
  /** Phase of day, held (0.5 = noon). */
  timeOfDay?: number;
  /**
   * Cross-check aid only: resolve every physics model to null, as tools/landblock-content-census.ts does, so
   * the streamer's counts can be compared with it exactly (scenery placement and collision registration read
   * the physics models). Never set for a census. Kept as a cross-check aid: nothing in the census reads it.
   */
  nullPhysics?: boolean;
  /** The pooled terrain meshes cull against the frustum (dreamweave/perf/terrainCull.ts). Default: the DreamWeave edition's default, on. */
  terrainCull?: boolean;
  /** The overlay pool folds its buckets into texture-array draws (dreamweave/perf/overlayArray.ts). Default: the DreamWeave edition's default, on (dreamweave/perf/overlayArray.ts). */
  overlayArray?: boolean;
}

export interface Dats { portalDb: DatDatabase; cellDb: DatDatabase; regionDesc: RegionDesc }

function arrayBufferOf(path: string): ArrayBuffer {
  const b = readFileSync(path);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

/** The worktree's `dat/` (end-of-retail portal + cell). Throws a readable error when absent. */
export function openCensusDats(datRoot = join(REPO_ROOT, 'dat')): Dats {
  let portalDb: DatDatabase, cellDb: DatDatabase;
  try {
    portalDb = new DatDatabase(arrayBufferOf(join(datRoot, 'client_portal.dat')));
    cellDb = new DatDatabase(arrayBufferOf(join(datRoot, 'client_cell_1.dat')));
  } catch (err) {
    throw new Error(`draw census needs the client dats in ${datRoot} (client_portal.dat, client_cell_1.dat): ${(err as Error).message}`);
  }
  const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
  return { portalDb, cellDb, regionDesc };
}

/** Everything the frame step (frame.ts) and the census need from an assembled world. */
export interface CensusWorld {
  sceneManager: SceneManager;
  renderer: THREE.WebGLRenderer;
  stub: StubGl;
  dats: Dats;
  terrainManager: TerrainManager;
  terrainRenderer: TerrainRenderer;
  landblockObjects: LandblockObjectStreamer;
  envCellRenderer: EnvCellRenderer;
  setupModelRenderer: SetupModelRenderer;
  modelRenderer: ModelRenderer;
  materialFactory: MaterialFactory;
  textureManager: TextureManager;
  appearanceManager: AppearanceManager;
  degradeLod: DegradeLod;
  sceneryPool: SceneryInstancePool;
  staticsPool: SceneryInstancePool;
  buildingsPool: SceneryInstancePool;
  pooledBuildingMeshes: Set<THREE.Object3D>;
  readonly pooledBuildingVersion: number;
  outdoorCollision: DungeonCollision;
  /** Entries each shown block handed each pool (the streamer's input, as landblock-content-census counts it). */
  entryCounts: { statics: Map<number, number>; buildings: Map<number, number>; scenery: Map<number, number> };
  skybox: SkyboxRenderer;
  viewerLight: THREE.Object3D;
  options: CensusWorldOptions;
  /** Apply a tier's draw distance (main.ts:3229 applyLandscapeDrawDistance). */
  setDrawDistance(blocks: number): void;
  /** Apply a tier's degrade prefs and detail-texture switch (main.ts:2369-2375, :2342). */
  setDegrade(prefs: CensusDegradePrefs, buildingDetailTextures: boolean): void;
}

/**
 * Assemble the world. Mirrors main.ts:2221-2227 (SceneManager), :2334-2392 (texture / material / model
 * pipeline, DegradeLod and the deg_mul pin), :2442-2471 (cell renderer, appearance, terrain), :2490-2510
 * (terrain materials), :2515-2562 (instancers and pools), :2570-2593 (physics cache, outdoor collision),
 * :2650-2704 (LandblockObjectStreamer deps), :2745-2787 (sky, lights, viewer light).
 */
export function assembleCensusWorld(dats: Dats, options: CensusWorldOptions): CensusWorld {
  const { portalDb, cellDb, regionDesc } = dats;

  // main.ts:2221-2227 - the scene manager with the shipped fog; initRenderer touches window, so the stub
  // renderer is assigned instead and given what initRenderer gives it (SceneManager.ts:172-179).
  const sceneManager = new SceneManager({ clearColor: 0x87ceeb, fogColor: 0x87ceeb, fogNear: 300, fogFar: 1800 });
  const { renderer, stub } = createStubRenderer(CENSUS_VIEWPORT.width, CENSUS_VIEWPORT.height, { extensions: CENSUS_GL_EXTENSIONS });
  installMirrorAwareCulling(renderer as unknown as MirrorCullingRenderer);
  renderer.setClearColor(sceneManager.clearColor);
  sceneManager.renderer = renderer;
  sceneManager.resize(CENSUS_VIEWPORT.width, CENSUS_VIEWPORT.height);

  // main.ts:2334-2335, :2350-2352 - one TextureManager (shared portal; no highres companion: it swaps texels, never draws).
  const textureManager = new TextureManager(portalDb, 2048, 4096, null);
  const materialFactory = new MaterialFactory(portalDb, textureManager);
  const modelRenderer = new ModelRenderer(portalDb, materialFactory);
  const setupModelRenderer = new SetupModelRenderer(portalDb, modelRenderer);
  // main.ts:2358-2360, :2369-2392 - degrade prefs from the tier row, deg_mul pinned as the harness pins it.
  const degradeLod = new DegradeLod(portalDb);
  degradeLod.setPrefs({ ...options.degrade });
  degradeLod.controller.pin(options.degMul);
  setupModelRenderer.setDegradeLod(degradeLod);
  // main.ts:2342 - Render.BuildingDetailTextures before the first detail material compiles.
  detailTexturing.setEnabled(options.buildingDetailTextures);

  // main.ts:2442-2445 - cells and appearance (the server-object path needs the appearance manager).
  const envCellRenderer = new EnvCellRenderer(portalDb, cellDb, materialFactory, setupModelRenderer, modelRenderer);
  const appearanceManager = new AppearanceManager(portalDb);

  // main.ts:2456-2469 - the terrain grid at the tier's Landscape Draw Distance (the 1999 radius rule never applies: end of retail).
  const ldd = normalizeLandscapeDrawDistance(options.ldd);
  const terrainManager = new TerrainManager({ loadRadius: ldd, landHeightTable: regionDesc.landDefs.landHeightTable });
  terrainManager.init(cellDb, { read: (reader: DatReader) => CellLandblock.read(reader) });
  const terrainRenderer = new TerrainRenderer(sceneManager.scene, terrainManager);
  // main.ts applyTerrainCull: the DreamWeave edition culls the pooled terrain meshes against the frustum by default (dreamweave/perf/terrainCull.ts).
  terrainRenderer.setTerrainFrustumCull(options.terrainCull ?? TERRAIN_CULL_DREAMWEAVE_DEFAULT);
  // main.ts applyOverlayArray: the DreamWeave edition folds the overlay buckets into texture-array draws by default.
  terrainRenderer.setOverlayArrayMerge(options.overlayArray ?? OVERLAY_ARRAY_DREAMWEAVE_DEFAULT);
  // main.ts:2471 - DreamWeave Enhanced water records each terrain material's role as it is built.
  terrainMaterialHooks.created = recordTerrainMaterial;

  // main.ts:2490-2510 - terrain materials, blend and road overlays, detail surfaces (worldInline: whole DATs).
  const texMerge = regionDesc.terrainInfo.landSurfaces.texMerge;
  if (texMerge) {
    detailTexturing.loadSurfaces(texMerge, textureManager);
    terrainRenderer.buildTerrainMaterials(texMerge.terrainDesc, textureManager, texMerge.baseTexSize);
    terrainRenderer.buildTerrainBlendOverlays(texMerge, textureManager);
    terrainRenderer.buildRoadOverlays(texMerge, textureManager);
  }

  // main.ts:2515-2528 - the shared instancer and the root-level pools (frozen once attached).
  const sceneryInstancer = new SceneryInstancer(modelRenderer, setupModelRenderer);
  const poolAdd = (m: THREE.Object3D): void => { sceneManager.add(m); freezeStaticTransform(m); };
  const poolRemove = (m: THREE.Object3D): void => { sceneManager.scene.remove(m); };
  const sceneryPool = new SceneryInstancePool(sceneryInstancer, 'sceneryinst', poolAdd, poolRemove, { lod: degradeLod });
  const staticsPool = new SceneryInstancePool(sceneryInstancer, 'staticinst', poolAdd, poolRemove, { lod: degradeLod });
  // main.ts:2539-2542 - cell furniture through the shared instancer and the degrade system.
  envCellRenderer.setInstancer(sceneryInstancer);
  envCellRenderer.setDegradeLod(degradeLod);
  // main.ts:2543-2562 - building shells: their own building-pass instancer, detail variants, tracked for the mirror.
  const pooledBuildingMeshes = new Set<THREE.Object3D>();
  let pooledBuildingVersion = 0;
  const buildingInstancer = new SceneryInstancer(
    { createMesh: (id: number) => modelRenderer.createMesh(id, undefined, undefined, true) },
    setupModelRenderer,
  );
  const buildingsPool = new SceneryInstancePool(
    buildingInstancer, 'bldginst',
    (m) => { sceneManager.add(m); pooledBuildingMeshes.add(m); pooledBuildingVersion++; },
    (m) => { sceneManager.scene.remove(m); pooledBuildingMeshes.delete(m); pooledBuildingVersion++; },
    { materialFor: (m) => detailTexturing.variantOf(m, 'building'), lod: degradeLod, partDistanceOnly: true },
  );

  // main.ts:2570-2588 - per-object physics models (no streamed misses here: whole DATs).
  const objectPhysicsCache = new Map<number, ObjectPhysicsModel | null>();
  const objectPhysicsSources = {
    loadSetupModel: (id: number) => setupModelRenderer.loadSetupModel(id),
    loadGfxObj: (id: number) => modelRenderer.loadGfxObj(id),
  };
  const objectPhysics = (objId: number): ObjectPhysicsModel | null => {
    if (options.nullPhysics) return null;
    let m = objectPhysicsCache.get(objId);
    if (m === undefined) {
      try { m = resolveObjectPhysics(objId, objectPhysicsSources); } catch { m = null; }
      objectPhysicsCache.set(objId, m);
    }
    return m;
  };
  // main.ts:2593 - the outdoor collision world the streamer registers into (surface-cell containment reads it).
  const outdoorCollision = new DungeonCollision();
  const warn = { warn: (): void => {} };
  // Census-only: count the entries each shown block hands each pool (the streamer sees the real pool behind it).
  const entryCounts = { statics: new Map<number, number>(), buildings: new Map<number, number>(), scenery: new Map<number, number>() };
  const counted = (pool: SceneryInstancePool, m: Map<number, number>): BlockInstancePool => ({
    addBlock: (k, e) => { m.set(k, e.length); pool.addBlock(k, e); },
    removeBlock: (k) => { m.delete(k); pool.removeBlock(k); },
    setVisible: (v) => pool.setVisible(v),
  });

  // main.ts:2650-2704 - the landblock object streamer. Not mirrored: staticScripts (particles and sounds only,
  // excluded from the census), blockData / trackMisses (streamed DATs only), rendererWarmup.noteAdded (compiles,
  // never draws). Unlimited budget (budgetMs) so a pump settles the ring at once, as landblock-content-census does.
  const landblockObjects = new LandblockObjectStreamer({
    cellDb,
    addToScene: (o) => { sceneManager.add(o); },
    removeFromScene: (o) => { sceneManager.scene.remove(o); },
    setTerrainVisible: (v) => terrainRenderer.setLandscapeVisible(v),
    instancer: sceneryInstancer,
    buildingInstancer,
    sceneryPool: counted(sceneryPool, entryCounts.scenery),
    staticsPool: counted(staticsPool, entryCounts.statics),
    buildingsPool: counted(buildingsPool, entryCounts.buildings),
    envCells: envCellRenderer,
    setupModels: setupModelRenderer,
    models: modelRenderer,
    degradeLod,
    collision: outdoorCollision,
    objectPhysics,
    ...(regionDesc.sceneInfo ? {
      buildScenery: createLandblockSceneryBuilder({
        cellDb, portalDb, regionDesc,
        hasModel: (id) => sceneryInstancer.hasModel(id),
        objectPhysics,
        collision: outdoorCollision,
        warn,
      }),
    } : {}),
    warn,
    onCollisionMeshesChanged: () => {},
    loadRadius: ldd,
    budgetMs: 1e9,
    // main.ts:2703 - the DreamWeave edition reports statics and unloads to the gfx hooks (Phase 3 lights).
    ...gfxStreamerDeps(),
  });

  // main.ts:2747-2773 - sky, sun, ambient, viewer light, fog and background hand-over. The day group is pinned
  // (the constructor seeds it from the wall clock) and the phase held, so two runs see the same sky.
  const skybox = new SkyboxRenderer(regionDesc.skyInfo, regionDesc.gameTime);
  skybox.pinDayGroup(options.dayGroup ?? 0);
  skybox.updateTimeOfDay(options.timeOfDay ?? 0.5);
  sceneManager.scene.add(skybox.skyObject);
  sceneManager.scene.add(skybox.directionalLight);
  sceneManager.scene.add(skybox.ambient);
  const viewerLight = createViewerLight();
  sceneManager.scene.add(viewerLight);
  if (sceneManager.scene.fog) skybox.setFog(sceneManager.scene.fog as THREE.Fog);
  if (sceneManager.scene.background instanceof THREE.Color) skybox.setSceneBackground(sceneManager.scene.background);
  // main.ts:2777-2787 - sky objects (clouds, sun, moons, stars), then the phase re-applied.
  skybox.initSkyObjects(modelRenderer);
  if (skybox.skyObjectsGroup) sceneManager.scene.add(skybox.skyObjectsGroup);
  skybox.freezeTimeOfDay(options.timeOfDay ?? 0.5);
  skybox.updateTimeOfDay(options.timeOfDay ?? 0.5);

  const world: CensusWorld = {
    sceneManager, renderer, stub, dats, terrainManager, terrainRenderer, landblockObjects, envCellRenderer,
    setupModelRenderer, modelRenderer, materialFactory, textureManager, appearanceManager, degradeLod,
    sceneryPool, staticsPool, buildingsPool, pooledBuildingMeshes,
    get pooledBuildingVersion() { return pooledBuildingVersion; },
    outdoorCollision, entryCounts, skybox, viewerLight, options,
    setDrawDistance(blocks: number): void {
      // main.ts:3229-3234 applyLandscapeDrawDistance (the frame step re-centres terrain and objects).
      const r = normalizeLandscapeDrawDistance(blocks);
      terrainManager.setLoadRadius(r);
      landblockObjects.setLoadRadius(r);
      world.options = { ...world.options, ldd: r };
    },
    setDegrade(prefs: CensusDegradePrefs, buildingDetail: boolean): void {
      degradeLod.setPrefs({ ...prefs });
      detailTexturing.setEnabled(buildingDetail);
      world.options = { ...world.options, degrade: { ...prefs }, buildingDetailTextures: buildingDetail };
    },
  };
  return world;
}

/**
 * The fields tools/landblock-content-census.ts reports, read off the assembled world (step 2 cross-check). Kept as
 * a cross-check aid for re-validating the world wiring against that tool; the census itself does not call it.
 */
export function contentCounts(world: CensusWorld): Record<string, number> {
  const c = world.landblockObjects.census();
  const sum = (m: Map<number, number>): number => [...m.values()].reduce((a, b) => a + b, 0);
  return {
    objectBlocksBuilt: c.blocks,
    objectBlocksShown: c.shownBlocks,
    cellMeshesBuilt: c.cellMeshesBuilt,
    cellCollisionRegistered: world.outdoorCollision.cellCount,
    staticInstancesDrawn: sum(world.entryCounts.statics),
    buildingInstancesDrawn: sum(world.entryCounts.buildings),
    sceneryInstancesDrawn: sum(world.entryCounts.scenery),
    terrainBlocks: world.terrainManager.getLoadedMeshes().size,
  };
}

/** The Enhanced Graphics installation of a census world and the effects its preset turns on. */
export interface CensusGfx {
  controller: GfxController; installation: GfxInstallation; effects: string[];
  /** gfxDebug.info(): each phase's report (why an effect drew or not). */
  info(): Record<string, unknown>;
  /** gfxDebug.set (a phase's debug switch). */
  set(name: string, on: boolean | number): boolean;
}

/**
 * Install DreamWeave Enhanced Graphics on the census world and choose `preset` (main.ts:22721-22746): a settings
 * store with no storage (persist off, no software pin), the world env from the census world's own sources, and
 * installEnhancedGraphics on the scene manager. No server objects or player unless `serverObjects` is given.
 */
export function installCensusGfx(world: CensusWorld, preset: GfxPreset, serverObjects: (() => { getAllObjects(): Map<number, unknown> } | null) = () => null): CensusGfx {
  const controller = createGfxSettings({ storage: null, isSoftware: () => false });
  const { terrainManager, terrainRenderer, textureManager, dats } = world;
  const horizonLand = createLandHeights({
    readBlock: (id) => terrainManager.readBlock(id),
    landHeightTable: () => terrainManager.getLandHeightTable(),
    texGidOf: (t) => dats.regionDesc.terrainInfo.landSurfaces.texMerge?.terrainDesc.find((d) => d.terrainType === t)?.terrainTex.texGID,
    rgbaOf: (gid) => textureManager.getRGBA(gid),
  });
  const env = createGfxWorldEnv({
    skybox: world.skybox, setupModels: world.setupModelRenderer,
    serverObjects: serverObjects as never,
    playerRoot: () => null, equipment: () => null,
    indoorView: () => world.sceneManager.indoorView, terrain: () => terrainManager,
    reflectables: createReflectablesSource(terrainRenderer, {
      meshes: world.pooledBuildingMeshes, get version() { return world.pooledBuildingVersion; },
    }),
    sceneManager: world.sceneManager, effectiveDrawDistance: () => world.options.ldd,
    loadedDrawDistance: () => (terrainRenderer.pendingVisualCount > 0 ? 0 : terrainManager.getLoadedRadius()),
    terrainHost: () => terrainRenderer,
    landHeights: () => horizonLand,
  });
  const debugBag: Record<string, unknown> = {};
  const installation = installEnhancedGraphics({ sceneManager: world.sceneManager, controller, env, debugBag });
  controller.setPreset(preset, { persist: false });
  const fx = presetEffects(preset);
  const effects = Object.keys(fx).filter((k) => fx[k as keyof typeof fx]).sort();
  const tools = (): { info(): Record<string, unknown>; set(n: string, on: boolean | number): boolean } | undefined =>
    debugBag[GFX_DEBUG_TOOLS] as { info(): Record<string, unknown>; set(n: string, on: boolean | number): boolean } | undefined;
  return { controller, installation, effects, info: () => tools()?.info() ?? {}, set: (n, on) => tools()?.set(n, on) ?? false };
}
