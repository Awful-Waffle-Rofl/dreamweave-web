import type { WorldCanvas } from '../../scene/WorldCanvas.js';
import type { Acgl2Dats, Acgl2Health, Acgl2Init, FrameStats, PostDebugMode, PostFrameApi, WorldReadiness } from '@ac/acgl2';
import type { WorldReadySource } from './worldReady.js';
import { CoverLoad, coverLoadOn, type CoverLoadTarget } from './coverLoad.js';
import { grassHost } from './grassHost.js';
import { makeGpuPassHandle, type GpuPassTimerLike } from './gpuPassHandle.js';
import { shadowRecord } from '@ac/world-geom/records/shadow.js';
import { recorderMarks, REC_MARK } from '../perf/frameRecorder.js';
import { gradeRecord as sharedGrade } from '@ac/world-geom/records/grade.js';
import { godRaysRecord as sharedGodRays, type GodRaysRecord } from '@ac/world-geom/records/godRays.js';
import { noteAcgl2Frame } from './frameCount.js';
import { Acgl2FrameError, drawAcgl2Frame, type Acgl2FrameApi, type FrameBackground, type Acgl2OverlayFrame } from './frame.js';
import type { SkyWeatherEmitters, SkyWeatherTarget } from './skyWeather.js';
import type { WorldParticleAdopter, WorldParticleManager } from './worldParticles.js';
import type { HorizonAdopter, HorizonRingTarget } from './horizonAdopter.js';
import type { MarkerAdopter, MarkerTarget } from './markerAdopter.js';
import type { WeaponGlowAdopter, WeaponGlowTarget } from './weaponGlow.js';
import type { HoverHighlightAdopter } from './hoverHighlightAdopter.js';
import type { SkyGradientAdopter, SkyGradientTarget } from './skyGradientAdopter.js';
import type { SkyCloudAdopter, SkyCloudTarget } from './skyCloudAdopter.js';
import type { SkyDetailAdopter, SkyDetailTarget } from './skyDetailAdopter.js';
import type { SkyVeilAdopter, SkyVeilTarget } from './skyVeilAdopter.js';
import { FrameInputBuilder, SCROLL_CLOCK_PERIOD_S, type FrameInputSources } from './frameInput.js';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { Acgl2FeedHub, type Acgl2WorldFeed } from './feed.js';
import type { Acgl2CellFeed, Acgl2CellFeedHub, CellFrame, CellFrameSources } from './cellFeed.js';
import { ACGL2_DYNAMIC_PARTS, type Acgl2ObjectDresser, type Acgl2ObjectFeed, type Acgl2ObjectTarget, type ObjectFeedCounts } from './objectFeed.js';
import { CreatureViewsHost, type Acgl2CreatureViews, type Acgl2ViewportSetLike, type CreatureViewHostDeps } from './creatureViews.js';
import { SceneViewsHost, type Acgl2SceneViews, type SceneViewportSetLike } from './sceneViews.js';
import { PortalTunnelHost, type Acgl2PortalTunnel, type PortalTunnelLike } from './portalTunnelHost.js';
import { PortalTunnelOverlay } from './tunnelOverlay.js';
import { pagePortalWorker, type PortalWorkerPage } from './tunnelOverlayPage.js';
import { mipChainRecord as sharedMipChain } from '@ac/world-geom/records/mipChain.js';
import { portalWorkerOn } from '../perf/perfSwitch.js';
import { contextAntialias } from '../../scene/RenderScale.js';
import { doorwayQueryForced } from '../perf/perfSwitch.js';
import { gpuParticlesInit, gpuParticlesOn } from '../perf/gpuParticles.js';
import { linkQueueOn, oneCopyOn } from '../perf/perfSwitch.js';
import { doorLinks, type DoorLinks } from '../frontdoor/doorLinks.js';
import { peekLinkQueue } from '@ac/acgl2/gl/LinkQueue.js';
import { peekProgramBank } from '@ac/acgl2/gl/ProgramBank.js';
import type { ProgramPlan } from '@ac/acgl2';
import type { GfxEffects } from '../gfx/contract.js';
import { programPlan } from './programPlan.js';
import { initGradeLook } from './gradeHost.js';
import { cellBoundsOn } from '../perf/cellBounds.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { gateQueryStats } from '@ac/world-geom';
import { acgl2ExecFromSearch, acgl2FilterSpace, acgl2TextureBudgetBytes, copyStats, createAcgl2Handle, farSceneryInput, rainInput, shadowWanted, ZERO_STATS, type Acgl2Handle, type DoorwayQueryHandle } from './switch.js';

/** What a build still waiting for the context reports to the world-ready gate. */
const BUILDING: WorldReadiness = Object.freeze({ programsReady: false, uploadDebt: 0, waitingBlocks: 0 });

/** `__ac.acgl2` (the page contract the perf tools read). */
export const ACGL2_HANDLE_KEY = 'acgl2';

/** What the player reads when acgl2 cannot draw the world (it cannot install, the device was lost, the context did not come back). The world is blank behind it: there is no three.js fallback. */
export const ACGL2_FAILURE_NOTICE = 'The 3D view stopped working. Reload the page to restore it.';

/** Frames the shadow may stay off before acgl2's near map is freed (about 5 s at 60 fps; the three pass it replaces freed its map after 5 s). */
export const SHADOW_IDLE_FRAMES = 300;

/** The part of `Acgl2` the host uses (the real class satisfies it; tests give a fake). */
/** The slice of acgl2's `DoorwayQueries` the report reads. */
export interface DoorwayQueriesLike {
  readonly usesGl: boolean;
  readonly active: boolean;
  readonly glStats: { skippedBusy: number; skippedForeign: number; skippedOff: number };
  readonly book: { readonly stats: { issued: number; reads: number; results: number; zeroResults: number; droppedStale: number; droppedMoved: number; droppedGap: number; droppedEpoch: number; reopenedMoved: number; expired: number; fastFrames: number; resets: number; watchdog: boolean }; hiddenCount(): number; readonly keyCount: number };
}

/** The host's surface over an instance's hidden-doorway rule: builds its manager (a cheap-read browser gets the context, a dear one does not) and relays the calls. Inert on a core without the rule. */
export function makeDoorwayQueryHandle(a: Acgl2Instance, forced: boolean): DoorwayQueryHandle {
  const usesGl = a.enableDoorwayQueries?.(forced) === true;
  return {
    usesGl,
    begin: (cam) => a.beginDoorwayQueries?.(cam),
    hidden: (key) => a.doorwayHidden?.(key) === true,
    shellLevel: (base) => a.shellLevelOf?.(base) ?? 255,
    setOn: (on) => a.setDoorwayQueriesOn?.(on),
    reset: () => a.resetDoorwayQueries?.(),
    setDry: (on) => a.setDoorwayQueriesDry?.(on),
    report: () => {
      const q = a.doorwayQueries, st = q?.book.stats;
      return {
        usesGl, active: q?.active === true, issued: st?.issued ?? 0, reads: st?.reads ?? 0, results: st?.results ?? 0, zeroResults: st?.zeroResults ?? 0,
        hiddenDoorways: q?.book.hiddenCount() ?? 0, keys: q?.book.keyCount ?? 0, skippedBusy: q?.glStats.skippedBusy ?? 0, skippedForeign: q?.glStats.skippedForeign ?? 0,
        droppedStale: st?.droppedStale ?? 0, droppedMoved: st?.droppedMoved ?? 0, droppedGap: st?.droppedGap ?? 0, droppedEpoch: st?.droppedEpoch ?? 0,
        reopenedMoved: st?.reopenedMoved ?? 0, expired: st?.expired ?? 0, fastFrames: st?.fastFrames ?? 0, resets: st?.resets ?? 0, watchdog: st?.watchdog === true,
        closedGates: gateQueryStats.closedGates, closedCells: gateQueryStats.closedCells,
      };
    },
  };
}

export interface Acgl2Instance extends Acgl2FrameApi {
  readonly health: Acgl2Health;
  /** U0b: the per-pass GPU timer (optional: a fake has none and the handle has no `gpuPass`). */
  readonly gpuTimer?: GpuPassTimerLike;
  /** F1: the post chain the world frame goes through while a stage is enabled (`debug` is the diagnostics switch the host copies from `knobs.post` every frame). Optional: a fake has none and the frame is the canvas draw. */
  readonly post?: PostFrameApi & { debug: PostDebugMode; /** E3: the colour grade is on this frame (the host writes it from the grade record before `active()`). */ grade?: boolean; /** W4: the god rays record (where the sun is on the screen, the strength): the host hands the chain the record every frame, before `active()`. */ godRays?: GodRaysRecord; /** W1: the vivid grade parameters the grade stage uploads (null = the plain grade). */ gradeParams?: ArrayLike<number> | null; /** Free the chain's targets and programs (the registry stays): called when acgl2 is switched off, because the idle release only runs while frames are drawn. */ release?(): void };
  programsReady(): boolean;
  finishPrograms(): string | null;
  /** The link queue's side (acgl2 `Acgl2Init.linkQueue`; optional: a fake has none and is ready as soon as it is built). `linksAsync`: the constructor did not wait, so `finishPrograms` is not the host's to call. */
  readonly linksAsync?: boolean;
  /** The base programs have linked: the world can be drawn. */
  readonly coreReady?: boolean;
  /** When each program became usable, for the live tools. */
  readonly programReadyAt?: Readonly<Record<string, number>>;
  onCoreReady?(fn: (failure: string | null) => void): void;
  /** Start the programs the settings will draw with, ahead of the first frame. */
  prepare?(plan: ProgramPlan): void;
  /** What is left that would land on the first frame, and the upload drain that needs no draw (C0w; optional: an older core lacks them and the tunnel is not held for acgl2). */
  readiness?(): WorldReadiness;
  settleUploads?(): number;
  /** Covered loading (coverLoad.ts; optional: an older core lacks them and everything loads at once, as before). */
  setDeferredBuilds?(on: boolean): void;
  stepBuild?(maxRing?: number): boolean;
  queuedBuilds?(maxRing?: number): number;
  owedBlocks?(maxRing?: number): number;
  readonly freeBlockSlots?: number;
  readonly stats: FrameStats;
  /** Time the cull and the submission into `stats.cullMs` / `stats.submitMs`. */
  profile: boolean;
  /** Attach the client dats once, after `finishPrograms()`. */
  attachDats(dats: Acgl2Dats): unknown;
  loadBlock(landblockId: number, objects: boolean): boolean;
  /** Which landblock "nearest" is measured from when the world is full (optional: older cores lack it). */
  setFocus?(landblockId: number): void;
  unloadBlock(landblockId: number): void;
  setObjectsLoaded(landblockId: number, on: boolean): void;
  /** Debug report only (optional: a fake has none): the world model's block and part counts. */
  readonly world?: { readonly liveBlocks: number; readonly partLimit: number } | null;
  /** Debug report only (optional): the model library's books and the texture arrays' (a texture that did not fit draws as a flat colour: `degradedBindings`). */
  readonly lib?: { readonly stats: Acgl2ModelStats; degradedList(max?: number): Array<{ surfaceId: number; textureId: number; clamp: boolean }> } | null;
  readonly textures?: { summary(): Acgl2TextureSummary; readonly coverageMips?: boolean; readonly cutoutLayers?: number; readonly coverageQueued?: number; readonly coverageStats?: Readonly<Record<string, number>> } | null;
  /** The `foliage` effect's books (`Acgl2.foliage`): lists drawn with the A2C table, frames the target had no samples, SAMPLES queries, the last sample count. */
  readonly foliage?: Readonly<{ a2cLists: number; noSamples: number; probes: number; lastSamples: number }>;
  /** Debug report only (optional): the env-cell loader's counters (`animatedHeld` / `animatedRest` = the animated cell stabs it holds / files at rest, C3-an) and the default-animation statics layer's (`held` = landscape and cell statics looping, `stepped` = steps taken; read from `statics.stats`). */
  readonly cellStats?: Readonly<Acgl2CellStats>;
  /** Debug report only (optional): the last cell frame's scalars (`pool` = the cells whose DAT lights counted) and the pooled static light count (`staticLights.count`) the cells were baked against. */
  readonly cellFrameRecord?: Readonly<{ mode: number; drawn: number; pool: number }>;
  readonly staticLights?: { readonly count: number };
  /** Debug report only (optional): the cumulative cell bakes and rebakes (the cost a pool-count change causes). */
  readonly cellBake?: { readonly stats: Readonly<{ bakes: number; rebakes: number }> };
  /** Debug report only (optional): the object lights of the last frame (`objectStatic` / `objectDynamic` = the lights of objects in the pool cells; `dynamicLights` = the kept dynamic list). */
  readonly objectLightStats?: Readonly<{ dynamicLights: number; objectStatic: number; objectDynamic: number }>;
  /** `webglcontextrestored`: rebuild the GPU side from the CPU records; `finishPrograms()` after. */
  restoreContext(): void;
  /** The env-cell feed (M2; optional: an older core lacks it and the host keeps three drawing every cell): see cellFeed.ts Acgl2CellFeed. */
  loadCell?(cellId: number): boolean;
  unloadCell?(cellId: number): void;
  setCellFrame?(frame: CellFrame): void;
  /** Back to the landscape alone (the cell feed went away). */
  clearCellFrame?(): void;
  /** The hidden-doorway rule (acgl2 `DoorwayQueries`; optional: an older core lacks it and every doorway stays open). */
  enableDoorwayQueries?(forced?: boolean): boolean;
  resetDoorwayQueries?(): void;
  setDoorwayQueriesOn?(on: boolean): void;
  setDoorwayQueriesDry?(on: boolean): void;
  beginDoorwayQueries?(cam: ArrayLike<number>): void;
  doorwayHidden?(key: number): boolean;
  shellLevelOf?(base: number): number;
  readonly doorwayQueries?: DoorwayQueriesLike | null;
  /** The server-object layer (A3.2; optional: an older core, or one built without a dynamic band, lacks it: no server object is drawn). */
  readonly serverObjects?: (Acgl2ObjectTarget & { readonly litObjects?: number; setGlow?: WeaponGlowTarget['setGlow'] }) | null;
  /** H4 (`knobs.objects.dynFeed`): 1 = compose a dynamic part's matrix only when its inputs changed (`DynamicParts.skipUnchanged`), 2 = also pad its filing (`paddedFiling`). Optional: an older core has none. */
  setDynFeed?(level: number): void;
  /** H12 (`knobs.objects.listFix`): reuse a static landscape part's visit while the camera state is unchanged (`World.reuseStatic`). */
  setListFix?(on: boolean): void;
  /** `?cellbounds` (dreamweave/perf/cellBounds.ts): skip landscape cells by the real bounds of their parts (`World.cellBounds`). */
  setCellBounds?(on: boolean): void;
  /** The hover highlight (optional: an older core lacks it): mark the objects at `handles[0..n)` (n <= 4; 0 clears). style 0 off, 1 tint (the core treats every nonzero style as tint; the host sends only 0 and 1). */
  setHighlight?(handles: Int32Array, n: number, style: number, r: number, g: number, b: number, strength: number, pulseHz: number): void;
  /** M6 (`knobs.objects.feedFx`): draw a dynamic part larger than the grid's cap from the wide list (`DynamicParts.widePartsOn`). */
  setWideParts?(on: boolean): void;
  /** M6 sun shadow (`knobs.shadow`): draw the near-cascade casters into acgl2's own map (`size` texels a side, `map` = world -> [0,1]^3), and set the receiver the `land` and `mesh` programs sample. Absent on an older core. */
  drawShadowCasters?(size: number, map: ArrayLike<number>, whole?: boolean, anchored?: boolean): number;
  /** Free the near map after shadows have been idle (`SHADOW_IDLE_FRAMES`); the next `drawShadowCasters` allocates it again. */
  releaseShadowMap?(): void;
  readonly shadowMapCap?: number;
  setShadowReceiver?(r: { map: ArrayLike<number>; sun: ArrayLike<number>; strength: number; offset: number; bias: number } | null): void;
  /** The appearance layer (A3.1): `set(handle, { perPartTextureOverrides, paletteColors })` dresses an object. Absent: recoloured objects stay on three. */
  readonly appearance?: Acgl2ObjectDresser | null;
  /** The second viewports (A4.8, retail's CreatureMode; optional: an older core, or one built without a dynamic band, lacks it and every CreatureMode view stays on three). */
  readonly viewports?: Acgl2ViewportSetLike | null;
  /** The portal tunnel on its own viewport over `rect` (C9; `Acgl2.createPortalTunnel`). Throws until the dats are attached. */
  createPortalTunnel?(rect: { x: number; y: number; width: number; height: number }): PortalTunnelLike;
  /**
   * Default-animation statics (A4.3; optional: an older core lacks it: no looping static is drawn): `updateStatics(nowSec)` steps them (call
   * before `beginFrame`) and `statics` answers which one is held (drawn by acgl2).
   */
  updateStatics?(nowSec: number): void;
  /** `updateStatics` with the clock in a typed-array slot (no boxed double per frame); preferred when the core has it. */
  updateStaticsFrom?(buf: Float64Array, i: number): void;
  readonly statics?: Acgl2HeldStatics | null;
  /** The world particle manager (A4.4c; optional: an older core lacks `adopt`: no world emitter is drawn): see worldParticles.ts. */
  readonly particles?: WorldParticleManager | null;
  /** The horizon ring (M6; optional: an older core lacks it: no ring is drawn): see horizonAdopter.ts. */
  readonly horizon?: HorizonRingTarget | null;
  /** The world markers (M6; optional: an older core lacks it: none is drawn): see markerAdopter.ts. */
  readonly markers?: MarkerTarget | null;
  /** The Enhanced water (E11; optional: an older core lacks it): whether the water program draws the terrain now, why the water was turned off (null: it was not), and the field's books. */
  readonly waterDrawing?: boolean;
  readonly waterProgramFailure?: string | null;
  readonly waterStats?: Readonly<Record<string, number>> | null;
  /** The Enhanced passive grass (optional: an older core lacks it): the lattice is staged now, the pass's counters (null while no frame asks) and why the grass was turned off (null: it was not). */
  readonly grassDrawing?: boolean;
  readonly grassStats?: { readonly instances: number; readonly draws: number; readonly rebuilds: number; readonly style?: number; readonly samples?: number; readonly edge?: string; readonly groundCells?: number; readonly loadedCells?: number; readonly groundArmed?: boolean } | null;
  readonly grassProgramFailure?: string | null;
  /** Falling rain drops (optional: an older core lacks them): the pass's counters (null while no frame asks) and why the drops were turned off (null: they were not). */
  readonly rainStats?: { readonly drops: number; readonly draws: number; readonly amount: number; readonly replacing: boolean } | null;
  readonly rainFailure?: string | null;
  /** The live grass programs carry the sun-shadow receiver (compiled in); absent on an older core. */
  readonly grassReceiver?: boolean;
  /** Enhanced water level 2 (E12; optional): the level 2 program draws the terrain now, why level 2 was turned off (null: it was not), and the sky probe's state (null while level 2 is not asked for). */
  readonly water2Drawing?: boolean;
  readonly water2ProgramFailure?: string | null;
  readonly waterSkyProbe?: { readonly ready: boolean; readonly size: number; readonly state: { readonly faces: number; readonly cycles: number; readonly restarts: number } } | null;
  /** The sky gradient sphere (M6; optional: an older core lacks it: it is not drawn): see skyGradientAdopter.ts. */
  readonly skyGradient?: SkyGradientTarget | null;
  /** The sky pass (A4.5), whose cloud detail (M6; optional: an older core lacks it) the cloud adopter drives: see skyCloudAdopter.ts. */
  readonly sky?: ({ readonly cloud?: SkyCloudTarget; readonly veil?: SkyVeilTarget } & Partial<SkyDetailTarget>) | null;
  /** The viewer light for this frame (retail `SmartBox::viewer_light`: a dynamic point light on the player, lit inside any cell); see Acgl2.setViewerLight. */
  setViewerLight?(on: boolean, x: number, y: number, z: number, r: number, g: number, b: number, intensity: number, falloff: number): void;
  dispose(): void;
}


/** What the host asks of the core's default-animation statics layer (`Acgl2.statics`). */
export interface Acgl2HeldStatics {
  /** Bumped whenever the held set changes. */
  readonly version: number;
  /** Whether the static of Setup `setupId` at scene position (x, y, z) is drawn by acgl2. */
  holds(setupId: number, x: number, y: number, z: number): boolean;
  /** The layer's counters (debug report only; optional: a fake has none): `held` counts landscape and cell statics looping (C3-an). */
  readonly stats?: Readonly<Acgl2StaticStats>;
}

export type Acgl2Factory = (init: Acgl2Init) => Acgl2Instance;

/** The slice of SceneManager the host drives. */
export interface Acgl2SceneHost {
  /** The world camera record (SceneManager.cameraRecord): the camera acgl2 reads. There is no three camera. */
  readonly cameraRecord: CameraRecord;
  /** The world canvas and its GL context (SceneManager.renderer; three-free): acgl2 draws on it. */
  readonly renderer: WorldCanvas | null;
  worldDrawHook: ((world: WorldCanvas, backdrop: FrameBackground | null) => void) | null;
}

/** What main.ts supplies of the world's roots: whether there is a sky for acgl2 to draw. */
export interface Acgl2Roots {
  /**
   * Whether the host builds a sky at all. It is a constant `true` in the game (main.ts: the skybox always exists, and the old `skyPivots()` list it replaces was never null either, so
   * this is parity, not a new gate); false only for hosts that never build a sky (the tests and the smoke pages). It does NOT say whether the loaded region has sky data or whether the
   * sky has loaded: before the first day group SkyPass draws nothing and the records start empty. Its one consumer is `skyOn` in the frame (the sky passes, the gradient and layer adopters,
   * `skyWeather`). Called every frame.
   */
  skyPresent(): boolean;
}

export interface Acgl2InstallDeps {
  host: Acgl2SceneHost;
  /** The graphics effects in force: read when the instance is built (the colour look its programs are compiled for, gradeHost.ts `initGradeLook`) and at each arrival (the programs to start, programPlan.ts). Absent: none, raised by the first frame that asks. */
  gfxEffects?: () => (Readonly<Partial<GfxEffects>> & { readonly grade: boolean; readonly vividGrade?: boolean }) | null | undefined;
  /** No blocking link waits (perfSwitch.ts `linkQueueOn`, the default: `?linkqueue=0`); tests pass their own. */
  linkQueueOn?: () => boolean;
  /** The front door's gate (default: the page's). Test seam. */
  links?: DoorLinks;
  /** One copy of each program (perfSwitch.ts `oneCopyOn`, the default: `?onecopy=0`); tests pass their own. */
  oneCopyOn?: () => boolean;
  /** Covered loading's switch (coverLoad.ts `coverLoadOn`, the default: `?coverload=0`); tests pass their own. */
  coverLoadOn?: () => boolean;
  /** The player's block, written into `out` (coverLoad.ts `playerFocus`). "Nearest" is measured from it; without it, from the camera's block. Not read with covered loading off. */
  coverFocus?: (out: { bx: number; by: number }) => void;
  /** `location.search` (what `acgl2SearchFor` left of it): the knobs are read from here. acgl2 is always on: there is no URL spelling and no option that turns it off. */
  search: string;
  /**
   * The player's notice (main.ts: the boot notice plate with its Reload button). There is no three.js fallback: when acgl2 cannot install, loses the device or cannot restore the
   * context, the world is a clear and this is told the text to show. Called with `null` when the device came back and the world draws again (a lost context that restored).
   */
  notice?: (text: string | null) => void;
  /**
   * Called once acgl2's own `webglcontextrestored` handling has finished (the creature views are open again, or the instance is dead and they refuse). main.ts redraws the offscreen
   * creature views here: a listener of the host's on the same canvas would run before this one, while the views still refuse (`contextLost`), and blank them for good.
   */
  onRestored?: () => void;
  /** The page's worker and overlay canvas for the portal tunnel (tunnelOverlayPage.ts). Absent: the page's own while `portalWorkerOn()`, else none. */
  portalWorker?: PortalWorkerPage;
  /**
   * Where `acgl2` is set (main.ts: `debugBag`, i.e. `window.__ac`). A function, read at every use: `__ac` is REPLACED by a later
   * `exposeDebugGlobal('__ac', {...})`, so the handle is exposed again on the current bag whenever the switch is toggled.
   */
  debugBag(): Record<string, unknown>;
  roots: Acgl2Roots;
  /**
   * The sky weather (A4.5b; optional): the emitters of the sky's Setup carriers (rain, snow) are drawn by acgl2 while it draws the sky objects. Stepped every acgl2 frame
   * before `beginFrame`, released with the instance. The script player's `skyEmitterSink` is its `sink`.
   */
  skyWeather?: SkyWeatherEmitters;
  /** The world emitters (A4.4c; optional): the three.js particle systems of statics, scenery, server objects and the player are DRAWN by acgl2 on every frame it draws. See worldParticles.ts. */
  worldParticles?: WorldParticleAdopter;
  /** The horizon ring (M6; optional): the sectors the gfx `horizon` feature writes to the horizon record are DRAWN by acgl2 on every frame it draws. See horizonAdopter.ts. */
  horizon?: HorizonAdopter;
  /** The world markers (M6; optional): the quest glyphs, pin and Nav beams with their pools and labels, and Patrol's rings and ribbon are DRAWN by acgl2 after its alpha pass. See markerAdopter.ts. */
  markers?: MarkerAdopter;
  /** The elemental weapon lights (E7; optional): the wielded items and missiles in flight whose UiEffects name an element carry a light acgl2 casts on the ground and into the cells, while the `lights` effect is on. See weaponGlow.ts. */
  weaponGlow?: WeaponGlowAdopter;
  /** The hover highlight (optional): the object under the pointer, marked in acgl2 (hoverHighlightAdopter.ts). Needs the object feed. */
  hoverHighlight?: HoverHighlightAdopter;
  /** The sky gradient sphere (M6; optional): drawn by acgl2 under the retail sky objects while it draws those. See skyGradientAdopter.ts. */
  skyGradient?: SkyGradientAdopter;
  /** The cloud detail (M6; optional): the `clouds` Enhanced layer, drawn by acgl2 on the cloud layers of the sky objects. See skyCloudAdopter.ts. */
  skyClouds?: SkyCloudAdopter;
  /** The sky detail (M6; optional): the `skydetail` Enhanced layer (the dome's B-spline sampling and dither, the baked moon and sun discs, the 1.5x moon scale), drawn by acgl2 on the sky objects. See skyDetailAdopter.ts. */
  skyDetail?: SkyDetailAdopter;
  /** The Veil (M6; optional): the `sky` Enhanced layer (the night sky), drawn by acgl2 at the retail star dome's place. See skyVeilAdopter.ts. */
  skyVeil?: SkyVeilAdopter;
  sources: Omit<FrameInputSources, 'camera'>;
  hub: Acgl2FeedHub;
  /** The client dats acgl2 reads its world from (the same ones three's world uses), or null while they are not available. Called once, at first build. */
  dats(): Acgl2Dats | null;
  /**
   * Whether acgl2 draws the landscape frame (outdoors, landscape shown, no indoor view). With `cells` (and an instance that takes the cell feed) acgl2 draws EVERY frame instead:
   * outdoors, the indoor view and a dungeon. A frame it cannot draw is a clear.
   */
  outdoors(): boolean;
  /**
   * The env-cell feed (M2): `hub` is attached to the instance, `sources` are the host's own visibility rules (read after they ran, inside the draw), and
   * `viewerLight` is the viewer light.
   */
  cells?: {
    hub: Acgl2CellFeedHub;
    sources: CellFrameSources;
    /**
     * The viewer light this frame: fills `out` [x, y, z, r, g, b, intensity, falloff] (world position, colour 0..1, the DAT-style falloff: the range is 1.5 times it)
     * and returns whether it is on. Absent: acgl2 draws the cells without the viewer light.
     */
    viewerLight?(out: Float64Array): boolean;
  };
  /**
   * The server-object feed (A3.3): `feed` is attached to the instance's `serverObjects` and updated every frame BEFORE acgl2's `beginFrame` (after the cell feed).
   * Absent: acgl2 draws no server object, and no dynamic band is reserved.
   */
  objects?: {
    feed: Acgl2ObjectFeed;
  };
  /** Default-animation statics (A4.3): true builds acgl2 with `animatedStatics` and steps the held statics every frame. Absent: no looping static is drawn. */
  statics?: boolean;
  /** The overlay hook, called once per frame after the alpha pass with acgl2's target current (the world-space overlays three drew move here, step 8). Absent = nothing. A throw is logged and costs the overlay for that frame only. */
  overlay?: (f: Acgl2OverlayFrame) => void;
  /** Builds the Acgl2 (a dynamic import of @ac/acgl2 in main.ts, so a deployed bundle carries none of it); resolves once. */
  load(): Promise<Acgl2Factory>;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

export interface Acgl2Installation {
  readonly handle: Acgl2Handle;
  /** The CreatureMode views acgl2 draws (A4.8c.2): `open(kind)` answers null whenever the caller should keep its three.js draw. */
  readonly creatureViews: Acgl2CreatureViews;
  /** The scene views acgl2 draws (the Dungeon 3D View): `open()` answers null whenever acgl2 cannot draw one (blank view and a notice, never another draw). */
  readonly sceneViews: Acgl2SceneViews;
  /** The portal tunnel, drawn on acgl2's canvas (C9): GameUI opens it and feeds its view, main.ts draws it once per frame. */
  readonly portalTunnel: Acgl2PortalTunnel;
  /** M6: acgl2 drew the last frame to the end (set at the end of a drawn frame, cleared by a clear frame, a failure and the switch). The find answers from acgl2's data only while it is true. */
  drewFrame(): boolean;
  /** C0w: the portal tunnel's world-ready source (worldReady.ts): readiness is null whenever acgl2 is not drawing. */
  readonly worldReady: WorldReadySource;
  /** Feeds the destination to acgl2 while the tunnel covers the world (coverLoad.ts): main.ts steps it once per frame. */
  readonly coverLoad: CoverLoad;
  /** The switch: true builds acgl2 on first use and starts drawing; false removes the hook (a blank world). Returns whether it is on afterwards. */
  setEnabled(on: boolean): boolean;
  /** Debug report (`acDebug.acgl2Info()`). */
  info(): Acgl2Info;
  dispose(): void;
}

export interface Acgl2Info {
  /** Covered loading's books (coverLoad.ts). */
  coverLoad: CoverLoad['readings'] & { pacing: boolean; budgetMs: number };
  enabled: boolean;
  wanted: boolean;
  moduleLoaded: boolean;
  built: boolean;
  /** The link queue is still bringing the base programs: every world frame is a clear. */
  building: boolean;
  healthOk: boolean | null;
  /** Why acgl2 is unusable or was switched off, or null. */
  failure: string | null;
  worldFeed: 'none' | 'attached';
  /** The env-cell feed: attached to acgl2 (cells draw there, in every view) or not (no cell is drawn). */
  cellFeed: 'none' | 'attached';
  /** The server-object feed: attached to acgl2's object layer (drawn objects move off three) or not. */
  objectFeed: 'none' | 'attached';
  /** The feed's books (zeros while detached). */
  objects: ObjectFeedCounts | null;
  /** True between `webglcontextlost` and a successful restore: every frame is a clear meanwhile. */
  contextLost: boolean;
  feed: Acgl2FeedHub['counts'];
  /** The world model's own counts (blocks it holds, parts it has placed), null while not built or without the report. */
  world: { liveBlocks: number; partLimit: number } | null;
  /** The model library's books (bindings whose texture did not fit are `degradedBindings`), null while not built or without the report. */
  models: (Acgl2ModelStats & { degraded: Array<{ surfaceId: number; textureId: number; clamp: boolean }> }) | null;
  /** The texture arrays' buckets and byte budget, null while not built or without the report. */
  textureArrays: Acgl2TextureSummary | null;
  /** The scene views' (Dungeon 3D) marker-pass books of their last draw, one entry per open view. */
  sceneViews: Array<{ meshes: number; items: number; draws: number; skipped: number; meshUploads: number }>;
  /** The marker pass's books (meshes, textures, items and draws of the last frame, skipped) and the items the adopter queued for it; null before the pass exists. */
  markers?: { meshes: number; textures: number; items: number; draws: number; skipped: number; queued: number } | null;
  /** The `foliage` effect (alpha-to-coverage clip draws and coverage alpha mips): its books, null while not built or without the report. */
  foliage?: { a2cLists: number; noSamples: number; probes: number; lastSamples: number; coverageMips: boolean; cutoutLayers: number; coverageQueued: number; coverageBuilt: number; coverageFlipped: number; coverageTooBig: number } | null;
  /** The Enhanced water: drawing now, the reason it was turned off for good (a link failure or a throw; null while healthy) and the field's counters; null before acgl2 is built or when the core has no water. */
  water?: {
    drawing: boolean; failure: string | null; stats: Readonly<Record<string, number>> | null;
    /** Level 2 (E12): the level 2 program draws, why it was turned off, and the sky probe (ready, its schedule counters, its size in texels); absent on an older core. */
    level2?: { drawing: boolean; failure: string | null; probe: { ready: boolean; size: number; faces: number; cycles: number; restarts: number } | null };
  } | null;
  /** The Enhanced passive grass: drawing now, the lattice points submitted and the draw calls of the last frame, the terrain window's repacks, and why it was turned off (null: it was not); null on a core without grass. Built on request only. */
  grass?: { drawing: boolean; instances: number; draws: number; rebuilds: number; failure: string | null; recv?: boolean; style?: number; samples?: number; edge?: string; groundCells?: number | null; loadedCells?: number | null; groundArmed?: boolean | null } | null;
  /** The falling rain drops: drops and draw calls of the last frame, the rain sheet's opacity they follow, whether they stand in for the sheets, and why they were turned off; null on a core without them. Built on request only. */
  rain?: { drops: number; draws: number; amount: number; replacing: boolean; failure: string | null } | null;
  /** The env cells' counters and the looping statics' (C3-an census), null while not built or without the report. */
  cells?: Acgl2CellStats | null;
  /** The last cell frame: its mode (0 outdoors, 1 indoor view, 2 dungeon), how many cells drew, how many were in the light pool, and the static lights pooled (the bake's input). Null while not built. */
  cellFrame?: { mode: number; drawn: number; pool: number; staticLights: number; bakes: number; rebakes: number } | null;
  statics?: Acgl2StaticStats | null;
  /** The Setup lights of server objects (C1b-3f-4 census): objects that carry lights now, and the lights they put in the pool last frame. Null before acgl2 is built. */
  lights?: { litObjects: number; objectStatic: number; objectDynamic: number; dynamicLights: number } | null;
}

/** The slice of `CellLoaderStats` the census reads. */
export interface Acgl2CellStats { cells: number; stabs: number; animatedHeld: number; animatedRest: number; animatedSeen: number; animatedSkipped: number; scriptedSkipped: number; refused: number; noData: number }
/** The slice of `StaticAnimationStats` the census reads. */
export interface Acgl2StaticStats { held: number; heldCells: number; stepped: number; paced: number; resets: number; refused: number; noAnimation: number; needsHost: number; ramped?: number }

export interface Acgl2ModelStats { meshes: number; chains: number; objects: number; idleObjects: number; bindings: number; degradedBindings: number; pressure: boolean }
export interface Acgl2TextureSummary { budgetBytes: number; heldBytes: number; buckets: ReadonlyArray<{ w: number; h: number; wrap: string; live: number; capacity: number; maxLayers: number }> }

/** The methods acgl2 must have for the host to feed it (checked by shape, since the instance is built from a dynamic import). */
const FEED_METHODS = ['attachDats', 'loadBlock', 'unloadBlock', 'setObjectsLoaded'] as const;

/** The cell-model methods as a feed, or null when the instance lacks any of them (three then keeps drawing every cell). */
export function cellFeedOf(a: Acgl2Instance): Acgl2CellFeed | null {
  if (typeof a.loadCell !== 'function' || typeof a.unloadCell !== 'function' || typeof a.setCellFrame !== 'function') return null;
  return { loadCell: (id) => a.loadCell!(id), unloadCell: (id) => a.unloadCell!(id), setCellFrame: (f) => a.setCellFrame!(f) };
}

/** The world-model methods as a feed, or null when the instance lacks any of them (the host then keeps three drawing the world). */
export function feedOf(a: Acgl2Instance): Acgl2WorldFeed | null {
  const missing = FEED_METHODS.filter((m) => typeof (a as unknown as Record<string, unknown>)[m] !== 'function');
  if (missing.length > 0) return null;
  return {
    loadBlock: (id, withObjects) => a.loadBlock(id, withObjects),
    setObjectsLoaded: (id, on) => a.setObjectsLoaded(id, on),
    unloadBlock: (id) => a.unloadBlock(id),
  };
}


/**
 * Wire acgl2 into the page: the only drawer of the world frame (three.js renders nothing in it). Main.ts installs it in every build and the install turns it on at once; the module
 * is imported on that first enable. The knobs and `acDebug` stay diagnostics-only.
 *
 * Failure policy: there is no three.js fallback. An unhealthy Acgl2 (self-check, device limits, link failure), a module that does not load, missing dats, a throw while drawing
 * (a phase of the frame or anything else in the hook) and a context that does not restore are each logged once, the install fails (sticky), the world draw hook stays so every frame
 * after is a clear, and the player gets the notice (`notice`). The failed frame is not redrawn by three. What acgl2 cannot draw on a frame is absent from it. The handle never lies:
 * `enabled` is true only while acgl2 is actually drawing.
 */
export function installAcgl2(deps: Acgl2InstallDeps): Acgl2Installation {
  const { host, hub } = deps;
  const now = deps.now ?? (() => performance.now());
  const log = deps.log ?? ((msg: string, err?: unknown) => { console.warn(msg, err ?? ''); });
  const handle = createAcgl2Handle(deps.search);
  const expose = (): void => { deps.debugBag()[ACGL2_HANDLE_KEY] = handle; };
  expose();

  // The frame clock a scrolling texture (a TextureVelocity part) runs on, wrapped so it keeps float32 precision; a host source of its own wins.
  const inputs = new FrameInputBuilder({ timeSec: () => (now() / 1000) % SCROLL_CLOCK_PERIOD_S, farScenery: () => farSceneryInput(handle.knobs.farScenery, deps.sources.farSceneryRow?.() === true), rain: () => rainInput(handle.knobs.rain, deps.sources.rainDrops?.() === true), grass: (t) => grassHost.input(handle.knobs.grass, t, handle.knobs.grassStyle, handle.knobs.grassShadow, handle.knobs.grassGround ?? null, handle.knobs.grassBand ?? null, handle.knobs.grassRadius ?? null), particleRecords: gpuParticlesOn, ...deps.sources, farLodScheme: () => deps.sources.farLodScheme?.() ?? 'retail', camera: host.cameraRecord });
  /** The host says the player is in a dungeon: the predicate the cell feed takes its mode 2 from (`CellFrameSources.dungeon.active`). Read from the host, not from the last cell frame, so a frame whose cell frame was not taken, or that acgl2 cannot draw, clears the same way (the scene background: nothing outdoors draws in a dungeon). */
  const inDungeon = (): boolean => deps.cells !== undefined && deps.cells.sources.dungeon.active();
  const linkQueue = deps.linkQueueOn ?? linkQueueOn;
  let factory: Acgl2Factory | null = null;
  let loading = false;
  let instance: Acgl2Instance | null = null;
  /** The instance's base programs have linked (always, once built, without the link queue): until then no world frame is drawn and the tunnel is held, but it is drawn. */
  const coreUp = (): boolean => instance !== null && instance.coreReady !== false;
  /** A build is waiting for the context to have no link in flight (the constructor asks the context things). */
  let waitingQuiet = false;
  /** A restored context's programs are linking: the notice stays until they have. */
  let restoring = false;
  /** The marker pass's own books (its `stats`, when the core has it) and what the adopter queued last frame (diagnostics: `acDebug.acgl2Info().markers`). */
  const markerReading = (): Acgl2Info['markers'] => {
    const st = (instance?.markers as unknown as { stats?: { meshes: number; textures: number; items: number; draws: number; skipped: number } } | null | undefined)?.stats;
    return st ? { ...st, queued: deps.markers?.items ?? 0 } : null;
  };
  let wanted = false;
  let failure: string | null = null;
  let feedState: Acgl2Info['worldFeed'] = 'none';
  let cellState: Acgl2Info['cellFeed'] = 'none';
  let objectState: Acgl2Info['objectFeed'] = 'none';
  let objectFrameNo = 0;
  const staticsClock = new Float64Array(1);
  let cellFrameNo = 0;
  const viewerOut = new Float64Array(8);
  let disposed = false;
  let contextLost = false;
  let lastFocus = -1;
  const views = new CreatureViewsHost({
    instance: () => (coreUp() ? instance : null) as unknown as ReturnType<CreatureViewHostDeps['instance']>, // the real `Acgl2.particles` is both the world's adoption slice and the views' emitter slice
    wanted: () => wanted,
    contextLost: () => contextLost,
    log,
  });
  const sceneViews = new SceneViewsHost({
    instance: () => (coreUp() ? instance : null) as unknown as { readonly viewports?: SceneViewportSetLike | null; invalidateGlState(): void } | null, // the real `Acgl2` satisfies both views' slices of its viewport set
    wanted: () => wanted,
    contextLost: () => contextLost,
    log,
  });

  const bufferSize = { width: 0, height: 0 }; // reused: the tunnel asks every frame
  const doorPicture = (): void => { (deps.links ?? doorLinks).arrived(); };
  const mainTunnel = new PortalTunnelHost({
    onPicture: doorPicture,
    instance: () => instance,
    wanted: () => wanted,
    contextLost: () => contextLost,
    drawingBufferSize: () => {
      const r = host.renderer;
      if (!r) return null;
      const c = r.domElement; // the drawing buffer's size is the canvas's width and height attributes
      bufferSize.width = c.width; bufferSize.height = c.height;
      return bufferSize;
    },
    log,
  });
  // `portalWorkerOn()` (on by default in DreamWeave): the same tunnel, drawn from a worker on an overlay canvas once the worker has a frame up (tunnelOverlay.ts). Off: none of it exists.
  const page = deps.portalWorker ?? (portalWorkerOn() ? pagePortalWorker() : null);
  const overlay: PortalTunnelOverlay | null = page === null ? null : new PortalTunnelOverlay({
    ...page,
    main: mainTunnel,
    onPicture: doorPicture,
    drawingBufferSize: () => {
      const c = host.renderer?.domElement;
      return c ? { width: c.width, height: c.height } : null;
    },
    cssSize: () => {
      const s = (host.renderer?.domElement as { style?: { width?: string; height?: string } } | undefined)?.style;
      return { width: s?.width || '100%', height: s?.height || '100%' };
    },
    antialias: () => contextAntialias(),
    wanted: () => wanted,
    // The settings the world's frame reads (FrameInputBuilder), so the worker's picture is the main thread's.
    settings: () => {
      const s = deps.sources;
      return {
        textures: {
          filterSpace: acgl2FilterSpace(deps.search), anisotropy: s.anisotropy(), mipFilter: s.mipFilter?.() ?? 'linear', mipBias: s.mipBias?.() ?? 0,
          environmentTextureShift: s.environmentTextureShift?.() ?? 0, fullMipChain: (s.mipChain ?? sharedMipChain).full,
        },
        highRes: s.environmentHighRes?.() ?? null,
      };
    },
    portal: () => (feedState === 'attached' ? deps.dats()?.portal ?? null : null),
    log,
  });
  const tunnel = overlay ?? mainTunnel;

  const focusBlock = { bx: 0, by: 0 };
  /** The block "nearest" is measured from: one source for the draw hook and the pacer, so the build order does not flip between them. */
  const readFocus = (): { bx: number; by: number } => {
    if (deps.coverFocus && (deps.coverLoadOn ?? coverLoadOn)()) deps.coverFocus(focusBlock);
    else { const e = host.cameraRecord.pos; focusBlock.bx = Math.floor(e[0] / 192) & 0xff; focusBlock.by = Math.floor(e[2] / 192) & 0xff; }
    return focusBlock;
  };
  const coverSettle = (): void => { const r = worldReady.readiness(); if (r && r.uploadDebt > 0) worldReady.settle(); };
  const coverLoad = new CoverLoad({
    hub,
    target: () => (instance && handle.enabled && feedState === 'attached' && instance.stepBuild ? (instance as unknown as CoverLoadTarget) : null),
    cells: () => (cellState === 'attached' && deps.cells ? { hub: deps.cells.hub, sources: deps.cells.sources } : null),
    focus: readFocus,
    settle: coverSettle,
    clock: now,
    onError: (where, err) => log(`[acgl2] covered load ${where} failed`, err),
  }, deps.coverLoadOn);
  const worldReady: WorldReadySource = {
    // A build still waiting for the context reports "building", never null: null releases the tunnel.
    readiness: () => {
      if (!handle.enabled) return waitingQuiet && wanted && !contextLost ? BUILDING : null;
      return instance && !contextLost ? instance.readiness?.() ?? null : null;
    },
    get holdsForPrograms() { return linkQueue(); },
    coreBuilding: () => !contextLost && (waitingQuiet ? wanted : handle.enabled && instance !== null && !coreUp()),
    programReadyAt: () => instance?.programReadyAt ?? {},
    prepare: () => {
      const a = instance;
      if (!linkQueue() || !a || !handle.enabled || contextLost || !a.prepare) return false;
      try {
        const effects = deps.gfxEffects?.();
        if (effects) { a.invalidateGlState(); a.prepare(programPlan(effects, handle.knobs, deps.sources.farSceneryRow?.() === true, deps.sources.rainDrops?.() === true)); }
      } catch (err) { log('[acgl2] starting the programs ahead threw', err); }
      return true;
    },
    settle: () => {
      const a = instance;
      if (!a || !handle.enabled || contextLost || !a.settleUploads) return;
      try { a.invalidateGlState(); a.settleUploads(); } catch (err) { log('[acgl2] settleUploads threw', err); }
    },
    owed: () => coverLoad.owed(),
  };

  // The cell feed goes away: the instance forgets its last cell frame and viewer light (it would draw them again if it were ever asked to), and the hub stops feeding.
  const detachCells = (): void => {
    try { instance?.clearCellFrame?.(); } catch (err) { log('[acgl2] clearCellFrame threw', err); }
    deps.cells?.hub.detach();
    cellState = 'none';
  };
  // The object feed goes away: its books are dropped without calling the dead (or switched-off) instance.
  const detachObjects = (): void => {
    deps.objects?.feed.detach();
    objectState = 'none';
  };
  /** The sky gradient adopter took the gradient last frame (so a frame that does not take it must call `frame(null)` once to release it). */
  let gradAdopted = false;
  /** The cloud adopter took the detail last frame (same release contract). */
  let cloudsAdopted = false;
  /** The sky detail adopter took the detail last frame (same release contract). */
  let detailAdopted = false;
  /** The Veil adopter took the Veil last frame (same release contract). */
  let veilAdopted = false;
  const camArr: number[] = [0, 0, 0];
  /** M6: acgl2 drew the last frame to the end (see `Acgl2Installation.drewFrame`). */
  let drewLastFrame = false;
  /** Drop acgl2's copies of everything the adopters mirror (a frame acgl2 does not draw, a failure, the switch off). The next drawn frame adopts them again. */
  const releaseAdopters = (): void => {
    deps.worldParticles?.release();
    deps.horizon?.release();
    deps.markers?.release();
    deps.weaponGlow?.release();
    deps.hoverHighlight?.release();
    deps.skyGradient?.release();
    deps.skyClouds?.release();
    deps.skyDetail?.release();
    deps.skyVeil?.release();
    gradAdopted = cloudsAdopted = detailAdopted = veilAdopted = false;
  };
  /**
   * The programs made at the front door (acgl2 `ProgramBank`): after the first world frame whatever the instance has not claimed was a wrong guess and is deleted.
   * `prepare` first claims the feature programs of the settings in force, so one the first frame happens not to draw (water out of sight) is kept.
   */
  let bankSwept = false;
  const sweepBank = (claim: boolean): void => {
    bankSwept = true;
    const gl = host.renderer?.getContext?.() as WebGL2RenderingContext | undefined;
    const bank = gl ? peekProgramBank(gl) : null;
    if (bank === null) return;
    try {
      if (claim) worldReady.prepare?.();
      bank.dispose();
    } catch (err) { log('[acgl2] dropping the unused early programs threw', err); }
  };
  const fail = (reason: string, err?: unknown): void => {
    drewLastFrame = false;
    if (!bankSwept) sweepBank(false);
    deps.skyWeather?.release();
    releaseAdopters();
    if (failure === null) log(`[acgl2] failed, every frame is now a clear (three.js draws nothing): ${reason}`, err);
    failure ??= reason;
    // No three.js fallback: a failure leaves a blank world and a notice.
    deps.notice?.(ACGL2_FAILURE_NOTICE);
    wanted = false;
    handle.enabled = false;
    handle.frameMs = 0;
    copyStats(handle.stats, ZERO_STATS);
    if (!disposed) host.worldDrawHook = hook; // the hook stays: every frame after a failure is a clear
    releaseShadowTakeover();
    // A failed instance must not keep receiving the feed or holding GPU memory ('failure' is sticky: it is never retried).
    hub.detach();
    coverLoad.stop(); // nothing queued for a dead instance
    detachCells();
    detachObjects();
    views.closeAll(false); // their viewports die with the instance
    sceneViews.closeAll(false);
    tunnel.forget(); // ... and so does the tunnel's
    const dead = instance;
    instance = null;
    feedState = 'none';
    if (dead) { try { dead.dispose(); } catch { /* tearing down */ } }
  };

  const build = (): boolean => {
    if (failure !== null) return false;
    if (instance) return true;
    if (!factory) return false;
    const renderer = host.renderer;
    if (!renderer) { fail('no WebGL renderer'); return false; }
    const queued = linkQueue();
    const queue = queued ? peekLinkQueue(renderer.getContext() as WebGL2RenderingContext) : null;
    if (queue !== null && queue.inFlight) { // the constructor asks the context things: wait for the link that is on its way
      if (!waitingQuiet) { waitingQuiet = true; queue.whenQuiet(() => { waitingQuiet = false; if (wanted && !disposed) setEnabled(true); }); }
      return false;
    }
    let a: Acgl2Instance;
    const budget = acgl2TextureBudgetBytes(deps.search);
    const texBudget = budget === undefined ? {} : { maxTotalBytes: budget };
    try {
      a = factory({
        gl: renderer.getContext() as WebGL2RenderingContext, textures: { filterSpace: acgl2FilterSpace(deps.search), ...texBudget },
        ...(deps.objects ? { dynamicParts: ACGL2_DYNAMIC_PARTS } : {}),
        animatedStatics: deps.statics === true,
        ...gpuParticlesInit(),
        executor: acgl2ExecFromSearch(deps.search),
        look: initGradeLook(deps.gfxEffects?.()),
        oneCopy: (deps.oneCopyOn ?? oneCopyOn)(),
        ...(queued ? { linkQueue: true } : {}),
      });
    } catch (err) {
      fail(`construction threw: ${err instanceof Error ? err.message : String(err)}`, err);
      return false;
    }
    if (!a.health.ok) { fail(`unhealthy: ${a.health.reason ?? 'unknown'}`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    // Without the link queue (or with parallel compile): a blocking link wait, once, at first enable, so the first frame is ready and a failed link is known before it.
    // With it the links are on their way and `coreSettled` takes their answer.
    const later = a.linksAsync === true;
    if (!later) {
      const linkFail = a.finishPrograms();
      if (linkFail || !a.health.ok) { fail(`program link failed: ${linkFail ?? a.health.reason ?? 'unknown'}`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    }
    const feed = feedOf(a);
    if (!feed) { fail(`the acgl2 instance has no world feed (needs ${FEED_METHODS.join(', ')})`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    const dats = deps.dats();
    if (!dats) { fail('the client dats are not available'); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    try {
      a.attachDats(dats);
    } catch (err) {
      fail(`attachDats threw: ${err instanceof Error ? err.message : String(err)}`, err);
      try { a.dispose(); } catch { /* nothing more to free */ }
      return false;
    }
    a.profile = true; // cullMs / submitMs for the perf tools (a debug page)
    instance = a;
    handle.forceAllObjects = () => hub.forceObjects();
    handle.worldParticles = () => deps.worldParticles?.adoptedCount ?? 0;
    handle.debugInstance = () => instance;
    handle.coverLoad = coverLoad;
    handle.gpuPass = a.gpuTimer ? makeGpuPassHandle(a.gpuTimer) : undefined;
    handle.doorwayQuery = makeDoorwayQueryHandle(a, doorwayQueryForced(deps.search, urlOverridesEnabled()));
    handle.objectFeed = () => deps.objects?.feed ?? null;
    hub.attach(feed); // replays every block loaded so far; a block that throws is reported and skipped
    feedState = 'attached';
    const cellFeed = deps.cells ? cellFeedOf(a) : null;
    if (deps.cells && cellFeed) {
      deps.cells.hub.attach(cellFeed); // the next update loads every cell the host holds then
      cellState = 'attached';
    }
    attachObjects(a);
    overlay?.prime(); // the game files are attached: the worker can have the tunnel's
    if (later) {
      a.onCoreReady?.((why) => coreSettled(a, why));
      // A view's readback refused behind a link (a paperdoll or examine picture under the tunnel) is drawn again once nothing is in flight.
      peekLinkQueue(renderer.getContext() as WebGL2RenderingContext)?.onMissedRead(() => { if (instance !== null && !disposed) redrawViews(); });
    }
    return true;
  };

  /** The link queue's answer for the base programs of `a`, after a build or a context restore. */
  const coreSettled = (a: Acgl2Instance, why: string | null): void => {
    if (instance !== a || disposed) return;
    if (why !== null) { restoring = false; fail(`program link failed: ${why}`); return; }
    if (restoring) { restoring = false; if (failure === null) deps.notice?.(null); }
    redrawViews(); // views asked for while it was linking were refused
  };

  /** Attach the object feed to the instance's object layer (null when it has none: no server object is drawn). Safe to call again. */
  const attachObjects = (a: Acgl2Instance): void => {
    if (!deps.objects || objectState === 'attached') return;
    const layer = a.serverObjects;
    if (!layer) return;
    deps.objects.feed.attach(layer, a.appearance ?? null);
    objectState = 'attached';
  };

  /** Whether acgl2 draws the frame now (the hook's own test, minus the per-frame focus work): what the shadow takeover must agree with. */
  const drawsFrame = (): boolean =>
    handle.enabled && coreUp() && !contextLost && feedState === 'attached' && (cellState === 'attached' || deps.outdoors());

  // The M6 sun shadow takeover (`knobs.shadow`): while acgl2 draws the frame AND its own shadow, the host fits the near cascade into the shadow record (shadowHost.ts; the record's `takeover` is
  // this predicate). acgl2 owns the map and the casters (`Acgl2.drawShadowCasters`): there is no three map, target or pass.
  const takeoverNow = (): boolean => shadowWanted(handle.knobs) && drawsFrame() && instance !== null && instance.drawShadowCasters !== undefined && instance.setShadowReceiver !== undefined;
  const claimShadowTakeover = (): void => { shadowRecord.takeover = takeoverNow; };
  const releaseShadowTakeover = (): void => {
    if (shadowRecord.takeover === takeoverNow) shadowRecord.takeover = null;
  };

  // M6 sun shadow (`knobs.shadow`): the fit of this frame (the shadow record, valid only when the host fitted) is drawn and set as the receiver, in the frame's shadow step after `beginFrame`.
  const shSun = [0, 1, 0];
  const shRecv = { map: shadowRecord.map, sun: shSun, strength: 0, offset: 0, bias: 0, soft: 0, slope: 0 };
  let shIdle = 0; // frames since the shadow last drew: the map is held for a while after the shadows turn off (a flip back is free), then freed
  const shadowStep = (a: Acgl2Instance): void => {
    const rec = shadowRecord;
    if (!shadowWanted(handle.knobs) || !a.drawShadowCasters || !a.setShadowReceiver || !rec.valid || !drawsFrame()) {
      if (++shIdle === SHADOW_IDLE_FRAMES) a.releaseShadowMap?.();
      return;
    }
    shIdle = 0;
    const drew = a.drawShadowCasters(rec.size, rec.map, rec.wholeObjects, rec.charAnchored);
    rec.sizeCap = a.shadowMapCap ?? 0; // a fallback side (GPU limit / framebuffer): the host fits for it from the next frame
    if (drew < 0) return; // nothing was cleared or drawn: no receiver, the frame is the knob-off frame
    shSun[0] = rec.sx; shSun[1] = rec.sy; shSun[2] = rec.sz;
    shRecv.strength = rec.strength; shRecv.offset = rec.offset; shRecv.bias = rec.bias;
    shRecv.soft = rec.soft; shRecv.slope = rec.slope;
    a.setShadowReceiver(shRecv);
    rec.drawn = true;
  };

  /**
   * The world draw hook. Whatever throws inside a frame, the frame is never left to escape into the render loop (it would throw again on every frame with no notice): an error that
   * is not an `Acgl2FrameError` (a throw from a cell hub update, the viewer light, a root list, `invalidateGlState`, a clear) fails the install like one, once: blank world and the notice.
   */
  function hook(world: WorldCanvas, background: FrameBackground | null): void {
    try {
      hookBody(world, background);
    } catch (err) {
      // After the first failure every frame is a clear: a clear that keeps throwing must not rebuild the notice plate each frame, so only the first failure is reported.
      if (failure === null) fail(`hook threw: ${err instanceof Error ? err.message : String(err)}`, err);
    }
  }

  function hookBody(world: WorldCanvas, background: FrameBackground | null): void {
    const a = instance;
    drewLastFrame = false; // set again below only when this frame is drawn to the end
    hub.sync(); // C3-tr: the landblocks the terrain streamer loaded or unloaded since the last frame, into the hub (and on to acgl2's world once it is attached)
    shadowRecord.drawn = false; // set again by shadowStep when acgl2 clears and draws its casters this frame; read between frames
    // A frame acgl2 cannot draw is a clear: acgl2 is off, not built or still linking its programs, the context is lost, or the view has no feed (indoors without the cell feed).
    if (!handle.enabled || !a || contextLost || !coreUp() || !(cellState === 'attached' || deps.outdoors())) {
      handle.frameMs = 0;
      copyStats(handle.stats, ZERO_STATS);
      releaseAdopters(); // acgl2 draws nothing this frame: its copies go, and the next drawn frame adopts again
      // Nothing acgl2 can draw this frame (not built, a lost context, a view without a feed): a clear.
      try {
        drawAcgl2Frame({ world, background, acgl2: null, sky: false, dungeon: inDungeon(), input: (srgb, sky) => inputs.build(srgb, sky), now, fog: deps.sources.fog });
        noteAcgl2Frame();
      } catch (err) {
        // A lost device ignores GL calls and is restored (or fails) on its own event; any other throw from the clear is the install failing, once.
        if (contextLost) log('[acgl2] clear frame threw', err);
        else if (failure === null) fail(`clear threw: ${err instanceof Error ? err.message : String(err)}`, err);
      }
      return;
    }
    // When the world is full acgl2 keeps the blocks nearest this one: the player's (`readFocus`).
    if (a.setFocus) {
      const f = readFocus();
      const id = ((f.bx << 24) | (f.by << 16) | 0xffff) >>> 0;
      if (id !== lastFocus) { lastFocus = id; try { a.setFocus(id); } catch (err) { log('[acgl2] setFocus threw', err); } }
    }
    // The cell frame: the host's visibility rules have run (this is inside the draw); acgl2 gets the snapshot.
    const feedT = recorderMarks.begin(); // `/perfview record`: the cell and object feed
    if (cellState === 'attached' && deps.cells) {
      deps.cells.hub.update(deps.cells.sources, inputs.cameraArrays(), ++cellFrameNo);
      if (a.setViewerLight && deps.cells.viewerLight) {
        const on = deps.cells.viewerLight(viewerOut), v = viewerOut;
        a.setViewerLight(on, v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7]);
      }
    }
    // The server objects: posed into acgl2 now (before beginFrame). Only with the world fed (an object acgl2 drew with no world loaded is filed nowhere), and a throw in the feed
    // itself takes every object back out of acgl2: they are absent this frame.
    a.setWideParts?.(handle.knobs.objects.feedFx !== false); // M6: read every frame like listFix, so the A/B arm flips it live; before the object update so a part posed this frame is filed under the right mode
    a.setListFix?.(handle.knobs.objects.listFix !== false); // H12: read every frame, so the A/B arm can flip it live; independent of the object feed (static landscape parts only)
    a.setCellBounds?.(cellBoundsOn()); // read every frame: acDebug.setCellBounds flips it live
    if (objectState === 'attached' && deps.objects && feedState === 'attached') {
      a.setDynFeed?.(handle.knobs.objects.dynFeed ?? 0); // H4: read every frame, so the A/B arm can flip it live
      try { deps.objects.feed.update(++objectFrameNo, handle.knobs.objects); } catch (err) {
        log('[acgl2] object feed update threw', err);
        try { deps.objects.feed.release(); } catch { /* the feed forgets its books regardless */ }
      }
      // The weapon lights ride the objects the feed just posed: the held copies it holds now, the missiles it built. With the `lights` effect off the adopter gives acgl2 nothing.
      if (deps.weaponGlow) {
        try { deps.weaponGlow.frame(a.serverObjects?.setGlow ? (a.serverObjects as WeaponGlowTarget) : null, deps.objects.feed, objectFrameNo); } catch (err) {
          log('[acgl2] weapon glow threw', err);
          try { deps.weaponGlow.release(); } catch { /* the adopter forgets its books regardless */ }
        }
      }
      // The hover highlight rides the same posed objects; the adopter calls acgl2 only when the handles or the look changed.
      if (deps.hoverHighlight) {
        try { deps.hoverHighlight.frame(a, deps.objects.feed); } catch (err) {
          log('[acgl2] hover highlight threw', err);
          try { deps.hoverHighlight.release(); } catch { /* the adopter forgets its books regardless */ }
        }
      }
    } else { deps.weaponGlow?.release(); deps.hoverHighlight?.release(); } // no object feed this frame: no held copy to light, and the ones it lit are gone
    recorderMarks.end(REC_MARK.renderFeed, feedT);
    // The looping statics: stepped before beginFrame by retail's own gate (drawn or not).
    const held = deps.statics === true && feedState === 'attached' ? a.statics : null;
    if (held && (a.updateStaticsFrom || a.updateStatics)) {
      // A throw leaves the band at its last pose, and acgl2 still draws every held object from it.
      try {
        staticsClock[0] = now() * 0.001; // a typed-array slot, not an argument: a double passed to a call V8 did not inline is boxed (16 B a frame)
        if (a.updateStaticsFrom) a.updateStaticsFrom(staticsClock, 0); else a.updateStatics!(staticsClock[0]);
      } catch (err) { log('[acgl2] updateStatics threw', err); }
    }
    // The world emitters: three stepped its systems already (the frame loop); acgl2 draws them from here on.
    if (deps.worldParticles) {
      try { deps.worldParticles.frame(a.particles ?? null); } catch (err) {
        log('[acgl2] world particles threw', err);
        try { deps.worldParticles.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    // The horizon ring: the gfx horizon hook already ran (the record's `shown` is this frame's); acgl2 draws the sectors in `drawOpaque`.
    if (deps.horizon) {
      try { deps.horizon.frame(a.horizon ?? null); } catch (err) {
        log('[acgl2] horizon ring threw', err);
        try { deps.horizon.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    // The world markers: the overlays wrote their items into the marker record already (the frame loop); the adopter copies the record into acgl2, which draws it after its alpha pass.
    if (deps.markers) {
      try { deps.markers.frame(a.markers ?? null); } catch (err) {
        log('[acgl2] world markers threw', err);
        try { deps.markers.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    // The sky objects are acgl2's. A layer acgl2 cannot draw (the instance lacks its detail, or the adopter refuses what it cannot mirror) is absent; the sky objects stay.
    const skyOn = deps.roots.skyPresent();
    const cloudTarget = deps.skyClouds !== undefined && skyOn && a.sky?.cloud != null ? a.sky.cloud : null;
    if (deps.skyClouds && (cloudsAdopted || cloudTarget !== null)) {
      try { cloudsAdopted = deps.skyClouds.frame(cloudTarget) === 'taken'; } catch (err) {
        log('[acgl2] sky cloud detail threw', err);
        cloudsAdopted = false;
        try { deps.skyClouds.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    const veilTarget = deps.skyVeil !== undefined && skyOn && a.sky?.veil != null ? a.sky.veil : null;
    if (deps.skyVeil && (veilAdopted || veilTarget !== null)) {
      try { veilAdopted = deps.skyVeil.frame(veilTarget) === 'taken'; } catch (err) {
        log('[acgl2] sky veil threw', err);
        veilAdopted = false;
        try { deps.skyVeil.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    const detailTarget = deps.skyDetail !== undefined && skyOn && a.sky?.detail != null && typeof a.sky.setDisc === 'function' ? (a.sky as SkyDetailTarget) : null;
    if (deps.skyDetail && (detailAdopted || detailTarget !== null)) {
      try { detailAdopted = deps.skyDetail.frame(detailTarget) === 'taken'; } catch (err) {
        log('[acgl2] sky detail threw', err);
        detailAdopted = false;
        try { deps.skyDetail.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    // The gradient under the sky objects: acgl2's whenever it draws the objects above it.
    if (deps.skyGradient && (gradAdopted || skyOn)) {
      try { gradAdopted = deps.skyGradient.frame(skyOn ? a.skyGradient ?? null : null) === 'taken'; } catch (err) {
        log('[acgl2] sky gradient threw', err);
        gradAdopted = false;
        try { deps.skyGradient.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    if (deps.skyWeather) {
      try { const cp = host.cameraRecord.pos; camArr[0] = cp[0]; camArr[1] = cp[1]; camArr[2] = cp[2]; deps.skyWeather.frame(a as unknown as SkyWeatherTarget, camArr, now(), skyOn); } catch (err) { log('[acgl2] sky weather threw', err); }
    }
    try {
      if (a.post) { a.post.debug = handle.knobs.post; const gr = deps.sources.grade ?? sharedGrade; a.post.grade = gr.on; a.post.gradeParams = gr.on && gr.vivid ? gr.params : null; a.post.godRays = deps.sources.godRays ?? sharedGodRays; }
      const res = drawAcgl2Frame({
        world, background, acgl2: a, sky: skyOn, post: a.post ?? null,
        dungeon: inDungeon(),
        input: (srgb, sky) => inputs.build(srgb, sky), now,
        stopAfter: handle.knobs.stopAfter, gpuProbe: handle.knobs.gpuProbe,
        overlay: deps.overlay, onOverlayError: (err) => log('[acgl2] overlay threw', err),
        shadow: () => shadowStep(a), fog: deps.sources.fog,
      });
      noteAcgl2Frame(a.stats.draws, a.stats.triangles);
      handle.frameMs = res.frameMs;
      copyStats(handle.stats, a.stats);
      drewLastFrame = true;
      if (!bankSwept) sweepBank(true);
      doorPicture(); // an arrival without a tunnel: the world itself is the picture
    } catch (err) {
      if (!(err instanceof Acgl2FrameError)) throw err;
      fail(err.message, err.cause); // the frame is already cleared; the hook stays, so every frame after is a clear
    }
  }

  const setEnabled = (on: boolean): boolean => {
    if (disposed) return false;
    drewLastFrame = false; // the switch flipped either way: the next drawn frame sets it again
    if (!on) {
      coverLoad.stop(); // while it still has its instance: nothing stays queued or half built
      wanted = false;
      handle.enabled = false;
      handle.frameMs = 0;
      copyStats(handle.stats, ZERO_STATS);
      host.worldDrawHook = hook; // no three.js path: a switched-off acgl2 is a blank world (the hook clears every frame)
      deps.skyWeather?.release(); // its emitters live in the instance: the running ones wait and start again when acgl2 next draws the sky (the sink takes new ones the same way)
      releaseAdopters();
      releaseShadowTakeover();
      sceneViews.closeAll(true);
      tunnel.release(); // the instance goes with the switch: so does its tunnel viewport (the next draw builds a new one)
      views.closeAll(true); // the views' figures take band rows the world feed shares: give them back (the next open builds them again)
      try { instance?.post?.release?.(); } catch (err) { log('[acgl2] post chain release threw', err); } // no frames, no idle release: the scene targets (about 100 MB at 1080p) go back now
      try { instance?.clearCellFrame?.(); } catch (err) { log('[acgl2] clearCellFrame threw', err); } // frames stop: its last cell frame must not outlive them
      try { deps.objects?.feed.release(); } catch (err) { log('[acgl2] object feed release threw', err); } // frames stop: its objects are taken back out (the next enable builds them again)
      return false;
    }
    wanted = true;
    expose();
    // The hook is in before the module arrives, so the frames meanwhile are clears.
    host.worldDrawHook = hook;
    if (!factory) { loadFactory(); return false; } // applied when the module arrives
    if (!build()) return false;
    handle.enabled = true;
    host.worldDrawHook = hook;
    claimShadowTakeover();
    return true;
  };

  const loadFactory = (): void => {
    if (loading) return;
    loading = true;
    deps.load().then((f) => {
      factory = f;
      if (wanted && !disposed) setEnabled(true);
    }, (err) => fail(`could not load the module: ${err instanceof Error ? err.message : String(err)}`, err));
  };

  // Context loss: three restores its own state on the same event; acgl2 rebuilds from its CPU-side records. Until then every frame is a clear behind the notice.
  const canvas = host.renderer?.domElement;
  const onLost = (): void => {
    contextLost = true; drewLastFrame = false; doorPicture(); deps.notice?.(ACGL2_FAILURE_NOTICE); // the feed's last-frame pick data is gone with the context
    if (canvas) peekLinkQueue(host.renderer!.getContext() as WebGL2RenderingContext)?.reset(); // every link in flight died with it
  };
  const redrawViews = (): void => { try { deps.onRestored?.(); } catch (err) { log('[acgl2] views redraw after context restore threw', err); } };
  const onRestored = (): void => {
    const a = instance;
    if (!a) {
      contextLost = false; if (failure === null) deps.notice?.(null); redrawViews(); overlay?.contextRestored();
      if (waitingQuiet) { waitingQuiet = false; if (wanted) setEnabled(true); } // the reset queue forgot the build waiting on it
      return;
    }
    try {
      a.restoreContext();
      if (a.linksAsync === true) {
        restoring = true;
        a.onCoreReady?.((why) => coreSettled(a, why));
        contextLost = false; // the tunnel may draw as soon as its program is back; world frames wait (`coreUp`) behind the notice
      } else {
        const linkFail = a.finishPrograms();
        if (linkFail) throw new Error(`program link failed after restore: ${linkFail}`);
        contextLost = false;
        if (failure === null) deps.notice?.(null); // the device is back and acgl2 draws again
      }
    } catch (err) {
      fail(`context restore failed: ${err instanceof Error ? err.message : String(err)}`, err);
      contextLost = false; // the instance is dead: every frame is a clear behind the notice
    }
    redrawViews();
    overlay?.contextRestored(); // a worker that lost its context with this one is made again
  };
  canvas?.addEventListener('webglcontextlost', onLost);
  canvas?.addEventListener('webglcontextrestored', onRestored);

  // The module is imported on the FIRST enable, never at install: a page with the switch off pays nothing (no chunk fetch, no parse).
  setEnabled(true);

  return {
    handle,
    creatureViews: views,
    sceneViews,
    portalTunnel: tunnel,
    drewFrame: () => drewLastFrame,
    worldReady,
    coverLoad,
    setEnabled,
    info: () => ({
      enabled: handle.enabled, wanted, moduleLoaded: factory !== null, built: instance !== null, building: waitingQuiet || (instance !== null && !coreUp()),
      healthOk: instance ? instance.health.ok : null, failure, worldFeed: feedState, cellFeed: cellState, objectFeed: objectState, objects: deps.objects ? deps.objects.feed.counts : null, contextLost, feed: hub.counts,
      coverLoad: { ...coverLoad.readings, pacing: coverLoad.pacing, budgetMs: coverLoad.budgetMs },
      world: instance?.world ? { liveBlocks: instance.world.liveBlocks, partLimit: instance.world.partLimit } : null,
      models: instance?.lib ? { ...instance.lib.stats, degraded: instance.lib.degradedList() } : null,
      textureArrays: instance?.textures ? instance.textures.summary() : null,
      sceneViews: sceneViews.report(),
      markers: markerReading(),
      foliage: instance?.foliage ? { ...instance.foliage, coverageMips: instance.textures?.coverageMips ?? false, cutoutLayers: instance.textures?.cutoutLayers ?? 0, coverageQueued: instance.textures?.coverageQueued ?? 0, coverageBuilt: instance.textures?.coverageStats?.built ?? 0, coverageFlipped: instance.textures?.coverageStats?.flipped ?? 0, coverageTooBig: instance.textures?.coverageStats?.tooBig ?? 0 } : null,
      water: instance && instance.waterDrawing !== undefined ? {
        drawing: instance.waterDrawing, failure: instance.waterProgramFailure ?? null, stats: instance.waterStats ?? null,
        level2: instance.water2Drawing !== undefined ? {
          drawing: instance.water2Drawing, failure: instance.water2ProgramFailure ?? null,
          probe: instance.waterSkyProbe ? { ready: instance.waterSkyProbe.ready, size: instance.waterSkyProbe.size, faces: instance.waterSkyProbe.state.faces, cycles: instance.waterSkyProbe.state.cycles, restarts: instance.waterSkyProbe.state.restarts } : null,
        } : undefined,
      } : null,
      grass: instance && instance.grassDrawing !== undefined ? {
        drawing: instance.grassDrawing, instances: instance.grassStats?.instances ?? 0, draws: instance.grassStats?.draws ?? 0, rebuilds: instance.grassStats?.rebuilds ?? 0, failure: instance.grassProgramFailure ?? null, recv: instance.grassReceiver === true,
        style: instance.grassStats?.style ?? 0, samples: instance.grassStats?.samples ?? 0, edge: instance.grassStats?.edge ?? 'none',
        // The ground-read books: null = the core did not report the counter (an older core, or a served module graph that is older than this file), never 0, which means a pack that found none.
        groundCells: instance.grassStats?.groundCells ?? null, loadedCells: instance.grassStats?.loadedCells ?? null, groundArmed: instance.grassStats?.groundArmed ?? null,
      } : null,
      rain: instance && instance.rainStats !== undefined ? {
        drops: instance.rainStats?.drops ?? 0, draws: instance.rainStats?.draws ?? 0, amount: instance.rainStats?.amount ?? 0, replacing: instance.rainStats?.replacing === true, failure: instance.rainFailure ?? null,
      } : null,
      cells: instance?.cellStats ? { ...instance.cellStats } : null,
      cellFrame: instance?.cellFrameRecord ? { mode: instance.cellFrameRecord.mode, drawn: instance.cellFrameRecord.drawn, pool: instance.cellFrameRecord.pool, staticLights: instance.staticLights?.count ?? 0, bakes: instance.cellBake?.stats.bakes ?? 0, rebakes: instance.cellBake?.stats.rebakes ?? 0 } : null,
      statics: instance?.statics?.stats ? { ...instance.statics.stats } : null,
      lights: instance?.objectLightStats ? { litObjects: instance.serverObjects?.litObjects ?? 0, ...instance.objectLightStats } : null,
    }),
    dispose() {
      setEnabled(false);
      disposed = true;
      if (host.worldDrawHook === hook) host.worldDrawHook = null; // teardown: the page is going away
      canvas?.removeEventListener('webglcontextlost', onLost);
      canvas?.removeEventListener('webglcontextrestored', onRestored);
      hub.detach();
      deps.cells?.hub.detach();
      deps.objects?.feed.detach();
      try { instance?.dispose(); } catch { /* tearing down */ }
      instance = null;
      const gl = host.renderer?.getContext() as WebGL2RenderingContext | undefined;
      if (!bankSwept) sweepBank(false);
      if (gl) { const q = peekLinkQueue(gl); q?.onMissedRead(null); q?.dispose(); } // programs made ahead that nothing claimed
      overlay?.dispose();
      const bag = deps.debugBag();
      if (bag[ACGL2_HANDLE_KEY] === handle) delete bag[ACGL2_HANDLE_KEY];
    },
  };
}
