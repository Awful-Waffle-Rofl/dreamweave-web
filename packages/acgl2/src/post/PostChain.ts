/**
 * The post chain (F1 of the Enhanced port): an offscreen scene target and an ordered list of fullscreen stages, three-free and host-free.
 *
 * Today the host draws the world on the canvas (framebuffer null, multisampled by the canvas's own `antialias`). While at least one stage is ENABLED the world draws into this chain's
 * scene target instead, and the chain finishes the frame:
 *
 *   begin(w, h)      the multisampled scene framebuffer the host clears and draws sky / opaque / alpha into (colour RGBA8, or RGBA16F while an enabled stage asked for HDR and the
 *                    context has EXT_color_buffer_float; DEPTH24_STENCIL8 renderbuffer, the stencil the building portal punches use). The sample count is the one the canvas's default
 *                    framebuffer has (`gl.SAMPLES` with it bound, capped by what the format supports), so alpha-to-coverage keeps working on this target;
 *   end()            resolve the multisampled colour (and the depth, when a stage or the markers need it) into sampleable textures, run the enabled stages in order (each reads the
 *                    picture so far and writes the other of two ping-pong textures), then the FINAL COMPOSITE: an exact pixel copy onto the default framebuffer, UNLESS the last enabled
 *                    stage declared `direct` and the markers do not need the scene depth: that stage then draws onto the default framebuffer itself and the copy is skipped.
 *
 * The host runs its overlay hook after `end()` on the default framebuffer, so nothing it draws there is post-processed. The world markers (the quest glyphs, pins, nav beams and
 * labels) are acgl2's own pass, drawn after the composite too: `end()` can write the scene depth into the default framebuffer for them (`keepDepth`), so they are still hidden by the world
 * (with `keepDepth` the copy always runs, because only it carries the depth, and a `direct` stage then renders to a ping-pong texture like any other).
 *
 * NO STAGE ENABLED = no chain at all: `active()` is false, the host draws on framebuffer null exactly as before, and nothing is allocated. Targets are freed after `idleFrames` frames
 * with no enabled stage (a stage that flips on and off, as a bloom does at a sealed interior, would otherwise reallocate about 100 MB at 1080p on every flip).
 *
 * Raw GL: the chain does not go through the GlStateCache. The host calls `Acgl2.invalidateGlState()` after `end()` (and after `begin()`'s clear, as it does today).
 */
import type { PostStage, PostStageContext } from './PostStage.js';
import { GPU_PASS, postPassName, type GpuPassTimer } from '../gl/GpuPassTimer.js';
import { POST_COPY_DEPTH_FRAGMENT, POST_COPY_FRAGMENT, compilePostProgram, queuePostProgram, type PostLink } from './shaders.js';
import { deferredLinks, linkInFlight } from '../gl/LinkQueue.js';
import { uniformOf } from '../gl/Locations.js';
import { createIdentityStage } from './IdentityStage.js';
import { GODRAYS_STAGE_ID, createGodRaysInput, type GodRaysInput } from './GodRaysStage.js';

/** Frames with no enabled stage before the chain frees its targets (about 2 s at 60 fps). */
export const POST_IDLE_FRAMES = 120;

/**
 * The diagnostics switch (not a look): `target` runs the chain with no stage (the offscreen target, the resolve and the composite alone: the fixed cost every stage pays), `identity` adds the
 * built-in identity stage (one more fullscreen copy), `depth` is `target` that also resolves the scene depth into a texture (what a stage that declares `needsDepth` makes the chain pay). With the grade
 * on, every mode but `none` turns the inline grade off, so the grade runs as its own stage on an RGBA16F target (grade declares hdr). Tests and the live cost measurement use them; the host sets it from a debug knob and no player ever sees it.
 */
export type PostDebugMode = 'none' | 'target' | 'identity' | 'depth';

export interface PostChainOptions {
  /** One-off notices (HDR asked for and not available; a sample count the format cannot give). Default: `console.warn`. */
  log?: (msg: string) => void;
  /** Frames with no enabled stage before the targets are freed. Default POST_IDLE_FRAMES. */
  idleFrames?: number;
}

/** What the host's frame calls (the chain satisfies it; a test passes a recording fake). */
export interface PostFrameApi {
  /** Once per frame, before the world is drawn: true when this frame goes through the chain (a stage is enabled or the debug mode is on). */
  active(): boolean;
  /** The grade is applied inline by the programs this frame (valid after `active()`); absent = false. */
  gradeInline?(): boolean;
  /** Forbid (false) the inline grade: the programs for it failed to link. Absent: the chain has no inline grade. */
  inlineAllowed?: boolean;
  /** The context epoch `inlineAllowed` was last judged at (the frame re-arms the inline grade when the instance's epoch moves: a context restore). */
  inlineEpoch?: number;
  /**
   * Make the scene target ready for `width` x `height` and return its framebuffer (bound by the caller, which clears it). `keepDepth`: `end()` will write the scene depth into the default
   * framebuffer for the markers drawn after it. May throw (an incomplete framebuffer): the frame fails like any other pass.
   */
  begin(width: number, height: number, keepDepth: boolean): WebGLFramebuffer;
  /** A stage of this frame reads the scene alpha as coverage (`PostStage.needsCoverage`): the host clears the scene target to alpha 0, not 1, and says so on the draw target (`DrawTarget.coverage`). Valid after `active()`; absent = false. */
  coverage?(): boolean;
  /** Resolve, run the stages, composite onto the default framebuffer (left bound, the viewport the whole buffer). Call `Acgl2.invalidateGlState()` after. */
  end(): void;
  /**
   * The scene target the frame is drawing into holds float colour (RGBA16F), so a colour above 1.0 survives to the stages. Valid after `begin()`; false before it and when the chain is not
   * the target. The host lifts the HDR light ceiling only while this is true. Optional: a chain without it never has an HDR target.
   */
  hdrTarget?(): boolean;
  /**
   * `begin` failed (the driver refused the target): turn the chain off for the rest of the session (until the context is restored) so the frame, and every frame after, draws on the canvas
   * as it did before any stage existed. Optional: a chain without it makes the host fail the frame instead.
   */
  disable?(reason: unknown): void;
  /**
   * The multisample count of the scene target `begin` just returned (0 = single sample), or null when there is none. The host hands it to acgl2 as `DrawTarget.samples`, so a pass that needs a
   * multisampled target (the foliage alpha-to-coverage) is told what the chain really built, which can be fewer samples than the canvas has, instead of asking GL. Optional: a fake without it leaves the question to GL.
   */
  sceneSamples?(): number | null;
}

export interface PostChainInfo {
  active: boolean;
  /** The colour format of the scene target while it exists. */
  format: 'rgba8' | 'rgba16f' | null;
  /** The multisample count of the scene target (0 = single sample), null while no target exists. */
  samples: number | null;
  width: number;
  height: number;
  /** The ids of the stages enabled in the last `active()`, in run order. */
  stages: string[];
  /** Whether the scene depth is resolved into a texture. */
  depthTexture: boolean;
  /** Frames drawn through the chain, and fullscreen passes run in the last of them (stages + composite). */
  frames: number;
  lastPasses: number;
}

type Format = 'rgba8' | 'rgba16f';

/** The GL objects of one target set. Everything is made together and freed together. */
interface Gpu {
  width: number; height: number; format: Format; samples: number; depthTexture: boolean;
  /** The framebuffer the world draws into: multisampled colour + depth-stencil renderbuffers, or (samples 0) texA with a depth-stencil renderbuffer / texture. */
  sceneFb: WebGLFramebuffer;
  msColour: WebGLRenderbuffer | null; depthRb: WebGLRenderbuffer | null;
  /** Multisample only: the framebuffer the resolve blit writes (texA, and the depth texture when there is one). */
  resolveFb: WebGLFramebuffer | null;
  texA: WebGLTexture; texB: WebGLTexture; depthTex: WebGLTexture | null;
  /** Colour-only framebuffers a stage writes (never one that has the depth texture attached, so a stage can sample the depth). */
  fbA: WebGLFramebuffer; fbB: WebGLFramebuffer;
}

const FRAMEBUFFER_COMPLETE = 0x8cd5;

export class PostChain implements PostFrameApi {
  /** The diagnostics switch; the host copies a debug knob into it every frame. */
  debug: PostDebugMode = 'none';
  /**
   * The colour grade (E3) is on this frame: the host copies the `grade` effect into it every frame, before `active()` (dreamweave/acgl2/install.ts). The `Acgl2` instance registers the built-in
   * grade stage (GradeStage.ts) with `enabled: () => post.grade`; a bare `PostChain` has no such stage and ignores the flag.
   */
  grade = false;
  /** The vivid grade's six parameters (W1, vividGrade) the grade STAGE uploads while it draws (the inline grade gets them from FrameInput.gradeParams); null = the plain grade. The host copies them in every frame with `grade`. */
  gradeParams: ArrayLike<number> | null = null;
  /**
   * The god rays (W4): where the sun is on the screen and how strongly the shafts show this frame; the host rewrites it before `active()` (dreamweave/acgl2/install.ts hands it the god rays record, packages/world-geom/src/records/godRays.ts).
   * The `Acgl2` instance registers the built-in god rays stage (GodRaysStage.ts) with `enabled: () => post.godRays.strength > 0`; a bare `PostChain` has no such stage and ignores it.
   */
  godRays: Readonly<GodRaysInput> = createGodRaysInput();
  /** The per-pass GPU timer (U0b), set by the `Acgl2` instance: `end()` times its resolve, each stage and the composite as separate passes. Null (a bare chain) or off: no GL call. */
  timer: GpuPassTimer | null = null;
  private readonly passNames = new Map<string, string>();
  /** The pass name of a stage, built once per id (a template per frame would allocate). */
  private passName(id: string): string { let n = this.passNames.get(id); if (n === undefined) { n = postPassName(id); this.passNames.set(id, n); } return n; }
  /** The grade is on and no other enabled stage needs it run on the finished HDR picture, so the programs apply it inline and the grade stage is left out of the chain (set by `active()`; read by the frame). With no other stage the chain stays off; with a non-HDR one (the god rays) the world still draws into the chain's scene target, with the grade twins bound. */
  private inlineGrade = false;
  /** False once the inline grade's programs failed to link: the grade then stays a stage of the chain (set by the frame). */
  inlineAllowed = true;
  inlineEpoch: number | undefined = undefined;
  gradeInline(): boolean { return this.inlineGrade; }
  private readonly stages: PostStage[] = [];
  private readonly seq = new Map<PostStage, number>();
  private nextSeq = 0;
  /** The enabled stages of the last `active()`: the first `enabledN` slots. A count, not `length = 0` + `push`: setting the length to 0 drops the array's backing store and the next push allocates a new one every frame. */
  private readonly enabledStages: PostStage[] = [];
  private enabledN = 0;
  private wantHdr = false;
  private wantDepth = false;
  private wantCoverage = false;
  private keepDepth = false;
  private gpu: Gpu | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private copyProgram: WebGLProgram | null = null;
  private copyDepthProgram: WebGLProgram | null = null;
  /** Queue mode: the composite links, plain then depth. */
  private queued: [PostLink, PostLink] | null = null;
  /** The sample count of a target per colour format, as last asked: what a rebuild uses while a link is in flight. */
  private readonly knownSamples = new Map<number, number>();
  /** The formats whose targets have been built with their sample count and framebuffer status asked (forgotten with the context). */
  private readonly checked = new Set<Format>();
  private idle = 0;
  private frames = 0;
  private lastPasses = 0;
  /** Whether the context can render to float (`EXT_color_buffer_float`), asked once per context; null = not asked yet. */
  private floatOk: boolean | null = null;
  private hdrBroken = false;
  /** The scene target could not be made (`disable`): `active()` is false until the context is restored. */
  private broken = false;
  private warnedHdr = false;
  private warnedSamples = false;
  private readonly log: (msg: string) => void;
  private readonly idleFrames: number;
  private readonly ctx: { -readonly [K in keyof PostStageContext]: PostStageContext[K] };

  constructor(private readonly gl: WebGL2RenderingContext, opts: PostChainOptions = {}) {
    this.log = opts.log ?? ((m) => console.warn(m));
    this.idleFrames = opts.idleFrames ?? POST_IDLE_FRAMES;
    this.ctx = { gl, width: 0, height: 0, color: null as unknown as WebGLTexture, depth: null, hdr: false, target: null, drawFullscreen: () => { gl.drawArrays(gl.TRIANGLES, 0, 3); } };
    // The built-in identity stage: on only under the `identity` debug mode (tests, the smoke, the cost measurement).
    this.register(createIdentityStage(() => this.debug === 'identity'));
  }

  /** Add a stage. Returns the function that removes it. A second stage with the same id throws. */
  register(stage: PostStage): () => void {
    if (this.stages.some((s) => s.id === stage.id)) throw new Error(`acgl2 post: a stage '${stage.id}' is already registered`);
    this.seq.set(stage, this.nextSeq++);
    this.stages.push(stage);
    this.stages.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || this.seq.get(a)! - this.seq.get(b)!);
    return () => {
      const i = this.stages.indexOf(stage);
      if (i < 0) return;
      this.stages.splice(i, 1);
      this.seq.delete(stage);
      // The stage's own GL objects go with it (release() and dispose() no longer reach it). A lost context has none left to delete.
      if (!this.gl.isContextLost()) stage.release?.();
    };
  }

  /** The scene target holds RGBA16F colour right now (set by `begin`, cleared when the targets are freed). */
  hdrTarget(): boolean { return this.gpu !== null && this.gpu.format === 'rgba16f'; }

  /** A stage of this frame reads the scene alpha as coverage (set by `active()`). */
  coverage(): boolean { return this.wantCoverage; }

  /** The registered stage ids in run order (enabled or not). */
  stageIds(): string[] { return this.stages.map((s) => s.id); }

  active(): boolean {
    const en = this.enabledStages;
    let n = 0;
    const prevN = this.enabledN;
    if (this.broken) { for (let i = 0; i < prevN; i++) en[i] = null as unknown as PostStage; this.enabledN = 0; return false; }
    let hdr = false, depth = false, coverage = false;
    for (let i = 0; i < this.stages.length; i++) {
      const s = this.stages[i];
      if (!s.enabled()) continue;
      if (s.prepare !== undefined && !s.prepare(this.gl, this.log)) continue; // a stage that cannot run (a failed link) is out of this frame: the chain, and the rest of the world, carry on
      if (n < en.length) en[n] = s; else en.push(s);
      n++;
      if (s.hdr === true) hdr = true;
      if (s.needsDepth === true) depth = true;
      if (s.needsCoverage === true) coverage = true;
    }
    // The inline grade (every scene program grades its own colour, Frame.grade) stands in for the grade STAGE whenever nothing else on the chain needs the grade to run on the finished, blended, HDR picture:
    // the grade is the only inlineable stage enabled, no other enabled stage declares `hdr`, no diagnostics mode is on, and the twins have not failed. Alone it is the whole chain (no scene target, the
    // canvas frame); with another stage (the god rays, W4) the world still draws into the chain's scene target, but with the twins bound, so the picture the other stages see is byte for byte the inline-graded canvas
    // frame (grading each fragment and then blending is not the same picture as blending and then grading once: the sky's layers differ by several of 255) and they work on it in display space. A stage that
    // declares `hdr` wants the raw float picture, so the grade stays a stage of the chain (graded last, on the blended result).
    this.inlineGrade = false;
    if (this.debug === 'none' && this.inlineAllowed) {
      let at = -1, ok = true;
      for (let i = 0; i < n; i++) {
        if (en[i].inlineable === true) { if (at >= 0) ok = false; at = i; } else if (en[i].hdr === true) ok = false;
      }
      if (at >= 0 && ok) {
        this.inlineGrade = true;
        for (let i = at; i < n - 1; i++) en[i] = en[i + 1];
        en[n - 1] = null as unknown as PostStage;
        n--;
        hdr = false; depth = false;
        for (let i = 0; i < n; i++) { if (en[i].needsDepth === true) depth = true; }
      }
    }
    for (let i = n; i < prevN; i++) en[i] = null as unknown as PostStage; // do not keep a disabled or removed stage alive in a slot past the count
    this.enabledN = n;
    const on = n > 0 || this.debug === 'target' || this.debug === 'identity' || this.debug === 'depth';
    this.wantHdr = on && hdr;
    this.wantDepth = on && (depth || this.debug === 'depth');
    this.wantCoverage = coverage;
    // Queue mode (gl/LinkQueue.ts): the frame draws on the canvas until the composite has linked, and no target is made (its status is asked) while a link is in flight.
    if (on && deferredLinks(this.gl) !== null && !this.compositesReady()) return false;
    if (on && linkInFlight(this.gl) && !this.checked.has(this.chooseFormat())) return false; // a new format's sample count and status are asked: the canvas draws until then
    if (on) { this.idle = 0; return true; }
    if (this.gpu !== null && ++this.idle >= this.idleFrames) this.release();
    return false;
  }

  begin(width: number, height: number, keepDepth: boolean): WebGLFramebuffer {
    if (!(width >= 1 && height >= 1)) throw new Error(`acgl2 post: the drawing buffer is ${width} x ${height}`);
    this.keepDepth = keepDepth;
    const format = this.chooseFormat();
    let g = this.gpu;
    // Sticky: a target set that has had a depth texture keeps it until it is freed (resize, format change, the idle release), so the marker pass flipping between "has items" and "none"
    // does not tear down and rebuild the whole set. `end()` still copies the depth to the canvas only while `keepDepth`.
    const sameSet = g !== null && g.width === width && g.height === height && g.format === format;
    const depthTexture = this.wantDepth || keepDepth || (sameSet && g!.depthTexture);
    if (g === null || g.width !== width || g.height !== height || g.format !== format || g.depthTexture !== depthTexture) {
      if (g !== null) this.freeTargets();
      g = this.buildWithFallback(width, height, format, depthTexture);
    }
    return g.sceneFb;
  }

  end(): void {
    const g = this.gpu;
    if (g === null) throw new Error('acgl2 post: end() before begin()');
    const gl = this.gl, w = g.width, h = g.height;
    // Everything below is raw GL on a state the world's passes left anywhere: set the fullscreen-pass state once.
    gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.disable(gl.STENCIL_TEST); gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.POLYGON_OFFSET_FILL); gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.disable(RASTERIZER_DISCARD);
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    const timer = this.timer;
    if (g.samples > 0) {
      timer?.begin(GPU_PASS.postResolve);
      try {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, g.sceneFb);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, g.resolveFb);
        gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT | (g.depthTex !== null ? gl.DEPTH_BUFFER_BIT : 0), gl.NEAREST);
      } finally { timer?.end(); }
    }
    this.vao ??= gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    const c = this.ctx;
    c.width = w; c.height = h; c.hdr = g.format === 'rgba16f';
    c.depth = this.wantDepth ? g.depthTex : null;
    let cur = g.texA, curIsA = true, passes = 0;
    const en = this.enabledStages, nEn = this.enabledN;
    // A final stage that declared `direct` writes onto the default framebuffer itself and the composite copy is skipped, unless the markers need the scene depth carried onto the canvas.
    const withDepth = this.keepDepth && g.depthTex !== null;
    const direct = nEn > 0 && en[nEn - 1].direct === true && !withDepth;
    for (let i = 0; i < nEn; i++) {
      const out = direct && i === nEn - 1 ? null : curIsA ? g.fbB : g.fbA;
      gl.bindFramebuffer(gl.FRAMEBUFFER, out);
      c.target = out;
      gl.viewport(0, 0, w, h);
      gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.colorMask(true, true, true, true); // a stage may leave its own state behind
      c.color = cur;
      if (timer !== null && (timer.enabled || timer.cpuClock)) timer.begin(this.passName(en[i].id)); // off: not even the name lookup
      try { en[i].render(c); } finally { timer?.end(); }
      cur = curIsA ? g.texB : g.texA;
      curIsA = !curIsA;
      passes++;
    }
    // The final composite onto the default framebuffer: an exact copy (texelFetch), with the scene depth written for the markers when asked. Skipped when a direct stage already drew there.
    if (!direct) {
      timer?.begin(GPU_PASS.postComposite);
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND); gl.colorMask(true, true, true, true);
        gl.useProgram(this.composite(withDepth));
        gl.bindTexture(gl.TEXTURE_2D, cur);
        if (withDepth) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, g.depthTex);
          gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.ALWAYS); gl.depthMask(true); // a depth write needs the test enabled; ALWAYS makes it a plain store
        } else {
          gl.disable(gl.DEPTH_TEST);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } finally { timer?.end(); }
      passes++;
    }
    // Leave nothing of ours bound (the host re-binds what it needs after `invalidateGlState`).
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (withDepth) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, null); gl.depthFunc(gl.LESS); }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    c.color = null as unknown as WebGLTexture; c.depth = null; c.target = null;
    this.frames++;
    this.lastPasses = passes;
  }

  /** The context was lost: every GL object is gone. Forget them (no delete); the next `begin` builds new ones. Stages forget theirs. */
  contextLost(): void {
    this.gpu = null; this.vao = null; this.copyProgram = null; this.copyDepthProgram = null; this.queued = null; this.idle = 0;
    // A new context may do what the old one refused (a float target, the multisampled set): both verdicts are forgotten with it.
    this.broken = false; this.hdrBroken = false; this.floatOk = null; this.checked.clear(); this.knownSamples.clear();
    for (const s of this.stages) s.contextLost?.();
  }

  /** Free every GL object (targets, programs, the stages' own) while the registry stays. */
  release(): void {
    this.freeTargets();
    const gl = this.gl;
    if (this.vao) { gl.deleteVertexArray(this.vao); this.vao = null; }
    if (this.queued !== null) { for (const l of this.queued) l.drop(); this.queued = null; this.copyProgram = this.copyDepthProgram = null; } // the links own their programs
    if (this.copyProgram) { gl.deleteProgram(this.copyProgram); this.copyProgram = null; }
    if (this.copyDepthProgram) { gl.deleteProgram(this.copyDepthProgram); this.copyDepthProgram = null; }
    for (const s of this.stages) s.release?.();
    this.idle = 0;
  }

  /** `begin` failed: free what was made, say so once, and stay off until the context is restored (`active()` is false, so the host draws on the canvas). */
  disable(reason: unknown): void {
    if (this.broken) return;
    this.broken = true;
    this.log(`[acgl2] the post scene target could not be made (${reason instanceof Error ? reason.message : String(reason)}): the world draws on the canvas without post stages`);
    try { this.release(); } catch { /* a lost context ignores the deletes */ }
  }

  sceneSamples(): number | null { return this.gpu !== null ? this.gpu.samples : null; }

  dispose(): void { this.release(); this.stages.length = 0; this.seq.clear(); this.enabledStages.length = 0; this.enabledN = 0; }

  info(): PostChainInfo {
    const g = this.gpu;
    return {
      active: this.enabledN > 0 || this.debug !== 'none', format: g ? g.format : null, samples: g ? g.samples : null, width: g ? g.width : 0, height: g ? g.height : 0,
      stages: this.enabledStages.slice(0, this.enabledN).map((s) => s.id), depthTexture: g ? g.depthTexture : false, frames: this.frames, lastPasses: this.lastPasses,
    };
  }

  /** The composite program (plain, or with the depth write), made on first use. */
  private composite(withDepth: boolean): WebGLProgram {
    return withDepth ? (this.copyDepthProgram ??= this.compileComposite(POST_COPY_DEPTH_FRAGMENT, true)) : (this.copyProgram ??= this.compileComposite(POST_COPY_FRAGMENT, false));
  }

  /** Compile a composite program and set its samplers once (the program keeps them): `u_color` is unit 0, `u_depth` unit 1. In queue mode the link is the queued one, read already. */
  private compileComposite(fragment: string, withDepth: boolean): WebGLProgram {
    const gl = this.gl;
    const prog = this.queued !== null ? this.queued[withDepth ? 1 : 0].program! : compilePostProgram(gl, fragment);
    gl.useProgram(prog);
    gl.uniform1i(uniformOf(gl, prog, 'u_color'), 0);
    if (withDepth) gl.uniform1i(uniformOf(gl, prog, 'u_depth'), 1);
    return prog;
  }

  /** The two composite links, plain then depth, while the queue has them. Asks for them on first need. */
  private compositesReady(): boolean {
    const links = deferredLinks(this.gl)!;
    const q = this.queued ??= [queuePostProgram(this.gl, links, 'copy', POST_COPY_FRAGMENT), queuePostProgram(this.gl, links, 'copyDepth', POST_COPY_DEPTH_FRAGMENT)];
    if (q[0].failure !== null || q[1].failure !== null) { this.disable(new Error(q[0].failure ?? q[1].failure ?? 'the composite failed to link')); return false; }
    return q[0].program !== null && q[1].program !== null;
  }

  /** Start every link a frame with the god rays needs, before the frame that draws them (`Acgl2.prepare`, under the portal tunnel). Without the queue they link here, at once. */
  warm(godRays: boolean): void {
    if (!godRays || this.broken) return;
    for (const s of this.stages) if (s.id === GODRAYS_STAGE_ID) { if (s.prepare !== undefined && !s.prepare(this.gl, this.log)) break; }
    if (deferredLinks(this.gl) !== null) { this.compositesReady(); return; }
    this.composite(false); this.composite(true);
  }

  /** No link asked for is still on its way (a failed one counts as done). */
  linksSettled(): boolean {
    const q = this.queued;
    if (q !== null && ((q[0].program === null && q[0].failure === null) || (q[1].program === null && q[1].failure === null))) return false;
    for (let i = 0; i < this.stages.length; i++) if (this.stages[i]!.linking?.() === true) return false; // indexed: a for-of allocates
    return true;
  }

  // ---- targets ------------------------------------------------------------------------------------------------------------------------------------------------------------

  private chooseFormat(): Format {
    if (!this.wantHdr) return 'rgba8';
    // Asked of the context once (a real context answers the same every time); `contextLost` forgets the answer with the context.
    if (this.floatOk === null) this.floatOk = this.gl.getExtension('EXT_color_buffer_float') !== null;
    if (!this.hdrBroken && this.floatOk) return 'rgba16f';
    if (!this.warnedHdr) { this.warnedHdr = true; this.log('[acgl2] a post stage asked for HDR colour and the context cannot render to float (EXT_color_buffer_float): the scene target is RGBA8'); }
    return 'rgba8';
  }

  private buildWithFallback(width: number, height: number, format: Format, depthTexture: boolean): Gpu {
    try {
      return this.gpu = this.build(width, height, format, depthTexture);
    } catch (err) {
      if (format !== 'rgba16f') throw err;
      // The float target was refused by the driver (an incomplete framebuffer): RGBA8, and not again.
      this.freeTargets();
      // A refusal on a LOST context says nothing about the driver: do not give up float for the session over it.
      if (!this.gl.isContextLost()) this.hdrBroken = true;
      this.warnedHdr = true;
      this.log(`[acgl2] the RGBA16F scene target is not usable (${err instanceof Error ? err.message : String(err)}): the scene target is RGBA8`);
      return this.gpu = this.build(width, height, 'rgba8', depthTexture);
    }
  }

  /** The canvas's own sample count, capped by what `internalFormat` and the depth-stencil format can give; 0 = single sample. */
  private sampleCount(colourFormat: number): number {
    const gl = this.gl;
    if (linkInFlight(gl)) return this.knownSamples.get(colourFormat) ?? 0; // asked of the context: not while a link is in flight
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const canvas = gl.getParameter(gl.SAMPLES) as unknown;
    const want = typeof canvas === 'number' ? canvas : 0;
    if (want <= 0) return 0;
    const best = (fmt: number): number => {
      const list = gl.getInternalformatParameter(gl.RENDERBUFFER, fmt, gl.SAMPLES) as ArrayLike<number> | null;
      let b = 0;
      if (list) for (let i = 0; i < list.length; i++) if (list[i] <= want && list[i] > b) b = list[i];
      return b;
    };
    const n = Math.min(best(colourFormat), best(gl.DEPTH24_STENCIL8));
    this.knownSamples.set(colourFormat, n);
    if (n !== want && !this.warnedSamples) { this.warnedSamples = true; this.log(`[acgl2] the canvas has ${want} samples; the post scene target gets ${n} (the most its formats support)`); }
    return n;
  }

  private build(width: number, height: number, format: Format, depthTexture: boolean): Gpu {
    const gl = this.gl;
    const colourFormat = format === 'rgba16f' ? gl.RGBA16F : gl.RGBA8;
    const samples = this.sampleCount(colourFormat);
    const tex = (internal: number): WebGLTexture => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, internal, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    const texA = tex(colourFormat), texB = tex(colourFormat);
    const depthTex = depthTexture ? tex(gl.DEPTH24_STENCIL8) : null;
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fb = (): WebGLFramebuffer => gl.createFramebuffer()!;
    const colourFb = (t: WebGLTexture): WebGLFramebuffer => {
      const f = fb();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      return f;
    };
    const fbA = colourFb(texA), fbB = colourFb(texB);
    let sceneFb: WebGLFramebuffer, resolveFb: WebGLFramebuffer | null = null, msColour: WebGLRenderbuffer | null = null, depthRb: WebGLRenderbuffer | null = null;
    if (samples > 0) {
      msColour = gl.createRenderbuffer()!; depthRb = gl.createRenderbuffer()!;
      gl.bindRenderbuffer(gl.RENDERBUFFER, msColour);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, colourFormat, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH24_STENCIL8, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      sceneFb = fb();
      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, msColour);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depthRb);
      resolveFb = fb();
      gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texA, 0);
      if (depthTex) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
    } else {
      // No multisampling on the canvas: the scene draws into texA itself (no resolve), with its depth in the texture when one is wanted, else a renderbuffer.
      sceneFb = fb();
      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texA, 0);
      if (depthTex) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
      else {
        depthRb = gl.createRenderbuffer()!;
        gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, width, height);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depthRb);
      }
    }
    const g: Gpu = { width, height, format, samples, depthTexture, sceneFb, msColour, depthRb, resolveFb, texA, texB, depthTex, fbA, fbB };
    const linking = linkInFlight(gl); // then this is a rebuild of a format in `checked` (`active`): trusted
    const bad = linking ? null : this.incomplete(g);
    if (!linking && bad === null) this.checked.add(format);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (bad !== null) { this.free(g); throw new Error(`acgl2 post: the ${bad.name} framebuffer is incomplete (0x${bad.status.toString(16)}, ${format}, ${samples} samples, ${width} x ${height})`); }
    return g;
  }

  private incomplete(g: Gpu): { name: string; status: number } | null {
    const gl = this.gl;
    const list: Array<[string, WebGLFramebuffer | null]> = [['scene', g.sceneFb], ['resolve', g.resolveFb], ['stageA', g.fbA], ['stageB', g.fbB]];
    for (const [name, f] of list) {
      if (f === null) continue;
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== FRAMEBUFFER_COMPLETE) return { name, status };
    }
    return null;
  }

  private free(g: Gpu): void {
    const gl = this.gl;
    gl.deleteFramebuffer(g.sceneFb); if (g.resolveFb) gl.deleteFramebuffer(g.resolveFb); gl.deleteFramebuffer(g.fbA); gl.deleteFramebuffer(g.fbB);
    if (g.msColour) gl.deleteRenderbuffer(g.msColour); if (g.depthRb) gl.deleteRenderbuffer(g.depthRb);
    gl.deleteTexture(g.texA); gl.deleteTexture(g.texB); if (g.depthTex) gl.deleteTexture(g.depthTex);
  }

  private freeTargets(): void {
    if (this.gpu !== null) { this.free(this.gpu); this.gpu = null; }
  }
}

/** WebGL2 RASTERIZER_DISCARD (a blit and a clear are skipped while it is on). */
const RASTERIZER_DISCARD = 0x8c89;
