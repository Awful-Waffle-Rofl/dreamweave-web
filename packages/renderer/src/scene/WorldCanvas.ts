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

/** One entry of the program log: a program that finished linking (`+`) or was deleted (`-`). `name` and `key` are hints made from the program's shader sources (a program has no name in GL; see `programHint`). */
export interface WorldGlProgramEvent { readonly op: '+' | '-'; readonly id: number; readonly name: string; readonly key: string; readonly t: number }

/** A linked program as the telemetry reads it (the field names of a three WebGLProgram): see `WorldGlStats.observePrograms`. */
export interface WorldGlProgram { readonly type: string; readonly name: string; readonly cacheKey: string }

/** The most program events kept (programs are a few hundred at most; this only bounds a runaway). */
const MAX_PROGRAM_EVENTS = 4000;

/**
 * The diagnostic counters of the world context (C13b): what three's `renderer.info.programs` and `renderer.info.memory.textures` gave the perf tools while three owned the
 * context, counted at the GL object level now (the context is acgl2's). Read through `sceneManager.renderer.stats`.
 *
 * Mapping to three r186 `renderer.info` (the fdf0e334 baseline reads that; tools take whichever the page has):
 *   `programs`  = `info.programs.length`   (live WebGLPrograms; `programList()` = `info.programs` with `id`, `name`, and `key` for three's `cacheKey`)
 *   `textures`  = `info.memory.textures`   (live textures)
 *   `buffers`   - no three equivalent (three counts geometries, a different unit)
 * The `*Created` totals only ever rise (compile churn); the live counts drop on a delete and are zeroed by a context loss. Counting wraps createX / deleteX / linkProgram on the
 * context object: nothing on the draw path.
 */
export class WorldGlStats {
  programs = 0;
  textures = 0;
  buffers = 0;
  programsCreated = 0;
  texturesCreated = 0;
  buffersCreated = 0;
  /** Every program link and delete, oldest first (bounded). */
  readonly programEvents: WorldGlProgramEvent[] = [];
  private readonly live = new Map<number, { name: string; key: string }>();
  /** The live programs, shaped like three's `info.programs` entries (`key` where three has `cacheKey`). */
  programList(): Array<{ id: number; name: string; key: string }> {
    return Array.from(this.live, ([id, v]) => ({ id, name: v.name, key: v.key }));
  }
  /** @internal */ addProgram(id: number): void { this.programs++; this.programsCreated++; this.live.set(id, { name: '(unlinked)', key: '' }); }
  /** @internal */ linkProgram(id: number, name: string, key: string): void {
    const v = this.live.get(id);
    if (!v || v.key !== '') return;
    v.name = name; v.key = key;
    this.log({ op: '+', id, name, key, t: nowMs() });
    this.notify({ type: '', name, cacheKey: key });
  }
  private readonly observers: Array<(program: WorldGlProgram) => void> = [];
  /**
   * Call `fn` for every program that finishes linking from now on, after replaying the ones already live (so an observer attached after the install still sees them). The argument has
   * the fields CompileTrace.noteProgram / programKindLabel read off a three program (`type`, `name`, `cacheKey`): here `type` is '' and `name` / `cacheKey` are the source-hash hint
   * (see `programHint`). An observer that throws is ignored (diagnostics never break a link). Returns the unsubscribe function.
   */
  observePrograms(fn: (program: WorldGlProgram) => void): () => void {
    this.observers.push(fn);
    for (const v of this.live.values()) if (v.key !== '') this.call(fn, { type: '', name: v.name, cacheKey: v.key });
    return () => { const i = this.observers.indexOf(fn); if (i >= 0) this.observers.splice(i, 1); };
  }
  private notify(p: WorldGlProgram): void { for (const fn of this.observers.slice()) this.call(fn, p); }
  private call(fn: (program: WorldGlProgram) => void, p: WorldGlProgram): void { try { fn(p); } catch { /* diagnostics never break a link */ } }
  /** @internal */ removeProgram(id: number): void {
    const v = this.live.get(id);
    if (!v) return;
    this.live.delete(id); this.programs--;
    this.log({ op: '-', id, name: v.name, key: v.key, t: nowMs() });
  }
  /** @internal The context was lost: every GL object is gone, the live counts restart from zero. */
  reset(): void { this.programs = 0; this.textures = 0; this.buffers = 0; this.live.clear(); for (const fn of this.onReset) fn(); }
  /** @internal Called by reset(): the GL wrappers forget the handles they were tracking (a delete of a pre-loss handle must not drive a count negative). */
  readonly onReset: Array<() => void> = [];
  private log(e: WorldGlProgramEvent): void {
    this.programEvents.push(e);
    if (this.programEvents.length > MAX_PROGRAM_EVENTS) this.programEvents.splice(0, this.programEvents.length - MAX_PROGRAM_EVENTS);
  }
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** FNV-1a over a string (32 bit, 8 hex digits). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

/**
 * A program has no name in GL, so the hint is made from its sources: `name` is `glsl-<hash of the vertex and fragment source>` (stable across runs and builds that
 * link the same shaders, so two runs' program lists line up) and `key` carries the two source lengths. Read once per link, after linkProgram.
 */
function programHint(shaders: ReadonlyArray<{ vertex: boolean; source: string }> | undefined): { name: string; key: string } {
  if (shaders === undefined) return { name: '(unreadable)', key: 'shaders:?' };
  let vs = '', fs = '';
  for (const sh of shaders) if (sh.vertex) vs = sh.source; else fs = sh.source;
  return { name: `glsl-${fnv1a(`${vs}\u0000${fs}`)}`, key: `shaders:${vs.length}/${fs.length}` };
}

/** Wrap the context's create / delete / link calls with the counters. A context missing a method (a test fake) simply counts less. */
// The sources a program hint is made from are recorded as they are handed to GL: reading them back asks the graphics side, which waits for every queued link.
function installGlCounters(gl: WebGL2RenderingContext, stats: WorldGlStats): void {
  const g = gl as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>;
  const ids = new WeakMap<object, number>();
  let nextId = 1;
  const wrap = (name: string, after: (result: unknown, args: unknown[]) => void): void => {
    const orig = g[name];
    if (typeof orig !== 'function') return;
    g[name] = function (this: unknown, ...args: unknown[]): unknown {
      const r = orig.apply(gl, args);
      after(r, args);
      return r;
    };
  };
  wrap('createProgram', (r) => { if (r) { const id = nextId++; ids.set(r as object, id); stats.addProgram(id); } });
  const shaders = new WeakMap<object, { vertex: boolean; source: string }>();
  const attached = new WeakMap<object, Array<{ vertex: boolean; source: string }>>();
  wrap('createShader', (r, a) => { if (r) shaders.set(r as object, { vertex: a[0] === gl.VERTEX_SHADER, source: '' }); });
  wrap('shaderSource', (_r, a) => { const s = shaders.get(a[0] as object); if (s) s.source = String(a[1]); });
  wrap('attachShader', (_r, a) => { const s = shaders.get(a[1] as object); if (!s) return; const p = a[0] as object; const list = attached.get(p); if (list) list.push(s); else attached.set(p, [s]); });
  wrap('linkProgram', (_r, a) => { const p = a[0] as object | null; const id = p ? ids.get(p) : undefined; if (id !== undefined) { const h = programHint(attached.get(p as object)); stats.linkProgram(id, h.name, h.key); } });
  wrap('deleteProgram', (_r, a) => { const p = a[0] as object | null; const id = p ? ids.get(p) : undefined; if (id !== undefined) { ids.delete(p as object); stats.removeProgram(id); } }); // after a reset removeProgram finds no live entry and counts nothing
  let tex = new WeakSet<object>(), buf = new WeakSet<object>();
  stats.onReset.push(() => { tex = new WeakSet<object>(); buf = new WeakSet<object>(); });
  wrap('createTexture', (r) => { if (r) { tex.add(r as object); stats.textures++; stats.texturesCreated++; } });
  wrap('deleteTexture', (_r, a) => { const t = a[0] as object | null; if (t && tex.delete(t)) stats.textures--; });
  wrap('createBuffer', (r) => { if (r) { buf.add(r as object); stats.buffers++; stats.buffersCreated++; } });
  wrap('deleteBuffer', (_r, a) => { const b = a[0] as object | null; if (b && buf.delete(b)) stats.buffers--; });
}

export class WorldCanvas {
  /** Diagnostic GL object counts (see WorldGlStats): the perf tools' replacement for three's `renderer.info.programs` / `info.memory.textures`. */
  readonly stats = new WorldGlStats();
  readonly domElement: HTMLCanvasElement;
  private readonly canvas: WorldCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private pixelRatio = 1;
  private width: number;
  private height: number;
  private anisotropy: number | undefined;
  private readonly onLost = (e: { preventDefault(): void }): void => { e.preventDefault(); this.stats.reset(); };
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
    installGlCounters(gl, this.stats);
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
