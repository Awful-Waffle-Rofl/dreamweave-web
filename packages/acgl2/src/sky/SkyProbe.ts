/**
 * The sky probe (Enhanced effects port F2): acgl2's own sky, rendered into a small cube texture from the camera position, one face per frame, on a cadence.
 *
 * Two later consumers read it (neither is wired here): far haze (a 16 px cube about every 1 s, the old `haze/probe.ts` `HAZE_PROBE_SIZE` / `HAZE_PROBE_PERIOD_S`) takes the
 * sky colour along the view ray at the horizon band, and enhanced water (a 128 px cube about every 0.5 s, the old `water/skyCapture.ts` `WATER_SKY_SIZE` / `WATER_SKY_CYCLE_S`)
 * takes the real sky along its reflect vector. `SKY_PROBE_HAZE` and `SKY_PROBE_WATER` carry those constants; any other size and period works.
 *
 * What a face draws (the gradient alone when the core has no sky yet, before `attachDats`): what `Acgl2.drawSky(t, 0)` draws, minus the weather carriers' particle layers: the sky gradient sphere, then the sky objects of pass 0 in object order (the base sky,
 * the cloud layers, the sun and moon discs, the Veil), with the lighting and fog of the frame's own Frame block. Pass 1 (the after-world objects: the weather sheet) is never drawn.
 * `excludeWeather` also leaves the pass-0 weather objects out (the old water capture's rule: a rain dome scrolls at about 2 UV/s and would strobe at a refresh of a few Hz).
 * The Veil's star points are splats sized in the frame's device pixels, so in a small face they saturate it (the old haze probe measured the night horizon going from about
 * (27..40, 26..38, 46..54) to about (245, 240, 247) with them); `stars` says what to do: 'hide' (the haze rule), 'scaled' (the splat scaled to the face's own texel size, the water rule) or `{ pixelRatio }`.
 *
 * ---- The convention a consumer samples with -------------------------------------------------------------------------------------
 * `texture` is a GL cube map (RGBA8, display-encoded values: the space the fog and the frame mix in), and it is sampled by the raw WORLD direction of acgl2's own frame (Y up,
 * camera-relative positions: `normalize(rel)` of any fragment), with no flip and no remap, exactly as `HorizonRing`'s `u_hazeCube` is. The faces are authored in the GL cube convention
 * (GLES 3.0 table 3.19: face +X has sc = -rz, tc = -ry, ma = rx, and so on), a mirror of the host's mirrored view. A face is therefore drawn with the proper rotation of the GL convention
 * (`SKY_PROBE_FACE_FORWARD` / `SKY_PROBE_FACE_UP`, `skyProbeFaceView`) and the pipelines take CW as the front face (`ExecPipeline.frontCw`): the meshes are wound for the mirrored image, where they are CCW.
 * `tests/verify-acgl2-sky-probe.ts` pins the view of every face against the spec table, and the GL smoke (`tools/lib/acgl2-smoke-page.ts`) compares real pixels of a face with the sky drawn the
 * normal way in the same direction.
 *
 * ---- The Frame block ------------------------------------------------------------------------------------------------------------
 * A face needs its own view and projection, and the sky shaders read both from the Frame block. The probe owns a second one-row `FrameUbos` (the way a scene viewport does) and writes the face's
 * `proj * viewRotation` into it with the frame's sun, ambient, fog and clock copied from the world's last Frame input (`World.frameUboInput`); `outputSrgb` is always true (the cube holds
 * display-encoded bytes). A face clears to `FrameInput.skyProbeClear` (the colour the host cleared its own frame to: fog, else the scene background, else black), or the fog colour / black when the host does not say.
 * Alpha: sky objects blend with alpha factors that follow their colour factors, so the cube's alpha is not guaranteed 1: read `.rgb`. The world's own Frame block is never rewritten, and is bound again when the face is done. Near and far are the old `CubeCamera(0.1, 1e6)`: the sky never reads depth, so they only clip.
 *
 * ---- Cadence --------------------------------------------------------------------------------------------------------------------
 * `SkyProbeSchedule` is the old `WaterSkySchedule` with its six-face "full" step removed (a refresh must never land as a six-face spike): a cycle of six faces, ONE per frame, starts when the
 * sky's cloud clock (`SkyFrameInput.cloudUvTime`, so a frozen time of day pins it) has advanced `periodS` since the last cycle started. A cycle RESTARTS from face 0 at once on the first step, a day-group
 * or sky-signature change, a time-of-day step over 0.01, the clock running backwards, a camera move over 100 m in one frame (a teleport; the old `WATER_SKY_TOD_JUMP`, `WATER_SKY_MOVE_M`), or `invalidate()`.
 * A frozen cloud clock (the debug time-of-day freeze holds it) never advances `periodS`, so a probe with a period above zero draws its first cycle and then never refreshes; a zero period draws a face every frame.
 * The cube keeps its old faces while a restarted cycle refills it (as the old capture kept the old cube bound), so `ready` stays true once all six faces have been drawn once.
 *
 * ---- Driving it -----------------------------------------------------------------------------------------------------------------
 * `Acgl2.createSkyProbe(opts)` makes one; `Acgl2.drawSky(t, 0)` steps every probe at its end (after its own pass-0 draws, with a `FrameInput.sky`, on a frame the sky draws), then rebinds the host's target
 * and the world's Frame block. ONE face per frame across ALL probes (they take turns), so a haze probe and a water probe together cost what one does. A face puts back what it changed: the host's scissor test
 * (box untouched) and, through the state cache, the draw framebuffer; it takes no face while RASTERIZER_DISCARD is on (the host's gpuProbe arms). No probe, no step: nothing is allocated, bound or drawn. The first step after a context restore rebuilds the GL objects (`ready` is false until all six faces are drawn again).
 *
 * Allocation: a frame allocates nothing once the objects exist (the doubles go through typed arrays, README "Allocation rules").
 */
import type { Executor } from '../draw/Executor.js';
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { ProgramSet } from '../gl/ProgramSet.js';
import { FrameUbos, type FrameUboInput } from '../gl/Ubo.js';
import { TEX_UNIT_SKY_VEIL } from '../gl/Units.js';
import type { SkyGradient } from './SkyGradient.js';
import type { SkyFrameInput, SkyPass, SkyProbeDraw } from './SkyPass.js';
import type { SkyVeilHost } from './SkyVeil.js';
import { linkInFlight } from '../gl/LinkQueue.js';

/** WebGL2 RASTERIZER_DISCARD (absent from the WebGL1 context type). The host's gpuProbe 'discard' arm sets it: a face would draw nothing. */
const RASTERIZER_DISCARD = 0x8c89;

/** How the Veil's star points draw in a face: not at all, scaled to the face's texels, or at a fixed splat pixel ratio. */
export type SkyProbeStars = 'hide' | 'scaled' | { readonly pixelRatio: number };

export interface SkyProbeOptions {
  /** Cube edge in texels. */
  size: number;
  /** Seconds of the sky's cloud clock between the starts of two refresh cycles. */
  periodS: number;
  /** Generate mip levels after the last face of a cycle (the old water cube did, for a rough reflection). Default false. */
  mipmaps?: boolean;
  /** Default 'hide'. */
  stars?: SkyProbeStars;
  /** Leave the pass-0 weather objects out. Default false. */
  excludeWeather?: boolean;
}

/** Far haze's probe (old `haze/probe.ts:25-31`: 16 px, refreshed about every second, no stars, nothing else left out). */
export const SKY_PROBE_HAZE: Readonly<SkyProbeOptions> = Object.freeze({ size: 16, periodS: 1.0, stars: 'hide' as const, excludeWeather: false });
/** Enhanced water's capture (old `water/skyCapture.ts:54-56`: 128 px, a cycle about every 0.5 s, mip levels, stars at the face's own scale, weather left out). */
export const SKY_PROBE_WATER: Readonly<SkyProbeOptions> = Object.freeze({ size: 128, periodS: 0.5, mipmaps: true, stars: 'scaled' as const, excludeWeather: true });

/** A time-of-day step (0..1 of a day) larger than this between two frames restarts the cycle (old `WATER_SKY_TOD_JUMP`, `HAZE_PROBE_TOD_JUMP`). */
export const SKY_PROBE_TOD_JUMP = 0.01;
/** A camera move (metres) larger than this in one frame restarts the cycle (a teleport; old `WATER_SKY_MOVE_M`). */
export const SKY_PROBE_MOVE_M = 100;
/** The face camera's clip planes (old `new THREE.CubeCamera(0.1, 1e6, target)`, haze/probe.ts): the sky never reads depth, so they only clip. */
export const SKY_PROBE_NEAR = 0.1;
export const SKY_PROBE_FAR = 1e6;

/** GL cube face order: +X, -X, +Y, -Y, +Z, -Z (`TEXTURE_CUBE_MAP_POSITIVE_X + face`). */
export const SKY_PROBE_FACE_FORWARD: ReadonlyArray<readonly [number, number, number]> = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
/** The up vector of each face camera in the GL cube convention (the image is stored upside down for the side faces: row 0 is `tc = -1`). */
export const SKY_PROBE_FACE_UP: ReadonlyArray<readonly [number, number, number]> = [[0, -1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, -1, 0]];

/** The view of face `face` (column-major 4x4 into `out`, f64): the rotation of a look-along-forward camera with the face's up; no translation (the world is camera-relative). */
export function skyProbeFaceView(face: number, out: Float64Array): Float64Array {
  const f = SKY_PROBE_FACE_FORWARD[face], u0 = SKY_PROBE_FACE_UP[face];
  // s = f x up (camera right), u = s x f (camera up); the view's rows are s, u, -f.
  const sx = f[1] * u0[2] - f[2] * u0[1], sy = f[2] * u0[0] - f[0] * u0[2], sz = f[0] * u0[1] - f[1] * u0[0];
  const ux = sy * f[2] - sz * f[1], uy = sz * f[0] - sx * f[2], uz = sx * f[1] - sy * f[0];
  out.fill(0);
  out[0] = sx; out[4] = sy; out[8] = sz;
  out[1] = ux; out[5] = uy; out[9] = uz;
  out[2] = -f[0]; out[6] = -f[1]; out[10] = -f[2];
  out[15] = 1;
  return out;
}

/** A 90 degree, aspect 1 perspective projection (column-major f64 into `out`, GL clip z in [-1, 1]). */
export function skyProbeProjection(near: number, far: number, out: Float64Array): Float64Array {
  out.fill(0);
  out[0] = 1; out[5] = 1; out[10] = (far + near) / (near - far); out[11] = -1; out[14] = (2 * far * near) / (near - far);
  return out;
}

/** The six face views (module constant: a face never changes). */
const FACE_VIEWS: Float64Array[] = [0, 1, 2, 3, 4, 5].map((i) => skyProbeFaceView(i, new Float64Array(16)));

/** `SkyProbeSchedule.in` slots: the doubles of a step go in through the typed array (a double argument to a call that is not inlined allocates, README "Allocation rules"). */
export const SCHED_T = 0, SCHED_TOD = 1, SCHED_X = 2, SCHED_Y = 3, SCHED_Z = 4, SCHED_PERIOD = 5;
/** `SkyProbeSchedule.last` holds the previous step's SCHED_T..SCHED_Z and, in this slot, the clock the running (or last) cycle started at. */
const CYCLE_T = 5;

/** When the cube refreshes: pure, driven by plain numbers (tests drive it with the same inputs the probe gives). */
export class SkyProbeSchedule {
  /** This step's doubles (SCHED_*), written by the caller before `next`. */
  readonly in = new Float64Array(6);
  private readonly last = new Float64Array(6);
  private has = false;
  private lastGroup = 0;
  private lastSig = 0;
  /** The next face of the running cycle, or -1 when no cycle runs. */
  private face = -1;
  /** Cycles restarted by a trigger (the first step counts). */
  restarts = 0;

  /** The face to render this frame (0..5), or -1 for none; records the step as done. `forced` restarts the cycle. */
  next(group: number, signature: number, forced: boolean): number {
    const i = this.in, l = this.last;
    const dx = i[SCHED_X] - l[SCHED_X], dy = i[SCHED_Y] - l[SCHED_Y], dz = i[SCHED_Z] - l[SCHED_Z];
    const restart = forced || !this.has || group !== this.lastGroup || signature !== this.lastSig
      || Math.abs(i[SCHED_TOD] - l[SCHED_TOD]) > SKY_PROBE_TOD_JUMP || i[SCHED_T] < l[SCHED_T]
      || dx * dx + dy * dy + dz * dz > SKY_PROBE_MOVE_M * SKY_PROBE_MOVE_M;
    this.has = true;
    this.lastGroup = group; this.lastSig = signature;
    l[SCHED_T] = i[SCHED_T]; l[SCHED_TOD] = i[SCHED_TOD]; l[SCHED_X] = i[SCHED_X]; l[SCHED_Y] = i[SCHED_Y]; l[SCHED_Z] = i[SCHED_Z];
    if (restart) { l[CYCLE_T] = i[SCHED_T]; this.face = 0; this.restarts++; }
    else if (this.face < 0 && i[SCHED_T] - l[CYCLE_T] >= i[SCHED_PERIOD]) { l[CYCLE_T] = i[SCHED_T]; this.face = 0; }
    if (this.face < 0) return -1;
    const f = this.face;
    this.face = f === 5 ? -1 : f + 1;
    return f;
  }

  /** The face the next step would render, or -1 when no cycle runs. */
  get nextFace(): number { return this.face; }

  /** Forget everything (the next step restarts the cycle). */
  reset(): void { this.has = false; this.face = -1; }
}

/** What the probe reads of the core (`Acgl2` satisfies it): the sky, the gradient, the GL objects, and the Veil host surface (whose `ubos` the probe never uses: it passes its own). */
export interface SkyProbeOwner {
  readonly gl: WebGL2RenderingContext;
  readonly cache: GlStateCache;
  readonly executor: Executor;
  readonly programs: ProgramSet | null;
  readonly sky: SkyPass | null;
  readonly skyGradient: SkyGradient | null;
  /** Called by `SkyProbe.dispose` so the owner drops the probe at once (it would otherwise find out on its next sky frame). */
  releaseSkyProbe?(p: SkyProbe): void;
}

/** What the probe reads of the frame (`FrameInput` satisfies it). */
export interface SkyProbeFrame {
  readonly cameraPos: Float64Array;
  readonly proj: ArrayLike<number>;
  readonly sky?: SkyFrameInput;
  /** The colour the host cleared its own frame to (fog colour, else the scene background, else black; display-encoded rgb). Absent: the fog colour, else black. */
  readonly skyProbeClear?: ArrayLike<number>;
}

/** `SkyProbe.state`: scalars only. */
export interface SkyProbeState {
  /** All six faces have been drawn at least once since the GL objects were made: the cube is a whole capture. */
  ready: boolean;
  /** A cycle is running: the next step draws `nextFace`. */
  cycling: boolean;
  /** The face the next step draws, or -1. */
  nextFace: number;
  /** Faces drawn so far (a cycle is six). */
  faces: number;
  /** Cycles completed (face 5 drawn). */
  cycles: number;
  /** Cycles restarted by a trigger (the first step, a sky or time jump, a teleport, `invalidate()`); a restart keeps the old faces until it refills them. */
  restarts: number;
  /** The face index drawn by the last step that drew one, or -1. */
  lastFace: number;
  /** The frame number (steps taken) of the last drawn face. */
  lastFaceStep: number;
  /** The GL objects could not be made (an incomplete framebuffer): the probe draws nothing. */
  failed: boolean;
}

export class SkyProbe {
  readonly size: number;
  readonly periodS: number;
  readonly mipmaps: boolean;
  readonly stars: SkyProbeStars;
  readonly excludeWeather: boolean;
  readonly schedule = new SkyProbeSchedule();
  readonly state: SkyProbeState = { ready: false, cycling: false, nextFace: -1, faces: 0, cycles: 0, restarts: 0, lastFace: -1, lastFaceStep: -1, failed: false };
  /**
   * CPU ms of the last face drawn and of the slowest one (the wall time of the GL calls, not the GPU's). Zero until `measureWith(clock)` hands the probe a clock: reading a clock
   * returns a heap number, so a probe that times itself would allocate every face (the allocation test caught it at 32 B a step), and a probe nobody measures does not.
   */
  readonly cpuMs = new Float64Array(2);
  private clock: (() => number) | null = null;
  private readonly tm = new Float64Array(2);
  private tex: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private ubos: FrameUbos | null = null;
  private made = false;
  private mask = 0;
  private steps = 0;
  private forced = false;
  private disposed = false;
  private readonly view = new Float64Array(16);
  private readonly proj = new Float64Array(16);
  private readonly ubo: FrameUboInput = { view: this.view, proj: this.proj, sunDir: this.proj, sunColor: this.proj, ambient: this.proj, objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0 };
  private readonly black = new Float64Array(3);
  private hostView: ProbeHostView | null = null;
  private readonly drawOpts: { host: SkyVeilHost; excludeWeather: boolean; starPixelRatio: number };

  constructor(private readonly owner: SkyProbeOwner, o: SkyProbeOptions) {
    if (!(o.size >= 1) || !Number.isInteger(o.size)) throw new Error(`acgl2: SkyProbe size must be a positive integer (${o.size})`);
    if (!(o.periodS >= 0)) throw new Error(`acgl2: SkyProbe periodS must be >= 0 (${o.periodS})`);
    this.size = o.size; this.periodS = o.periodS; this.mipmaps = o.mipmaps === true; this.stars = o.stars ?? 'hide'; this.excludeWeather = o.excludeWeather === true;
    skyProbeProjection(SKY_PROBE_NEAR, SKY_PROBE_FAR, this.proj);
    this.drawOpts = { host: null as unknown as SkyVeilHost, excludeWeather: this.excludeWeather, starPixelRatio: typeof this.stars === 'object' ? this.stars.pixelRatio : 0 };
    this.schedule.in[SCHED_PERIOD] = this.periodS;
    this.make();
  }

  /** The cube texture (null while the GL objects do not exist: after a context loss, until the next step, or once disposed). Sample it by the world direction; see the file header. */
  get texture(): WebGLTexture | null { return this.tex; }

  /** Time every face from now on with `clock` (for example `() => performance.now()`) into `cpuMs`; null stops. Off by default (see `cpuMs`). */
  measureWith(clock: (() => number) | null): void { this.clock = clock; }

  get isDisposed(): boolean { return this.disposed; }

  /** True when a consumer may sample `texture`: all six faces were drawn at least once. */
  get ready(): boolean { return this.state.ready; }

  /** Bind the cube on `unit` through the state cache (a convenience for a consumer's draw). No-op while there is no texture. */
  bind(unit: number): void { if (this.tex) this.owner.cache.bindTextureCube(unit, this.tex); }

  /** Restart the cycle at the next step (the old faces stay until it refills them). */
  invalidate(): void { this.forced = true; }

  private make(): void {
    const gl = this.owner.gl, cache = this.owner.cache;
    const levels = this.mipmaps ? Math.floor(Math.log2(this.size)) + 1 : 1;
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) { this.state.failed = true; return; }
    const prevFb = cache.drawFramebuffer;
    cache.unpackDefaults();
    cache.bindTextureCube(TEX_UNIT_SKY_VEIL, tex);
    gl.texStorage2D(gl.TEXTURE_CUBE_MAP, levels, gl.RGBA8, this.size, this.size);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, this.mipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    cache.bindDrawFramebuffer(fbo);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X, tex, 0);
    const status = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER);
    cache.bindDrawFramebuffer(prevFb === undefined ? null : prevFb); // what was bound goes back (a consumer may create a probe mid-draw); unknown: null, which the shadow then says
    cache.bindTextureCube(TEX_UNIT_SKY_VEIL, null);
    cache.note(10);
    if (status !== gl.FRAMEBUFFER_COMPLETE) { gl.deleteTexture(tex); gl.deleteFramebuffer(fbo); this.state.failed = true; return; }
    this.tex = tex; this.fbo = fbo;
    this.ubos ??= new FrameUbos(gl, cache, 1);
    this.made = true;
  }

  /**
   * Draw this frame's face, if the schedule says one is due. Returns true when a face was drawn (the caller then rebinds its target and the world's Frame block). `main` is the world's last Frame
   * input, `targetHeight` the host target's height in device pixels (the star scale reads it).
   */
  step(f: SkyProbeFrame, main: Readonly<FrameUboInput>, targetHeight: number): boolean {
    if (this.disposed || this.state.failed) return false;
    const owner = this.owner, sky = f.sky, pass = owner.sky;
    if (!sky || !owner.programs) return false;
    const gl = owner.gl, cache = owner.cache;
    // The host's gpuProbe arms (measurement only): RASTERIZER_DISCARD would drop the face's clear and draws while the schedule marked it drawn, so no face is taken while it is on; and
    // the scissor test, which the face turns off, is put back afterwards with its box untouched.
    if (linkInFlight(gl)) return false; // a face asks the context (the target's status the first time, the enables every time): not while a link is in flight
    if (gl.isEnabled(RASTERIZER_DISCARD)) return false;
    this.steps++;
    const cam = f.cameraPos, sin = this.schedule.in;
    sin[SCHED_T] = sky.cloudUvTime; sin[SCHED_TOD] = sky.timeOfDay; sin[SCHED_X] = cam[0]; sin[SCHED_Y] = cam[1]; sin[SCHED_Z] = cam[2];
    const sig = (sky.fogOverrideActive ? 1 : 0) | (sky.weatherEnabled ? 2 : 0) | (sky.playerOutside ? 4 : 0) | (pass?.veil.active ? 8 : 0) | (sky.follow ? 16 : 0);
    const forced = this.forced; this.forced = false;
    const face = this.schedule.next(sky.dayGroup, sig, forced);
    const st = this.state;
    st.restarts = this.schedule.restarts; st.nextFace = this.schedule.nextFace; st.cycling = st.nextFace >= 0;
    if (face < 0) return false;
    if (!this.made) { this.make(); if (!this.made) return true; } // true even on a failed make: it touched the draw framebuffer, so the caller binds its target again
    const clock = this.clock, tm = this.tm;
    if (clock) tm[0] = clock();
    // The face's Frame block: its own view and projection, the frame's light, fog and clock.
    const u = this.ubo, v = this.view, fv = FACE_VIEWS[face];
    for (let k = 0; k < 16; k++) v[k] = fv[k];
    u.sunDir = main.sunDir; u.sunColor = main.sunColor; u.ambient = main.ambient; u.objectAmbientScale = main.objectAmbientScale; u.fog = main.fog;
    u.time = main.time; u.mipBias = main.mipBias; u.landTexScale = main.landTexScale;
    this.ubos!.updateFrameBlock(u);
    // The target: this face, whole, unscissored, colour writes on, cleared to the colour the host cleared its own frame to (`skyProbeClear`: fog, else the scene background, else black), or the fog colour / black when the host did not say.
    cache.bindDrawFramebuffer(this.fbo);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, this.tex, 0);
    cache.viewport(0, 0, this.size, this.size);
    const scissored = gl.isEnabled(gl.SCISSOR_TEST);
    cache.setScissorTest(false);
    cache.colorMask(true, true, true, true);
    const fog = main.fog, hc = f.skyProbeClear, c = hc ?? (fog ? fog.color : this.black);
    gl.clearColor(c[0], c[1], c[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    cache.note(4);
    const host = (this.hostView ??= new ProbeHostView(owner, this.ubos!));
    const d = this.drawOpts;
    d.host = host;
    if (this.stars === 'hide') d.starPixelRatio = 0;
    else if (typeof this.stars === 'object') d.starPixelRatio = this.stars.pixelRatio;
    else starScaleInto(d, pass ? pass.veil.pixelRatio : 1, this.size, f.proj, targetHeight);
    const grad = owner.skyGradient;
    if (grad) grad.drawProbe(cam, this.bindOwnFrame);
    if (pass && pass.hasDraws(0)) pass.draw(0, d as SkyProbeDraw);
    st.faces++; st.lastFace = face; st.lastFaceStep = this.steps;
    this.mask |= 1 << face;
    if (this.mask === 63) st.ready = true;
    if (face === 5) {
      st.cycles++;
      if (this.mipmaps) { cache.bindDrawFramebuffer(null); cache.bindTextureCube(TEX_UNIT_SKY_VEIL, this.tex); gl.generateMipmap(gl.TEXTURE_CUBE_MAP); cache.bindTextureCube(TEX_UNIT_SKY_VEIL, null); cache.note(3); }
    }
    if (scissored) cache.setScissorTest(true); // the host's scissor (its box was never touched) goes back
    cache.frontFace(gl.CCW); // the faces drew with CW as the front face: leave the state as every other acgl2 draw expects it
    if (clock) { const m = this.cpuMs; tm[1] = clock() - tm[0]; m[0] = tm[1]; if (tm[1] > m[1]) m[1] = tm[1]; }
    return true;
  }

  private readonly bindOwnFrame = (): void => { this.ubos?.bind(); };

  /** The context was lost: every GL object is gone. The CPU state stays; the next step that draws makes new objects, and `ready` is false until all six faces are drawn again. */
  contextLost(): void {
    this.tex = null; this.fbo = null; this.ubos = null; this.made = false; this.hostView = null;
    this.mask = 0; this.state.ready = false; this.state.failed = false;
    this.schedule.reset(); this.forced = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.owner.releaseSkyProbe?.(this);
    const gl = this.owner.gl;
    if (this.tex) gl.deleteTexture(this.tex);
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
    this.ubos?.dispose();
    this.tex = null; this.fbo = null; this.ubos = null; this.hostView = null;
    this.state.ready = false; this.state.cycling = false; this.state.nextFace = -1;
  }
}

/**
 * The Veil's star splat scale in a face's texels (the old water capture, `water/skyCapture.ts:445-449`): the frame's focal length is `H / 2 * proj[5]` device pixels against the face's `N / 2`, so
 * a star covers the same angle it does in the frame; the frame's own pixel ratio rides along.
 */
function starScaleInto(d: { starPixelRatio: number }, framePixelRatio: number, size: number, proj: ArrayLike<number>, targetHeight: number): void {
  const frameFocal = (targetHeight / 2) * proj[5];
  d.starPixelRatio = frameFocal > 0 ? framePixelRatio * (size / 2) / frameFocal : 0;
}

/** The Veil's host surface for a face draw: the core's GL objects (read live: the programs are replaced on a context restore) and the probe's own Frame block as `ubos`. */
class ProbeHostView implements SkyVeilHost {
  constructor(private readonly owner: SkyProbeOwner, readonly ubos: { bind(): void }) {}
  get gl(): WebGL2RenderingContext { return this.owner.gl; }
  get cache(): GlStateCache { return this.owner.cache; }
  get executor(): Executor { return this.owner.executor; }
  get programs(): ProgramSet | null { return this.owner.programs; }
}
