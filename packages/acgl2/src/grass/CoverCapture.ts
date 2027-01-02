/**
 * The buffer ground cover's plants are worked out into, and the capture that fills it (shaders/groundCover.ts has the program and the record). NOT retail.
 *
 * `ensure(points)` holds a buffer of one record a point (grown, never shrunk), the transform feedback object and the vertex array the draw reads the records through, one record an instance.
 * `run(draw)` captures: the caller has already made the capture program current and written its uniforms (a program cannot be changed while feedback is on), and `draw` only submits the POINTS.
 *
 * GlStateCache knows the vertex array and nothing else used here, so the feedback object, the rasteriser discard and the feedback buffer binding are set and put back here, also when `draw` throws.
 * The record buffer is left bound to NOTHING outside the vertex array: WebGL2 refuses to capture into a buffer that is also bound anywhere else.
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import { COVER_ATTRIBS, COVER_POINT_BYTES } from '../shaders/groundCover.js';

export class CoverCapture {
  private buffer: WebGLBuffer | null = null;
  private feedback: WebGLTransformFeedback | null = null;
  private array: WebGLVertexArrayObject | null = null;
  /** Records the buffer holds. */
  private capacity = 0;

  constructor(private readonly d: { gl: WebGL2RenderingContext; cache: GlStateCache }) {}

  /** Reads the records as per-instance attributes 0 to 3 (COVER_ATTRIBS); null until `ensure`. */
  get vao(): WebGLVertexArrayObject | null { return this.array; }

  /** Room for `points` records. A lattice that fits costs nothing. */
  ensure(points: number): void {
    if (points <= this.capacity) return;
    const { gl, cache } = this.d;
    if (this.array === null) {
      this.buffer = gl.createBuffer();
      this.feedback = gl.createTransformFeedback();
      this.array = gl.createVertexArray();
      cache.bindVertexArray(this.array);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      for (const a of COVER_ATTRIBS) {
        gl.enableVertexAttribArray(a.location);
        if (a.integer) gl.vertexAttribIPointer(a.location, 4, gl.UNSIGNED_INT, COVER_POINT_BYTES, a.offset);
        else gl.vertexAttribPointer(a.location, 4, gl.FLOAT, false, COVER_POINT_BYTES, a.offset);
        gl.vertexAttribDivisor(a.location, 1);
      }
      cache.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.buffer);
    gl.bufferData(gl.COPY_WRITE_BUFFER, points * COVER_POINT_BYTES, gl.DYNAMIC_COPY);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    cache.note(3);
    this.capacity = points;
  }

  /** Capture what `draw` submits, from the start of the buffer. Nothing runs before `ensure` (or after a lost context). Allocates nothing. */
  run(draw: () => void): void {
    if (this.feedback === null) return;
    const { gl, cache } = this.d;
    cache.bindVertexArray(null); // no attributes: the points are numbered by gl_VertexID, and the record array must not be current
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.feedback);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, this.buffer);
    gl.enable(gl.RASTERIZER_DISCARD);
    try {
      gl.beginTransformFeedback(gl.POINTS);
      try { draw(); } finally { gl.endTransformFeedback(); }
    } finally {
      gl.disable(gl.RASTERIZER_DISCARD);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
      cache.note(8);
    }
  }

  /** The GL objects went with the context: the next `ensure` makes new ones. */
  contextLost(): void {
    this.buffer = null; this.feedback = null; this.array = null; this.capacity = 0;
  }

  dispose(): void {
    const { gl, cache } = this.d;
    if (this.array !== null) {
      cache.bindVertexArray(null);
      gl.deleteVertexArray(this.array);
      gl.deleteTransformFeedback(this.feedback);
      gl.deleteBuffer(this.buffer);
    }
    this.contextLost();
  }
}
