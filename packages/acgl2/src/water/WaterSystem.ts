/**
 * Enhanced water, level 1: the field and everything GL it needs, owned by `Acgl2` while a frame asks for water. Three-free and host-free.
 *
 * The pre-acgl2 build's `gfx/water/fieldTexture.ts` (95ea11c5) diffed the host's loaded terrain blocks every frame; acgl2 already hears of every block (`World.setBlockTerrain` /
 * `dropTerrain`), so the World reports them here instead (`addBlock`, `removeBlock`) and the diff is gone. The work is the old drain's, unchanged: queued block ops and the field's own
 * jobs (neighbour shore, the region-wide flow) run until FIELD_DRAIN_BUDGET_MS is spent, always at least one unit, and nothing runs once the queue is empty (0 ms at steady state).
 * Two changes from the old drain: the GL texture uploads only the rows the drain wrote (`WaterField.takeDirtyRows`), and the field's size follows the streamed radius the host reports
 * (`FrameInput.water.loadRadius`), reallocating and re-ingesting every known block when it changes, as the old build did on `terrainLoadRadius()`.
 *
 * The per-cell R8 grid is kept by the field but not uploaded: level 1 never samples it. Level 2's foam (E12) reads it; its texture is that item's to add (`WaterField.cells` is the data).
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import { TEX_UNIT_WATER, UBO_BINDING_WATER } from '../gl/Units.js';
import {
  FIELD_DEFAULT_RADIUS, FIELD_DRAIN_BUDGET_MS, FIELD_VERTEX_TEXEL_OFFSET, WATER_BLOCK_BYTES, WATER_BLOCK_FLOATS, WATER_BLOCK_OFFSET, WATER_NOISE_PERIOD_M, camVertexAxis, fieldSize,
} from './contract.js';
import { WaterField, idOf } from './WaterField.js';

/** What the host gives a frame (`FrameInput.water`). */
export interface WaterFrameInput {
  /** The ACTIVE water level: 0 off, 1 Low (flow and sky tint), 2 Medium, 3 High (E12 and E13; the level 1 shader treats every nonzero level as 1). */
  level: number;
  /** Seconds on the water clock (`waterClock`: the host's cloud time wrapped at WATER_TIME_PERIOD_S). */
  time: number;
  /** The streamed terrain radius in landblocks (sizes the field). Omitted or not positive: FIELD_DEFAULT_RADIUS. */
  loadRadius?: number;
  /** The horizon and zenith sky colours, display values (rgb): the sky gradient record's `bottom` and `top`. */
  skyH: ArrayLike<number>;
  skyZ: ArrayLike<number>;
  /** The sky colours are real display values. False: no sky tint this frame (the drift and flow still run). Omitted: true. */
  skyOk?: boolean;
}

type Op = { readonly kind: 'add'; readonly id: number; readonly terrain: ArrayLike<number> } | { readonly kind: 'remove'; readonly id: number };

/** drawAll's cap: a radius-25 field (2601 blocks, the largest) takes about 5300 units, so a million is never reached by a field that finishes. */
export const FIELD_DRAIN_ALL_MAX_UNITS = 1_000_000;

export interface WaterStats {
  /** Units of work the last `beginFrame` drained. */
  unitsLastFrame: number;
  /** Milliseconds the last drain took (0 when it had nothing to do). */
  drainMsLastFrame: number;
  /** Cumulative drain milliseconds and units since the system was created. */
  drainMsTotal: number;
  unitsTotal: number;
  /** Rows uploaded by the last frame, and texSubImage2D calls it took. */
  rowsUploadedLastFrame: number;
  uploadCallsLastFrame: number;
  /** Times the field was reallocated for a new radius. */
  reallocations: number;
}

export class WaterSystem {
  private n: number;
  private fieldInst: WaterField;
  private radius: number;
  /** The blocks as the host reported them (re-ingested on a reallocation). */
  private readonly known = new Map<number, ArrayLike<number>>();
  private queue: Op[] = [];
  private queueHead = 0;
  private tex: WebGLTexture | null = null;
  private lost = true;
  private ubo: WebGLBuffer;
  private readonly uboData = new Float32Array(WATER_BLOCK_FLOATS);
  private readonly runs: number[] = [];
  readonly stats: WaterStats = { unitsLastFrame: 0, drainMsLastFrame: 0, drainMsTotal: 0, unitsTotal: 0, rowsUploadedLastFrame: 0, uploadCallsLastFrame: 0, reallocations: 0 };

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, private readonly now: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()), private readonly budgetMs = FIELD_DRAIN_BUDGET_MS) {
    this.radius = FIELD_DEFAULT_RADIUS;
    this.n = fieldSize(this.radius);
    this.fieldInst = new WaterField(this.n);
    this.ubo = gl.createBuffer()!;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.ubo);
    gl.bufferData(gl.COPY_WRITE_BUFFER, WATER_BLOCK_BYTES, gl.DYNAMIC_DRAW);
    cache.note(2);
  }

  get field(): WaterField { return this.fieldInst; }
  get size(): number { return this.n; }
  get texture(): WebGLTexture | null { return this.tex; }
  /** True when nothing is queued: every reported block is ingested and every field job has finished. */
  get idle(): boolean { return this.queueHead >= this.queue.length && this.fieldInst.idle; }
  get queued(): number { return this.queue.length - this.queueHead; }

  /** A block's terrain was attached (or replaced): ingest it at the next drain. */
  addBlock(landblockId: number, terrain: ArrayLike<number>): void {
    const id = idOf((landblockId >>> 24) & 0xff, (landblockId >>> 16) & 0xff);
    this.known.set(id, terrain);
    this.queue.push({ kind: 'add', id, terrain });
  }

  /** A block's terrain was dropped. */
  removeBlock(landblockId: number): void {
    const id = idOf((landblockId >>> 24) & 0xff, (landblockId >>> 16) & 0xff);
    if (!this.known.delete(id)) return;
    this.queue.push({ kind: 'remove', id });
  }

  private unit(): boolean {
    if (this.queueHead < this.queue.length) {
      const op = this.queue[this.queueHead++];
      if (this.queueHead === this.queue.length) { this.queue.length = 0; this.queueHead = 0; }
      if (op.kind === 'add') this.fieldInst.addBlock(op.id, op.terrain); else this.fieldInst.removeBlock(op.id);
      return true;
    }
    return this.fieldInst.step();
  }

  private reallocate(radius: number): void {
    this.radius = radius;
    this.n = fieldSize(radius);
    this.fieldInst = new WaterField(this.n);
    this.queue = []; this.queueHead = 0;
    for (const [id, terrain] of this.known) this.queue.push({ kind: 'add', id, terrain });
    if (this.tex) { this.gl.deleteTexture(this.tex); this.tex = null; }
    this.lost = true;
    this.stats.reallocations++;
  }

  /** Drain within the budget; returns the units done. Always at least one unit when there is work, so a slow clock cannot starve the queue. */
  drain(): number {
    let units = 0;
    if (this.idle) return 0;
    const t0 = this.now();
    while (this.unit()) {
      units++;
      if (this.now() - t0 >= this.budgetMs) break;
    }
    const ms = this.now() - t0;
    this.stats.drainMsLastFrame = ms; this.stats.drainMsTotal += ms; this.stats.unitsTotal += units;
    return units;
  }

  /** Drain until idle, ignoring the budget (tests, a cold fill). Throws past FIELD_DRAIN_ALL_MAX_UNITS rather than spin. */
  drainAll(): number {
    let units = 0;
    while (this.unit()) if (++units >= FIELD_DRAIN_ALL_MAX_UNITS) throw new Error(`water field: drainAll did not finish within ${FIELD_DRAIN_ALL_MAX_UNITS} units`);
    return units;
  }

  /** The GL texture is gone (context loss): the next upload re-creates it and re-uploads every row. */
  contextLost(): void { this.tex = null; this.lost = true; this.ubo = this.gl.createBuffer()!; this.gl.bindBuffer(this.gl.COPY_WRITE_BUFFER, this.ubo); this.gl.bufferData(this.gl.COPY_WRITE_BUFFER, WATER_BLOCK_BYTES, this.gl.DYNAMIC_DRAW); }

  /**
   * One frame: follow the radius, drain within the budget, upload the rows it wrote, write the Water block. `cameraPos` is the camera's world position (f64; x at 0, z at 2).
   * The block is written even when nothing drained: its xf and clock change every frame.
   */
  beginFrame(w: WaterFrameInput, cameraPos: ArrayLike<number>): void {
    const cameraX = cameraPos[0], cameraZ = cameraPos[2]; // the array, not two number arguments: a double passed to a non-inlined function is boxed (a heap number per call), measured at 32 bytes a frame
    const r = w.loadRadius !== undefined && w.loadRadius > 0 ? Math.floor(w.loadRadius) : FIELD_DEFAULT_RADIUS;
    if (r !== this.radius) this.reallocate(r);
    const st = this.stats;
    st.unitsLastFrame = 0; st.drainMsLastFrame = 0; st.rowsUploadedLastFrame = 0; st.uploadCallsLastFrame = 0;
    st.unitsLastFrame = this.drain();
    this.upload();
    const d = this.uboData, o = WATER_BLOCK_OFFSET;
    d[o.xf] = camVertexAxis(cameraX, this.n); d[o.xf + 1] = camVertexAxis(cameraZ, this.n); d[o.xf + 2] = 1 / this.n; d[o.xf + 3] = FIELD_VERTEX_TEXEL_OFFSET;
    d[o.time] = w.time; d[o.level] = w.level;
    d[o.noiseX] = ((cameraX % WATER_NOISE_PERIOD_M) + WATER_NOISE_PERIOD_M) % WATER_NOISE_PERIOD_M;
    d[o.noiseZ] = ((cameraZ % WATER_NOISE_PERIOD_M) + WATER_NOISE_PERIOD_M) % WATER_NOISE_PERIOD_M;
    for (let i = 0; i < 3; i++) { d[o.skyH + i] = w.skyH[i] ?? 0; d[o.skyZ + i] = w.skyZ[i] ?? 0; }
    d[o.skyH + 3] = w.skyOk === false ? 0 : 1; // the tint's on/off (the shader multiplies the tint weight by it)
    const gl = this.gl;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.ubo);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, d);
    this.cache.note(2);
  }

  /** Create the texture on first use and upload the dirty rows of the field (all of them after a reallocation or a context loss). */
  private upload(): void {
    const gl = this.gl, cache = this.cache, n = this.n;
    if (this.lost || !this.tex) {
      cache.unpackDefaults();
      const t = gl.createTexture();
      this.tex = t; // owned from here: a throw below leaves it for dispose() to delete (a lost context's old texture is gone, not freed)
      cache.bindTexture2D(TEX_UNIT_WATER, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, n, n);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, n, n, gl.RGBA, gl.UNSIGNED_BYTE, this.fieldInst.vertex);
      cache.note(7);
      this.lost = false;
      this.fieldInst.takeDirtyRows(this.runs);
      this.stats.rowsUploadedLastFrame = n; this.stats.uploadCallsLastFrame = 1;
      return;
    }
    if (!this.fieldInst.dirty) return;
    const runs = this.fieldInst.takeDirtyRows(this.runs);
    cache.unpackDefaults();
    cache.bindTexture2D(TEX_UNIT_WATER, this.tex);
    cache.activeTexture(TEX_UNIT_WATER);
    for (let k = 0; k < runs; k++) {
      const r = this.runs[k * 2], rows = this.runs[k * 2 + 1];
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, n, rows, gl.RGBA, gl.UNSIGNED_BYTE, this.fieldInst.vertex.subarray(r * n * 4, (r + rows) * n * 4));
      cache.note();
      this.stats.rowsUploadedLastFrame += rows; this.stats.uploadCallsLastFrame++;
    }
  }

  /** Bind the field texture and the Water block for the draws that follow. */
  bind(): void {
    this.cache.bindTexture2D(TEX_UNIT_WATER, this.tex);
    this.cache.bindBufferBase(UBO_BINDING_WATER, this.ubo);
  }

  dispose(): void {
    if (this.tex) { this.gl.deleteTexture(this.tex); this.cache.bindTexture2D(TEX_UNIT_WATER, null); } // the shadow of unit 15 must not keep naming the deleted texture
    this.gl.deleteBuffer(this.ubo);
    this.tex = null;
  }
}
