/**
 * C13b - the world canvas (scene/WorldCanvas.ts): a plain `canvas.getContext('webgl2')` that acgl2 owns, three-free.
 *
 * The context attributes, the extension request list and the size arithmetic are GOLDEN: read from three r186's WebGLRenderer constructor, `setSize`,
 * `setPixelRatio` and `getDrawingBufferSize` (the code this class replaced), not from this class. The page's context loss/restore depends on
 * `preventDefault` of `webglcontextlost` (without it the browser never restores the context), so that is pinned too.
 */
import { describe, it, expect } from 'vitest';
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
