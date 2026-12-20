import type { DrawTarget, FrameInput, PostFrameApi } from '@ac/acgl2';
import { GRADE_HDR_CEILING } from '@ac/world-geom/records/grade.js';
import { skyFog as sharedFog, type SkyFogRecord } from '@ac/world-geom/records/skyLight.js';
import { pixelLightDrawn } from './pixelLightHost.js';
import { bumpDrawn } from './bumpHost.js';
import { gradeDrawn, gradeDrawnSeen, gradeFrames, type GradeFrameMode } from './gradeState.js';

/** The acgl2 calls one frame makes (the `Acgl2` class satisfies this; tests pass a recording fake). */
export interface Acgl2FrameApi {
  beginFrame(f: FrameInput): void;
  drawOpaque(t: DrawTarget): void;
  /** `deferMarkers` (F1): leave the world markers out; the frame draws them with `drawMarkers` after the post chain's composite. Absent or false: they draw at the end, as always. */
  drawAlpha(t: DrawTarget, deferMarkers?: boolean): void;
  invalidateGlState(): void;
  /** U0b: the per-pass GPU timer's whole-frame bracket (the clear included), called around the frame and ended in a finally. Absent, or the timer off: no call has an effect and no GL call is made. */
  gpuFrameBegin?(): void;
  gpuFrameEnd?(): void;
  /** U1: Ultra's linear light is in force on the instance (its last `setLinearLight`). Absent: false. A frame with no pixels carries this answer instead of asking for the opposite. */
  readonly linearLight?: boolean;
  /** F1: the world markers, drawn on the default framebuffer after the post composite (every frame `drawAlpha` deferred them). Absent: the frame never defers them. */
  drawMarkers?(t: DrawTarget): void;
  /** F1: the marker pass has something to draw this frame, so the post composite keeps the scene depth for it. Absent: false. */
  markersActive?(): boolean;
  /** The sky (A4.5): pass 0 before drawOpaque, pass 1 after drawAlpha. Absent: no sky is drawn. */
  drawSky?(t: DrawTarget, pass: 0 | 1): number;
  /** The inline colour grade's twin programs: `ready`, `pending` (compiling: draw this frame without the grade) or `failed` (the grade runs as a post stage). Absent: no inline grade. */
  gradeInlineState?(): 'ready' | 'pending' | 'failed';
  /** Moves on every context restore (a failure of the inline grade is re-tried after one, not for the life of the chain). */
  gradeEpoch?: number;
  /** Cumulative counts of what `beginFrame` actually did: frames drawn graded (twins bound AND a picture size packed), twins bound with no size, and plain programs. Absent: no inline grade. */
  readonly gradeStats?: { readonly graded: number; readonly twinsNoSize: number; readonly plain: number };
  /** F1a: the lighting programs in use are the per-pixel variants. Absent: never. */
  readonly pixelLightActive?: boolean;
  /** F1b: the bump and specular variants of those programs are the ones in use. Absent: never. */
  readonly bumpActive?: boolean;
}

export type Acgl2Phase = 'clear' | 'beginFrame' | 'drawSky' | 'drawOpaque' | 'drawAlpha' | 'post' | 'drawMarkers';

/** acgl2 threw. The frame is already cleared when this reaches the caller. */
export class Acgl2FrameError extends Error {
  constructor(readonly phase: Acgl2Phase, readonly cause: unknown) {
    super(`acgl2 ${phase} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'Acgl2FrameError';
  }
}

export interface Acgl2FrameResult {
  /** beginFrame + drawOpaque + drawAlpha wall time: acgl2's own CPU cost (with the post chain on, also its resolve, stages and composite, and the deferred markers). */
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
  /**
   * The post chain (F1). Absent, or with no stage enabled (`post.active()` false): the world draws on the canvas (framebuffer null) exactly as it always did, not one extra GL call.
   * Active: the world draws into the chain's offscreen scene target (if the chain cannot make it, `post.disable` turns it off and the frame draws on the canvas; a chain without `disable` fails the frame as phase 'post'), and the chain composites onto the canvas BEFORE the overlay hook (and the deferred world markers), so those are never post-processed.
   */
  post?: PostFrameApi | null;
}

const CLEAR_RGB = new Float32Array(3);
/** The same clear colour decoded to linear light: what an Ultra linear-light scene target is cleared to (U1). */
const CLEAR_LINEAR = new Float32Array(3);
/** The post chain's scene target as the passes see it (one reused object; written once a frame). */
const SCENE: DrawTarget = { framebuffer: null, width: 0, height: 0 };

/** The sRGB decode (display to linear) of a component, continued above 1 by the same power law (what the shaders' `acSRGBToLinear` does). */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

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
 * With a post stage enabled (`d.post.active()`, F1) 2 and 3 run on the post chain's offscreen scene target instead of the canvas, and between 3 and 4 the chain resolves it, runs its stages and
 * composites onto the canvas (framebuffer null); the world markers (deferred out of the alpha pass) and the overlay hook then draw on the canvas, after it, unprocessed.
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
  // F1: the frame goes through the post chain only while a stage is enabled (decided inside the try, as phase 'post'); the canvas target, `target`, is then the chain's final destination and
  // `scene` is what the world draws into (the one reused object: the canvas target itself when no chain runs).
  let post: PostFrameApi | null = null;
  let scene: DrawTarget = target;
  let deferMarkers = false;
  let input: FrameInput | null = null;
  let gradeWanted = false; // the chain wants the grade inline this frame (before the twin state is known)
  let gradeMode: GradeFrameMode = 'none';
  let gradeInline = false; // the grade is applied inside the programs (the chain has no other stage): no scene target, the canvas frame
  let phase: Acgl2Phase | null = null;
  let frameMs = 0;
  let finished = false;
  try {
    if (acgl2 !== null && d.post != null) {
      phase = 'post';
      if (acgl2.gradeEpoch !== undefined && d.post.inlineEpoch !== acgl2.gradeEpoch) {
        // A context restore wiped the instance's grade failure: the twins are tried again. (A link failure is deterministic for one driver and source, so within one context it stays the chain's stage:
        // retrying would recompile every twin each time just to fail again. A transient state, the instance being unhealthy, is reported `pending` and never latches.)
        if (d.post.inlineEpoch !== undefined) d.post.inlineAllowed = true;
        d.post.inlineEpoch = acgl2.gradeEpoch;
      }
      if (d.post.active()) post = d.post;
      gradeInline = d.post.gradeInline?.() === true;
      gradeWanted = gradeInline;
    }
    phase = 'clear';
    if (acgl2) input = d.input(true, sky);
    // A drawing buffer with no pixels (a hidden or not-yet-laid-out canvas, size 0) is a transient condition, not a driver refusal: draw this frame on the canvas and leave the chain alone, so it
    // is back on the moment the canvas has a size (`begin` would throw on it, and the failure path below latches the chain off until a context restore).
    if (post !== null && !(width >= 1 && height >= 1)) post = null;
    if (post !== null) {
      phase = 'post';
      deferMarkers = acgl2 !== null && typeof acgl2.drawMarkers === 'function';
      SCENE.framebuffer = null; SCENE.width = width; SCENE.height = height; SCENE.samples = undefined;
      try {
        SCENE.framebuffer = post.begin(width, height, deferMarkers && acgl2!.markersActive?.() === true);
        // The chain knows how many samples it built (fewer than the canvas when its formats cap them); acgl2's foliage alpha-to-coverage reads it from the target instead of asking GL.
        const samples = post.sceneSamples?.();
        if (typeof samples === 'number') SCENE.samples = samples;
        scene = SCENE;
      } catch (err) {
        // The driver refused the scene target. Nothing has been drawn: the chain turns itself off and this frame (and every one after) draws on the canvas as it did before any stage existed.
        if (typeof post.disable !== 'function') throw err;
        post.disable(err);
        post = null; deferMarkers = false;
      }
      phase = 'clear';
    }
    // E5: the HDR light ceiling is for a float scene target only. Anything else (no chain this frame, the chain on RGBA8 because the context cannot render to float, a refused float target
    // that fell back) keeps retail's 1.0, so a lit surface never exceeds what the target can hold.
    if (gradeInline) {
      // The grade alone is on: it runs inside the programs once their twins are linked. While they compile the frame is today's canvas frame (no grade, and the HDR ceiling lowered below); a failed link
      // sends the grade back to the chain's stage from the next frame on.
      const st = acgl2 !== null ? acgl2.gradeInlineState?.() : undefined;
      if (st === 'failed' || st === undefined) { if (d.post != null) d.post.inlineAllowed = false; gradeInline = false; gradeMode = 'failed'; } else if (st === 'pending') { gradeInline = false; gradeMode = 'pending'; } else gradeMode = 'inline';
    }
    if (!gradeWanted) gradeMode = post !== null ? 'staged' : 'none';
    gradeFrames[gradeMode]++;
    // Set EVERY frame (cleared when the grade is not inline): the host's input object is one reused instance, so a flag left from an inline frame would keep the twins bound and the size packed on
    // every later frame, and the grade could never be switched off.
    if (input) { input.gradeInline = gradeInline; input.gradeWidth = gradeInline ? width : 0; input.gradeHeight = gradeInline ? height : 0; }
    if (input && input.hdrCeiling !== undefined && input.hdrCeiling > 1 && !gradeInline && !(post !== null && post.hdrTarget?.() === true)) input.hdrCeiling = 1;
    // U1: Ultra's linear light. Only a frame the chain really built a float scene target for (and whose grade stage encodes it) is linear: it is cleared to the fog colour decoded to linear, the programs write linear
    // colour (outputSrgb false) and the light ceiling is the linear one. A frame the chain could not give that target (no EXT_color_buffer_float, a refused target, a failed link) keeps the gamma path and the
    // retail HDR ceiling: the chain logged why once.
    const linear = post !== null && post.linearActive?.() === true;
    // A frame with no pixels (a hidden or not-yet-laid-out canvas) is invisible: it keeps whatever answer the instance holds, so a minimize and restore or the first layout does not flip the colour arrays
    // and recompile every program twice for nothing. A permanent fallback (no float target, a refused one) is not this case: `post` is non-null there and the answer really is false.
    const hold = !linear && !(width >= 1 && height >= 1) && acgl2?.linearLight === true;
    if (input) {
      input.linearLight = linear || hold;
      if (linear) input.outputSrgb = false;
      else if (input.hdrCeiling !== undefined && input.hdrCeiling > GRADE_HDR_CEILING) input.hdrCeiling = GRADE_HDR_CEILING;
    }
    const clear = clearColour(d.fog ?? sharedFog, d.background, CLEAR_RGB, d.dungeon === true);
    let clearOut = clear;
    if (linear) { CLEAR_LINEAR[0] = srgbToLinear(clear[0]); CLEAR_LINEAR[1] = srgbToLinear(clear[1]); CLEAR_LINEAR[2] = srgbToLinear(clear[2]); clearOut = CLEAR_LINEAR; }
    acgl2?.gpuFrameBegin?.();
    clearTarget(world.getContext(), scene.framebuffer, width, height, clearOut);
    if (input) input.skyProbeClear = CLEAR_RGB; // the colour this frame was cleared to: a sky probe's faces clear to it where no sky draw covers them (read during the frame only)
    phase = null;
    if (!acgl2 || !input) { finished = true; return { frameMs }; }
    acgl2.invalidateGlState();
    let t = d.now();
    phase = 'beginFrame';
    acgl2.beginFrame(input);
    pixelLightDrawn.active = acgl2.pixelLightActive === true;
    bumpDrawn.active = acgl2.bumpActive === true;
    if (acgl2.gradeStats !== undefined) { const g = acgl2.gradeStats; gradeDrawn.graded = g.graded; gradeDrawn.twinsNoSize = g.twinsNoSize; gradeDrawn.plain = g.plain; gradeDrawnSeen.on = true; } // what beginFrame bound and packed, not what this file meant
    d.shadow?.();
    const probeOn = probeBegin(world, d.gpuProbe);
    try {
      if (sky) { phase = 'drawSky'; acgl2.drawSky!(scene, 0); }
      if (stopAt === 'sky') { if (post !== null) { phase = 'post'; presentPost(post, acgl2); } phase = null; frameMs += d.now() - t; finished = true; return { frameMs }; }
      phase = 'drawOpaque';
      acgl2.drawOpaque(scene);
    } finally { probeEnd(world, probeOn); }
    if (stopAt === 'opaque') { if (post !== null) { phase = 'post'; presentPost(post, acgl2); } phase = null; frameMs += d.now() - t; finished = true; return { frameMs }; }
    if (sky) { phase = 'drawSky'; acgl2.drawSky!(scene, 1); }
    if (stopAt === 'main') { if (post !== null) { phase = 'post'; presentPost(post, acgl2); } phase = null; frameMs += d.now() - t; finished = true; return { frameMs }; }
    phase = 'drawAlpha';
    const probeAlpha = probeBegin(world, d.gpuProbe);
    try { if (deferMarkers) acgl2.drawAlpha(scene, true); else acgl2.drawAlpha(scene); } finally { probeEnd(world, probeAlpha); }
    if (post !== null) {
      phase = 'post';
      presentPost(post, acgl2);
      if (deferMarkers) { phase = 'drawMarkers'; acgl2.drawMarkers!(target); }
    }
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
    acgl2?.gpuFrameEnd?.(); // U0b: ends the whole-frame query and closes the timer's frame (a no-op while the timer is off)
    // A frame that died part-way is a cleared frame, not half a world (best effort: a lost context ignores GL calls; the original error is the one to surface). It is the CANVAS that is
    // cleared, also when the world was drawing into the post chain's scene target: the canvas is what the player sees.
    if (!finished) {
      try { clearTarget(world.getContext(), framebuffer, width, height, clearColour(d.fog ?? sharedFog, d.background, CLEAR_RGB, d.dungeon === true)); } catch { /* nothing more to do */ }
    }
  }
  return { frameMs };
}

/** F1: the chain's resolve, stages and composite onto the canvas, then the instance forgets its GL shadow (the chain issued raw GL). */
function presentPost(post: PostFrameApi, acgl2: Acgl2FrameApi): void {
  post.end();
  acgl2.invalidateGlState();
}
