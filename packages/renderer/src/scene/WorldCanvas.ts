/**
 * The world canvas and its WebGL2 context, three-free (C13b).
 *
 * acgl2 draws the world straight onto the page canvas; nothing else owns that context. This class creates it with the attributes three's WebGLRenderer used
 * (`WORLD_CONTEXT_ATTRIBUTES`, pinned by tests/verify-world-canvas.ts against values read from three r186's constructor), keeps the canvas size and pixel ratio the
 * way three's `setSize` / `setPixelRatio` did, and does the one thing three's context-loss listener did for the page: it cancels the default of `webglcontextlost`,
 * which is what lets the browser fire `webglcontextrestored` at all. acgl2's own listeners (dreamweave/acgl2/install.ts) do the rest of the loss handling.
 *
 * What three did on top of that and is gone with it: the render state cache (`resetState`), the render target (`getRenderTarget`, always the canvas now), the info
 * counters (three draws nothing on this canvas), the `data-engine` attribute. The extension set three requested at construction is requested here too, so the
 * context's extension list is unchanged.
 */

/** The context attributes of the world canvas. `alpha` is true as three's constructor always made it (its `alpha` option only decides the clear alpha); `stencil` is for the building portal punches. */
export interface WorldContextAttributes {
  readonly alpha: true;
  readonly depth: true;
  readonly stencil: true;
  readonly antialias: boolean;
  readonly premultipliedAlpha: true;
  readonly preserveDrawingBuffer: false;
  readonly powerPreference: 'default';
  readonly failIfMajorPerformanceCaveat: false;
}

/** `antialias`: PERF.render-adapt, a software-rendered context has no MSAA (RenderScale.contextAntialias). */
export function worldContextAttributes(antialias: boolean): WorldContextAttributes {
  return {
    alpha: true,
    depth: true,
    stencil: true,
    antialias,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'default',
    failIfMajorPerformanceCaveat: false,
  };
}

/** The extensions three's WebGLExtensions.init requested on a WebGL2 context, in its order. Requesting them here keeps the context's enabled set what it was. */
export const WORLD_CONTEXT_EXTENSIONS = [
  'EXT_color_buffer_float',
  'WEBGL_clip_cull_distance',
  'OES_texture_float_linear',
  'EXT_color_buffer_half_float',
  'WEBGL_multisampled_render_to_texture',
  'WEBGL_render_shared_exponent',
] as const;

/** The slice of the canvas this class touches (an HTMLCanvasElement satisfies it; tests give a fake). */
export interface WorldCanvasElement {
  width: number;
  height: number;
  style: { width: string; height: string; visibility?: string };
  getContext(id: 'webgl2', attributes?: WorldContextAttributes): WebGL2RenderingContext | null;
  getContext(id: string): unknown;
  addEventListener(type: string, fn: (e: { preventDefault(): void }) => void, opts?: boolean): void;
  removeEventListener(type: string, fn: (e: { preventDefault(): void }) => void, opts?: boolean): void;
}

export class WorldCanvas {
  readonly domElement: HTMLCanvasElement;
  private readonly canvas: WorldCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private pixelRatio = 1;
  private width: number;
  private height: number;
  private anisotropy: number | undefined;
  private readonly onLost = (e: { preventDefault(): void }): void => { e.preventDefault(); };
  private readonly onCreationError = (e: unknown): void => {
    const msg = (e as { statusMessage?: string } | null)?.statusMessage;
    console.error('[world] WebGL context creation error' + (msg ? `: ${msg}` : ''));
  };

  /** Throws when the browser gives no WebGL2 context (the page shows its boot notice). */
  constructor(canvas: HTMLCanvasElement | WorldCanvasElement, antialias: boolean) {
    const el = canvas as unknown as WorldCanvasElement;
    this.canvas = el;
    this.domElement = canvas as unknown as HTMLCanvasElement;
    this.width = el.width;
    this.height = el.height;
    // Registered before the context exists (three: "event listeners must be registered before WebGL context is created", three.js #12753).
    el.addEventListener('webglcontextlost', this.onLost, false);
    el.addEventListener('webglcontextcreationerror', this.onCreationError as (e: { preventDefault(): void }) => void, false);
    const attributes = worldContextAttributes(antialias);
    const gl = el.getContext('webgl2', attributes);
    if (!gl) {
      this.dispose();
      throw new Error(el.getContext('webgl2') ? 'WorldCanvas: error creating a WebGL2 context with the world attributes.' : 'WorldCanvas: error creating a WebGL2 context.');
    }
    this.gl = gl;
    for (const name of WORLD_CONTEXT_EXTENSIONS) gl.getExtension(name);
  }

  /** The page's one context for the world. */
  getContext(): WebGL2RenderingContext { return this.gl; }

  getPixelRatio(): number { return this.pixelRatio; }

  /** The buffer follows `value` (the CSS size is kept). */
  setPixelRatio(value: number): void {
    if (value === undefined) return;
    this.pixelRatio = value;
    this.setSize(this.width, this.height, false);
  }

  /** CSS size `width` x `height`; the drawing buffer is that times the pixel ratio, floored (three's `setSize`). */
  setSize(width: number, height: number, updateStyle = true): void {
    this.width = width;
    this.height = height;
    this.canvas.width = Math.floor(width * this.pixelRatio);
    this.canvas.height = Math.floor(height * this.pixelRatio);
    if (updateStyle) {
      this.canvas.style.width = width + 'px';
      this.canvas.style.height = height + 'px';
    }
  }

  /** The drawing buffer in physical pixels (three's `getDrawingBufferSize`: CSS size times pixel ratio, floored). */
  getDrawingBufferSize(out: { x: number; y: number }): { x: number; y: number } {
    out.x = Math.floor(this.width * this.pixelRatio);
    out.y = Math.floor(this.height * this.pixelRatio);
    return out;
  }

  /** The device cap of anisotropic filtering, 0 without the extension (three's `capabilities.getMaxAnisotropy`). */
  getMaxAnisotropy(): number {
    if (this.anisotropy !== undefined) return this.anisotropy;
    const ext = this.gl.getExtension('EXT_texture_filter_anisotropic');
    this.anisotropy = ext ? (this.gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number) : 0;
    return this.anisotropy;
  }

  /** Drop the canvas listeners (the context itself lives with the canvas). */
  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onLost, false);
    this.canvas.removeEventListener('webglcontextcreationerror', this.onCreationError as (e: { preventDefault(): void }) => void, false);
  }
}
