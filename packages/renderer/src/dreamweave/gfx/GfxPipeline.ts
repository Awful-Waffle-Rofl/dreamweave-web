/**
 * Enhanced Graphics - the off-screen frame pipeline (Phase 0 plumbing).
 *
 * With a non-classic preset active, `renderFrame` redirects the world's own draw (one ordinary pass,
 * or the indoor view's several passes: SceneManager hands over whichever closure it would run) into
 * an off-screen scene target, runs the registered effect passes in order, and composites the result
 * to the canvas through one full-screen draw. With no passes registered (Phase 0) the composite is a
 * passthrough. Classic never reaches this file: install.ts removes the frame hook altogether.
 *
 * Scene target: the approved spike's form (gfx-spike EnhancedGraphics.ts, ensureTargets), a
 * depth-stencil DepthTexture and `texture.colorSpace = SRGBColorSpace` with `isXRRenderTarget = true`,
 * with two refinements measured on the GPU (RTX 4080, 0x8602 dungeon, 2026-12-01):
 *  - STORAGE: 8-bit RGBA8 unless an enabled pass declares `hdr`. The canvas is 8-bit and rounds after
 *    every blended layer; a HalfFloat target keeps the extra precision, so where many blended layers
 *    stack (the dungeon floor glow) Classic drawn into HalfFloat came out 1-3/255 off on 0.6-1.3% of
 *    pixels, while the same draw into RGBA8 was bit-exact (max diff 0, twice). `internalFormat` is
 *    pinned to 'RGBA8': an sRGB-tagged 8-bit target would otherwise get SRGB8_ALPHA8 and encode twice.
 *    HalfFloat (the spike's storage) is for passes that need values above 1 (HDR bloom, grade).
 *  - MSAA follows the canvas: 4 samples when the context is antialiased, none when it is not
 *    (contextAntialias() off). Without it, edge pixels differ.
 * three.js honours a target's colour space (and the renderer's tone
 * mapping) only for the canvas or an XR target, so the scene target stores DISPLAY-encoded values,
 * byte for byte what the canvas would receive, and every world program keeps the cache key it has
 * in Classic (setProgram's outputColorSpace check). Several world shaders (fog applied after the
 * encode, the sky layers) are authored against the canvas encoding; with a linear target the sky
 * and fog turn lavender. The composite therefore does NOT encode again: its material includes no
 * colorspace or tonemapping chunk and is not tone mapped.
 *
 * Telemetry (renderer.info): three.js resets info.render at every renderer.render() call, so the
 * post passes and the composite would replace the world's draw calls and triangles with their own
 * (one full-screen triangle). The pipeline snapshots info.render after the world draw, lets the post
 * draws run with autoReset off, then writes the snapshot back: WorldReporter's drawStats and
 * RenderStats.getRendererInfo keep reporting the world draw exactly as in Classic. The post draws'
 * own cost is kept separately in `postStats` (calls and triangles of the last frame).
 *
 * Composite: an exact texel copy (texelFetch at the fragment's own pixel), never a filtered sample,
 * so the copy does not depend on interpolated texture coordinates landing on texel centres. It needs
 * the scene target at exactly the drawing-buffer size, which is why:
 *
 * Resize: the scene target always matches the drawing buffer. A size change reallocates at once:
 * a stale size would also put the indoor view's scissor rectangles (canvas pixels times the pixel
 * ratio) in the wrong place. Dynamic resolution moves the size often, so the previous target is kept
 * as a spare for REALLOC_DEBOUNCE_MS and taken back without a reallocation if the size returns.
 *
 * Composite stages (Wave B seam): registered stages edit the copied colour in the same full-screen draw,
 * each behind its own enable uniform. After them, the light-source restore puts back the SCENE's clipped
 * colour (`tScene`, before any pass) where the scene was brighter than any lit surface can be
 * (DW_SOURCE_RAMP), so flame cores look exactly Classic whatever grade or bloom did. The restore runs
 * only while the scene target is HDR (`dwSourceRestore`); with no stage enabled and an 8-bit target the
 * colour is never touched, so the composite stays an exact copy.
 *
 * MSAA resolves (Wave B, measured 2026-12-01): three resolves a multisampled target into its textures at the end of EVERY
 * renderer.render() call, colour plus depth plus stencil by default (stencil is slow on D3D, three's own note in
 * WebGLTextures.updateMultisampleRenderTarget). The indoor view draws a dungeon in several render() calls (one per cell-pass group), so
 * the full resolve ran several times a frame: about 3 ms of saturated GPU time in the 0x8602 dungeon on an RTX 4080 against 0.56 ms
 * for the whole Classic frame. While the world draws, the scene target resolves colour only; nothing reads its stencil, and its depth
 * is resolved once afterwards, only when a pass will run (AO reads it). The colour resolve is unchanged, so the picture is too.
 *
 * Frame hooks (Wave B seam): `before` runs first in every Enhanced frame (the shader scaffold's uniforms,
 * then the phases' per-frame state), `after` runs in the frame's finally, latest-registered first.
 *
 * Supersampling (prototype, supersample.ts): with a scale above 1 the scene target is `scale` x the drawing buffer
 * (supersampleTargetSize), the world draws into it as usual, and one full-screen draw box-filters its colour down to
 * a target at the drawing-buffer size (`downRT`, same storage). Passes and the composite then see that target as the
 * scene colour and run at the drawing-buffer size (GfxPassContext.width / height); only `sceneTarget` (its depth, for
 * AO) stays at the larger size. The renderer's pixel ratio is not touched, so three still scales `setScissor` and
 * `setViewport` (CSS pixels) by the canvas's pixel ratio: during the world draw both are wrapped to scale by the
 * target's own ratio as well (the indoor view's cell scissors), and put back afterwards. At scale 1 none of this
 * runs and the frame is drawn exactly as before. After a size change the frame draws at 1x until the size has held
 * for SUPERSAMPLE_RESIZE_SETTLE_MS, and an outgoing supersampled target is freed at once (never kept as the spare).
 */
import * as THREE from 'three';
import type { GfxEffects, GfxState } from './contract.js';
import { NULL_ENV, type GfxWorldEnv } from './env.js';
import { DW_SOURCE_RAMP, GFX_ID_PATTERN } from './uniforms.js';
import { downsampleFragment, pipelineSupersampleScale, supersampleTargetSize } from './supersample.js';

/** How long the previous size's scene target is kept for reuse after a resize (ms). */
export const REALLOC_DEBOUNCE_MS = 500;

/**
 * Supersampling waits this long after the drawing buffer last changed size (a window edge being dragged, a dynamic
 * resolution step) before it allocates a supersampled target again; meanwhile the frame draws at 1x. A supersampled
 * target is never kept as a spare: two of them at 2x would be about 950 MiB at 1080p.
 */
export const SUPERSAMPLE_RESIZE_SETTLE_MS = 500;

/** What an effect pass gets each frame. */
export interface GfxPassContext {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  /**
   * The world's own frame: display-encoded colour plus its depth texture. Read-only for passes. Larger than
   * width x height while supersampling (header); its colour then is NOT the pass input, read `input` instead.
   */
  readonly sceneTarget: THREE.WebGLRenderTarget;
  /** The size every pipeline target but a supersampled scene target has this frame (pixels: the drawing buffer). */
  readonly width: number;
  readonly height: number;
  readonly effects: Readonly<GfxEffects>;
  readonly env: GfxWorldEnv;
}

/** What a frame hook gets: the Enhanced frame about to be drawn (or just drawn, in `after`). */
export interface GfxFrameContext {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly effects: Readonly<GfxEffects>;
  readonly env: GfxWorldEnv;
  /** Counts Enhanced frames from 1 (this pipeline's own counter). */
  readonly frame: number;
  /** The supersampling scale this frame draws the world at (1 = none). Screen-size work in the world draw multiplies by it. */
  readonly pixelScale?: number;
}

/** Per-frame work around the world draw. Hooks run in registration order; `after` in reverse. */
export interface GfxFrameHook {
  readonly id: string;
  /** Before the scene target is chosen and the world is drawn (inside the frame's try). */
  before?(ctx: GfxFrameContext): void;
  /** In the frame's finally, whatever threw: undo anything `before` changed on the scene. */
  after?(ctx: GfxFrameContext): void;
}

/**
 * One composite stage: GLSL run inside the composite's single full-screen draw, lowest `order` first
 * (ties by registration order), each only while `enabled`. `body` edits `vec3 c` (the last pass's colour)
 * and may read `vec3 s0` (the scene before any pass), `float wSrc` (the light-source weight, 0 unless the
 * target is HDR) and `vec2 dwUv` (0..1 over the target).
 */
export interface GfxCompositeStage {
  /** GFX_ID_PATTERN; unique among stages. Its enable uniform is `dwStage_<id>`. */
  readonly id: string;
  readonly order: number;
  /** The stage needs a HalfFloat scene target while enabled (see GfxPass.hdr). */
  readonly hdr?: boolean;
  enabled(effects: Readonly<GfxEffects>, env: GfxWorldEnv): boolean;
  /** File-scope GLSL (functions, uniform declarations); names start with `dw`. */
  readonly pars?: string;
  readonly body: string;
  /** Names start with `dw`; unique across stages and the composite's own uniforms. */
  readonly uniforms?: Readonly<Record<string, THREE.IUniform>>;
}

/**
 * One post effect. Passes run between the scene render and the composite, lowest `order` first
 * (ties by registration order). Each enabled pass reads `input` and writes `output`, a pipeline-owned
 * target of the frame's size; the next pass reads what it wrote, and the composite reads the last one.
 */
export interface GfxPass {
  readonly id: string;
  readonly order: number;
  /** Whether the pass runs this frame (usually one effect flag, sometimes world state from `env`). */
  enabled(effects: Readonly<GfxEffects>, env: GfxWorldEnv): boolean;
  /**
   * The pass needs a HalfFloat scene target (it reads or produces values above 1). While no enabled pass
   * does, the scene target is 8-bit, which reproduces Classic exactly (see the header).
   */
  readonly hdr?: boolean;
  render(ctx: GfxPassContext, input: THREE.Texture, output: THREE.WebGLRenderTarget): void;
  /** The pipeline's targets were (re)allocated at this size. */
  resize?(width: number, height: number): void;
  /** Free the pass's own GPU resources (the pipeline is going back to Classic). The pass stays registered. */
  dispose?(): void;
}

/** Draw calls and triangles of the last frame's post draws (passes and composite), kept out of renderer.info. */
export interface GfxPostStats { calls: number; triangles: number }

export interface GfxPipelineOptions {
  scene: () => THREE.Scene;
  camera: () => THREE.Camera;
  state: () => GfxState;
  /** The world env passed to passes, stages and hooks (default NULL_ENV). */
  env?: () => GfxWorldEnv;
  /** Clock (ms); tests inject one. */
  now?: () => number;
  /** The supersampling scale asked for this frame (supersample.ts; default 1, none). The pipeline caps it. */
  supersample?: () => number;
}

const COMPOSITE_VERT = 'void main() { gl_Position = vec4( position.xy, 0.0, 1.0 ); }';

/** The composite's own uniforms; a stage may not reuse these names. */
const COMPOSITE_RESERVED = ['tColor', 'tScene', 'dwSourceRestore', 'dwUv'];
const stageUniform = (id: string): string => `dwStage_${id}`;
const glslFloat = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);

const SCENE_FETCH = 'texelFetch( tScene, ivec2( gl_FragCoord.xy ), 0 ).rgb';
const SOURCE_WEIGHT = `smoothstep( ${glslFloat(DW_SOURCE_RAMP[0])}, ${glslFloat(DW_SOURCE_RAMP[1])}, max( max( s0.r, s0.g ), s0.b ) )`;

/**
 * The composite: an exact copy of the input's texel at this pixel (see the header; no filtering, no
 * encode), then each stage behind its enable uniform, then the light-source restore behind
 * dwSourceRestore. With no stage enabled and dwSourceRestore 0, `c` is never written after the copy.
 * With no stage registered, the scene is fetched only when the restore is on (stages read `s0` and
 * `dwUv`, so with stages they are always set).
 */
export function compositeFragment(stages: readonly GfxCompositeStage[]): string {
  const pars = stages.map((s) => `uniform float ${stageUniform(s.id)};\n${s.pars ?? ''}`).join('\n');
  const bodies = stages.map((s) => `\tif ( ${stageUniform(s.id)} > 0.5 ) {\n${s.body}\n\t}`).join('\n');
  const sceneLines = stages.length
    ? [`\tvec3 s0 = ${SCENE_FETCH};`, '\tvec2 dwUv = gl_FragCoord.xy / vec2( textureSize( tColor, 0 ) );',
      '\tfloat wSrc = 0.0;', `\tif ( dwSourceRestore > 0.5 ) wSrc = ${SOURCE_WEIGHT};`]
    : ['\tvec3 s0 = c;', '\tfloat wSrc = 0.0;',
      `\tif ( dwSourceRestore > 0.5 ) { s0 = ${SCENE_FETCH}; wSrc = ${SOURCE_WEIGHT}; }`];
  return `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tScene;
uniform float dwSourceRestore;
${pars}
out highp vec4 pc_fragColor;
void main() {
	vec3 c = texelFetch( tColor, ivec2( gl_FragCoord.xy ), 0 ).rgb;
${sceneLines.join('\n')}
${bodies}
	if ( wSrc > 0.0 ) c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );
	pc_fragColor = vec4( c, 1.0 );
}`;
}

/** One triangle that covers clip space. */
function fullScreenGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
  return g;
}

/** The canvas's multisampling: 4 when the context is antialiased (three's MSAA target maximum used by the spike), else 0. */
function canvasSamples(renderer: THREE.WebGLRenderer): number {
  const attrs = (renderer as { getContext?: () => WebGL2RenderingContext }).getContext?.()?.getContextAttributes?.();
  return attrs && attrs.antialias === false ? 0 : 4;
}

interface RenderCounts { calls: number; triangles: number; points: number; lines: number; frame: number }

function readCounts(r: RenderCounts): RenderCounts {
  return { calls: r.calls, triangles: r.triangles, points: r.points, lines: r.lines, frame: r.frame };
}

function writeCounts(r: RenderCounts, c: RenderCounts): void {
  r.calls = c.calls; r.triangles = c.triangles; r.points = c.points; r.lines = c.lines; r.frame = c.frame;
}

/** The renderer's CSS-pixel rectangle setters (absent on test fakes). */
interface RectRenderer {
  setScissor?: (x: number | THREE.Vector4, y?: number, w?: number, h?: number) => void;
  setViewport?: (x: number | THREE.Vector4, y?: number, w?: number, h?: number) => void;
  getScissor?: (v: THREE.Vector4) => THREE.Vector4;
  getViewport?: (v: THREE.Vector4) => THREE.Vector4;
}

/**
 * While the world draws into a supersampled target: setScissor / setViewport scale their CSS rectangle by the
 * target's ratio to the drawing buffer as well. Returns the undo (the original methods and rectangles back).
 */
function scaleRectSetters(renderer: THREE.WebGLRenderer, sx: number, sy: number): () => void {
  const r = renderer as unknown as RectRenderer;
  const os = r.setScissor, ov = r.setViewport;
  if (typeof os !== 'function' || typeof ov !== 'function' || typeof r.getScissor !== 'function' || typeof r.getViewport !== 'function') return () => {};
  const savedScissor = r.getScissor(new THREE.Vector4()).clone();
  const savedViewport = r.getViewport(new THREE.Vector4()).clone();
  const wrap = (orig: NonNullable<RectRenderer['setScissor']>) => (x: number | THREE.Vector4, y?: number, w?: number, h?: number): void => {
    const v = typeof x === 'number' ? new THREE.Vector4(x, y ?? 0, w ?? 0, h ?? 0) : x;
    orig.call(renderer, v.x * sx, v.y * sy, v.z * sx, v.w * sy);
  };
  r.setScissor = wrap(os);
  r.setViewport = wrap(ov);
  return () => {
    r.setScissor = os;
    r.setViewport = ov;
    os.call(renderer, savedScissor);
    ov.call(renderer, savedViewport);
  };
}

export class GfxPipeline {
  private readonly passes: GfxPass[] = [];
  private registered = 0;
  private readonly passSeq = new WeakMap<GfxPass, number>();
  private readonly hooks: GfxFrameHook[] = [];
  private readonly stages: GfxCompositeStage[] = [];
  private readonly stageSeq = new WeakMap<GfxCompositeStage, number>();
  /** The composite material no longer matches the registered stages. */
  private compositeStale = false;
  private frameNo = 0;
  private readonly getScene: () => THREE.Scene;
  private readonly getCamera: () => THREE.Camera;
  private readonly getState: () => GfxState;
  private readonly getEnv: () => GfxWorldEnv;
  private readonly now: () => number;
  private readonly getSupersample: () => number;

  /** The supersampled scene colour box-filtered to the drawing-buffer size (only while supersampling). */
  private downRT: THREE.WebGLRenderTarget | null = null;
  private downQuad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  /** The drawing-buffer size of the current scene target (equal to its size unless supersampling). */
  private outW = 0;
  private outH = 0;
  private lastScale = 1;
  /** The last frame's drawing buffer, context MSAA and maximum texture size (drawnScaleFor). */
  private frameOut: { w: number; h: number; aa: boolean; maxDim: number } | null = null;
  private sizeChangedAt = -Infinity;

  private sceneRT: THREE.WebGLRenderTarget | null = null;
  /** Ping-pong outputs for the passes, allocated only once a pass runs. */
  private passRT: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] | null = null;
  private quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  /** Rendered once after the world draw only for three's resolve of the multisampled scene target (depth for the passes). */
  private readonly resolveOnly = new THREE.Group();
  private readonly size = new THREE.Vector2();
  /** The previous size's scene target, kept for reuse until `until`. */
  private spare: { rt: THREE.WebGLRenderTarget; until: number } | null = null;
  private readonly active: GfxPass[] = [];

  /** The last frame's post draws (not in renderer.info). */
  readonly postStats: GfxPostStats = { calls: 0, triangles: 0 };

  constructor(opts: GfxPipelineOptions) {
    this.getScene = opts.scene;
    this.getCamera = opts.camera;
    this.getState = opts.state;
    this.getEnv = opts.env ?? (() => NULL_ENV);
    this.now = opts.now ?? (() => performance.now());
    this.getSupersample = opts.supersample ?? (() => 1);
  }

  /** The supersampling scale the last frame drew at (1 = none). */
  get supersampleScale(): number { return this.lastScale; }

  /**
   * The scale this pipeline would draw for `asked` on the last frame's buffer (its caps, not the resize settle);
   * `asked` itself before any frame. The supersampling store sheds and labels by this (supersample.ts setCap).
   */
  drawnScaleFor(asked: number): number {
    const f = this.frameOut;
    return f ? pipelineSupersampleScale(asked, f.aa, f.w, f.h, undefined, f.maxDim) : asked;
  }

  /** Register an effect pass. Returns its removal. */
  addPass(pass: GfxPass): () => void {
    if (this.passes.includes(pass)) return () => this.removePass(pass);
    this.passSeq.set(pass, this.registered++);
    this.passes.push(pass);
    this.passes.sort((a, b) => a.order - b.order || this.passSeq.get(a)! - this.passSeq.get(b)!);
    if (this.sceneRT && this.outW > 0 && this.outH > 0) pass.resize?.(this.outW, this.outH);
    return () => this.removePass(pass);
  }

  private removePass(pass: GfxPass): void {
    const i = this.passes.indexOf(pass);
    if (i < 0) return;
    this.passes.splice(i, 1);
    pass.dispose?.();
  }

  /** The registered passes in run order (tests, debug). */
  get passIds(): string[] { return this.passes.map((p) => p.id); }

  /** Register a frame hook (run order = registration order). Returns its removal. */
  addFrameHook(hook: GfxFrameHook): () => void {
    if (this.hooks.some((h) => h.id === hook.id)) throw new Error(`GfxPipeline: duplicate frame hook id '${hook.id}'`);
    this.hooks.push(hook);
    return () => { const i = this.hooks.indexOf(hook); if (i >= 0) this.hooks.splice(i, 1); };
  }

  /** Hook ids whose `before` already threw (logged once each). */
  private readonly hookErrorsLogged = new Set<string>();

  private reportHookError(id: string, where: string, err: unknown): void {
    if (this.hookErrorsLogged.has(id)) return;
    this.hookErrorsLogged.add(id);
    console.error(`[gfx] frame hook '${id}' ${where} failed`, err);
  }

  /** The registered frame hooks in run order (tests, debug). */
  get frameHookIds(): string[] { return this.hooks.map((h) => h.id); }

  /**
   * Register a composite stage. Throws on a bad or duplicate id, or a uniform name that does not start
   * with `dw` or is already taken. The composite recompiles once, on the next frame. Returns its removal.
   */
  addCompositeStage(stage: GfxCompositeStage): () => void {
    if (!GFX_ID_PATTERN.test(stage.id)) throw new Error(`GfxPipeline: bad composite stage id '${stage.id}'`);
    if (this.stages.some((s) => s.id === stage.id)) throw new Error(`GfxPipeline: duplicate composite stage id '${stage.id}'`);
    const taken = new Set(COMPOSITE_RESERVED);
    for (const s of this.stages) {
      taken.add(stageUniform(s.id));
      for (const n of Object.keys(s.uniforms ?? {})) taken.add(n);
    }
    taken.add(stageUniform(stage.id));
    for (const n of Object.keys(stage.uniforms ?? {})) {
      if (!n.startsWith('dw')) throw new Error(`GfxPipeline: composite stage '${stage.id}' uniform '${n}' must start with 'dw'`);
      if (taken.has(n)) throw new Error(`GfxPipeline: composite stage '${stage.id}' uniform '${n}' is already taken`);
    }
    this.stageSeq.set(stage, this.registered++);
    this.stages.push(stage);
    this.stages.sort((a, b) => a.order - b.order || this.stageSeq.get(a)! - this.stageSeq.get(b)!);
    this.compositeStale = true;
    return () => {
      const i = this.stages.indexOf(stage);
      if (i < 0) return;
      this.stages.splice(i, 1);
      this.compositeStale = true;
    };
  }

  /** The registered composite stages in run order (tests, debug). */
  get stageIds(): string[] { return this.stages.map((s) => s.id); }

  /** Whether any GPU target is allocated. */
  get allocated(): boolean { return this.sceneRT !== null || this.passRT !== null || this.quad !== null || this.downRT !== null || this.downQuad !== null; }

  /** The scene target's size, or null when none is allocated. */
  get targetSize(): { width: number; height: number } | null {
    return this.sceneRT ? { width: this.sceneRT.width, height: this.sceneRT.height } : null;
  }

  /**
   * One Enhanced frame: `draw` is the world's own render (one pass or the indoor view's passes),
   * redirected into the scene target, then the passes, then the composite to whatever target was
   * current (the canvas). The renderer's target, autoClear, toneMapping and info.autoReset are
   * restored whatever throws.
   */
  renderFrame(renderer: THREE.WebGLRenderer, draw: () => void): void {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevToneMapping = renderer.toneMapping;
    const info = renderer.info;
    const prevAutoReset = info.autoReset;
    let world: RenderCounts | null = null;
    const effects = this.getState().effects;
    const env = this.getEnv();
    renderer.getDrawingBufferSize(this.size);
    const outW = Math.max(1, Math.floor(this.size.x)), outH = Math.max(1, Math.floor(this.size.y));
    let asked = 1;
    try { asked = this.getSupersample(); } catch { asked = 1; }
    const maxDim = (renderer as { capabilities?: { maxTextureSize?: number } }).capabilities?.maxTextureSize ?? Infinity;
    const aa = canvasSamples(renderer) > 0;
    const t = this.now();
    const prevOut = this.frameOut;
    if (prevOut && (prevOut.w !== outW || prevOut.h !== outH)) this.sizeChangedAt = t;
    this.frameOut = { w: outW, h: outH, aa, maxDim };
    const settling = t - this.sizeChangedAt < SUPERSAMPLE_RESIZE_SETTLE_MS;
    const scale = settling ? 1 : pipelineSupersampleScale(asked, aa, outW, outH, undefined, maxDim);
    this.lastScale = scale;
    const frameCtx: GfxFrameContext = {
      renderer, scene: this.getScene(), camera: this.getCamera(), effects, env, frame: ++this.frameNo, pixelScale: scale,
    };
    let undoRects: (() => void) | null = null;
    const hooks = this.hooks.slice();
    let entered = 0;
    try {
      // A throwing `before` must not blank the world: it is logged (once per hook id), the remaining
      // hooks are skipped this frame, and the frame still draws and composites.
      for (const h of hooks) {
        entered++;
        try { h.before?.(frameCtx); } catch (err) { this.reportHookError(h.id, 'before', err); break; }
      }
      const active = this.active;
      active.length = 0;
      let hdr = false;
      for (const p of this.passes) if (p.enabled(effects, env)) { active.push(p); if (p.hdr) hdr = true; }
      const quad = this.ensureQuad();
      const u = quad.material.uniforms;
      for (const s of this.stages) {
        const on = s.enabled(effects, env);
        u[stageUniform(s.id)].value = on ? 1 : 0;
        if (on && s.hdr) hdr = true;
      }
      const sceneRT = this.ensureTargets(renderer, hdr, outW, outH, scale);
      const scaled = sceneRT.width !== outW || sceneRT.height !== outH;
      renderer.setRenderTarget(sceneRT);
      renderer.clear(true, true, true);
      // Colour-only resolves while the world draws (see the header, "MSAA resolves"): three resolves after EVERY render() call.
      sceneRT.resolveDepthBuffer = false;
      sceneRT.resolveStencilBuffer = false;
      if (scaled) undoRects = scaleRectSetters(renderer, sceneRT.width / outW, sceneRT.height / outH);
      try { draw(); } finally { undoRects?.(); undoRects = null; }
      world = readCounts(info.render);
      info.autoReset = false;
      // Passes may read the scene depth (AO): resolve it once, now, through an empty render (no clear, nothing drawn).
      if (active.length && sceneRT.samples > 0) {
        sceneRT.resolveDepthBuffer = true;
        renderer.setRenderTarget(sceneRT);
        renderer.autoClear = false;
        renderer.render(this.resolveOnly, this.quadCamera);
      }
      renderer.autoClear = true;

      // Supersampling: box-filter the scene colour down to the drawing-buffer size; everything after runs there.
      let sceneColor: THREE.Texture = sceneRT.texture;
      if (scaled) {
        const down = this.ensureDownTarget(outW, outH, sceneRT.texture.type);
        const dq = this.ensureDownQuad();
        dq.material.uniforms.dwSsSrc.value = sceneRT.texture;
        dq.material.uniforms.dwSsDst.value.set(outW, outH);
        renderer.setRenderTarget(down);
        renderer.render(dq, this.quadCamera);
        sceneColor = down.texture;
      } else if (this.downRT) {
        this.downRT.dispose();
        this.downRT = null;
      }

      let input: THREE.Texture = sceneColor;
      if (active.length) {
        const ctx: GfxPassContext = {
          renderer, scene: frameCtx.scene, camera: frameCtx.camera, sceneTarget: sceneRT,
          width: outW, height: outH, effects, env,
        };
        const pp = this.ensurePassTargets(outW, outH);
        for (let i = 0; i < active.length; i++) {
          const out = pp[i & 1];
          active[i].render(ctx, input, out);
          input = out.texture;
        }
      }

      u.tColor.value = input;
      u.tScene.value = sceneColor;
      // The light-source restore only means something where the scene can exceed 1 (see the header).
      u.dwSourceRestore.value = sceneRT.texture.type === THREE.HalfFloatType ? 1 : 0;
      renderer.setRenderTarget(prevTarget);
      renderer.render(quad, this.quadCamera);
    } finally {
      try {
        // Only hooks whose `before` was entered, latest first; every one runs, the first error is rethrown.
        let first: { err: unknown } | null = null;
        for (let i = entered - 1; i >= 0; i--) {
          try { hooks[i].after?.(frameCtx); } catch (err) { first ??= { err }; }
        }
        if (first) throw first.err;
      } finally {
        if (world) {
          this.postStats.calls = info.render.calls - world.calls;
          this.postStats.triangles = info.render.triangles - world.triangles;
          writeCounts(info.render, world);
        }
        info.autoReset = prevAutoReset;
        renderer.toneMapping = prevToneMapping;
        renderer.autoClear = prevAutoClear;
        renderer.setRenderTarget(prevTarget);
      }
    }
  }

  /**
   * The scene target at exactly this frame's drawing-buffer size (times the supersampling scale) and storage (the
   * previous one kept as a spare). Passes are told the drawing-buffer size (`outW` x `outH`).
   */
  private ensureTargets(renderer: THREE.WebGLRenderer, hdr: boolean, outW: number, outH: number, scale: number): THREE.WebGLRenderTarget {
    const { width: w, height: h } = supersampleTargetSize(outW, outH, scale);
    const type = hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const fits = (rt: THREE.WebGLRenderTarget) => rt.width === w && rt.height === h && rt.texture.type === type;
    const cur = this.sceneRT;
    const now = this.now();
    /** The current target is supersampled (larger than the buffer it was drawn for). */
    const curSupersampled = cur !== null && (cur.width !== this.outW || cur.height !== this.outH);
    if (cur && fits(cur) && this.outW === outW && this.outH === outH) {
      if (this.spare && now >= this.spare.until) { this.spare.rt.dispose(); this.spare = null; }
      return cur;
    }
    this.outW = outW;
    this.outH = outH;
    if (cur && fits(cur)) {
      for (const p of this.passes) p.resize?.(outW, outH);
      return cur;
    }
    const spare = this.spare;
    this.spare = null;
    if (cur) {
      // A supersampled target is freed at once (header), never kept beside the new one.
      if (curSupersampled) cur.dispose();
      else this.spare = { rt: cur, until: now + REALLOC_DEBOUNCE_MS };
    }
    if (spare && fits(spare.rt)) {
      this.sceneRT = spare.rt;
      for (const p of this.passes) p.resize?.(outW, outH);
      return spare.rt;
    }
    spare?.rt.dispose();
    const depth = new THREE.DepthTexture(w, h, THREE.UnsignedInt248Type);
    depth.format = THREE.DepthStencilFormat;
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type, samples: canvasSamples(renderer), depthBuffer: true, stencilBuffer: true, depthTexture: depth,
    });
    // Display-encoded storage, like the canvas (see the header): sky and fog depend on it.
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    if (!hdr) rt.texture.internalFormat = 'RGBA8';
    (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    this.sceneRT = rt;
    for (const p of this.passes) p.resize?.(outW, outH);
    return rt;
  }

  /** The downsample's output: drawing-buffer size, the scene target's storage, no MSAA, no depth. */
  private ensureDownTarget(w: number, h: number, type: THREE.TextureDataType): THREE.WebGLRenderTarget {
    const cur = this.downRT;
    if (cur && cur.width === w && cur.height === h && cur.texture.type === type) return cur;
    cur?.dispose();
    const rt = new THREE.WebGLRenderTarget(w, h, { type, depthBuffer: false, stencilBuffer: false });
    // Same display-encoded storage as the scene target (header): the composite and passes read it the same way.
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    if (type !== THREE.HalfFloatType) rt.texture.internalFormat = 'RGBA8';
    (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    this.downRT = rt;
    return rt;
  }

  private ensureDownQuad(): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
    if (!this.downQuad) {
      const material = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: COMPOSITE_VERT, fragmentShader: downsampleFragment(),
        uniforms: { dwSsSrc: { value: null }, dwSsDst: { value: new THREE.Vector2(1, 1) } },
        depthTest: false, depthWrite: false,
      });
      material.toneMapped = false;
      this.downQuad = new THREE.Mesh(fullScreenGeometry(), material);
      this.downQuad.frustumCulled = false;
    }
    return this.downQuad;
  }

  private ensurePassTargets(w: number, h: number): [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] {
    const pp = this.passRT;
    if (pp && pp[0].width === w && pp[0].height === h) return pp;
    pp?.[0].dispose(); pp?.[1].dispose();
    const make = () => new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
    this.passRT = [make(), make()];
    return this.passRT;
  }

  private ensureQuad(): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
    if (this.quad && this.compositeStale) {
      this.quad.geometry.dispose();
      this.quad.material.dispose();
      this.quad = null;
    }
    if (!this.quad) {
      const uniforms: Record<string, THREE.IUniform> = {
        tColor: { value: null }, tScene: { value: null }, dwSourceRestore: { value: 0 },
      };
      for (const s of this.stages) {
        uniforms[stageUniform(s.id)] = { value: 0 };
        Object.assign(uniforms, s.uniforms);
      }
      const material = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: COMPOSITE_VERT, fragmentShader: compositeFragment(this.stages), uniforms,
        depthTest: false, depthWrite: false,
      });
      material.toneMapped = false;
      this.quad = new THREE.Mesh(fullScreenGeometry(), material);
      this.quad.frustumCulled = false;
      this.compositeStale = false;
    }
    return this.quad;
  }

  private freeTargets(): void {
    this.sceneRT?.dispose();
    this.sceneRT = null;
    this.spare?.rt.dispose();
    this.spare = null;
    if (this.passRT) { this.passRT[0].dispose(); this.passRT[1].dispose(); }
    this.passRT = null;
    this.downRT?.dispose();
    this.downRT = null;
    this.outW = 0;
    this.outH = 0;
  }

  /** Free every GPU resource (back to Classic). Passes stay registered and free their own. */
  dispose(): void {
    this.freeTargets();
    if (this.quad) { this.quad.geometry.dispose(); this.quad.material.dispose(); }
    this.quad = null;
    if (this.downQuad) { this.downQuad.geometry.dispose(); this.downQuad.material.dispose(); }
    this.downQuad = null;
    for (const p of this.passes) p.dispose?.();
    this.postStats.calls = 0;
    this.postStats.triangles = 0;
  }
}
