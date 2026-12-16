/**
 * The post-processing stage API (F1). A stage is a fullscreen step the host's frame runs on the finished world picture: it reads one colour texture (and the scene depth
 * when it asks) and writes the framebuffer it is handed. The chain (PostChain.ts) owns the targets, the order and the final composite; a stage owns its program and uniforms.
 * Three-free and host-free: a stage sees the GL context and the textures, nothing else.
 */

/**
 * What a stage's `render` is handed. One object, reused every frame: neither the chain nor this object allocates per frame (pinned by tests/verify-acgl2-post-chain.ts). A stage keeps that promise by
 * looking its uniform locations up ONCE when its program links and setting constant uniforms then (`gl.getUniformLocation` returns a new object on every call).
 */
export interface PostStageContext {
  readonly gl: WebGL2RenderingContext;
  /** The drawing buffer's size in pixels; the output framebuffer is exactly this size and the viewport is already set to it. */
  readonly width: number;
  readonly height: number;
  /** The picture so far: the resolved world for the first stage, the previous stage's output after it. Sample it with `texelFetch` or a clamped, NEAREST / LINEAR sampler (it is NEAREST). */
  readonly color: WebGLTexture;
  /**
   * The resolved world BEFORE any stage ran (the same texture as `color` for the first stage). It is only guaranteed intact for a stage that declares `needsScene`: the chain then
   * keeps it out of its ping-pong pair for the frame. The grade reads it for its light-source restore (a flame core shows the scene's clipped colour, not the bloomed one).
   */
  readonly scene: WebGLTexture;
  /** The framebuffer this stage writes: one of the chain's own targets, or null (the default framebuffer) for a `direct` last stage. A stage that binds its own targets rebinds this before its last pass. */
  readonly output: WebGLFramebuffer | null;
  /** The resolved scene depth (DEPTH24_STENCIL8, NEAREST, sampled as `sampler2D` it reads depth in .r), or null unless an enabled stage declared `needsDepth`. */
  readonly depth: WebGLTexture | null;
  /** True when the colour textures are RGBA16F (an enabled stage declared `hdr` and the context can render to float), false for RGBA8. */
  readonly hdr: boolean;
  /** True when this stage (a `fuses` stage) must NOT write a picture: it fills `addend` and the next stage adds it. */
  readonly fuse: boolean;
  /** What the previous (fusing) stage left for this stage; `count` is 0 when there is nothing to add. Chain-owned, refilled in place. */
  readonly addend: PostAddend;
  /**
   * Draw one fullscreen triangle with the program the stage made current (`gl.useProgram`). The chain has set the state a fullscreen pass wants (no blend, depth, cull, scissor, stencil;
   * colour mask on; texture unit 0 active); the vertex shader of `compilePostProgram` positions it and gives `v_uv`.
   */
  drawFullscreen(): void;
}

/**
 * A sum a stage hands to the NEXT stage instead of writing a picture (the bloom to the grade). The next stage adds `sum(weights[i] * texture(textures[i], v_uv).rgb)` to its own input, so the
 * bloom's full-resolution composite pass, and the picture it would write and the grade would read back, never exist. One object owned by the chain, refilled in place every frame (no allocation).
 */
export interface PostAddend {
  /** How many entries of `textures` and `weights` are valid (0 = none this frame). */
  count: number;
  /** LINEAR-filtered, CLAMP textures, at any resolution (sampled with the fullscreen `v_uv`). */
  readonly textures: WebGLTexture[];
  readonly weights: Float32Array;
}

export interface PostStage {
  /** A name for the diagnostics and the registry (unique per chain). */
  readonly id: string;
  /** Run order, ascending; equal orders keep registration order. Default 0. */
  readonly order?: number;
  /** The stage wants float colour (the scene target becomes RGBA16F while it is enabled and the context has `EXT_color_buffer_float`; else RGBA8, logged once). */
  readonly hdr?: boolean;
  /**
   * The stage is DISPLAY-READY: its output is final (every channel clamped to 0..1, alpha written), so when it is the LAST enabled stage the chain lets it draw straight onto the default framebuffer and skips the
   * composite copy (one fullscreen pass less). It is ignored while the world markers need the scene depth on the canvas (the copy carries it), and for a stage that is not last. The identity stage does not
   * declare it: it stays the F1 fixed-cost reference (stage plus copy).
   */
  readonly direct?: boolean;
  /** The stage reads `ctx.depth`: the chain resolves the scene depth into a texture while it is enabled. */
  readonly needsDepth?: boolean;
  /**
   * The stage reads `ctx.scene` while another enabled stage runs before it. The chain then keeps the resolved world intact for the frame, in a third texture it allocates while this is
   * so and frees after `idleFrames` frames without it (the two-texture ping-pong would overwrite the scene on the second stage). Ignored for a stage that runs first: its input IS the scene.
   */
  readonly needsScene?: boolean;
  /**
   * The stage can leave its last pass to the next stage (see `PostAddend`): when the stage runs first and the next enabled stage `acceptsAddend`, the chain sets `ctx.fuse`, the stage fills
   * `ctx.addend` and writes no picture (the chain does not rotate its targets), and the next stage reads the same `ctx.color` the stage did. Otherwise the stage writes its output as always.
   */
  readonly fuses?: boolean;
  /** The stage can add a `PostAddend` to its own input (it then has a program variant that does). Only meaningful as the stage right after a `fuses` stage that ran first. */
  readonly acceptsAddend?: boolean;
  /** Whether the stage runs this frame. Read once per frame, before the world is drawn; keep it allocation-free. */
  enabled(): boolean;
  /** Draw the stage: read `ctx.color`, write the bound framebuffer. */
  render(ctx: PostStageContext): void;
  /** The context was lost: forget every GL object the stage holds (they are gone). They are made again on the next `render`. */
  contextLost?(): void;
  /** The chain freed its targets (no stage has been enabled for a while, or it is disposed): delete the GL objects the stage holds. The stage stays registered and makes them again on its next `render`. */
  release?(): void;
}
