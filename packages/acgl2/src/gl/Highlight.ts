/**
 * The std140 `Highlight` uniform block (binding UBO_BINDING_HIGHLIGHT): the hover highlight of the `mesh` and `cell` program families (shaders/common.ts GLSL_HIGHLIGHT_BLOCK).
 *
 * Layout, 64 bytes (std140: an array element and a vec4 each take 16):
 *   ivec4 u_hlRange[2]   bytes  0..31   four [first, end) part-row ranges: range i is element (i >> 1), lanes (xy for an even i, zw for an odd one)
 *   vec4  u_hlLook       bytes 32..47   rgb of the highlight colour, w = strength
 *   vec4  u_hlParams     bytes 48..63   x = style (0 off, 1 tint: the packer writes 1 for any nonzero style), y = pulse rate in Hz (0 = steady), z and w unused
 * An unused range is [0, 0), which no part row matches. The all-zero block is the "off" state, so a fresh buffer needs no upload.
 *
 * One object's parts occupy one contiguous run of dynamic-band rows (`DynamicParts.rowsOf`), so an object is one range and a hover picks at most four objects.
 * The vertex stage tests the drawn part's row (`g_part`) against the ranges and hands the fragment stage a flat flag; the look is applied by uniforms alone, so a
 * live switch of style or colour never rebuilds a shader.
 *
 * `packHighlight` is the single definition of the layout in code (the GLSL declaration and the tests' mirror read the same offsets), `HighlightUbo` owns the buffer and
 * uploads only when the packed bytes differ from the ones last sent. The host calls `Acgl2.setHighlight` every frame; nothing here allocates per call.
 */
import type { GlStateCache } from './GlStateCache.js';
import { UBO_BINDING_HIGHLIGHT } from './Units.js';

/** Most handles one highlight names (the block holds four ranges). */
export const HIGHLIGHT_MAX_HANDLES = 4;
export const HIGHLIGHT_BYTES = 64;
/** Style lane: 0 off, any nonzero value is the tint (the owner kept the tint only, so the host's other look numbers stay harmless). The block holds 1. */
export const HIGHLIGHT_STYLE_OFF = 0;
export const HIGHLIGHT_STYLE_TINT = 1;
/** Word offsets (4 bytes each) into the block: the ranges (int), the look (float), the params (float). */
export const HIGHLIGHT_WORD = { ranges: 0, look: 8, params: 12 } as const;

/** The one thing the packer needs from `DynamicParts`: where an object's rows are (false for a dead or unknown handle). */
export interface HighlightRows { rowsOf(h: number, out: { first: number; count: number }): boolean; }

/** The 64 bytes as an int view and a float view of one buffer, so the packer writes both without a conversion. */
export class HighlightBlock {
  readonly bytes = new ArrayBuffer(HIGHLIGHT_BYTES);
  readonly ints = new Int32Array(this.bytes);
  readonly floats = new Float32Array(this.bytes);
  private readonly rows = { first: 0, count: 0 };

  /**
   * Fill the block for `handles[0..n)` (n clamped to 4 and to the array length; a dead handle is skipped and does not take a range), the colour, `strength` and the pulse rate.
   * Returns the number of ranges written. Nothing live, style 0 (or NaN) or a strength that is not above 0 packs the canonical OFF block (all zero, whatever the
   * colour and pulse said), so every "nothing to show" call produces the same bytes and uploads nothing. Allocates nothing.
   */
  pack(dyn: HighlightRows, handles: Int32Array, n: number, style: number, r: number, g: number, b: number, strength: number, pulseHz: number): number {
    const ints = this.ints, floats = this.floats;
    ints.fill(0);
    const count = n >= 0 ? Math.min(Math.floor(n), HIGHLIGHT_MAX_HANDLES, handles.length) : 0; // NaN fails `n >= 0` and takes the else
    let written = 0;
    if (style !== HIGHLIGHT_STYLE_OFF && style === style && strength > 0 && strength < Infinity) {
      for (let i = 0; i < count; i++) {
        if (!dyn.rowsOf(handles[i], this.rows) || !(this.rows.count > 0)) continue;
        ints[HIGHLIGHT_WORD.ranges + written * 2] = this.rows.first;
        ints[HIGHLIGHT_WORD.ranges + written * 2 + 1] = this.rows.first + this.rows.count;
        written++;
      }
    }
    if (written === 0) { ints.fill(0); return 0; }
    floats[HIGHLIGHT_WORD.look] = finiteOr0(r); floats[HIGHLIGHT_WORD.look + 1] = finiteOr0(g); floats[HIGHLIGHT_WORD.look + 2] = finiteOr0(b);
    floats[HIGHLIGHT_WORD.look + 3] = strength;
    floats[HIGHLIGHT_WORD.params] = HIGHLIGHT_STYLE_TINT;
    floats[HIGHLIGHT_WORD.params + 1] = pulseHz > 0 && pulseHz < Infinity ? pulseHz : 0;
    return written;
  }
}

function finiteOr0(v: number): number { return v > -Infinity && v < Infinity ? v : 0; } // NaN fails both comparisons

/** The block's GL buffer and the "changed since the last upload" test. */
export class HighlightUbo {
  private readonly buffer: WebGLBuffer;
  private readonly block = new HighlightBlock();
  /** The words last sent (all zero at creation: the buffer is created zero-filled). */
  private readonly sent = new Int32Array(HIGHLIGHT_BYTES / 4);
  /** `sent` is all zero (the creation state, and after the zero block has been uploaded): with an off request nothing needs packing or comparing. */
  private sentZero = true;
  /** `bufferSubData` calls made: 0 while nothing has ever been highlighted (tests). */
  uploads = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {
    this.buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.buffer);
    gl.bufferData(gl.COPY_WRITE_BUFFER, HIGHLIGHT_BYTES, gl.DYNAMIC_DRAW); // zero-filled: style 0, no ranges
    // Bound here AND by every world draw (`bind`, through the state cache, so a frame costs a call only after `invalidateGlState`): a program that declares `Highlight` draws with INVALID_OPERATION when nothing
    // is bound at the binding, and the first pass to draw may be a viewport (world/Viewports.ts), which runs before any world frame, so the constructor's bind is what that pass finds.
    cache.bindBufferBase(UBO_BINDING_HIGHLIGHT, this.buffer);
    cache.note(3);
  }

  /** The request, COPIED at `set` (the host reuses its scratch array), re-resolved against the world's rows by every `refresh`. */
  private readonly handles = new Int32Array(HIGHLIGHT_MAX_HANDLES);
  private n = 0;
  /** The look. Public so `Acgl2.setHighlight` stores its arguments straight into the fields: a double handed down another call boundary that V8 does not inline is boxed, one allocation each. */
  style = 0; r = 0; g = 0; b = 0; strength = 0; pulseHz = 0;

  /**
   * Take a new request (copying the handles: the caller may overwrite its array at once) and resolve and upload it now. The host calls this only when its handle set or look changes;
   * `refresh` keeps the ranges right in between. Returns true when it uploaded.
   */
  set(dyn: HighlightRows, handles: Int32Array, n: number, style: number, r: number, g: number, b: number, strength: number, pulseHz: number): boolean {
    this.style = style; this.r = r; this.g = g; this.b = b; this.strength = strength; this.pulseHz = pulseHz;
    this.takeHandles(handles, n);
    return this.refresh(dyn);
  }

  /** Copy the handles (the first four at most, and no more than `n`); the look fields are stored by the caller. */
  takeHandles(handles: Int32Array, n: number): void {
    const count = n >= 0 ? Math.min(Math.floor(n), HIGHLIGHT_MAX_HANDLES, handles.length) : 0; // NaN fails `n >= 0`
    for (let i = 0; i < count; i++) this.handles[i] = handles[i];
    this.n = count;
  }

  /**
   * Carry the held request over from the UBO a context loss replaced (the host sends only on a CHANGE and keeps its state across a restore, so the new buffer must be refilled from here): copies the
   * handles, count and look; the next `refresh` (the first draw) uploads them.
   */
  adoptRequest(from: HighlightUbo): void {
    this.handles.set(from.handles);
    this.n = from.n; this.style = from.style; this.r = from.r; this.g = from.g; this.b = from.b; this.strength = from.strength; this.pulseHz = from.pulseHz;
  }

  /**
   * Re-resolve the held handles to row ranges (at most four `rowsOf` calls; a handle whose object is gone drops out, one whose rows moved follows them) and upload when the packed bytes
   * differ from the last upload. Called every frame by the draw paths: a steady hover and nothing hovered make no GL call. Allocates nothing. Returns true when it uploaded.
   */
  refresh(dyn: HighlightRows): boolean {
    // Nothing hovered (no handle, style 0 or NaN, no strength) packs to the zero block: when that is what the buffer holds there is nothing to resolve, pack or compare.
    if (this.sentZero && (!(this.n > 0) || this.style === 0 || this.style !== this.style || !(this.strength > 0))) return false;
    const blk = this.block;
    blk.pack(dyn, this.handles, this.n, this.style, this.r, this.g, this.b, this.strength, this.pulseHz);
    const a = blk.ints, s = this.sent;
    let same = true;
    for (let i = 0; i < 16; i++) if (a[i] !== s[i]) { same = false; break; }
    if (same) return false;
    const gl = this.gl;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.buffer);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, blk.ints);
    s.set(a);
    let zero = true;
    for (let i = 0; i < 16; i++) if (a[i] !== 0) { zero = false; break; }
    this.sentZero = zero;
    this.uploads++;
    this.cache.note(2);
    return true;
  }

  bind(): void { this.cache.bindBufferBase(UBO_BINDING_HIGHLIGHT, this.buffer); }

  dispose(): void { this.gl.deleteBuffer(this.buffer); }
}
