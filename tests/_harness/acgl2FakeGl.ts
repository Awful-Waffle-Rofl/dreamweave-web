/**
 * A recording fake WebGL2RenderingContext for the @ac/acgl2 tests (modelled on tests/_harness/stubGl.ts, which stubs the
 * context for three.js; this one is for code that issues raw GL).
 *
 *  - Every method call is appended to `log` as { name, args }; `names()`, `count()`, `since()` read it.
 *  - Buffers keep real bytes (bufferData / bufferSubData / copyBufferSubData), so tests can read back arena contents
 *    (`bufferBytes`). Textures record their storage and every sub-image upload (`textures`).
 *  - Limits (`getParameter`) default to the WebGL2 guaranteed minimums and are overridable; extensions are opt-in; compile
 *    and link results, the parallel-compile completion flag and readPixels bytes are configurable.
 *  - Real-driver rules the fake enforces (each found by tools/acgl2-gl-smoke.ts or a review, each with a test): a buffer first bound to
 *    a non-element target cannot become an ELEMENT_ARRAY_BUFFER; the element binding is PER VAO; draws need a bound element buffer,
 *    an aligned in-range byte offset and a current program; getUniformLocation is null for a name the program does not declare AND
 *    use (the optimiser drops it); a uniform write with another program's location throws; texSubImage3D with UNPACK_FLIP_Y or
 *    UNPACK_PREMULTIPLY set throws; every upload records the pixel-store values in force. `strictDraws: false` turns the draw checks off.
 *  - Unknown methods are logged no-ops; unknown ALL_CAPS properties are distinct stable numbers (a handful carry their real
 *    values: arithmetic like TEXTURE0 + unit needs them).
 */

export interface FakeCall {
  name: string;
  args: unknown[];
}

export interface FakeLimits {
  maxTextureSize: number;
  maxArrayTextureLayers: number;
  maxUniformBlockSize: number;
  maxUniformBufferBindings: number;
  maxVertexTextureImageUnits: number;
  maxTextureImageUnits: number;
  uniformBufferOffsetAlignment: number;
}

/** The WebGL2 guaranteed minimums. */
export const FAKE_MINIMUMS: FakeLimits = {
  maxTextureSize: 2048,
  maxArrayTextureLayers: 256,
  maxUniformBlockSize: 16384,
  maxUniformBufferBindings: 24,
  maxVertexTextureImageUnits: 16,
  maxTextureImageUnits: 16,
  uniformBufferOffsetAlignment: 256,
};

/** A typical desktop device. */
export const FAKE_DESKTOP: FakeLimits = {
  maxTextureSize: 16384,
  maxArrayTextureLayers: 2048,
  maxUniformBlockSize: 65536,
  maxUniformBufferBindings: 72,
  maxVertexTextureImageUnits: 32,
  maxTextureImageUnits: 32,
  uniformBufferOffsetAlignment: 256,
};

/** EXT_texture_filter_anisotropic's enums (the extension object the fake returns carries them). */
export const ANISO_PNAME = 0x84fe;
export const ANISO_MAX_PNAME = 0x84ff;

export interface FakeGlOptions {
  limits?: Partial<FakeLimits>;
  /** Extension names getExtension returns (WEBGL_multi_draw and WEBGL_provoking_vertex return an object whose calls are logged). */
  extensions?: readonly string[];
  /** MAX_TEXTURE_MAX_ANISOTROPY_EXT answered once 'EXT_texture_filter_anisotropic' is in `extensions` (default 16). */
  maxAnisotropy?: number;
  /** Shader sources containing this text fail to compile (log = the text). */
  failCompileContaining?: string;
  /** Every program link fails. */
  failLink?: boolean;
  /** A program whose attached shader sources contain this text fails to link (the other programs link). */
  failLinkContaining?: string;
  /** COMPLETION_STATUS_KHR answer (default true). */
  completion?: () => boolean;
  /** Bytes readPixels writes (default [255, 255, 255, 255]). */
  readPixelsBytes?: number[];
  /** MAX_COMBINED_TEXTURE_IMAGE_UNITS answer (default 32, the WebGL2 guarantee). */
  maxCombinedUnits?: number;
  /** MAX_SAMPLES answer (default 0: a context with no multisampling, so offscreen targets are single-sample). */
  maxSamples?: number;
  /** SAMPLES answer, the sample count of the bound draw framebuffer (default 0: a single-sampled default framebuffer, `antialias: false`). */
  framebufferSamples?: number;
  /**
   * getParameter(SAMPLES) while a NON-default framebuffer is bound for drawing (an offscreen target): this count, whatever the canvas has. Unset: the same answer as for the default
   * framebuffer (`framebufferSamples ?? canvasSamples`), so every existing test is unchanged. Lets a test make the GL answer for an offscreen target differ from what the host knows about it.
   */
  offscreenSamples?: number;
  /** checkFramebufferStatus result is incomplete. */
  incompleteFramebuffer?: boolean;
  /** checkFramebufferStatus answers this when given (a status enum), taking precedence over `incompleteFramebuffer`: lets a test refuse one kind of target. */
  framebufferStatus?: () => number;
  /** getParameter(SAMPLES): the sample count of the bound framebuffer, which is the canvas's default framebuffer for the post chain's probe (default 0). */
  canvasSamples?: number;
  /** getInternalformatParameter(.., SAMPLES): the counts a format supports, descending (default [8, 4, 2, 1]). */
  formatSamples?: number[];
  /** isContextLost() answer (default false). */
  contextLost?: boolean;
  /** Throw from the Nth texelFetch-style draw: used to test that a self-check exception is caught. */
  throwOnDrawArrays?: boolean;
  /** Check every draw (bound element buffer in the current VAO, aligned in-range offset, current program). Default true. */
  strictDraws?: boolean;
  /**
   * A context without KHR_parallel_shader_compile, as Firefox is: links wait in one queue, a fence signals once every link issued before it is done (on the test's clock), and
   * any call that asks the graphics side for an answer while a link is unfinished is a violation: it is recorded in `violations` and THROWS. Object bindings
   * (`CURRENT_PROGRAM`, `*_BINDING`) are answered from the page's side and `getExtension` / `isContextLost` ask nothing.
   */
  linkModel?: LinkModel;
}

export interface LinkModel {
  now(): number;
  /** How long the link of a program with these shader sources takes (default 50 ms). */
  ms?(sources: readonly string[]): number;
  /** A link the caller waits for on purpose (the driver self-checks): it is not counted as unfinished. */
  exempt?(sources: readonly string[]): boolean;
  /** One driver behind two contexts: the fakes given the same object wait for each other's links. */
  share?: LinkShare;
}

export interface LinkShare { unfinished: Set<unknown>; end: number }

const ASKS = new Set([
  'getProgramParameter', 'getShaderParameter', 'getProgramInfoLog', 'getShaderInfoLog', 'getUniformLocation', 'getUniformBlockIndex', 'getAttribLocation', 'getIndexedParameter',
  'getError', 'checkFramebufferStatus', 'readPixels', 'getInternalformatParameter', 'getQueryParameter', 'getQuery', 'isEnabled', 'getBufferSubData', 'finish',
  'drawImage', 'getAttachedShaders', 'getShaderSource', 'getActiveUniform', 'getActiveAttrib', 'getSyncParameter', 'getTexParameter', 'getBufferParameter',
]);
/**
 * The link queue's exception to "ask nothing" (LinkQueue `stir`): state the page set itself, which Firefox answers from the page's own record. COLOR_WRITEMASK is
 * NOT here: Firefox asks the GPU process for it, so asking it behind a link stays a violation.
 */
const LOCAL_STATE = ['COLOR_CLEAR_VALUE'];
const LOCAL_CAPS = ['SCISSOR_TEST', 'RASTERIZER_DISCARD'];
const LOCAL_PARAMS = ['CURRENT_PROGRAM', 'DRAW_FRAMEBUFFER_BINDING', 'READ_FRAMEBUFFER_BINDING', 'VERTEX_ARRAY_BINDING', 'TEXTURE_BINDING_2D', 'COPY_WRITE_BUFFER_BINDING', 'COPY_WRITE_BUFFER'];

export interface FakeObject {
  kind: string;
  id: number;
}

export interface FakeTexture extends FakeObject {
  /** texStorage2D/3D: [target, levels, internalFormat, width, height, depth?] */
  storage: unknown[] | null;
  /** texSubImage2D/3D calls: args as given (without the pixel source) plus the byte length of the source. */
  uploads: Array<{ target: unknown; level: number; x: number; y: number; z: number; w: number; h: number; d: number; bytes: number; flipY: boolean; premultiply: boolean; head?: number[] }>;
  params: Record<string, number>;
}

export interface FakeGl {
  gl: WebGL2RenderingContext;
  log: FakeCall[];
  /** Extension object handed out for WEBGL_multi_draw (its calls land in `log` as multiDrawElementsWEBGL). */
  limits: FakeLimits;
  names(from?: number): string[];
  count(name: string, from?: number): number;
  /** Calls logged from index `from`. */
  since(from: number): FakeCall[];
  /** Bytes of a buffer (undefined for a deleted/unknown one). */
  bufferBytes(buf: unknown): Uint8Array | undefined;
  textures: FakeTexture[];
  /** Every shader source handed to shaderSource, in order. */
  shaderSources(): string[];
  /** How many times LINK_STATUS was read (a blocking link resolution). */
  linkStatusReads(): number;
  /** `linkModel`: the calls that asked while a link was unfinished, and how many links are unfinished now. */
  violations: string[];
  linksInFlight(): number;
  /** `linkModel`: a call outside this context that waits on the driver all the same (a 2D `drawImage` of its canvas). */
  ask(name: 'drawImage'): void;
  /** `linkModel`: the context was lost: the queued links are gone with it. */
  loseLinks(): void;
  /** Object lists, created/deleted. */
  created(kind: string): FakeObject[];
  deleted(kind: string): FakeObject[];
  /** The draw framebuffer (null = the canvas) bound at each drawArrays call, in order. */
  drawFramebuffers(): Array<FakeObject | null>;
  /** Allocation-free mode: methods are no-ops and nothing is logged (draw-path allocation probes). */
  setQuiet(on: boolean): void;
  setOptions(o: Partial<FakeGlOptions>): void;
}

const REAL: Record<string, number> = {
  POINTS: 0, TRIANGLES: 4, ZERO: 0, ONE: 1, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, FUNC_ADD: 0x8006,
  BACK: 0x0405, BLEND: 0x0be2, DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, SCISSOR_TEST: 0x0c11, STENCIL_TEST: 0x0b90, POLYGON_OFFSET_FILL: 0x8037,
  UNSIGNED_BYTE: 0x1401, UNSIGNED_INT: 0x1405, FLOAT: 0x1406, RGBA: 0x1908, TEXTURE_2D: 0x0de1, TEXTURE_2D_ARRAY: 0x8c1a, TEXTURE0: 0x84c0,
  ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, UNIFORM_BUFFER: 0x8a11, INTERLEAVED_ATTRIBS: 0x8c8c, COPY_READ_BUFFER: 0x8f36, COPY_WRITE_BUFFER: 0x8f37,
  STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
  MAX_SAMPLES: 0x8d57, SAMPLES: 0x80a9, SAMPLE_ALPHA_TO_COVERAGE: 0x809e, MAX_TEXTURE_SIZE: 0x0d33, MAX_ARRAY_TEXTURE_LAYERS: 0x88ff, MAX_UNIFORM_BLOCK_SIZE: 0x8a30, MAX_UNIFORM_BUFFER_BINDINGS: 0x8a2f,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c, MAX_TEXTURE_IMAGE_UNITS: 0x8872, UNIFORM_BUFFER_OFFSET_ALIGNMENT: 0x8a34, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82, CURRENT_PROGRAM: 0x8b8d,
  FRAMEBUFFER_COMPLETE: 0x8cd5, INVALID_INDEX: 0xffffffff, VIEWPORT: 0x0ba2, ACTIVE_TEXTURE: 0x84e0, VERTEX_ARRAY_BINDING: 0x85b5,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8caa, TEXTURE_BINDING_2D: 0x8069,
  FRAMEBUFFER: 0x8d40, READ_FRAMEBUFFER: 0x8ca8, DRAW_FRAMEBUFFER: 0x8ca9, RENDERBUFFER: 0x8d41, COLOR_ATTACHMENT0: 0x8ce0, DEPTH_STENCIL_ATTACHMENT: 0x821a,
  RGBA8: 0x8058, RGBA16F: 0x881a, DEPTH24_STENCIL8: 0x88f0, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, NEAREST: 0x2600, ALWAYS: 0x0207, LESS: 0x0201,
  COMPLETION_STATUS_KHR: 0x91b1, NONE: 0, BROWSER_DEFAULT_WEBGL: 0x9244, CW: 0x0900, CCW: 0x0901,
  COLOR_CLEAR_VALUE: 0x0c22, RASTERIZER_DISCARD: 0x8c89, COLOR_WRITEMASK: 0x0c23, UNIFORM_BUFFER_BINDING: 0x8a28, UNIFORM_BUFFER_START: 0x8a29, UNIFORM_BUFFER_SIZE: 0x8a2a, COPY_WRITE_BUFFER_BINDING: 0x8f37,
};

function byteLength(src: unknown): number {
  if (src && typeof src === 'object' && 'byteLength' in src) return (src as ArrayBufferView).byteLength;
  return 0;
}

/** A logged typed array is a copy: callers reuse (and mutate) their scratch arrays between calls. */
function snapshot(a: unknown): unknown {
  if (ArrayBuffer.isView(a)) {
    const v = a as ArrayBufferView;
    const copy = new Uint8Array(v.byteLength);
    copy.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    const Ctor = v.constructor as new (b: ArrayBuffer) => ArrayBufferView;
    return new Ctor(copy.buffer);
  }
  return a;
}

export function createFakeGl(initial: FakeGlOptions = {}): FakeGl {
  let opts: FakeGlOptions = { ...initial };
  const limits: FakeLimits = { ...FAKE_MINIMUMS, ...(initial.limits ?? {}) };
  const log: FakeCall[] = [];
  let nextId = 1;
  let nextConst = 0x20000;
  const consts = new Map<string, number>(Object.entries(REAL));
  const createdObjs = new Map<string, FakeObject[]>();
  const deletedObjs = new Map<string, FakeObject[]>();
  const make = (kind: string): FakeObject => {
    const o: FakeObject = { kind, id: nextId++ };
    if (!createdObjs.has(kind)) createdObjs.set(kind, []);
    createdObjs.get(kind)!.push(o);
    return o;
  };
  const remove = (kind: string, o: unknown): void => {
    if (!deletedObjs.has(kind)) deletedObjs.set(kind, []);
    if (o) deletedObjs.get(kind)!.push(o as FakeObject);
  };
  const buffers = new Map<FakeObject, Uint8Array>();
  const bound = new Map<number, FakeObject | null>();
  const vaoElement = new Map<FakeObject | null, FakeObject | null>();
  let currentVao: FakeObject | null = null;
  let currentProgram: FakeObject | null = null;
  const programShaders = new Map<FakeObject, FakeObject[]>();
  const enabled = new Set<number>();
  let colorMask = [true, true, true, true];
  let clearColour = [0, 0, 0, 0];
  const pixelStore = new Map<number, number | boolean>();
  const uboBindings = new Map<number, { buf: FakeObject | null; start: number; size: number }>();
  const K = (name: string): number => {
    let v = consts.get(name);
    if (v === undefined) { v = nextConst++; consts.set(name, v); }
    return v;
  };
  const getBound = (target: number): FakeObject | null | undefined => (target === REAL.ELEMENT_ARRAY_BUFFER ? vaoElement.get(currentVao) ?? null : bound.get(target));
  const invalid = (what: string): never => { throw new Error(`fakeGl: INVALID_OPERATION: ${what}`); };
  const strict = (): boolean => opts.strictDraws !== false;
  const checkDraw = (count: number, type: unknown, byteOffset: number, label: string): void => {
    if (!strict()) return;
    if (!currentProgram) invalid(`${label} with no current program`);
    const eb = vaoElement.get(currentVao) ?? null;
    if (!eb) invalid(`${label} with no ELEMENT_ARRAY_BUFFER bound in the current VAO`);
    if (type !== REAL.UNSIGNED_INT) invalid(`${label}: only UNSIGNED_INT indices are used here`);
    if (byteOffset % 4 !== 0) invalid(`${label}: byte offset ${byteOffset} is not a multiple of the index size`);
    const store = buffers.get(eb as FakeObject);
    if (!store) invalid(`${label}: element buffer has no storage`);
    if (byteOffset + count * 4 > store!.length) invalid(`${label}: reads ${byteOffset + count * 4} bytes of a ${store!.length}-byte element buffer`);
  };
  /** A uniform is queryable only when the program's shader text declares it with `uniform` AND mentions it elsewhere (else the compiler drops it). */
  const uniformLive = (prog: FakeObject, name: string): boolean => {
    const text = (programShaders.get(prog) ?? []).map((sh) => shaderSrc.get(sh) ?? '').join('\n');
    const decl = new RegExp(`\\buniform\\s+(?:(?:highp|mediump|lowp)\\s+)?\\w+\\s+${name}\\b`);
    if (!decl.test(text)) return false;
    return (text.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length >= 2;
  };
  const checkUniform = (loc: unknown): void => {
    const l = loc as { program?: FakeObject } | null;
    if (l && l.program && l.program !== currentProgram) invalid('uniform write with a location of another program');
  };
  const firstKind = new Map<FakeObject, 'element' | 'other'>();
  const shaderSrc = new Map<FakeObject, string>();
  let linkChecks = 0;
  const linkFailsFor = (prog: FakeObject): boolean => !!opts.failLinkContaining && (programShaders.get(prog) ?? []).some((sh) => (shaderSrc.get(sh) ?? '').includes(opts.failLinkContaining!));
  const textures: FakeTexture[] = [];
  const texBound = new Map<number, FakeTexture | null>();
  let activeUnit = REAL.TEXTURE0;
  /** The framebuffer bound for drawing (null: the default one). */
  let drawFb: FakeObject | null = null;
  const drawFbs: Array<FakeObject | null> = [];
  const multi = {
    multiDrawElementsWEBGL: (...args: unknown[]): void => {
      log.push({ name: 'multiDrawElementsWEBGL', args: args.map(snapshot) });
      // args: mode, counts, countsOffset, type, offsets, offsetsOffset, drawcount
      const counts = args[1] as ArrayLike<number>, co = args[2] as number, offsets = args[4] as ArrayLike<number>, oo = args[5] as number;
      for (let i = 0; i < (args[6] as number); i++) checkDraw(counts[co + i], args[3], offsets[oo + i], `multiDrawElements[${i}]`);
    },
  };

  // The link model: links not yet fenced as done, and the queue's end time (a fence signals when everything issued before it has run).
  const share: LinkShare = opts.linkModel?.share ?? { unfinished: new Set(), end: 0 };
  const unfinished = share.unfinished as Set<FakeObject>;
  const violations: string[] = [];
  const sourcesOf = (prog: FakeObject): string[] => (programShaders.get(prog) ?? []).map((sh) => shaderSrc.get(sh) ?? '');
  const linkIssued = (prog: FakeObject): void => {
    const m = opts.linkModel;
    if (!m || m.exempt?.(sourcesOf(prog))) return;
    unfinished.add(prog);
    share.end = Math.max(share.end, m.now()) + (m.ms?.(sourcesOf(prog)) ?? 50);
  };
  const askCheck = (name: string, args: unknown[]): void => {
    if (!opts.linkModel || unfinished.size === 0) return;
    if (name === 'clientWaitSync') { if ((args[2] as number) === 0) return; }
    else if (name === 'getParameter') { if ([...LOCAL_PARAMS, ...LOCAL_STATE].some((n) => (proxy as Record<string, unknown>)[n] === args[0])) return; }
    else if (name === 'isEnabled' && LOCAL_CAPS.some((n) => (proxy as Record<string, unknown>)[n] === args[0])) return;
    else if (!ASKS.has(name)) return;
    const what = `${name}(${name === 'getParameter' ? [...consts.entries()].find(([, v]) => v === args[0])?.[0] ?? String(args[0]) : ''}) with ${unfinished.size} link(s) unfinished`;
    violations.push(`${what}\n${new Error().stack?.split('\n').slice(2, 8).join('\n') ?? ''}`);
    throw new Error(`fakeGl: ${what}`);
  };

  const methods: Record<string, (...a: unknown[]) => unknown> = {
    linkProgram: (p) => { linkIssued(p as FakeObject); },
    fenceSync: () => ({ kind: 'sync', at: Math.max(share.end, opts.linkModel?.now() ?? 0), programs: [...unfinished] }),
    clientWaitSync: (sync) => {
      const s = sync as { at: number; programs: FakeObject[] };
      if (opts.linkModel && opts.linkModel.now() < s.at) return (proxy as Record<string, unknown>).TIMEOUT_EXPIRED;
      for (const p of s.programs) unfinished.delete(p);
      return (proxy as Record<string, unknown>).ALREADY_SIGNALED;
    },
    getParameter: (p) => {
      switch (p) {
        case REAL.MAX_TEXTURE_SIZE: return limits.maxTextureSize;
        case REAL.MAX_SAMPLES: return opts.maxSamples ?? 0;
        case REAL.SAMPLES: return drawFb !== null && opts.offscreenSamples !== undefined ? opts.offscreenSamples : opts.framebufferSamples ?? opts.canvasSamples ?? 0;
        case REAL.MAX_ARRAY_TEXTURE_LAYERS: return limits.maxArrayTextureLayers;
        case REAL.MAX_UNIFORM_BLOCK_SIZE: return limits.maxUniformBlockSize;
        case REAL.MAX_UNIFORM_BUFFER_BINDINGS: return limits.maxUniformBufferBindings;
        case REAL.MAX_VERTEX_TEXTURE_IMAGE_UNITS: return limits.maxVertexTextureImageUnits;
        case REAL.MAX_TEXTURE_IMAGE_UNITS: return limits.maxTextureImageUnits;
        case REAL.MAX_COMBINED_TEXTURE_IMAGE_UNITS: return opts.maxCombinedUnits ?? 32;
        case REAL.UNIFORM_BUFFER_OFFSET_ALIGNMENT: return limits.uniformBufferOffsetAlignment;
        case REAL.VIEWPORT: return new Int32Array([0, 0, 300, 150]);
        case REAL.ACTIVE_TEXTURE: return activeUnit;
        case REAL.TEXTURE_BINDING_2D: return texBound.get(activeUnit * 0x100000 + REAL.TEXTURE_2D) ?? null;
        case REAL.CURRENT_PROGRAM: return currentProgram;
        case REAL.VERTEX_ARRAY_BINDING: return currentVao;
        case REAL.COLOR_WRITEMASK: return colorMask.slice();
        case REAL.COLOR_CLEAR_VALUE: return Float32Array.from(clearColour);
        case REAL.COPY_WRITE_BUFFER: return bound.get(REAL.COPY_WRITE_BUFFER) ?? null;
        default: {
          if ((p as number) === ANISO_MAX_PNAME) return opts.maxAnisotropy ?? 16;
          if (pixelStore.has(p as number)) return pixelStore.get(p as number);
          if ((p as number) === K('UNPACK_COLORSPACE_CONVERSION_WEBGL')) return K('BROWSER_DEFAULT_WEBGL');
          if ((p as number) === K('UNPACK_ALIGNMENT')) return 4;
          if ((p as number) === K('UNPACK_FLIP_Y_WEBGL') || (p as number) === K('UNPACK_PREMULTIPLY_ALPHA_WEBGL')) return false;
          if (String([...consts.entries()].find(([, v]) => v === p)?.[0] ?? '').startsWith('UNPACK_')) return 0;
          return null;
        }
      }
    },
    getIndexedParameter: (p, i) => {
      const u = uboBindings.get(i as number);
      if (p === REAL.UNIFORM_BUFFER_BINDING) return u?.buf ?? null;
      if (p === REAL.UNIFORM_BUFFER_START) return u?.start ?? 0;
      if (p === REAL.UNIFORM_BUFFER_SIZE) return u?.size ?? 0;
      return null;
    },
    pixelStorei: (p, v) => { pixelStore.set(p as number, v as number | boolean); },
    enable: (c) => { enabled.add(c as number); },
    disable: (c) => { enabled.delete(c as number); },
    isEnabled: (c) => enabled.has(c as number),
    colorMask: (...m) => { colorMask = m as boolean[]; },
    clearColor: (...c) => { clearColour = c as number[]; },
    useProgram: (pr) => { currentProgram = pr as FakeObject | null; },
    bindVertexArray: (v) => { currentVao = v as FakeObject | null; },
    attachShader: (pr, sh) => { const l = programShaders.get(pr as FakeObject) ?? []; l.push(sh as FakeObject); programShaders.set(pr as FakeObject, l); },
    uniform1i: (loc) => { checkUniform(loc); },
    uniform2i: (loc) => { checkUniform(loc); },
    uniform1iv: (loc) => { checkUniform(loc); },
    uniform4iv: (loc) => { checkUniform(loc); },
    uniform4fv: (loc) => { checkUniform(loc); },
    drawArraysInstanced: () => { if (strict() && !currentProgram) invalid('drawArraysInstanced with no current program'); },
    drawElements: (_m, count, type, off) => { checkDraw(count as number, type, off as number, 'drawElements'); },
    drawElementsInstanced: (_m, count, type, off) => { checkDraw(count as number, type, off as number, 'drawElementsInstanced'); },
    getExtension: (n) => {
      if (!(opts.extensions ?? []).includes(n as string)) return null;
      if (n === 'EXT_texture_filter_anisotropic') return { TEXTURE_MAX_ANISOTROPY_EXT: ANISO_PNAME, MAX_TEXTURE_MAX_ANISOTROPY_EXT: ANISO_MAX_PNAME };
      if (n === 'WEBGL_provoking_vertex') return { FIRST_VERTEX_CONVENTION_WEBGL: 0x8e4d, LAST_VERTEX_CONVENTION_WEBGL: 0x8e4e, PROVOKING_VERTEX_WEBGL: 0x8e4f, provokingVertexWEBGL: (mode: number): void => { log.push({ name: 'provokingVertexWEBGL', args: [mode] }); } };
      return n === 'WEBGL_multi_draw' ? multi : {};
    },
    createBuffer: () => make('buffer'),
    createTexture: () => { const t = make('texture') as FakeTexture; t.storage = null; t.uploads = []; t.params = {}; textures.push(t); return t; },
    createShader: () => make('shader'),
    createProgram: () => make('program'),
    bindFramebuffer: (t, f) => { if (t === REAL.FRAMEBUFFER || t === REAL.DRAW_FRAMEBUFFER) drawFb = (f as FakeObject | null) ?? null; return undefined; },
    createFramebuffer: () => make('framebuffer'),
    createRenderbuffer: () => make('renderbuffer'),
    isContextLost: () => !!opts.contextLost,
    createVertexArray: () => make('vao'),
    createTransformFeedback: () => make('transformFeedback'),
    deleteTransformFeedback: (t) => remove('transformFeedback', t),
    createSampler: () => make('sampler'),
    deleteSampler: (s) => remove('sampler', s),
    deleteBuffer: (b) => { remove('buffer', b); buffers.delete(b as FakeObject); },
    deleteTexture: (t) => remove('texture', t),
    deleteShader: (s) => remove('shader', s),
    deleteProgram: (p) => remove('program', p),
    deleteFramebuffer: (f) => { remove('framebuffer', f); if (drawFb === f) drawFb = null; }, // deleting the bound framebuffer rebinds the default one, as GL does
    deleteRenderbuffer: (r) => remove('renderbuffer', r),
    deleteVertexArray: (v) => remove('vao', v),
    bindBuffer: (target, buf) => {
      const b = buf as FakeObject | null;
      if (b) {
        // Real-driver rule (Chrome, measured by tools/acgl2-gl-smoke.ts): a buffer that was ever bound to a non-element target can
        // never be bound to ELEMENT_ARRAY_BUFFER (INVALID_OPERATION). A buffer that began as an element buffer may be read via COPY_READ.
        const kind = target === REAL.ELEMENT_ARRAY_BUFFER ? 'element' : 'other';
        const seen = firstKind.get(b);
        if (!seen) firstKind.set(b, kind);
        else if (kind === 'element' && seen === 'other') throw new Error('fakeGl: INVALID_OPERATION: a buffer first bound to a non-element target cannot be bound to ELEMENT_ARRAY_BUFFER');
      }
      if (target === REAL.ELEMENT_ARRAY_BUFFER) vaoElement.set(currentVao, b);
      else bound.set(target as number, b);
    },
    bindBufferBase: (target, i, buf) => { bound.set(target as number, buf as FakeObject | null); if (target === REAL.UNIFORM_BUFFER) uboBindings.set(i as number, { buf: buf as FakeObject | null, start: 0, size: 0 }); },
    bindBufferRange: (target, i, buf, start, size) => { bound.set(target as number, buf as FakeObject | null); if (target === REAL.UNIFORM_BUFFER) uboBindings.set(i as number, { buf: buf as FakeObject | null, start: start as number, size: size as number }); },
    bufferData: (target, sizeOrData) => {
      const b = getBound(target as number);
      if (!b) return;
      buffers.set(b, typeof sizeOrData === 'number' ? new Uint8Array(sizeOrData) : new Uint8Array(byteLength(sizeOrData)).fill(0));
      if (typeof sizeOrData !== 'number') {
        const v = sizeOrData as ArrayBufferView;
        buffers.get(b)!.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      }
    },
    bufferSubData: (target, offset, data, srcOffset, length) => {
      const b = getBound(target as number);
      const store = b ? buffers.get(b) : undefined;
      if (!store) throw new Error('fakeGl: bufferSubData on an unallocated buffer');
      const v = data as ArrayBufferView & { BYTES_PER_ELEMENT?: number };
      // The WebGL2 overload (target, dstByteOffset, srcData, srcOffset, length): srcOffset and length count ELEMENTS of a typed array.
      const el = v.BYTES_PER_ELEMENT ?? 1;
      const from = v.byteOffset + ((srcOffset as number | undefined) ?? 0) * el;
      const bytes = length === undefined || length === 0 ? v.byteLength - ((srcOffset as number | undefined) ?? 0) * el : (length as number) * el;
      if ((offset as number) + bytes > store.length) throw new Error(`fakeGl: bufferSubData out of range (${offset} + ${bytes} > ${store.length})`);
      store.set(new Uint8Array(v.buffer, from, bytes), offset as number);
    },
    copyBufferSubData: (rt, wt, ro, wo, size) => {
      const src = buffers.get(getBound(rt as number)!);
      const dst = buffers.get(getBound(wt as number)!);
      if (!src || !dst) throw new Error('fakeGl: copyBufferSubData on an unallocated buffer');
      dst.set(src.subarray(ro as number, (ro as number) + (size as number)), wo as number);
    },
    activeTexture: (u) => { activeUnit = u as number; },
    bindTexture: (target, tex) => { texBound.set(activeUnit * 0x100000 + (target as number), tex as FakeTexture | null); },
    texStorage2D: (...a) => { const t = texBound.get(activeUnit * 0x100000 + (a[0] as number)); if (t) t.storage = a; },
    texStorage3D: (...a) => { const t = texBound.get(activeUnit * 0x100000 + (a[0] as number)); if (t) t.storage = a; },
    texSubImage2D: (...a) => {
      // The srcOffset form (a[9] = the element offset into a[8]) reads w * h texels from the offset: every caller of it uploads 16-byte texels (RGBA32F / RGBA32UI).
      const t = texBound.get(activeUnit * 0x100000 + (a[0] as number));
      t?.uploads.push({ target: a[0], level: a[1] as number, x: a[2] as number, y: a[3] as number, z: 0, w: a[4] as number, h: a[5] as number, d: 1, bytes: typeof a[9] === 'number' ? (a[4] as number) * (a[5] as number) * 16 : byteLength(a[8]), flipY: pixelStore.get(K('UNPACK_FLIP_Y_WEBGL')) === true, premultiply: pixelStore.get(K('UNPACK_PREMULTIPLY_ALPHA_WEBGL')) === true });
    },
    texSubImage3D: (...a) => {
      if (pixelStore.get(K('UNPACK_FLIP_Y_WEBGL')) === true || pixelStore.get(K('UNPACK_PREMULTIPLY_ALPHA_WEBGL')) === true) invalid('texSubImage3D with UNPACK_FLIP_Y_WEBGL or UNPACK_PREMULTIPLY_ALPHA_WEBGL set');
      const t = texBound.get(activeUnit * 0x100000 + (a[0] as number));
      t?.uploads.push({ target: a[0], level: a[1] as number, x: a[2] as number, y: a[3] as number, z: a[4] as number, w: a[5] as number, h: a[6] as number, d: a[7] as number, bytes: byteLength(a[10]), flipY: false, premultiply: false, head: Array.from(new Uint8Array((a[10] as ArrayBufferView).buffer, (a[10] as ArrayBufferView).byteOffset, Math.min(4, byteLength(a[10]))) ) });
    },
    texParameterf: (target, pname, v) => { const t = texBound.get(activeUnit * 0x100000 + (target as number)); if (t) t.params[String(pname)] = v as number; },
    texParameteri: (target, pname, v) => { const t = texBound.get(activeUnit * 0x100000 + (target as number)); if (t) t.params[String(pname)] = v as number; },
    shaderSource: (s, src) => { shaderSrc.set(s as FakeObject, src as string); },
    getShaderParameter: (s) => {
      const src = shaderSrc.get(s as FakeObject) ?? '';
      return !(opts.failCompileContaining && src.includes(opts.failCompileContaining));
    },
    getShaderInfoLog: (s) => {
      const src = shaderSrc.get(s as FakeObject) ?? '';
      return opts.failCompileContaining && src.includes(opts.failCompileContaining) ? `ERROR: ${opts.failCompileContaining}` : '';
    },
    getProgramParameter: (p, pname) => {
      if (pname === REAL.COMPLETION_STATUS_KHR) return opts.completion ? opts.completion() : true;
      if (pname === REAL.LINK_STATUS) { linkChecks++; return !opts.failLink && !linkFailsFor(p as FakeObject); }
      return true;
    },
    getProgramInfoLog: (p) => (opts.failLink || linkFailsFor(p as FakeObject) ? 'link failed (fake)' : ''),
    getUniformBlockIndex: (_p, name) => (name === 'Frame' ? 0 : name === 'Blocks' ? 1 : name === 'Check' ? 0 : name === 'Lights' ? 2 : name === 'Grass' ? 3 : REAL.INVALID_INDEX),
    getUniformLocation: (p, name) => (uniformLive(p as FakeObject, name as string) ? { kind: 'uniformLocation', program: p, name } : null),
    checkFramebufferStatus: () => (opts.framebufferStatus ? opts.framebufferStatus() : opts.incompleteFramebuffer ? 0 : REAL.FRAMEBUFFER_COMPLETE),
    getInternalformatParameter: () => Int32Array.from(opts.formatSamples ?? [8, 4, 2, 1]),
    readPixels: (...a) => {
      if (typeof a[6] === 'number') return; // into the bound PIXEL_PACK_BUFFER: nothing to hand back
      const out = a[6] as Uint8Array;
      // WebGL2: an UNSIGNED_BYTE read needs a Uint8Array (a Uint8ClampedArray is INVALID_OPERATION on a real driver; the caller wraps its memory)
      if (a[5] === REAL.UNSIGNED_BYTE && !(out instanceof Uint8Array)) throw new Error('fakeGl: readPixels(UNSIGNED_BYTE) needs a Uint8Array');
      out.set(opts.readPixelsBytes ?? [255, 255, 255, 255]);
    },
    drawArrays: () => { if (opts.throwOnDrawArrays) throw new Error('fakeGl: drawArrays threw'); drawFbs.push(drawFb); },
  };

  // Quiet mode (allocation probes): every method is one shared no-op, nothing is logged, constants are served from a cache. The fake
  // itself then allocates nothing per call, so a probe around a GL-issuing code path measures the code under test.
  let quiet = false;
  const quietCache = new Map<string, unknown>();
  const noop = function (): undefined { return undefined; };
  const quietOwn: string[] = [];
  const target: Record<string, unknown> = {};
  const proxy = new Proxy(target, {
    get(_t, prop: string | symbol, receiver: unknown) {
      if (typeof prop === 'symbol') return undefined;
      if (quiet) {
        let c = quietCache.get(prop);
        if (c === undefined) {
          c = /^[A-Z][A-Z0-9_]*$/.test(prop) ? (consts.get(prop) ?? (consts.set(prop, nextConst++), consts.get(prop))) : noop;
          quietCache.set(prop, c);
        }
        // Memoise as an OWN property of the object the caller holds, so the next read is an ordinary property load (a Proxy get per GL call
        // would itself allocate); setQuiet(false) deletes them again.
        if (receiver !== proxy && receiver !== null && typeof receiver === 'object') { Object.defineProperty(receiver, prop, { value: c, configurable: true }); quietOwn.push(prop); }
        return c;
      }
      if (/^[A-Z][A-Z0-9_]*$/.test(prop)) {
        let v = consts.get(prop);
        if (v === undefined) { v = nextConst++; consts.set(prop, v); }
        return v;
      }
      return (...args: unknown[]): unknown => {
        log.push({ name: prop, args: args.map(snapshot) });
        askCheck(prop, args);
        const h = methods[prop];
        return h ? h(...args) : undefined;
      };
    },
  });

  const glObject = Object.create(proxy) as Record<string, unknown>;

  return {
    gl: glObject as unknown as WebGL2RenderingContext,
    log,
    limits,
    names: (from = 0) => log.slice(from).map((c) => c.name),
    count: (name, from = 0) => log.slice(from).filter((c) => c.name === name).length,
    since: (from) => log.slice(from),
    bufferBytes: (b) => buffers.get(b as FakeObject),
    textures,
    shaderSources: () => [...shaderSrc.values()],
    linkStatusReads: () => linkChecks,
    violations,
    linksInFlight: () => unfinished.size,
    ask: (name) => { askCheck(name, []); },
    loseLinks: () => { unfinished.clear(); share.end = 0; },
    created: (kind) => createdObjs.get(kind) ?? [],
    deleted: (kind) => deletedObjs.get(kind) ?? [],
    drawFramebuffers: () => drawFbs,
    setOptions: (o) => { opts = { ...opts, ...o }; },
    setQuiet: (on) => { quiet = on; if (!on) { for (const k of quietOwn) delete glObject[k]; quietOwn.length = 0; } },
  };
}
