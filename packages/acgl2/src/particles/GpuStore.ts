/**
 * The GL side of particle records on the card (docs/superpowers/specs/2026-12-28-gpu-particles-design.md 4.1): the record and header textures, the
 * blocks of slots, the generation counter, the scatter pass that writes new records, and the per-frame upload steps of one emitter.
 *
 * Host order, per frame: `beginFrame()`, then `write(...)` for every emitter drawn from records (it returns the header index, or -1: keep that emitter
 * on the attribute path), then `flush()` once, BEFORE any frame target is bound, then for the draws `bind()` and `u_draw = (header + 1, surface slot)`
 * with `liveSlots` instances. `release(e)` when an emitter goes.
 *
 * `flush` draws into the record texture: it restores the framebuffer and every state the cache knew, and forgets the viewport if the cache did not
 * know it (every draw that has a target sets its own).
 *
 * Without GL: `BlockAllocator`, `GenerationCounter`, `BirthQueue`, `GpuEmitter` and `syncGpuEmitter`, which the tests run as they are.
 */
import type { ParticleEmitterSim } from '@ac/world-geom';
import type { GlStateCache } from '../gl/GlStateCache.js';
import { PARTICLE_HEAD_UNIT, PARTICLE_REC_UNIT } from '../gl/Units.js';
import { CHECK_FRAGMENT, CHECK_VERTEX, SCATTER_FRAGMENT, SCATTER_LOC_SLOT, SCATTER_LOC_TEXEL, SCATTER_VERTEX, checkWord } from '../shaders/particleGpu.js';
import { linkInFlight } from '../gl/LinkQueue.js';
import {
  GEN_NONE, HEADERS_PER_ROW, HEADER_ROW_TEXELS, HEADER_WORDS, RECORD_ROW_TEXELS, RECORD_TEXELS, RECORD_WORDS, SLOTS_PER_ROW, WORDS_PER_TEXEL,
  initGpuFrame, newGpuFrame, nextGeneration, packHeader, packRecord, rebaseGpuFrame, type GpuHeaderInput, type GpuPlan,
} from './GpuRecords.js';

/** Slots the record texture starts with and may grow to. */
export const STORE_SLOTS_START = 16384;
export const STORE_SLOTS_MAX = 131072;
/** The smallest block; blocks are powers of two. */
export const BLOCK_MIN = 8;
/** Header rows the header texture starts with (`HEADERS_PER_ROW` headers each); it doubles as needed. */
export const HEADER_ROWS_START = 4;
/** One birth in the queue: the destination slot, then the record (100 bytes, one scatter instance). */
export const BIRTH_WORDS = 1 + RECORD_WORDS;
/** Texture units the store needs in all (MAX_COMBINED_TEXTURE_IMAGE_UNITS), and in the vertex stage (surfaces, records, headers). */
export const COMBINED_UNITS_NEEDED = PARTICLE_HEAD_UNIT + 1;
export const VERTEX_UNITS_NEEDED = 3;

// ------------------------------------------------------------------------------------------------------------------ no GL

/** The one generation counter of a store (the rule: GpuRecords.ts `nextGeneration`). */
export class GenerationCounter {
  value = GEN_NONE;
  take(): number { this.value = nextGeneration(this.value); return this.value; }
}

/** The block a block of `count` slots takes: the power of two at or over it, at least BLOCK_MIN. */
export function blockSize(count: number): number {
  let s = BLOCK_MIN;
  while (s < count) s *= 2;
  return s;
}

/** Power-of-two blocks of slots with a free list per size. A freed block is only given to the same size again. */
export class BlockAllocator {
  /** Slots from 0 ever handed out. */
  top = 0;
  inUse = 0;
  private readonly lists: number[][] = [];
  constructor(public capacity: number) {}

  /** The first slot of a block of `size` (a `blockSize`), or -1 when neither a freed block of that size nor room past `top` is left. */
  alloc(size: number): number {
    const list = this.lists[31 - Math.clz32(size)];
    let base = -1;
    if (list !== undefined && list.length > 0) base = list.pop()!;
    else if (this.top + size <= this.capacity) { base = this.top; this.top += size; }
    if (base >= 0) this.inUse += size;
    return base;
  }

  free(base: number, size: number): void {
    (this.lists[31 - Math.clz32(size)] ??= []).push(base);
    this.inUse -= size;
  }
}

/** New records waiting for the next scatter pass: `BIRTH_WORDS` words each, in one buffer that only ever grows. */
export class BirthQueue {
  u32: Uint32Array<ArrayBuffer>;
  f32: Float32Array<ArrayBuffer>;
  count = 0;
  constructor(capacity = 256) {
    this.u32 = new Uint32Array(capacity * BIRTH_WORDS);
    this.f32 = new Float32Array(this.u32.buffer);
  }

  /** Add an entry for `slot` and return the word offset its record is packed at. Read `u32` / `f32` AFTER this call: it may replace them. */
  reserve(slot: number): number {
    if ((this.count + 1) * BIRTH_WORDS > this.u32.length) {
      const next = new Uint32Array(this.u32.length * 2);
      next.set(this.u32);
      this.u32 = next;
      this.f32 = new Float32Array(next.buffer);
    }
    const at = this.count++ * BIRTH_WORDS;
    this.u32[at] = slot;
    return at + 1;
  }
}

/** What the store keeps of one emitter. The owner makes one per emitter and hands it to every `write`. */
export class GpuEmitter {
  /** Anchor and epoch (GpuRecords.ts). */
  readonly frame = newGpuFrame();
  /** First slot of its block (-1: none) and the block's size. */
  base = -1;
  size = 0;
  generation = GEN_NONE;
  /** `sim.spawned` at the last upload: particles with a higher serial are not in the store yet. */
  uploaded = 0;
  /** `sim.rewriteGen` at the last upload. */
  rewritten = 0;
  /** The store's texture epoch at the last upload: a new texture holds nothing. */
  texture = 0;
}

/** Give `e` a block: a new generation, a first anchor and epoch, nothing uploaded. */
export function attachGpuEmitter(e: GpuEmitter, sim: ParticleEmitterSim, base: number, size: number, generations: GenerationCounter): void {
  e.base = base;
  e.size = size;
  e.generation = generations.take();
  initGpuFrame(e.frame, sim);
  e.uploaded = 0;
  e.rewritten = sim.rewriteGen;
}

/**
 * One frame's upload steps for an emitter that has a block, before its header is packed: move the anchor or epoch if due (a new generation, everything
 * again), everything again if birth data changed, and queue every live particle not uploaded yet (they are the newest, at the end of `particles`).
 * `handle` is the emitter's. Allocates nothing once the queue is large enough.
 */
export function syncGpuEmitter(e: GpuEmitter, sim: ParticleEmitterSim, handle: number, births: BirthQueue, generations: GenerationCounter): void {
  if (rebaseGpuFrame(e.frame, sim, handle)) { e.generation = generations.take(); e.uploaded = 0; }
  if (sim.rewriteGen !== e.rewritten) { e.rewritten = sim.rewriteGen; e.uploaded = 0; }
  const ps = sim.particles;
  for (let i = ps.length - 1; i >= 0 && ps[i].serial > e.uploaded; i--) {
    const p = ps[i];
    const at = births.reserve(e.base + p.slot);
    packRecord(births.f32, births.u32, at, sim, p, e.frame, e.generation);
  }
  e.uploaded = sim.spawned;
}

// ------------------------------------------------------------------------------------------------------------------ the store

export interface GpuStoreStats {
  /** Records scattered and bytes uploaded (births and headers), since the store was made. */
  births: number;
  bytes: number;
  /** Slots held by blocks, and slots the record texture has. */
  slotsInUse: number;
  capacity: number;
  /** `write` calls turned down for want of room at the largest size. */
  refused: number;
  /** Times the record texture grew. */
  grown: number;
}

export interface GpuStoreOptions {
  slots?: number;
  maxSlots?: number;
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram | string {
  const program = gl.createProgram();
  if (!program) return 'createProgram failed';
  const shaders: WebGLShader[] = [];
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(program, s);
    shaders.push(s);
  }
  gl.linkProgram(program);
  const ok = gl.getProgramParameter(program, gl.LINK_STATUS) as boolean;
  const log = ok ? '' : `${gl.getProgramInfoLog(program) ?? ''} ${shaders.map((s) => gl.getShaderInfoLog(s) ?? '').join(' ')}`.trim();
  for (const s of shaders) gl.deleteShader(s);
  if (ok) return program;
  gl.deleteProgram(program);
  return `link failed: ${log}`;
}

/** Why the context is too small for the records, or null. A few limits, no program: what the front door's plan can know ahead of the store's self-check. */
export function particleStoreGate(gl: WebGL2RenderingContext, maxSlots: number = STORE_SLOTS_MAX): string | null {
  const need = (name: string, pname: number, min: number): string | null => {
    const got = Number(gl.getParameter(pname));
    return got >= min ? null : `${name} ${got} < ${min}`;
  };
  return need('MAX_COMBINED_TEXTURE_IMAGE_UNITS', gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS, COMBINED_UNITS_NEEDED)
    ?? need('MAX_VERTEX_TEXTURE_IMAGE_UNITS', gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS, VERTEX_UNITS_NEEDED)
    ?? need('MAX_TEXTURE_SIZE', gl.MAX_TEXTURE_SIZE, Math.max(RECORD_ROW_TEXELS, HEADER_ROW_TEXELS, Math.ceil(maxSlots / SLOTS_PER_ROW)));
}

export class GpuStore {
  /** False: this context cannot keep records (`reason` says why); every `write` answers -1 and nothing else is affected. */
  usable = true;
  /** This frame's `beginFrame` found the GL objects: `write` and `flush` work until a lost context. */
  private ready = false;
  reason = '';
  readonly stats: GpuStoreStats = { births: 0, bytes: 0, slotsInUse: 0, capacity: 0, refused: 0, grown: 0 };
  private readonly maxSlots: number;
  private readonly blocks: BlockAllocator;
  private readonly generations = new GenerationCounter();
  private readonly births = new BirthQueue();
  private head: Uint32Array<ArrayBuffer>;
  private headF: Float32Array<ArrayBuffer>;
  private headers = 0;
  /** This frame's writes, for a growth in the middle of it (the arrays keep their length; `writes` says how much is this frame's). */
  private readonly wroteE: GpuEmitter[] = [];
  private readonly wroteSim: ParticleEmitterSim[] = [];
  private readonly wroteHandle: number[] = [];
  private writes = 0;
  /** Bumped when the record texture is replaced or lost. */
  private textureEpoch = 1;

  // GL objects; null = to be made.
  private records: WebGLTexture | null = null;
  private recordFb: WebGLFramebuffer | null = null;
  private headerTex: WebGLTexture | null = null;
  private headerRows = 0;
  private scatter: WebGLProgram | null = null;
  private uSize: WebGLUniformLocation | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private buffer: WebGLBuffer | null = null;
  private bufferWords = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache, options: GpuStoreOptions = {}) {
    this.maxSlots = options.maxSlots ?? STORE_SLOTS_MAX;
    this.blocks = new BlockAllocator(Math.min(options.slots ?? STORE_SLOTS_START, this.maxSlots));
    this.stats.capacity = this.blocks.capacity;
    this.head = new Uint32Array(HEADER_ROWS_START * HEADERS_PER_ROW * HEADER_WORDS);
    this.headF = new Float32Array(this.head.buffer);
    const why = particleStoreGate(gl, this.maxSlots) ?? this.selfCheck();
    if (why !== null) this.fail(why);
  }

  /** Off for good, for a reason found outside the store (the particle program that reads records does not link). */
  turnOff(why: string): void { this.fail(why); }

  private fail(why: string): void {
    this.destroy();
    this.usable = false;
    this.reason = why;
  }

  /**
   * Once: scatter one record (into the second row), upload one header, fetch both in a vertex stage and read the answer back. A driver that cannot
   * sample an integer texture it has just drawn into fails here. Null = passed.
   */
  private selfCheck(): string | null {
    const gl = this.gl, cache = this.cache;
    for (let i = 0; i < 8 && gl.getError(); i++) { /* drop what others left */ }
    let program: WebGLProgram | null = null, target: WebGLTexture | null = null, fb: WebGLFramebuffer | null = null, vao: WebGLVertexArrayObject | null = null;
    const readFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    try {
      const made = this.ensure();
      if (made !== null) return made;
      this.ready = true; // the check's own flushes, before any frame
      const slot = Math.min(SLOTS_PER_ROW + 1, this.blocks.capacity - 1);
      let at = this.births.reserve(slot);
      for (let i = 0; i < RECORD_WORDS; i++) this.births.u32[at + i] = checkWord(i);
      for (let i = 0; i < HEADER_WORDS; i++) this.head[i] = checkWord(100 + i);
      this.headers = 1;
      this.flush();

      const linked = link(gl, CHECK_VERTEX, CHECK_FRAGMENT);
      if (typeof linked === 'string') return `self-check ${linked}`;
      program = linked;
      cache.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'u_particleRec'), PARTICLE_REC_UNIT);
      gl.uniform1i(gl.getUniformLocation(program, 'u_particleHead'), PARTICLE_HEAD_UNIT);
      gl.uniform1i(gl.getUniformLocation(program, 'u_slot'), slot);
      target = gl.createTexture();
      cache.activeTexture(PARTICLE_REC_UNIT);
      cache.bindTexture2D(PARTICLE_REC_UNIT, target);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
      cache.bindTexture2D(PARTICLE_REC_UNIT, this.records);
      fb = gl.createFramebuffer()!;
      vao = gl.createVertexArray();
      cache.beginOffscreen(fb, 1, 1);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
      cache.useProgram(program);
      cache.bindVertexArray(vao);
      this.bind();
      gl.disable(gl.RASTERIZER_DISCARD);
      gl.drawArrays(gl.POINTS, 0, 1);
      const got = new Uint8Array(4);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, got);
      cache.endOffscreen();
      // the check record goes: an unwritten slot holds generation 0
      at = this.births.reserve(slot);
      this.births.u32.fill(0, at, at + RECORD_WORDS);
      this.flush();
      const error = gl.getError();
      if (error) return `self-check: GL error 0x${error.toString(16)}`;
      if (got[0] !== 255 || got[1] !== 255 || got[2] !== 255 || got[3] !== 255) return `self-check: the record read back wrong (${got.join(',')})`;
      this.stats.births = 0; this.stats.bytes = 0; this.headers = 0;
      return null;
    } catch (e) {
      cache.invalidate(); // a throw inside the pass leaves the shadow in the middle of it
      return `self-check: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      this.ready = false;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFb);
      if (program) { cache.useProgram(null); gl.deleteProgram(program); }
      if (vao) { cache.bindVertexArray(null); gl.deleteVertexArray(vao); }
      if (fb) gl.deleteFramebuffer(fb);
      if (target) gl.deleteTexture(target);
    }
  }

  /** An RGBA32UI data texture left bound on `unit` (integer textures take NEAREST only). */
  private dataTexture(unit: number, width: number, rows: number): WebGLTexture {
    const gl = this.gl, cache = this.cache;
    const tex = gl.createTexture()!;
    cache.activeTexture(unit);
    cache.bindTexture2D(unit, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, width, rows);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    cache.note(4);
    return tex;
  }

  private makeRecords(): void {
    if (this.recordFb) { this.gl.deleteFramebuffer(this.recordFb); this.recordFb = null; }
    if (this.records) this.gl.deleteTexture(this.records);
    this.records = this.dataTexture(PARTICLE_REC_UNIT, RECORD_ROW_TEXELS, Math.ceil(this.blocks.capacity / SLOTS_PER_ROW));
  }

  private makeHeaders(rows: number): void {
    if (this.headerTex) this.gl.deleteTexture(this.headerTex);
    this.headerRows = rows;
    this.headerTex = this.dataTexture(PARTICLE_HEAD_UNIT, HEADER_ROW_TEXELS, rows);
  }

  /** Make whatever GL object is missing (the first time, or after a lost context). Null = all there. */
  private ensure(): string | null {
    const gl = this.gl, cache = this.cache;
    if (this.scatter === null) {
      const linked = link(gl, SCATTER_VERTEX, SCATTER_FRAGMENT);
      if (typeof linked === 'string') return `scatter ${linked}`;
      this.scatter = linked;
      this.uSize = gl.getUniformLocation(linked, 'u_size');
    }
    if (this.records === null) this.makeRecords();
    if (this.headerTex === null) this.makeHeaders(this.head.length / (HEADERS_PER_ROW * HEADER_WORDS));
    if (this.vao === null) {
      this.vao = gl.createVertexArray();
      this.buffer = gl.createBuffer();
      this.bufferWords = 0;
      cache.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      const stride = BIRTH_WORDS * 4;
      gl.enableVertexAttribArray(SCATTER_LOC_SLOT);
      gl.vertexAttribIPointer(SCATTER_LOC_SLOT, 1, gl.UNSIGNED_INT, stride, 0);
      gl.vertexAttribDivisor(SCATTER_LOC_SLOT, 1);
      for (let t = 0; t < RECORD_TEXELS; t++) {
        gl.enableVertexAttribArray(SCATTER_LOC_TEXEL + t);
        gl.vertexAttribIPointer(SCATTER_LOC_TEXEL + t, WORDS_PER_TEXEL, gl.UNSIGNED_INT, stride, (1 + t * WORDS_PER_TEXEL) * 4);
        gl.vertexAttribDivisor(SCATTER_LOC_TEXEL + t, 1);
      }
      cache.note(3 * (RECORD_TEXELS + 1) + 3);
      cache.bindVertexArray(null);
    }
    return null;
  }

  /** The frame's start: its headers are counted from 0 again, and the GL objects are made again after a lost context, once; `write` and `flush` keep the answer. */
  beginFrame(): void {
    this.headers = 0;
    this.writes = 0;
    this.ready = false;
    if (!this.usable) return;
    if (this.scatter === null && linkInFlight(this.gl)) return; // its program is linked and read at once (after a lost context): not while a queued link is in flight
    const missing = this.ensure();
    if (missing === null) this.ready = true;
    else if (!this.gl.isContextLost()) this.fail(missing); // a lost context answers the same way until it is restored: no verdict from that
  }

  /** The record texture doubled (never past `maxSlots`). Every live record of this frame's emitters is queued again; the others at their next `write`. */
  private grow(): boolean {
    if (this.blocks.capacity >= this.maxSlots) return false;
    this.blocks.capacity = Math.min(this.blocks.capacity * 2, this.maxSlots);
    this.stats.capacity = this.blocks.capacity;
    this.stats.grown++;
    this.textureEpoch++;
    this.makeRecords();
    for (let i = 0; i < this.writes; i++) {
      const e = this.wroteE[i];
      if (e.base < 0) continue; // released since
      e.texture = this.textureEpoch;
      e.uploaded = 0;
      syncGpuEmitter(e, this.wroteSim[i], this.wroteHandle[i], this.births, this.generations);
    }
    return true;
  }

  /**
   * One emitter drawn from records this frame: its block (on the first call), its births and its header. `plan` must be eligible and `view` filled from
   * this frame's measurement; `handle` is the emitter's. Returns the header index, or -1: not usable, or no room (`stats.refused`).
   */
  write(e: GpuEmitter, sim: ParticleEmitterSim, handle: number, plan: GpuPlan, view: GpuHeaderInput): number {
    if (!this.ready) return -1;
    if (e.base < 0) {
      const size = blockSize(Math.max(sim.info.maxParticles, 1));
      let base = this.blocks.alloc(size);
      while (base < 0 && this.grow()) base = this.blocks.alloc(size);
      if (base < 0) { this.stats.refused++; return -1; }
      attachGpuEmitter(e, sim, base, size, this.generations);
      e.texture = this.textureEpoch;
      this.stats.slotsInUse = this.blocks.inUse;
    } else if (e.texture !== this.textureEpoch) {
      e.texture = this.textureEpoch;
      e.uploaded = 0;
    }
    syncGpuEmitter(e, sim, handle, this.births, this.generations);
    const h = this.headers++;
    if ((h + 1) * HEADER_WORDS > this.head.length) {
      const next = new Uint32Array(this.head.length * 2);
      next.set(this.head);
      this.head = next;
      this.headF = new Float32Array(next.buffer);
    }
    packHeader(this.headF, this.head, h * HEADER_WORDS, sim, plan, e.frame, view, e.base, e.generation);
    const w = this.writes++;
    this.wroteE[w] = e; this.wroteSim[w] = sim; this.wroteHandle[w] = handle;
    return h;
  }

  /** The frame's births into the record texture (one upload, one draw) and its headers into the header texture (one upload). Before any frame target is bound. */
  flush(): void {
    if (!this.ready || (this.births.count === 0 && this.headers === 0)) return;
    const gl = this.gl, cache = this.cache;
    const n = this.births.count;
    if (n > 0) {
      const rows = Math.ceil(this.blocks.capacity / SLOTS_PER_ROW);
      if (this.recordFb === null) {
        this.recordFb = gl.createFramebuffer()!;
        cache.beginOffscreen(this.recordFb, RECORD_ROW_TEXELS, rows);
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.records, 0);
        cache.note();
      } else cache.beginOffscreen(this.recordFb, RECORD_ROW_TEXELS, rows);
      cache.useProgram(this.scatter);
      cache.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      if (this.bufferWords < this.births.u32.length) {
        this.bufferWords = this.births.u32.length;
        gl.bufferData(gl.ARRAY_BUFFER, this.bufferWords * 4, gl.STREAM_DRAW);
        cache.note();
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.births.u32, 0, n * BIRTH_WORDS);
      gl.disable(gl.RASTERIZER_DISCARD); // not shadowed: a leftover would drop every record
      gl.uniform2f(this.uSize, RECORD_ROW_TEXELS, rows);
      gl.drawArraysInstanced(gl.POINTS, 0, RECORD_TEXELS, n);
      cache.note(5);
      cache.endOffscreen();
      this.stats.births += n;
      this.stats.bytes += n * BIRTH_WORDS * 4;
      this.births.count = 0;
    }
    if (this.headers > 0) {
      const rows = Math.ceil(this.headers / HEADERS_PER_ROW);
      if (rows > this.headerRows) this.makeHeaders(this.head.length / (HEADERS_PER_ROW * HEADER_WORDS));
      cache.unpackDefaults();
      // bindTexture2D returns early when the unit already holds the texture, without making the unit active
      cache.bindTexture2D(PARTICLE_HEAD_UNIT, this.headerTex);
      cache.activeTexture(PARTICLE_HEAD_UNIT);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, HEADER_ROW_TEXELS, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, this.head);
      cache.note();
      this.stats.bytes += rows * HEADER_ROW_TEXELS * WORDS_PER_TEXEL * 4;
    }
  }

  /** The two textures on their units, for the draws. With none made (a context just restored) there is nothing to read: every draw then has `u_draw.x` = 0. */
  bind(): void {
    if (this.records === null || this.headerTex === null) return;
    this.cache.bindTexture2D(PARTICLE_REC_UNIT, this.records);
    this.cache.bindTexture2D(PARTICLE_HEAD_UNIT, this.headerTex);
  }

  /** The emitter is gone: its block is free for another (which takes a new generation, so the old records stay unread). */
  release(e: GpuEmitter): void {
    if (e.base < 0) return;
    this.blocks.free(e.base, e.size);
    this.stats.slotsInUse = this.blocks.inUse;
    e.base = -1;
    e.size = 0;
  }

  /** Every GL object is gone with the context (the blocks and the emitters stay): they are made again at the next `beginFrame`, and everything uploaded again. */
  contextLost(): void {
    this.ready = false;
    this.records = null; this.recordFb = null; this.headerTex = null; this.headerRows = 0; this.scatter = null; this.uSize = null; this.vao = null; this.buffer = null; this.bufferWords = 0;
    this.textureEpoch++;
    this.births.count = 0;
    this.headers = 0;
    this.writes = 0;
  }

  private destroy(): void {
    const gl = this.gl;
    if (this.recordFb) gl.deleteFramebuffer(this.recordFb);
    if (this.records) gl.deleteTexture(this.records);
    if (this.headerTex) gl.deleteTexture(this.headerTex);
    if (this.scatter) gl.deleteProgram(this.scatter);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.buffer) gl.deleteBuffer(this.buffer);
    this.contextLost();
  }

  dispose(): void {
    this.destroy();
    this.usable = false;
    this.reason = 'disposed';
  }
}
