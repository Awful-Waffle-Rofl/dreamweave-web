/**
 * A real THREE.WebGLRenderer on the recording stub context (tests/_harness/stubGl.ts) with a DEPTH MODEL behind it: no rasteriser, but every draw is
 * tested against a per-region depth buffer using the GL state three actually set (depthTest, depthFunc, depthMask, colorMask, cull face, stencil
 * func), and occlusion queries answer from that. So a test of the visibility sweep exercises the real material-to-GL-state path (the sweep changes a
 * material's colorWrite / depthWrite / depthFunc / depthTest and three turns that into GL calls) and only the rasterisation is a model.
 *
 * Each drawn object declares what the rasteriser would do in `userData.m`: { depth, px, cover, back }. depth is the fragment depth (smaller is nearer),
 * px names the screen region its fragments land in (each region has its own depth buffer value, so independent objects do not occlude each other),
 * cover false means it covers no sample (outside the view, under a pixel), back true means a back face (culled when face culling is on).
 * The sweep's own control meshes carry no model: CONTROL_MODEL gives them one by name.
 */
import * as THREE from 'three';
import { createStubGl } from './stubGl.ts';

export interface DrawModel {
  depth: number; px?: string; cover?: boolean; back?: boolean;
  /** The fragment depth of this draw is `depth + drift` when it is drawn WITHOUT a negative polygon offset, so EQUAL against its own pre-pass depth misses (a precision failure). */
  drift?: number;
  /** A false zero: occlusion queries never see the draw, the image does. */
  blind?: boolean;
}

export interface DepthModelOptions {
  /** sync: a query answers as soon as it ends (default). late: it becomes available when the NEXT frame() starts, QUERY_RESULT is null before. never: never available. */
  queries?: 'sync' | 'late' | 'never';
  /** late: frames a query needs to become available after the frame it ended in (default 1). */
  latency?: number;
  /** Render the frames into a render target with this many MSAA samples (the game's scene target), not the canvas. */
  samples?: number;
  /** Expose EXT_disjoint_timer_query_webgl2: TIME_ELAPSED queries answer 1.5 ms each. */
  timer?: boolean;
  /** With timer: every timer read reports GPU_DISJOINT_EXT. */
  disjoint?: boolean;
}

/** The control meshes the sweep adds, by name: where they land and how deep (corners are separate regions so the controls do not interfere). */
export const CONTROL_MODEL: Record<string, DrawModel> = {
  vc_control_offscreen: { depth: 0.5, cover: false },
  vc_control_fullscreen: { depth: 0.0, px: 'c' },
  vc_control_depthpass: { depth: 0.0005, px: 'c' },
  vc_control_depthoccluder: { depth: 0.001, px: 'tr' },
  vc_control_depthoccluded: { depth: 0.005, px: 'tr' },
  vc_control_stencilfail: { depth: 0.0, px: 'c' },
  vc_control_pp_far: { depth: 0.006, px: 'br' },
  vc_control_pp_near: { depth: 0.001, px: 'br' },
  vc_control_face_a: { depth: 0.0, px: 'bl' },
  vc_control_face_b: { depth: 0.0, px: 'bl', back: true },
  vc_control_thin: { depth: 0.0, px: 'tl' },
};

export interface DepthModelRig {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Every draw the model saw, in order: what was drawn and with which state. */
  draws: Array<{ name: string; inQuery: boolean; depthTest: boolean; depthMask: boolean; depthFunc: string; colorMask: boolean; sampled: boolean }>;
  /** Region -> name of the object whose fragments were last written to colour there. */
  image: Map<string, string>;
  /** Add a unit box with a model. */
  mesh(name: string, model: DrawModel, renderOrder?: number, material?: THREE.Material): THREE.Mesh;
  /** One frame: ages the late queries, binds the game target, then runs `draw` (default: one render of the scene). */
  frame(draw?: () => void): Promise<void>;
  /** The window each region's sample point lies in, for a scissor test: region -> [x, y] in the 64x64 target (origin bottom left). */
  /** The render target the frames go to (null: the canvas). */
  target: THREE.WebGLRenderTarget | null;
  /** Region -> stencil value last written there. */
  stencil: Map<string, number>;
}

export function createDepthModelRig(opts: DepthModelOptions = {}): DepthModelRig {
  const stub = createStubGl(64, 64);
  const g = stub.gl as unknown as Record<string, number> & WebGL2RenderingContext;
  const cmpName = new Map<number, string>([[g.NEVER, 'NEVER'], [g.LESS, 'LESS'], [g.EQUAL, 'EQUAL'], [g.LEQUAL, 'LEQUAL'], [g.GREATER, 'GREATER'], [g.NOTEQUAL, 'NOTEQUAL'], [g.GEQUAL, 'GEQUAL'], [g.ALWAYS, 'ALWAYS']]);
  const st = { zeroRange: false, scissorOn: false, scissor: [0, 0, 64, 64], depthTest: false, depthMask: true, depthFunc: 'LESS', colorMask: true, cull: false, stencil: false, stencilFunc: 'ALWAYS', stencilRef: 0, stencilWriteMask: 0xff, stencilZPass: 7680, polyOffset: false, poFactor: 0 };
  const stencilBuf = new Map<string, number>();
  let stencilClearV = 0;
  const REGION_AT: Record<string, [number, number]> = { c: [32, 32], tr: [56, 56], br: [56, 8], bl: [8, 8], tl: [8, 56] };
  const TIME_ELAPSED = 0x88bf, GPU_DISJOINT = 0x8fbb;
  const queryMode = opts.queries ?? 'sync';
  const buf = new Map<string, number>();
  const image = new Map<string, string>();
  let current: THREE.Object3D | null = null;
  const draws: DepthModelRig['draws'] = [];
  interface Q { hit: boolean; ready: boolean; timer?: boolean }
  const ended: Array<{ q: Q; age: number }> = [];
  let open: Q | null = null;
  let openTimer: Q | null = null;
  const passes = (fn: string, d: number, b: number): boolean => {
    switch (fn) {
      case 'NEVER': return false; case 'LESS': return d < b; case 'EQUAL': return d === b; case 'LEQUAL': return d <= b;
      case 'GREATER': return d > b; case 'NOTEQUAL': return d !== b; case 'GEQUAL': return d >= b; default: return true;
    }
  };
  const onDraw = (): void => {
    const o = current;
    if (!o) return;
    const m = (o.userData.m as DrawModel | undefined) ?? CONTROL_MODEL[o.name];
    if (!m) return;
    const px = m.px ?? 'c';
    let sampled = m.cover !== false;
    if (sampled && m.back && st.cull) sampled = false;
    if (sampled && st.stencil) {
      const cur = stencilBuf.get(px) ?? stencilClearV;
      if (st.stencilFunc === 'NEVER') sampled = false;
      else if (st.stencilFunc === 'EQUAL' && cur !== st.stencilRef) sampled = false;
    }
    // the depth this draw carries: a drift misses an EQUAL test against its own pre-pass depth, a negative polygon offset pulls it toward the camera
    if (sampled && st.scissorOn) {
      const at = REGION_AT[px] ?? [32, 32];
      const sc = st.scissor;
      if (at[0] < sc[0] || at[0] >= sc[0] + sc[2] || at[1] < sc[1] || at[1] >= sc[1] + sc[3]) sampled = false;
    }
    const dd = st.zeroRange ? 0 : m.depth;
    const mine = dd + ((m.drift ?? 0) !== 0 && !(st.polyOffset && st.poFactor < 0) ? (m.drift ?? 0) : 0) - (st.polyOffset && st.poFactor < 0 ? 0.01 : 0);
    if (sampled && st.depthTest && !passes(st.depthFunc, mine, buf.get(px) ?? 1)) sampled = false;
    if (sampled) {
      if (open && !m.blind) open.hit = true;
      if (st.depthMask && st.depthTest) buf.set(px, dd);
      if (st.colorMask) image.set(px, o.name);
      if (st.stencil && st.stencilZPass === 7681 && st.stencilWriteMask !== 0) stencilBuf.set(px, st.stencilRef);
    }
    draws.push({ name: o.name, inQuery: open !== null, depthTest: st.depthTest, depthMask: st.depthMask, depthFunc: st.depthFunc, colorMask: st.colorMask, sampled });
  };
  const fake = new Proxy(g, {
    get(target, prop) {
      switch (prop) {
        case 'enable': return (cap: number) => { if (cap === g.SCISSOR_TEST) st.scissorOn = true; else if (cap === g.DEPTH_TEST) st.depthTest = true; else if (cap === g.CULL_FACE) st.cull = true; else if (cap === g.STENCIL_TEST) st.stencil = true; else if (cap === g.POLYGON_OFFSET_FILL) st.polyOffset = true; return target.enable(cap); };
        case 'disable': return (cap: number) => { if (cap === g.SCISSOR_TEST) st.scissorOn = false; else if (cap === g.DEPTH_TEST) st.depthTest = false; else if (cap === g.CULL_FACE) st.cull = false; else if (cap === g.STENCIL_TEST) st.stencil = false; else if (cap === g.POLYGON_OFFSET_FILL) st.polyOffset = false; return target.disable(cap); };
        case 'depthFunc': return (f: number) => { st.depthFunc = cmpName.get(f) ?? 'LESS'; };
        case 'depthMask': return (m: boolean) => { st.depthMask = !!m; };
        case 'colorMask': return (r: boolean) => { st.colorMask = !!r; };
        case 'stencilFunc': return (f: number, r: number, m: number) => { st.stencilFunc = f === 512 ? 'NEVER' : f === 514 ? 'EQUAL' : 'ALWAYS'; st.stencilRef = r; return target.stencilFunc(f, r, m); }; // three passes its own StencilFunc numbers, which are the real GL values
        case 'stencilMask': return (m: number) => { st.stencilWriteMask = m; return target.stencilMask(m); };
        case 'stencilOp': return (fail: number, zfail: number, zpass: number) => { st.stencilZPass = zpass; return target.stencilOp(fail, zfail, zpass); };
        case 'polygonOffset': return (factor: number, units: number) => { st.poFactor = factor; return target.polygonOffset(factor, units); };
        case 'scissor': return (x: number, y: number, w: number, h: number) => { st.scissor = [x, y, w, h]; };
        case 'depthRange': return (n: number, f: number) => { st.zeroRange = n === 0 && f === 0; };
        case 'clearStencil': return (v: number) => { stencilClearV = v; return target.clearStencil(v); };
        case 'getExtension': return (name: string) => (opts.timer && name === 'EXT_disjoint_timer_query_webgl2' ? { TIME_ELAPSED_EXT: TIME_ELAPSED, GPU_DISJOINT_EXT: GPU_DISJOINT } : target.getExtension(name));
        case 'getParameter': return (p: number) => (p === GPU_DISJOINT ? !!opts.disjoint : target.getParameter(p));
        case 'clear': return (mask: number) => { if (mask & g.DEPTH_BUFFER_BIT) buf.clear(); if (mask & g.COLOR_BUFFER_BIT) image.clear(); if (mask & g.STENCIL_BUFFER_BIT) stencilBuf.clear(); return target.clear(mask); };
        case 'drawElements': case 'drawArrays': case 'drawElementsInstanced': case 'drawArraysInstanced':
          return () => { onDraw(); return (target as unknown as Record<string, () => void>)[prop as string](); };
        case 'createQuery': return () => ({ hit: false, ready: queryMode === 'sync' } as Q);
        case 'deleteQuery': return () => undefined;
        case 'beginQuery': return (t: number, q: Q) => {
          if (t === TIME_ELAPSED) { if (openTimer) throw new Error('nested timer query'); q.timer = true; q.hit = true; q.ready = queryMode !== 'never'; openTimer = q; return; }
          if (open) throw new Error('nested query'); q.hit = false; q.ready = queryMode === 'sync'; open = q;
        };
        case 'endQuery': return (t: number) => { if (t === TIME_ELAPSED) { openTimer = null; return; } if (open) ended.push({ q: open, age: 0 }); open = null; };
        // late / never: a result is not available in the task that issued it, and reading it anyway answers null, like a real query
        case 'getQueryParameter': return (q: Q, p: number) => (p === g.QUERY_RESULT_AVAILABLE ? q.ready : q.timer ? (q.ready ? 1_500_000 : null) : q.ready ? q.hit : null);
        default: { const v = (target as unknown as Record<string | symbol, unknown>)[prop]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v; }
      }
    },
  });
  const renderer = new THREE.WebGLRenderer({ canvas: stub.canvas, context: fake as unknown as WebGL2RenderingContext, stencil: true });
  renderer.setSize(64, 64, false);
  const target = opts.samples !== undefined ? new THREE.WebGLRenderTarget(64, 64, { samples: opts.samples, depthBuffer: true, stencilBuffer: true, type: THREE.HalfFloatType }) : null;
  // Which object the stub is drawing right now: the sweep's wrapper sits on top of this one.
  const realRbd = renderer.renderBufferDirect;
  renderer.renderBufferDirect = function (this: THREE.WebGLRenderer, ...args: Parameters<typeof realRbd>) { current = args[4] as THREE.Object3D; return realRbd.apply(this, args); } as typeof realRbd;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.set(0, 0, 5); camera.updateMatrixWorld();
  const plainGeo = new THREE.BufferGeometry();
  plainGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.1, 0, 0, 0, 0.1, 0], 3));
  const plain = new THREE.Mesh(plainGeo, new THREE.MeshBasicMaterial());
  plain.name = 'vis_plain'; plain.userData.m = { depth: 0.9, cover: false };
  scene.add(plain);
  return {
    renderer, scene, camera, draws, image, target, stencil: stencilBuf,
    mesh(name, model, renderOrder = 0, material?: THREE.Material) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material ?? new THREE.MeshBasicMaterial());
      m.name = name; m.userData.m = model; m.renderOrder = renderOrder;
      scene.add(m);
      return m;
    },
    async frame(draw?: () => void) {
      // late queries: everything that ended before this frame started is now available
      if (queryMode === 'late') { for (const e of ended) { e.age++; if (e.age >= (opts.latency ?? 1)) e.q.ready = true; } }
      if (target) renderer.setRenderTarget(target);
      if (draw) draw(); else renderer.render(scene, camera);
    },
  };
}
