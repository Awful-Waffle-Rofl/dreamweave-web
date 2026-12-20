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
  /** The resolved scene depth (DEPTH24_STENCIL8, NEAREST, sampled as `sampler2D` it reads depth in .r), or null unless an enabled stage declared `needsDepth`. */
  readonly depth: WebGLTexture | null;
  /** True when the colour textures are RGBA16F (an enabled stage declared `hdr` and the context can render to float), false for RGBA8. */
  readonly hdr: boolean;
  /**
   * The picture is LINEAR light (Ultra's linear light, U1): true only when a stage that declared `linearOutput` is enabled AND the scene target really is float. The stage that encodes for the display
   * (the grade) reads it to pick its linear program; every other stage sees a linear picture and must treat it as one. False for every gamma frame.
   */
  readonly linear?: boolean;
  /**
   * Draw one fullscreen triangle with the program the stage made current (`gl.useProgram`). The chain has set the state a fullscreen pass wants (no blend, depth, cull, scissor, stencil;
   * colour mask on; texture unit 0 active); the vertex shader of `compilePostProgram` positions it and gives `v_uv`.
   */
  drawFullscreen(): void;
}

export interface PostStage {
  /** A name for the diagnostics and the registry (unique per chain). */
  readonly id: string;
  /** Run order, ascending; equal orders keep registration order. Default 0. */
  readonly order?: number;
  /** The stage wants float colour (the scene target becomes RGBA16F while it is enabled and the context has `EXT_color_buffer_float`; else RGBA8, logged once). */
  readonly hdr?: boolean;
  /** The stage has a compiled-in equivalent (the programs' grade twins): when it is the ONLY enabled stage and nothing asks for the chain, the chain drops it and the frame draws on the canvas (PostChain.gradeInline). */
  readonly inlineable?: boolean;
  /**
   * The stage is DISPLAY-READY: its output is final (every channel clamped to 0..1, alpha written), so when it is the LAST enabled stage the chain lets it draw straight onto the default framebuffer and skips the
   * composite copy (one fullscreen pass less). It is ignored while the world markers need the scene depth on the canvas (the copy carries it), and for a stage that is not last. The identity stage does not
   * declare it: it stays the F1 fixed-cost reference (stage plus copy).
   */
  readonly direct?: boolean;
  /**
   * The stage is the one that ENCODES a linear scene target for the display (Ultra's linear light): while it is enabled the world is drawn in linear light, provided the scene target is float
   * (`PostChain.linearActive()`); without a float target the frame is a gamma frame and `ctx.linear` is false. Read once a frame, like `enabled`. At most one stage should declare it.
   */
  readonly linearOutput?: boolean;
  /** Read at `end` for the LAST enabled stage: true when the stage is enabled only for linear light and the frame turned out not to be a linear one, so the chain leaves it out of that frame. */
  gammaIdle?(): boolean;
  /** The stage reads `ctx.depth`: the chain resolves the scene depth into a texture while it is enabled. */
  readonly needsDepth?: boolean;
  /** Whether the stage runs this frame. Read once per frame, before the world is drawn; keep it allocation-free. */
  enabled(): boolean;
  /**
   * Called once per frame, before the world is drawn, only for a stage whose `enabled()` is true: make whatever the stage needs to draw (link its program) and answer whether it can run
   * this frame. false = it cannot (a failed link): the chain leaves that stage out of the frame, so a stage's own failure turns off that stage and not the frame. Must not throw, must not
   * leave GL state bound (no `useProgram`, no binds), and should say why once with `log`. Optional: a stage without it is always ready.
   */
  prepare?(gl: WebGL2RenderingContext, log: (msg: string) => void): boolean;
  /** Draw the stage: read `ctx.color`, write the bound framebuffer. */
  render(ctx: PostStageContext): void;
  /** The context was lost: forget every GL object the stage holds (they are gone). They are made again on the next `render`. */
  contextLost?(): void;
  /** The chain freed its targets (no stage has been enabled for a while, or it is disposed): delete the GL objects the stage holds. The stage stays registered and makes them again on its next `render`. */
  release?(): void;
}
