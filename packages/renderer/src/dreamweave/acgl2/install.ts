import * as THREE from 'three';
import type { Acgl2Dats, Acgl2Health, Acgl2Init, FrameStats, WorldReadiness } from '@ac/acgl2';
import type { WorldReadySource } from './worldReady.js';
import { acgl2ShadowRecord, casterExclusion, noteThreeOffFrame, shadowPassGate, threeOffGate, threeOffOn } from '../gfx/shadows/live.js';
import { Acgl2FrameError, drawAcgl2Frame, drawAcgl2FrameThreeOff, type Acgl2FrameApi, type Acgl2OverlayFrame } from './frame.js';
import type { SkyWeatherEmitters, SkyWeatherTarget } from './skyWeather.js';
import type { WorldParticleAdopter, WorldParticleManager } from './worldParticles.js';
import type { HorizonAdopter, HorizonRingTarget } from './horizonAdopter.js';
import type { MarkerAdopter, MarkerTarget } from './markerAdopter.js';
import type { SkyGradientAdopter, SkyGradientTarget } from './skyGradientAdopter.js';
import type { SkyCloudAdopter, SkyCloudTarget } from './skyCloudAdopter.js';
import type { SkyDetailAdopter, SkyDetailTarget } from './skyDetailAdopter.js';
import type { SkyVeilAdopter, SkyVeilTarget } from './skyVeilAdopter.js';
import type { SkyLayersPorted } from './skySource.js';
import { FrameInputBuilder, type FrameInputSources } from './frameInput.js';
import { Acgl2FeedHub, type Acgl2WorldFeed } from './feed.js';
import type { Acgl2CellFeed, Acgl2CellFeedHub, CellFrame, CellFrameSources } from './cellFeed.js';
import { ACGL2_DYNAMIC_PARTS, type Acgl2ObjectDresser, type Acgl2ObjectFeed, type Acgl2ObjectTarget, type ObjectFeedCounts } from './objectFeed.js';
import { CreatureViewsHost, type Acgl2CreatureViews, type Acgl2ViewportSetLike } from './creatureViews.js';
import { PortalTunnelHost, type Acgl2PortalTunnel, type PortalTunnelLike } from './portalTunnelHost.js';
import { acgl2ExecFromSearch, acgl2FilterSpace, acgl2TextureBudgetBytes, copyStats, createAcgl2Handle, shadowWanted, ZERO_STATS, type Acgl2Handle, type RendererChoice } from './switch.js';

/** `__ac.acgl2` (the page contract the perf tools read). */
export const ACGL2_HANDLE_KEY = 'acgl2';

/** What the player reads when acgl2 cannot draw the world (it cannot install, the device was lost, the context did not come back). The world is blank behind it: there is no three.js fallback. */
export const ACGL2_FAILURE_NOTICE = 'The 3D view stopped working. Reload the page to restore it.';

/** The part of `Acgl2` the host uses (the real class satisfies it; tests give a fake). */
export interface Acgl2Instance extends Acgl2FrameApi {
  readonly health: Acgl2Health;
  programsReady(): boolean;
  finishPrograms(): string | null;
  /** What is left that would land on the first frame, and the upload drain that needs no draw (C0w; optional: an older core lacks them and the tunnel is not held for acgl2). */
  readiness?(): WorldReadiness;
  settleUploads?(): number;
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
  readonly textures?: { summary(): Acgl2TextureSummary } | null;
  /** `webglcontextrestored`: rebuild the GPU side from the CPU records; `finishPrograms()` after. */
  restoreContext(): void;
  /** The env-cell feed (M2; optional: an older core lacks it and the host keeps three drawing every cell): see cellFeed.ts Acgl2CellFeed. */
  loadCell?(cellId: number): boolean;
  unloadCell?(cellId: number): void;
  setCellFrame?(frame: CellFrame): void;
  /** Back to the landscape alone (the cell feed went away). */
  clearCellFrame?(): void;
  /** The server-object layer (A3.2; optional: an older core, or one built without a dynamic band, lacks it and three keeps drawing every server object). */
  readonly serverObjects?: Acgl2ObjectTarget | null;
  /** H4 (`knobs.objects.dynFeed`): 1 = compose a dynamic part's matrix only when its inputs changed (`DynamicParts.skipUnchanged`), 2 = also pad its filing (`paddedFiling`). Optional: an older core has none. */
  setDynFeed?(level: number): void;
  /** H12 (`knobs.objects.listFix`): reuse a static landscape part's visit while the camera state is unchanged (`World.reuseStatic`). */
  setListFix?(on: boolean): void;
  /** M6 (`knobs.objects.feedFx`): draw a dynamic part larger than the grid's cap from the wide list (`DynamicParts.widePartsOn`). */
  setWideParts?(on: boolean): void;
  /** M6 sun shadow (`knobs.shadow`): draw the near-cascade casters into the host's map, and set the receiver the `land` and `mesh` programs sample. Absent on an older core. */
  drawShadowCasters?(framebuffer: WebGLFramebuffer, size: number, map: ArrayLike<number>): number;
  setShadowReceiver?(r: { texture: WebGLTexture; map: ArrayLike<number>; sun: ArrayLike<number>; strength: number; offset: number; bias: number } | null): void;
  /** The appearance layer (A3.1): `set(handle, { perPartTextureOverrides, paletteColors })` dresses an object. Absent: recoloured objects stay on three. */
  readonly appearance?: Acgl2ObjectDresser | null;
  /** The second viewports (A4.8, retail's CreatureMode; optional: an older core, or one built without a dynamic band, lacks it and every CreatureMode view stays on three). */
  readonly viewports?: Acgl2ViewportSetLike | null;
  /** The portal tunnel on its own viewport over `rect` (C9; `Acgl2.createPortalTunnel`). Throws until the dats are attached. */
  createPortalTunnel?(rect: { x: number; y: number; width: number; height: number }): PortalTunnelLike;
  /**
   * Default-animation statics (A4.3; optional: an older core lacks it and three keeps drawing every looping static): `updateStatics(nowSec)` steps them (call
   * before `beginFrame`) and `statics` answers which one is held (drawn by acgl2: its three.js part meshes are hidden).
   */
  updateStatics?(nowSec: number): void;
  readonly statics?: Acgl2HeldStatics | null;
  /** The world particle manager (A4.4c; optional: an older core lacks `adopt` and three keeps drawing every world emitter): see worldParticles.ts. */
  readonly particles?: WorldParticleManager | null;
  /** The horizon ring (M6; optional: an older core lacks it and three keeps drawing the ring): see horizonAdopter.ts. */
  readonly horizon?: HorizonRingTarget | null;
  /** The world markers (M6; optional: an older core lacks it and three keeps drawing them): see markerAdopter.ts. */
  readonly markers?: MarkerTarget | null;
  /** The sky gradient sphere (M6; optional: an older core lacks it and three keeps drawing it): see skyGradientAdopter.ts. */
  readonly skyGradient?: SkyGradientTarget | null;
  /** The sky pass (A4.5), whose cloud detail (M6; optional: an older core lacks it) the cloud adopter drives: see skyCloudAdopter.ts. */
  readonly sky?: ({ readonly cloud?: SkyCloudTarget; readonly veil?: SkyVeilTarget } & Partial<SkyDetailTarget>) | null;
  /** The viewer light for this frame (retail `SmartBox::viewer_light`: a dynamic point light on the player, lit inside any cell); see Acgl2.setViewerLight. */
  setViewerLight?(on: boolean, x: number, y: number, z: number, r: number, g: number, b: number, intensity: number, falloff: number): void;
  dispose(): void;
}

const NO_ROOTS: readonly THREE.Object3D[] = [];
/** Under `knobs.threeOff` no Enhanced sky layer keeps the sky objects on three (there is no three draw to keep them on): the gate is asked as if every layer were acgl2's, and a layer acgl2 does not draw is absent. */
const ALL_LAYERS_PORTED: Readonly<SkyLayersPorted> = Object.freeze({ sky: true, clouds: true, skydetail: true });

/** What the host asks of the core's default-animation statics layer (`Acgl2.statics`). */
export interface Acgl2HeldStatics {
  /** Bumped whenever the held set changes. */
  readonly version: number;
  /** Whether the static of Setup `setupId` at scene position (x, y, z) is drawn by acgl2. */
  holds(setupId: number, x: number, y: number, z: number): boolean;
}

export type Acgl2Factory = (init: Acgl2Init) => Acgl2Instance;

/** The slice of SceneManager the host drives. */
export interface Acgl2SceneHost {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly renderer: THREE.WebGLRenderer | null;
  worldDrawHook: ((renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, plain: () => void) => void) | null;
}

/** What is drawn by acgl2 instead of three (main.ts owns the pools; this only asks). */
export interface Acgl2Roots {
  /** Sky roots, direct children of the scene: all the pre-pass draws. */
  sky(): readonly THREE.Object3D[];
  /**
   * A4.5: the pivots of the retail sky objects (SkyboxRenderer's entries) when acgl2 draws them instead of the pre-pass, else null. Called every frame; null
   * keeps three drawing the sky objects (the Enhanced sky layers work in place on those meshes, so they need three's draw).
   */
  skyPivots?(ported?: Readonly<SkyLayersPorted>): readonly THREE.Object3D[] | null;
  /** M6: whether the sky roots hold anything three would still draw once the retail pivots and the gradient are gone (the Veil, a script emitter under a sky anchor). Absent = unknown: three keeps its pre-pass and the gradient. */
  skyThreeLeft?(veilAdopted?: boolean): boolean;
  /** The Veil's root in the scene (acgl2 draws it itself while the Veil adopter takes it: it stays out of three's pre-pass), or null. */
  veil?(): THREE.Object3D | null;
  /** The roots acgl2 has ported (terrain, statics, buildings, scenery, punch): hidden from three's main pass. Reused array allowed. */
  ported(): readonly THREE.Object3D[];
}

export interface Acgl2InstallDeps {
  host: Acgl2SceneHost;
  /** `location.search` (what `acgl2SearchFor` left of it): the knobs are read from here. Whether acgl2 is on is `choice`'s answer, never a URL read of its own. */
  search: string;
  /**
   * The page's renderer decision (`rendererChoice`, main.ts): acgl2 turns itself on at install and the handle's `knobs.threeOff` starts from it. `null`: the caller turns acgl2
   * on itself (`setEnabled`) and the handle starts from the selector's answer on `search` (tests and tools that build an install and drive it by hand). Never read from the URL here.
   */
  choice?: RendererChoice | null;
  /** Turn acgl2 on at install. Default: whenever a `choice` of acgl2 is handed (the page always hands one). A test seam: false builds the install and handle from `choice` but leaves the switch for `setEnabled`. */
  startEnabled?: boolean;
  /**
   * The player's notice (main.ts: the boot notice plate with its Reload button). There is no three.js fallback: when acgl2 cannot install, loses the device or cannot restore the
   * context, the world is a clear and this is told the text to show. Called with `null` when the device came back and the world draws again (a lost context that restored).
   */
  notice?: (text: string | null) => void;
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
  /**
   * The world emitters (A4.4c; optional): the three.js particle systems of statics, scenery, server objects and the player are DRAWN by acgl2 on every frame it draws
   * (`?acgl2particles=0` / `knobs.particles` false keeps them on three), handed back to three on every frame it does not. See worldParticles.ts.
   */
  worldParticles?: WorldParticleAdopter;
  /**
   * The horizon ring (M6; optional): the sectors three builds under `HORIZON_ROOT_NAME` are DRAWN by acgl2 on every frame it draws (`?acgl2horizon=0` / `knobs.horizon` false keeps them
   * on three), and the root is left out of three's main pass for that frame. Handed back to three on every frame acgl2 does not draw. See horizonAdopter.ts.
   */
  horizon?: HorizonAdopter;
  /**
   * The world markers (M6; optional): the quest glyphs, pin and Nav beams with their pools and labels, and Patrol's rings and ribbon are DRAWN by acgl2 after its alpha pass on every frame it draws
   * (`?acgl2markers=0` / `knobs.markers` false keeps them on three), and their three meshes are left out of three's main pass for that frame. Handed back to three on every frame acgl2 does not draw.
   * The overlays keep their logic; only the drawing moves. See markerAdopter.ts.
   */
  markers?: MarkerAdopter;
  /**
   * The sky gradient sphere (M6; optional): while acgl2 draws the retail sky objects (no Enhanced sky layer on) AND three has nothing else in its sky pre-pass, the gradient under them is
   * DRAWN by acgl2 too and the pre-pass shrinks to a bare clear (default on; `?acgl2sky=0` / `knobs.sky` false keeps both on three, and `knobs.threeOff` forces it on). Handed back to three on every frame acgl2 does not take it. See skyGradientAdopter.ts.
   */
  skyGradient?: SkyGradientAdopter;
  /**
   * The cloud detail (M6; optional): the `clouds` Enhanced layer, drawn by acgl2 on the cloud layers of the sky objects while `knobs.skyClouds` is on (default on, forced on under threeOff; off, the layer keeps the sky on
   * three). A frame it cannot mirror hands the whole sky back to three. See skyCloudAdopter.ts.
   */
  skyClouds?: SkyCloudAdopter;
  /**
   * The sky detail (M6; optional): the `skydetail` Enhanced layer (the dome's B-spline sampling and dither, the baked moon and sun discs, the 1.5x moon scale), drawn by acgl2 on the sky objects while
   * `knobs.skyDetail` is on (default on, forced on under threeOff; off, the layer keeps the sky on three). A frame it cannot mirror hands the whole sky back to three. See skyDetailAdopter.ts.
   */
  skyDetail?: SkyDetailAdopter;
  /**
   * The Veil (M6; optional): the `sky` Enhanced layer (the night sky), drawn by acgl2 at the retail star dome's place while `knobs.skyVeil` is on (default on, forced on under threeOff; off, the layer keeps the sky on
   * three). A frame it cannot mirror hands the whole sky back to three. See skyVeilAdopter.ts.
   */
  skyVeil?: SkyVeilAdopter;
  sources: Omit<FrameInputSources, 'scene' | 'camera'>;
  hub: Acgl2FeedHub;
  /** The client dats acgl2 reads its world from (the same ones three's world uses), or null while they are not available. Called once, at first build. */
  dats(): Acgl2Dats | null;
  /**
   * The frame draws acgl2 only while this is true (outdoors, landscape shown, no indoor view); else three draws the whole frame.
   * With `cells` (and an instance that takes the cell feed) acgl2 draws EVERY frame instead: outdoors, the indoor view and a dungeon.
   */
  outdoors(): boolean;
  /**
   * The env-cell feed (M2): `hub` is attached to the instance, `sources` are the host's own visibility rules (read after they ran, inside the draw), and
   * `drawables` appends the three.js drawables of the cells acgl2 drew this frame (their baked geometry and instanced furniture) so three's main pass skips them.
   */
  cells?: {
    hub: Acgl2CellFeedHub;
    sources: CellFrameSources;
    drawables(frame: Readonly<CellFrame>, out: THREE.Object3D[]): void;
    /**
     * The viewer light this frame: fills `out` [x, y, z, r, g, b, intensity, falloff] (world position, colour 0..1, the DAT-style falloff: the range is 1.5 times it)
     * and returns whether it is on. Absent: acgl2 draws the cells without the viewer light.
     */
    viewerLight?(out: Float64Array): boolean;
  };
  /**
   * The server-object feed (A3.3): `feed` is attached to the instance's `serverObjects`, updated every frame BEFORE acgl2's `beginFrame` (after the cell feed),
   * and its drawn objects' part nodes are hidden from three's main pass (`feed.drawables`). Absent: three draws every server object, and no dynamic band is reserved.
   */
  objects?: {
    feed: Acgl2ObjectFeed;
    /** A root whose light lives outside its subtree (never detached: hiding it would put the light out). Absent: none does. */
    holdsLight?: (root: THREE.Object3D) => boolean;
    /** The object batch's side of `?acgl2detach=1`: puts back in the batch every root it left out this frame for which `keep` answers false. Absent: no batch. */
    batchReveal?: (keep: (root: THREE.Object3D) => boolean) => void;
  };
  /**
   * Default-animation statics (A4.3): appends the three.js part meshes of the looping statics `held` says acgl2 draws, so three's main pass skips them (the
   * three.js driver keeps stepping them, for their hooks). Absent: acgl2 is built with `animatedStatics: false` (such a static stays three's, as before).
   */
  statics?: { drawables(held: Acgl2HeldStatics, out: THREE.Object3D[]): void };
  /**
   * M6 step 5, `knobs.threeOff` only: the overlay hook, called once per frame after the alpha pass with acgl2's target current (the world-space overlays three drew move here, step 8). Absent = nothing.
   * A throw is logged and costs the overlay for that frame only.
   */
  overlay?: (f: Acgl2OverlayFrame) => void;
  /** Builds the Acgl2 (a dynamic import of @ac/acgl2 in main.ts, so a deployed bundle carries none of it); resolves once. */
  load(): Promise<Acgl2Factory>;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
  /** How a hide is undone: main.ts passes HiddenSubtreeMatrixSkip's `setVisibleQuiet` (default `o.visible = v`). */
  setVisible?(o: THREE.Object3D, v: boolean): void;
  /** Test seam: the framebuffer read (default: gl.getParameter(FRAMEBUFFER_BINDING)). */
  readFramebuffer?: () => WebGLFramebuffer | null;
}

export interface Acgl2Installation {
  readonly handle: Acgl2Handle;
  /** The CreatureMode views acgl2 draws (A4.8c.2): `open(kind)` answers null whenever the caller should keep its three.js draw. */
  readonly creatureViews: Acgl2CreatureViews;
  /** The portal tunnel, drawn on acgl2's canvas (C9): GameUI opens it and feeds its view, main.ts draws it once per frame. */
  readonly portalTunnel: Acgl2PortalTunnel;
  /**
   * `?acgl2detach=1` / `?acgl2batchskip=1`: whether the object batch leaves the root out of its walk because acgl2 drew it last frame (asked before the frame's feed update).
   * False with both knobs off, acgl2 not drawing, or for a root holding a light.
   */
  skipsBatch(root: THREE.Object3D): boolean;
  /** `skipsBatch` split for the object batch's walk: the frame-level part (asked once per walk) and the per-root part (asked per root, only after the first answered true). */
  skipsBatchOpen(): boolean;
  /** The object batch hides a class's BatchedMesh while it shows no instance (`?acgl2batchempty`, default ON, `=0` off): only while the batch skip is open, because that skip is what empties the classes. */
  hidesEmptyBatches(): boolean;
  skipsBatchRoot(root: THREE.Object3D): boolean;
  /** M6: three draws nothing in the world frame (`knobs.threeOff` while acgl2's hook is the scene host's world draw: the predicate `threeOffGate` / `threeOffOn()` serves). The mouse find then asks three about no object: what acgl2 did not draw is absent. False the moment acgl2 is off, so three picks again. */
  threeDrawsNothing(): boolean;
  /** M6: acgl2 drew the last frame to the end (set at the end of a drawn frame, cleared by a frame three drew alone, a failure and the switch). The find answers from acgl2's data only while it is true and `threeDrawsNothing`. */
  drewFrame(): boolean;
  /** C0w: the portal tunnel's world-ready source (worldReady.ts): readiness is null whenever acgl2 is not drawing. */
  readonly worldReady: WorldReadySource;
  /** The switch: true builds acgl2 on first use and starts drawing; false returns to three exactly. Returns whether it is on afterwards. */
  setEnabled(on: boolean): boolean;
  /** Debug report (`acDebug.acgl2Info()`). */
  info(): Acgl2Info;
  dispose(): void;
}

export interface Acgl2Info {
  enabled: boolean;
  wanted: boolean;
  moduleLoaded: boolean;
  built: boolean;
  healthOk: boolean | null;
  /** Why acgl2 is unusable or was switched off, or null. */
  failure: string | null;
  worldFeed: 'none' | 'attached';
  /** The env-cell feed: attached to acgl2 (cells draw there, in every view) or not (three draws every cell). */
  cellFeed: 'none' | 'attached';
  /** The server-object feed: attached to acgl2's object layer (drawn objects move off three) or not. */
  objectFeed: 'none' | 'attached';
  /** The feed's books (zeros while detached). */
  objects: ObjectFeedCounts | null;
  /** True between `webglcontextlost` and a successful restore: three draws everything meanwhile. */
  contextLost: boolean;
  feed: Acgl2FeedHub['counts'];
  /** The world model's own counts (blocks it holds, parts it has placed), null while not built or without the report. */
  world: { liveBlocks: number; partLimit: number } | null;
  /** The model library's books (bindings whose texture did not fit are `degradedBindings`), null while not built or without the report. */
  models: (Acgl2ModelStats & { degraded: Array<{ surfaceId: number; textureId: number; clamp: boolean }> }) | null;
  /** The texture arrays' buckets and byte budget, null while not built or without the report. */
  textureArrays: Acgl2TextureSummary | null;
}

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
 * Wire acgl2 into the page: the only drawer of the world frame. Main.ts installs it in every build and the install turns it on at once (`choice`, the page's renderer decision;
 * `startEnabled` is a test seam). The knobs and `acDebug` stay diagnostics-only.
 *
 * Failure policy: there is no three.js fallback. An unhealthy Acgl2 (self-check, device limits, link failure), a module that does not load, missing dats, a throw while drawing
 * (a phase of the frame or anything else in the hook) and a context that does not restore are each logged once, the install fails (sticky), the world draw hook stays so every frame
 * after is a clear, and the player gets the notice (`notice`). The failed frame is not redrawn by three. The handle never lies: `enabled` is true only while acgl2 is actually drawing.
 */
export function installAcgl2(deps: Acgl2InstallDeps): Acgl2Installation {
  const { host, hub } = deps;
  const now = deps.now ?? (() => performance.now());
  const log = deps.log ?? ((msg: string, err?: unknown) => { console.warn(msg, err ?? ''); });
  const handle = createAcgl2Handle(deps.search, deps.choice ?? undefined);
  const expose = (): void => { deps.debugBag()[ACGL2_HANDLE_KEY] = handle; };
  expose();

  const emptyScene = new THREE.Scene();
  const skyScene = new THREE.Scene();
  const inputs = new FrameInputBuilder({ ...deps.sources, scene: host.scene, camera: host.camera });
  let factory: Acgl2Factory | null = null;
  let loading = false;
  let instance: Acgl2Instance | null = null;
  let wanted = false;
  let failure: string | null = null;
  let feedState: Acgl2Info['worldFeed'] = 'none';
  let cellState: Acgl2Info['cellFeed'] = 'none';
  let objectState: Acgl2Info['objectFeed'] = 'none';
  let objectFrameNo = 0;
  let cellFrameNo = 0;
  const hidden: THREE.Object3D[] = [];
  /** The adopter's list under threeOff (three draws nothing, so nothing is left out of its pass): one array, cleared each frame. */
  const MARKER_SCRATCH: THREE.Object3D[] = [];
  const viewerOut = new Float64Array(8);
  let disposed = false;
  let contextLost = false;
  let lastFocus = -1;
  const views = new CreatureViewsHost({
    instance: () => instance,
    wanted: () => wanted,
    contextLost: () => contextLost,
    knobs: () => handle.knobs.views,
    disableViews: () => { const k = handle.knobs.views; k.paperdoll = k.examine = k.chargen = k.barber = false; },
    resetState: () => { host.renderer?.resetState(); },
    log,
  });

  const tunnel = new PortalTunnelHost({
    instance: () => instance,
    wanted: () => wanted,
    contextLost: () => contextLost,
    resetState: () => { host.renderer?.resetState(); },
    drawingBufferSize: () => {
      const r = host.renderer;
      if (!r || r.getRenderTarget()) return null; // the tunnel covers the page canvas, never an off-screen target
      const c = r.domElement; // the drawing buffer's size is the canvas's width and height attributes
      return { width: c.width, height: c.height };
    },
    log,
  });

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
  /** The sky gradient adopter took the gradient last frame (so a frame that does not take it must call `frame(null)` once to hand it back). */
  let gradAdopted = false;
  /** The cloud adopter took the detail last frame (so a frame that does not take it must call `frame(null)` once to hand it back). */
  let cloudsAdopted = false;
  /** The sky detail adopter took the detail last frame (same hand-back contract). */
  let detailAdopted = false;
  /** The Veil adopter took the Veil last frame (same hand-back contract). */
  let veilAdopted = false;
  /** The sky layers acgl2 draws itself this frame (one reused object: the host's `skyPivots` predicate reads it). */
  const portedLayers: SkyLayersPorted = { sky: false, clouds: false, skydetail: false };
  const camPos = new THREE.Vector3();
  const camArr: number[] = [0, 0, 0];
  /** M6: acgl2 drew the last frame to the end (see `Acgl2Installation.drewFrame`). */
  let drewLastFrame = false;
  const fail = (reason: string, err?: unknown): void => {
    drewLastFrame = false;
    deps.skyWeather?.release();
    deps.worldParticles?.release(); // three draws every world emitter again
    deps.horizon?.release(); // and the horizon ring
    deps.markers?.release(); // and the world markers
    deps.skyGradient?.release(); // and the sky gradient
    deps.skyClouds?.release(); // and the cloud detail
    deps.skyDetail?.release(); // and the sky detail
    deps.skyVeil?.release(); // and the Veil
    if (failure === null) log(`[acgl2] failed, every frame is now a clear (three.js draws nothing): ${reason}`, err);
    failure ??= reason;
    // No three.js fallback: a failure leaves a blank world and a notice. The knob goes true so everything that asks "does three draw the world" (the hook, the shadows, the pick) answers no.
    handle.knobs.threeOff = true;
    deps.notice?.(ACGL2_FAILURE_NOTICE);
    wanted = false;
    handle.enabled = false;
    handle.frameMs = 0;
    copyStats(handle.stats, ZERO_STATS);
    if (!disposed) host.worldDrawHook = hook; // the hook stays: every frame after a failure is a clear, never a three draw
    releaseExclusion();
    // A failed instance must not keep receiving the feed or holding GPU memory ('failure' is sticky: it is never retried).
    hub.detach();
    detachCells();
    detachObjects();
    views.closeAll(false); // their viewports die with the instance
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
    let a: Acgl2Instance;
    const budget = acgl2TextureBudgetBytes(deps.search);
    const texBudget = budget === undefined ? {} : { maxTotalBytes: budget };
    try {
      a = factory({
        gl: renderer.getContext() as WebGL2RenderingContext, textures: { filterSpace: acgl2FilterSpace(deps.search), ...texBudget },
        ...(deps.objects ? { dynamicParts: ACGL2_DYNAMIC_PARTS } : {}),
        animatedStatics: !!deps.statics,
        executor: acgl2ExecFromSearch(deps.search),
      });
    } catch (err) {
      fail(`construction threw: ${err instanceof Error ? err.message : String(err)}`, err);
      return false;
    }
    renderer.resetState(); // the constructor issued raw GL (host contract)
    if (!a.health.ok) { fail(`unhealthy: ${a.health.reason ?? 'unknown'}`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
    // A blocking link wait, once, at first enable (a debug page): the first frame is then ready, and a failed link is known before it.
    const linkFail = a.finishPrograms();
    if (linkFail || !a.health.ok) { fail(`program link failed: ${linkFail ?? a.health.reason ?? 'unknown'}`); try { a.dispose(); } catch { /* nothing more to free */ } return false; }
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
    handle.objectFeed = () => deps.objects?.feed ?? null;
    hub.attach(feed); // replays every block loaded so far; a block that throws is reported and skipped
    renderer.resetState(); // the loader's uploads issued raw GL
    feedState = 'attached';
    const cellFeed = deps.cells ? cellFeedOf(a) : null;
    if (deps.cells && cellFeed) {
      deps.cells.hub.attach(cellFeed); // the next update loads every cell the host holds then
      cellState = 'attached';
    }
    attachObjects(a);
    return true;
  };

  /** Attach the object feed to the instance's object layer (null when it has none: three then draws every server object). Safe to call again. */
  const attachObjects = (a: Acgl2Instance): void => {
    if (!deps.objects || objectState === 'attached') return;
    const layer = a.serverObjects;
    if (!layer) return;
    deps.objects.feed.attach(layer, a.appearance ?? null);
    objectState = 'attached';
  };

  /** Whether acgl2 draws the frame now (the hook's own test, minus the per-frame focus work): what the caster exclusion must agree with. */
  const drawsFrame = (): boolean =>
    handle.enabled && instance !== null && !contextLost && feedState === 'attached' && !handle.knobs.noPorted && (cellState === 'attached' || deps.outdoors()) && inputs.mirrored;

  // The sun shadow pass (gfx/shadows/pass.ts, run before the world draw) leaves the ported roots out of its maps while acgl2 draws them:
  // acgl2 draws no shadows outside the threeOff shadow takeover (on by default; `?acgl2shadow=0` turns it off), so those casters could only shade the server objects three still draws, and drawing them is a large CPU cost.
  const excluded: THREE.Object3D[] = [];
  const exclusionBegin = (): void => {
    excluded.length = 0;
    if (handle.knobs.keepShadowCasters || !drawsFrame()) return;
    for (const o of deps.roots.ported()) {
      if (!o.visible) continue;
      excluded.push(o);
      o.visible = false;
    }
  };
  const exclusionEnd = (): void => {
    const show = deps.setVisible ?? ((o: THREE.Object3D, v: boolean): void => { o.visible = v; });
    for (let i = excluded.length - 1; i >= 0; i--) show(excluded[i], true);
    excluded.length = 0;
  };
  const claimExclusion = (): void => { casterExclusion.begin = exclusionBegin; casterExclusion.end = exclusionEnd; acgl2ShadowRecord.takeover = takeoverNow; };
  // The M6 sun shadow takeover (`knobs.shadow`): while acgl2 draws the frame AND its own shadow, the host's shadow pass does not run (live.ts acgl2ShadowRecord.takeover).
  const takeoverNow = (): boolean => shadowWanted(handle.knobs) && drawsFrame() && instance !== null && instance.drawShadowCasters !== undefined && instance.setShadowReceiver !== undefined;
  const releaseExclusion = (): void => {
    if (acgl2ShadowRecord.takeover === takeoverNow) acgl2ShadowRecord.takeover = null;
    if (casterExclusion.begin !== exclusionBegin) return;
    exclusionEnd(); // nothing is left hidden if this runs between a begin and its end
    casterExclusion.begin = null;
    casterExclusion.end = null;
  };

  // M6 sun shadow (`knobs.shadow`): the near cascade map is three's; its framebuffer and depth texture come from public GL queries after binding its render target, kept while the
  // target is the same object (three reallocates a map only on a size change or after it was freed).
  let shTarget: unknown = null;
  let shFb: WebGLFramebuffer | null = null;
  let shTex: WebGLTexture | null = null;
  const shSun = [0, 1, 0];
  const shRecv = { texture: null as unknown as WebGLTexture, map: acgl2ShadowRecord.map, sun: shSun, strength: 0, offset: 0, bias: 0 };
  const shadowStep = (a: Acgl2Instance): void => {
    const rec = acgl2ShadowRecord;
    if (!shadowWanted(handle.knobs) || !a.drawShadowCasters || !a.setShadowReceiver || !rec.valid || rec.target === null || !drawsFrame()) return;
    const r = host.renderer!;
    if (rec.target !== shTarget) {
      shTarget = rec.target; shFb = null; shTex = null;
      const gl = r.getContext() as WebGL2RenderingContext;
      const prev = r.getRenderTarget();
      try {
        r.setRenderTarget(rec.target as THREE.WebGLRenderTarget);
        shFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        // A depth TEXTURE attachment (the map is sampled), not a renderbuffer: the type says which the name is.
        const isTex = gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE) === gl.TEXTURE;
        shTex = isTex ? gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) as WebGLTexture | null : null;
      } finally { r.setRenderTarget(prev); }
    }
    if (!shFb || !shTex) return;
    if (a.drawShadowCasters(shFb, rec.size, rec.map) < 0) return; // nothing was cleared or drawn: no receiver, the frame is the knob-off frame
    shSun[0] = rec.sx; shSun[1] = rec.sy; shSun[2] = rec.sz;
    shRecv.texture = shTex; shRecv.strength = rec.strength; shRecv.offset = rec.offset; shRecv.bias = rec.bias;
    a.setShadowReceiver(shRecv);
    rec.drawn = true;
  };

  const readFramebuffer = deps.readFramebuffer ?? ((): WebGLFramebuffer | null => {
    const gl = host.renderer!.getContext();
    return gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  });

  /** The root-level detach (`?acgl2detach=1`): the knob, no sun shadow pass this frame (its casters read the parts' matrices), no light outside the subtree. */
  const canDetach = (root: THREE.Object3D): boolean =>
    handle.knobs.objects.detach === true && (!shadowPassGate.on || threeOffOn()) && !handle.knobs.noPorted && deps.objects?.holdsLight?.(root) !== true;
  /** The knob side of the batch skip (`detach` or `batchSkip`): it does not depend on the shadow pass (the casters are the parts) and not on a light holder (the root stays visible, so its light carrier stays lit). A detached root is always batch-skipped. */
  const batchSkipKnob = (): boolean => (handle.knobs.objects.detach === true || handle.knobs.objects.batchSkip === true) && !handle.knobs.noPorted;
  /** The frame-level part of `skipsBatch`, asked once per batch walk: acgl2 draws this frame and its object feed is attached. */
  const skipsBatchOpen = (): boolean => handle.enabled && drawsFrame() && objectState === 'attached' && batchSkipKnob();
  const hidesEmptyBatches = (): boolean => handle.knobs.objects.batchEmpty === true && skipsBatchOpen();
  const skipsBatchRoot = (root: THREE.Object3D): boolean => deps.objects!.feed.drewRoot(root);
  const skipsBatch = (root: THREE.Object3D): boolean => skipsBatchOpen() && skipsBatchRoot(root);
  const revealBatch = (keep: (root: THREE.Object3D) => boolean): void => {
    try { deps.objects?.batchReveal?.(keep); } catch (err) { log('[acgl2] batch reveal threw', err); }
  };
  const never = (): boolean => false;
  /** `threeOffGate`: this page's frames are drawn by acgl2 alone (the knob, and the hook is the one in the scene host). */
  const threeOffActive = (): boolean => handle.knobs.threeOff === true && host.worldDrawHook === hook;
  threeOffGate.active = threeOffActive;

  /**
   * The world draw hook. Whatever throws inside a frame, the frame is never left to escape into the render loop (it would throw again on every frame with no notice): an error that
   * is not an `Acgl2FrameError` (a throw from a cell hub update, the viewer light, a root list, `invalidateGlState`, a clear) fails the install like one, once: blank world and the notice.
   */
  function hook(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, plain: () => void): void {
    try {
      hookBody(renderer, scene, camera, plain);
    } catch (err) {
      // After the first failure every frame is a clear: a clear that keeps throwing must not rebuild the notice plate each frame, so only the first failure is reported.
      if (failure === null) fail(`hook threw: ${err instanceof Error ? err.message : String(err)}`, err);
    }
  }

  function hookBody(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, plain: () => void): void {
    const a = instance;
    drewLastFrame = false; // set again below only when this frame is drawn to the end
    const threeOff = handle.knobs.threeOff === true || contextLost; // a lost device is a clear as well: three does not draw the world in its place
    acgl2ShadowRecord.drawn = false; // set again by shadowStep when acgl2 clears and draws its casters this frame; read between frames (live.ts casterShadowsLive)
    // Three draws the frame when: acgl2 is off, the context is lost, the view is not outdoors, or the camera lacks the world mirror
    // (acgl2's winding assumes it; every real camera has it, CORE.18). Under `knobs.threeOff` nothing is handed to three: the frame is a clear.
    if (!handle.enabled || !a || contextLost || !(cellState === 'attached' || deps.outdoors()) || !inputs.mirrored) {
      handle.frameMs = 0;
      copyStats(handle.stats, ZERO_STATS);
      if (!threeOff) revealBatch(never); // the batch left out what acgl2 drew last frame: three draws this one (under threeOff nothing is handed back: three draws nothing)
      deps.worldParticles?.release(); // a frame three draws alone: its own emitters draw (nothing dropped across the toggle)
      deps.horizon?.release(); // ... and its own horizon ring
      deps.markers?.release(); // ... and its own world markers
      deps.skyGradient?.release(); // ... and its own sky gradient
      deps.skyClouds?.release(); // ... and its own cloud detail
      deps.skyDetail?.release(); // ... and its own sky detail
      deps.skyVeil?.release(); // ... and its own Veil
      if (threeOff) {
        // Nothing acgl2 can draw this frame (not built, a lost context, a view without a feed): the matrix walk and a clear, no three draw.
        try {
          drawAcgl2FrameThreeOff({ renderer, scene, camera, acgl2: null, sky: false, input: (srgb, sky) => inputs.build(srgb, sky), readFramebuffer, now });
          noteThreeOffFrame();
        } catch (err) {
          // A lost device ignores GL calls and is restored (or fails) on its own event; any other throw from the clear is the install failing, once.
          if (contextLost) log('[acgl2] threeOff clear threw', err);
          else if (failure === null) fail(`clear threw: ${err instanceof Error ? err.message : String(err)}`, err);
        }
        return;
      }
      plain(); // reached only with acgl2 switched off by hand (`acDebug.setAcgl2(false)`) on a handle that started three-in-the-frame, which only a test rig builds: the page's handle starts three off
      return;
    }
    // When the world is full acgl2 keeps the blocks nearest this one: the landblock under the camera (the player's, as the camera follows it).
    if (a.setFocus) {
      const e = camera.matrixWorld.elements;
      const id = (((Math.floor(e[12] / 192) & 0xff) << 24) | ((Math.floor(e[14] / 192) & 0xff) << 16) | 0xffff) >>> 0;
      if (id !== lastFocus) { lastFocus = id; try { a.setFocus(id); } catch (err) { log('[acgl2] setFocus threw', err); } }
    }
    // The cell frame: the host's visibility rules have run (this is inside the draw); acgl2 gets the snapshot, and three's main pass skips the drawables of every cell acgl2 draws.
    let ported: readonly THREE.Object3D[] = !threeOff && feedState === 'attached' && !handle.knobs.noPorted ? deps.roots.ported() : NO_ROOTS;
    if (cellState === 'attached' && deps.cells) {
      deps.cells.hub.update(deps.cells.sources, camera, ++cellFrameNo);
      if (a.setViewerLight && deps.cells.viewerLight) {
        const on = deps.cells.viewerLight(viewerOut), v = viewerOut;
        a.setViewerLight(on, v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7]);
      }
    }
    // The server objects: posed into acgl2 now (before beginFrame), and only the ones it drew are hidden from three. Only with the world fed (an object acgl2
    // drew with no world loaded is filed nowhere), and a throw in the feed itself takes every object back out of acgl2 and leaves them all on three.
    a.setWideParts?.(handle.knobs.objects.feedFx !== false); // M6: read every frame like listFix, so the A/B arm flips it live; before the object update so a part posed this frame is filed under the right mode
    a.setListFix?.(handle.knobs.objects.listFix !== false); // H12: read every frame, so the A/B arm can flip it live; independent of the object feed (static landscape parts only)
    let objectsDrawn = false;
    if (objectState === 'attached' && deps.objects && feedState === 'attached' && !handle.knobs.noPorted) {
      a.setDynFeed?.(handle.knobs.objects.dynFeed ?? 0); // H4: read every frame, so the A/B arm can flip it live
      try { deps.objects.feed.update(++objectFrameNo, handle.knobs.objects); objectsDrawn = true; } catch (err) {
        log('[acgl2] object feed update threw', err);
        try { deps.objects.feed.release(); } catch { /* the feed forgets its books regardless */ }
      }
    }
    // The looping statics: stepped before beginFrame by retail's own gate (drawn or not), then hidden from three only while acgl2 draws the world.
    let staticsDrawn = false;
    const held = deps.statics && feedState === 'attached' && !handle.knobs.noPorted ? a.statics : null;
    if (held && a.updateStatics) {
      // A throw leaves the band at its last pose, and acgl2 still draws every held object from it, so three's copies stay hidden either way.
      try { a.updateStatics(now() * 0.001); } catch (err) { log('[acgl2] updateStatics threw', err); }
      staticsDrawn = true;
    }
    // The object batch left out the roots acgl2 drew last frame (`detaches`): put back the ones this frame does not detach (acgl2 did not draw them, or the knob, the shadow pass or a light says no).
    if (!threeOff && deps.objects?.batchReveal) {
      const feed = deps.objects.feed;
      const ok = objectsDrawn && ported !== NO_ROOTS;
      revealBatch(ok && batchSkipKnob() ? (root) => feed.drewRoot(root) : never);
    }
    // Only a frame acgl2 took: after a build or setCellFrame that threw, acgl2 draws an old frame and the snapshot is half built, so three keeps its cells.
    if (!threeOff && ported !== NO_ROOTS && (cellState === 'attached' || objectsDrawn || staticsDrawn)) {
      hidden.length = 0;
      for (const o of ported) hidden.push(o);
      if (cellState === 'attached' && deps.cells && deps.cells.hub.lastFrameTaken) deps.cells.drawables(deps.cells.hub.lastFrame, hidden);
      if (objectsDrawn) deps.objects!.feed.drawables(hidden, handle.knobs.objects.detach === true ? canDetach : undefined);
      if (staticsDrawn) deps.statics!.drawables(held!, hidden);
      ported = hidden;
    }
    // The world emitters: three stepped its systems already (the frame loop); acgl2 draws them from here on, or three does (the knob).
    if (deps.worldParticles) {
      try { deps.worldParticles.frame(handle.knobs.particles ? a.particles ?? null : null); } catch (err) {
        log('[acgl2] world particles threw', err);
        try { deps.worldParticles.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    // The horizon ring: three's installer already ran its hook (the root's visibility is this frame's); acgl2 draws the sectors in `drawOpaque`, and three's main pass leaves the root out.
    if (deps.horizon) {
      let ringRoot: THREE.Object3D | null = null;
      try { ringRoot = deps.horizon.frame(handle.knobs.horizon ? a.horizon ?? null : null); } catch (err) {
        log('[acgl2] horizon ring threw', err);
        try { deps.horizon.release(); } catch { /* the adopter forgets its books regardless */ }
      }
      if (ringRoot && !threeOff) {
        if (ported !== hidden) { hidden.length = 0; for (const o of ported) hidden.push(o); ported = hidden; }
        hidden.push(ringRoot);
      }
    }
    // The world markers: the overlays moved their three meshes already (the frame loop); acgl2 draws them from here on (after its alpha pass), and three's main pass leaves those meshes out.
    // Under `knobs.threeOff` three draws nothing, so the markers are acgl2's whatever the knob says and nothing is left out of three's pass (the adopter's list is a scratch one).
    if (deps.markers) {
      const sink = threeOff ? MARKER_SCRATCH : hidden;
      if (threeOff) sink.length = 0;
      if (!threeOff && ported !== hidden) { hidden.length = 0; for (const o of ported) hidden.push(o); ported = hidden; }
      const mark = sink.length;
      try { deps.markers.frame(handle.knobs.markers || threeOff ? a.markers ?? null : null, sink); } catch (err) {
        log('[acgl2] world markers threw', err);
        sink.length = mark; // what a throw half-queued is not acgl2's: three keeps drawing it
        try { deps.markers.release(); } catch { /* the adopter forgets its books regardless */ }
      }
    }
    // M6: the Enhanced layers acgl2 draws itself. The `clouds` layer is acgl2's while its knob is on (the default; `?acgl2skyclouds=0` is the diagnostic opt-out) and the instance has the detail to hand (an older core lacks it).
    // Under threeOff the knobs are forced on, as the markers' are: three has no sky pass to keep a layer in, so a layer acgl2 can draw is acgl2's.
    portedLayers.clouds = deps.skyClouds !== undefined && (handle.knobs.skyClouds || threeOff) && a.sky?.cloud != null;
    portedLayers.sky = deps.skyVeil !== undefined && (handle.knobs.skyVeil || threeOff) && a.sky?.veil != null;
    portedLayers.skydetail = deps.skyDetail !== undefined && (handle.knobs.skyDetail || threeOff) && a.sky?.detail != null && typeof a.sky.setDisc === 'function';
    // threeOff: the sky objects are acgl2's whatever Enhanced layer is on (a layer acgl2 does not draw is absent), and `threeSky` has no three draw to fall back on.
    let skyPivotsNow = threeOff ? (deps.roots.skyPivots?.(ALL_LAYERS_PORTED) ?? null) : handle.knobs.threeSky ? null : (deps.roots.skyPivots?.(portedLayers) ?? null);
    if (deps.skyClouds && (cloudsAdopted || (portedLayers.clouds && skyPivotsNow !== null))) {
      let verdict: 'off' | 'taken' | 'refused' = 'off';
      try {
        verdict = deps.skyClouds.frame(portedLayers.clouds && skyPivotsNow !== null ? a.sky!.cloud! : null);
      } catch (err) {
        log('[acgl2] sky cloud detail threw', err);
        verdict = 'refused';
        try { deps.skyClouds.release(); } catch { /* the adopter forgets its books regardless */ }
      }
      cloudsAdopted = verdict === 'taken';
      // A patched cloud layer acgl2 cannot mirror: only three's pre-pass draws the detail, so the whole sky goes back to three for this frame.
      if (verdict === 'refused' && !threeOff) skyPivotsNow = null; // threeOff: the layer is absent this frame, the sky objects stay acgl2's
    }
    if (deps.skyVeil && (veilAdopted || (portedLayers.sky && skyPivotsNow !== null))) {
      let verdict: 'off' | 'taken' | 'refused' = 'off';
      try {
        verdict = deps.skyVeil.frame(portedLayers.sky && skyPivotsNow !== null ? a.sky!.veil! : null);
      } catch (err) {
        log('[acgl2] sky veil threw', err);
        verdict = 'refused';
        try { deps.skyVeil.release(); } catch { /* the adopter forgets its books regardless */ }
      }
      veilAdopted = verdict === 'taken';
      // A Veil acgl2 cannot mirror (a debug probe on, or data it cannot copy): only three draws it, so the whole sky goes back to three for this frame.
      if (verdict === 'refused' && !threeOff) skyPivotsNow = null; // threeOff: the layer is absent this frame, the sky objects stay acgl2's
    }
    if (deps.skyDetail && (detailAdopted || (portedLayers.skydetail && skyPivotsNow !== null))) {
      let verdict: 'off' | 'taken' | 'refused' = 'off';
      try {
        verdict = deps.skyDetail.frame(portedLayers.skydetail && skyPivotsNow !== null ? (a.sky as SkyDetailTarget) : null);
      } catch (err) {
        log('[acgl2] sky detail threw', err);
        verdict = 'refused';
        try { deps.skyDetail.release(); } catch { /* the adopter forgets its books regardless */ }
      }
      detailAdopted = verdict === 'taken';
      // A baked disc acgl2 cannot hold (its arrays are full): only three's pre-pass draws the baked moon, so the whole sky goes back to three for this frame.
      if (verdict === 'refused' && !threeOff) skyPivotsNow = null; // threeOff: the layer is absent this frame, the sky objects stay acgl2's
    }
    // M6: the gradient under the sky objects. acgl2 takes it only while it draws the objects above it AND three's pre-pass would hold nothing else (the Veil is a scene child listed in
    // `roots.sky()`; a script emitter three built sits under a sky anchor): then three's pre-pass is a bare clear. Any other frame the gradient stays in three's pre-pass, as before.
    let skyTakeover = false;
    // `legacyPrepass` renders the sky roots through the world scene (the arm `acgl2-legacy`), so the takeover would draw the gradient twice: never together. With the knob off and nothing
    // adopted last frame there is nothing to hand back, so the adopter is not called at all (a call per frame for nothing).
    if (deps.skyGradient) {
      // threeOff: there is no three pre-pass for the gradient to share, so nothing three could still draw (`skyThreeLeft`) and no legacy pre-pass to double it.
      const take = (handle.knobs.sky || threeOff) && skyPivotsNow !== null && (threeOff || (!handle.knobs.legacyPrepass && (deps.roots.skyThreeLeft?.(veilAdopted) ?? true) === false));
      if (take || gradAdopted) {
        try {
          skyTakeover = deps.skyGradient.frame(take ? a.skyGradient ?? null : null) !== null;
        } catch (err) {
          log('[acgl2] sky gradient threw', err);
          skyTakeover = false;
          try { deps.skyGradient.release(); } catch { /* the adopter forgets its books regardless */ }
        }
        gradAdopted = skyTakeover;
      }
    }
    if (deps.skyWeather) {
      try { camera.getWorldPosition(camPos); deps.skyWeather.frame(a as unknown as SkyWeatherTarget, camPos.toArray(camArr), now(), skyPivotsNow !== null); } catch (err) { log('[acgl2] sky weather threw', err); }
    }
    if (threeOff) {
      try {
        const res = drawAcgl2FrameThreeOff({
          renderer, scene, camera, acgl2: a, sky: skyPivotsNow !== null,
          input: (srgb, sky) => inputs.build(srgb, sky), readFramebuffer, now,
          stopAfter: handle.knobs.stopAfter, gpuProbe: handle.knobs.gpuProbe,
          overlay: deps.overlay, onOverlayError: (err) => log('[acgl2] overlay threw', err),
          shadow: () => shadowStep(a),
        });
        noteThreeOffFrame();
        handle.frameMs = res.frameMs;
        copyStats(handle.stats, a.stats);
        drewLastFrame = true;
      } catch (err) {
        if (!(err instanceof Acgl2FrameError)) throw err;
        fail(err.message, err.cause); // the frame is already cleared; the hook stays, so every frame after is a clear
      }
      return;
    }
    try {
      const res = drawAcgl2Frame({
        renderer, scene, camera, acgl2: a,
        sky: deps.roots.sky(),
        acglVeil: veilAdopted ? (deps.roots.veil?.() ?? null) : null,
        skyScene: handle.knobs.legacyPrepass ? null : skyScene,
        acglSkyPivots: skyPivotsNow,
        skyTakeover,
        // Never hide a root acgl2 is not feeding: without the world feed acgl2 draws no world and three must keep it.
        ported,
        stopAfter: handle.knobs.stopAfter,
        gpuProbe: handle.knobs.gpuProbe,
        setVisible: deps.setVisible,
        input: (srgb, sky) => inputs.build(srgb, sky),
        readFramebuffer, emptyScene, now,
        shadow: () => shadowStep(a),
      });
      handle.frameMs = res.frameMs;
      copyStats(handle.stats, a.stats);
      drewLastFrame = true;
    } catch (err) {
      if (!(err instanceof Acgl2FrameError)) throw err;
      fail(err.message, err.cause);
      // no three.js frame in its place: the failed frame stays as it is and every frame after is a clear
    }
  }

  const setEnabled = (on: boolean): boolean => {
    if (disposed) return false;
    drewLastFrame = false; // the switch flipped either way: the next drawn frame sets it again
    if (!on) {
      wanted = false;
      handle.enabled = false;
      handle.frameMs = 0;
      copyStats(handle.stats, ZERO_STATS);
      if (host.worldDrawHook === hook) host.worldDrawHook = null;
      deps.skyWeather?.release(); // its emitters live in the instance: they go quiet with the frames (the sink declines until acgl2 draws again)
      deps.worldParticles?.release(); // the world emitters go back to three's draw
      deps.horizon?.release(); // and the horizon ring
      deps.markers?.release(); // and the world markers
      deps.skyGradient?.release(); // and the sky gradient
      deps.skyClouds?.release(); // and the cloud detail
      deps.skyDetail?.release(); // and the sky detail
      deps.skyVeil?.release(); // and the Veil
      releaseExclusion();
      tunnel.forget(); // the instance goes with the switch: so does its tunnel viewport (the next draw builds a new one)
      views.closeAll(true); // the views' figures take band rows the world feed shares: give them back (the next open builds them again)
      try { instance?.clearCellFrame?.(); } catch (err) { log('[acgl2] clearCellFrame threw', err); } // frames stop: its last cell frame must not outlive them
      try { deps.objects?.feed.release(); } catch (err) { log('[acgl2] object feed release threw', err); } // frames stop: its objects are taken back out (the next enable builds them again)
      return false;
    }
    wanted = true;
    expose();
    // threeOff: the hook is in before the module arrives, so the frames meanwhile are clears and not three draws.
    if (handle.knobs.threeOff) host.worldDrawHook = hook;
    if (!factory) { loadFactory(); return false; } // applied when the module arrives
    if (!build()) return false;
    handle.enabled = true;
    host.worldDrawHook = hook;
    claimExclusion();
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
  const onLost = (): void => { contextLost = true; drewLastFrame = false; deps.notice?.(ACGL2_FAILURE_NOTICE); }; // the feed's last-frame pick data is gone with the context
  const onRestored = (): void => {
    // The shadow map's framebuffer and depth texture were looked up in the old context: forget them, the next shadow step looks them up again.
    shTarget = null; shFb = null; shTex = null;
    const a = instance;
    if (!a) { contextLost = false; if (failure === null) deps.notice?.(null); return; }
    try {
      a.restoreContext();
      const linkFail = a.finishPrograms();
      if (linkFail) throw new Error(`program link failed after restore: ${linkFail}`);
      host.renderer?.resetState();
      contextLost = false;
      if (failure === null) deps.notice?.(null); // the device is back and acgl2 draws again
    } catch (err) {
      fail(`context restore failed: ${err instanceof Error ? err.message : String(err)}`, err);
      contextLost = false; // the instance is dead: every frame is a clear behind the notice
    }
  };
  canvas?.addEventListener('webglcontextlost', onLost);
  canvas?.addEventListener('webglcontextrestored', onRestored);

  // The module is imported on the FIRST enable, never at install: a debug page with the switch off pays nothing (no chunk fetch, no parse).
  if (deps.startEnabled ?? deps.choice?.renderer === 'acgl2') setEnabled(true);

  return {
    handle,
    creatureViews: views,
    portalTunnel: tunnel,
    skipsBatch,
    skipsBatchOpen,
    hidesEmptyBatches,
    threeDrawsNothing: threeOffActive,
    drewFrame: () => drewLastFrame,
    skipsBatchRoot,
    worldReady: {
      readiness: () => (instance && handle.enabled && !contextLost ? instance.readiness?.() ?? null : null),
      settle: () => {
        const a = instance;
        if (!a || !handle.enabled || contextLost || !a.settleUploads) return;
        try { a.invalidateGlState(); a.settleUploads(); } catch (err) { log('[acgl2] settleUploads threw', err); } finally { host.renderer?.resetState(); } // the uploads issued raw GL
      },
    },
    setEnabled,
    info: () => ({
      enabled: handle.enabled, wanted, moduleLoaded: factory !== null, built: instance !== null,
      healthOk: instance ? instance.health.ok : null, failure, worldFeed: feedState, cellFeed: cellState, objectFeed: objectState, objects: deps.objects ? deps.objects.feed.counts : null, contextLost, feed: hub.counts,
      world: instance?.world ? { liveBlocks: instance.world.liveBlocks, partLimit: instance.world.partLimit } : null,
      models: instance?.lib ? { ...instance.lib.stats, degraded: instance.lib.degradedList() } : null,
      textureArrays: instance?.textures ? instance.textures.summary() : null,
    }),
    dispose() {
      setEnabled(false);
      disposed = true;
      canvas?.removeEventListener('webglcontextlost', onLost);
      canvas?.removeEventListener('webglcontextrestored', onRestored);
      hub.detach();
      deps.cells?.hub.detach();
      deps.objects?.feed.detach();
      if (threeOffGate.active === threeOffActive) threeOffGate.active = null;
      try { instance?.dispose(); } catch { /* tearing down */ }
      instance = null;
      const bag = deps.debugBag();
      if (bag[ACGL2_HANDLE_KEY] === handle) delete bag[ACGL2_HANDLE_KEY];
    },
  };
}
