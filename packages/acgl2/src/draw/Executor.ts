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
import { VSP_NODRAW, VSP_NOEXEC, VSP_NOUNIFORM, VSP_SCISSOR } from '../shaders/vsProbe.js';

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
}

interface ProgramLast { part: number; slot: number; pass: number }

export class Executor {
  private opts: ExecOptions = { coalesce: false, multidraw: false };
  /** H11 probe mask (shaders/vsProbe.ts): 0 = off, and then `execute` takes exactly the production path. */
  private probe = 0;
  /** H11 vsfix: vertex attribute 3 (the baked vertex colour, read only by the `cell` programs) is disabled while any other program draws, so the driver validates and fetches three attributes per draw instead of four. */
  private leanAttribs = false;
  /** Whether attribute 3 is enabled on the arena VAO right now (only meaningful inside a run). */
  private attr3 = true;
  private readonly last = new Map<LinkedProgram, ProgramLast>();
  private readonly multiParts = new Int32Array(MULTIDRAW_MAX_RUN);
  private readonly multiCounts = new Int32Array(MULTIDRAW_MAX_RUN);
  private readonly multiOffsets = new Int32Array(MULTIDRAW_MAX_RUN);
  /** The summary `execute` returns: one object reused by every call (valid until the next `execute`), so a frame allocates nothing. */
  private readonly sum: ExecSummary = { records: 0, drawCalls: 0, coalescedRuns: 0, multiRuns: 0, multiFallback: false };

  constructor(private readonly cache: GlStateCache, private readonly multiDraw: MultiDrawExt | null, opts?: Partial<ExecOptions>) {
    if (opts) this.opts = { ...this.opts, ...opts };
  }

  /** The current switches (read-only view). Change them with `setOptions`; hosts go through `Acgl2.setExecutorOptions`, which also compiles the multi programs. */
  get options(): Readonly<ExecOptions> { return this.opts; }

  /** Merge switches. Does NOT build the gl_DrawID programs: use `Acgl2.setExecutorOptions` for that. */
  setOptions(o: Partial<ExecOptions>): void { this.opts = { ...this.opts, ...o }; }

  /** H11: lean attribute state on/off (see `leanAttribs`). Takes effect at the next `execute`. */
  setLeanAttribs(on: boolean): void { this.leanAttribs = on; }

  /** H11 (debug): the executor half of a vertex probe (scissor, nouniform). 0 = off. */
  setProbe(mask: number): void { this.probe = mask; }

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
    if (this.leanAttribs) {
      const want = prog.name.startsWith('cell');
      if (want !== this.attr3) { if (want) gl.enableVertexAttribArray(3); else gl.disableVertexAttribArray(3); c.note(1); this.attr3 = want; }
    }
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
    if (this.probe !== 0) {
      if ((this.probe & VSP_NOEXEC) !== 0) { const z = this.sum; z.records = 0; z.drawCalls = 0; z.coalescedRuns = 0; z.multiRuns = 0; z.multiFallback = false; return z; }
      if ((this.probe & VSP_SCISSOR) !== 0) return this.executeScissored(list, recordCount, ctx, first);
    }
    return this.executeRun(list, recordCount, ctx, first);
  }

  /** H11 probe: the same run inside a 1x1 scissor at the viewport centre (the previous box and test state are put back after). */
  private executeScissored(list: Int32Array, recordCount: number, ctx: ExecContext, first: number): ExecSummary {
    const c = this.cache;
    const gl = c.gl;
    const vp = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const box = (gl.getParameter(gl.SCISSOR_BOX) as Int32Array | null) ?? vp; // a context that cannot say gets the viewport back
    const px = box[0], py = box[1], pw = box[2], ph = box[3];
    c.setScissorTest(true);
    c.scissorBox(vp[0] + (vp[2] >> 1), vp[1] + (vp[3] >> 1), 1, 1);
    const s = this.executeRun(list, recordCount, ctx, first);
    c.setScissorTest(false);
    c.scissorBox(px, py, pw, ph);
    return s;
  }

  private executeRun(list: Int32Array, recordCount: number, ctx: ExecContext, first: number): ExecSummary {
    const c = this.cache;
    const gl = c.gl;
    const sum = this.sum;
    sum.records = recordCount - first; sum.drawCalls = 0; sum.coalescedRuns = 0; sum.multiRuns = 0; sum.multiFallback = false;
    if (recordCount <= first) { sum.records = 0; return sum; }
    const wantMulti = this.opts.multidraw;
    const haveMulti = wantMulti && this.multiDraw != null;
    if (wantMulti && !haveMulti) sum.multiFallback = true;
    c.bindVertexArray(ctx.vao);
    this.attr3 = true; // the arena enables attribute 3; a lean run puts it back before it returns

    let curPl: ExecPipeline | null = null;
    let curProg: LinkedProgram | null = null;
    let curBucket = -2;
    let i = first;
    while (i < recordCount) {
      const o = i * REC_INTS;
      const plIndex = list[o + REC_PIPELINE];
      const pl = ctx.pipelines[plIndex];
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
          if (list[q + REC_PIPELINE] !== plIndex || list[q + REC_BUCKET] !== bucket || list[q + REC_SURFACE] !== slot) break;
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
      if ((last.part !== part || last.slot !== slot) && ((this.probe & VSP_NOUNIFORM) === 0 || last.part === -1)) { c.uniform2i(prog.uDraw, part, slot); last.part = part; last.slot = slot; }
      if (run > 1) { c.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4, run); sum.coalescedRuns++; }
      else if ((this.probe & VSP_NODRAW) === 0) c.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
      sum.drawCalls++;
      i += run;
    }
    if (!this.attr3) { gl.enableVertexAttribArray(3); c.note(1); this.attr3 = true; }
    return sum;
  }
}
