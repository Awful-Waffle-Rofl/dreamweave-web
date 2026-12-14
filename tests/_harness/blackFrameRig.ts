/**
 * Test rig for the black-frame watcher (dreamweave/perf/blackFrame*.ts): a fake WebGL2 context whose "canvas" is a function of
 * (x, y), a fake renderer that draws into it, the REAL SceneManager, and a fake page environment with listener counters and a
 * hand-run microtask. No browser, no three.js GL.
 */
import * as THREE from 'three';
import { SceneManager } from '../../packages/renderer/src/scene/SceneManager.js';
import type { WorldCanvas } from '../../packages/renderer/src/scene/WorldCanvas.js';
import { createBlackFrameControl, type BlackFrameControl, type BlackFrameEnv, type BlackFramePage, type BlackFrameRenderer, type BlackFrameSceneHost } from '../../packages/renderer/src/dreamweave/perf/blackFrameInstall.js';
import type { SamplerGL } from '../../packages/renderer/src/dreamweave/perf/blackFrameSampler.js';

export type Pixel = readonly [number, number, number, number];

/** A fake WebGL2 context: readPixels fills the bound pack buffer from `frame(x, y)`, fences signal on demand. */
export class FakeGL implements SamplerGL {
  readonly PIXEL_PACK_BUFFER = 0x88eb;
  readonly STREAM_READ = 0x88e1;
  readonly RGBA = 0x1908;
  readonly UNSIGNED_BYTE = 0x1401;
  readonly SYNC_GPU_COMMANDS_COMPLETE = 0x9117;
  readonly ALREADY_SIGNALED = 0x911a;
  readonly CONDITION_SATISFIED = 0x911c;
  readonly TIMEOUT_EXPIRED = 0x911b;
  readonly SYNC_FLUSH_COMMANDS_BIT = 1;
  /** What the default framebuffer holds: the test sets it. Read at readPixels time, like the real buffer. */
  frame: (x: number, y: number) => Pixel = () => [0, 0, 0, 255];
  lost = false;
  /** When true every fence is already signalled; otherwise a test calls signalAll(). */
  autoSignal = true;
  /** Every GL call, in order, by name. */
  readonly calls: string[] = [];
  readonly rowsRead: Array<{ x: number; y: number; w: number; h: number; offset: number }> = [];
  bufferDataCalls = 0;
  deleted = { buffers: 0, syncs: 0 };
  protected bound: object | null = null;
  protected readonly data = new Map<object, Uint8Array>();
  private readonly signalled = new Set<object>();
  private readonly live = new Set<object>();
  /** Set by the host rig so readPixels knows the drawing-buffer size. */
  width = 0;
  height = 0;
  /** The canvas whose size the drawing buffer follows (the rig sets it), and an optional clamp below it (a browser limit). */
  canvasSize: { width: number; height: number } | null = null;
  clampTo: { w: number; h: number } | null = null;
  get drawingBufferWidth(): number { return this.clampTo ? this.clampTo.w : (this.canvasSize ? this.canvasSize.width : this.width); }
  get drawingBufferHeight(): number { return this.clampTo ? this.clampTo.h : (this.canvasSize ? this.canvasSize.height : this.height); }
  /** A context loss that destroys every object created before it (a restore starts with none). */
  invalidateObjects(): void { this.data.clear(); this.live.clear(); this.signalled.clear(); this.bound = null; }

  createBuffer(): unknown { this.calls.push('createBuffer'); const b = {}; this.data.set(b, new Uint8Array(0)); return b; }
  deleteBuffer(b: unknown): void { this.calls.push('deleteBuffer'); this.deleted.buffers++; this.data.delete(b as object); }
  bindBuffer(target: number, b: unknown): void { this.calls.push(`bindBuffer:${target === this.PIXEL_PACK_BUFFER ? 'pack' : target}:${b ? 'buf' : 'null'}`); this.bound = (b as object | null); }
  bufferData(_t: number, size: number): void { this.calls.push('bufferData'); this.bufferDataCalls++; if (this.bound) this.data.set(this.bound, new Uint8Array(size)); }
  readPixels(x: number, y: number, w: number, h: number, _f: number, _t: number, offset: number): void {
    this.calls.push('readPixels');
    this.rowsRead.push({ x, y, w, h, offset });
    const buf = this.bound ? this.data.get(this.bound) : undefined;
    if (!buf) throw new Error('readPixels with no pack buffer bound (a synchronous read would stall the pipeline)');
    for (let i = 0; i < w; i++) {
      const p = this.frame(x + i, y);
      const o = offset + i * 4;
      buf[o] = p[0]; buf[o + 1] = p[1]; buf[o + 2] = p[2]; buf[o + 3] = p[3];
    }
  }
  fenceSync(): unknown {
    this.calls.push('fenceSync');
    const s = {};
    this.live.add(s);
    if (this.autoSignal) this.signalled.add(s);
    return s;
  }
  /** [flags, timeout] of every clientWaitSync: the watcher must never wait (timeout 0). */
  readonly waitArgs: Array<[number, number]> = [];
  clientWaitSync(s: unknown, flags = 0, timeout = -1): number { this.calls.push('clientWaitSync'); this.waitArgs.push([flags, timeout]); return this.signalled.has(s as object) ? this.ALREADY_SIGNALED : this.TIMEOUT_EXPIRED; }
  deleteSync(s: unknown): void { this.calls.push('deleteSync'); this.deleted.syncs++; this.live.delete(s as object); this.signalled.delete(s as object); }
  getBufferSubData(_t: number, src: number, dst: Uint8Array, dstOffset: number, length: number): void {
    this.calls.push('getBufferSubData');
    const buf = this.bound ? this.data.get(this.bound) : undefined;
    if (!buf) throw new Error('getBufferSubData with no pack buffer bound');
    dst.set(buf.subarray(src, src + length), dstOffset);
  }
  isContextLost(): boolean { return this.lost; }
  signalAll(): void { for (const s of this.live) this.signalled.add(s); }
  get boundBuffer(): object | null { return this.bound; }
  get liveSyncs(): number { return this.live.size; }
}

/**
 * A GL whose calls are as cheap as no-ops and allocate nothing: the pack buffer holds a fixed bright frame, every fence is one shared
 * object already signalled, nothing is recorded. For allocation and cost measurements of the watcher's own JS (FakeGL records every call).
 */
export class LeanGL extends FakeGL {
  private pack: Uint8Array = new Uint8Array(0);
  private readonly fence = {};
  private readonly buf = {};
  constructor(private readonly value = 130) { super(); }
  override createBuffer(): unknown { return this.buf; }
  override deleteBuffer(): void { /* none */ }
  override bindBuffer(): void { /* none */ }
  override bufferData(_t: number, size: number): void { if (this.pack.length < size) this.pack = new Uint8Array(size).fill(this.value); }
  override readPixels(): void { /* the pack buffer already holds the frame */ }
  override fenceSync(): unknown { return this.fence; }
  override clientWaitSync(): number { return this.ALREADY_SIGNALED; }
  override deleteSync(): void { /* none */ }
  // A loop, not dst.set(pack.subarray(...)): a subarray view is itself a heap allocation, and this class exists to measure the watcher's allocations, not the fake's.
  override getBufferSubData(_t: number, src: number, dst: Uint8Array, dstOffset: number, length: number): void { for (let i = 0; i < length; i++) dst[dstOffset + i] = this.pack[src + i]; }
  override signalAll(): void { /* none */ }
}

export interface RigCanvas {
  width: number; height: number;
  style: { visibility: string };
  listeners: Map<string, Set<() => void>>;
  addEventListener(t: string, fn: () => void): void;
  removeEventListener(t: string, fn: () => void): void;
}

function fakeTarget(): { listeners: Map<string, Set<() => void>>; addEventListener(t: string, fn: () => void): void; removeEventListener(t: string, fn: () => void): void; count(): number } {
  const listeners = new Map<string, Set<() => void>>();
  return {
    listeners,
    addEventListener(t, fn) { let s = listeners.get(t); if (!s) listeners.set(t, (s = new Set())); s.add(fn); },
    removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
    count() { let n = 0; for (const s of listeners.values()) n += s.size; return n; },
  };
}

export interface Rig {
  sm: SceneManager;
  gl: FakeGL;
  canvas: RigCanvas & ReturnType<typeof fakeTarget>;
  win: ReturnType<typeof fakeTarget> & { innerWidth: number; innerHeight: number };
  doc: ReturnType<typeof fakeTarget> & { visibilityState: string; body: { children: unknown[] } | null };
  renderer: Omit<BlackFrameRenderer, 'info'> & { renders: number; throwOnRender: boolean; pixelRatioCalls: number; render(s: THREE.Object3D, c: THREE.Camera): void; info: { render: { calls: number; triangles: number; frame: number }; memory: { textures: number }; programs: unknown[] } };
  page: BlackFramePage & { covering: boolean; worldHidden: boolean; revealPending: boolean; busy: boolean; state: number; epoch: number };
  control: BlackFrameControl;
  warns: string[];
  /** Microtasks scheduled and not yet run. */
  pendingMicrotasks(): number;
  microtasksQueued: number;
  runMicrotasks(): void;
  /** The scene colour the fake renderer draws; a function of (x, y) like the real canvas. */
  scene: { color: Pixel };
  /** One rAF callback: the world draw (or skip), then the microtask a browser runs when the callback returns, then the GPU catching up. */
  frame(opts?: { skip?: 'portal' | 'beat' | 'warm'; between?: () => void }): void;
}

/** A rig around the REAL SceneManager. The control is created but NOT enabled. */
export function makeRig(opts: { width?: number; height?: number; now?: () => number; gl?: FakeGL } = {}): Rig {
  const gl = opts.gl ?? new FakeGL();
  const canvas = Object.assign(fakeTarget(), { width: opts.width ?? 640, height: opts.height ?? 360, style: { visibility: 'visible' } }) as RigCanvas & ReturnType<typeof fakeTarget>;
  gl.width = canvas.width;
  gl.height = canvas.height;
  gl.canvasSize = canvas;
  const scene = { color: [128, 128, 128, 255] as Pixel };
  gl.frame = () => scene.color;
  const renderer = {
    domElement: canvas,
    renders: 0, throwOnRender: false, pixelRatioCalls: 0,
    getPixelRatio: () => 1,
    setPixelRatio(_v: number) { renderer.pixelRatioCalls++; },
    getRenderTarget: () => null,
    getContext: () => gl,
    info: { render: { calls: 0, triangles: 0, frame: 0 }, memory: { textures: 0 }, programs: [] },
    // THREE's WebGLRenderer.render: one info.render.frame per call
    render(_s: THREE.Object3D, _c: THREE.Camera) {
      if (renderer.throwOnRender) throw new Error('shader exploded');
      renderer.renders++;
      renderer.info.render.frame++;
      renderer.info.render.calls = 120;
      renderer.info.render.triangles = 50000;
    },
    autoClear: true, toneMapping: 0, setClearColor() { /* unused */ },
  } as unknown as Rig['renderer'];
  const sm = new SceneManager();
  sm.renderer = renderer as unknown as WorldCanvas;
  sm.worldDrawHook = (rr, s) => { (rr as unknown as Rig['renderer']).render(s, undefined as unknown as THREE.Camera); }; // stands in for acgl2's hook: the only world draw
  const win = Object.assign(fakeTarget(), { innerWidth: canvas.width, innerHeight: canvas.height });
  const doc = Object.assign(fakeTarget(), { visibilityState: 'visible', body: { children: [] as unknown[] } as { children: unknown[] } | null });
  const page = { covering: false, worldHidden: false, revealPending: false, busy: false, state: 0, epoch: 0 } as unknown as Rig['page'];
  Object.assign(page, {
    worldHiddenByPortalSpace: () => page.worldHidden,
    portalSpaceCovering: () => page.covering,
    portalTunnelRevealPending: () => page.revealPending,
    teleportBusy: () => page.busy,
    portalState: () => page.state,
    gfx: () => null,
    gfxAllocEpoch: () => page.epoch,
  });
  const warns: string[] = [];
  let pending: (() => void) | null = null;
  const rig = { sm, gl, canvas, win, doc, renderer, page, warns, scene, microtasksQueued: 0 } as unknown as Rig;
  const env: BlackFrameEnv = {
    now: opts.now ?? (() => { let t = 0; return () => (t += 16.6); })(),
    microtask: (fn) => { rig.microtasksQueued++; if (pending) throw new Error('two microtasks scheduled in one frame'); pending = fn; },
    win, doc: doc as unknown as BlackFrameEnv['doc'],
    overlay: {},
    warn: (line) => { warns.push(line); },
    clock: () => new Date(Date.UTC(2026, 11, 8, 12, 0, 0)),
  };
  rig.control = createBlackFrameControl(sm as unknown as BlackFrameSceneHost, page, env);
  rig.pendingMicrotasks = () => (pending ? 1 : 0);
  rig.runMicrotasks = () => { const f = pending; pending = null; f?.(); };
  rig.frame = (o = {}) => {
    if (o.skip === 'portal') { page.worldHidden = true; page.covering = true; sm.skipDraw(); }
    else if (o.skip === 'beat') { doc.visibilityState = 'hidden'; sm.skipDraw(); }
    else if (o.skip === 'warm') { sm.skipDraw(); renderer.info.render.frame++; }
    else sm.render();
    o.between?.();
    rig.runMicrotasks();
    gl.signalAll();
  };
  return rig;
}
