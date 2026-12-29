/**
 * DreamWeave (PERF.async-luma-check): the black-screen check's sample of the world canvas (BUG.dungeon-login-black,
 * WorldReporter lumaMean / lumaDarkPct) without a wait for the graphics card inside the drawing frame.
 *
 * The upstream path (scene/CanvasLuma.ts) draws the WebGL canvas into a 2D canvas and reads that back, which waits for the
 * card: 22 to 38 ms in one frame on an RX 570 test PC. Here the method is the black-frame watcher's (blackFrameSampler.ts):
 * right after the world draw, in the same task, LUMA_SAMPLE_H full-width rows of the default framebuffer are queued into a
 * pixel-pack buffer and fenced, and the bytes are collected from a timer once the fence has signalled.
 *
 * What is read: the canvas itself, after the post effects, as the sRGB bytes on screen. readPixels resolves a multisampled
 * canvas by itself, so antialiasing needs nothing here. The rows lie at the heights of the upstream grid's rows and every
 * pixel of them counts (the upstream downscale takes LUMA_SAMPLE_W points of each), so the number is at least as steady.
 *
 * GL state: the read framebuffer and pixel-pack buffer bindings are changed and put back as they were. Neither is in acgl2's
 * state shadow (GlStateCache) and nothing that is gets touched, so acgl2 has nothing to forget. The bindings are asked for
 * with getParameter, which the browser answers from its own record without asking the card.
 *
 * `done` is called exactly once: with the sample, or with null (no size, a lost context, a failed or refused read, a newer
 * request on the same canvas, or no answer within LUMA_GIVE_UP_MS). Every read frees its buffer and fence when it settles.
 */
import { LUMA_SAMPLE_H, lumaStats, type LumaSample } from '../../telemetry/WorldReporter.js';
import { PboRowSampler, type SamplerGL } from './blackFrameSampler.js';

/** How often a read in flight is asked whether its fence has signalled (ms). A timer, not rAF: a hidden tab gets no frames. */
export const LUMA_POLL_MS = 16;
/** A read not answered by then is given up (ms). */
export const LUMA_GIVE_UP_MS = 10_000;

/** The WebGL2 slice a read uses. */
export interface LumaGL extends SamplerGL {
  readonly READ_FRAMEBUFFER: number;
  readonly READ_FRAMEBUFFER_BINDING: number;
  readonly PIXEL_PACK_BUFFER_BINDING: number;
  getParameter(pname: number): unknown;
  bindFramebuffer(target: number, framebuffer: unknown): void;
}

/** The world canvas parts a read uses (scene/WorldCanvas.ts satisfies it). */
export interface LumaWorld {
  readonly domElement: { addEventListener(type: string, fn: () => void): void; removeEventListener(type: string, fn: () => void): void };
  getContext(): unknown;
}

/** The read in flight on each world canvas: calling it gives that read up. */
const inFlight = new WeakMap<object, () => void>();

/** Run `fn` and leave the pixel-pack buffer bound as it was. */
function keepingPackBuffer(gl: LumaGL, fn: () => void): void {
  const pack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
  try { fn(); } finally { gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack); }
}

/** Sample the frame `world` has just drawn; `done` gets the sample a few frames later, or null. Call in the drawing task. */
export function sampleLumaAsync(world: LumaWorld, done: (sample: LumaSample | null) => void): void {
  const canvas = world.domElement;
  inFlight.get(canvas)?.(); // a newer request replaces the one in flight, which gets null

  let sampler: PboRowSampler | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  /** Set by the sampler's callbacks; undefined while the read is in flight. */
  let result: LumaSample | null | undefined;
  let stats: LumaSample | null = null;

  const finish = (sample: LumaSample | null): void => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    canvas.removeEventListener('webglcontextlost', onLost);
    if (inFlight.get(canvas) === cancel) inFlight.delete(canvas);
    try { sampler?.dispose(); } catch { /* the context is gone, and its objects with it */ }
    done(sample);
  };
  const cancel = (): void => finish(null);
  const onLost = (): void => {
    sampler?.contextLost(); // forget the dead context's buffer and fence: no GL call on them
    finish(null);
  };

  try {
    const gl = world.getContext() as LumaGL;
    const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
    if (gl.isContextLost() || !(width >= 1) || !(height >= 1)) { finish(null); return; }
    sampler = new PboRowSampler(
      gl,
      () => { result = stats; },
      () => { result = null; },
      { rows: Math.min(LUMA_SAMPLE_H, height), reduce: (rgba) => { stats = lumaStats(rgba); } },
    );
    const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    keepingPackBuffer(gl, () => {
      try {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        sampler!.issue(0, width, height);
      } finally {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      }
    });
    if (result !== undefined) { finish(result); return; }

    const startedAt = performance.now();
    const poll = (): void => {
      timer = null;
      try {
        keepingPackBuffer(gl, () => sampler!.poll());
      } catch {
        finish(null);
        return;
      }
      if (result !== undefined) finish(result);
      else if (performance.now() - startedAt >= LUMA_GIVE_UP_MS) finish(null);
      else timer = setTimeout(poll, LUMA_POLL_MS);
    };
    inFlight.set(canvas, cancel);
    canvas.addEventListener('webglcontextlost', onLost);
    timer = setTimeout(poll, LUMA_POLL_MS);
  } catch {
    finish(null);
  }
}
