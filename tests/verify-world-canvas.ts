/**
 * C13b - the world canvas (scene/WorldCanvas.ts): a plain `canvas.getContext('webgl2')` that acgl2 owns, three-free.
 *
 * The context attributes, the extension request list and the size arithmetic are GOLDEN: read from three r186's WebGLRenderer constructor, `setSize`,
 * `setPixelRatio` and `getDrawingBufferSize` (the code this class replaced), not from this class. The page's context loss/restore depends on
 * `preventDefault` of `webglcontextlost` (without it the browser never restores the context), so that is pinned too.
 */
import { describe, it, expect } from 'vitest';
import { CompileTrace, ProgramKindLog, feedCompileTraceFromWorld } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { WorldCanvas, worldContextAttributes, WORLD_CONTEXT_EXTENSIONS, type WorldCanvasElement } from '../packages/renderer/src/scene/WorldCanvas.js';

type Listener = (e: { preventDefault(): void }) => void;

function fakeCanvas(opts: { fail?: 'both' | 'attrs' } = {}) {
  const listeners = new Map<string, Listener[]>();
  const log: string[] = [];
  const requested: string[] = [];
  let attrs: unknown = null;
  const gl = {
    getExtension: (n: string) => { requested.push(n); return n === 'EXT_texture_filter_anisotropic' ? { MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff } : {}; },
    getParameter: (p: number) => (p === 0x84ff ? 16 : 0),
  };
  const canvas = {
    width: 300, height: 150, style: { width: '', height: '' },
    getContext(id: string, a?: unknown) {
      log.push(`getContext ${id}${a ? ' attrs' : ''}`);
      if (id !== 'webgl2') return null;
      if (a) { attrs = a; return opts.fail ? null : gl; }
      return opts.fail === 'both' ? null : gl;
    },
    addEventListener(t: string, fn: Listener) { log.push(`add ${t}`); listeners.set(t, [...(listeners.get(t) ?? []), fn]); },
    removeEventListener(t: string, fn: Listener) { log.push(`remove ${t}`); listeners.set(t, (listeners.get(t) ?? []).filter((f) => f !== fn)); },
  } as unknown as WorldCanvasElement;
  return { canvas, listeners, log, requested, attrs: () => attrs };
}

describe('WorldCanvas: the context three used to create (golden attributes from three r186)', () => {
  it('creates a webgl2 context with exactly the attributes three\'s WebGLRenderer constructor passed (antialias on)', () => {
    const f = fakeCanvas();
    new WorldCanvas(f.canvas, true);
    // WebGLRenderer.js r186: alpha always true (its `alpha` option only drives the clear alpha), depth true, stencil (SceneManager passed true), antialias,
    // premultipliedAlpha true, preserveDrawingBuffer false, powerPreference 'default', failIfMajorPerformanceCaveat false.
    expect(f.attrs()).toEqual({
      alpha: true, depth: true, stencil: true, antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'default', failIfMajorPerformanceCaveat: false,
    });
  });

  it('the antialias flag is the only attribute that varies (a software GPU turns MSAA off)', () => {
    expect(worldContextAttributes(false)).toEqual({ ...worldContextAttributes(true), antialias: false });
    const f = fakeCanvas();
    new WorldCanvas(f.canvas, false);
    expect((f.attrs() as { antialias: boolean }).antialias).toBe(false);
  });

  it('requests the extensions three\'s WebGLExtensions.init asked for, in its order, on the created context', () => {
    const f = fakeCanvas();
    new WorldCanvas(f.canvas, true);
    expect(WORLD_CONTEXT_EXTENSIONS).toEqual([
      'EXT_color_buffer_float', 'WEBGL_clip_cull_distance', 'OES_texture_float_linear', 'EXT_color_buffer_half_float', 'WEBGL_multisampled_render_to_texture', 'WEBGL_render_shared_exponent',
    ]);
    expect(f.requested).toEqual([...WORLD_CONTEXT_EXTENSIONS]);
  });

  it('the loss and creation-error listeners are registered BEFORE the context is created (three.js #12753)', () => {
    const f = fakeCanvas();
    new WorldCanvas(f.canvas, true);
    expect(f.log.slice(0, 3)).toEqual(['add webglcontextlost', 'add webglcontextcreationerror', 'getContext webgl2 attrs']);
  });

  it('a lost context is cancelled (preventDefault), which is what lets the browser fire webglcontextrestored', () => {
    const f = fakeCanvas();
    new WorldCanvas(f.canvas, true);
    let prevented = 0;
    for (const fn of f.listeners.get('webglcontextlost') ?? []) fn({ preventDefault: () => { prevented++; } });
    expect(prevented).toBe(1);
  });

  it('dispose removes both listeners', () => {
    const f = fakeCanvas();
    const w = new WorldCanvas(f.canvas, true);
    w.dispose();
    expect(f.listeners.get('webglcontextlost')).toEqual([]);
    expect(f.listeners.get('webglcontextcreationerror')).toEqual([]);
  });

  it('no WebGL2 context: throws (the page shows its boot notice) and leaves no listener behind', () => {
    const f = fakeCanvas({ fail: 'both' });
    expect(() => new WorldCanvas(f.canvas, true)).toThrow(/WebGL2 context/);
    expect(f.listeners.get('webglcontextlost')).toEqual([]);
    const g = fakeCanvas({ fail: 'attrs' });
    expect(() => new WorldCanvas(g.canvas, true)).toThrow(/world attributes/);
  });
});

describe('WorldCanvas: size, pixel ratio and anisotropy (golden arithmetic from three r186 setSize / setPixelRatio / getDrawingBufferSize)', () => {
  it('setSize writes floor(size * ratio) into the buffer and the CSS size into the style', () => {
    const f = fakeCanvas();
    const w = new WorldCanvas(f.canvas, true);
    w.setPixelRatio(1.5);
    w.setSize(801, 451);
    expect([f.canvas.width, f.canvas.height]).toEqual([1201, 676]); // floor(801*1.5)=1201, floor(451*1.5)=676
    expect([f.canvas.style.width, f.canvas.style.height]).toEqual(['801px', '451px']);
  });

  it('setPixelRatio re-sizes the buffer for the current CSS size and never touches the style (setSize(w, h, false))', () => {
    const f = fakeCanvas();
    const w = new WorldCanvas(f.canvas, true);
    w.setSize(640, 360);
    w.setPixelRatio(0.75);
    expect([f.canvas.width, f.canvas.height]).toEqual([480, 270]);
    expect([f.canvas.style.width, f.canvas.style.height]).toEqual(['640px', '360px']);
    expect(w.getPixelRatio()).toBe(0.75);
  });

  it('setSize(w, h, false) leaves the style alone', () => {
    const f = fakeCanvas();
    const w = new WorldCanvas(f.canvas, true);
    w.setSize(64, 32, false);
    expect([f.canvas.width, f.canvas.height]).toEqual([64, 32]);
    expect(f.canvas.style.width).toBe('');
  });

  it('getDrawingBufferSize is the floored CSS size times the ratio, written into the caller\'s object', () => {
    const f = fakeCanvas();
    const w = new WorldCanvas(f.canvas, true);
    w.setPixelRatio(2 / 3);
    w.setSize(1000, 500);
    const out = { x: 0, y: 0 };
    expect(w.getDrawingBufferSize(out)).toBe(out);
    expect(out).toEqual({ x: 666, y: 333 }); // floor(666.67), floor(333.33)
  });

  it('getMaxAnisotropy reads the extension\'s device cap once, 0 without the extension', () => {
    const w = new WorldCanvas(fakeCanvas().canvas, true);
    expect(w.getMaxAnisotropy()).toBe(16);
    const none = fakeCanvas();
    const noExt = new WorldCanvas({
      ...none.canvas,
      getContext: () => ({ getExtension: () => null, getParameter: () => 99 }),
      addEventListener: () => undefined, removeEventListener: () => undefined,
    } as unknown as WorldCanvasElement, true);
    expect(noExt.getMaxAnisotropy()).toBe(0);
  });
});

describe('WorldCanvas.stats: the GL object counters the perf tools read (F1 of the #677 review: the replacement for three\'s renderer.info.programs / info.memory.textures)', () => {
  /** A canvas whose context object has the create / delete / link calls the counters wrap (plain objects stand for GL handles). */
  function glCanvas() {
    const f = fakeCanvas();
    const gl = (f.canvas.getContext('webgl2', worldContextAttributes(true)) as unknown) as Record<string, unknown>;
    // The canvas records a program's sources as they are handed to GL; it never reads them back (that waits for every queued link).
    const asked: string[] = [];
    Object.assign(gl, {
      VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30,
      createProgram: () => ({ p: true }), deleteProgram: () => {}, linkProgram: () => {},
      createTexture: () => ({ t: true }), deleteTexture: () => {}, createBuffer: () => ({ b: true }), deleteBuffer: () => {},
      createShader: (type: number) => ({ type }), shaderSource: () => {}, attachShader: () => {},
      getAttachedShaders: () => { asked.push('getAttachedShaders'); return []; }, getShaderSource: () => { asked.push('getShaderSource'); return ''; },
      getShaderParameter: () => { asked.push('getShaderParameter'); return 0; },
    });
    const wc = new WorldCanvas(f.canvas, true);
    const g = gl as unknown as { createProgram(): object; linkProgram(p: object): void; deleteProgram(p: object): void; createTexture(): object; deleteTexture(t: object): void; createBuffer(): object; deleteBuffer(b: object): void };
    const s = gl as unknown as { createShader(type: number): object; shaderSource(sh: object, src: string): void; attachShader(p: object, sh: object): void };
    const program = (vs: string, fs: string) => {
      const p = g.createProgram();
      for (const [type, src] of [[0x8b31, vs], [0x8b30, fs]] as const) { const sh = s.createShader(type); s.shaderSource(sh, src); s.attachShader(p, sh); }
      return p;
    };
    return { wc, g, f, program, asked };
  }

  it('counts live and created programs, textures and buffers across create and delete (a delete of something never created counts nothing)', () => {
    const { wc, g, program, asked } = glCanvas();
    const p1 = program('#version 300 es\nvoid main(){}', 'f1'), p2 = program('void main(){/*2*/}', 'f2');
    g.linkProgram(p1); g.linkProgram(p2);
    expect(asked).toEqual([]);
    const t = g.createTexture(), b1 = g.createBuffer(), b2 = g.createBuffer();
    expect([wc.stats.programs, wc.stats.programsCreated, wc.stats.textures, wc.stats.buffers]).toEqual([2, 2, 1, 2]);
    g.deleteProgram(p1); g.deleteTexture(t); g.deleteBuffer(b1);
    g.deleteBuffer({ stranger: true }); g.deleteTexture({ stranger: true });
    expect([wc.stats.programs, wc.stats.programsCreated, wc.stats.textures, wc.stats.texturesCreated, wc.stats.buffers, wc.stats.buffersCreated]).toEqual([1, 2, 0, 1, 1, 2]);
    g.deleteBuffer(b1); // a double delete counts once
    expect(wc.stats.buffers).toBe(1);
    expect(b2).toBeTruthy();
  });

  it('programList() has the shape of three\'s info.programs (id, name, key); the log carries each link and delete in order, with a source-hash name', () => {
    const { wc, g, program } = glCanvas();
    const p1 = program('#version 300 es\nprecision highp float;\nvoid main(){ gl_Position = vec4(0); }', 'aaaa');
    g.linkProgram(p1);
    const list = wc.stats.programList();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 1, name: expect.stringMatching(/^glsl-[0-9a-f]{8}$/), key: 'shaders:76/4' });
    const p2 = program('void main(){ gl_Position = vec4(1); }', 'aaaa');
    g.linkProgram(p2);
    const again = program('#version 300 es\nprecision highp float;\nvoid main(){ gl_Position = vec4(0); }', 'aaaa');
    g.linkProgram(again);
    const names = wc.stats.programList().map((x) => x.name);
    expect(names[2]).toBe(names[0]); // the same sources, the same name (a stable hash, so two runs line up)
    expect(names[1]).not.toBe(names[0]);
    g.deleteProgram(p2); g.deleteProgram(again);
    g.deleteProgram(p1);
    expect(wc.stats.programList()).toEqual([]);
    expect(wc.stats.programEvents.map((e) => `${e.op}${e.id}`)).toEqual(['+1', '+2', '+3', '-2', '-3', '-1']);
  });

  it('a context loss zeroes the live counts (the objects are gone) and keeps the created totals', () => {
    const f = glCanvas();
    const p = f.program('v', 'f'); f.g.linkProgram(p); const tex = f.g.createTexture(), buf = f.g.createBuffer();
    for (const fn of f.f.listeners.get('webglcontextlost') ?? []) fn({ preventDefault() {} });
    expect([f.wc.stats.programs, f.wc.stats.textures, f.wc.stats.buffers]).toEqual([0, 0, 0]);
    expect([f.wc.stats.programsCreated, f.wc.stats.texturesCreated, f.wc.stats.buffersCreated]).toEqual([1, 1, 1]);
    expect(f.wc.stats.programList()).toEqual([]);
    f.g.deleteTexture(tex); f.g.deleteBuffer(buf); f.g.deleteProgram(p); // handles from before the loss: already gone, counted as nothing
    expect([f.wc.stats.programs, f.wc.stats.textures, f.wc.stats.buffers]).toEqual([0, 0, 0]);
  });

  it('observePrograms: replays the programs already linked, then every new link; an unsubscribed or a throwing observer does not break the others', () => {
    const { wc, g, program } = glCanvas();
    const p1 = program('v1', 'f1'); g.linkProgram(p1);
    const seen: string[] = [], late: string[] = [];
    const off = wc.stats.observePrograms((p) => { seen.push(`${p.type}|${p.name}|${p.cacheKey}`); });
    expect(seen).toHaveLength(1); // the replay
    expect(seen[0]).toMatch(/^\|glsl-[0-9a-f]{8}\|shaders:2\/2$/);
    wc.stats.observePrograms(() => { throw new Error('observer exploded'); });
    wc.stats.observePrograms((p) => { late.push(p.name); });
    g.linkProgram(g.createProgram()); // never attached shaders: still a link (empty sources)
    g.linkProgram(program('v2', 'f2'));
    expect(seen).toHaveLength(3);
    expect(late).toHaveLength(3); // the late observer got the replay of p1 plus the two new links
    off();
    g.linkProgram(program('v3', 'f3'));
    expect(seen).toHaveLength(3);
    expect(late).toHaveLength(4);
  });

  it('a program linked through the world canvas reaches the compile trace and the first_minute program-kind log (main.ts wiring: feedCompileTraceFromWorld)', () => {
    const { wc, g, program } = glCanvas();
    const trace = new CompileTrace(250, 5);
    const kinds = new ProgramKindLog(() => {});
    trace.kinds = kinds;
    feedCompileTraceFromWorld(wc.stats, trace);
    trace.frameBegin();
    g.linkProgram(program('vertex A', 'fragment A'));
    g.linkProgram(program('vertex B', 'fragment B'));
    trace.frameEnd({ at: 0, workMs: 5, warmupMs: 0, renderMs: 5, covered: false, worldHidden: false, tunnelState: 0, warm: 'idle' });
    expect(trace.frames).toHaveLength(1); // a frame that created programs is kept even when short
    expect(trace.frames[0].programs).toHaveLength(2);
    for (const label of trace.frames[0].programs) expect(label).toMatch(/^glsl-[0-9a-f]{8}:[0-9a-f]{8}$/);
    const notes = kinds.drain(false);
    expect(notes).toHaveLength(2);
    for (const n of notes) expect(n.label).toMatch(/^glsl-[0-9a-f]{8}:$/);
    expect(notes[0].label).not.toBe(notes[1].label); // different sources, different kinds
    feedCompileTraceFromWorld(null, trace); // no world canvas / no trace: nothing to wire, no throw
    feedCompileTraceFromWorld(wc.stats, null);
  });

  it('F-A (re-review of 6c3508b7): with NO compile trace (a deployed bundle) and ?diag=1 on, each linked program still reaches the program-kind log; with diagnostics off nothing is wired', () => {
    const on = glCanvas();
    const kindsOn = new ProgramKindLog(() => {});
    feedCompileTraceFromWorld(on.wc.stats, null, kindsOn, true);
    on.g.linkProgram(on.program('vertex A', 'fragment A'));
    on.g.linkProgram(on.program('vertex B', 'fragment B'));
    const notes = kindsOn.drain(false);
    expect(notes).toHaveLength(2);
    for (const n of notes) expect(n).toEqual({ label: expect.stringMatching(/^glsl-[0-9a-f]{8}:$/), content: null });
    const off = glCanvas();
    const kindsOff = new ProgramKindLog(() => {});
    feedCompileTraceFromWorld(off.wc.stats, null, kindsOff, false);
    off.g.linkProgram(off.program('vertex A', 'fragment A'));
    expect(kindsOff.drain(false)).toEqual([]);
    // With a trace, the trace owns the feed (trace.kinds), so the log is not noted twice.
    const both = glCanvas();
    const trace = new CompileTrace(250, 5), kindsT = new ProgramKindLog(() => {});
    trace.kinds = kindsT;
    feedCompileTraceFromWorld(both.wc.stats, trace, kindsT, true);
    both.g.linkProgram(both.program('vertex A', 'fragment A'));
    expect(kindsT.drain(false)).toHaveLength(1);
  });

  it('a context object without the create / delete calls (a smoke fake) still constructs and simply counts nothing', () => {
    const f = fakeCanvas();
    const wc = new WorldCanvas(f.canvas, true);
    expect([wc.stats.programs, wc.stats.textures, wc.stats.buffers]).toEqual([0, 0, 0]);
  });
});
