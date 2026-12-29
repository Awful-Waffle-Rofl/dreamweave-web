import { WorldCanvas } from './WorldCanvas.js';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { worldCameraLens } from '@ac/world-geom/cameraMatrices.js';
import { renderPixelRatio, renderAdaptConfig, contextAntialias, minRenderPixelRatio } from './RenderScale.js';
import { DynamicResolution } from './DynamicResolution.js';
import { AdaptiveGate } from '@ac/world-geom/adaptiveGate.js';
import { sampleCanvasLuma, type LumaScratch } from './CanvasLuma.js';
import { isDreamWeave } from '../dreamweave/edition.js';
import { sampleLumaAsync } from '../dreamweave/perf/asyncLuma.js';
import type { LumaSample } from '../telemetry/WorldReporter.js';
import { skyFog as sharedFog, setFogColorHex, type SkyFogRecord } from '@ac/world-geom/records/skyLight.js';

/** Retail `Render::znear` (globals.tsv: 0.1; SetFOVRad resets it to 0.1). */
export const RETAIL_ZNEAR = 0.1;
/** Retail `Render::zfar` (globals.tsv: 4000). */
export const RETAIL_ZFAR = 4000;

export interface SceneManagerConfig {
  fov?: number;
  near?: number;
  far?: number;
  clearColor?: number;
  fogColor?: number;
  fogNear?: number;
  fogFar?: number;
  /** The fog record this scene switches (default: the shared one the frame reads). */
  fogRecord?: SkyFogRecord;
}

/**
 * SceneManager - sets up and manages the scene graph, the world camera and the world canvas.
 *
 * The scene and the camera record are always available (they work without WebGL). The world canvas (`renderer`, a three-free WorldCanvas that owns the WebGL2 context acgl2
 * draws on) is created only when a canvas is provided (browser context).
 *
 * C14z: there is no scene graph at all (C13c emptied it of the world, C14z of the sky stack): nothing is drawn from a node. What the world draw needs of the manager is the camera
 * record, the world canvas and `backdrop`, the clear colour the sky's tick writes (`worldDrawHook` hands it to acgl2's host).
 */
export class SceneManager {
  /**
   * The world camera (C13a): pose, lens and every matrix, three-free. Written here (`publishCameraPose`, `applyGameFov`); every reader reads it
   * (see records/camera.ts for the list). There is no three camera: the mouse pick unprojects through this record (dreamweave/acgl2/pick.ts `aimPickCaster`).
   */
  readonly cameraRecord = new CameraRecord();
  /** The world canvas and its GL context (three-free, scene/WorldCanvas.ts); null until `initRenderer`. */
  renderer: WorldCanvas | null = null;
  readonly clearColor: number;
  /**
   * The clear colour while the fog is off (raw display-encoded components, 0..1): linked to the sky's `backdrop` (main.ts), which its tick rewrites from the DAT every frame; the
   * constructor's `clearColor` until then. Null: black.
   */
  backdrop: { readonly r: number; readonly g: number; readonly b: number } | null;

  private aspect: number = 1;
  /**
   * CORE.18.b — the Config "Field of View" preference in degrees (retail
   * Render.FieldOfView, default 90 = SmartBox m_fGameFOV π/2). It is NOT the
   * camera's vertical angle: see applyGameFov.
   */
  private gameFovDeg: number;
  /**
   * The distance fog's switch (the fog values live in the sky fog record, `@ac/world-geom/records/skyLight`; SkyboxRenderer ticks them). The record's `on` is
   * "there is a fog, the DisableDistanceFog CharacterOption (0x30, FAITHFUL.490) has not turned it off, and Map View has not hidden it". The values keep ticking
   * while it is off, so re-enabling shows the current fog.
   *
   * DECOMP.environs-ambient-additive - the server EnvironChange override is NOT a scene-level fog swap + second ambient light: retail keeps it in
   * LScape (m_override_*), blends the landscape fog and ambient toward it on the sky ticks, and the override ambient REPLACES the day ambient. It
   * lives in SkyboxRenderer.setEnvironOverride, which writes the one fog record and the one ambient light.
   *
   * CORE.18.b.a.a.a.a.a - RenderDeviceD3D::SetFFFogSystemDisabled (SmartBox::DisableFogging, set by the Map View camera): no fog is drawn at all while
   * set, whatever the distance / environ fog state.
   */
  private fogSystemDisabled = false;
  /** The DisableDistanceFog option is off (fog allowed). */
  private fogOptionOn = true;
  /** The scene was built with a fog (a config fog colour): without one there is nothing to switch on. */
  private readonly hasFog: boolean;
  private readonly fogRec: SkyFogRecord;

  private publishFogOn(): void {
    this.fogRec.on = this.hasFog && this.fogOptionOn && !this.fogSystemDisabled;
  }

  /** FAITHFUL.490 - toggle distance fog. */
  setFogEnabled(enabled: boolean): void {
    this.fogOptionOn = enabled;
    this.publishFogOn();
  }

  /** CORE.18.b.a.a.a.a.a - SmartBox::DisableFogging(on) (Map View). */
  setFogSystemDisabled(disabled: boolean): void {
    if (disabled === this.fogSystemDisabled) return;
    this.fogSystemDisabled = disabled;
    this.publishFogOn();
  }

  /** The fog system is disabled (Map View). */
  get isFogSystemDisabled(): boolean { return this.fogSystemDisabled; }

  constructor(config?: SceneManagerConfig) {
    // FAITHFUL.605 — default vertical FOV is 90°, not an invented 75°. ACE's
    // SmartBox.GameFOV = 1.5707963705062866f (float32 of pi/2 rad = 90 deg,
    // PlayerPhysicsUpdatedCallback) and the decompiled EoL client's
    // SmartBox::SetDefaultFov both source the retail default from this value.
    const fov = config?.fov ?? 90;
    const near = config?.near ?? RETAIL_ZNEAR;
    // DECOMP.camera-far-plane — retail Render::zfar = 4000 (globals.tsv
    // .data static; PrimD3DRender::SetFOVInternal @ 0059ab40 builds the
    // projection from Render::znear 0.1 / Render::zfar). GameSky::Draw
    // @ 00506ff0 draws the sky alone at zfar × 4 (SkyboxRenderer scales the
    // camera-centred sky set into this frustum instead).
    const far = config?.far ?? RETAIL_ZFAR;

    this.gameFovDeg = fov;
    this.baseNear = near;
    // CORE.18 — the world is built with AC (x,y,z) → three (x,z,y), a
    // reflection; the world camera carries the one compensating mirror (the record's projection).
    this.clearColor = config?.clearColor ?? 0x87ceeb; // sky blue

    // Default camera position: slightly above ground, looking forward (identity orientation); the lens is the constructor's, at aspect 1.
    this.cameraRecord.setPose(0, 10, 0, 0, 0, 0, 1);
    this.cameraRecord.setLens(fov, 1, near, far);
    this.cameraRecord.update();

    // Background handled by SkyboxRenderer's sky sphere.
    // Set clear color as fallback (visible if sky sphere doesn't cover viewport).
    this.backdrop = { r: ((this.clearColor >> 16) & 255) / 255, g: ((this.clearColor >> 8) & 255) / 255, b: (this.clearColor & 255) / 255 };

    // Fog for distance fade: the initial values of the fog record (SkyboxRenderer ticks them from the sky keyframes).
    this.fogRec = config?.fogRecord ?? sharedFog;
    this.hasFog = config?.fogColor !== undefined;
    if (config?.fogColor !== undefined) {
      setFogColorHex(this.fogRec, config.fogColor);
      this.fogRec.near = config.fogNear ?? 100;
      this.fogRec.far = config.fogFar ?? 1500;
    }
    this.publishFogOn();

    // CORE.17.e — the world carries NO undriven light. Outdoors every lumen
    // comes from the RegionDesc SkyTimeOfDay curve via SkyboxRenderer (retail
    // LScape::set_landscape_lighting / SmartBox::SetWorldAmbientLight); the
    // white 0.25 ambient "floor" and 0.8 directional that used to live here
    // never dimmed. CORE.17.q — sealed interiors carry no placeholder either.
    // DECOMP.environs-ambient-additive — nor does the EnvironChange override
    // add one: it replaces the SkyboxRenderer ambient (setEnvironOverride).
  }

  /**
   * Create the world canvas's WebGL2 context on `canvas` (stencil: building portal punches, world/PortalPunch.ts, mask the terrain).
   * This must be called in a browser context.
   * PERF.render-adapt - a software-rendered context has no MSAA (RenderScale.ts).
   */
  initRenderer(canvas: HTMLCanvasElement): void {
    this.renderer = new WorldCanvas(canvas, contextAntialias());
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.resize(canvas.clientWidth, canvas.clientHeight);
  }

  /**
   * PERF.render-adapt — dynamic resolution (DynamicResolution.ts), created on
   * the first resize when RenderScale's config turns it on; null otherwise,
   * and then the renderer keeps devicePixelRatio exactly as before.
   */
  dynamicResolution: DynamicResolution | null = null;
  /** Distance rule P10: the gate dynamic resolution's draw-distance steps go through (main.ts feeds it once per frame, beside the Adaptive Degrade one). */
  readonly distanceStepGate = new AdaptiveGate();
  /** DreamWeave hook (dreamweave/gfx/install.ts): what dynamic resolution sheds before the pixel ratio. Null = nothing. */
  frameShed: { shed(): boolean; restore(): boolean } | null = null;
  /** The world's draw-distance steps changed (main.ts applies them under the player's own setting). */
  onDrawDistanceSteps: ((steps: number) => void) | null = null;

  private devicePixelRatio(): number {
    const d = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
    return Number.isFinite(d) && d > 0 ? d : 1;
  }

  /** The adapted pixel ratio for the current size (dynamic resolution on). */
  private adaptPixelRatio(width: number, height: number): number {
    const cfg = renderAdaptConfig();
    const dpr = this.devicePixelRatio();
    const min = minRenderPixelRatio(dpr, cfg.software);
    if (!this.dynamicResolution) {
      let lastSteps = 0;
      this.dynamicResolution = new DynamicResolution({
        max: dpr, min,
        // Software rendering starts at ~1280×720 of pixels instead of full.
        start: renderPixelRatio(dpr, width, height, cfg.software),
        gate: this.distanceStepGate,
        shed: () => this.frameShed?.shed() ?? false,
        restore: () => this.frameShed?.restore() ?? false,
        onChange: (ratio, steps) => {
          this.renderer?.setPixelRatio(ratio);
          if (steps !== lastSteps) { lastSteps = steps; this.onDrawDistanceSteps?.(steps); }
        },
      });
    } else {
      this.dynamicResolution.setBounds(min, dpr);
    }
    return this.dynamicResolution.ratio;
  }

  /**
   * Resize the renderer and update camera aspect ratio.
   */
  resize(width: number, height: number): void {
    this.aspect = width / height;
    this.applyGameFov();
    // PERF.render-adapt — the buffer follows dynamic resolution; the canvas
    // keeps its CSS size. With adaptation off (automation) nothing here runs.
    if (this.renderer && renderAdaptConfig().dynamic) this.renderer.setPixelRatio(this.adaptPixelRatio(width, height));
    this.renderer?.setSize(width, height);
  }

  /** CORE.18.b — set the Config Field of View preference (degrees) and re-project. */
  setGameFov(deg: number): void {
    this.gameFovDeg = deg;
    this.applyGameFov();
  }

  /** The Config Field of View preference currently applied (degrees). */
  get gameFov(): number { return this.gameFovDeg; }

  /**
   * CORE.18.b — retail derives the world camera's VERTICAL angle from the
   * preference and the viewport aspect every frame:
   * Render::SetFOVRad(m_fGameFOV / (aspect − 0.1)) (RetailCamera.ts). An
   * out-of-range result is rejected and the previous projection kept.
   */
  private applyGameFov(): void {
    // The lens maths is three-free (@ac/world-geom cameraMatrices.ts worldCameraLens); null keeps the previous projection.
    const lens = worldCameraLens(this.gameFovDeg, this.aspect, this.baseNear, this.viewDistanceRatio);
    const rec = this.cameraRecord;
    // The far plane is kept (haze moves it, through the record); the aspect always follows the viewport.
    rec.setLens(lens !== null ? lens.fovDeg : rec.fovDeg, this.aspect, lens !== null ? lens.near : rec.near, rec.far);
    rec.update();
  }

  /**
   * C13a - the main camera update's writer: publish the frame's final viewer pose (position and unit quaternion, the rig's clipped viewer) to the camera record, derive its
   * matrices. Every reader of the camera reads the record, so this is called once per frame after the viewer is final and before any reader runs.
   */
  publishCameraPose(x: number, y: number, z: number, q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }): void {
    const rec = this.cameraRecord;
    rec.setPose(x, y, z, q.x, q.y, q.z, q.w);
    rec.update();
  }

  /** The un-zoomed near plane (constructor config or RETAIL_ZNEAR). */
  private baseNear: number;

  /** SmartBox::SetOverrideFovDistance as g / v; null restores the game's own projection. */
  private viewDistanceRatio: number | null = null;

  /**
   * The teleport fades zoom the world view by overriding its view-plane
   * distance (gmSmartBoxUI::UseTime → SmartBox::SetOverrideFovDistance;
   * PortalSpaceModel.ts). `ratio` = the game's distance / the override.
   */
  setViewDistanceRatio(ratio: number | null): void {
    if (ratio === this.viewDistanceRatio) return;
    this.viewDistanceRatio = ratio;
    this.applyGameFov();
  }

  /**
   * Render one frame.
   *
   * BUG.hidden-canvas-gpu-backlog — the world canvas stays `visibility:
   * hidden` through pre-play (char select, char create, the login gate: see
   * main()), and retail draws no SmartBox world there. A hidden canvas is
   * never presented, so nothing paces its frames: drawing it every
   * requestAnimationFrame queued GPU work faster than a slow GPU (SwiftShader)
   * executes it, and the backlog grew for as long as char select stayed up
   * (68 s of it after ~2 min). The next synchronous GPU call, the portal-space
   * renderer's context creation at login, then waited it all out on the main
   * thread (a 3.5-minute world entry with the streamed AC1999 world, whose
   * world packs keep char select up longest). A hidden canvas skips the draw.
   */
  private pendingCaptures: Array<(jpeg: string | null) => void> = [];

  /** A screenshot is waiting for a frame (the background beat draws one even while the window is covered). */
  get capturePending(): boolean { return this.pendingCaptures.length > 0; }

  /** BUG.dungeon-login-black — a luma sample waiting for the next world render (scene/CanvasLuma.ts); one at a time. */
  private pendingLuma: ((sample: LumaSample | null) => void) | null = null;
  private lumaScratch: HTMLCanvasElement | null = null;

  /**
   * BUG.dungeon-login-black — the luma of the next frame the world draws, read right after its render (no draw:
   * never called). A newer request replaces a waiting one, which gets null.
   */
  requestLumaSample(done: (sample: LumaSample | null) => void): void {
    const prev = this.pendingLuma;
    this.pendingLuma = done;
    prev?.(null);
  }

  private flushLuma(): void {
    const done = this.pendingLuma;
    this.pendingLuma = null;
    if (!done) return;
    // DreamWeave (PERF.async-luma-check): the same sample with no wait for the card; `done` comes a few frames later.
    if (isDreamWeave() && this.renderer) { sampleLumaAsync(this.renderer, done); return; }
    let sample: LumaSample | null = null;
    if (typeof document !== 'undefined') {
      this.lumaScratch ??= document.createElement('canvas');
      sample = sampleCanvasLuma(this.renderer?.domElement, this.lumaScratch as unknown as LumaScratch);
    }
    done(sample);
  }

  /**
   * AGENT.hosted-mcp-connector — the next frame the game draws, as a JPEG (base64, no data: prefix,
   * at most 1024 wide). Read right after that frame's render, in the same task, so the WebGL buffer
   * still holds it (no preserveDrawingBuffer) and the camera, sky and lights are the frame's own: a
   * render of our own between frames drew a half-set-up scene. Null when no frame comes within
   * `timeoutMs` (the world hidden: char select, portal space).
   *
   * `worldCovered` is passed ONLY by a norender page (main.ts), where no frame is ever drawn on its own and the wait is long (20 s):
   * with it, a hidden world canvas (char select, the Disconnected screen: render() skips the draw) or a portal-space tunnel over the
   * world (main.ts skipWorldDraw) answers null at once instead of holding the caller for `timeoutMs`. Without it (every other page)
   * the capture waits as it always did: a frame may still come within the default 1500 ms. A capture that times out is taken back
   * out of the queue in both cases, so a lapsed screenshot never leaves `capturePending` true (every beat would then take the draw path).
   */
  captureNextFrame(timeoutMs = 1500, worldCovered?: () => boolean): Promise<string | null> {
    if (worldCovered && (this.renderer?.domElement?.style?.visibility === 'hidden' || worldCovered())) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (v: string | null) => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        const i = this.pendingCaptures.indexOf(finish);
        if (i >= 0) this.pendingCaptures.splice(i, 1);
        resolve(v);
      };
      this.pendingCaptures.push(finish);
      timer = setTimeout(() => finish(null), timeoutMs);
    });
  }

  private flushCaptures(): void {
    const waiting = this.pendingCaptures.splice(0);
    const src = this.renderer?.domElement;
    let jpeg: string | null = null;
    if (src?.width) {
      const scale = Math.min(1, 1024 / src.width);
      const out = document.createElement('canvas');
      out.width = Math.round(src.width * scale);
      out.height = Math.round(src.height * scale);
      out.getContext('2d')?.drawImage(src, 0, 0, out.width, out.height);
      jpeg = out.toDataURL('image/jpeg', 0.75).replace(/^data:image\/jpeg;base64,/, '');
    }
    for (const w of waiting) w(jpeg);
  }

  /** DreamWeave hook (dreamweave/gfx/install.ts): wraps the world draw, whichever path it takes. Null = the plain draw. */
  frameHook: ((world: WorldCanvas, draw: () => void) => void) | null = null;
  /**
   * DreamWeave acgl2 (dreamweave/acgl2/install.ts): draws the world frame; installed at boot, so it is null only before the install runs or after it is disposed (then
   * nothing is drawn). A frame acgl2 cannot draw is a clear. The backdrop is the clear colour the hook reads.
   */
  worldDrawHook: ((world: WorldCanvas, backdrop: { readonly r: number; readonly g: number; readonly b: number } | null) => void) | null = null;
  private readonly drawWorld = (): void => {
    if (this.worldDrawHook && this.renderer) {
      this.worldDrawHook(this.renderer, this.backdrop);
    }
  };

  private framePresented = false;
  /**
   * The world canvas holds a frame the player has seen or can see: set by a draw, cleared when the
   * canvas is hidden again. False while the canvas has never been drawn into (hidden pre-play, or
   * shown at login but not yet drawn), and GameUI mounts the portal-space tunnel ahead of the loop's pass there (showPortalSpace).
   */
  get worldFramePresented(): boolean { return this.framePresented; }

  render(): void {
    if (this.renderer?.domElement?.style?.visibility === 'hidden') {
      this.skipDraw();
      return;
    }
    if (this.frameHook && this.renderer) this.frameHook(this.renderer, this.drawWorld);
    else this.drawWorld();
    if (this.renderer) this.framePresented = true;
    if (this.pendingCaptures.length) this.flushCaptures();
    if (this.pendingLuma) this.flushLuma();
  }

  /**
   * Show or hide the world canvas. Hidden through every pre-world screen (char
   * select, char create, the Disconnected screen), which are opaque 2D layouts
   * with no SmartBox world behind them: retail CPlayerSystem::ExecuteLogOff @
   * 0055d780 drops the world on logout. render() draws nothing while hidden.
   * PERF.charselect-after-logout-renders-world: logout used to leave the canvas
   * revealed, so the whole world scene kept drawing behind char select.
   */
  setWorldShown(shown: boolean): void {
    const style = this.renderer?.domElement?.style;
    if (style) style.visibility = shown ? 'visible' : 'hidden';
    if (!shown) this.framePresented = false;
  }

  /** A frame with the world hidden (retail SmartBox::hidden - the portal-space tunnel covers it): no draw. The camera's matrices are the record's, current since the frame's pose publish. */
  skipDraw(): void {
    // nothing to keep current: no scene graph (C14z)
  }
}
