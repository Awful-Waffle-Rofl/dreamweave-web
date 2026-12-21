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
import { DETAIL_FADE_SHIFT } from '../world/DetailFade.js';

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
  /** V4: the detail-fade variant of `program`, bound for a record whose surface slot carries a fade code (bits 24 and up); `programMultiFade` is its gl_DrawID form. Only the mesh and cell pipelines have them. */
  programFade?: LinkedProgram;
  programMultiFade?: LinkedProgram;
  /** null = blending off. */
  blend: { src: number; dst: number; srcA?: number; dstA?: number } | null;
  depthTest: boolean;
  depthWrite: boolean;
  /** gl.depthFunc for the pipeline (set explicitly every time apply runs; retail's SetSurface uses LESS, see Pipelines.ts). */
  depthFunc: number;
  /** Back-face culling (CCW front, back culled); false = cull off. */
  cullBack: boolean;
  /**
   * CW is the front face instead of CCW (default: CCW). Only the sky probe sets it (`sky/SkyProbe.ts`): a GL cube face is stored in the cube convention, which is a mirror of the
   * host's mirrored view, so the meshes' winding reads reversed there and the same faces are kept by flipping which winding is the front.
   */
  frontCw?: boolean;
  colorWrite: boolean;
  /** Written to u_pass when the program has one: 0 opaque, 1 clip, 2 alpha. */
  pass: number;
  /**
   * Soft glow edges (shaders/softDepth.ts), written to `u_softMode` when the program has one: 0 or absent = no fade, 1 = fade the output alpha, 2 = fade the output colour (the ONE / ONE blend). Only an
   * alpha-list pipeline sets it, and the fade runs only while `SoftDepth` has a snapshot live (its per-frame vector is zero otherwise), so a frame without the effect draws exactly as before.
   */
  soft?: number;
  polygonOffset?: { factor: number; units: number };
  /**
   * The stencil state of a pipeline that uses the stencil buffer (the portal punch's mark and erase passes): test `func` against `ref` under `funcMask`, `zpass` the op when the depth test
   * passes (stencil fail and depth fail keep), `writeMask` the bits a write may change (a pipeline that writes nothing leaves it open, so a host that clears stencil without resetting the mask still clears; the production frame clear resets it itself). Absent: the stencil test is off. A target with no stencil buffer treats the test as passed (GL).
   */
  stencil?: { func: number; ref: number; funcMask: number; writeMask: number; zpass: number };
  /**
   * SAMPLE_ALPHA_TO_COVERAGE for this pipeline (the `foliage` effect's clip variant: the fragment alpha picks which MSAA samples a cut-out covers). Absent or false: off, set explicitly every
   * time `apply` runs. Only meaningful into a multisampled target: with one sample GL ignores it and the shader's ramp becomes a hard edge dilated by about half a pixel (the ONE / ZERO blend ignores the output alpha and the discard is only at coverage 0), so the host of the
   * table (`Acgl2.worldPipelines`) hands such a pipeline out only for a target that has samples. `execute` turns it off again when a list ends on such a pipeline.
   */
  alphaToCoverage?: boolean;
}

/**
 * The indoor view's cell clip (BUG.outside-viewer-wall): a part whose `stamp[part] === now` draws inside scissor group `group[part]`, a part without a stamp draws unclipped. Group `rects` are
 * NDC (x0, y0, x1, y1, four doubles each); a rectangle with `x1 < x0` is EMPTY (the part draws nothing). `width` x `height` is the target the NDC maps to. Set by the host of the executor
 * (`Acgl2.runWorldList`) for the frame's lists; `null` (the default) leaves the executor exactly as it was.
 */
export interface PartClip {
  group: Int32Array;
  stamp: Int32Array;
  now: number;
  rects: Float64Array;
  width: number;
  height: number;
}

export interface ExecContext {
  vao: WebGLVertexArrayObject | null;
  pipelines: readonly ExecPipeline[];
  /** The bucket's current GL texture (read at bind time: it changes when a bucket grows). */
  bucketTexture: (bucket: number) => WebGLTexture | null;
  /**
   * When set, a per-pipeline-index flag array: a record whose pipeline index has no flag (0) is skipped, not drawn. Only the Multiple Pass Alpha depth pass sets it (it redraws just the clip
   * rows of a list that also holds the opaque and alpha rows); null or absent: every record draws.
   */
  only?: Uint8Array | null;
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

interface ProgramLast { part: number; slot: number; pass: number; soft: number }

/**
 * The pixel box (x, y, width, height; GL origin bottom left) of the NDC rectangle at `r[o .. o + 4)` on a `w` x `h` target, written to `out`: grown by a pixel each side (it bounds the portal and
 * never cuts it) and clamped to the target. An INVERTED rectangle (`x1 < x0` or `y1 < y0`) is the EMPTY one: (0, 0, 0, 0). A rectangle wholly off the target comes out with width or height 0.
 */
export function clipBox(r: ArrayLike<number>, o: number, w: number, h: number, out: Int32Array): void {
  if (r[o + 2] < r[o] || r[o + 3] < r[o + 1]) { out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 0; return; }
  const x0 = Math.max(0, Math.floor(((r[o] + 1) / 2) * w) - 1), y0 = Math.max(0, Math.floor(((r[o + 1] + 1) / 2) * h) - 1);
  const x1 = Math.min(w, Math.ceil(((r[o + 2] + 1) / 2) * w) + 1), y1 = Math.min(h, Math.ceil(((r[o + 3] + 1) / 2) * h) + 1);
  out[0] = x0; out[1] = y0; out[2] = Math.max(0, x1 - x0); out[3] = Math.max(0, y1 - y0);
}

/** The clip group of a part this frame: its group when stamped for this frame, else -1 (unclipped). */
function groupOf(c: PartClip, part: number): number { return part < c.stamp.length && c.stamp[part] === c.now ? c.group[part] : -1; }

export class Executor {
  private opts: ExecOptions = { coalesce: false, multidraw: false };
  private readonly last = new Map<LinkedProgram, ProgramLast>();
  private readonly multiParts = new Int32Array(MULTIDRAW_MAX_RUN);
  private readonly multiCounts = new Int32Array(MULTIDRAW_MAX_RUN);
  private readonly multiOffsets = new Int32Array(MULTIDRAW_MAX_RUN);
  /** The cell clip of this frame's lists (see `PartClip`), or null: no scissor is ever touched then. */
  partClip: PartClip | null = null;
  /** The summary `execute` returns: one object reused by every call (valid until the next `execute`), so a frame allocates nothing. */
  private readonly sum: ExecSummary = { records: 0, drawCalls: 0, coalescedRuns: 0, multiRuns: 0, multiFallback: false };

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
    if (!l) { l = { part: -1, slot: -1, pass: -1, soft: -1 }; this.last.set(p, l); }
    return l;
  }

  /** Set a pipeline's program and fixed-function state through the cache (what `execute` does per record), for a caller that draws its own way (the particle pass). */
  applyPipeline(pl: ExecPipeline): void { this.apply(pl, pl.program); }

  /**
   * Called with every program `apply` binds, right after it is made current and before any draw with it (only when the pipeline or the program changes, never per record). The host of the
   * executor uses it to put per-frame state on programs it cannot list in advance (the shadow receiver: `ShadowPass.armProgram`). Null: nothing.
   */
  programHook: ((prog: LinkedProgram) => void) | null = null;

  private apply(pl: ExecPipeline, prog: LinkedProgram): void {
    const c = this.cache;
    const gl = c.gl;
    c.useProgram(prog.handle);
    if (this.programHook !== null) this.programHook(prog);
    if (pl.blend) {
      c.setBlend(true);
      c.blendFuncSeparate(pl.blend.src, pl.blend.dst, pl.blend.srcA ?? pl.blend.src, pl.blend.dstA ?? pl.blend.dst); // the alpha channel follows the colour's factors unless the pipeline says otherwise (a viewport's image target does)
      c.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_ADD);
    } else c.setBlend(false);
    c.setDepthTest(pl.depthTest);
    c.depthFunc(pl.depthFunc);
    c.depthMask(pl.depthWrite);
    // State three.js leaves behind and the cache does not otherwise own: winding, alpha-to-coverage, stencil test.
    c.frontFace(pl.frontCw === true ? gl.CW : gl.CCW);
    c.setAlphaToCoverage(pl.alphaToCoverage === true);
    const st = pl.stencil;
    if (st) {
      c.setStencilTest(true);
      gl.stencilFunc(st.func, st.ref, st.funcMask);
      gl.stencilOp(gl.KEEP, gl.KEEP, st.zpass);
      gl.stencilMask(st.writeMask);
    } else c.setStencilTest(false);
    c.setCull(pl.cullBack);
    if (pl.cullBack) c.cullFace(gl.BACK);
    c.colorMask(pl.colorWrite, pl.colorWrite, pl.colorWrite, pl.colorWrite);
    if (pl.polygonOffset) c.setPolygonOffset(true, pl.polygonOffset.factor, pl.polygonOffset.units);
    else c.setPolygonOffset(false);
    if (prog.uPass || prog.uSoft) {
      const l = this.lastOf(prog);
      if (prog.uPass && l.pass !== pl.pass) { c.uniform1i(prog.uPass, pl.pass); l.pass = pl.pass; }
      if (prog.uSoft) { const s = pl.soft ?? 0; if (l.soft !== s) { c.uniform1i(prog.uSoft, s); l.soft = s; } }
    }
  }

  /** Scissor state for clip group `g` (-1: off). The box is the rectangle grown by a pixel each side, so it bounds the portal and never cuts it. */
  private applyClip(clip: PartClip, g: number): void {
    const c = this.cache;
    if (g < 0) { c.setScissorTest(false); return; }
    clipBox(clip.rects, g * 4, clip.width, clip.height, this.box);
    c.scissorBox(this.box[0], this.box[1], this.box[2], this.box[3]);
    c.setScissorTest(true);
  }
  private readonly box = new Int32Array(4);

  /**
   * Run a sorted record list: records `[first, recordCount)`. The returned summary is reused: read it before the next `execute` call.
   * `first` (default 0) lets one list be run in two segments (the indoor view's landscape, a depth clear, then the cells).
   */
  execute(list: Int32Array, recordCount: number, ctx: ExecContext, first = 0): ExecSummary {
    const c = this.cache;
    const gl = c.gl;
    const sum = this.sum;
    sum.records = recordCount - first; sum.drawCalls = 0; sum.coalescedRuns = 0; sum.multiRuns = 0; sum.multiFallback = false;
    if (recordCount <= first) { sum.records = 0; return sum; }
    const wantMulti = this.opts.multidraw;
    const haveMulti = wantMulti && this.multiDraw != null;
    if (wantMulti && !haveMulti) sum.multiFallback = true;
    c.bindVertexArray(ctx.vao);

    let curPl: ExecPipeline | null = null;
    let curProg: LinkedProgram | null = null;
    let curBucket = -2;
    const clip = this.partClip;
    const only = ctx.only ?? null;
    let curGroup = -2; // -2: the scissor state is not known yet (the first record sets it); -1 off; >= 0 a clip group
    let i = first;
    try {
    while (i < recordCount) {
      const o = i * REC_INTS;
      const plIndex = list[o + REC_PIPELINE];
      if (only !== null && only[plIndex] === 0) { i++; continue; }
      const pl = ctx.pipelines[plIndex];
      const slot = list[o + REC_SURFACE];
      // A record with a fade code (V4, bits 24 and up of the slot) takes the pipeline's fade program; every other record runs the plain program, so a frame with no fade is today's draw exactly.
      // The world only files coded records once the fade programs are linked (Acgl2.beginFrame), so the skip below is unreachable by construction.
      const fade = (slot >>> DETAIL_FADE_SHIFT) !== 0;
      const multiProg = fade ? pl.programMultiFade : pl.programMulti;
      const multiHere = haveMulti && multiProg != null;
      if (wantMulti && !multiHere) sum.multiFallback = true;
      if (fade && !multiHere && pl.programFade == null) { i++; continue; } // a coded record with no fade program is never drawn by a plain program (it would read a surface texel at a wrong slot); the world only files coded records once the variants are linked
      const prog = multiHere ? multiProg! : (fade ? pl.programFade! : pl.program);
      if (pl !== curPl || prog !== curProg) { this.apply(pl, prog); curPl = pl; curProg = prog; }
      const bucket = list[o + REC_BUCKET];
      if (bucket !== curBucket) {
        if (bucket >= 0) c.bindTextureArray(TEX_UNIT_ARRAY, ctx.bucketTexture(bucket));
        curBucket = bucket;
      }
      const last = this.lastOf(prog);
      const grp = clip === null ? -1 : groupOf(clip, list[o + REC_PART]);
      if (clip !== null && grp !== curGroup) { this.applyClip(clip, grp); curGroup = grp; }

      if (multiHere) {
        // Run: same pipeline, bucket and surface slot.
        let j = i + 1;
        while (j < recordCount && j - i < MULTIDRAW_MAX_RUN) {
          const q = j * REC_INTS;
          if (list[q + REC_PIPELINE] !== plIndex || list[q + REC_BUCKET] !== bucket || list[q + REC_SURFACE] !== slot) break;
          if (clip !== null && groupOf(clip, list[q + REC_PART]) !== grp) break;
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
          if (clip !== null && groupOf(clip, part + run) !== grp) break;
          run++;
        }
      }
      if (last.part !== part || last.slot !== slot) { c.uniform2i(prog.uDraw, part, slot); last.part = part; last.slot = slot; }
      if (run > 1) { c.drawElementsInstanced(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4, run); sum.coalescedRuns++; }
      else c.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, first * 4);
      sum.drawCalls++;
      i += run;
    }
    } finally {
      if (curGroup >= 0) c.setScissorTest(false); // the clip never leaks into the next draw (particles, the host's passes), a throw included
    }
    // Alpha-to-coverage is a state of the draw, not of the pipeline switch: a list that ends in an A2C pipeline hands the next thing that draws (particles, the sky, a host pass) none.
    if (curPl !== null && curPl.alphaToCoverage === true) c.setAlphaToCoverage(false);
    // A list that ends in a stencil pipeline (the punch erase) must not hand its test, func and mask to whatever draws next (the overlay hook, a host pass).
    if (curPl !== null && curPl.stencil) {
      c.setStencilTest(false);
      if (curPl.stencil.writeMask !== 0xff) gl.stencilMask(0xff);
    }
    return sum;
  }
}
