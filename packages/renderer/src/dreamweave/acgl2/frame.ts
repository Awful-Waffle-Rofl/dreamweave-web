import * as THREE from 'three';
import type { DrawTarget, FrameInput } from '@ac/acgl2';

/** The acgl2 calls one frame makes (the `Acgl2` class satisfies this; tests pass a recording fake). */
export interface Acgl2FrameApi {
  beginFrame(f: FrameInput): void;
  drawOpaque(t: DrawTarget): void;
  drawAlpha(t: DrawTarget): void;
  invalidateGlState(): void;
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
}

export interface Acgl2FrameDeps {
  renderer: FrameRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  acgl2: Acgl2FrameApi;
  /** Sky roots (direct scene children): all the pre-pass draws. */
  sky: readonly THREE.Object3D[];
  /** Roots acgl2 draws instead (terrain, statics, buildings, scenery, punch): hidden from three's main pass for this call only. */
  ported: readonly THREE.Object3D[];
  /** The FrameInput for this frame; `outputSrgb` is known only once the target is. */
  input(outputSrgb: boolean): FrameInput;
  /** The framebuffer three has bound right now (`gl.getParameter(gl.FRAMEBUFFER_BINDING)`); read once per frame. */
  readFramebuffer(): WebGLFramebuffer | null;
  /** An empty scene, drawn to resolve a multisampled target after acgl2's last pass (see step f). */
  emptyScene: THREE.Scene;
  now(): number;
}

export type Acgl2Phase = 'beginFrame' | 'drawOpaque' | 'drawAlpha';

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

/** Whether the target stores display-encoded values: true for the canvas and the 8-bit RGBA8 scene target, false only for linear HalfFloat. */
export function targetIsDisplayEncoded(rt: THREE.WebGLRenderTarget | null): boolean {
  return !(rt && rt.texture.type === THREE.HalfFloatType);
}

/**
 * One outdoor frame drawn by acgl2 and three together, in this order (the host contract in packages/acgl2/README.md):
 *
 *   a. read the target once (framebuffer, size, encoding) while three still has it bound;
 *   b. three pre-pass, sky only (it clears: the caller's autoClear is untouched here);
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
export function drawAcgl2Frame(d: Acgl2FrameDeps): Acgl2FrameResult {
  const { renderer, scene, camera, acgl2 } = d;
  const rt = renderer.getRenderTarget();
  const framebuffer = d.readFramebuffer();
  let width: number, height: number;
  if (rt) { width = rt.width; height = rt.height; } else { renderer.getDrawingBufferSize(SIZE); width = SIZE.x; height = SIZE.y; }
  const target: DrawTarget = { framebuffer, width, height };
  const input = d.input(targetIsDisplayEncoded(rt));

  const prevAutoClear = renderer.autoClear;
  const prevAutoReset = renderer.info.autoReset;
  const hidden: THREE.Object3D[] = [];
  const hiddenWas: boolean[] = [];
  const hide = (o: THREE.Object3D): void => {
    if (!o.visible) return;
    hidden.push(o); hiddenWas.push(true);
    o.visible = false;
  };
  const unhide = (): void => {
    for (let i = hidden.length - 1; i >= 0; i--) hidden[i].visible = hiddenWas[i];
    hidden.length = 0; hiddenWas.length = 0;
  };
  const resetTo = (): void => { renderer.resetState(); renderer.setRenderTarget(rt); };

  let frameMs = 0;
  let phase: Acgl2Phase | null = null;
  let mainPassDone = false;
  let finished = false;
  try {
    renderer.info.autoReset = false;
    renderer.info.reset();

    // b. sky only: everything but the sky roots and the lights is hidden (a light's visibility changes the program variants).
    const sky = d.sky;
    for (const child of scene.children) {
      if ((child as THREE.Light).isLight) continue;
      if (sky.indexOf(child) >= 0) continue;
      hide(child);
    }
    try { renderer.render(scene, camera); } finally { unhide(); }

    // c. opaque.
    resetTo();
    acgl2.invalidateGlState();
    let t = d.now();
    phase = 'beginFrame';
    acgl2.beginFrame(input);
    phase = 'drawOpaque';
    acgl2.drawOpaque(target);
    frameMs += d.now() - t;
    phase = null;

    // d, e. three's main pass: no clear, no sky, none of the ported roots.
    resetTo();
    renderer.autoClear = false;
    for (const o of sky) hide(o);
    for (const o of d.ported) hide(o);
    try { renderer.render(scene, camera); } finally { unhide(); renderer.autoClear = prevAutoClear; }
    mainPassDone = true;

    // f. alpha.
    resetTo();
    acgl2.invalidateGlState();
    t = d.now();
    phase = 'drawAlpha';
    acgl2.drawAlpha(target);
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
