import * as THREE from 'three';
import type { DrawTarget, FrameInput } from '@ac/acgl2';

/** The acgl2 calls one frame makes (the `Acgl2` class satisfies this; tests pass a recording fake). */
export interface Acgl2FrameApi {
  beginFrame(f: FrameInput): void;
  drawOpaque(t: DrawTarget): void;
  drawAlpha(t: DrawTarget): void;
  invalidateGlState(): void;
  /** The sky (A4.5): pass 0 before drawOpaque, pass 1 after drawAlpha. Absent: the host draws the sky with three.js. */
  drawSky?(t: DrawTarget, pass: 0 | 1): number;
}

/** The slice of THREE.WebGLRenderer the frame uses. */
export interface FrameRenderer {
  autoClear: boolean;
  info: { autoReset: boolean; reset(): void };
  resetState(): void;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(rt: THREE.WebGLRenderTarget | null): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  getDrawingBufferSize(target: THREE.Vector2): THREE.Vector2;
  /** Only the GPU bisect (`gpuProbe`) reads the context. */
  getContext?(): WebGL2RenderingContext | WebGLRenderingContext;
}

export interface Acgl2FrameDeps {
  renderer: FrameRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  acgl2: Acgl2FrameApi;
  /** Sky roots (direct scene children): all the pre-pass draws. */
  sky: readonly THREE.Object3D[];
  /**
   * The scene the sky pre-pass renders (a private Scene the host keeps; see the pre-pass step). null = the legacy pre-pass: render `scene` itself
   * with every non-sky child hidden (the A/B arm `acgl2-legacy`, and the fallback when the host passes none).
   */
  skyScene?: THREE.Scene | null;
  /**
   * Set = acgl2 draws the retail sky objects (pass 0 before the world, pass 1 after it): these are three's pivots of those objects, hidden from the pre-pass
   * (what stays in the pre-pass is the clear, the gradient fallback and the script anchors with their particle emitters, which three still owns).
   * The FrameInput must carry `sky` (see `input`). null / omitted: three draws the sky objects in the pre-pass, as before.
   */
  acglSkyPivots?: readonly THREE.Object3D[] | null;
  /**
   * M6: acgl2 draws EVERYTHING the sky pre-pass held (the retail sky objects, and the gradient sphere it adopted this frame) and three has nothing left in it (no Veil, no
   * script emitter): the pre-pass is then a bare clear (the private scene holds no children, only the background), not a render of the sky roots and the lights. Needs `acglSkyPivots`.
   */
  skyTakeover?: boolean;
  /** The Veil's root while acgl2 draws the Veil (M6): it stays out of three's pre-pass (the main pass hides every sky root as before). */
  acglVeil?: THREE.Object3D | null;
  /** Roots acgl2 draws instead (terrain, statics, buildings, scenery, punch): hidden from three's main pass for this call only. */
  ported: readonly THREE.Object3D[];
  /** The FrameInput for this frame; `outputSrgb` is known only once the target is. `sky` is true when acgl2 draws the sky objects (`acglSkyPivots` set): the input then carries the sky state. */
  input(outputSrgb: boolean, sky: boolean): FrameInput;
  /** The framebuffer three has bound right now (`gl.getParameter(gl.FRAMEBUFFER_BINDING)`); read once per frame. */
  readFramebuffer(): WebGLFramebuffer | null;
  /** An empty scene, drawn to resolve a multisampled target after acgl2's last pass (see step f). */
  emptyScene: THREE.Scene;
  now(): number;
  /**
   * How a hide is undone (default `o.visible = v`). main.ts passes HiddenSubtreeMatrixSkip's `setVisibleQuiet`: the plain setter of a
   * hooked top-level child force-walks its whole subtree on show, which two hide/show rounds per frame would turn into two extra
   * full-scene matrix walks; the quiet setter leaves the subtree marked stale and the next scene walk catches it up once.
   */
  setVisible?(o: THREE.Object3D, v: boolean): void;
  /** Debug (the live probe): return right after the named step; the later steps are not drawn. */
  stopAfter?: 'none' | 'sky' | 'opaque' | 'main';
  /** GPU bisect (knobs.gpuProbe): what acgl2's sky pass 0, opaque pass and alpha pass run under (not sky pass 1). Default 'none'. */
  gpuProbe?: 'none' | 'discard' | 'scissor';
  /** M6 sun shadow: run right after `acgl2.beginFrame` (the part rows and block offsets are this frame's), before the sky and opaque passes. Absent: no shadow work. */
  shadow?: () => void;
}

export type Acgl2Phase = 'clear' | 'beginFrame' | 'drawSky' | 'drawOpaque' | 'drawAlpha';

/** acgl2 threw. Every hide, autoClear and info flag is already restored when this reaches the caller. */
export class Acgl2FrameError extends Error {
  constructor(readonly phase: Acgl2Phase, readonly mainPassDone: boolean, readonly cause: unknown) {
    super(`acgl2 ${phase} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'Acgl2FrameError';
  }
}

export interface Acgl2FrameResult {
  /** beginFrame + drawOpaque + drawAlpha wall time: acgl2's own CPU cost, outside three's passes. */
  frameMs: number;
}

const SIZE = new THREE.Vector2();
// Scratch for the hides of one call (frames do not nest, and the lists are emptied before the call returns).
const HIDDEN: THREE.Object3D[] = [];
const plainSetVisible = (o: THREE.Object3D, v: boolean): void => { o.visible = v; };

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

/**
 * One outdoor frame drawn by acgl2 and three together, in this order (the host contract in packages/acgl2/README.md):
 *
 *   a. read the target once (framebuffer, size, encoding) while three still has it bound;
 *   b. three pre-pass, sky only, rendered through a private scene that holds the sky roots and the lights (it clears: the caller's autoClear is
 *      untouched here; the world scene is not hidden, walked or re-lit, see the step in the code);
 *   c. renderer.resetState(), re-set the target, acgl2.invalidateGlState(), acgl2.beginFrame + drawOpaque;
 *   d. renderer.resetState(), re-set the target (resetState rebinds the canvas);
 *   e. three main pass, autoClear OFF, the sky and the ported roots hidden;
 *   f. renderer.resetState(), re-set the target, acgl2.invalidateGlState(), acgl2.drawAlpha, renderer.resetState(), re-set the target,
 *      then (a multisampled target only) an empty three render so three resolves what acgl2 drew into the multisampled buffer.
 *
 * Re-setting the target after a resetState is what rebinds the framebuffer and viewport (resetState binds the canvas); acgl2 does
 * not own either (README, host contract). Every `visible` flag, `autoClear` and `info.autoReset` this call changes is restored in
 * a `finally`, and the renderer is left reset with the caller's target current whatever throws. An acgl2 throw is rethrown as
 * Acgl2FrameError (after that cleanup) saying which phase failed and whether three's main pass had already drawn.
 *
 * three's `info.render` is accumulated over both passes (autoReset off, reset once here) so the counters the recorder and
 * GfxPipeline read describe the whole three side of the frame.
 */
/** GPU bisect: turn the probe on around acgl2's draws; returns what to undo. Nothing at all (and no GL call) when the probe is off. */
function probeBegin(renderer: Pick<FrameRenderer, 'getContext'>, probe: 'none' | 'discard' | 'scissor' | undefined): 'none' | 'discard' | 'scissor' {
  if (probe === undefined || probe === 'none') return 'none';
  const gl = renderer.getContext!() as WebGL2RenderingContext;
  if (probe === 'discard') gl.enable(gl.RASTERIZER_DISCARD);
  else { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 1, 1); }
  return probe;
}

function probeEnd(renderer: Pick<FrameRenderer, 'getContext'>, on: 'none' | 'discard' | 'scissor'): void {
  if (on === 'none') return;
  const gl = renderer.getContext!() as WebGL2RenderingContext;
  if (on === 'discard') gl.disable(gl.RASTERIZER_DISCARD);
  else gl.disable(gl.SCISSOR_TEST);
}

export function drawAcgl2Frame(d: Acgl2FrameDeps): Acgl2FrameResult {
  const { renderer, scene, camera, acgl2 } = d;
  const skyPivots = d.acglSkyPivots && acgl2.drawSky ? d.acglSkyPivots : null;
  const rt = renderer.getRenderTarget();
  const framebuffer = d.readFramebuffer();
  let width: number, height: number;
  if (rt) { width = rt.width; height = rt.height; } else { renderer.getDrawingBufferSize(SIZE); width = SIZE.x; height = SIZE.y; }
  const target: DrawTarget = { framebuffer, width, height };
  const input = d.input(targetIsDisplayEncoded(rt), skyPivots !== null);

  const prevAutoClear = renderer.autoClear;
  const prevAutoReset = renderer.info.autoReset;
  const setVisible = d.setVisible ?? plainSetVisible;
  const hidden = HIDDEN;
  hidden.length = 0;
  const hide = (o: THREE.Object3D): void => {
    if (!o.visible) return;
    hidden.push(o);
    o.visible = false;
  };
  const unhide = (): void => {
    for (let i = hidden.length - 1; i >= 0; i--) setVisible(hidden[i], true);
    hidden.length = 0;
  };
  const resetTo = (): void => { renderer.resetState(); renderer.setRenderTarget(rt); };

  let frameMs = 0;
  let phase: Acgl2Phase | null = null;
  let mainPassDone = false;
  let finished = false;
  try {
    renderer.info.autoReset = false;
    renderer.info.reset();

    // b. sky only. The sky roots (and the scene's own lights: the retail sky materials are Lambert programs, so the light count is part of their
    // program key) are rendered as the children of a private scene, NOT reparented: `children` is filled directly, so every root keeps its real parent
    // and its world matrix. That keeps the pre-pass out of the world scene entirely: no per-child hide and unhide of everything else, no walk of it,
    // and above all no change to the world scene's light state. three keeps one render state (and one lights.state.version) per scene; hiding the
    // world around a render used to switch the object-light carriers off and on again (their owners were hidden, ObjectLightCarrier.sync) and so
    // bumped the version twice a frame, which made three rebuild the program parameters (getParameters, getProgram) of EVERY material the main pass drew.
    const sky = d.sky;
    const skyScene = d.skyScene ?? null;
    if (skyPivots) for (const o of skyPivots) hide(o); // acgl2 draws them (below); the anchors and emitters beside them stay in the pre-pass
    if (skyScene) {
      const kids = skyScene.children;
      kids.length = 0;
      if (!(d.skyTakeover === true && skyPivots)) {
        for (const child of scene.children) if ((child as THREE.Light).isLight) kids.push(child);
        for (const o of sky) if (o !== d.acglVeil) kids.push(o);
      }
      skyScene.background = scene.background;
      skyScene.fog = scene.fog;
      skyScene.environment = scene.environment;
      // Not copied: environmentIntensity/Rotation, backgroundIntensity/Rotation/Blurriness. Nothing in the host sets them or an environment map
      // today (the background is a plain Colour), so the pre-pass and the world scene agree. Copy them here when one is introduced.
      try { renderer.render(skyScene, camera); } finally { kids.length = 0; }
    } else {
      // Everything but the sky roots and the lights is hidden (a light's visibility changes the program variants).
      for (const child of scene.children) {
        if ((child as THREE.Light).isLight) continue;
        if (sky.indexOf(child) >= 0) continue;
        hide(child);
      }
      try { renderer.render(scene, camera); } finally { unhide(); }
    }
    if (skyPivots) unhide(); // the pre-pass is over: the pivots are visible again, for three's main pass and the Enhanced sky hooks (acgl2's own evaluator never reads their visibility)
    if (d.stopAfter === 'sky') { resetTo(); finished = true; return { frameMs }; }

    // c. opaque.
    resetTo();
    acgl2.invalidateGlState();
    let t = d.now();
    phase = 'beginFrame';
    acgl2.beginFrame(input);
    d.shadow?.();
    const probeOn = probeBegin(renderer, d.gpuProbe);
    try {
      if (skyPivots) { phase = 'drawSky'; acgl2.drawSky!(target, 0); }
      phase = 'drawOpaque';
      acgl2.drawOpaque(target);
    } finally { probeEnd(renderer, probeOn); }
    frameMs += d.now() - t;
    phase = null;
    if (d.stopAfter === 'opaque') { resetTo(); finished = true; return { frameMs }; }

    // d, e. three's main pass: no clear, no sky, none of the ported roots.
    resetTo();
    renderer.autoClear = false;
    for (const o of sky) hide(o);
    for (const o of d.ported) hide(o);
    // A scene.background Colour makes three clear colour AND depth before it draws, whatever autoClear says (WebGLBackground forces the
    // clear for a Color background): it would erase the sky and everything acgl2 just drew. The live Enhanced scene has one (the fog grey).
    const background = scene.background;
    scene.background = null;
    try { renderer.render(scene, camera); } finally { scene.background = background; unhide(); renderer.autoClear = prevAutoClear; }
    mainPassDone = true;
    if (d.stopAfter === 'main') { resetTo(); finished = true; return { frameMs }; }

    // f. alpha.
    resetTo();
    acgl2.invalidateGlState();
    t = d.now();
    // The after-sky pass (weather) sits between the opaque world and the alpha flush: LScape::draw @ 00506330 runs GameSky::Draw(sky, 1) after the landscape walk and
    // PView::DrawCells @ 005a4840 flushes the alpha list after LScape::draw, so the landscape's translucent surfaces blend over the weather sheet.
    if (skyPivots) { phase = 'drawSky'; acgl2.drawSky!(target, 1); }
    phase = 'drawAlpha';
    const probeAlpha = probeBegin(renderer, d.gpuProbe);
    try { acgl2.drawAlpha(target); } finally { probeEnd(renderer, probeAlpha); }
    frameMs += d.now() - t;
    phase = null;
    resetTo();
    if (rt && rt.samples > 0) {
      renderer.autoClear = false;
      try { renderer.render(d.emptyScene, camera); } finally { renderer.autoClear = prevAutoClear; }
    }
    finished = true;
  } catch (err) {
    if (phase === null) throw err;
    throw new Acgl2FrameError(phase, mainPassDone, err);
  } finally {
    unhide();
    renderer.autoClear = prevAutoClear;
    renderer.info.autoReset = prevAutoReset;
    // acgl2 may have died mid-pass: three must not inherit its state, and the caller (the Enhanced pipeline) expects its target current.
    if (!finished) { try { resetTo(); } catch { /* the original error is the one to surface */ } }
  }
  return { frameMs };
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
  /** Debug bisect (knobs.stopAfter), the same names as the three frame: 'sky' ends after sky pass 0, 'opaque' after the opaque pass, 'main' after sky pass 1 (there is no three main pass); the frame is still cleared. */
  stopAfter?: 'none' | 'sky' | 'opaque' | 'main';
  /** GPU bisect (knobs.gpuProbe): what sky pass 0, the opaque pass and the alpha pass run under. */
  gpuProbe?: 'none' | 'discard' | 'scissor';
  /** The overlay hook: runs after the alpha pass with the target current. Absent = nothing. A throw is reported through `onOverlayError` and costs only the overlay. */
  overlay?: (f: Acgl2OverlayFrame) => void;
  onOverlayError?: (err: unknown) => void;
  /** M6 sun shadow: run right after `acgl2.beginFrame`, before sky pass 0 and the opaque pass (the same place as the three frame's). Absent: no shadow work. */
  shadow?: () => void;
}

const RAW_BG = new THREE.Color();
const CLEAR_RGB = new Float32Array(3);

/** The colour the world frame starts from: the scene's fog colour, which acgl2's shaders blend toward (read as display-encoded bytes, the way FrameInputBuilder hands it over), else the scene background, else black. */
function clearColour(scene: THREE.Scene, out: Float32Array): Float32Array {
  const fog = scene.fog as THREE.Fog | null;
  if (fog && fog.isFog) {
    fog.color.getRGB(RAW_BG, THREE.SRGBColorSpace);
    out[0] = RAW_BG.r; out[1] = RAW_BG.g; out[2] = RAW_BG.b;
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
 * M6 step 5: one world frame drawn by acgl2 and NOTHING else (`knobs.threeOff`). three.js is never asked to render, so none of its per-frame work happens: no program or light-state setup, no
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
 * What acgl2 cannot draw is absent. A throw in 3 or 4 is rethrown as Acgl2FrameError after the frame was cleared (best effort: a lost context ignores GL calls), `mainPassDone` false so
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
    clearTarget(renderer.getContext(), framebuffer, width, height, clearColour(scene, CLEAR_RGB));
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
    throw new Acgl2FrameError(phase, false, err);
  } finally {
    // A frame that died part-way is a cleared frame, not half a world (best effort: a lost context ignores GL calls; the original error is the one to surface).
    if (!finished) {
      try { resetTo(); clearTarget(renderer.getContext(), framebuffer, width, height, clearColour(scene, CLEAR_RGB)); resetTo(); } catch { /* nothing more to do */ }
    }
  }
  return { frameMs };
}
