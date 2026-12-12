/**
 * A fake game page for the perf-ablate tests: the page tasks run in a node:vm context against a world that mirrors the shapes the real game
 * exposes on `window.__ac` (cited per member below), driven by a virtual clock so a run is deterministic and takes milliseconds.
 *
 * Real pieces used, not imitated: three's Scene / Mesh / Group / InstancedMesh (so `visible` behaves as in the game),
 * `installHiddenSubtreeMatrixSkip` (the game's scene installs it: the `visible` accessors and the skipped hidden subtrees are the real ones),
 * and the real `FramePhaseTimer` with its phase order. Imitated, with the source each shape follows:
 *   - ServerObjectManager: `getAllObjects()` (world/ServerObjectManager.ts:1202), `localPlayerGuid`, `animatedObjects` (:777) and a PROTOTYPE method
 *     `updateAnimations(dt)` (:3187), which the frame loop calls as an instance method (main.ts:22041). A server mesh is named `server_<guid hex>_<name>`
 *     (:1487) and sits directly under the scene. EVERY frame the loop calls `updateInteriorVisibility` (main.ts:22541, ServerObjectManager.ts:2665), which
 *     runs the private `applyVisibility` (:2309) on every object, the local player's included, and so rewrites each `mesh.visible` before the draw: the fake does
 *     the same in `tick` (stream phase), which is what the first live run's objects.hidden ablation lost to. A mesh shown again after the scene walk
 *     left its subtree stale is charged the forced subtree matrix update of HiddenSubtreeMatrixSkip's `visible` setter, at matrixPerNode per node.
 *   - GameUI: `container` (ui/GameUI.ts:1553) and the prototype method `updateHUD()` (:14084), called each frame (main.ts:22537).
 *   - SceneManager: `scene`, `camera`, `renderer`, `frameHook` (a field, null by default) and `render()` (scene/SceneManager.ts:362, :378, :384).
 *   - WebGLRenderer: `render(scene, camera)` on the prototype, `renderBufferDirect(camera, scene, geometry, material, object, group)` an OWN property (three),
 *     `info.render.{calls,triangles}`.
 *   - The doorway cull's casters (doorway_held group, `heldCasters` meshes with castShadow): while `acDebug.setCullCasters` is on (its default) each
 *     frame hides them for the world draw and tags them with the cull's key (dreamweave/world/doorwayRectCull.ts, which also drops the tag after the render),
 *     and they are drawn ONLY inside `renderer.shadowMap.render` (after its capped draws, with scene null as three's WebGLShadowMap.renderObject passes it), the
 *     way the real pass reveals them (shadows/pass.ts drawMaps -> drawCascade -> shadowMap.render). So there is ONE shadow model: no `shadows` in the spec
 *     (night, interior, a preset without shadows) or `classic` (no gfx hook, nothing calls shadowMap.render) means no caster pass, the held casters are drawn
 *     nowhere, and the `shadows.off` ablation, which stubs shadowMap.render, removes them too.
 *   - TerrainRenderer.poolMeshes() (terrain/TerrainRenderer.ts:1239), SkyboxRenderer.skyObject / skyObjectsGroup (effects/SkyboxRenderer.ts:908, :963),
 *     LandblockObjectStreamer.loadedBuildingMeshes (a Map of arrays, world/LandblockObjectStreamer.ts:361), SceneryInstancePool meshes named
 *     `<prefix>_<gfxObjId hex8>` (terrain/SceneryInstancePool.ts:371) with the prefixes of main.ts:2528-2561.
 *
 * Costs are deterministic functions of the work done (a virtual-clock advance in the real code path of each fake): animation costs per animated object,
 * the HUD a fixed amount, the matrix walk per visited node, a draw per drawn mesh. Seeded jitter and a slow drift give the stats module real noise.
 */
import { runInNewContext } from 'node:vm';
import * as THREE from 'three';
import { installHiddenSubtreeMatrixSkip } from '../../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.ts';
import { DOOR_CLOSE_AFTER_FRAMES } from '../../packages/renderer/src/dreamweave/world/doorwayDoors.ts';
import { DatLightBudget, RETAIL_MAX_LIGHT_CAPS, fillerSkipEnabled, setFillerSkipEnabled } from '../../packages/renderer/src/effects/DatLightBudget.ts';
import { FramePhaseTimer, PHASE } from '../../packages/renderer/src/telemetry/MainThreadCost.ts';
import { matrixWalkVisits } from '../../tools/lib/draw-census-lib.ts';
import { mulberry32 } from '../../tools/lib/perf-stats.ts';
import type { PerfPage } from '../../tools/lib/perf-scenario.ts';

export interface WorldSpec {
  scenery: number;
  statics: number;
  buildings: number;
  terrain: number;
  /** Remote server objects (each a group of two part meshes). */
  objects: number;
  /** How many of them have a motion table (cost per frame in updateAnimations). */
  animated: number;
  particles: number;
  veil: boolean;
  /** The game re-shows the scenery pool meshes every frame (an ablation that does not hold). */
  reshowScenery?: boolean;
  /** Per-frame jitter amplitude, ms. */
  jitterMs?: number;
  /** Classic graphics: no gfx hook, so SceneManager.frameHook is null (DreamWeave's gfx install sets it). */
  classic?: boolean;
  /** Interior EnvCell meshes in loadedBuildingMeshes (they sit in that list beside the building fallbacks, LandblockObjectStreamer.ts:818). */
  cellMeshes?: number;
  /** How many of the remote objects the game has culled (applyVisibility keeps their mesh hidden): the first live run had 4 of 10. */
  culled?: number;
  /** Furniture and object parts held to a doorway punch that cast a sun shadow (the cull-casters candidate hides them for the world draw). Default 0. */
  heldCasters?: number;
  /**
   * Meshes under one cell group held to a doorway punch (userData.portalPunchClip, world/PortalPunch.ts): walls and furniture of the building seen from outdoors.
   * With the doorway flood on (`acDebug.setDoorwayFlood(true)`; off by default) the second half of them is hidden for the world draw, as the flood's per-room
   * rectangles hide rooms the retail portal walk does not reach. Default 0.
   */
  floodRooms?: number;
  /** The page switches `?doorwayflood=`, `?doorwayquery=`, `?doorclose=` as the page was opened (default ON for all three, as the DreamWeave edition ships them, so a test can see a rule leaking into a row; `pageFlagsFor` gives the flags of a page a perf-ablate row opens). */
  pageFlood?: boolean; pageQuery?: boolean; pageDoorclose?: boolean;
  /** The page was opened with `?doorwayflooddry=1`: the flood computes and tags but hides nothing, and every `setDoorwayFlood` answer says `dry: true`. Default false. */
  floodDry?: boolean;
  /** The page switches of the planes stage (`?doorwayplanes=`, ON by default in DreamWeave like the page, so a row that does not hold it off through Ablation.baseParams shows the leak; `?doorwayplanesdry=1` tags and hides nothing) and whether the stage has anything to hide at this spot (default true). */
  pagePlanes?: boolean; planesDry?: boolean; planesCulls?: boolean;
  /** The page's ?farinterior= state (ON by default in DreamWeave like the page; the interiors.far row opens it with ?farinterior=0, `pageFlagsFor`) and whether the rule closes any doorway gate at this spot (default true). */
  pageFarInterior?: boolean; farInteriorCloses?: boolean;
  /** The page's ?backdropclip= state: the DreamWeave default is on (the row opens it with ?backdropclip=0, `pageFlagsFor`); the row's apply refuses on a page that has it on. */
  pageBackdropClip?: boolean;
  /** perf/draw-merge: the page's ?overlayarray= and ?opaquesort= state (a perf-ablate row opens them with 0, `pageFlagsFor`). The fake's default is OFF (the shipped overlayarray default is ON, opaquesort OFF), so the terrain and program counts of every other test stay as they were. */
  pageOverlayArray?: boolean; pageOpaqueSort?: boolean;
  /** ?backdropclipdry=1 on the page: the switch tags and acts on nothing whatever acDebug says. */ pageBackdropDry?: boolean;
  /**
   * The sun shadow caster pass is running: each frame the gfx hook calls renderer.shadowMap.render, which draws this many casters (default 12 when
   * `true`) and then the doorway-held casters (`heldCasters`). Absent = the pass is gated off (night, interior, a preset without shadows): nothing calls
   * shadowMap.render, so the held casters are drawn nowhere. `classic` has no pass either, whatever this says.
   */
  shadows?: boolean | { draws: number };
  /**
   * The shadow-pass cost-split rows (shadows.near.off ... shadows.receive.off) need the real pass shape instead of "the first N meshes": with this set the fake pass runs
   * one `shadowMap.render` call per cascade (a light named `dwShadow.near` every frame, `dwShadow.far` on every 4th frame, as shadows/pass.ts does), draws every caster once per
   * cascade it casts in through `renderBufferDirect(shadowCamera, null, geometry, <depth material>, object, null)`, and arms the receiver uniform `dwShOn` (found through
   * `renderer.properties`, as the page finds it) for the world draw. Casters: the local player's and every server object's parts (near cascade only, as characters are),
   * the pooled scenery, statics and buildings (both cascades) and the doorway-held parts (both). Implies the pass is running.
   */
  shadowCasters?: boolean;
  /**
   * The acgl2 page contract (`acDebug.setAcgl2(on)` and `__ac.acgl2 = { enabled, frameMs, stats }`): absent or false leaves both off the page (a build without acgl2);
   * `true` installs them with acgl2 off, and while it is on each frame reports `stats.draws` draws and `frameMs` of its own CPU time. `noDraws` is a renderer that is on and draws nothing.
   */
  acgl2?: boolean | { noDraws: true };
  /** The WebGL renderer string the fake context answers for UNMASKED_RENDERER_WEBGL (a real GPU by default). */
  gpu?: string;
  /** The canvas drawing-buffer size and the window's devicePixelRatio the page reports. */
  canvas?: { width: number; height: number };
  dpr?: number;
  /** The context has no WEBGL_debug_renderer_info extension (a masked renderer). */
  maskedGpu?: boolean;
  /**
   * Enhanced graphics' light report (`__ac.gfxDebug.info().lights`, packages/renderer/src/dreamweave/gfx/lights/index.ts): the weapon lights the tracker holds and the
   * retail Setup lights the last budget pass enabled. Each reads 0 once its switch (`gfxDebug.set('weaponLights' | 'setupLights', false)`) is off, as the real ones do.
   * Absent = no gfxDebug handle at all (a Classic page).
   */
  lights?: { weapons: number; setup: number };
  /**
   * perf/indoor-shadow-skip: the world is an indoor pose where the sun pass has no receiver. While the skip is on (`gfxDebug.set('shadowIndoorSkip', false)` turns it off; the
   * DreamWeave default is on) the frame hook draws no shadow pass and counts the frame in `info().shadows.indoorSkipped`; off, the pass draws as the spec says. Present (even
   * `false`: a pose the skip never fires at, so the counter stays 0) it gives `__ac.gfxDebug` a `shadows` report with `indoorSkip` and `indoorSkipped`.
   */
  indoorShadowSkip?: boolean;

  /**
   * The scene's DAT light pool (`__ac.datLightBudget`, effects/DatLightBudget.ts: the REAL class over a light group of its own, not under the scene). Default 70 static lights
   * and 4 dynamic ones, fixedLightCount on like main.ts, the viewer light registered as the one external light. `loopMsPerLight` (default 0, so the older rows' numbers are
   * unchanged) charges the render phase that many ms per point light the budget hands three.js, the per-vertex loop's cost model.
   */
  lightPool?: { statics?: number; dynamics?: number; loopMsPerLight?: number };
  /**
   * The fight-only work (rows remote.transition.off, chat.append.off, combat.overlay.off, particles.update.off). Absent = a world with the DEFAULT activity below and every cost 0, so
   * the older rows' numbers are unchanged; `idle: true` is the standing ml-fight-replay crowd (nothing moves, no line is appended, the overlay is off, no emitter is live).
   * Costs are virtual-clock ms: `transitionMs` per remote transition (inside updateAnimations, the frame's anim phase), `overlayMs` per CombatOverlayWiring.frame (hud phase),
   * `particleMs` per live emitter update (fx phase), and `chatAppendMs` per appended line, charged BETWEEN frames (a network-message task: outside every frame phase, so `work`
   * cannot see it and only the frame interval does).
   */
  fight?: {
    idle?: boolean;
    /** Remote collision transitions per frame (default 6). */
    transitionsPerFrame?: number;
    /** Transitions run only every this many frames (default 1: every frame): a pack that stands in melee moves in bursts. */
    transitionEvery?: number;
    /** Chat lines appended per frame (default 0.5). */
    chatLinesPerFrame?: number;
    /** Live particle emitters (default 3). */
    particleSystems?: number;
    /** Emitter life in updates (SpellEffects.update reaps a system whose isDone is true: 0 = endless, the default). */
    particleLifeFrames?: number;
    /** A new emitter is added every this many frames (0 = never, the default): hit and spell effects of a fight. */
    particleSpawnEvery?: number;
    /** The overlay toggles are on (default true). */
    overlayActive?: boolean;
    transitionMs?: number; chatAppendMs?: number; overlayMs?: number; particleMs?: number;
    /** The page has PerformanceObserver with long-animation-frame and longtask support (default false: the vm context has none). */
    observers?: boolean;
  };
}

export const FAKE_GPU = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)';

export const FAKE_COSTS = { animPerAnimated: 0.4, animBase: 0.1, hud: 0.8, matrixPerNode: 0.0004, draw: 0.03, gfxHook: 0.2 } as const;

export const FULL_WORLD: WorldSpec = { scenery: 5, statics: 3, buildings: 4, terrain: 6, objects: 8, animated: 8, particles: 3, veil: true, heldCasters: 3, cellMeshes: 3, floodRooms: 8, lights: { weapons: 2, setup: 5 }, acgl2: true };

/** A ServerObject as the manager holds it: `mesh` (ServerObject.mesh) and the cull state applyVisibility reads (here one flag standing for _culledByCell / lostCell / outOfWorld / PhysicsState hide). */
export interface FakeObject { guid: number; name: string; mesh: THREE.Object3D; hiddenByGame: boolean; /** The env cell the object stands in (ServerObject.objCellId): even guids in the cell the fake flood reaches (0x70133), odd ones in one it does not (0x70140). */ objCellId?: number }

export interface FakeWorld {
  page: PerfPage & { win: Record<string, any> };
  scene: THREE.Scene;
  clock: () => number;
  som: {
    getAllObjects(): Map<number, FakeObject>; updateAnimations(dt: number): void; applyVisibility(o: FakeObject): void; updateInteriorVisibility(): void;
    calls: number; animatedObjects: Map<number, { steps: number; update(dt: number): void }>; localPlayerGuid: number;
    remoteTransitionWorld: object | null; transitionStats: { runs: number; blocked: number };
  };
  gameUI: { container: { style: { visibility: string }; tagName: string }; updateHUD(): void; calls: number; appendLineToTab(windowId: number, makeLine: unknown): void; lines: number };
  /** The fight-only handles on `window.__ac` (see WorldSpec.fight). */
  fight: { overlay: { frame(nowMs: number): void; calls: number; active: boolean }; spellEffects: { update(dt: number): void; calls: number; activeParticleSystems: Array<{ system: { update(dt: number): void; updates: number }; parent: unknown }> }; disposed(): number };
  /** Deliver one long-animation-frame (and a longtask of the same length) to every observer a page task has registered (needs spec.fight.observers). */
  longFrame(ms: number): void;
  sceneManager: { scene: THREE.Scene; renderer: any; frameHook: ((r: unknown, draw: () => void) => void) | null };
  renderer: any;
  tick(): void;
  /** Mean drawn meshes per frame by scene-node name prefix, over the next `frames` frames (host-side, independent of the page tasks). */
  drawsByPrefix(prefix: string, frames: number): number;
  /** Streaming creates a pool mesh (the mesh count is not fixed): it takes the current flag, and the rebuild hook sees it while culling is on. */
  growTerrainPool(): THREE.Mesh;
  /** Whether the page's terrain rebuild hook is installed. */
  hasTerrainHook(): boolean;
  /** Install (or with null remove) the terrain rebuild hook, as applyTerrainCull does at boot. */
  installTerrainHook(h: ((m: THREE.Mesh) => void) | null): void;
}

const mesh = (name: string, instanced = false): THREE.Mesh => {
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mat = new THREE.MeshBasicMaterial();
  const m = instanced ? new THREE.InstancedMesh(geo, mat, 4) : new THREE.Mesh(geo, mat);
  m.name = name;
  return m;
};
const hex8 = (n: number): string => n.toString(16).padStart(8, '0');

export function createFakeWorld(spec: WorldSpec): FakeWorld {
  let clock = 0;
  const advance = (ms: number): void => { clock += ms; };
  const rnd = mulberry32(12345);
  const scene = new THREE.Scene();
  installHiddenSubtreeMatrixSkip(scene);
  // The recorder times scene.updateMatrixWorld: charge the walk's visited nodes inside it, as the real walk's time would be.
  const skipWalk = scene.updateMatrixWorld;
  scene.updateMatrixWorld = function (this: THREE.Scene, force?: boolean): void {
    advance(FAKE_COSTS.matrixPerNode * matrixWalkVisits(this).visits);
    skipWalk.call(this, force);
  };
  // HiddenSubtreeMatrixSkip's `visible` setter forces a subtree matrix update when a top-level child that the walk left stale is shown again
  // (HiddenSubtreeMatrixSkip.ts:70-81): charge it where it happens, one matrixPerNode per node of the subtree (the child included). The setter's
  // condition is read from the module's own marks (its STALE symbol, set by the walk that skipped the subtree), so a renamed mark fails loudly in the
  // harness test rather than silently charging nothing. The scene's `childadded` hook (installed above) wraps first; this listener wraps its setter.
  const chargedSetters = new WeakSet<THREE.Object3D>();
  const countNodes = (o: THREE.Object3D): number => { let n = 1; for (const c of o.children) n += countNodes(c); return n; };
  const chargeForcedWalk = (child: THREE.Object3D): void => {
    if (chargedSetters.has(child)) return;
    const d = Object.getOwnPropertyDescriptor(child, 'visible');
    if (!d || !d.get || !d.set) return;
    chargedSetters.add(child);
    const get = d.get; const set = d.set;
    Object.defineProperty(child, 'visible', {
      ...d,
      set(this: THREE.Object3D, v: boolean) {
        const stale = Object.getOwnPropertySymbols(this).find((x) => x.description === 'acSubtreeStale');
        if (v && !get.call(this) && stale && (this as unknown as Record<symbol, unknown>)[stale] === true) advance(FAKE_COSTS.matrixPerNode * countNodes(this));
        set.call(this, v);
      },
    });
  };
  for (const c of scene.children) chargeForcedWalk(c);
  scene.addEventListener('childadded', (e) => chargeForcedWalk((e as unknown as { child: THREE.Object3D }).child));
  const camera = new THREE.PerspectiveCamera();
  const add = (o: THREE.Object3D): void => { scene.add(o); };

  for (let i = 0; i < spec.scenery; i++) add(mesh(`sceneryinst_${hex8(0x1000 + i)}`, true));
  for (let i = 0; i < spec.statics; i++) add(mesh(`staticinst_${hex8(0x2000 + i)}`, true));
  const buildingFallbacks: THREE.Object3D[] = [];
  for (let i = 0; i < spec.buildings; i++) add(mesh(`bldginst_${hex8(0x3000 + i)}`, true));
  // A building fallback carries the land-cell tag (LandblockObjectStreamer.ts:1208); an interior EnvCell mesh does not (:818).
  if (spec.buildings > 0) { const f = mesh('building_fallback'); f.userData.acLandCell = true; add(f); buildingFallbacks.push(f); }
  for (let i = 0; i < (spec.cellMeshes ?? 0); i++) { const c = mesh(`envcell_${hex8(0xa8b40100 + i)}`); add(c); buildingFallbacks.push(c); }
  const terrainMeshes: THREE.Mesh[] = [];
  let terrainCullOn = false;
  let terrainHook: ((m: THREE.Mesh) => void) | null = null;
  for (let i = 0; i < spec.terrain; i++) { const t = mesh(''); t.frustumCulled = false; terrainMeshes.push(t); add(t); } // the fake is the page of the terrain.cull row, opened with ?terraincull=0 (culling is on by default in the game), so the pool meshes start with frustumCulled false
  const skyObject = mesh('');
  add(skyObject);
  const skyObjectsGroup = new THREE.Group(); skyObjectsGroup.name = 'sky_objects'; skyObjectsGroup.add(mesh('sun')); add(skyObjectsGroup);
  if (spec.veil) { add(mesh('dw_veil_sky')); add(mesh('dw_veil_stars')); }
  for (let i = 0; i < spec.particles; i++) { const g = new THREE.Group(); g.name = `particles_${i}`; g.add(mesh(`particle_gfx${i}`)); add(g); }

  // Doorway-held casters: nested under one group (not top-level, so HiddenSubtreeMatrixSkip is not involved), outside every server object.
  const held: THREE.Mesh[] = [];
  if ((spec.heldCasters ?? 0) > 0) {
    const g = new THREE.Group(); g.name = 'doorway_held';
    for (let i = 0; i < (spec.heldCasters ?? 0); i++) { const m = mesh(`held_caster_${i}`); m.castShadow = true; held.push(m); g.add(m); }
    add(g);
  }
  let cullCastersOn = true; // acDebug.setCullCasters (main.ts)
  // The acgl2 contract: the stats are what the LAST frame did, so they stay 0 until a frame ran with it on.
  const acgl2State = { enabled: false, frameMs: 0, stats: { draws: 0, glCalls: 0, programSwitches: 0, textureBinds: 0, triangles: 0, partsTested: 0, partsDrawn: 0, cullMs: 0, submitMs: 0 } };
  const acgl2Draws = typeof spec.acgl2 === 'object' ? 0 : 12;
  // acDebug.setCreatureWalk (main.ts, dreamweave/perf/creatureWalk.ts): the DreamWeave page default is on; `walks` counts each server root's owned walk per render, reset by each report.
  let creatureWalkOverride: boolean | null = null;
  // acDebug.setOffscreenObjects (main.ts, dreamweave/perf/offscreenObjects.ts): the DreamWeave page default is on; the fake camera sees every
  // other visible server root, so `skipped` counts the rest per render, reset by each report.
  let offscreenOverride: boolean | null = null;
  let offscreenSkipped = 0;
  // acDebug.setUnreachedObjects (main.ts, dreamweave/perf/unreachedCells.ts): the DreamWeave page default is on; the fake dungeon has unreached objects while it is.
  let unreachedOverride: boolean | null = null;
  let unreachedEmittersOverride: boolean | null = null;
  let offscreenUnreached = 0;
  const unreachedLive = (): boolean => unreachedOverride ?? true;
  // acDebug.setDungeonCellFlood (main.ts, dreamweave/perf/dungeonCellFlood.ts): the DreamWeave page default is on; the fake dungeon has two cell groups the rule hides per render while it is.
  let dungeonCellFloodOverride: boolean | null = null;
  let dungeonCellFloodTotal = 0;
  const dungeonCellFloodLive = (): boolean => dungeonCellFloodOverride ?? true;
  const offscreenLive = (): boolean => offscreenOverride ?? true;
  // acDebug.setLodFast (main.ts, dreamweave/perf/lodFast.ts): the DreamWeave page default is on; `skipped` counts two parts per visible server
  // root per frame while on (their object could not change level), reset by each report.
  let lodFastOverride: boolean | null = null;
  let lodFastSkipped = 0;
  const lodFastLive = (): boolean => lodFastOverride ?? true;
  // acDebug.setAnimLod (main.ts, dreamweave/perf/animLod.ts): the DreamWeave page lever is 80 m; the gauge `frozen` counts one frozen creature per
  // visible server root while the lever is on.
  let animLodOverride: number | null = null;
  const animLodLever = (): number => animLodOverride ?? 80;
  let animLodFrozen = 0;
  // acDebug.setParticleCull / setParticleViewFreeze (main.ts, dreamweave/perf/particleCull.ts): both DreamWeave page defaults are on. `bounded` counts one mesh per visible emitter
  // per frame while the draw cull is on; `frozenView` counts every other visible emitter per frame while the freeze is on (the fake camera sees half of them). Each report resets its counter.
  let particleCullOverride: boolean | null = null;
  let particleBounded = 0;
  const particleCullLive = (): boolean => particleCullOverride ?? true;
  let particleFreezeOverride: boolean | null = null;
  let particleFrozenView = 0;
  const particleFreezeLive = (): boolean => particleFreezeOverride ?? true;
  let creatureWalks = 0;
  const creatureWalkLive = (): boolean => creatureWalkOverride ?? true;
  // acDebug.setCutoutBatch (main.ts, dreamweave/perf/cutoutBatch.ts): the DreamWeave page default is on; `clipInstances` counts three clip parts per
  // visible server root per frame while on (the registry's cutoutBatchStats), `frames` the registry frames, both reset by each report.
  let cutoutBatchOverride: boolean | null = null;
  let cutoutClipInstances = 0;
  let cutoutFrames = 0;
  const cutoutBatchLive = (): boolean => cutoutBatchOverride ?? true;
  // The doorway flood's candidates: meshes of a punch-held cell group (PortalPunch.ts setCellStencilClip tags the group). The flood is off by default (main.ts doorwayFloodDebug null,
  // `?doorwayflood=` off); with it on the second half is unseen by the walk and hidden for the draw (DoorwayRectCull.update), shown again after it (afterRender).
  const floodRoomMeshes: THREE.Mesh[] = [];
  if ((spec.floodRooms ?? 0) > 0) {
    const g = new THREE.Group(); g.name = 'doorway_cell'; g.userData.portalPunchClip = true;
    for (let i = 0; i < (spec.floodRooms ?? 0); i++) { const m = mesh(`room_mesh_${i}`); floodRoomMeshes.push(m); g.add(m); }
    add(g);
  }
  const floodHidden = floodRoomMeshes.slice(Math.ceil(floodRoomMeshes.length / 2));
  let floodOverride: boolean | null = null; // acDebug.setDoorwayFlood (main.ts)
  // The page switches (`?doorwayflood=`, `?doorwayquery=`, `?doorclose=`): all three ON by default in the DreamWeave edition, so the fake defaults to that page and a row that does not
  // hold a rule it is not measuring OFF (Ablation.baseParams) shows the leak; a spec turns a switch off to model the page a perf-ablate row opens (`pageFlagsFor`).
  const pageFlood = spec.pageFlood ?? true, pageQuery = spec.pageQuery ?? true, pageDoorclose = spec.pageDoorclose ?? true;
  const floodOn = (): boolean => floodOverride ?? pageFlood;
  const queryOn = (): boolean => queryOverride ?? pageQuery;
  const doorOn = (): boolean => doorOverride ?? pageDoorclose;
  // Doorway occlusion rule 2 (acDebug.setDoorwayQuery, main.ts): with the flood live AND the rule on and not dry, the first two of the flood rooms are hidden too (a doorway whose mark read zero).
  const queryHidden = floodRoomMeshes.slice(0, Math.min(2, floodRoomMeshes.length));
  let queryOverride: boolean | null = null; let queryDry = false;
  const queryStatsFake = { issued: 0, results: 0, suspendedDraws: 0, skippedForeign: 0, watchdog: false };
  // Rule 2 does not need the flood (doorwayRectCull.ts: queryRule = queryMode !== 'off' && queries.supported).
  const queryLive = (): boolean => queryOn() && !queryDry;
  // Doorway occlusion rule 1 (acDebug.setDoorClose): with the flood live and the rule on and not dry, flood rooms 2 and 3 are hidden too (the rooms behind two closed doors); `blocked` is the gates a closed door blocks.
  const doorHidden = floodRoomMeshes.slice(2, Math.min(4, floodRoomMeshes.length));
  let doorOverride: boolean | null = null; let doorDry = false;
  const doorFake = { blocked: 2 };
  // The door tracker's hysteresis (doorwayDoors.ts DOOR_CLOSE_AFTER_FRAMES): a door counts as closed, and pairs with a gate, only after that many cull updates in a row WITH the rule on.
  // Every setDoorClose(true, ...) call runs one update (main.ts applyDoorwayRectCull is synchronous), and so does every game frame while the override is on; turning the rule off clears the count.
  let doorRuns = 0;
  const doorLive = (): boolean => doorOn() && !doorDry && floodOn();
  const doorEngaged = (): boolean => doorLive() && doorRuns >= DOOR_CLOSE_AFTER_FRAMES;
  // The cull's clipped furniture and object-part counts (DoorwayCullStats furnitureClipped/Culled, objectPartsClipped/Culled): the flood hides 2 furniture and 1 part, rule 2 one more furniture, rule 1 two furniture and one part.
  const FURNITURE_CLIPPED = 6, PARTS_CLIPPED = 4;
  // The planes stage (acDebug.setDoorwayPlanes, main.ts): ON by default in DreamWeave (a perf-ablate row opens the page with ?doorwayplanes=0, `pageFlagsFor`); live it hides 2 more furniture and 1 more part (stats only: `planesCulled` is a subset of the culled counters).
  // The indoor backdrop clip (acDebug.setBackdropClip, main.ts): ON by default in DreamWeave (a perf-ablate row opens the page with ?backdropclip=0, `pageFlagsFor`); live, the clip hides every fourth terrain mesh (the landscape the backdrop pass draws); each indoor frame with a backdrop pass counts in `seen`.
  let clipOverride: boolean | null = null; let clipDryNow = false; let backdropSeen = 0;
  // acDebug.setBackdropSkips (main.ts, perf/indoor-backdrop-skip): both refinements are ON by default in DreamWeave; while the clip is live, every second indoor frame is an empty one (framesEmpty) and each frame drops one back portal (backPortalsSkipped).
  let skipEmptyOverride: boolean | null = null; let backPortalsOverride: boolean | null = null; let framesEmptyN = 0; let backPortalsN = 0;
  const clipLive = (): boolean => (clipOverride ?? spec.pageBackdropClip ?? true) && !clipDryNow;
  // perf/draw-merge: acDebug.setOverlayArray / setOpaqueProgramSort. Live, the array merge folds the terrain pool's overlay draws (every pool mesh past the first, except each third, is not submitted: the merged
  // groups), and the sort draws the world list ordered by (fake) program, which is the material id modulo 3, so the program changes between neighbours fall.
  let overlayArrayOverride: boolean | null = null; let opaqueSortOverride: boolean | null = null;
  const overlayArrayLive = (): boolean => overlayArrayOverride ?? spec.pageOverlayArray ?? false;
  const opaqueSortLive = (): boolean => opaqueSortOverride ?? spec.pageOpaqueSort ?? false;
  const fakeProgramOf = (m: unknown): number => ((m as { id?: number } | null)?.id ?? 0) % 3;
  let planesOverride: boolean | null = null; let planesDryNow = false;
  // The far-interior rule (acDebug.setFarInterior, main.ts): live, it closes 3 of the 8 doorway gates open by side and frustum (stats only: the fake draws no building cells).
  let farInteriorOverride: boolean | null = null;
  const farInteriorOn = (): boolean => farInteriorOverride ?? spec.pageFarInterior ?? true;
  const pagePlanes = spec.pagePlanes ?? true;
  const planesLive = (): boolean => (planesOverride ?? pagePlanes) && !(planesDryNow || spec.planesDry === true) && spec.planesCulls !== false;
  const furnitureCulledNow = (): number => (floodOn() ? 2 : 0) + (queryLive() ? 1 : 0) + (doorEngaged() ? 2 : 0) + (planesLive() ? 2 : 0);
  const partsCulledNow = (): number => (floodOn() ? 1 : 0) + (doorEngaged() ? 1 : 0) + (planesLive() ? 1 : 0);
  const hiddenNow = (): number => (floodOn() ? floodHidden.length : 0) + (queryLive() ? queryHidden.filter((m) => !floodHidden.includes(m)).length : 0) + (doorEngaged() ? doorHidden.filter((m) => !floodHidden.includes(m) && !queryHidden.includes(m)).length : 0);

  const ME = 0x50000001;
  const objects = new Map<number, FakeObject>();
  // AnimatedEntity: `update(dt, motion)` is a prototype method (the manager steps each entry of animatedObjects, ServerObjectManager.ts:3238).
  class FakeAnimated { steps = 0; update(_dt: number): void { this.steps++; } }
  const animatedObjects = new Map<number, FakeAnimated>();
  const addObject = (guid: number, name: string, meshName: string, animated: boolean): void => {
    const g = new THREE.Group(); g.name = meshName; g.add(mesh('part_0')); g.add(mesh('part_1')); add(g);
    objects.set(guid, { guid, name, mesh: g, hiddenByGame: false, objCellId: guid % 2 === 0 ? 0x70133 : 0x70140 });
    if (animated) animatedObjects.set(guid, new FakeAnimated());
  };
  addObject(ME, 'Perf Bench', 'player_character', true);
  for (let i = 0; i < spec.objects; i++) {
    const guid = 0x80000000 + i; addObject(guid, `Drudge ${i}`, `server_${guid.toString(16)}_Drudge ${i}`, i < spec.animated);
    if (i < (spec.culled ?? 0)) { const o = objects.get(guid)!; o.hiddenByGame = true; o.mesh.visible = false; }
  }

  // The shadow-cost-split caster set (WorldSpec.shadowCasters): the parts of every object group (the local player's included: characters cast in the near cascade only) and the pooled meshes.
  const depthMaterial = new THREE.MeshDepthMaterial();
  /** The depth material of the alpha-tested (clip-map) casters: every even-numbered pooled scenery mesh draws with it, as foliage does. */
  const clipDepthMaterial = new THREE.MeshDepthMaterial({ alphaTest: 0.5 });
  const clipMeshes = new Set<THREE.Object3D>();
  const casterMeshes: Array<{ m: THREE.Mesh; far: boolean }> = [];
  if (spec.shadowCasters) {
    for (const o of objects.values()) o.mesh.traverse((c) => { if ((c as THREE.Mesh).isMesh) { c.castShadow = true; casterMeshes.push({ m: c as THREE.Mesh, far: false }); } });
    let sceneryNo = 0;
    for (const c of scene.children) if (/^(sceneryinst|staticinst|bldginst)_/.test(c.name) && (c as THREE.Mesh).isMesh) {
      c.castShadow = true; casterMeshes.push({ m: c as THREE.Mesh, far: true });
      if (c.name.startsWith('sceneryinst_') && sceneryNo++ % 2 === 0) clipMeshes.add(c);
    }
    for (const m of held) { m.castShadow = true; casterMeshes.push({ m, far: true }); }
  }
  const dwShOnUniform = { value: 0 };
  let shadowFrames = 0;
  const visibleChain = (o: THREE.Object3D): boolean => { for (let n: THREE.Object3D | null = o; n; n = n.parent) if (!n.visible) return false; return true; };

  const fight = spec.fight ?? {};
  const fightIdle = fight.idle === true;
  const transitionsPerFrame = fight.transitionsPerFrame ?? 6, transitionMs = fight.transitionMs ?? 0, transitionEvery = fight.transitionEvery ?? 1;
  let animFrames = 0;
  const chatPerFrame = fightIdle ? 0 : fight.chatLinesPerFrame ?? 0.5, chatAppendMs = fight.chatAppendMs ?? 0;
  const overlayMs = fight.overlayMs ?? 0, particleMs = fight.particleMs ?? 0;

  class FakeServerObjectManager {
    localPlayerGuid = ME;
    objects = objects;                      // private in the real manager (:748)
    animatedObjects = animatedObjects;      // :777
    defaultAnims = new Map<number, unknown>(); // :~790
    calls = 0;
    animClock = 0;
    /** :3625 (an own field, null until main.ts:10621 sets the static world): remote moves run a collision transition only while it is set. */
    remoteTransitionWorld: object | null = {};
    /** :3627 */
    readonly transitionStats = { runs: 0, blocked: 0 };
    getAllObjects(): typeof objects { return this.objects; }
    /** :2309 (private): the mesh is drawn unless the game hides or culls the object. */
    applyVisibility(o: FakeObject): void { if (o.mesh) o.mesh.visible = !o.hiddenByGame; }
    /** :2665, called once per frame by the loop (main.ts:22541): applyVisibility for EVERY object with a mesh. */
    updateInteriorVisibility(): void { for (const o of this.objects.values()) { if (!o.mesh) continue; this.applyVisibility(o); } }
    updateProjectiles(_dt: number): void { /* :3649 */ }
    updateAnimations(dt: number): void {
      this.calls++; this.animClock += dt; advance(FAKE_COSTS.animBase);
      for (const [, a] of this.animatedObjects) { a.update(dt); advance(FAKE_COSTS.animPerAnimated); }
      this.updateProjectiles(dt);
      // transitionFor (:3635): each remote move runs one collision transition while the static world is set (inside the real updateAnimations, so objects.anim removes them too).
      if (this.remoteTransitionWorld && !fightIdle && animFrames++ % transitionEvery === 0) { for (let i = 0; i < transitionsPerFrame; i++) { this.transitionStats.runs++; advance(transitionMs); } }
    }
  }
  const som = new FakeServerObjectManager();

  class FakeGameUI {
    // GameUI.container is document.body (GameUI.ts:3791 builds it from main.ts:6918's `new GameUI(document.body, ...)`): hiding it blanks the page.
    container = { style: { visibility: '' }, tagName: 'BODY' };
    calls = 0;
    lines = 0;
    updateHUD(): void { this.calls++; advance(FAKE_COSTS.hud); }
    /** GameUI.ts:17859 (private): the one place a chat line is appended to a window's log; a PROTOTYPE method. */
    appendLineToTab(_windowId: number, _makeLine: unknown): void { this.lines++; advance(chatAppendMs); }
  }
  const gameUI = new FakeGameUI();

  // CombatOverlayWiring (dreamweave/combat/CombatOverlayWiring.ts:115-123): `active` while a toggle is on, `frame(nowMs)` a PROTOTYPE method main.ts calls once per frame while active.
  class FakeCombatOverlay {
    calls = 0;
    get active(): boolean { return !fightIdle && fight.overlayActive !== false; }
    frame(_nowMs: number): void { this.calls++; advance(overlayMs); }
  }
  const combatOverlay = new FakeCombatOverlay();
  // SpellEffects (effects/SpellEffects.ts:33): `activeParticleSystems` (private) and the PROTOTYPE method update(dt), which advances each ParticleSystem (a prototype update).
  const particleLife = fight.particleLifeFrames ?? 0, particleSpawnEvery = fight.particleSpawnEvery ?? 0;
  // isDone as ParticleSystem's: true once the emitter has run its life (it only advances inside update, so a stubbed update never ends one).
  class FakeParticleSystem { updates = 0; get isDone(): boolean { return particleLife > 0 && this.updates >= particleLife; } update(_dt: number): void { this.updates++; advance(particleMs); } dispose(): void { disposed++; } }
  // The emitter's scene node: the game's is a `particles_<id>` scene child at the origin whose `userData.indoorAnchor(out)` answers where the emitter stands (effects/ParticleSystem.ts anchorWorldPosition);
  // here emitter i stands at x = 10 * i, and the fake dungeon's cell lookup puts x < 10 in the cell the fake flood reaches (0x133) and the rest in one it does not (0x140).
  const emitterNode = (i: number): THREE.Object3D => {
    const own = scene.children.find((c) => c.name === `particles_${i}`);
    const n = own ?? new THREE.Group();
    n.userData.indoorAnchor = (out: THREE.Vector3): THREE.Vector3 => out.set(10 * i, 0, 0);
    return n;
  };
  class FakeSpellEffects {
    calls = 0;
    activeParticleSystems: Array<{ system: FakeParticleSystem; parent: unknown }> = Array.from({ length: fightIdle ? 0 : fight.particleSystems ?? 3 }, (_, i) => ({ system: new FakeParticleSystem(), parent: emitterNode(i) }));
    // SpellEffects.update (effects/SpellEffects.ts:125-139): advance every emitter, and REAP the ones that are done (removeFromParent, dispose, splice).
    update(dt: number): void {
      this.calls++;
      for (let i = this.activeParticleSystems.length - 1; i >= 0; i--) {
        const ps = this.activeParticleSystems[i];
        ps.system.update(dt);
        if (ps.system.isDone) { ps.system.dispose(); this.activeParticleSystems.splice(i, 1); }
      }
    }
  }
  let disposed = 0;
  const spellEffects = new FakeSpellEffects();

  const canvas = spec.canvas ?? { width: 1568, height: 775 };
  class FakeRenderer {
    info = { render: { calls: 0, triangles: 0 } };
    /** three's `domElement` (the canvas) and `getContext()`: what the renderer record reads (WEBGL_debug_renderer_info, 0x9246 = UNMASKED_RENDERER_WEBGL). */
    domElement = { width: canvas.width, height: canvas.height };
    getPixelRatio(): number { return spec.dpr ?? 1; }
    getContext(): { getExtension(n: string): unknown; getParameter(p: number): unknown } {
      return {
        getExtension: (n: string) => (n === 'WEBGL_debug_renderer_info' && !spec.maskedGpu ? { UNMASKED_RENDERER_WEBGL: 0x9246 } : null),
        getParameter: (p: number) => (p === 0x9246 ? (spec.gpu ?? FAKE_GPU) : null),
      };
    }
    // three assigns renderBufferDirect in its constructor, so it is an OWN property.
    renderBufferDirect = (_camera: unknown, _scene: unknown, _geometry: unknown, _material: unknown, _object: unknown, _group: unknown): void => {
      this.info.render.calls++; this.info.render.triangles += 12; advance(FAKE_COSTS.draw);
      // Host-side record of what REALLY reached the GL inside the cascade pass (spec.shadowCasters), independent of the page tasks that observe it.
      if (spec.shadowCasters && this.cascade === null && dwShOnUniform.value > 0.5) this.worldDrawsArmed++;
      if (this.cascade !== null) this.shadowDraws.push({ object: _object as THREE.Object3D, cascade: this.cascade, colorWrite: (_material as THREE.Material | null)?.colorWrite, alphaTest: (_material as THREE.Material | null)?.alphaTest, viewport: this.state.last ? { z: this.state.last.z, w: this.state.last.w } : null, receiverArmed: dwShOnUniform.value });
    };
    /** Set while a cascade's `shadowMap.render` runs (spec.shadowCasters): 'near' or 'far'. */
    cascade: string | null = null;
    /** The depth material the fake cascade pass draws with (three's shared MeshDepthMaterial). */
    depthMaterial = depthMaterial;
    shadowDraws: Array<{ object: THREE.Object3D; cascade: string; colorWrite: boolean | undefined; alphaTest: number | undefined; viewport: { z: number; w: number } | null; receiverArmed: number }> = [];
    /** World-pass draws made while the receiver uniform read armed (host-side, what the GPU would have been told). */
    worldDrawsArmed = 0;
    /** three's state.viewport (an OWN property of the state object): the shadow map sets one viewport per cascade, a row may set another. */
    state: { last: { x: number; y: number; z: number; w: number } | null; viewport: (v: { x: number; y: number; z: number; w: number }) => void } = {
      last: null,
      viewport: (v) => { this.state.last = { x: v.x, y: v.y, z: v.z, w: v.w }; },
    };
    /** three's WebGLProperties as the page reads it: every Enhanced program shares the one receiver uniform object (a Classic page has no receiver program). */
    properties = {
      has: (_m: unknown): boolean => !spec.classic,
      get: (_m: unknown): { uniforms: { dwShOn: { value: number } }; currentProgram: { id: number } } => ({ uniforms: { dwShOn: dwShOnUniform }, currentProgram: { id: fakeProgramOf(_m) } }),
    };
    /** three's WebGLShadowMap assigns `render` in its constructor, so it is an OWN property of the shadow map. */
    shadowMap = {
      enabled: false,
      render: (lights: Array<{ name?: string }>, s: THREE.Scene, cam: THREE.Camera): void => {
        if (spec.shadowCasters) {
          const far = lights?.[0]?.name === 'dwShadow.far';
          this.cascade = far ? 'far' : 'near';
          const size = far ? 1024 : 2048;
          this.state.viewport({ x: 0, y: 0, z: size, w: size }); // three sets the cascade's viewport before it walks the scene
          try {
            for (const c of casterMeshes) {
              if (far && !c.far) continue;                                  // characters never cast in the far cascade (shadows/casters.ts nearOnlyCasters)
              if (!visibleChain(c.m) && !held.includes(c.m)) continue;      // three skips an invisible object; the doorway-held parts are revealed for the pass
              this.renderBufferDirect(cam, null, c.m.geometry, clipMeshes.has(c.m) ? clipDepthMaterial : depthMaterial, c.m, null);
            }
          } finally { this.cascade = null; }
          return;
        }
        const n = typeof spec.shadows === 'object' ? spec.shadows.draws : 12;
        let i = 0;
        s.traverseVisible((o) => { if (i < n && (o as THREE.Mesh).isMesh) { i++; this.renderBufferDirect(cam, s, (o as THREE.Mesh).geometry, (o as THREE.Mesh).material, o, null); } });
        // The doorway cull's casters are revealed for the caster pass (pass.ts drawMaps), so every one is drawn here, tagged or not, with scene null as three's
        // caster renderer passes it. Inside this function, so shadows.off (which stubs it) removes them and a world without the pass never draws them.
        for (const m of held) this.renderBufferDirect(cam, null, m.geometry, m.material, m, null);
      },
    };
    render(s: THREE.Scene, cam: THREE.Camera): void {
      this.info.render.calls = 0; this.info.render.triangles = 0;
      backdropSeen++;
      if (clipLive() && (skipEmptyOverride ?? true) && backdropSeen % 2 === 0) framesEmptyN++;
      if (clipLive() && (backPortalsOverride ?? true)) backPortalsN++;
      s.updateMatrixWorld();
      const draws: THREE.Mesh[] = [];
      s.traverseVisible((o) => {
        if (!(o as THREE.Mesh).isMesh) return;
        // three's frustum test: a pool mesh with frustumCulled on and out of view (the fake: every other one) is not submitted.
        if (o.frustumCulled && terrainMeshes.indexOf(o as THREE.Mesh) % 2 === 1) return;
        if (clipLive() && terrainMeshes.indexOf(o as THREE.Mesh) % 4 === 0 && terrainMeshes.indexOf(o as THREE.Mesh) >= 0) return;
        const ti = terrainMeshes.indexOf(o as THREE.Mesh);
        if (overlayArrayLive() && ti > 0 && ti % 3 !== 0) return; // folded into a merged group
        draws.push(o as THREE.Mesh);
      });
      if (opaqueSortLive()) draws.sort((a, b) => fakeProgramOf(a.material) - fakeProgramOf(b.material)); // Array.sort is stable: equal programs keep their order
      for (const o of draws) this.renderBufferDirect(cam, s, o.geometry, o.material, o, null);
    }
  }
  const renderer = new FakeRenderer();

  class FakeSceneManager {
    scene = scene; camera = camera; renderer = renderer;
    // DreamWeave's gfx install sets a frameHook that wraps the world draw (dreamweave/gfx/install.ts); classic leaves it null.
    frameHook: ((r: unknown, draw: () => void) => void) | null = spec.classic ? null : (_r, draw) => {
      advance(FAKE_COSTS.gfxHook);
      // shadows/indoorSkip.ts: an indoor frame with no landscape draws no sun pass (the gate is off), counted while the skip is on.
      if (indoorSkipNow()) { indoorSkipped++; draw(); return; }
      if (spec.shadowCasters) {
        // shadows/pass.ts: the near cascade every frame, the far one every SH_FAR_EVERY (4) frames; the receiver is armed for the world draw only (ShadowFrame.render / endFrame).
        shadowFrames++;
        dwShOnUniform.value = 0;
        renderer.shadowMap.render([{ name: 'dwShadow.near' }], scene, camera);
        if (shadowFrames % 4 === 1) renderer.shadowMap.render([{ name: 'dwShadow.far' }], scene, camera);
        dwShOnUniform.value = 1;
        try { draw(); } finally { dwShOnUniform.value = 0; }
        return;
      }
      if (spec.shadows) renderer.shadowMap.render([], scene, camera);
      draw();
    };
    render(): void {
      const draw = (): void => renderer.render(scene, camera);
      if (this.frameHook) this.frameHook(renderer, draw); else draw();
    }
  }
  const sceneManager = new FakeSceneManager();

  setFillerSkipEnabled(true); // module state: every world starts on the shipped default
  const lightSw = { weaponLights: true, setupLights: true };
  // perf/indoor-shadow-skip: the switch (on by default in DreamWeave) and the frames it held the sun pass off.
  let indoorSkipOn = true; let indoorSkipped = 0;
  const indoorSkipNow = (): boolean => spec.indoorShadowSkip === true && indoorSkipOn;
  const gfxDebug = spec.lights || spec.indoorShadowSkip !== undefined ? {
    set: (name: string, on: boolean | number): boolean => {
      if (name === 'shadowIndoorSkip' && spec.indoorShadowSkip !== undefined) { indoorSkipOn = !!on; return true; }
      if (name === 'fillerSkip') { setFillerSkipEnabled(!!on); return true; }
      if (!spec.lights || (name !== 'weaponLights' && name !== 'setupLights')) return false;
      lightSw[name] = !!on; return true;
    },
    info: () => ({
      ...(spec.lights ? {
        lights: {
          live: 3 + (lightSw.weaponLights ? spec.lights.weapons : 0), weapons: lightSw.weaponLights ? spec.lights.weapons : 0, setup: lightSw.setupLights ? spec.lights.setup : 0,
          weaponsEnabled: lightSw.weaponLights, setupEnabled: lightSw.setupLights, fillerSkipEnabled: fillerSkipEnabled(),
        },
      } : {}),
      ...(spec.indoorShadowSkip !== undefined ? { shadows: { indoorSkip: indoorSkipOn, indoorSkipped } } : {}),
    }),
  } : undefined;
  const framePhases = new FramePhaseTimer(() => clock, true);
  const lightRoot = new THREE.Group();
  const datLightBudget = new DatLightBudget(lightRoot, { fixedLightCount: true });
  {
    const pool = spec.lightPool ?? {};
    const mk = (i: number, dynamic: boolean): void => {
      const l = new THREE.PointLight(0xffffff, 1, 10, 1);
      l.position.set(i * 3, 0, 0); l.userData.datLight = true; if (dynamic) l.userData.datLightDynamic = true; l.visible = false; lightRoot.add(l);
    };
    for (let i = 0; i < (pool.statics ?? 70); i++) mk(i, false);
    for (let i = 0; i < (pool.dynamics ?? 4); i++) mk(i, true);
    const viewer = new THREE.PointLight(0xffffff, 1, 10, 1); lightRoot.add(viewer);
    datLightBudget.registerExternalLight(viewer);
  }
  const lightOrigin = new THREE.Vector3();
  const win: Record<string, any> = {
    devicePixelRatio: spec.dpr ?? 1,
    // main.ts acDebug.setCullCasters: no argument reports only.
    acDebug: {
      ...(spec.acgl2 ? { setAcgl2: (on: boolean) => { acgl2State.enabled = !!on; if (!on) { acgl2State.frameMs = 0; acgl2State.stats.draws = 0; acgl2State.stats.glCalls = 0; } return acgl2State.enabled; } } : {}),
      setCullCasters: (on?: boolean) => { if (on !== undefined) cullCastersOn = !!on; return { on: cullCastersOn, objectPartsCulled: cullCastersOn ? held.length : 0 }; },
      setOffscreenObjects: (on?: boolean | null) => {
        if (on !== undefined) offscreenOverride = on === null ? null : !!on;
        const skipped = offscreenSkipped; offscreenSkipped = 0;
        const unreached = offscreenUnreached; offscreenUnreached = 0;
        return { on: offscreenLive(), override: offscreenOverride, skipped, unreached };
      },
      setDungeonCellFlood: (on?: boolean | null) => {
        if (on !== undefined) dungeonCellFloodOverride = on === null ? null : !!on;
        return { on: dungeonCellFloodLive(), override: dungeonCellFloodOverride, applied: 0, hiddenTotal: dungeonCellFloodTotal, shownTotal: 0, hiddenLast: 0, shownLast: 0, blackGuard: 0 };
      },
      setUnreachedObjects: (on?: boolean | null) => {
        if (on !== undefined) unreachedOverride = on === null ? null : !!on;
        return { on: unreachedLive(), override: unreachedOverride, floods: 0, graphBuilds: 0 };
      },
      // acDebug.setUnreachedEmitters (main.ts, dreamweave/perf/unreachedEmitters.ts): an override-only fake; the fingerprint records it (tools/lib/ablations.ts).
      setUnreachedEmitters: (on?: boolean | null) => {
        if (on !== undefined) unreachedEmittersOverride = on === null ? null : !!on;
        return { on: unreachedEmittersOverride ?? true, override: unreachedEmittersOverride, frames: 0, hidden: 0, hiddenLast: 0, examinedLast: 0, emitters: 0 };
      },
      setOverlayArray: (on?: boolean | null) => {
        if (on !== undefined) overlayArrayOverride = on === null ? null : !!on;
        return { on: overlayArrayLive(), override: overlayArrayOverride, groups: overlayArrayLive() ? 3 : 0, arrays: 2, layers: 5 };
      },
      setOpaqueProgramSort: (on?: boolean | null) => {
        if (on !== undefined) opaqueSortOverride = on === null ? null : !!on;
        return { on: opaqueSortLive(), override: opaqueSortOverride };
      },
      setCutoutBatch: (on?: boolean | null) => {
        if (on !== undefined) cutoutBatchOverride = on === null ? null : !!on;
        const clipInstances = cutoutClipInstances, frames = cutoutFrames; cutoutClipInstances = 0; cutoutFrames = 0;
        return { on: cutoutBatchLive(), override: cutoutBatchOverride, wired: true, exact: true, instances: clipInstances, clipInstances, plainInstances: 0, frames,
          clipDrawingFraction: frames > 0 ? (clipInstances > 0 ? 1 : 0) : null, stats: null };
      },
      setParticleCull: (on?: boolean | null) => {
        if (on !== undefined) particleCullOverride = on === null ? null : !!on;
        const bounded = particleBounded; particleBounded = 0;
        return { on: particleCullLive(), override: particleCullOverride, bounded, emitters: 0 };
      },
      setParticleViewFreeze: (on?: boolean | null) => {
        if (on !== undefined) particleFreezeOverride = on === null ? null : !!on;
        const frozenView = particleFrozenView; particleFrozenView = 0;
        return { on: particleFreezeLive(), override: particleFreezeOverride, frozenView, frozenDistance: 0, updates: 0, emitters: 0 };
      },
      setLodFast: (on?: boolean | null) => {
        if (on !== undefined) lodFastOverride = on === null ? null : !!on;
        const skipped = lodFastSkipped; lodFastSkipped = 0;
        return { on: lodFastLive(), override: lodFastOverride, skipped, evaluated: 0, registered: 0 };
      },
      setAnimLod: (m?: number | null) => {
        if (m !== undefined) animLodOverride = m;
        return { override: animLodOverride, lever: animLodLever(), frozen: animLodFrozen, animated: 0, frozenCreatures: animLodFrozen, frozenStatics: 0, animatedCreatures: 0, animatedStatics: 0, freezes: 0, thaws: 0 };
      },
      animLodCensus: () => ({ creatures: [], statics: [] }),
      setCreatureWalk: (on?: boolean | null) => {
        if (on !== undefined) creatureWalkOverride = on === null ? null : !!on;
        const walks = creatureWalks; creatureWalks = 0;
        return { on: creatureWalkLive(), override: creatureWalkOverride, walks };
      },
      // main.ts acDebug.setDoorwayFlood: no argument reports only; null follows the page switch (off); the stats are the cull's.
      setDoorwayFlood: (on?: boolean | null, _dry?: boolean) => {
        if (on !== undefined) floodOverride = on === null ? null : !!on;
        const live = floodOn();
        return { on: floodOn(), override: floodOverride, dry: spec.floodDry === true, floodCulled: live ? floodHidden.length : 0, floodGates: live ? 1 : 0, floodFallbackGates: 0, floodRooms: live ? 2 : 0,
          // the cull's own counts (DoorwayCullStats): the meshes held to the punch, and those hidden for this draw by every rule
          clippedMeshes: floodRoomMeshes.length, culled: hiddenNow(), furnitureClipped: FURNITURE_CLIPPED, furnitureCulled: furnitureCulledNow(), objectPartsClipped: PARTS_CLIPPED, objectPartsCulled: partsCulledNow() };
      },
      // main.ts acDebug.setDoorClose: no argument reports only; the cull's door counts ride in the stats.
      setDoorClose: (on?: boolean | null, dry?: boolean) => {
        if (on !== undefined) { doorOverride = on === null ? null : !!on; doorDry = !!dry; if (doorOn()) doorRuns++; else doorRuns = 0; }
        const e = doorEngaged();
        return { on: doorOn(), override: doorOverride, dry: doorDry, doors: 3, doorsClosed: e ? 2 : 0, doorsPaired: e ? 2 : 0, doorsSeeThrough: 0, doorBlockedGates: e ? doorFake.blocked : 0, culled: hiddenNow() };
      },
      // main.ts acDebug.setDoorwayPlanes: no argument reports only; null follows the page switch; `dry` (or the page's ?doorwayplanesdry=1) tags and hides nothing; the stats are the cull's.
      setDoorwayPlanes: (on?: boolean | null, dry?: boolean) => {
        if (on !== undefined) { planesOverride = on === null ? null : !!on; planesDryNow = !!dry; }
        const live = planesLive();
        return { on: planesOverride ?? pagePlanes, override: planesOverride, dry: planesDryNow || spec.planesDry === true, planesCulled: live ? 3 : 0, planesBehindResolved: live ? 1 : 0, planesOpenings: live ? 2 : 0,
          clippedMeshes: floodRoomMeshes.length, culled: hiddenNow(), furnitureClipped: FURNITURE_CLIPPED, furnitureCulled: furnitureCulledNow(), objectPartsClipped: PARTS_CLIPPED, objectPartsCulled: partsCulledNow() };
      },
      // main.ts acDebug.setFarInterior: no argument reports only; null follows the page switch; the stats are the surface-cell pass's.
      setFarInterior: (on?: boolean | null) => {
        if (on !== undefined) farInteriorOverride = on === null ? null : !!on;
        const live = farInteriorOn() && spec.farInteriorCloses !== false;
        return { on: farInteriorOn(), override: farInteriorOverride, gates: 8, closedGates: live ? 3 : 0, closedCells: live ? 7 : 0 };
      },
      // main.ts acDebug.setBackdropSkips: no argument reports only; each key true / false forces, null follows the page switch (on).
      setBackdropSkips: (o?: { skipEmpty?: boolean | null; backPortals?: boolean | null }) => {
        if (o && o.skipEmpty !== undefined) skipEmptyOverride = o.skipEmpty === null ? null : !!o.skipEmpty;
        if (o && o.backPortals !== undefined) backPortalsOverride = o.backPortals === null ? null : !!o.backPortals;
        return { skipEmpty: skipEmptyOverride ?? true, skipEmptyOverride, backPortals: backPortalsOverride ?? true, backPortalsOverride, clipOn: clipOverride ?? spec.pageBackdropClip ?? true, framesEmpty: framesEmptyN, backPortalsSkipped: backPortalsN, seen: backdropSeen };
      },
      // main.ts acDebug.setBackdropClip: no argument reports only; null follows the page switch (on by default, `?backdropclip=0` off); `dry` tags and acts on nothing; the stats are the clip's.
      setBackdropClip: (on?: boolean | null, dry?: boolean) => {
        if (on !== undefined) { clipOverride = on === null ? null : !!on; clipDryNow = !!dry; }
        return { on: clipOverride ?? spec.pageBackdropClip ?? true, override: clipOverride, dry: clipDryNow || spec.pageBackdropDry === true, frames: backdropSeen, framesBounded: backdropSeen, openings: 1, evaluated: 8, culled: clipLive() ? 3 : 0, unbounded: 0, seen: backdropSeen };
      },
      // main.ts acDebug.setDoorwayQuery: no argument reports only; the rule's manager counters ride in `queries`.
      setDoorwayQuery: (on?: boolean | null, dry?: boolean, _proxy?: boolean | null) => {
        if (on !== undefined) { queryOverride = on === null ? null : !!on; queryDry = !!dry; }
        const live = queryLive();
        return { on: queryOn(), override: queryOverride, dry: queryDry, queryGates: live ? 3 : 0, queryHiddenGates: live ? queryHidden.length : 0, queries: { ...queryStatsFake, issued: live ? 40 : queryStatsFake.issued } };
      },
    },
    __fakeQueryStats: queryStatsFake, // a test sets watchdog / suspendedDraws here
    __fakeDoorStats: doorFake, // a test sets the gates a closed door blocks here
    __ac: {
      // main.ts __ac.cellVisibility (the probe handle) and __ac.dungeonCollision.findCellContaining, the pair the unreached ablation rows read: a fake dungeon whose flood reaches cell 0x133 only.
      cellVisibility: () => ({ camCell: 0x70133, pvs: [0x133, 0x140], flood: [0x133], graphCells: 2 }),
      dungeonCollision: { findCellContaining: (x: number, _z: number, _y: number, lb: number): number => ((lb & 0xffff0000) | (x < 10 ? 0x133 : 0x140)) >>> 0 },
      ...(spec.acgl2 ? { acgl2: acgl2State } : {}),
      framePhases, sceneManager, datLightBudget, serverObjectManager: som, gameUI, get playerModel() { return objects.get(ME)!.mesh; }, combatOverlay, spellEffects, ...(gfxDebug ? { gfxDebug } : {}),
      landblockObjects: { loadedBuildingMeshes: new Map([[0xa8b4, buildingFallbacks]]) },
      // Like the pools: a new mesh takes the current flag; `undefined` keeps the hook, and the hook is called only while culling is on.
      terrainRenderer: {
        poolMeshes: () => [...terrainMeshes],
        setTerrainFrustumCull: (on: boolean, onRebuilt?: ((m: THREE.Mesh) => void) | null) => { terrainCullOn = on; if (onRebuilt !== undefined) terrainHook = onRebuilt; for (const m of terrainMeshes) m.frustumCulled = on; },
      },
      skybox: { skyObject, skyObjectsGroup },
      degradeLod: { controller: { degMul: 1 } },
      contentSize: { sceneChildren: scene.children.length },
    },
  };
  const rafs: Array<(t: number) => void> = [];
  // PerformanceObserver (only with spec.fight.observers): long-animation-frame and longtask entries are delivered by `longFrame`, drained through takeRecords as the page does.
  const observers: Array<{ type: string; queue: Array<{ entryType: string; duration: number; blockingDuration: number }> }> = [];
  class FakePerformanceObserver {
    static supportedEntryTypes = ['long-animation-frame', 'longtask'];
    private mine: (typeof observers)[number] | null = null;
    constructor(_cb: unknown) { /* entries are drained with takeRecords */ }
    observe(o: { type: string }): void { this.mine = { type: o.type, queue: [] }; observers.push(this.mine); }
    takeRecords(): unknown[] { const q = this.mine?.queue ?? []; if (this.mine) this.mine.queue = []; return q; }
    disconnect(): void { const i = this.mine ? observers.indexOf(this.mine) : -1; if (i >= 0) observers.splice(i, 1); this.mine = null; }
  }
  const ctx: Record<string, unknown> = { window: win, performance: { now: () => clock }, requestAnimationFrame: (f: (t: number) => void) => { rafs.push(f); return rafs.length; }, ...(fight.observers ? { PerformanceObserver: FakePerformanceObserver } : {}) };

  let frameNo = 0;
  let chatAcc = 0;
  const tick = (): void => {
    const t0 = clock;
    frameNo++;
    // Chat lines arrive in network-message tasks BETWEEN frames, never inside frameStep: their time is in no frame phase (the work metric cannot see it), only in the frame interval.
    chatAcc += chatPerFrame; while (chatAcc >= 1) { chatAcc--; gameUI.appendLineToTab(8, null); }
    framePhases.begin();
    const jit = spec.jitterMs ?? 0.05;
    advance(0.5 + jit * rnd() + 0.03 * Math.sin(frameNo / 700)); // physics + drift
    framePhases.mark(PHASE.physics);
    som.updateAnimations(1 / 60);
    framePhases.mark(PHASE.anim);
    if (particleSpawnEvery > 0 && frameNo % particleSpawnEvery === 0) spellEffects.activeParticleSystems.push({ system: new FakeParticleSystem(), parent: null });
    spellEffects.update(1 / 60); // main.ts:23245 (the fx phase)
    framePhases.mark(PHASE.fx);
    som.updateInteriorVisibility(); // main.ts:22541: every frame, before the draw, in the stream phase
    framePhases.mark(PHASE.stream);
    if (combatOverlay.active) combatOverlay.frame(clock); // main.ts:23552, ahead of updateHUD, in the hud phase
    gameUI.updateHUD();
    framePhases.mark(PHASE.hud);
    // DoorwayRectCull.update (main.ts applyDoorwayRectCull, just before the draw): with the cull-casters rule on, the held casters are hidden for the draw and tagged.
    if (cullCastersOn) for (const m of held) { m.visible = false; m.userData.dwDoorwayCullEpoch = frameNo; }
    if (floodOn()) for (const m of floodHidden) m.visible = false;
    if (queryLive()) for (const m of queryHidden) m.visible = false;
    if (doorOn()) doorRuns++;   // one cull update per frame
    if (doorEngaged()) for (const m of doorHidden) m.visible = false;
    datLightBudget.update(lightOrigin, clock, RETAIL_MAX_LIGHT_CAPS); // main.ts: the light budget, before the draw
    if (spec.lightPool?.loopMsPerLight) advance(spec.lightPool.loopMsPerLight * (datLightBudget.totalLights - datLightBudget.fillerSkippedCount)); // the per-vertex light loop, in the render phase (a skipped filler is one compare: free here)
    sceneManager.render();
    if (spec.acgl2 && acgl2State.enabled) { acgl2State.stats.draws = acgl2Draws; acgl2State.stats.glCalls = acgl2Draws * 3; acgl2State.frameMs = 0.8; }
    // The owned walk runs once per visible server root inside the render's scene walk (HiddenSubtreeMatrixSkip skips a hidden root).
    if (creatureWalkLive()) for (const c of scene.children) if (c.name.startsWith('server_') && c.visible) creatureWalks++;
    animLodFrozen = 0;
    if (animLodLever() > 0) for (const c of scene.children) if (c.name.startsWith('server_') && c.visible) animLodFrozen++;
    if (lodFastLive()) for (const c of scene.children) if (c.name.startsWith('server_') && c.visible) lodFastSkipped += 2;
    if (particleCullLive()) for (const c of scene.children) if (c.name.startsWith('particles_') && c.visible) particleBounded++;
    if (particleFreezeLive()) { let k = 0; for (const c of scene.children) if (c.name.startsWith('particles_') && c.visible && (k++ & 1) === 1) particleFrozenView++; }
    cutoutFrames++;
    if (cutoutBatchLive()) for (const c of scene.children) if (c.name.startsWith('server_') && c.visible) cutoutClipInstances += 3;
    if (offscreenLive()) { let k = 0; for (const c of scene.children) if (c.name.startsWith('server_') && c.visible && (k++ & 1) === 1) offscreenSkipped++; }
    if (dungeonCellFloodLive()) dungeonCellFloodTotal += 2;
    if (offscreenLive() && unreachedLive()) { let k = 0; for (const c of scene.children) if (c.name.startsWith('server_') && c.visible && (k++ % 3) === 2) offscreenUnreached++; }
    for (const m of floodHidden) m.visible = true;
    for (const m of queryHidden) m.visible = true;
    for (const m of doorHidden) m.visible = true;
    for (const m of held) { delete m.userData.dwDoorwayCullEpoch; m.visible = true; } // DoorwayRectCull.afterRender
    framePhases.mark(PHASE.render);
    if (spec.reshowScenery) for (const c of scene.children) if (c.name.startsWith('sceneryinst_')) c.visible = true; // the game wins the race
    if (clock < t0 + 16.7) clock = t0 + 16.7; // vsync
    const cbs = rafs.splice(0);
    for (const f of cbs) f(clock);
  };

  const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
  const page: FakeWorld['page'] = {
    win,
    async evaluate(js: string): Promise<unknown> {
      const v = runInNewContext(js, ctx) as unknown;
      let out = v;
      if (v && typeof (v as { then?: unknown }).then === 'function') {
        let done = false; let val: unknown; let err: unknown; let failed = false;
        (v as Promise<unknown>).then((x) => { done = true; val = x; }, (e) => { done = true; failed = true; err = e; });
        for (let i = 0; !done && i < 5000; i++) { tick(); await flush(); }
        if (!done) throw new Error('fake page: an async page task never settled in 5000 frames');
        if (failed) throw err;
        out = val;
      }
      return out === undefined ? undefined : JSON.parse(JSON.stringify(out));
    },
    async waitForTimeout(ms: number): Promise<void> { for (let i = 0; i < Math.ceil(ms / 16.7); i++) tick(); },
  };

  return {
    page, scene, clock: () => clock, som, gameUI, sceneManager, renderer, tick,
    fight: { overlay: combatOverlay, spellEffects, disposed: () => disposed },
    longFrame(ms: number): void { for (const o of observers) o.queue.push({ entryType: o.type, duration: ms, blockingDuration: Math.max(0, ms - 50) }); },
    /** Streaming creates a pool mesh (the mesh count is not fixed): it takes the current flag, and the rebuild hook sees it while culling is on. */
    growTerrainPool(): THREE.Mesh { const t = mesh(''); t.frustumCulled = terrainCullOn; terrainMeshes.push(t); add(t); if (terrainCullOn) terrainHook?.(t); return t; },
    /** Whether the page's terrain rebuild hook is installed (test only). */
    hasTerrainHook: (): boolean => terrainHook !== null,
    installTerrainHook(h: ((m: THREE.Mesh) => void) | null): void { terrainHook = h; },
    drawsByPrefix(prefix: string, frames: number): number {
      let n = 0;
      const orig = renderer.renderBufferDirect;
      renderer.renderBufferDirect = (c: unknown, s: unknown, g: unknown, m: unknown, o: unknown, grp: unknown) => {
        for (let p: THREE.Object3D | null = o as THREE.Object3D; p; p = p.parent) if (p.name.startsWith(prefix)) { n++; break; }
        orig(c, s, g, m, o, grp);
      };
      try { for (let i = 0; i < frames; i++) tick(); } finally { renderer.renderBufferDirect = orig; }
      return n / frames;
    },
  };
}

/** The page flags of the page a perf-ablate session opens for these base params (`?doorwayflood=0` -> pageFlood false, ...): what Ablation.baseParams asks for, as a fake-world spec. */
export function pageFlagsFor(params: ReadonlyArray<readonly [string, string]>): Pick<WorldSpec, 'pageFlood' | 'pageQuery' | 'pageDoorclose' | 'pagePlanes' | 'pageBackdropClip' | 'pageOverlayArray' | 'pageOpaqueSort' | 'pageFarInterior'> {
  const out: { pageFlood?: boolean; pageQuery?: boolean; pageDoorclose?: boolean; pagePlanes?: boolean; pageBackdropClip?: boolean; pageOverlayArray?: boolean; pageOpaqueSort?: boolean; pageFarInterior?: boolean } = {};
  for (const [k, v] of params) {
    const on = !['0', 'false', 'off', 'no'].includes(v.toLowerCase());
    if (k === 'doorwayflood') out.pageFlood = on; else if (k === 'doorwayquery') out.pageQuery = on; else if (k === 'doorclose') out.pageDoorclose = on; else if (k === 'doorwayplanes') out.pagePlanes = on; else if (k === 'backdropclip') out.pageBackdropClip = on; else if (k === 'overlayarray') out.pageOverlayArray = on; else if (k === 'opaquesort') out.pageOpaqueSort = on; else if (k === 'farinterior') out.pageFarInterior = on;
  }
  return out;
}
