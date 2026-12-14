import * as THREE from 'three';
import type { DrawTarget, FrameInput } from '@ac/acgl2';
import { skyFog as sharedFog, type SkyFogRecord } from '@ac/world-geom/records/skyLight.js';

/** The acgl2 calls one frame makes (the `Acgl2` class satisfies this; tests pass a recording fake). */
export interface Acgl2FrameApi {
  beginFrame(f: FrameInput): void;
  drawOpaque(t: DrawTarget): void;
  drawAlpha(t: DrawTarget): void;
  invalidateGlState(): void;
  /** The sky (A4.5): pass 0 before drawOpaque, pass 1 after drawAlpha. Absent: no sky is drawn. */
  drawSky?(t: DrawTarget, pass: 0 | 1): number;
}

export type Acgl2Phase = 'clear' | 'beginFrame' | 'drawSky' | 'drawOpaque' | 'drawAlpha';

/** acgl2 threw. The frame is already cleared when this reaches the caller. */
export class Acgl2FrameError extends Error {
  constructor(readonly phase: Acgl2Phase, readonly cause: unknown) {
    super(`acgl2 ${phase} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'Acgl2FrameError';
  }
}

export interface Acgl2FrameResult {
  /** beginFrame + drawOpaque + drawAlpha wall time: acgl2's own CPU cost, outside three's passes. */
  frameMs: number;
}

const SIZE = new THREE.Vector2();

/**
 * Whether the target stores display-encoded values, which is exactly when three itself would encode into it: the canvas, or an XR-flagged
 * target tagged sRGB (three's `outputColorSpace` rule: only the canvas and `isXRRenderTarget` targets get the output encode). The Enhanced
 * scene target is such a target in BOTH its forms, 8-bit and HalfFloat (GfxPipeline.ensureTargets: sRGB tag + isXRRenderTarget, because
 * the sky and fog programs are authored against the canvas encoding), so it is display-encoded whatever its storage type. Any other
 * target (an ordinary render target) is linear.
 */
export function targetIsDisplayEncoded(rt: THREE.WebGLRenderTarget | null): boolean {
  if (!rt) return true;
  return (rt as unknown as { isXRRenderTarget?: boolean }).isXRRenderTarget === true && rt.texture.colorSpace === THREE.SRGBColorSpace;
}

/** GPU bisect: turn the probe on around acgl2's draws; returns what to undo. Nothing at all (and no GL call) when the probe is off. */
function probeBegin(renderer: Pick<ThreeOffRenderer, 'getContext'>, probe: 'none' | 'discard' | 'scissor' | undefined): 'none' | 'discard' | 'scissor' {
  if (probe === undefined || probe === 'none') return 'none';
  const gl = renderer.getContext!() as WebGL2RenderingContext;
  if (probe === 'discard') gl.enable(gl.RASTERIZER_DISCARD);
  else { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 1, 1); }
  return probe;
}

function probeEnd(renderer: Pick<ThreeOffRenderer, 'getContext'>, on: 'none' | 'discard' | 'scissor'): void {
  if (on === 'none') return;
  const gl = renderer.getContext!() as WebGL2RenderingContext;
  if (on === 'discard') gl.disable(gl.RASTERIZER_DISCARD);
  else gl.disable(gl.SCISSOR_TEST);
}

/** The slice of THREE.WebGLRenderer the threeOff frame touches. No `render`: the frame must not be able to call it. */
export interface ThreeOffRenderer {
  info: { reset(): void };
  resetState(): void;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(rt: THREE.WebGLRenderTarget | null): void;
  getDrawingBufferSize(target: THREE.Vector2): THREE.Vector2;
  getContext(): WebGL2RenderingContext | WebGLRenderingContext;
}

/** What the overlay hook gets (M6 step 8 draws the world-space overlays here, after the alpha pass, on the same target). */
export interface Acgl2OverlayFrame {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly target: DrawTarget;
  readonly input: FrameInput;
}

export interface Acgl2ThreeOffDeps {
  renderer: ThreeOffRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  /** Null when acgl2 cannot draw this frame (not built, a lost context, a view it has no feed for, an unmirrored camera): the frame is the matrix walk and the clear alone. */
  acgl2: Acgl2FrameApi | null;
  /** acgl2 draws the retail sky objects this frame (pass 0 before the opaque world, pass 1 after it). */
  sky: boolean;
  /** The FrameInput for this frame (built after the matrix walk); `outputSrgb` is known only once the target is. */
  input(outputSrgb: boolean, sky: boolean): FrameInput;
  readFramebuffer(): WebGLFramebuffer | null;
  now(): number;
  /** Debug bisect (knobs.stopAfter), 'sky' ends after sky pass 0, 'opaque' after the opaque pass, 'main' after sky pass 1 (there is no three main pass); the frame is still cleared. */
  stopAfter?: 'none' | 'sky' | 'opaque' | 'main';
  /** GPU bisect (knobs.gpuProbe): what sky pass 0, the opaque pass and the alpha pass run under. */
  gpuProbe?: 'none' | 'discard' | 'scissor';
  /** The overlay hook: runs after the alpha pass with the target current. Absent = nothing. A throw is reported through `onOverlayError` and costs only the overlay. */
  overlay?: (f: Acgl2OverlayFrame) => void;
  onOverlayError?: (err: unknown) => void;
  /** M6 sun shadow: run right after `acgl2.beginFrame`, before sky pass 0 and the opaque pass. Absent: no shadow work. */
  shadow?: () => void;
  /** The sky fog record the clear colour reads. Absent: the shared one. */
  fog?: SkyFogRecord;
}

const RAW_BG = new THREE.Color();
const CLEAR_RGB = new Float32Array(3);

/** The colour the world frame starts from: the fog record's colour while the fog is on, which acgl2's shaders blend toward (raw display-encoded bytes, the way FrameInputBuilder hands it over), else the scene background, else black. */
function clearColour(fog: SkyFogRecord, scene: THREE.Scene, out: Float32Array): Float32Array {
  if (fog.on) {
    out[0] = fog.color[0]; out[1] = fog.color[1]; out[2] = fog.color[2];
    return out;
  }
  const bg = scene.background;
  if (bg && (bg as THREE.Color).isColor) {
    (bg as THREE.Color).getRGB(RAW_BG, THREE.SRGBColorSpace);
    out[0] = RAW_BG.r; out[1] = RAW_BG.g; out[2] = RAW_BG.b;
    return out;
  }
  out[0] = out[1] = out[2] = 0;
  return out;
}

/**
 * Colour, depth and stencil clear of `framebuffer` with raw GL. The host owns the clear (README, host contract: "the host clears the target first"); acgl2 forgets its GL state right after
 * (`invalidateGlState`) and the renderer is reset (`resetState` drops three's cached clear colour, masks and binding), so nothing here has to be put back.
 */
/** WebGL2 RASTERIZER_DISCARD (the constant is absent from the WebGL1 context type). */
const RASTERIZER_DISCARD = 0x8c89;

function clearTarget(gl: WebGL2RenderingContext | WebGLRenderingContext, framebuffer: WebGLFramebuffer | null, width: number, height: number, rgb: Float32Array): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.viewport(0, 0, width, height);
  gl.disable(gl.SCISSOR_TEST);
  gl.disable(RASTERIZER_DISCARD); // a gpuProbe or a leftover from another pass would drop the clear
  gl.colorMask(true, true, true, true);
  gl.depthMask(true);
  gl.stencilMask(0xff);
  gl.clearDepth(1);
  gl.clearStencil(0);
  gl.clearColor(rgb[0], rgb[1], rgb[2], 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
}

/**
 * M6 step 5: one world frame drawn by acgl2 and NOTHING else (the three-off frame). three.js is never asked to render, so none of its per-frame work happens: no program or light-state setup, no
 * onBeforeRender / onAfterRender, no shadow carrier, no MSAA resolve. What three's `render()` did that the rest of the page relies on is kept here by hand: the world matrices
 * (`scene.updateMatrixWorld`, the camera's, so `camera.matrixWorldInverse` is current; the same two calls `SceneManager.skipDraw` makes for a hidden world) and nothing else
 * (the recon is in the PR; every other duty of render() serves three's own programs).
 *
 *   1. matrix walk (scene, then the camera);
 *   2. read the target, build the FrameInput;
 *   3. clear to the fog colour (raw GL, `clearTarget`);
 *   4. acgl2: beginFrame, sky pass 0, opaque, sky pass 1, alpha;
 *   5. the overlay hook.
 *
 * What acgl2 cannot draw is absent. A throw in 3 or 4 is rethrown as Acgl2FrameError after the frame was cleared (best effort: a lost context ignores GL calls), so
 * the caller does not hand the frame to three (it has no three to hand it to). `acgl2: null` draws steps 1 to 3 only. The renderer is left reset with the caller's target current.
 */
export function drawAcgl2FrameThreeOff(d: Acgl2ThreeOffDeps): Acgl2FrameResult {
  const { renderer, scene, camera, acgl2 } = d;
  if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
  if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
  const rt = renderer.getRenderTarget();
  const framebuffer = rt ? d.readFramebuffer() : null; // the canvas is framebuffer null; only a render target has one to read back
  let width: number, height: number;
  if (rt) { width = rt.width; height = rt.height; } else { renderer.getDrawingBufferSize(SIZE); width = SIZE.x; height = SIZE.y; }
  const target: DrawTarget = { framebuffer, width, height };
  const resetTo = (): void => { renderer.resetState(); renderer.setRenderTarget(rt); };
  const stopAt = d.stopAfter ?? 'none';
  const sky = d.sky && acgl2 !== null && typeof acgl2.drawSky === 'function';
  let input: FrameInput | null = null;
  let phase: Acgl2Phase | null = null;
  let frameMs = 0;
  let finished = false;
  try {
    // Three's counters read zero for a frame it did not draw (the page's draw stats and the recorder read them).
    renderer.info.reset();
    phase = 'clear';
    if (acgl2) input = d.input(targetIsDisplayEncoded(rt), sky);
    clearTarget(renderer.getContext(), framebuffer, width, height, clearColour(d.fog ?? sharedFog, scene, CLEAR_RGB));
    phase = null;
    if (!acgl2 || !input) { resetTo(); finished = true; return { frameMs }; }
    resetTo();
    acgl2.invalidateGlState();
    let t = d.now();
    phase = 'beginFrame';
    acgl2.beginFrame(input);
    d.shadow?.();
    const probeOn = probeBegin(renderer, d.gpuProbe);
    try {
      if (sky) { phase = 'drawSky'; acgl2.drawSky!(target, 0); }
      if (stopAt === 'sky') { phase = null; frameMs += d.now() - t; resetTo(); finished = true; return { frameMs }; }
      phase = 'drawOpaque';
      acgl2.drawOpaque(target);
    } finally { probeEnd(renderer, probeOn); }
    if (stopAt === 'opaque') { phase = null; frameMs += d.now() - t; resetTo(); finished = true; return { frameMs }; }
    if (sky) { phase = 'drawSky'; acgl2.drawSky!(target, 1); }
    if (stopAt === 'main') { phase = null; frameMs += d.now() - t; resetTo(); finished = true; return { frameMs }; }
    phase = 'drawAlpha';
    const probeAlpha = probeBegin(renderer, d.gpuProbe);
    try { acgl2.drawAlpha(target); } finally { probeEnd(renderer, probeAlpha); }
    frameMs += d.now() - t;
    phase = null;
    resetTo();
    if (d.overlay) {
      try { d.overlay({ scene, camera, target, input }); } catch (err) { d.onOverlayError?.(err); }
      resetTo();
    }
    finished = true;
  } catch (err) {
    if (phase === null) throw err;
    throw new Acgl2FrameError(phase, err);
  } finally {
    // A frame that died part-way is a cleared frame, not half a world (best effort: a lost context ignores GL calls; the original error is the one to surface).
    if (!finished) {
      try { resetTo(); clearTarget(renderer.getContext(), framebuffer, width, height, clearColour(d.fog ?? sharedFog, scene, CLEAR_RGB)); resetTo(); } catch { /* nothing more to do */ }
    }
  }
  return { frameMs };
}
