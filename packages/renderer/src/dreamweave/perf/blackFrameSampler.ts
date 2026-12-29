/**
 * DreamWeave debug (black-frame watcher): the canvas brightness read.
 *
 * After a frame is composited to the canvas, read SAMPLE_ROWS thin rows of it (each `width x 1`) into a pixel-pack buffer,
 * fence them, and pick the result up a few frames later when the fence has signalled. The pack read is queued behind the
 * frame, so the CPU never waits on the GPU (a plain readPixels into an array would stall the whole pipeline every frame).
 * The rows are reduced on the CPU to SAMPLE_COLS pixels each: SAMPLE_ROWS x SAMPLE_COLS = 256 samples of mean and peak
 * luminance and mean alpha. Read size is SAMPLE_ROWS rows of the canvas width (about 61 KB at 1920 wide), not the frame.
 *
 * Three pack slots rotate; a frame whose slot is still in flight is skipped (reported through `onSkipped`), so a slow GPU
 * costs coverage, never a stall. Everything the sampler touches in GL is restored (the pack-buffer binding). It reads the
 * default framebuffer and does not bind or change any framebuffer.
 *
 * It takes the GL context through the small SamplerGL interface below, so tests drive it with a fake.
 *
 * The black-screen check's sample (asyncLuma.ts) reuses it with its own row count and reduction (PboRowSamplerOptions).
 */
import { linkInFlight } from '@ac/acgl2/gl/LinkQueue.js';


/** Rows read per frame, spread evenly down the canvas. */
export const SAMPLE_ROWS = 8;
/** Pixels taken from each row on the CPU. */
export const SAMPLE_COLS = 32;
/** Pack slots in rotation: how many frames a result can trail the frame it measures. */
export const SAMPLE_SLOTS = 3;

/** The WebGL2 calls and constants the sampler uses. */
export interface SamplerGL {
  readonly PIXEL_PACK_BUFFER: number;
  readonly STREAM_READ: number;
  readonly RGBA: number;
  readonly UNSIGNED_BYTE: number;
  readonly SYNC_GPU_COMMANDS_COMPLETE: number;
  readonly ALREADY_SIGNALED: number;
  readonly CONDITION_SATISFIED: number;
  readonly TIMEOUT_EXPIRED: number;
  readonly SYNC_FLUSH_COMMANDS_BIT: number;
  /** The real size of the default framebuffer (the browser may clamp it below the canvas attribute size). */
  readonly drawingBufferWidth: number;
  readonly drawingBufferHeight: number;
  createBuffer(): unknown;
  deleteBuffer(b: unknown): void;
  bindBuffer(target: number, b: unknown): void;
  bufferData(target: number, size: number, usage: number): void;
  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, offset: number): void;
  fenceSync(condition: number, flags: number): unknown;
  clientWaitSync(sync: unknown, flags: number, timeout: number): number;
  deleteSync(sync: unknown): void;
  getBufferSubData(target: number, srcByteOffset: number, dst: Uint8Array, dstOffset: number, length: number): void;
  isContextLost(): boolean;
}

interface Slot {
  buf: unknown;
  /** Bytes allocated in `buf`. */
  capacity: number;
  sync: unknown;
  frame: number;
  w: number;
  h: number;
}

/** Rec. 709 luma of an 8-bit RGB triple, 0..1. */
export function luma709(r: number, g: number, b: number): number {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

export interface PboRowSamplerOptions {
  /** Rows read per frame instead of SAMPLE_ROWS. */
  rows?: number;
  /** Gets the rows' RGBA bytes (a view of the sampler's scratch: use it at once) instead of the watcher's mean, peak and alpha. */
  reduce?: (rgba: Uint8Array) => void;
}

export class PboRowSampler {
  private readonly slots: Slot[] = [];
  private scratch = new Uint8Array(0);
  /** In-flight slot indexes, oldest first: a ring of SAMPLE_SLOTS (no array growth or shift per frame). */
  private readonly flightRing = new Int32Array(SAMPLE_SLOTS);
  private flightHead = 0;
  private flightCount = 0;
  /** Free slot indexes, a stack. */
  private readonly freeStack = new Int32Array(SAMPLE_SLOTS);
  private freeCount = 0;
  private disposed = false;

  constructor(
    private readonly gl: SamplerGL,
    /** A finished read; the values are in `mean`, `peak`, `alpha` (read them in the callback: passing three doubles as arguments boxes each one). Called from poll(). */
    private readonly onResult: (frame: number) => void,
    /** A frame that will get no result (no free slot, lost context, a size change under the read). */
    private readonly onSkipped: (frame: number) => void,
    options: PboRowSamplerOptions = {},
  ) {
    this.rows = options.rows ?? SAMPLE_ROWS;
    this.custom = options.reduce;
    for (let i = 0; i < SAMPLE_SLOTS; i++) {
      this.slots.push({ buf: null, capacity: 0, sync: null, frame: 0, w: 0, h: 0 });
      this.freeStack[this.freeCount++] = i;
    }
  }

  private readonly rows: number;
  private readonly custom: ((rgba: Uint8Array) => void) | undefined;

  /** The latest result: mean luminance, brightest sample, mean alpha (0..1). Fields, not callback arguments: a stored double field does not allocate. */
  mean = 0;
  peak = 0;
  alpha = 0;

  /** Reads in flight (tests, stats). */
  get inFlight(): number { return this.flightCount; }

  /** Collect every read whose fence has signalled (oldest first; stops at the first that has not). Call before issue(). */
  poll(): void {
    if (linkInFlight(this.gl as unknown as WebGL2RenderingContext)) return; // reading a result back asks the context
    const gl = this.gl;
    while (this.flightCount > 0) {
      const idx = this.flightRing[this.flightHead];
      const slot = this.slots[idx];
      if (gl.isContextLost()) { this.abandon(); return; }
      // The flush bit submits the queued reads and the fence with this first poll, so issue() needs no flush of its own.
      const st = gl.clientWaitSync(slot.sync, gl.SYNC_FLUSH_COMMANDS_BIT, 0);
      if (st !== gl.ALREADY_SIGNALED && st !== gl.CONDITION_SATISFIED) {
        // TIMEOUT_EXPIRED: not yet. WAIT_FAILED (anything else): the read is lost.
        if (st === gl.TIMEOUT_EXPIRED) return;
        this.popFlight();
        gl.deleteSync(slot.sync);
        slot.sync = null;
        this.freeStack[this.freeCount++] = idx;
        this.onSkipped(slot.frame);
        continue;
      }
      const bytes = this.rows * slot.w * 4;
      if (this.scratch.length < bytes) this.scratch = new Uint8Array(bytes);
      // The slot is released and the binding restored whatever the read does (a throw must not leave PIXEL_PACK_BUFFER bound).
      try {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buf);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.scratch, 0, bytes);
      } finally {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteSync(slot.sync);
        slot.sync = null;
        this.popFlight();
        this.freeStack[this.freeCount++] = idx;
      }
      if (this.custom) { this.custom(this.scratch.subarray(0, bytes)); this.onResult(slot.frame); } else this.reduce(slot.frame, slot.w);
    }
  }

  /** Queue the read of the canvas as composited for `frame`. Returns false when no slot is free (reported through onSkipped). */
  issue(frame: number, width: number, height: number): boolean {
    const gl = this.gl;
    // A link in flight on a queueing context (acgl2 gl/LinkQueue.ts): the reads below would wait for it with the page stopped.
    if (this.disposed || width < 1 || height < this.rows || gl.isContextLost() || linkInFlight(gl as unknown as WebGL2RenderingContext)) { this.onSkipped(frame); return false; }
    if (this.freeCount === 0) { this.onSkipped(frame); return false; }
    const idx = this.freeStack[--this.freeCount];
    const slot = this.slots[idx];
    const bytes = this.rows * width * 4;
    try {
      if (!slot.buf) slot.buf = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buf);
      if (slot.capacity < bytes) { gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ); slot.capacity = bytes; }
      for (let i = 0; i < this.rows; i++) {
        const y = Math.min(height - 1, Math.floor(((i + 0.5) * height) / this.rows));
        gl.readPixels(0, y, width, 1, gl.RGBA, gl.UNSIGNED_BYTE, i * width * 4);
      }
    } catch (e) {
      this.freeStack[this.freeCount++] = idx;
      throw e;
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    slot.frame = frame;
    slot.w = width;
    slot.h = height;
    this.flightRing[(this.flightHead + this.flightCount) % SAMPLE_SLOTS] = idx;
    this.flightCount++;
    return true;
  }

  /** Reduce the rows in `scratch` (width `w`) to SAMPLE_ROWS x SAMPLE_COLS samples. */
  private reduce(frame: number, w: number): void {
    const px = this.scratch;
    let sum = 0, peak = 0, alpha = 0, n = 0;
    for (let r = 0; r < SAMPLE_ROWS; r++) {
      const base = r * w * 4;
      for (let c = 0; c < SAMPLE_COLS; c++) {
        const o = base + Math.min(w - 1, Math.floor(((c + 0.5) * w) / SAMPLE_COLS)) * 4;
        const l = luma709(px[o], px[o + 1], px[o + 2]);
        sum += l;
        if (l > peak) peak = l;
        alpha += px[o + 3];
        n++;
      }
    }
    this.mean = sum / n;
    this.peak = peak;
    this.alpha = alpha / n / 255;
    this.onResult(frame);
  }

  private popFlight(): void { this.flightHead = (this.flightHead + 1) % SAMPLE_SLOTS; this.flightCount--; }

  /**
   * The context was lost (or has just been restored): every GL object this sampler holds belongs to the dead context, so drop them without
   * a GL call and report every read in flight as skipped. The next issue() creates fresh buffers. Idempotent.
   */
  contextLost(): void { this.abandon(); }

  /** Give up every read in flight (context lost): each frame is reported skipped, and the dead context's buffers and the stale pixels are forgotten. */
  private abandon(): void {
    while (this.flightCount > 0) {
      const idx = this.flightRing[this.flightHead];
      this.popFlight();
      const slot = this.slots[idx];
      slot.sync = null;
      this.freeStack[this.freeCount++] = idx;
      this.onSkipped(slot.frame);
    }
    for (const slot of this.slots) { slot.buf = null; slot.sync = null; slot.capacity = 0; }
    this.scratch.fill(0);
  }

  /** Free the GL objects. */
  dispose(): void {
    this.disposed = true;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const slot of this.slots) {
      if (slot.sync) gl.deleteSync(slot.sync);
      if (slot.buf) gl.deleteBuffer(slot.buf);
      slot.sync = null;
      slot.buf = null;
    }
    this.flightCount = 0;
  }
}
