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
import type { PostAddend, PostStage, PostStageContext } from './PostStage.js';
import { POST_COPY_DEPTH_FRAGMENT, POST_COPY_FRAGMENT, compilePostProgram } from './shaders.js';
import { createIdentityStage } from './IdentityStage.js';

/** Frames with no enabled stage before the chain frees its targets (about 2 s at 60 fps). */
export const POST_IDLE_FRAMES = 120;

/**
 * The diagnostics switch (not a look): `target` runs the chain with no stage (the offscreen target, the resolve and the composite alone: the fixed cost every stage pays), `identity` adds the
 * built-in identity stage (one more fullscreen copy). Tests and the live cost measurement use them; the host sets it from a debug knob and no player ever sees it.
 */
export type PostDebugMode = 'none' | 'target' | 'identity';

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
  /**
   * Make the scene target ready for `width` x `height` and return its framebuffer (bound by the caller, which clears it). `keepDepth`: `end()` will write the scene depth into the default
   * framebuffer for the markers drawn after it. May throw (an incomplete framebuffer): the frame fails like any other pass.
   */
  begin(width: number, height: number, keepDepth: boolean): WebGLFramebuffer;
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
  /** The scene is kept in a third colour target this frame so a stage can read it after another stage ran (a bloom before the grade, and either three stages or the markers' depth copy). */
  sceneKept: boolean;
  /** The first enabled stage left its last pass to the second (the bloom's composite is inside the grade). */
  fused: boolean;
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

/** The third colour target (see `wantScene`). */
interface Extra { tex: WebGLTexture; fb: WebGLFramebuffer; width: number; height: number; format: Format }

const FRAMEBUFFER_COMPLETE = 0x8cd5;

export class PostChain implements PostFrameApi {
  /** The diagnostics switch; the host copies a debug knob into it every frame. */
  debug: PostDebugMode = 'none';
  /**
   * The colour grade (E3) is on this frame: the host copies the `grade` effect into it every frame, before `active()` (dreamweave/acgl2/install.ts). The `Acgl2` instance registers the built-in
   * grade stage (GradeStage.ts) with `enabled: () => post.grade`; a bare `PostChain` has no such stage and ignores the flag.
   */
  grade = false;
  /**
   * The bloom (E1) is on this frame: the host copies the `bloom` effect (off in a sealed interior) into it every frame, before `active()`. The `Acgl2` instance registers the built-in
   * bloom stage (BloomStage.ts) with `enabled: () => post.bloom`; a bare `PostChain` has no such stage and ignores the flag.
   */
  bloom = false;
  private readonly stages: PostStage[] = [];
  private readonly seq = new Map<PostStage, number>();
  private nextSeq = 0;
  /** The enabled stages of the last `active()`: the first `enabledN` slots. A count, not `length = 0` + `push`: setting the length to 0 drops the array's backing store and the next push allocates a new one every frame. */
  private readonly enabledStages: PostStage[] = [];
  private enabledN = 0;
  private wantHdr = false;
  private wantDepth = false;
  /** An enabled stage after the first reads the scene (`needsScene`). */
  private wantScene = false;
  /**
   * The resolved world must survive in a third target THIS frame: a stage reads it and the two-texture ping-pong would write it first. That is so when three or more stages run, or when the
   * last stage is not drawn straight onto the canvas (the markers want the scene depth carried, `keepDepth`, so the copy runs and the last stage writes a texture). With two stages and a
   * `direct` last one the scene texture is never written (stage 0 writes B, stage 1 writes the canvas), so no third target is made. Set in `begin()`, read in `end()` and `info()`.
   */
  private keepScene = false;
  /**
   * The first enabled stage `fuses` and the second `acceptsAddend` (the bloom and the grade): the first renders its mips and writes no picture, the second adds them to the scene as it grades.
   * The scene is then the second stage's own input, so no stage reads it from elsewhere and no third target is needed. Set in `active()`.
   */
  private fused = false;
  /** The third colour target, made while `keepScene` and freed after `idleFrames` frames without it. */
  private extra: Extra | null = null;
  private extraIdle = 0;
  private keepDepth = false;
  private gpu: Gpu | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private copyProgram: WebGLProgram | null = null;
  private copyDepthProgram: WebGLProgram | null = null;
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
    this.ctx = { gl, width: 0, height: 0, color: null as unknown as WebGLTexture, scene: null as unknown as WebGLTexture, output: null, depth: null, hdr: false, fuse: false, addend: { count: 0, textures: [null as unknown as WebGLTexture, null as unknown as WebGLTexture, null as unknown as WebGLTexture, null as unknown as WebGLTexture], weights: new Float32Array(4) }, drawFullscreen: () => { gl.drawArrays(gl.TRIANGLES, 0, 3); } };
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

  /** The registered stage ids in run order (enabled or not). */
  stageIds(): string[] { return this.stages.map((s) => s.id); }

  active(): boolean {
    const en = this.enabledStages;
    let n = 0;
    const prevN = this.enabledN;
    if (this.broken) { for (let i = 0; i < prevN; i++) en[i] = null as unknown as PostStage; this.enabledN = 0; return false; }
    let hdr = false, depth = false, scene = false, fused = false;
    for (let i = 0; i < this.stages.length; i++) {
      const s = this.stages[i];
      if (!s.enabled()) continue;
      if (n === 1) fused = en[0].fuses === true && s.acceptsAddend === true;
      if (s.needsScene === true && n > 0 && !(n === 1 && fused)) scene = true; // a first stage's input IS the scene; so is a fused second stage's
      if (n < en.length) en[n] = s; else en.push(s);
      n++;
      if (s.hdr === true) hdr = true;
      if (s.needsDepth === true) depth = true;
    }
    for (let i = n; i < prevN; i++) en[i] = null as unknown as PostStage; // do not keep a disabled or removed stage alive in a slot past the count
    this.enabledN = n;
    const on = n > 0 || this.debug === 'target' || this.debug === 'identity';
    this.wantHdr = on && hdr;
    this.wantDepth = on && depth;
    this.wantScene = on && scene;
    this.fused = on && fused;
    this.keepScene = false; // `begin()` decides it (it knows `keepDepth`)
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
    const last = this.enabledN > 0 ? this.enabledStages[this.enabledN - 1] : null;
    this.keepScene = this.wantScene && (this.enabledN > 2 || !(last !== null && last.direct === true && !(keepDepth && g.depthTex !== null)));
    if (this.keepScene) { this.extraIdle = 0; this.ensureExtra(g); }
    else if (this.extra !== null && ++this.extraIdle >= this.idleFrames) this.freeExtra(); // a marker flipping on and off keeps its third target for the grace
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
    if (g.samples > 0) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, g.sceneFb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, g.resolveFb);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT | (g.depthTex !== null ? gl.DEPTH_BUFFER_BIT : 0), gl.NEAREST);
    }
    this.vao ??= gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    const c = this.ctx;
    c.width = w; c.height = h; c.hdr = g.format === 'rgba16f';
    c.depth = this.wantDepth ? g.depthTex : null;
    let cur = g.texA, nextIsB = true, passes = 0;
    const en = this.enabledStages, nEn = this.enabledN;
    // The ping-pong pair is B then A, or B then the extra target while a stage reads the scene (texA, which holds it, is then never written after the resolve).
    const keep = this.keepScene && this.extra !== null;
    const ex = this.extra;
    c.scene = g.texA;
    c.addend.count = 0;
    // A final stage that declared `direct` writes onto the default framebuffer itself and the composite copy is skipped, unless the markers need the scene depth carried onto the canvas.
    const withDepth = this.keepDepth && g.depthTex !== null;
    const direct = nEn > 0 && en[nEn - 1].direct === true && !withDepth;
    for (let i = 0; i < nEn; i++) {
      const out = direct && i === nEn - 1 ? null : nextIsB ? g.fbB : keep ? ex!.fb : g.fbA;
      c.output = out;
      gl.bindFramebuffer(gl.FRAMEBUFFER, out);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.colorMask(true, true, true, true); // a stage may leave its own state behind
      c.color = cur;
      c.fuse = this.fused && i === 0;
      en[i].render(c);
      passes++;
      if (c.fuse) continue; // the stage wrote no picture: the next stage reads the same `cur` and the same output target
      cur = nextIsB ? g.texB : keep ? ex!.tex : g.texA;
      nextIsB = !nextIsB;
    }
    // The final composite onto the default framebuffer: an exact copy (texelFetch), with the scene depth written for the markers when asked. Skipped when a direct stage already drew there.
    if (!direct) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.SCISSOR_TEST); gl.disable(gl.BLEND); gl.colorMask(true, true, true, true);
      gl.useProgram(withDepth ? (this.copyDepthProgram ??= this.compileComposite(POST_COPY_DEPTH_FRAGMENT, true)) : (this.copyProgram ??= this.compileComposite(POST_COPY_FRAGMENT, false)));
      gl.bindTexture(gl.TEXTURE_2D, cur);
      if (withDepth) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, g.depthTex);
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.ALWAYS); gl.depthMask(true); // a depth write needs the test enabled; ALWAYS makes it a plain store
      } else {
        gl.disable(gl.DEPTH_TEST);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      passes++;
    }
    // Leave nothing of ours bound (the host re-binds what it needs after `invalidateGlState`).
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (withDepth) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, null); gl.depthFunc(gl.LESS); }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    c.color = null as unknown as WebGLTexture; c.scene = null as unknown as WebGLTexture; c.output = null; c.depth = null; c.fuse = false; c.addend.count = 0;
    this.frames++;
    this.lastPasses = passes;
  }

  /** The context was lost: every GL object is gone. Forget them (no delete); the next `begin` builds new ones. Stages forget theirs. */
  contextLost(): void {
    this.gpu = null; this.extra = null; this.extraIdle = 0; this.vao = null; this.copyProgram = null; this.copyDepthProgram = null; this.idle = 0;
    // A new context may do what the old one refused (a float target, the multisampled set): both verdicts are forgotten with it.
    this.broken = false; this.hdrBroken = false; this.floatOk = null;
    for (const s of this.stages) s.contextLost?.();
  }

  /** Free every GL object (targets, programs, the stages' own) while the registry stays. */
  release(): void {
    this.freeTargets();
    const gl = this.gl;
    if (this.vao) { gl.deleteVertexArray(this.vao); this.vao = null; }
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

  dispose(): void { this.release(); this.stages.length = 0; this.seq.clear(); this.enabledStages.length = 0; this.enabledN = 0; }

  info(): PostChainInfo {
    const g = this.gpu;
    return {
      active: this.enabledN > 0 || this.debug !== 'none', format: g ? g.format : null, samples: g ? g.samples : null, width: g ? g.width : 0, height: g ? g.height : 0,
      stages: this.enabledStages.slice(0, this.enabledN).map((s) => s.id), depthTexture: g ? g.depthTexture : false, sceneKept: this.keepScene, fused: this.fused, frames: this.frames, lastPasses: this.lastPasses,
    };
  }

  /** Compile a composite program and set its samplers once (the program keeps them): `u_color` is unit 0, `u_depth` unit 1. */
  private compileComposite(fragment: string, withDepth: boolean): WebGLProgram {
    const gl = this.gl;
    const prog = compilePostProgram(gl, fragment);
    gl.useProgram(prog);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_color'), 0);
    if (withDepth) gl.uniform1i(gl.getUniformLocation(prog, 'u_depth'), 1);
    return prog;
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
    const bad = this.incomplete(g);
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
    this.freeExtra();
  }

  private freeExtra(): void {
    const x = this.extra;
    if (x === null) return;
    this.gl.deleteFramebuffer(x.fb); this.gl.deleteTexture(x.tex);
    this.extra = null; this.extraIdle = 0;
  }

  /** Make (or remake after a resize or a format change) the third colour target a scene-reading stage needs. Throws on an incomplete framebuffer, like `build`. */
  private ensureExtra(g: Gpu): void {
    const x = this.extra;
    if (x !== null && x.width === g.width && x.height === g.height && x.format === g.format) return;
    this.freeExtra();
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, g.format === 'rgba16f' ? gl.RGBA16F : gl.RGBA8, g.width, g.height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fb); gl.deleteTexture(tex);
      throw new Error(`acgl2 post: the scene-keeping framebuffer is incomplete (0x${status.toString(16)}, ${g.format}, ${g.width} x ${g.height})`);
    }
    this.extra = { tex, fb, width: g.width, height: g.height, format: g.format };
  }
}

/** WebGL2 RASTERIZER_DISCARD (a blit and a clear are skipped while it is on). */
const RASTERIZER_DISCARD = 0x8c89;
