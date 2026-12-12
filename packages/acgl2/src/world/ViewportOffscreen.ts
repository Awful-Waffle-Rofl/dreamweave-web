/**
 * An offscreen target for a second viewport (A4.8c.1): the picture the UI draws its own 3D views into a 2D canvas with (the inventory paperdoll, the
 * character-creation views, the examine portrait). The core owns the framebuffer, a colour renderbuffer (RGBA8) and a depth renderbuffer (DEPTH_COMPONENT24),
 * keeps them across calls of the same size, builds them again after a lost context, and `read` copies the picture into a buffer the caller owns.
 *
 *   const off = vp.offscreen(width, height);            // the same object while the size is unchanged
 *   vp.render(off.target, timeSec);                     // draws into the target (the whole target is the viewport's rect)
 *   off.read(imageData.data's Uint8Array);              // top row first, RGBA, straight alpha, display-encoded colour: `putImageData` as it is
 *
 * What the target pins, so the bytes need no conversion on the CPU (the three.js path rendered into a LINEAR target and encoded sRGB on the CPU,
 * `copyRenderTargetToImageData`; acgl2's colour is retail's gamma-space product already):
 *  - colour is display-encoded whatever the viewport's `outputSrgb` says (a render into this target uses 1, the same rule as a canvas);
 *  - the colour is cleared to (0, 0, 0, 0) before the draw unless the viewport has a `clearColor`, so a pixel nothing covered reads alpha 0;
 *  - alpha is COVERAGE: an opaque surface writes 255 and an alpha-blended one accumulates `a + (1 - a) * dst.a` (separate alpha factors, see
 *    `Viewport.pipelines`), where the canvas path's plain factors would give a * a. The colour of a translucent pixel is premultiplied by its alpha
 *    (SRC_ALPHA blending over a transparent clear), which is also what the three.js path read back, so the two agree there as well.
 *
 * GL state: building the objects binds a framebuffer and renderbuffers, so the call that builds them (`offscreen`, or the first `target.framebuffer` after a
 * lost context, which `render` makes) belongs between `renderer.resetState()` and `invalidateGlState()` like `render` itself. `read` binds the READ framebuffer
 * and puts it back to the default one.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';

/** Where a viewport draws: the host's framebuffer (null = the canvas). The rect is in its pixels. */
export interface ViewportTarget {
  readonly framebuffer: WebGLFramebuffer | null;
  /**
   * An image target (`Viewport.offscreen`): the whole target of `width` x `height` is the rect (the viewport's own rect is ignored), the colour is display-encoded,
   * cleared to transparent and alpha is coverage. Absent or false for the host's own framebuffer and the canvas.
   */
  readonly image?: boolean;
  readonly width?: number;
  readonly height?: number;
}

export interface OffscreenView {
  readonly width: number;
  readonly height: number;
  /** Pass to `Viewport.render`. Reading `framebuffer` rebuilds the GL objects after a lost context; it throws once the target was replaced by another size or disposed. */
  readonly target: ViewportTarget;
  /**
   * Copy the picture into `into` (at least `width * height * 4` bytes, RGBA, the TOP row first, straight alpha): the order and encoding `ImageData` wants.
   * False, and `into` untouched, while the GL objects do not exist (a lost context, before the next render). Allocates nothing.
   */
  read(into: Uint8Array): boolean;
}

export class ViewportOffscreen implements OffscreenView {
  readonly target: ViewportTarget;
  private fb: WebGLFramebuffer | null = null;
  private colour: WebGLRenderbuffer | null = null;
  private depth: WebGLRenderbuffer | null = null;
  private built = false;
  private dead = false;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, readonly width: number, readonly height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error(`acgl2: an offscreen target needs a positive integer size (got ${width} x ${height})`);
    const max = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as unknown;
    if (typeof max === 'number' && (width > max || height > max)) throw new Error(`acgl2: an offscreen target of ${width} x ${height} exceeds MAX_RENDERBUFFER_SIZE ${max}`);
    const self = this;
    this.target = { get framebuffer() { return self.ensure(); }, image: true, width, height };
    this.ensure(); // built now: a failure (an incomplete framebuffer) is reported by the call that asked for the target
  }

  /** The framebuffer, built if the context was lost since (or never built). */
  private ensure(): WebGLFramebuffer | null {
    if (this.dead) throw new Error('acgl2: this offscreen target was replaced (another size) or its viewport was disposed');
    if (!this.built) this.build();
    return this.fb;
  }

  private build(): void {
    const gl = this.gl, w = this.width, h = this.height;
    const fb = gl.createFramebuffer(), colour = gl.createRenderbuffer(), depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, colour);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colour);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.cache.invalidate(); // raw binds above: the cache's shadow of the draw framebuffer is no longer true
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fb); gl.deleteRenderbuffer(colour); gl.deleteRenderbuffer(depth);
      throw new Error(`acgl2: the ${w} x ${h} offscreen framebuffer is incomplete (status 0x${(status as number).toString(16)})`);
    }
    this.fb = fb; this.colour = colour; this.depth = depth; this.built = true;
  }

  read(into: Uint8Array): boolean {
    if (this.dead) throw new Error('acgl2: this offscreen target was replaced (another size) or its viewport was disposed');
    const w = this.width, h = this.height, row = w * 4;
    if (into.length < row * h) throw new RangeError(`acgl2: the read buffer holds ${into.length} bytes, ${row * h} are needed`);
    if (!this.built) return false;
    const gl = this.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fb);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, into);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    // GL rows run bottom to top, ImageData's top to bottom: swap them in place (no scratch row, so nothing is allocated).
    for (let top = 0, bottom = h - 1; top < bottom; top++, bottom--) {
      const a = top * row, b = bottom * row;
      for (let i = 0; i < row; i++) { const t = into[a + i]; into[a + i] = into[b + i]; into[b + i] = t; }
    }
    return true;
  }

  /** The context was lost and restored: the objects are gone (not deleted: they belong to the old context); the next use builds them again. */
  contextLost(): void { this.fb = null; this.colour = null; this.depth = null; this.built = false; }

  /** Give the GL objects back. The target is dead for good: `framebuffer` and `read` throw afterwards, so a stale `target` can never fall through to the canvas. */
  dispose(): void {
    if (this.dead) return;
    this.dead = true;
    if (this.built) { this.gl.deleteFramebuffer(this.fb); this.gl.deleteRenderbuffer(this.colour); this.gl.deleteRenderbuffer(this.depth); }
    this.fb = null; this.colour = null; this.depth = null; this.built = false;
  }
}
