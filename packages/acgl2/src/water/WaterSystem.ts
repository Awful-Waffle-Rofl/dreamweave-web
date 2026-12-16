/**
 * Enhanced water, level 1: the field and everything GL it needs, owned by `Acgl2` while a frame asks for water. Three-free and host-free.
 *
 * The pre-acgl2 build's `gfx/water/fieldTexture.ts` (95ea11c5) diffed the host's loaded terrain blocks every frame; acgl2 already hears of every block (`World.setBlockTerrain` /
 * `dropTerrain`), so the World reports them here instead (`addBlock`, `removeBlock`) and the diff is gone. The work is the old drain's, unchanged: queued block ops and the field's own
 * jobs (neighbour shore, the region-wide flow) run until FIELD_DRAIN_BUDGET_MS is spent, always at least one unit, and nothing runs once the queue is empty (0 ms at steady state).
 * Two changes from the old drain: the GL texture uploads only the rows the drain wrote (`WaterField.takeDirtyRows`), and the field's size follows the streamed radius the host reports
 * (`FrameInput.water.loadRadius`), reallocating and re-ingesting every known block when it changes, as the old build did on `terrainLoadRadius()`.
 *
 * The per-cell R8 grid is kept by the field but not uploaded: neither level samples it (level 2 foam reads the fragment's own water share, shaders/water.ts `GLSL_WATER_LEVEL2`).
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import { TEX_UNIT_WATER, UBO_BINDING_WATER } from '../gl/Units.js';
import {
  FIELD_DEFAULT_RADIUS, FIELD_DRAIN_BUDGET_MS, FIELD_VERTEX_TEXEL_OFFSET, WATER_BLOCK2_BYTES, WATER_BLOCK2_FLOATS, WATER_BLOCK2_OFFSET, WATER_BLOCK_BYTES, WATER_BLOCK_FLOATS, WATER_BLOCK_OFFSET, WATER_PHASE_PERIODS, WATER_PHASE_RATES,
  WATER_LEVEL2, WATER_NOISE_PERIOD_M, camVertexAxis, fieldSize,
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
  /**
   * Level 2 inputs (E12; read only while `level` >= 2, absent = off): the unit direction toward the sun (default straight up), the sun glint's colour already faded by the sun's elevation, the night
   * look's weight 0..1 (0 indoors), and each moon's unit direction and glint strength (0 = hidden). The host writes them from the sun and the sky discs (renderer `dreamweave/acgl2/waterHost.ts`).
   */
  sunDir?: ArrayLike<number>;
  sunGlint?: ArrayLike<number>;
  night?: number;
  moonDir0?: ArrayLike<number>;
  moon0?: number;
  moonDir1?: ArrayLike<number>;
  moon1?: number;
  /** Level 2 only: the UNWRAPPED cloud time in seconds (double). The ripple scroll, the foam scroll and the foam pulse are reduced from it here, per term, so they do not ride the water clock's wrap. */
  rawTime?: number;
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
  /**
   * Block ops not yet ingested, in arrival order, with null for a cancelled one. At most ONE live op per block id (`pendingAt` maps the block key to its index here), and a block's op always sits at
   * the position of its LAST arrival: a later `addBlock` or `removeBlock` nulls the earlier op and appends, and a remove of a block the field never held just cancels its add. The
   * field gives a shared (or torus-aliased) texel to the block ingested last, so keeping each surviving op at its last arrival position makes the drain leave the field exactly as
   * applying every op in arrival order would. The queue is bounded by the DISTINCT ids streamed while nothing drains (a hidden tab, a `?norender=1` page after its capture frame),
   * never by how long they stream: the array holds at most 2 x distinct ids + 32 entries (live ops, cancelled slots and the consumed prefix, which `maybeCompact` squeezes out).
   */
  private queue: Array<Op | null> = [];
  private queueHead = 0;
  /** A block's queue index + 1 (0 = nothing queued for it), by the block key (`id >>> 16`: bx << 8 | by). Typed arrays, not a Map and a Set: churning adds and removes through a Map or Set allocates a table now and then, and this runs per block op while draining. */
  private readonly pendingAt = new Int32Array(65536);
  private pendingCount = 0;
  /** Cancelled (null) entries at or after `queueHead`. */
  private dead = 0;
  /** 1 for each block key the field holds right now (a drained add not yet followed by a drained remove). */
  private readonly ingested = new Uint8Array(65536);
  private tex: WebGLTexture | null = null;
  private lost = true;
  private ubo: WebGLBuffer;
  private readonly uboData = new Float32Array(WATER_BLOCK2_FLOATS);
  /** The Water buffer's allocated size: the level 1 block until a level 2 frame grows it (a level 1 frame never allocates the level 2 block). */
  private uboBytes = WATER_BLOCK_BYTES;
  /** The weight of the sky reflection this frame (0 = the gradient, 1 = the probe's cube), set by `Acgl2` before `beginFrame`; written into the level 2 block. */
  skyOn = 0;
  /** The last `beginFrame` asked for level 2 (the level 2 block was written). */
  level2 = false;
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
  get idle(): boolean { return this.pendingCount === 0 && this.fieldInst.idle; }
  /** Block ops waiting to be ingested: one per distinct block id at most. */
  get queued(): number { return this.pendingCount; }

  /** A block's terrain was attached (or replaced): ingest it at the next drain. A still-queued op for the same block is replaced by this one. */
  addBlock(landblockId: number, terrain: ArrayLike<number>): void {
    const id = idOf((landblockId >>> 24) & 0xff, (landblockId >>> 16) & 0xff);
    this.known.set(id, terrain);
    this.enqueue(id, { kind: 'add', id, terrain });
  }

  /** A block's terrain was dropped. A still-queued add of a block the field never held is cancelled outright. */
  removeBlock(landblockId: number): void {
    const id = idOf((landblockId >>> 24) & 0xff, (landblockId >>> 16) & 0xff);
    if (!this.known.delete(id)) return;
    if (this.ingested[id >>> 16] === 0 && this.pendingAt[id >>> 16] !== 0) { this.cancel(id); return; }
    this.enqueue(id, { kind: 'remove', id });
  }

  private enqueue(id: number, op: Op): void {
    const k = id >>> 16, at = this.pendingAt[k] - 1;
    if (at >= 0) { this.queue[at] = null; this.dead++; } // the earlier op is stale: the new one takes the block's place at the tail
    else this.pendingCount++;
    this.pendingAt[k] = this.queue.length + 1;
    this.queue.push(op);
    this.maybeCompact();
  }

  private cancel(id: number): void {
    const k = id >>> 16, at = this.pendingAt[k] - 1;
    this.pendingAt[k] = 0;
    if (--this.pendingCount === 0) { this.queue.length = 0; this.queueHead = 0; this.dead = 0; return; }
    this.queue[at] = null; this.dead++;
    while (this.queue[this.queue.length - 1] === null) { this.queue.pop(); this.dead--; } // the newest ops cancel first: nothing to skip later
    this.maybeCompact();
  }

  /** Squeeze the consumed prefix and the cancelled slots out once they outnumber the live ops (and pass a small floor): the array stays within 2 x live + 32. In place: no allocation. */
  private maybeCompact(): void {
    const waste = this.dead + this.queueHead;
    if (waste <= 32 || waste <= this.pendingCount) return;
    const q = this.queue;
    let w = 0;
    for (let i = this.queueHead; i < q.length; i++) { const op = q[i]; if (op !== null) { q[w] = op; this.pendingAt[op.id >>> 16] = ++w; } }
    q.length = w; this.queueHead = 0; this.dead = 0;
  }

  private unit(): boolean {
    while (this.queueHead < this.queue.length) {
      const op = this.queue[this.queueHead++];
      if (op === null) this.dead--;
      if (this.queueHead === this.queue.length) { this.queue.length = 0; this.queueHead = 0; } // everything is consumed, so no cancelled entry remains
      if (op === null) continue;
      this.pendingAt[op.id >>> 16] = 0; this.pendingCount--;
      if (op.kind === 'add') { this.ingested[op.id >>> 16] = 1; this.fieldInst.addBlock(op.id, op.terrain); } else { this.ingested[op.id >>> 16] = 0; this.fieldInst.removeBlock(op.id); }
      return true;
    }
    return this.fieldInst.step();
  }

  private reallocate(radius: number): void {
    this.radius = radius;
    this.n = fieldSize(radius);
    this.fieldInst = new WaterField(this.n);
    this.queue = []; this.queueHead = 0; this.dead = 0; this.pendingAt.fill(0); this.pendingCount = 0; this.ingested.fill(0);
    for (const [id, terrain] of this.known) this.enqueue(id, { kind: 'add', id, terrain });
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
  contextLost(): void { this.tex = null; this.lost = true; this.ubo = this.gl.createBuffer()!; this.gl.bindBuffer(this.gl.COPY_WRITE_BUFFER, this.ubo); this.uboBytes = WATER_BLOCK_BYTES; this.gl.bufferData(this.gl.COPY_WRITE_BUFFER, WATER_BLOCK_BYTES, this.gl.DYNAMIC_DRAW); }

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
    const l2 = w.level >= WATER_LEVEL2;
    this.level2 = l2;
    if (l2) {
      if (this.uboBytes < WATER_BLOCK2_BYTES) { gl.bufferData(gl.COPY_WRITE_BUFFER, WATER_BLOCK2_BYTES, gl.DYNAMIC_DRAW); this.uboBytes = WATER_BLOCK2_BYTES; } // first level 2 frame: grow the buffer (the next write fills it)
      this.writeLevel2(w, d);
      gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, d, 0, WATER_BLOCK2_FLOATS);
    } else gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, d, 0, WATER_BLOCK_FLOATS);
    this.cache.note(2);
  }

  /** The level 2 members of the Water block (WATER_BLOCK2_OFFSET): the sun and its glint, the night weight, the sky reflection's weight, the two moons. Absent inputs read as no glint, straight-up sun, day. */
  private writeLevel2(w: WaterFrameInput, d: Float32Array): void {
    const o = WATER_BLOCK2_OFFSET;
    const sd = w.sunDir, sg = w.sunGlint, m0 = w.moonDir0, m1 = w.moonDir1;
    d[o.sun] = sd ? sd[0] : 0; d[o.sun + 1] = sd ? sd[1] : 1; d[o.sun + 2] = sd ? sd[2] : 0; d[o.night] = w.night ?? 0;
    d[o.sunCol] = sg ? sg[0] : 0; d[o.sunCol + 1] = sg ? sg[1] : 0; d[o.sunCol + 2] = sg ? sg[2] : 0; d[o.skyOn] = this.skyOn;
    d[o.moon0] = m0 ? m0[0] : 0; d[o.moon0 + 1] = m0 ? m0[1] : 1; d[o.moon0 + 2] = m0 ? m0[2] : 0; d[o.moon0 + 3] = w.moon0 ?? 0;
    d[o.moon1] = m1 ? m1[0] : 0; d[o.moon1 + 1] = m1 ? m1[1] : 1; d[o.moon1 + 2] = m1 ? m1[2] : 0; d[o.moon1 + 3] = w.moon1 ?? 0;
    // the time terms, per term, from the unwrapped clock in doubles: reduced to the term's own period before they become Float32 (typed-array loop: no call, no boxed double)
    const t = w.rawTime ?? w.time, rates = WATER_PHASE_RATES, periods = WATER_PHASE_PERIODS;
    for (let i = 0; i < 4; i++) { const p = periods[i]; let x = (t * rates[i]) % p; if (x < 0) x += p; d[o.rip + i] = x; }
    for (let i = 0; i < 2; i++) { const p = periods[4 + i]; let x = (t * rates[4 + i]) % p; if (x < 0) x += p; d[o.foam + i] = x; }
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
