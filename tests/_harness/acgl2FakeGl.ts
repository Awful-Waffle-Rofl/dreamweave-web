/**
 * A recording fake WebGL2RenderingContext for the @ac/acgl2 tests (modelled on tests/_harness/stubGl.ts, which stubs the
 * context for three.js; this one is for code that issues raw GL).
 *
 *  - Every method call is appended to `log` as { name, args }; `names()`, `count()`, `since()` read it.
 *  - Buffers keep real bytes (bufferData / bufferSubData / copyBufferSubData), so tests can read back arena contents
 *    (`bufferBytes`). Textures record their storage and every sub-image upload (`textures`).
 *  - Limits (`getParameter`) default to the WebGL2 guaranteed minimums and are overridable; extensions are opt-in; compile
 *    and link results, the parallel-compile completion flag and readPixels bytes are configurable.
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

export interface FakeGlOptions {
  limits?: Partial<FakeLimits>;
  /** Extension names getExtension returns (WEBGL_multi_draw returns an object whose calls are logged). */
  extensions?: readonly string[];
  /** Shader sources containing this text fail to compile (log = the text). */
  failCompileContaining?: string;
  /** Every program link fails. */
  failLink?: boolean;
  /** COMPLETION_STATUS_KHR answer (default true). */
  completion?: () => boolean;
  /** Bytes readPixels writes (default [255, 255, 255, 255]). */
  readPixelsBytes?: number[];
  /** checkFramebufferStatus result is incomplete. */
  incompleteFramebuffer?: boolean;
  /** Throw from the Nth texelFetch-style draw: used to test that a self-check exception is caught. */
  throwOnDrawArrays?: boolean;
}

export interface FakeObject {
  kind: string;
  id: number;
}

export interface FakeTexture extends FakeObject {
  /** texStorage2D/3D: [target, levels, internalFormat, width, height, depth?] */
  storage: unknown[] | null;
  /** texSubImage2D/3D calls: args as given (without the pixel source) plus the byte length of the source. */
  uploads: Array<{ target: unknown; level: number; x: number; y: number; z: number; w: number; h: number; d: number; bytes: number }>;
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
  /** Object lists, created/deleted. */
  created(kind: string): FakeObject[];
  deleted(kind: string): FakeObject[];
  setOptions(o: Partial<FakeGlOptions>): void;
}

const REAL: Record<string, number> = {
  POINTS: 0, TRIANGLES: 4, ZERO: 0, ONE: 1, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, FUNC_ADD: 0x8006,
  BACK: 0x0405, BLEND: 0x0be2, DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, SCISSOR_TEST: 0x0c11, STENCIL_TEST: 0x0b90, POLYGON_OFFSET_FILL: 0x8037,
  UNSIGNED_BYTE: 0x1401, UNSIGNED_INT: 0x1405, FLOAT: 0x1406, RGBA: 0x1908, TEXTURE_2D: 0x0de1, TEXTURE_2D_ARRAY: 0x8c1a, TEXTURE0: 0x84c0,
  ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, UNIFORM_BUFFER: 0x8a11, COPY_READ_BUFFER: 0x8f36, COPY_WRITE_BUFFER: 0x8f37,
  STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
  MAX_TEXTURE_SIZE: 0x0d33, MAX_ARRAY_TEXTURE_LAYERS: 0x88ff, MAX_UNIFORM_BLOCK_SIZE: 0x8a30, MAX_UNIFORM_BUFFER_BINDINGS: 0x8a2f,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c, MAX_TEXTURE_IMAGE_UNITS: 0x8872, UNIFORM_BUFFER_OFFSET_ALIGNMENT: 0x8a34,
  VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82, CURRENT_PROGRAM: 0x8b8d,
  FRAMEBUFFER_COMPLETE: 0x8cd5, INVALID_INDEX: 0xffffffff, VIEWPORT: 0x0ba2, ACTIVE_TEXTURE: 0x84e0, VERTEX_ARRAY_BINDING: 0x85b5,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8caa, TEXTURE_BINDING_2D: 0x8069,
  COMPLETION_STATUS_KHR: 0x91b1,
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
  const firstKind = new Map<FakeObject, 'element' | 'other'>();
  const textures: FakeTexture[] = [];
  const texBound = new Map<number, FakeTexture | null>();
  let activeUnit = REAL.TEXTURE0;
  const shaderSrc = new Map<FakeObject, string>();
  const multi = {
    multiDrawElementsWEBGL: (...args: unknown[]): void => { log.push({ name: 'multiDrawElementsWEBGL', args: args.map(snapshot) }); },
  };

  const methods: Record<string, (...a: unknown[]) => unknown> = {
    getParameter: (p) => {
      switch (p) {
        case REAL.MAX_TEXTURE_SIZE: return limits.maxTextureSize;
        case REAL.MAX_ARRAY_TEXTURE_LAYERS: return limits.maxArrayTextureLayers;
        case REAL.MAX_UNIFORM_BLOCK_SIZE: return limits.maxUniformBlockSize;
        case REAL.MAX_UNIFORM_BUFFER_BINDINGS: return limits.maxUniformBufferBindings;
        case REAL.MAX_VERTEX_TEXTURE_IMAGE_UNITS: return limits.maxVertexTextureImageUnits;
        case REAL.MAX_TEXTURE_IMAGE_UNITS: return limits.maxTextureImageUnits;
        case REAL.UNIFORM_BUFFER_OFFSET_ALIGNMENT: return limits.uniformBufferOffsetAlignment;
        case REAL.VIEWPORT: return new Int32Array([0, 0, 300, 150]);
        case REAL.ACTIVE_TEXTURE: return REAL.TEXTURE0;
        case REAL.TEXTURE_BINDING_2D: return null;
        default: return null;
      }
    },
    getExtension: (n) => {
      if (!(opts.extensions ?? []).includes(n as string)) return null;
      return n === 'WEBGL_multi_draw' ? multi : {};
    },
    createBuffer: () => make('buffer'),
    createTexture: () => { const t = make('texture') as FakeTexture; t.storage = null; t.uploads = []; t.params = {}; textures.push(t); return t; },
    createShader: () => make('shader'),
    createProgram: () => make('program'),
    createFramebuffer: () => make('framebuffer'),
    createVertexArray: () => make('vao'),
    deleteBuffer: (b) => { remove('buffer', b); buffers.delete(b as FakeObject); },
    deleteTexture: (t) => remove('texture', t),
    deleteShader: (s) => remove('shader', s),
    deleteProgram: (p) => remove('program', p),
    deleteFramebuffer: (f) => remove('framebuffer', f),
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
      bound.set(target as number, b);
    },
    bindBufferBase: (target, _i, buf) => { bound.set(target as number, buf as FakeObject | null); },
    bindBufferRange: (target, _i, buf) => { bound.set(target as number, buf as FakeObject | null); },
    bufferData: (target, sizeOrData) => {
      const b = bound.get(target as number);
      if (!b) return;
      buffers.set(b, typeof sizeOrData === 'number' ? new Uint8Array(sizeOrData) : new Uint8Array(byteLength(sizeOrData)).fill(0));
      if (typeof sizeOrData !== 'number') {
        const v = sizeOrData as ArrayBufferView;
        buffers.get(b)!.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      }
    },
    bufferSubData: (target, offset, data) => {
      const b = bound.get(target as number);
      const store = b ? buffers.get(b) : undefined;
      if (!store) throw new Error('fakeGl: bufferSubData on an unallocated buffer');
      const v = data as ArrayBufferView;
      if ((offset as number) + v.byteLength > store.length) throw new Error(`fakeGl: bufferSubData out of range (${offset} + ${v.byteLength} > ${store.length})`);
      store.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), offset as number);
    },
    copyBufferSubData: (rt, wt, ro, wo, size) => {
      const src = buffers.get(bound.get(rt as number)!);
      const dst = buffers.get(bound.get(wt as number)!);
      if (!src || !dst) throw new Error('fakeGl: copyBufferSubData on an unallocated buffer');
      dst.set(src.subarray(ro as number, (ro as number) + (size as number)), wo as number);
    },
    activeTexture: (u) => { activeUnit = u as number; },
    bindTexture: (target, tex) => { texBound.set(activeUnit * 0x100000 + (target as number), tex as FakeTexture | null); },
    texStorage2D: (...a) => { const t = texBound.get(activeUnit * 0x100000 + (a[0] as number)); if (t) t.storage = a; },
    texStorage3D: (...a) => { const t = texBound.get(activeUnit * 0x100000 + (a[0] as number)); if (t) t.storage = a; },
    texSubImage2D: (...a) => {
      const t = texBound.get(activeUnit * 0x100000 + (a[0] as number));
      t?.uploads.push({ target: a[0], level: a[1] as number, x: a[2] as number, y: a[3] as number, z: 0, w: a[4] as number, h: a[5] as number, d: 1, bytes: byteLength(a[8]) });
    },
    texSubImage3D: (...a) => {
      const t = texBound.get(activeUnit * 0x100000 + (a[0] as number));
      t?.uploads.push({ target: a[0], level: a[1] as number, x: a[2] as number, y: a[3] as number, z: a[4] as number, w: a[5] as number, h: a[6] as number, d: a[7] as number, bytes: byteLength(a[10]) });
    },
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
    getProgramParameter: (_p, pname) => {
      if (pname === REAL.COMPLETION_STATUS_KHR) return opts.completion ? opts.completion() : true;
      if (pname === REAL.LINK_STATUS) return !opts.failLink;
      return true;
    },
    getProgramInfoLog: () => (opts.failLink ? 'link failed (fake)' : ''),
    getUniformBlockIndex: (_p, name) => (name === 'Frame' ? 0 : name === 'Blocks' ? 1 : name === 'Check' ? 0 : REAL.INVALID_INDEX),
    getUniformLocation: (p, name) => ({ kind: 'uniformLocation', program: p, name }),
    checkFramebufferStatus: () => (opts.incompleteFramebuffer ? 0 : REAL.FRAMEBUFFER_COMPLETE),
    readPixels: (...a) => {
      const out = a[6] as Uint8Array;
      out.set(opts.readPixelsBytes ?? [255, 255, 255, 255]);
    },
    drawArrays: () => { if (opts.throwOnDrawArrays) throw new Error('fakeGl: drawArrays threw'); },
  };

  const target: Record<string, unknown> = {};
  const proxy = new Proxy(target, {
    get(_t, prop: string | symbol) {
      if (typeof prop === 'symbol') return undefined;
      if (/^[A-Z][A-Z0-9_]*$/.test(prop)) {
        let v = consts.get(prop);
        if (v === undefined) { v = nextConst++; consts.set(prop, v); }
        return v;
      }
      return (...args: unknown[]): unknown => {
        log.push({ name: prop, args: args.map(snapshot) });
        const h = methods[prop];
        return h ? h(...args) : undefined;
      };
    },
  });

  return {
    gl: proxy as unknown as WebGL2RenderingContext,
    log,
    limits,
    names: (from = 0) => log.slice(from).map((c) => c.name),
    count: (name, from = 0) => log.slice(from).filter((c) => c.name === name).length,
    since: (from) => log.slice(from),
    bufferBytes: (b) => buffers.get(b as FakeObject),
    textures,
    created: (kind) => createdObjs.get(kind) ?? [],
    deleted: (kind) => deletedObjs.get(kind) ?? [],
    setOptions: (o) => { opts = { ...opts, ...o }; },
  };
}
