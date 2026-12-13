/**
 * Draw-list executor: runs a pre-built Int32Array through the state cache.
 *
 * ---- Record layout (REC_INTS = 6 int32 per draw) -------------------------------------------------------------------------
 *   [ pipeline, bucket, part, surfaceSlot, firstIndex, count ]
 *   pipeline     index into ExecContext.pipelines: a program plus its fixed-function state (blend, depth, cull, mask, pass)
 *   bucket       TextureArrays bucket bound on TEX_UNIT_ARRAY, or -1 for none (depth-only programs)
 *   part         part index for `mesh`/`punch` (block index for `land`), written to u_draw.x
 *   surfaceSlot  row of the surface-record texture, written to u_draw.y
 *   firstIndex   first index (index units, NOT bytes) into the arena's Uint32 index buffer
 *   count        index count
 * A list is expected to be SORTED by (pipeline, bucket, surface, mesh) by whoever builds it; the executor issues exactly the
 * calls the order implies: per draw only `uniform2i(u_draw)` + `drawElements`, plus the state calls that actually changed (the
 * state cache drops the rest; a repeated (part, slot) on a program skips even the uniform).
 *
 * ---- Contract ------------------------------------------------------------------------------------------------------------
 * `execute` binds the arena VAO and the TEX_UNIT_ARRAY bucket texture itself, but NOT the part-matrix / surface-record textures
 * (units 0 and 1) or the Frame / Blocks uniform buffers: `Acgl2.drawList` binds those before calling it. A caller that runs the
 * executor directly (the tests do) must bind them first, or any draw reads unbound units; `bucket = -1` (depth-only pipelines) only
 * skips the array bind. Every pipeline's `apply` sets blend, depth test / func / mask, frontFace, alpha-to-coverage, stencil
 * test, cull, colour mask and polygon offset explicitly (through the cache, so repeated pipelines cost nothing).
 *
 * ---- Instanced-part runs (H9, `?acgl2instparts=1`) ------------------------------------------------------------------------
 * A record whose `part` field is NEGATIVE is a RUN of instances of one mesh piece, built by `ListFill`: `part = -(1 + o)`, and `ctx.inst[o]` = n, then n
 * (part row, surface slot) pairs at `ctx.inst[o + 1 ...]`. The run is ONE `drawElementsInstanced` of n instances on the pipeline's `programInst` variant, which
 * reads `u_inst[gl_InstanceID]` (one `uniform2iv` per run, at most INST_MAX_RUN pairs) for each instance's part row and slot; the record's bucket, firstIndex and
 * count are shared by every member. A pipeline with no `programInst`, or a context with no `inst` list, draws the members one by one as plain records
 * (same pixels, the old call count), so a run is never lost.
 *
 * ---- Opt-in switches (both default OFF; kept only if pixels do not change) -----------------------------------------------
 *   coalesce   consecutive records identical in (pipeline, bucket, surface, firstIndex, count) whose parts run base, base+1,
 *              base+2 ... become ONE drawElementsInstanced; the shader reads part = u_draw.x + gl_InstanceID. Parts that are not
 *              consecutive do not coalesce.
 *   multidraw  consecutive records sharing (pipeline, bucket, surface) (up to MULTIDRAW_MAX_RUN) become ONE
 *              WEBGL_multi_draw call over the records' (count, firstIndex); each sub-draw's part comes from u_multiPart[gl_DrawID]
 *              (one uniform1iv per run). Needs the pipeline's `programMulti` variant AND the extension; without either the
 *              executor falls back to the plain loop (Firefox has no WEBGL_multi_draw). Takes priority over coalesce.
 */
import type { GlStateCache, MultiDrawExt } from '../gl/GlStateCache.js';
import type { LinkedProgram } from '../gl/ProgramSet.js';
import { MULTIDRAW_MAX_RUN } from '../shaders/common.js';
import { TEX_UNIT_ARRAY } from '../gl/Units.js';

export const REC_INTS = 6;
export const REC_PIPELINE = 0;
export const REC_BUCKET = 1;
export const REC_PART = 2;
export const REC_SURFACE = 3;
export const REC_FIRST_INDEX = 4;
export const REC_COUNT = 5;

export interface ExecPipeline {
  program: LinkedProgram;
  /** The gl_DrawID variant of `program`, used when multidraw is on and the extension exists. */
  programMulti?: LinkedProgram;
  /** The instanced-run variant of `program` (reads `u_inst[gl_InstanceID]`), used for a run record (negative part). Only the opaque mesh pipelines have one. */
  programInst?: LinkedProgram;
  /** null = blending off. */
  blend: { src: number; dst: number; srcA?: number; dstA?: number } | null;
  depthTest: boolean;
  depthWrite: boolean;
  /** gl.depthFunc for the pipeline (set explicitly every time apply runs; retail's SetSurface uses LESS, see Pipelines.ts). */
  depthFunc: number;
  /** Back-face culling (CCW front, back culled); false = cull off. */
  cullBack: boolean;
  colorWrite: boolean;
  /** Written to u_pass when the program has one: 0 opaque, 1 clip, 2 alpha. */
  pass: number;
  polygonOffset?: { factor: number; units: number };
}

export interface ExecContext {
  vao: WebGLVertexArrayObject | null;
  pipelines: readonly ExecPipeline[];
  /** The bucket's current GL texture (read at bind time: it changes when a bucket grows). */
  bucketTexture: (bucket: number) => WebGLTexture | null;
  /** The instance table the run records of the list index (see "Instanced-part runs" above); absent = the list holds no run. */
  inst?: Int32Array;
}

export interface ExecOptions {
  coalesce: boolean;
  multidraw: boolean;
}

export interface ExecSummary {
  records: number;
  /** drawElements-family calls issued (a multi-draw call counts once; see cache.stats.draws for sub-draws). */
  drawCalls: number;
  coalescedRuns: number;
  multiRuns: number;
  /** multidraw was requested but ran as the plain loop (no extension or no multi program). */
  multiFallback: boolean;
  /** Instanced-part runs drawn as one call each (see "Instanced-part runs"). */
  instRuns: number;
}

interface ProgramLast { part: number; slot: number; pass: number }

export class Executor {
  private opts: ExecOptions = { coalesce: false, multidraw: false };
  private readonly last = new Map<LinkedProgram, ProgramLast>();
  private readonly multiParts = new Int32Array(MULTIDRAW_MAX_RUN);
  private readonly multiCounts = new Int32Array(MULTIDRAW_MAX_RUN);
  private readonly multiOffsets = new Int32Array(MULTIDRAW_MAX_RUN);
  /** The summary `execute` returns: one object reused by every call (valid until the next `execute`), so a frame allocates nothing. */
  private readonly sum: ExecSummary = { records: 0, drawCalls: 0, coalescedRuns: 0, multiRuns: 0, multiFallback: false, instRuns: 0 };

  constructor(private readonly cache: GlStateCache, private readonly multiDraw: MultiDrawExt | null, opts?: Partial<ExecOptions>) {
    if (opts) this.opts = { ...this.opts, ...opts };
  }

  /** The current switches (read-only view). Change them with `setOptions`; hosts go through `Acgl2.setExecutorOptions`, which also compiles the multi programs. */
  get options(): Readonly<ExecOptions> { return this.opts; }

  /** Merge switches. Does NOT build the gl_DrawID programs: use `Acgl2.setExecutorOptions` for that. */
  setOptions(o: Partial<ExecOptions>): void { this.opts = { ...this.opts, ...o }; }

  /** Forget the per-program uniform shadow (call with GlStateCache.invalidate()). */
  reset(): void { this.last.clear(); }

  private lastOf(p: LinkedProgram): ProgramLast {
    let l = this.last.get(p);
    if (!l) { l = { part: -1, slot: -1, pass: -1 }; this.last.set(p, l); }
    return l;
  }

  /** Set a pipeline's program and fixed-function state through the cache (what `execute` does per record), for a caller that draws its own way (the particle pass). */
  applyPipeline(pl: ExecPipeline): void { this.apply(pl, pl.program); }

  private apply(pl: ExecPipeline, prog: LinkedProgram): void {
    const c = this.cache;
    const gl = c.gl;
    c.useProgram(prog.handle);
    if (pl.blend) {
      c.setBlend(true);
      c.blendFuncSeparate(pl.blend.src, pl.blend.dst, pl.blend.srcA ?? pl.blend.src, pl.blend.dstA ?? pl.blend.dst); // the alpha channel follows the colour's factors unless the pipeline says otherwise (a viewport's image target does)
      c.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
    } else c.setBlend(false);
    c.setDepthTest(pl.depthTest);
    c.depthFunc(pl.depthFunc);
    c.depthMask(pl.depthWrite);
    // State three.js leaves behind and the cache does not otherwise own: winding, alpha-to-coverage, stencil test.
    c.frontFace(gl.CCW);
    c.setAlphaToCoverage(false);
    c.setStencilTest(false);
    c.setCull(pl.cullBack);
    if (pl.cullBack) c.cullFace(gl.BACK);
    c.colorMask(pl.colorWrite, pl.colorWrite, pl.colorWrite, pl.colorWrite);
    if (pl.polygonOffset) c.setPolygonOffset(true, pl.polygonOffset.factor, pl.polygonOffset.units);
    else c.setPolygonOffset(false);
    if (prog.uPass) {
      const l = this.lastOf(prog);
      if (l.pass !== pl.pass) { c.uniform1i(prog.uPass, pl.pass); l.pass = pl.pass; }
    }
  }

  /**
   * Run a sorted record list: records `[first, recordCount)`. The returned summary is reused: read it before the next `execute` call.
   * `first` (default 0) lets one list be run in two segments (the indoor view's landscape, a depth clear, then the cells).
   */
  execute(list: Int32Array, recordCount: number, ctx: ExecContext, first = 0): ExecSummary {
    const c = this.cache;
    const gl = c.gl;
    const sum = this.sum;
    sum.records = recordCount - first; sum.drawCalls = 0; sum.coalescedRuns = 0; sum.multiRuns = 0; sum.multiFallback = false; sum.instRuns = 0;
    if (recordCount <= first) { sum.records = 0; return sum; }
    const wantMulti = this.opts.multidraw;
    const haveMulti = wantMulti && this.multiDraw != null;
    if (wantMulti && !haveMulti) sum.multiFallback = true;
    c.bindVertexArray(ctx.vao);

    let curPl: ExecPipeline | null = null;
    let curProg: LinkedProgram | null = null;
    let curBucket = -2;
    let i = first;
    while (i < recordCount) {
      const o = i * REC_INTS;
      const plIndex = list[o + REC_PIPELINE];
      const pl = ctx.pipelines[plIndex];
      if (list[o + REC_PART] < 0) { this.executeInstRun(list, o, pl, ctx); curPl = null; curProg = null; curBucket = -2; i++; continue; }
      const multiHere = haveMulti && pl.programMulti != null;
      if (wantMulti && !multiHere) sum.multiFallback = true;
      const prog = multiHere ? pl.programMulti! : pl.program;
      if (pl !== curPl || prog !== curProg) { this.apply(pl, prog); curPl = pl; curProg = prog; }
      const bucket = list[o + REC_BUCKET];
      if (bucket !== curBucket) {
        if (bucket >= 0) c.bindTextureArray(TEX_UNIT_ARRAY, ctx.bucketTexture(bucket));
        curBucket = bucket;
      }
      const slot = list[o + REC_SURFACE];
      const last = this.lastOf(prog);

      if (multiHere) {
        // Run: same pipeline, bucket and surface slot.
        let j = i + 1;
        while (j < recordCount && j - i < MULTIDRAW_MAX_RUN) {
          const q = j * REC_INTS;
          if (list[q + REC_PIPELINE] !== plIndex || list[q + REC_BUCKET] !== bucket || list[q + REC_SURFACE] !== slot || list[q + REC_PART] < 0) break; // a run record (negative part) is never a multidraw member
          j++;
        }
        const n = j - i;
        for (let k = 0; k < n; k++) {
          const q = (i + k) * REC_INTS;
          this.multiParts[k] = list[q + REC_PART];
          this.multiCounts[k] = list[q + REC_COUNT];
          this.multiOffsets[k] = list[q + REC_FIRST_INDEX] * 4;
        }
        if (last.slot !== slot) { c.uniform2i(prog.uDraw, 0, slot); last.slot = slot; last.part = -1; }
        c.uniform1iv(prog.uMultiPart, this.multiParts, 0, n);
        c.multiDrawElements(this.multiDraw!, gl.TRIANGLES, this.multiCounts, this.multiOffsets, n, gl.UNSIGNED_INT);
        sum.drawCalls++; sum.multiRuns++;
        i = j;
        continue;
      }

      const part = list[o + REC_PART];
      const first = list[o + REC_FIRST_INDEX];
      const count = list[o + REC_COUNT];
      let run = 1;
      if (this.opts.coalesce) {
        while (i + run < recordCount) {
          const q = (i + run) * REC_INTS;
          if (list[q + REC_PIPELINE] !== plIndex || list[q + REC_BUCKET] !== bucket || list[q + REC_SURFACE] !== slot
            || list[q + REC_FIRST_INDEX] !== first || list[q + REC_COUNT] !== count || list[q + REC_PART] !== part + run) break;
          run++;
        }
      }
      if (last.part !== part || last.slot !== slot) { c.uniform2i(prog.uDraw, part, slot); last.part = part; last.slot = slot; }
      if (run > 1) { c.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4, run); sum.coalescedRuns++; }
      else c.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
      sum.drawCalls++;
      i += run;
    }
    return sum;
  }

  /**
   * One run record (negative part). The state it leaves is NOT assumed by the caller's cache of (pipeline, bucket): the caller resets them, so the next record re-applies.
   * `apply` and the bucket bind go through the state cache, so a repeat costs no GL call.
   */
  private executeInstRun(list: Int32Array, o: number, pl: ExecPipeline, ctx: ExecContext): void {
    const c = this.cache;
    const gl = c.gl;
    const sum = this.sum;
    const inst = ctx.inst!;
    const at = -list[o + REC_PART] - 1;
    const n = inst[at];
    const bucket = list[o + REC_BUCKET], first = list[o + REC_FIRST_INDEX], count = list[o + REC_COUNT];
    const prog = pl.programInst;
    if (bucket >= 0) c.bindTextureArray(TEX_UNIT_ARRAY, ctx.bucketTexture(bucket));
    if (prog == null || prog.uInst == null) {
      // Fallback: the members as plain records.
      this.apply(pl, pl.program);
      const last = this.lastOf(pl.program);
      for (let k = 0; k < n; k++) {
        const part = inst[at + 1 + 2 * k], slot = inst[at + 2 + 2 * k];
        if (last.part !== part || last.slot !== slot) { c.uniform2i(pl.program.uDraw, part, slot); last.part = part; last.slot = slot; }
        c.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
        sum.drawCalls++;
      }
      return;
    }
    this.apply(pl, prog);
    c.uniform2iv(prog.uInst, inst, at + 1, 2 * n);
    c.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4, n);
    sum.drawCalls++; sum.instRuns++;
  }
}
