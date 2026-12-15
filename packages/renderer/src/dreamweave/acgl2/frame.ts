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
  /** beginFrame + drawOpaque + drawAlpha wall time: acgl2's own CPU cost. */
  frameMs: number;
}

const SIZE = { x: 0, y: 0 };

/** GPU bisect: turn the probe on around acgl2's draws; returns what to undo. Nothing at all (and no GL call) when the probe is off. */
function probeBegin(renderer: Pick<FrameWorld, 'getContext'>, probe: 'none' | 'discard' | 'scissor' | undefined): 'none' | 'discard' | 'scissor' {
  if (probe === undefined || probe === 'none') return 'none';
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (probe === 'discard') gl.enable(gl.RASTERIZER_DISCARD);
  else { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 1, 1); }
  return probe;
}

function probeEnd(renderer: Pick<FrameWorld, 'getContext'>, on: 'none' | 'discard' | 'scissor'): void {
  if (on === 'none') return;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (on === 'discard') gl.disable(gl.RASTERIZER_DISCARD);
  else gl.disable(gl.SCISSOR_TEST);
}

/** The slice of the world canvas (scene/WorldCanvas.ts) one frame touches: its context and its drawing buffer. */
export interface FrameWorld {
  getContext(): WebGL2RenderingContext | WebGLRenderingContext;
  getDrawingBufferSize(out: { x: number; y: number }): { x: number; y: number };
}

/** What the overlay hook gets (M6 step 8 draws the world-space overlays here, after the alpha pass, on the same target). */
export interface Acgl2OverlayFrame {
  readonly target: DrawTarget;
  readonly input: FrameInput;
}

/** The clear colour while the fog is off: raw display-encoded components (0..1), as the sky's backdrop holds them. */
export interface FrameBackground { readonly r: number; readonly g: number; readonly b: number }

export interface Acgl2FrameDeps {
  world: FrameWorld;
  /** The backdrop colour (the clear colour while the fog is off), or null when it is not a colour: black. */
  background: FrameBackground | null;
  /** Null when acgl2 cannot draw this frame (not built, a lost context, a view it has no feed for): the frame is the clear alone. */
  acgl2: Acgl2FrameApi | null;
  /** acgl2 draws the retail sky objects this frame (pass 0 before the opaque world, pass 1 after it). */
  sky: boolean;
  /** The FrameInput for this frame; the canvas is display-encoded (`outputSrgb` is always true). */
  input(outputSrgb: boolean, sky: boolean): FrameInput;
  now(): number;
  /** Debug bisect (knobs.stopAfter), 'sky' ends after sky pass 0, 'opaque' after the opaque pass, 'main' after sky pass 1; the frame is still cleared. */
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
  /**
   * This frame is a dungeon (the cell feed's mode 2): no landscape draws and no outdoor sky, so the frame starts from the scene background (black in a sealed interior), not the outdoor fog
   * colour. The fog still blends the cells and objects it covers; it just is not the colour of the void where nothing is drawn. Absent: false.
   */
  dungeon?: boolean;
}

const CLEAR_RGB = new Float32Array(3);

/** The sRGB transfer of a linear component (three's `LinearToSRGB`, what `Color.getRGB(.., SRGBColorSpace)` applies per channel). */
export function linearToSrgb(c: number): number {
  return c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055;
}

/** The colour the world frame starts from: the fog record's colour while the fog is on and the frame is not a dungeon, which acgl2's shaders blend toward (raw display-encoded bytes, the way FrameInputBuilder hands it over), else the scene background, else black. */
function clearColour(fog: SkyFogRecord, bg: FrameBackground | null, out: Float32Array, dungeon = false): Float32Array {
  if (fog.on && !dungeon) {
    out[0] = fog.color[0]; out[1] = fog.color[1]; out[2] = fog.color[2];
    return out;
  }
  if (bg) {
    out[0] = bg.r; out[1] = bg.g; out[2] = bg.b;
    return out;
  }
  out[0] = out[1] = out[2] = 0;
  return out;
}

/**
 * Colour, depth and stencil clear of `framebuffer` with raw GL. The host owns the clear (README, host contract: "the host clears the target first"); acgl2 forgets its GL state right after
 * (`invalidateGlState`), so nothing here has to be put back.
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
 * One world frame drawn by acgl2 and NOTHING else: three.js is not involved (C13b). The world draws on the page canvas, framebuffer null, display-encoded.
 *
 *   1. read the drawing buffer's size, build the FrameInput;
 *   2. clear to the fog colour (raw GL, `clearTarget`);
 *   3. acgl2: beginFrame, sky pass 0, opaque, sky pass 1, alpha;
 *   4. the overlay hook.
 *
 * The scene's world matrices are walked by SceneManager before the hook runs (the object feeds read them), not here. What acgl2 cannot draw is absent. A throw in 2 or 3 is rethrown
 * as Acgl2FrameError after the frame was cleared (best effort: a lost context ignores GL calls). `acgl2: null` draws steps 1 and 2 only.
 */
export function drawAcgl2Frame(d: Acgl2FrameDeps): Acgl2FrameResult {
  const { world, acgl2 } = d;
  const framebuffer: WebGLFramebuffer | null = null;
  world.getDrawingBufferSize(SIZE);
  const width = SIZE.x, height = SIZE.y;
  const target: DrawTarget = { framebuffer, width, height };
  const stopAt = d.stopAfter ?? 'none';
  const sky = d.sky && acgl2 !== null && typeof acgl2.drawSky === 'function';
  let input: FrameInput | null = null;
  let phase: Acgl2Phase | null = null;
  let frameMs = 0;
  let finished = false;
  try {
    phase = 'clear';
    if (acgl2) input = d.input(true, sky);
    clearTarget(world.getContext(), framebuffer, width, height, clearColour(d.fog ?? sharedFog, d.background, CLEAR_RGB, d.dungeon === true));
    if (input) input.skyProbeClear = CLEAR_RGB; // the colour this frame was cleared to: a sky probe's faces clear to it where no sky draw covers them (read during the frame only)
    phase = null;
    if (!acgl2 || !input) { finished = true; return { frameMs }; }
    acgl2.invalidateGlState();
    let t = d.now();
    phase = 'beginFrame';
    acgl2.beginFrame(input);
    d.shadow?.();
    const probeOn = probeBegin(world, d.gpuProbe);
    try {
      if (sky) { phase = 'drawSky'; acgl2.drawSky!(target, 0); }
      if (stopAt === 'sky') { phase = null; frameMs += d.now() - t; finished = true; return { frameMs }; }
      phase = 'drawOpaque';
      acgl2.drawOpaque(target);
    } finally { probeEnd(world, probeOn); }
    if (stopAt === 'opaque') { phase = null; frameMs += d.now() - t; finished = true; return { frameMs }; }
    if (sky) { phase = 'drawSky'; acgl2.drawSky!(target, 1); }
    if (stopAt === 'main') { phase = null; frameMs += d.now() - t; finished = true; return { frameMs }; }
    phase = 'drawAlpha';
    const probeAlpha = probeBegin(world, d.gpuProbe);
    try { acgl2.drawAlpha(target); } finally { probeEnd(world, probeAlpha); }
    frameMs += d.now() - t;
    phase = null;
    if (d.overlay) {
      try { d.overlay({ target, input }); } catch (err) { d.onOverlayError?.(err); }
    }
    finished = true;
  } catch (err) {
    if (phase === null) throw err;
    throw new Acgl2FrameError(phase, err);
  } finally {
    // A frame that died part-way is a cleared frame, not half a world (best effort: a lost context ignores GL calls; the original error is the one to surface).
    if (!finished) {
      try { clearTarget(world.getContext(), framebuffer, width, height, clearColour(d.fog ?? sharedFog, d.background, CLEAR_RGB, d.dungeon === true)); } catch { /* nothing more to do */ }
    }
  }
  return { frameMs };
}
