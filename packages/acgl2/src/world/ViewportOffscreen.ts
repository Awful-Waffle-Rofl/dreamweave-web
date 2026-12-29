/**
 * An offscreen target for a second viewport (A4.8c.1): the picture the UI draws its own 3D views into a 2D canvas with (the inventory paperdoll, the
 * character-creation views, the examine portrait). The core owns the framebuffer, a colour renderbuffer (RGBA8) and a depth renderbuffer (DEPTH_COMPONENT24),
 * keeps them across calls of the same size, builds them again after a lost context, and `read` copies the picture into a buffer the caller owns.
 *
 * MULTISAMPLING: when the context offers it (MAX_SAMPLES > 0) the draw goes to a 4x (or the most the context has) multisample colour + depth renderbuffer pair
 * and `read` first resolves it (`blitFramebuffer`, COLOR only, same rect, NEAREST) into a single-sample framebuffer that `readPixels` then reads: the retail
 * client's antialiased edges, which a hidden canvas's `antialias` attribute cannot give an offscreen target (it only multisamples the DEFAULT framebuffer).
 * With MAX_SAMPLES 0 the target is the single-sample pair. Either way `read` ends with one more blit into a single-sample READ framebuffer with the rows
 * turned over (GL's bottom-up rows into ImageData's top-down: a flipped blit is free on the GPU, where the byte-by-byte row swap it replaces cost about 3 ms of
 * a 960 x 1280 frame in JS), and `readPixels` takes that. The resolve averages the PREMULTIPLIED colour the blend wrote, so an
 * edge pixel's coverage alpha is intermediate and `read`'s un-premultiply gives the straight colour.
 *
 *   const off = vp.offscreen(width, height);            // the same object while the size is unchanged
 *   vp.render(off.target, timeSec);                     // draws into the target (the whole target is the viewport's rect)
 *   off.read(imageData.data);                           // top row first, RGBA, straight alpha, display-encoded colour: `putImageData` as it is (a Uint8ClampedArray is fine)
 *
 * What the target pins, so the bytes need no conversion on the CPU (the three.js path rendered into a LINEAR target and encoded sRGB on the CPU,
 * `copyRenderTargetToImageData`; acgl2's colour is retail's gamma-space product already):
 *  - colour is display-encoded whatever the viewport's `outputSrgb` says (a render into this target uses 1, the same rule as a canvas);
 *  - the colour is cleared to (0, 0, 0, 0) before the draw unless the viewport has a `clearColor`, so a pixel nothing covered reads alpha 0;
 *  - alpha is COVERAGE: an opaque surface writes 255 and an alpha-blended one accumulates `a + (1 - a) * dst.a` (separate alpha factors, `imageBlend`),
 *    where the canvas path's plain factors would give a * a. Over the transparent clear the GL colour of a translucent pixel is premultiplied by its alpha
 *    (SRC_ALPHA blending); `read` un-premultiplies it, so the bytes are STRAIGHT alpha (what `putImageData` takes) and compositing them over a background gives
 *    `a * c + (1 - a) * bg`, retail's blend. Not modelled: inverse-alpha surfaces (see `imageBlend`, which also says how the clip and additive blends are kept consistent with it).
 *
 * GL state: building the objects binds a framebuffer and renderbuffers, so the call that builds them (`offscreen`, or the first `target.framebuffer` after a
 * lost context, which `render` makes) belongs between `renderer.resetState()` and `invalidateGlState()` like `render` itself. `read` binds the READ framebuffer
 * and puts it back to the default one.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import { linkInFlight } from '../gl/LinkQueue.js';

/**
 * The blend of a pipeline as an image target wants it. The RULE every blended pipeline must satisfy in an image target, because `OffscreenView.read`
 * un-premultiplies every pixel with 0 < alpha < 255: over the transparent clear the GL pixel is (alpha * straight colour, coverage alpha).
 *  - a source-alpha blend (colour SRC_ALPHA) already writes a * c; alpha gets (ONE, ONE_MINUS_SRC_ALPHA) - `a + (1 - a) * dst.a`, where the colour's own
 *    factors would give `a * a` - and an additive source-alpha one (dst ONE) saturates it (ONE, ONE);
 *  - the clip blend (ONE, ONE_MINUS_SRC_ALPHA, the alpha-tested pass: its fractional alpha is the filtered texel's, at a cutout edge) writes the STRAIGHT colour
 *    with ONE, which `read` would then brighten by 1 / alpha: it takes the source-alpha colour factor instead, which is the same "over" operator with the
 *    colour premultiplied (a * c + (1 - a) * dst), and reads back as exactly c;
 *  - the additive-only blend (ONE, ONE: light added to the picture) has no coverage to give: its alpha factors are (ZERO, ONE), so the glow adds colour to what
 *    is drawn already and leaves the alpha alone (a glow over nothing stays alpha 0 and `read` passes it through untouched, where (c, a) would be brightened).
 * NOT MODELLED: the inverse-alpha blends (src ONE_MINUS_SRC_ALPHA: retail's InvAlpha, `PIPE_MESH_INVALPHA` and `_ADD`) weight the colour by `1 - a`, and no
 * alpha factor turns the written alpha `a` into the coverage `1 - a`, so they keep the colour factors: over the clear they write ((1 - a) * c, a * (1 - a)),
 * which `read` then un-premultiplies (to c / a, capped), so a pixel only they touched is wrong. Pinned by `tests/verify-acgl2-viewport-offscreen.ts`.
 */
export function imageBlend(gl: WebGL2RenderingContext, b: { src: number; dst: number; srcA?: number; dstA?: number }): { src: number; dst: number; srcA?: number; dstA?: number } {
  if (b.src === gl.SRC_ALPHA) return { src: b.src, dst: b.dst, srcA: gl.ONE, dstA: b.dst === gl.ONE ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA };
  if (b.src === gl.ONE && b.dst === gl.ONE_MINUS_SRC_ALPHA) return { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA };
  if (b.src === gl.ONE && b.dst === gl.ONE) return { src: b.src, dst: b.dst, srcA: gl.ZERO, dstA: gl.ONE };
  return b;
}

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
  /** The sample count of the render target: 4 (or the context's MAX_SAMPLES when lower) where the context multisamples, else 0 (single sample). */
  readonly samples: number;
  /** Pass to `Viewport.render`. Reading `framebuffer` rebuilds the GL objects after a lost context; it throws once the target was replaced by another size or disposed. */
  readonly target: ViewportTarget;
  /**
   * Copy the picture into `into` (at least `width * height * 4` bytes; a `Uint8Array` or an `ImageData`'s `Uint8ClampedArray`; RGBA, the TOP row first, straight
   * alpha): the order and encoding `ImageData` wants.
   * False, and `into` untouched, while the GL objects do not exist or the context is lost (before the next render after a restore). Allocates nothing once the same
   * buffer is read again (a `Uint8ClampedArray` gets one `Uint8Array` view of it the first time, kept for the next reads).
   */
  read(into: Uint8Array | Uint8ClampedArray): boolean;
}

/** The multisample count asked for (the context's MAX_SAMPLES caps it; WebGL2 guarantees at least 4 where multisampling exists at all). */
const MSAA_SAMPLES = 4;
const primed = new WeakMap<WebGL2RenderingContext, { size: unknown; samples: unknown }>();
/** Read the two limits an offscreen target needs now, while nothing is in flight (queue mode, gl/LinkQueue.ts). */
export function primeOffscreenLimits(gl: WebGL2RenderingContext): void {
  primed.set(gl, { size: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), samples: gl.getParameter(gl.MAX_SAMPLES) });
}

/** The word-wise alpha scan reads the alpha byte as the top one of a 32-bit load. */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export class ViewportOffscreen implements OffscreenView {
  readonly target: ViewportTarget;
  /** The framebuffer a render draws into: multisample when `samples` > 0, else the same single-sample framebuffer `read` reads. */
  private fb: WebGLFramebuffer | null = null;
  private colour: WebGLRenderbuffer | null = null;
  private depth: WebGLRenderbuffer | null = null;
  /** Multisample only: the single-sample framebuffer the resolve blit writes, and its colour renderbuffer. */
  private resolveFb: WebGLFramebuffer | null = null;
  private resolveColour: WebGLRenderbuffer | null = null;
  /** The framebuffer `readPixels` reads: the picture with its rows turned over (top row first), and its colour renderbuffer. */
  private readFb: WebGLFramebuffer | null = null;
  private readColour: WebGLRenderbuffer | null = null;
  /** The sample count of the render target (0 = single sample), fixed at construction from MAX_SAMPLES. */
  readonly samples: number;
  private built = false;
  private dead = false;
  private view: Uint8Array | null = null;
  private viewOf: Uint8ClampedArray | null = null;
  private words: Uint32Array | null = null;
  private wordsOf: Uint8Array | null = null;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, readonly width: number, readonly height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error(`acgl2: an offscreen target needs a positive integer size (got ${width} x ${height})`);
    const known = primed.get(gl); // queue mode: read when the instance was built, so a view made while a link is in flight asks nothing
    const max = (known !== undefined ? known.size : gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) as unknown;
    if (typeof max === 'number' && (width > max || height > max)) throw new Error(`acgl2: an offscreen target of ${width} x ${height} exceeds MAX_RENDERBUFFER_SIZE ${max}`);
    const maxSamples = (known !== undefined ? known.samples : gl.getParameter(gl.MAX_SAMPLES)) as unknown;
    this.samples = typeof maxSamples === 'number' && maxSamples > 0 ? Math.min(MSAA_SAMPLES, maxSamples) : 0;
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
    const gl = this.gl, w = this.width, h = this.height, n = this.samples;
    const fb = gl.createFramebuffer(), colour = gl.createRenderbuffer(), depth = gl.createRenderbuffer();
    // The multisample pair (or the plain pair when the context has no multisampling) is what a render draws into.
    gl.bindRenderbuffer(gl.RENDERBUFFER, colour);
    if (n > 0) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, n, gl.RGBA8, w, h); else gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    if (n > 0) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, n, gl.DEPTH_COMPONENT24, w, h); else gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colour);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    // With a queued program link in flight the status is not asked (it would wait for the link): these are standard formats at sizes the context's limit allows.
    const statusNow = (): number => (linkInFlight(gl) ? gl.FRAMEBUFFER_COMPLETE : gl.checkFramebufferStatus(gl.FRAMEBUFFER));
    let status = statusNow();
    // The resolve target (multisample only): a single-sample colour renderbuffer the blit writes and `readPixels` reads (no depth: a COLOR blit).
    let resolveFb: WebGLFramebuffer | null = null, resolveColour: WebGLRenderbuffer | null = null;
    if (n > 0 && status === gl.FRAMEBUFFER_COMPLETE) {
      resolveFb = gl.createFramebuffer(); resolveColour = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, resolveColour);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, resolveColour);
      status = statusNow();
    }
    // The read framebuffer: the same single-sample colour pair, the flipped copy `readPixels` reads.
    let readFb: WebGLFramebuffer | null = null, readColour: WebGLRenderbuffer | null = null;
    if (status === gl.FRAMEBUFFER_COMPLETE) {
      readFb = gl.createFramebuffer(); readColour = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, readColour);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, readFb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, readColour);
      status = statusNow();
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.cache.invalidate(); // raw binds above: the cache's shadow of the draw framebuffer is no longer true
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fb); gl.deleteRenderbuffer(colour); gl.deleteRenderbuffer(depth);
      if (resolveFb) gl.deleteFramebuffer(resolveFb);
      if (resolveColour) gl.deleteRenderbuffer(resolveColour);
      if (readFb) gl.deleteFramebuffer(readFb);
      if (readColour) gl.deleteRenderbuffer(readColour);
      throw new Error(`acgl2: the ${w} x ${h} offscreen framebuffer is incomplete (status 0x${(status as number).toString(16)})`);
    }
    this.fb = fb; this.colour = colour; this.depth = depth; this.resolveFb = resolveFb; this.resolveColour = resolveColour; this.readFb = readFb; this.readColour = readColour; this.built = true;
  }

  read(into: Uint8Array | Uint8ClampedArray): boolean {
    if (this.dead) throw new Error('acgl2: this offscreen target was replaced (another size) or its viewport was disposed');
    const w = this.width, h = this.height, row = w * 4;
    if (into.length < row * h) throw new RangeError(`acgl2: the read buffer holds ${into.length} bytes, ${row * h} are needed`);
    const gl = this.gl;
    // A lost context answers nothing (readPixels is a no-op), and `contextLost()` only runs once the context is RESTORED: between the two `built` is still true, so ask the context.
    if (!this.built || gl.isContextLost() || linkInFlight(gl)) return false; // `readPixels` waits for every queued link: the view keeps its picture and is drawn again after
    let u8: Uint8Array;
    if (into instanceof Uint8Array) u8 = into;
    else { // an ImageData's Uint8ClampedArray: readPixels takes a Uint8Array, so read through a view of the same memory (kept while the caller reads the same buffer)
      if (this.view === null || this.viewOf !== into) { this.view = new Uint8Array(into.buffer, into.byteOffset, into.byteLength); this.viewOf = into; }
      u8 = this.view;
    }
    this.resolve();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.readFb);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, u8);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    // The GL colour is premultiplied by alpha where a surface blended (SRC_ALPHA over the transparent clear); ImageData is straight: divide it out (rounded, integer, in place).
    // Almost every pixel is fully opaque or fully empty, so the scan is one 32-bit load per pixel (the alpha byte is the top one: little endian) when the buffer allows it.
    const n = row * h;
    if (LITTLE_ENDIAN && (u8.byteOffset & 3) === 0) {
      const px = this.words !== null && this.wordsOf === u8 ? this.words : (this.words = new Uint32Array(u8.buffer, u8.byteOffset, n >> 2), this.wordsOf = u8, this.words);
      for (let k = 0, m = n >> 2; k < m; k++) {
        const a = px[k] >>> 24;
        if (a === 255 || a === 0) continue;
        this.unpremultiply(u8, k << 2, a);
      }
    } else {
      for (let i = 0; i < n; i += 4) {
        const a = u8[i + 3];
        if (a === 255 || a === 0) continue;
        this.unpremultiply(u8, i, a);
      }
    }
    return true;
  }

  /** One pixel's premultiplied colour to straight (rounded, integer, capped at 255). */
  private unpremultiply(b: Uint8Array, i: number, a: number): void {
    const half = a >> 1;
    let c = ((b[i] * 255 + half) / a) | 0; b[i] = c > 255 ? 255 : c;
    c = ((b[i + 1] * 255 + half) / a) | 0; b[i + 1] = c > 255 ? 255 : c;
    c = ((b[i + 2] * 255 + half) / a) | 0; b[i + 2] = c > 255 ? 255 : c;
  }

  /**
   * The blits that bring the render target to the read framebuffer: (multisample only) the resolve, COLOR only, same rect (a multisample blit may not scale or
   * flip), NEAREST; then the flip, single sample to single sample, destination rows turned over. A blit is cut by the scissor test, which the renderer may have left
   * on: it is turned off for the blits and put back (its shadow in the cache stays true: the same state again). The draw-framebuffer binds go through the cache, so its shadow of that stays true too; the READ binding is not cached.
   */
  private resolve(): void {
    const gl = this.gl, w = this.width, h = this.height;
    // With a link in flight the test is not asked about: it is turned off and the cache forgets what it knew, so the next pass sets it again.
    const linking = linkInFlight(gl);
    const scissor = !linking && gl.isEnabled(gl.SCISSOR_TEST);
    if (scissor || linking) gl.disable(gl.SCISSOR_TEST);
    let from = this.fb;
    if (this.resolveFb !== null) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, from);
      this.cache.bindDrawFramebuffer(this.resolveFb);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      from = this.resolveFb;
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, from);
    this.cache.bindDrawFramebuffer(this.readFb);
    gl.blitFramebuffer(0, 0, w, h, 0, h, w, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    this.cache.bindDrawFramebuffer(null);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    if (linking) this.cache.invalidate();
  }

  /** The context was lost and restored: the objects are gone (not deleted: they belong to the old context); the next use builds them again. */
  contextLost(): void { this.fb = null; this.colour = null; this.depth = null; this.resolveFb = null; this.resolveColour = null; this.readFb = null; this.readColour = null; this.built = false; }

  /** Give the GL objects back. The target is dead for good: `framebuffer` and `read` throw afterwards, so a stale `target` can never fall through to the canvas. */
  dispose(): void {
    if (this.dead) return;
    this.dead = true;
    if (this.built) {
      this.gl.deleteFramebuffer(this.fb); this.gl.deleteRenderbuffer(this.colour); this.gl.deleteRenderbuffer(this.depth);
      if (this.resolveFb) this.gl.deleteFramebuffer(this.resolveFb);
      if (this.resolveColour) this.gl.deleteRenderbuffer(this.resolveColour);
      this.gl.deleteFramebuffer(this.readFb); this.gl.deleteRenderbuffer(this.readColour);
    }
    this.fb = null; this.colour = null; this.depth = null; this.resolveFb = null; this.resolveColour = null; this.readFb = null; this.readColour = null; this.built = false;
  }
}
