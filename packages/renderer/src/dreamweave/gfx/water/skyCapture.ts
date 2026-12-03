/**
 * Enhanced water (Medium and High): the real sky reflection. A 128 px cube of the sky as the frame draws it, around the
 * camera, which the tier-2/3 water shader samples along its world reflect vector (water/patch.ts dwWaSkyAt) in place of
 * the fog-colour gradient.
 *
 * What it draws: the haze probe's layer list (env.skyGradient(), env.skyObjects(), the Veil root), borrowed through
 * sky/capture.ts SkyCaptureView with the water options: the Veil's stars kept at the cube's own pixel scale, and weather
 * pivots, skyTracked anchors, after-world objects and non-Veil Points left out (rain domes scroll at about 2 UV/s and
 * would strobe at this refresh rate). The sun and moon discs stay in (owner ruling, plan section 8).
 *
 * The target matches the frame's scene target (GfxPipeline; haze/probe.ts does the same): `colorSpace` sRGB,
 * `internalFormat` RGBA8, `isXRRenderTarget`, so the sky programs compile as in the frame and the stored bytes are
 * display-encoded, the space the water shader mixes in. No depth buffer: only the gradient sphere depth-tests, and it
 * draws first. A cube render target is sampled by the raw world direction (WebGLCubeRenderTarget sets
 * isRenderTargetTexture, so three's own env maps use flipEnvMap 1 on it): no flip.
 *
 * Refresh (WaterSkySchedule, by the sky's own cloud clock, so freezeTimeOfDay pins it): a cycle starts when the clock has
 * advanced WATER_SKY_CYCLE_S since the last one and renders one face per frame (faces 0..5 in six frames); a FULL refresh
 * (all six faces in one frame) on the first capture, a sky-signature change (day group, sky group identity, Veil present,
 * weather, environs override), a time-of-day step over WATER_SKY_TOD_JUMP, the clock running backwards, or the camera
 * moving over WATER_SKY_MOVE_M in one frame. Mipmaps are generated on face 5 only, as three's CubeCamera.update does.
 *
 * Program compiles are gated, as the High mirror's are. The live fullMs (the slowest full refresh so far) read 0.7 ms
 * after the first noon capture, 5.2 ms after the first High one, 9.4 ms after the first night one, and no later capture
 * of an already-seen look raised it (stills7, 2026-12-03). Hypothesis, not measured per face (no GPU here): each rise was
 * a frame paying three's synchronous program compile for materials drawn into the cube target for the first time (the
 * High sky's programs, then the moons and stars at night). So before a
 * capture frame renders, the visible materials (id and version) and the light signature are checked against the ones
 * already compiled (no allocation). Anything new starts `compileAsync` with the cube target bound (so the programs are
 * the ones the capture will draw with) and renders nothing: the old cube stays bound (before the first cube, dwWaSkyOn
 * stays 0 and the gradient shows). Later capture frames poll; the compile is done when its promise has settled AND every
 * program three holds for each of its materials (`properties.get(m).programs`) reports isReady. The promise alone is not
 * enough: three polls `currentProgram`, which the main frame overwrites with its own variant (its own light set) of a
 * shared material, so it can settle while the capture's variant is still linking. The first capture frame after that
 * does the full refresh. Programs already linked (three keeps them per material, while the capture itself is rebuilt on
 * every Classic round trip and preset change) are known in the same frame, so a rebuilt capture renders at once; that
 * also keeps gfx-ab's one-task A/B honest, since no promise can settle inside its single synchronous capture task. A compile still in flight after WATER_SKY_COMPILE_TIMEOUT_S renders anyway and counts toward
 * WATER_SKY_MAX_FAILURES. A material hidden and shown again (the Veil at dawn and dusk) is still known and costs no
 * frame. Without KHR_parallel_shader_compile (Firefox has none, main.ts PERF.firefox-cover-compile-stall) the gate is
 * off: every link then blocks the main thread wherever it runs, so waiting a frame would only add latency.
 * `compileMs` is the slowest synchronous part of a gate compile (compileAsync's own call). `lastFullMs` beside
 * `fullMs` tells a steady full refresh from the slowest one. gfx-ab's warm waits on `pendingCompiles` (WARM_PENDING_JS), so its
 * one-task A/B still compares a finished cube. The renders themselves are synchronous. Renderer state it restores: render target, cube face, mip level, xr.enabled, autoClear and its
 * colour/depth/stencil flags, clear colour and alpha, and `info.render` (the frame's telemetry counts only the world).
 *
 * No allocation per frame: the layer list, the sources object, the options, the face list and the report are reused.
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import { SkyCaptureView, type SkyCaptureOptions, type SkyCaptureSources } from '../sky/capture.js';
import { veilRootIn } from '../sky/index.js';

/** Cube edge in texels (about 0.7 degrees per texel). */
export const WATER_SKY_SIZE = 128;
/** A refresh cycle starts when the cloud clock has advanced this far (seconds) since the last one. */
export const WATER_SKY_CYCLE_S = 0.5;
/** A time-of-day step (0..1 of a day) larger than this between two frames is a full refresh. */
export const WATER_SKY_TOD_JUMP = 0.01;
/** A camera move (metres) larger than this between two frames is a full refresh (a teleport). */
export const WATER_SKY_MOVE_M = 100;

/** Consecutive failed captures after which the capture gives up (the weight stays 0 until the capture is rebuilt). */
export const WATER_SKY_MAX_FAILURES = 3;

/**
 * Seconds a capture compile may stay in flight before the capture stops waiting and renders anyway (paying the link
 * wait in that frame); each such timeout counts toward WATER_SKY_MAX_FAILURES.
 */
export const WATER_SKY_COMPILE_TIMEOUT_S = 2;
/** The extension that lets a program link off the main thread (three: WebGLProgram.isReady polls it). */
export const WATER_SKY_PARALLEL_COMPILE_EXT = 'KHR_parallel_shader_compile';

/** three's per-material id (declared on Material at runtime, missing from its type). */
function matId(m: THREE.Material): number { return (m as unknown as { id: number }).id; }

/** What a frame renders: all six faces, one face, or nothing. */
export type WaterSkyStep = 'full' | 0 | 1 | 2 | 3 | 4 | 5 | 'none';

/** When the cube refreshes (pure: tests drive it with plain numbers). */
export class WaterSkySchedule {
  private has = false;
  private lastT = 0;
  private lastTod = 0;
  private lastGroup = 0;
  private lastSig = 0;
  private camX = 0; private camY = 0; private camZ = 0;
  /** Cloud time the last cycle (or full refresh) started at. */
  private cycleT = 0;
  /** The next face of the running cycle, or -1 when no cycle runs. */
  private face = -1;

  /** The step for this frame (and records it as done). */
  next(cloudTime: number, tod: number, group: number, signature: number, camX: number, camY: number, camZ: number): WaterSkyStep {
    const dx = camX - this.camX, dy = camY - this.camY, dz = camZ - this.camZ;
    const full = !this.has || group !== this.lastGroup || signature !== this.lastSig
      || Math.abs(tod - this.lastTod) > WATER_SKY_TOD_JUMP || cloudTime < this.lastT
      || dx * dx + dy * dy + dz * dz > WATER_SKY_MOVE_M * WATER_SKY_MOVE_M;
    this.has = true;
    this.lastT = cloudTime; this.lastTod = tod; this.lastGroup = group; this.lastSig = signature;
    this.camX = camX; this.camY = camY; this.camZ = camZ;
    if (full) { this.cycleT = cloudTime; this.face = -1; return 'full'; }
    if (this.face < 0 && cloudTime - this.cycleT >= WATER_SKY_CYCLE_S) { this.cycleT = cloudTime; this.face = 0; }
    if (this.face < 0) return 'none';
    const f = this.face as 0 | 1 | 2 | 3 | 4 | 5;
    this.face = f === 5 ? -1 : f + 1;
    return f;
  }

  /** Forget everything (the next call is a full refresh). */
  reset(): void { this.has = false; this.face = -1; }
}

/** The renderer surface the capture uses (structural, so tests pass a stub). */
export type WaterSkyRenderer = Pick<THREE.WebGLRenderer,
  'info' | 'getRenderTarget' | 'setRenderTarget' | 'getActiveCubeFace' | 'getActiveMipmapLevel' | 'render' | 'compileAsync'
  | 'properties' | 'extensions'
  | 'getClearColor' | 'getClearAlpha' | 'setClearColor' | 'getDrawingBufferSize' | 'getPixelRatio'
> & { autoClear: boolean; autoClearColor: boolean; autoClearDepth: boolean; autoClearStencil: boolean; xr: { enabled: boolean } };

/** Where the capture writes: the shared water uniforms (water/uniforms.ts dwWaSkyCube, dwWaSkyOn). */
export interface WaterSkySink {
  readonly cube: THREE.IUniform<THREE.Texture | null>;
  readonly on: THREE.IUniform<number>;
}

/** Why the last `before` did or did not capture. */
export type WaterSkyReason =
  | 'captured' | 'held' | 'probe' | 'off' | 'switch' | 'no-sky' | 'sky-hidden' | 'sealed' | 'nowater' | 'override' | 'camera'
  /** The capture's programs are compiling (compileAsync): nothing rendered, the old cube kept. */
  | 'compiling'
  /** A capture threw: the next frame retries in full; after WATER_SKY_MAX_FAILURES in a row the capture stays off. */
  | 'error';

/** `__ac.gfxDebug.info().water.sky`. */
export interface WaterSkyReport {
  reason: WaterSkyReason;
  /** Full six-face refreshes so far. */
  refreshes: number;
  /** Faces rendered so far (full refreshes count six). */
  faces: number;
  /** This frame's capture CPU time (ms, 0 on a frame with no face). */
  cpuMs: number;
  /** The slowest full refresh so far (ms). */
  fullMs: number;
  /** The latest full refresh (ms). */
  lastFullMs: number;
  /** 1 while a program compile for the capture is in flight (gfx-ab's warm waits for 0). */
  pendingCompiles: number;
  /** The slowest synchronous part of a gate compile so far (ms): compileAsync's own call, before its wait. */
  compileMs: number;
  /** Compiles that ran past WATER_SKY_COMPILE_TIMEOUT_S (the capture then rendered anyway). */
  compileTimeouts: number;
  /** Compiles started so far (one per new visible material and light set). */
  compiles: number;
  size: number;
}

export interface WaterSkyCaptureOptions {
  readonly sink: WaterSkySink;
  /** True when the field has a water block (water/index.ts reads the field summaries, cached by field version). */
  readonly waterPresent: () => boolean;
  readonly size?: number;
  /** Clock for the CPU timings (tests). */
  readonly now?: () => number;
}

/** The water switches the capture reads (water/index.ts debug switches). */
export interface WaterSkySwitches {
  /** `waterSkyCapture` (on as shipped): off = the gradient, no capture. */
  capture: boolean;
  /** `waterSkyProbe`: the faces clear magenta and nothing is drawn, so a capture shows whether the cube reaches the frame. */
  probe: boolean;
  /** `waterSkyFullRate`: six faces every frame (cost measurement). */
  fullRate: boolean;
  /**
   * `waterSkyWallClock` (gfx-ab harness): the schedule runs on the wall clock instead of the sky's cloud clock. gfx-ab
   * freezes the time of day, which holds the cloud clock (SkyboxRenderer), so without it the cost phase would see no
   * refresh cycle at all and read the shipped capture's cost as near zero.
   */
  wallClock: boolean;
  /**
   * `waterSkySyncCompile` (gfx-ab harness, captures only): no compile gate, so a capture draws at once and three links any
   * new program inside the draw. gfx-ab's capture task is one synchronous page call, where no compile can finish: a
   * variant there that needs a program its warm did not leave linked (live water-live10: night `medium` after
   * `fx:waterdetail`, both night scenes) would otherwise show the gradient. Load timing only, never a frame's content.
   */
  syncCompile: boolean;
}

interface InfoRender { calls: number; triangles: number; points: number; lines: number; frame: number }

const PROBE_COLOR = new THREE.Color(1, 0, 1);

export class WaterSkyCapture {
  private readonly sw: WaterSkySwitches = { capture: true, probe: false, fullRate: false, wallClock: false, syncCompile: false };
  /** Captures that threw in a row; at WATER_SKY_MAX_FAILURES the capture is dead. */
  private failures = 0;
  private dead = false;
  /**
   * Programs known compiled for the capture: material id -> version, valid for the light signature `compiledLights`
   * (NaN: none yet). A light set change makes every program new; a material hidden again is still known.
   */
  private readonly compiled = new Map<number, number>();
  private compiledLights = Number.NaN;
  private compiling = false;
  /** The compile in flight: its materials and their versions, its light signature, its start (ms), its promise settled. */
  private pendingMats: THREE.Material[] = [];
  private pendingVersions: number[] = [];
  private pendingLights = 0;
  private compileStart = 0;
  private compileSettled = false;
  /** Bumped on dispose and on a timeout, so a late promise from an abandoned compile changes nothing. */
  private compileGen = 0;
  /** Bound once: clears `programsReady` for a program still linking. */
  private programsReady = true;
  private readonly programVisit = (p: { isReady(): boolean }): void => { if (!p.isReady()) this.programsReady = false; };
  /** Set by a compile timeout: the frame's render must not reset the failure count it just raised. */
  private timedOut = false;
  /** This frame's visible materials (reused array) and light signature, filled by scanVisit. */
  private readonly seen: THREE.Material[] = [];
  private lights = 0;
  /** Bound once: records a visible drawable's material(s), or folds a light into the light signature. */
  private readonly scanVisit = (o: THREE.Object3D): void => {
    const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    if (m) {
      if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) this.seen.push(m[i]); } else this.seen.push(m);
    } else if ((o as THREE.Light).isLight === true) {
      this.lights = (Math.imul(this.lights, 31) + ((o as THREE.Light).type.length * 7 + (o as THREE.Light).type.charCodeAt(0))) | 0;
    }
  };
  readonly schedule = new WaterSkySchedule();
  readonly target: THREE.WebGLCubeRenderTarget;
  readonly cubeCamera: THREE.CubeCamera;
  readonly view = new SkyCaptureView('dw_water_sky_view');
  private readonly sink: WaterSkySink;
  private readonly waterPresent: () => boolean;
  private readonly now: () => number;
  private readonly size: number;
  private readonly rep: WaterSkyReport;
  /** Probe mode renders this (no layers, no lights): each face is the clear colour. */
  private readonly empty = new THREE.Object3D();
  // Reused per frame.
  private readonly layers: Array<THREE.Object3D | null> = [null, null, null];
  private readonly src: { layers: ReadonlyArray<THREE.Object3D | null>; ambient: THREE.AmbientLight | null; sun: THREE.DirectionalLight | null };
  private readonly starScale = { pixelRatio: 1 };
  private readonly opts: SkyCaptureOptions;
  private readonly at = new THREE.Vector3();
  private readonly buf = new THREE.Vector2();
  private readonly savedClear = new THREE.Color();
  private readonly counts: InfoRender = { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 };
  /** The cube holds a whole capture (until then dwWaSkyOn stays 0). */
  private ready = false;

  constructor(o: WaterSkyCaptureOptions) {
    this.sink = o.sink;
    this.waterPresent = o.waterPresent;
    this.now = o.now ?? (() => performance.now());
    this.size = o.size ?? WATER_SKY_SIZE;
    this.target = new THREE.WebGLCubeRenderTarget(this.size, {
      depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
    });
    this.target.texture.colorSpace = THREE.SRGBColorSpace;
    this.target.texture.internalFormat = 'RGBA8';
    (this.target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    this.cubeCamera = new THREE.CubeCamera(0.1, 1e6, this.target);
    // Set once: the face cameras' WebGL orientation (CubeCamera.update would do this on its first call; this class runs
    // its own face loop instead).
    this.cubeCamera.coordinateSystem = THREE.WebGLCoordinateSystem;
    this.cubeCamera.updateCoordinateSystem();
    this.empty.name = 'dw_water_sky_probe';
    this.src = { layers: this.layers, ambient: null, sun: null };
    this.opts = { stars: this.starScale, exclude: true };
    this.rep = { reason: 'off', refreshes: 0, faces: 0, cpuMs: 0, fullMs: 0, lastFullMs: 0, pendingCompiles: 0, compiles: 0, compileMs: 0, compileTimeouts: 0, size: this.size };
  }

  get switches(): Readonly<WaterSkySwitches> { return this.sw; }

  /**
   * Set debug switches. A change of `probe`, `capture` or `wallClock` makes the next frame a full refresh: under freezeTimeOfDay the
   * cloud clock stands still and no cycle would ever start, so gfx-ab's A/B needs the whole cube redrawn at once.
   */
  setSwitches(p: Partial<WaterSkySwitches>): void {
    const changed = (k: keyof WaterSkySwitches): boolean => p[k] !== undefined && p[k] !== this.sw[k];
    if (changed('probe') || changed('capture') || changed('wallClock')) this.schedule.reset();
    Object.assign(this.sw, p);
  }

  get texture(): THREE.CubeTexture { return this.target.texture as unknown as THREE.CubeTexture; }

  /** The face cameras, +x, -x, +y, -y, +z, -z (three's order). */
  get faceCameras(): readonly THREE.Camera[] { return this.cubeCamera.children as THREE.Camera[]; }

  report(): Readonly<WaterSkyReport> { return this.rep; }

  /**
   * True when every visible material of `root` has a compiled program for the current light set. Keyed by
   * material.version, which three itself bumps for a transparent DoubleSide material on each draw
   * (WebGLRenderer.js:1364, 2165): such a material reads as new each time and compiles again (a cached, linked
   * program, so the same-frame readiness check passes it at once).
   */
  private allCompiled(root: THREE.Object3D): boolean {
    this.seen.length = 0;
    this.lights = 17;
    root.traverseVisible(this.scanVisit);
    if (this.lights !== this.compiledLights) return false;
    for (let i = 0; i < this.seen.length; i++) {
      const m = this.seen[i];
      if (this.compiled.get(matId(m)) !== m.version) return false;
    }
    return true;
  }

  /**
   * True when every program three holds for each material of the compile in flight is linked. Not compileAsync's own
   * answer: three polls `properties.get(m).currentProgram`, which the main frame overwrites with ITS variant of the
   * material (another light set) once it draws it, so the promise can settle while the capture's variant still links.
   */
  private pendingReady(r: WaterSkyRenderer): boolean {
    this.programsReady = true;
    for (let i = 0; i < this.pendingMats.length && this.programsReady; i++) {
      const progs = (r.properties.get(this.pendingMats[i]) as { programs?: Map<string, { isReady(): boolean }> }).programs;
      if (progs) progs.forEach(this.programVisit);
    }
    return this.programsReady;
  }

  /**
   * Compile `root`'s programs for the capture before it draws them (cube target bound, as the render will have it).
   * Returns true when the capture must wait (nothing rendered this frame). Off without KHR_parallel_shader_compile:
   * there every link blocks the main thread wherever it happens, so waiting would only add latency.
   */
  private compileGate(r: WaterSkyRenderer, root: THREE.Object3D): boolean {
    if (this.sw.syncCompile || !r.extensions.has(WATER_SKY_PARALLEL_COMPILE_EXT)) {
      if (this.compiling) this.endCompile(); // a compile in flight is abandoned: its late promise changes nothing
      return false;
    }
    if (this.compiling) {
      if (this.compileSettled && this.pendingReady(r)) {
        this.markCompiled();
        this.endCompile();
      } else if (this.now() - this.compileStart >= WATER_SKY_COMPILE_TIMEOUT_S * 1000) {
        // Bounded: render anyway (this frame pays whatever link is left) and count it as a failure.
        this.endCompile();
        this.rep.compileTimeouts++;
        this.timedOut = true;
        if (++this.failures >= WATER_SKY_MAX_FAILURES) this.dead = true;
        return false;
      } else {
        return true;
      }
    }
    if (this.allCompiled(root)) return false;
    this.pendingMats = this.seen.slice(); // allocates once per compile, not per frame
    this.pendingVersions = this.pendingMats.map((m) => m.version);
    const prevTarget = r.getRenderTarget(), prevFace = r.getActiveCubeFace(), prevMip = r.getActiveMipmapLevel();
    let pending: Promise<unknown>;
    const t0 = this.now();
    try {
      r.setRenderTarget(this.target, 0, 0);
      pending = r.compileAsync(root, this.cubeCamera.children[0] as THREE.Camera);
    } finally {
      r.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    this.compileStart = this.now();
    this.rep.compileMs = Math.max(this.rep.compileMs, this.compileStart - t0);
    this.rep.compiles++;
    // Already linked (programs three made for another capture instance: the capture is rebuilt on every Classic round
    // trip and preset change, while three keeps each material's programs): render now. Without this a rebuilt capture
    // waits for a promise that cannot settle inside one synchronous gfx-ab capture task, and its A/B row shows the
    // gradient (live 2026-12-03 stills9: coast-noon fx:high-shed vs +waterSkyCapture=0 read max 0).
    this.pendingLights = this.lights;
    if (this.pendingReady(r)) { this.markCompiled(); this.endCompile(); return false; }
    this.compiling = true;
    this.compileSettled = false;
    this.rep.pendingCompiles = 1;
    const gen = this.compileGen;
    const settled = (): void => { if (gen === this.compileGen) this.compileSettled = true; };
    pending.then(settled, settled);
    return true;
  }

  /** The compile in flight's materials are linked for its light signature (a new signature forgets the old set). */
  private markCompiled(): void {
    if (this.pendingLights !== this.compiledLights) { this.compiled.clear(); this.compiledLights = this.pendingLights; }
    for (let i = 0; i < this.pendingMats.length; i++) this.compiled.set(matId(this.pendingMats[i]), this.pendingVersions[i]);
  }

  private endCompile(): void {
    this.compiling = false;
    this.compileSettled = false;
    this.compileGen++;
    this.pendingMats.length = 0;
    this.pendingVersions.length = 0;
    this.rep.pendingCompiles = 0;
  }

  private skip(reason: WaterSkyReason): void {
    this.rep.reason = reason;
    this.sink.on.value = 0;
    this.schedule.reset();
  }

  /** The frame hook's part: gates, schedule, faces, uniforms. `active` is water's ACTIVE level. */
  before(ctx: GfxFrameContext, active: number): void {
    const rep = this.rep;
    rep.cpuMs = 0;
    const env = ctx.env;
    if (active < 2) return this.skip('off');
    if (!this.sw.capture) return this.skip('switch');
    if (this.dead) return this.skip('error');
    const sky = env.skyObjects();
    if (!sky) return this.skip('no-sky');
    if (!sky.visible) return this.skip('sky-hidden');
    if (env.sealedInterior()) return this.skip('sealed');
    if (!this.waterPresent()) return this.skip('nowater');
    const cam = ctx.camera as THREE.PerspectiveCamera;
    if (cam.isPerspectiveCamera !== true) return this.skip('camera');
    if (env.fogOverrideActive()) {
      // As haze: no refresh during an environs override, the last cube faded out by the override's blend; the next
      // frame after it is a full refresh.
      this.schedule.reset();
      rep.reason = 'override';
      this.sink.on.value = this.ready ? Math.max(0, 1 - env.fogOverrideTransition()) : 0;
      return;
    }
    cam.updateWorldMatrix(true, false);
    const e = cam.matrixWorld.elements;
    const veil = ctx.scene ? veilRootIn(ctx.scene) : null;
    const sig = sky.id * 4 + (veil && veil.visible ? 2 : 0) + (env.weatherEnabled() ? 1 : 0);
    const clock = this.sw.wallClock ? this.now() / 1000 : env.cloudTime();
    let step = this.schedule.next(clock, env.timeOfDay(), env.dayGroup(), sig, e[12], e[13], e[14]);
    if (this.sw.fullRate) step = 'full';
    if (step !== 'none') {
      const t0 = this.now();
      const from = step === 'full' ? 0 : step, to = step === 'full' ? 5 : step;
      let waiting = false;
      try {
        this.at.set(e[12], e[13], e[14]);
        const r = ctx.renderer as unknown as WaterSkyRenderer;
        if (this.sw.probe) {
          this.renderFaces(r, this.empty, from, to, PROBE_COLOR);
        } else {
          this.layers[0] = env.skyGradient(); this.layers[1] = sky; this.layers[2] = veil;
          this.src.ambient = env.skyAmbient(); this.src.sun = env.sun();
          // The Veil's star splats in cube texels: frame focal length H / (2 tan(fov / 2)) device pixels against the cube
          // face's N / 2, so a star covers the same angle it does in the frame (veil.ts splatParams keeps its flux).
          r.getDrawingBufferSize(this.buf);
          const fFrame = this.buf.y / (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2));
          this.starScale.pixelRatio = fFrame > 0 ? r.getPixelRatio() * (this.size / 2) / fFrame : 0;
          this.view.begin(this.src as SkyCaptureSources, this.opts);
          try {
            waiting = this.compileGate(r, this.view.root);
            if (!waiting) this.renderFaces(r, this.view.root, from, to, env.skyBackground());
          } finally {
            this.view.end();
            this.layers[0] = null; this.layers[1] = null; this.layers[2] = null;
            this.src.ambient = null; this.src.sun = null;
          }
        }
      } catch (err) {
        // The schedule already counted this step as done: forget it, so the next frame retries in full instead of the
        // cube waiting for a cycle that may never complete (and a first capture that threw would leave the sky off for good).
        this.schedule.reset();
        this.sink.on.value = 0;
        rep.reason = 'error';
        this.timedOut = false;
        if (++this.failures >= WATER_SKY_MAX_FAILURES) this.dead = true;
        console.warn('[gfx water sky] capture failed', err);
        return;
      }
      if (waiting) {
        // Programs compiling: nothing rendered (and no success, so the failure count stands); the next frame after
        // they are ready redraws all six faces.
        this.schedule.reset();
        rep.reason = 'compiling';
        this.sink.on.value = this.ready ? 1 : 0;
        return;
      }
      // A render that followed a compile timeout is not a success: the timeout's failure stands.
      if (this.timedOut) this.timedOut = false; else this.failures = 0;
      const ms = this.now() - t0;
      rep.cpuMs = ms;
      rep.faces += to - from + 1;
      if (step === 'full') { rep.refreshes++; rep.fullMs = Math.max(rep.fullMs, ms); rep.lastFullMs = ms; this.ready = true; }
      this.sink.cube.value = this.texture;
    }
    rep.reason = this.sw.probe ? 'probe' : step === 'none' ? 'held' : 'captured';
    this.sink.on.value = this.ready ? 1 : 0;
  }

  /** Render faces `from..to` of `root` around `at`; mipmaps on face 5 only; every renderer state put back. */
  private renderFaces(r: WaterSkyRenderer, root: THREE.Object3D, from: number, to: number, clear: THREE.Color | null): void {
    const prevTarget = r.getRenderTarget(), prevFace = r.getActiveCubeFace(), prevMip = r.getActiveMipmapLevel();
    const xr = r.xr.enabled;
    const autoClear = r.autoClear, autoClearColor = r.autoClearColor, autoClearDepth = r.autoClearDepth, autoClearStencil = r.autoClearStencil;
    r.getClearColor(this.savedClear);
    const clearAlpha = r.getClearAlpha();
    const info = r.info.render as InfoRender, c = this.counts;
    c.calls = info.calls; c.triangles = info.triangles; c.points = info.points; c.lines = info.lines; c.frame = info.frame;
    const tex = this.target.texture;
    try {
      r.xr.enabled = false;
      r.autoClear = true; r.autoClearColor = true; r.autoClearDepth = true; r.autoClearStencil = true;
      if (clear) r.setClearColor(clear, 1);
      this.cubeCamera.position.copy(this.at);
      this.cubeCamera.updateMatrixWorld();
      const cams = this.cubeCamera.children as THREE.Camera[];
      for (let f = from; f <= to; f++) {
        // three generates a render target's mipmaps at the end of render(): only once every face is defined.
        tex.generateMipmaps = f === 5;
        r.setRenderTarget(this.target, f, 0);
        r.render(root, cams[f]);
      }
    } finally {
      tex.generateMipmaps = true;
      r.setRenderTarget(prevTarget, prevFace, prevMip);
      r.xr.enabled = xr;
      r.autoClear = autoClear; r.autoClearColor = autoClearColor; r.autoClearDepth = autoClearDepth; r.autoClearStencil = autoClearStencil;
      r.setClearColor(this.savedClear, clearAlpha);
      info.calls = c.calls; info.triangles = c.triangles; info.points = c.points; info.lines = c.lines; info.frame = c.frame;
    }
  }

  /** The frame hook's `after`: nothing outside the Enhanced frame samples the cube. */
  after(): void { this.sink.on.value = 0; }

  dispose(): void {
    this.endCompile();
    this.compiled.clear();
    this.compiledLights = Number.NaN;
    this.sink.on.value = 0;
    if (this.sink.cube.value === this.texture) this.sink.cube.value = null;
    this.target.dispose();
  }
}
