/**
 * Soft glow edges, the host side (the shader half is shaders/softDepth.ts): a single-sample snapshot of the opaque depth buffer, the per-frame fade vector, and the rule that decides which programs
 * see it.
 *
 * WHEN: `capture` runs once per frame, after the opaque world and before the alpha list (`Acgl2.drawAlpha`), and once more before the world markers when they draw on the default framebuffer
 * (`Acgl2.drawMarkers`). It runs only when the frame asked for the effect (`FrameInput.softGlow`) and something that fades will draw, so a frame without the effect pays nothing: no texture,
 * no blit, no uniform write.
 *
 * WHAT: a `blitFramebuffer` of the depth from the target the world is drawing into (the post chain's multisampled scene framebuffer, or the canvas) to a texture of the same size. A blit
 * resolves a multisampled source, which a depth renderbuffer cannot be sampled from directly; the resolve picks one sample per pixel, so a pixel on a silhouette edge may read the far side's
 * depth and its glow is not faded there (the unfaded side of a one-pixel fringe, never a hole). The texture is DEPTH24_STENCIL8, the format both sources have (the canvas asks for depth and stencil; the
 * chain's scene target is DEPTH24_STENCIL8), because a depth blit needs matching formats. A driver that refuses the blit (GL error) switches the effect off for the context's life: the glows draw as
 * they did, hard edge and all.
 *
 * WHICH PROGRAMS: whichever the executor binds. `armProgram` (called from `Executor.programHook` on every program bind) writes the frame's `u_softP` to a program that has one, found by what the
 * program HAS, not by name, the way the shadow receiver is (`ShadowPass.armProgram`). Outside a capture's span it writes the OFF vector (z = 0), so a program bound after the span never fades.
 * The per-draw mode (`u_softMode`) is the pipeline's (`ExecPipeline.soft`), set by the executor.
 *
 * ALLOCATION: nothing per frame once the texture exists; the vector and the lookups are reused.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import { SOFT_DEPTH_UNIT } from '../gl/Units.js';
import { softProjConstants } from '../shaders/softDepth.js';
import { linkInFlight } from '../gl/LinkQueue.js';

export class SoftDepth {
  private tex: WebGLTexture | null = null;
  private fb: WebGLFramebuffer | null = null;
  private w = 0;
  private h = 0;
  /** The vector `armProgram` writes while a snapshot is live: projection constants, 1 / fade metres. */
  private readonly on = new Float32Array(4);
  private readonly off = new Float32Array(4);
  private readonly proj = new Float32Array(2);
  private epoch = 0;
  private live = false;
  /** The blit was refused once (a GL error): the effect stays off until the context is restored. */
  private failed = false;
  private checked = false;
  /** The source framebuffer the last verified blit read from (the chain's scene target and the canvas are different formats of source: each gets its first blit checked). */
  private checkedSrc: WebGLFramebuffer | null = null;
  /** Books: snapshots taken, snapshots that failed, and the target size of the last one. */
  /** The fade distance this frame asks for, metres (0 = off): set by `Acgl2.beginFrame`, read by `capture` (a typed-array cell, not an argument or a double field: a double passed to a call that is not inlined is boxed on every call, and a double field's representation depends on what every caller has stored in it). */
  readonly fade = new Float64Array(1);
  readonly stats = { captures: 0, failures: 0, width: 0, height: 0 };

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {}

  /** A snapshot is live now (between a successful `capture` and `end`). */
  get isLive(): boolean { return this.live; }
  /** The snapshot texture and framebuffer exist. */
  get hasObjects(): boolean { return this.tex !== null; }
  /** The blit was refused and the effect is off for this context. */
  get isFailed(): boolean { return this.failed; }

  /**
   * Copy the depth of `src` (the framebuffer the world draws into, null = the canvas), `width` x `height`, into the snapshot and make the fade live for `this.fade[0]` metres with the projection `proj`.
   * Returns false (and leaves the fade off) when the effect cannot run: no usable size, a projection that is not a perspective, a refused blit.
   */
  capture(src: WebGLFramebuffer | null, width: number, height: number, proj: ArrayLike<number>): boolean {
    this.end();
    const fadeM = this.fade[0];
    if (this.failed || !(fadeM > 0) || !(width >= 1 && height >= 1)) return false;
    if (!softProjConstants(proj, this.proj)) return false;
    const cache = this.cache;
    // Everything below binds the SNAPSHOT framebuffer as the draw target; whichever way it leaves, the draw framebuffer goes back to `src`, the target the world is drawing into (the marker pass and the
    // alpha list draw next, and a draw into the snapshot framebuffer would sample its own attachment).
    const ok = this.copyDepth(src, width, height);
    cache.bindDrawFramebuffer(src);
    if (!ok) return false;
    cache.bindTexture2D(SOFT_DEPTH_UNIT, this.tex);
    this.on[0] = this.proj[0]; this.on[1] = this.proj[1]; this.on[2] = 1 / fadeM; this.on[3] = 2 / (Math.abs(proj[5]) * height); // a pixel's size in radians (the coplanar test's unit)
    this.live = true;
    this.epoch++;
    this.stats.captures++;
    return true;
  }

  /** The blit itself (leaves the snapshot framebuffer as the draw target). A new snapshot texture, or a different source framebuffer, gets its first blit's GL error read: a failure latches the effect off. */
  private copyDepth(src: WebGLFramebuffer | null, width: number, height: number): boolean {
    const gl = this.gl, cache = this.cache;
    // A new snapshot texture and a first blit are checked with the context (a status, an error): not while a link is in flight. The frame draws its glow edges hard.
    if (linkInFlight(gl) && !(this.tex !== null && this.w === width && this.h === height && this.checked && this.checkedSrc === src)) return false;
    if (!this.ensure(width, height)) return false;
    const verify = !this.checked || this.checkedSrc !== src;
    if (verify) gl.getError(); // drain whatever an earlier pass left, so this blit's verdict is its own
    cache.bindDrawFramebuffer(this.fb);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    cache.note(5);
    if (verify) {
      this.checked = true; this.checkedSrc = src;
      if (gl.getError() !== gl.NO_ERROR) { this.failed = true; this.stats.failures++; this.freeObjects(); return false; }
    }
    return true;
  }

  /** The span of the live snapshot is over: every program armed since is written the OFF vector the next time it is bound. */
  end(): void {
    if (!this.live) return;
    this.live = false;
    this.epoch++;
  }

  /**
   * Called with every program the executor binds (the program is current): write the frame's vector to a program that has `u_softP`. A program already written in this state costs one lookup.
   */
  armProgram(p: LinkedProgram): void {
    const loc = p.uSoftP;
    if (!loc || p.softEpoch === this.epoch) return;
    p.softEpoch = this.epoch;
    this.gl.uniform4fv(loc, this.live ? this.on : this.off);
    this.cache.note();
  }

  /** The (re)allocated snapshot texture of the size; false when the objects cannot be made or are incomplete. */
  private ensure(width: number, height: number): boolean {
    if (this.tex !== null && this.fb !== null && this.w === width && this.h === height) return true;
    this.freeObjects();
    this.checked = false; // a new texture: its first blit is verified again
    const gl = this.gl;
    const t = gl.createTexture(), fb = gl.createFramebuffer();
    if (!t || !fb) { if (t) gl.deleteTexture(t); if (fb) gl.deleteFramebuffer(fb); return false; }
    this.cache.bindTexture2D(SOFT_DEPTH_UNIT, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH24_STENCIL8, width, height);
    // texelFetch only reads level 0, but an incomplete texture (the default min filter wants mips) reads as zero: NEAREST makes it complete.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.cache.bindDrawFramebuffer(fb);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, t, 0);
    const ok = gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    this.cache.note(7);
    if (!ok) { gl.deleteFramebuffer(fb); gl.deleteTexture(t); this.cache.bindTexture2D(SOFT_DEPTH_UNIT, null); this.failed = true; this.stats.failures++; return false; }
    this.tex = t; this.fb = fb; this.w = width; this.h = height;
    this.stats.width = width; this.stats.height = height;
    return true;
  }

  private freeObjects(): void {
    const gl = this.gl;
    if (this.tex !== null) { this.cache.bindTexture2D(SOFT_DEPTH_UNIT, null); gl.deleteTexture(this.tex); }
    if (this.fb !== null) gl.deleteFramebuffer(this.fb);
    this.tex = null; this.fb = null; this.w = 0; this.h = 0;
    this.live = false; this.epoch++;
  }

  /** Free the GPU objects (the frame no longer asks for the effect for a while, or the instance is disposed). */
  release(): void { this.freeObjects(); }

  /** The context was lost: every object is gone; forget them (no delete) and allow the blit another try on the new context. */
  contextLost(): void {
    this.tex = null; this.fb = null; this.w = 0; this.h = 0;
    this.live = false; this.failed = false; this.checked = false; this.epoch++;
  }
}
