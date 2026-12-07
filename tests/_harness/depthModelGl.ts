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

export interface DrawModel { depth: number; px?: string; cover?: boolean; back?: boolean }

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
  frame(): Promise<void>;
}

export function createDepthModelRig(): DepthModelRig {
  const stub = createStubGl(64, 64);
  const g = stub.gl as unknown as Record<string, number> & WebGL2RenderingContext;
  const cmpName = new Map<number, string>([[g.NEVER, 'NEVER'], [g.LESS, 'LESS'], [g.EQUAL, 'EQUAL'], [g.LEQUAL, 'LEQUAL'], [g.GREATER, 'GREATER'], [g.NOTEQUAL, 'NOTEQUAL'], [g.GEQUAL, 'GEQUAL'], [g.ALWAYS, 'ALWAYS']]);
  const st = { depthTest: false, depthMask: true, depthFunc: 'LESS', colorMask: true, cull: false, stencil: false, stencilFunc: 'ALWAYS' };
  const buf = new Map<string, number>();
  const image = new Map<string, string>();
  let current: THREE.Object3D | null = null;
  const draws: DepthModelRig['draws'] = [];
  interface Q { hit: boolean }
  let open: Q | null = null;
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
    if (sampled && st.stencil && st.stencilFunc === 'NEVER') sampled = false;
    if (sampled && st.depthTest && !passes(st.depthFunc, m.depth, buf.get(px) ?? 1)) sampled = false;
    if (sampled) {
      if (open) open.hit = true;
      if (st.depthMask && st.depthTest) buf.set(px, m.depth);
      if (st.colorMask) image.set(px, o.name);
    }
    draws.push({ name: o.name, inQuery: open !== null, depthTest: st.depthTest, depthMask: st.depthMask, depthFunc: st.depthFunc, colorMask: st.colorMask, sampled });
  };
  const fake = new Proxy(g, {
    get(target, prop) {
      switch (prop) {
        case 'enable': return (cap: number) => { if (cap === g.DEPTH_TEST) st.depthTest = true; else if (cap === g.CULL_FACE) st.cull = true; else if (cap === g.STENCIL_TEST) st.stencil = true; return target.enable(cap); };
        case 'disable': return (cap: number) => { if (cap === g.DEPTH_TEST) st.depthTest = false; else if (cap === g.CULL_FACE) st.cull = false; else if (cap === g.STENCIL_TEST) st.stencil = false; return target.disable(cap); };
        case 'depthFunc': return (f: number) => { st.depthFunc = cmpName.get(f) ?? 'LESS'; };
        case 'depthMask': return (m: boolean) => { st.depthMask = !!m; };
        case 'colorMask': return (r: boolean) => { st.colorMask = !!r; };
        case 'stencilFunc': return (f: number, r: number, m: number) => { st.stencilFunc = f === 512 ? 'NEVER' : 'ALWAYS'; return target.stencilFunc(f, r, m); }; // three passes its own StencilFunc numbers, which are the real GL values
        case 'clear': return (mask: number) => { if (mask & g.DEPTH_BUFFER_BIT) buf.clear(); if (mask & g.COLOR_BUFFER_BIT) image.clear(); return target.clear(mask); };
        case 'drawElements': case 'drawArrays': case 'drawElementsInstanced': case 'drawArraysInstanced':
          return () => { onDraw(); return (target as unknown as Record<string, () => void>)[prop as string](); };
        case 'createQuery': return () => ({ hit: false } as Q);
        case 'deleteQuery': return () => undefined;
        case 'beginQuery': return (_t: number, q: Q) => { if (open) throw new Error('nested query'); q.hit = false; open = q; };
        case 'endQuery': return () => { open = null; };
        case 'getQueryParameter': return (q: Q, p: number) => (p === g.QUERY_RESULT_AVAILABLE ? true : q.hit);
        default: { const v = (target as unknown as Record<string | symbol, unknown>)[prop]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v; }
      }
    },
  });
  const renderer = new THREE.WebGLRenderer({ canvas: stub.canvas, context: fake as unknown as WebGL2RenderingContext, stencil: true });
  renderer.setSize(64, 64, false);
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
    renderer, scene, camera, draws, image,
    mesh(name, model, renderOrder = 0, material?: THREE.Material) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material ?? new THREE.MeshBasicMaterial());
      m.name = name; m.userData.m = model; m.renderOrder = renderOrder;
      scene.add(m);
      return m;
    },
    async frame() { renderer.render(scene, camera); },
  };
}
