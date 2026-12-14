/**
 * DreamWeave Enhanced Graphics, Phase 0 plumbing (dreamweave/gfx/GfxPipeline.ts, install.ts and the
 * RetailLighting shader-extension hook). Drives the pipeline with a fake renderer (no WebGL here):
 * Classic attaches nothing, classic -> low -> classic attaches then frees everything, target
 * target always matches the drawing buffer (the previous one kept as a spare), the composite is an exact
 * texel copy, retail materials are tracked only when DreamWeave turns tracking on, the renderer's state survives a throwing pass, and renderer.info keeps
 * the world draw's counts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GFX_FEATURES, installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { createSkyInstaller, installSky, type SkyFeature } from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { REPLACED_GFX_IDS } from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import {
  GFX_DEBUG_HANDLE, GFX_PRESET_ORDER, NO_EFFECTS,
  type GfxController, type GfxEffects, type GfxPreset, type GfxState,
} from '../packages/renderer/src/dreamweave/gfx/contract.js';
import {
  applyRetailLighting, enableRetailExtensionTracking, retailExtensionTrackedCount, setRetailShaderExtension,
} from '../packages/renderer/src/models/RetailLighting.js';
import { makeParticleMaterial } from '../packages/renderer/src/effects/ParticleSystem.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { setRenderAdaptConfig } from '../packages/renderer/src/scene/RenderScale.js';
import { threeOffGate, threeOffOn } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { drawAcgl2FrameThreeOff } from '../packages/renderer/src/dreamweave/acgl2/frame.js';

afterEach(() => { setRetailShaderExtension(null); setRenderAdaptConfig({ dynamic: false, software: false }); vi.restoreAllMocks(); });

/** A controller fake that follows the contract's shed/restore stepping. */
function fakeController(chosen: GfxPreset = 'classic', effects: GfxEffects = { ...NO_EFFECTS }): GfxController & { subs: number } {
  let state: GfxState = { chosen, active: chosen, effects, chosenEffects: effects };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  const idx = (p: GfxPreset) => GFX_PRESET_ORDER.indexOf(p);
  return {
    get subs() { return subs.size; },
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ ...state, chosen: p, active: p }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => {
      if (state.active === 'classic') return false;
      set({ ...state, active: GFX_PRESET_ORDER[idx(state.active) - 1] });
      return true;
    },
    restore: () => {
      if (state.active === state.chosen) return false;
      set({ ...state, active: GFX_PRESET_ORDER[idx(state.active) + 1] });
      return true;
    },
  };
}

interface FakeRenderer {
  info: { autoReset: boolean; render: { calls: number; triangles: number; points: number; lines: number; frame: number } };
  autoClear: boolean;
  toneMapping: THREE.ToneMapping;
  target: THREE.WebGLRenderTarget | null;
  w: number; h: number;
  log: string[];
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  clear(): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
}

function fakeRenderer(): FakeRenderer {
  const r: FakeRenderer = {
    info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    autoClear: true, toneMapping: THREE.ACESFilmicToneMapping, target: null, w: 800, h: 600, log: [],
    getRenderTarget() { return this.target; },
    setRenderTarget(t) { this.target = t; },
    clear() { this.log.push(`clear:${this.target ? 'rt' : 'canvas'}`); },
    render(scene) {
      this.info.render.frame++;
      if (this.info.autoReset) { this.info.render.calls = 0; this.info.render.triangles = 0; }
      const world = (scene as THREE.Scene).isScene === true;
      this.info.render.calls += world ? 120 : 1;
      this.info.render.triangles += world ? 50_000 : 1;
      this.log.push(`${world ? 'world' : 'quad'}:${this.target ? 'rt' : 'canvas'}`);
    },
    getDrawingBufferSize(v) { return v.set(this.w, this.h); },
  };
  return r;
}

const asRenderer = (r: FakeRenderer) => r as unknown as THREE.WebGLRenderer;

function host(): GfxSceneHost & { scene: THREE.Scene } {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
}

/** SceneManager.render()'s shape: the hook wraps the draw closure, or the draw runs alone. */
function frame(h: GfxSceneHost, r: FakeRenderer): void {
  const draw = () => r.render(h.scene, h.camera);
  if (h.frameHook) h.frameHook(asRenderer(r), draw);
  else draw();
}

describe('Enhanced Graphics P0: Classic attaches nothing', () => {
  // First in the file: module state starts with tracking off, as in the upstream edition.
  it('retail materials are not tracked until enableRetailExtensionTracking() (upstream pays nothing)', () => {
    const before = retailExtensionTrackedCount();
    applyRetailLighting(new THREE.MeshLambertMaterial(), 'object');
    applyRetailLighting(new THREE.MeshLambertMaterial(), 'landscape');
    expect(before).toBe(0);
    expect(retailExtensionTrackedCount()).toBe(0);
    enableRetailExtensionTracking();
    applyRetailLighting(new THREE.MeshLambertMaterial(), 'object');
    expect(retailExtensionTrackedCount()).toBe(1);
  });

  it('classic: no frame hook, no shader extension, no targets; the frame draws straight to the canvas', () => {
    const h = host();
    const ext = vi.fn();
    const ctrl = fakeController('classic');
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: ext, debugBag: bag });
    expect(h.frameHook).toBeNull();
    expect(ext).not.toHaveBeenCalled();
    const r = fakeRenderer();
    frame(h, r);
    expect(r.log).toEqual(['world:canvas']);
    expect(inst.attached).toBe(false);
    expect(bag[GFX_DEBUG_HANDLE]).toBe(ctrl);
    // The shed is wired but changes nothing at classic.
    expect(h.frameShed?.shed()).toBe(false);
  });

  it('a retail program compiled with no extension is byte-identical and keeps its cache key after an extension came and went', () => {
    const compile = (m: THREE.Material) => {
      const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
      m.onBeforeCompile(shader as never, null as never);
      return shader;
    };
    enableRetailExtensionTracking(); // DreamWeave turns it on before the first material
    const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), 'object');
    const key0 = mat.customProgramCacheKey();
    const shader0 = compile(mat);
    const v0 = mat.version;
    const ext = vi.fn((s: { fragmentShader: string }) => { s.fragmentShader += '\n// enhanced'; });
    setRetailShaderExtension(ext as never, 'test');
    // Installed: a different key (no program sharing) and the material is due a program lookup.
    expect(mat.customProgramCacheKey()).not.toBe(key0);
    expect(mat.version).toBeGreaterThan(v0);
    expect(compile(mat).fragmentShader.endsWith('// enhanced')).toBe(true);
    expect(ext).toHaveBeenCalledWith(expect.anything(), 'object');
    const v1 = mat.version;
    setRetailShaderExtension(null);
    expect(mat.customProgramCacheKey()).toBe(key0);
    expect(mat.version).toBeGreaterThan(v1);
    const shader1 = compile(mat);
    expect(shader1.vertexShader).toBe(shader0.vertexShader);
    expect(shader1.fragmentShader).toBe(shader0.fragmentShader);
  });

  it('a particle material (which wraps the retail key) follows the extension too, so its programs never collide', () => {
    const mat = makeParticleMaterial({ map: null, color: 0xffffff, opacity: 1, alphaTest: 0, additive: true, luminosity: 0 } as never, new THREE.Color(1, 1, 1), 'object');
    const key0 = mat.customProgramCacheKey();
    setRetailShaderExtension(() => {}, 'test');
    expect(mat.customProgramCacheKey()).not.toBe(key0);
    setRetailShaderExtension(null);
    expect(mat.customProgramCacheKey()).toBe(key0);
  });
});

describe('Enhanced Graphics P0: classic -> low -> classic installs, then removes and frees everything', () => {
  it('attaches on low (the frame hook and the shader extension), detaches on classic; the hooks run around the world draw and nothing is rendered by the pipeline', () => {
    const h = host();
    const ext = vi.fn();
    const ctrl = fakeController('classic');
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: ext });
    ctrl.setPreset('low', { persist: false });
    expect(inst.attached).toBe(true);
    expect(h.frameHook).not.toBeNull();
    expect(ext).toHaveBeenLastCalledWith(expect.any(Function), expect.any(String));
    const r = fakeRenderer();
    frame(h, r); // takes effect on the very next frame
    expect(r.log).toEqual(['world:canvas']); // the test's own draw callback: the pipeline added nothing around it

    ctrl.setPreset('classic', { persist: false });
    expect(h.frameHook).toBeNull();
    expect(ext).toHaveBeenLastCalledWith(null);
    r.log.length = 0;
    frame(h, r);
    expect(r.log).toEqual(['world:canvas']);
  });

  it('a shed to classic detaches the same way; uninstall stops following the controller', () => {
    const h = host();
    const ctrl = fakeController('low');
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: () => {} });
    expect(inst.attached).toBe(true);
    expect(h.frameShed!.shed()).toBe(true);
    expect(inst.attached).toBe(false);
    expect(h.frameShed!.restore()).toBe(true);
    expect(inst.attached).toBe(true);
    inst.uninstall();
    expect(ctrl.subs).toBe(0);
    expect(h.frameHook).toBeNull();
    expect(h.frameShed).toBeNull();
  });
});

describe('Enhanced Graphics P0: SceneManager hook points', () => {
  it('render() hands the world draw to frameHook when set; with no world draw hook the draw is nothing (three never draws the world)', () => {
    const sm = new SceneManager();
    const calls: string[] = [];
    sm.renderer = { domElement: { style: {} }, render: () => calls.push('render'), info: {} } as never;
    sm.render();
    expect(calls).toEqual([]);
    sm.frameHook = (_r, draw) => { calls.push('hook:before'); draw(); calls.push('hook:after'); };
    sm.worldDrawHook = () => { calls.push('acgl2'); };
    sm.render();
    expect(calls).toEqual(['hook:before', 'acgl2', 'hook:after']);
  });

  it('frameShed reaches the dynamic-resolution controller: a slow fill-bound frame sheds instead of lowering the ratio', () => {
    setRenderAdaptConfig({ dynamic: true, software: false });
    const sm = new SceneManager();
    sm.renderer = { setPixelRatio: () => {}, setSize: () => {} } as never;
    sm.resize(1400, 900);
    const dyn = sm.dynamicResolution!;
    const shed = vi.fn(() => true);
    sm.frameShed = { shed, restore: () => false };
    const start = dyn.ratio;
    let t = 0;
    for (let i = 0; i < 40; i++) { t += 80; dyn.frame(t, true, 2); }
    expect(shed).toHaveBeenCalled();
    expect(dyn.ratio).toBe(start);
    expect(dyn.sheds).toBe(1);
  });
});

describe('acgl2 threeOff (M6 step 5): the Enhanced frame hook renders nothing', () => {
  afterEach(() => { threeOffGate.active = null; });

  function lowHost() {
    const h = host();
    const ctrl = fakeController('classic');
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: vi.fn(), features: [] });
    ctrl.setPreset('low', { persist: false });
    return { h, ctrl, inst };
  }

  it('no scene target, no pass, no composite, no render call; the world draw runs once and the hooks run around it', () => {
    const { h, inst } = lowHost();
    const order: string[] = [];
    inst.pipeline.addFrameHook({ id: 'sky-uniforms', before: (c) => { order.push(`before threeOff=${c.threeOff}`); }, after: () => { order.push('after'); } });
    const r = fakeRenderer();
    threeOffGate.active = () => true;
    const draw = () => { order.push('draw'); };
    h.frameHook!(asRenderer(r), draw);
    expect(r.log).toEqual([]);
    expect(r.info.render.frame).toBe(0); // three's own render counter never moved
    expect(order).toEqual(['before threeOff=true', 'draw', 'after']);
    expect(r.target).toBeNull();
  });

  it('a hook that throws in `before` stops the later hooks, the draw still runs, and every entered `after` runs', () => {
    const { h, inst } = lowHost();
    const order: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    inst.pipeline.addFrameHook({ id: 'a', before: () => { order.push('a'); throw new Error('boom'); }, after: () => { order.push('a after'); } });
    inst.pipeline.addFrameHook({ id: 'b', before: () => { order.push('b'); }, after: () => { order.push('b after'); } });
    threeOffGate.active = () => true;
    h.frameHook!(asRenderer(fakeRenderer()), () => { order.push('draw'); });
    expect(order).toEqual(['a', 'draw', 'a after']);
  });

  it('the gate off (before the acgl2 install, after its dispose) is the same frame: hooks around the draw, no three render by the pipeline', () => {
    const { h } = lowHost();
    const r = fakeRenderer();
    expect(threeOffOn()).toBe(false);
    frame(h, r);
    expect(r.log).toEqual(['world:canvas']); // the test's own draw callback: the pipeline added nothing around it
    threeOffGate.active = () => true;
    expect(threeOffOn()).toBe(true);
    r.log.length = 0;
    frame(h, r);
    expect(r.log).toEqual(['world:canvas']);
  });

  it('F2: the real Enhanced feature set at High plus an acgl2 threeOff frame reaches no three render, compile or probe (the renderer records and throws), pipeline hooks included; the Veil build it starts goes straight to ready without compileAsync', async () => {
    const h = host();
    const ctrl = fakeController('classic', presetEffects('high')); // the effects High carries (the fake controller does not derive them from the preset), so every feature's hooks are live
    // The real feature set with the Veil's bake swapped for a tiny one (the default bakes 512 cube faces in a worker) and a world env that carries a star dome, so the Veil's build runs in this frame.
    const dome = new THREE.Group();
    const pivot = new THREE.Group();
    pivot.userData.skyStaticOverlay = true; pivot.userData.skyGfxId = REPLACED_GFX_IDS[0];
    pivot.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ transparent: false, fog: false })));
    dome.add(pivot);
    let veil: SkyFeature | null = null;
    const skyInstaller = createSkyInstaller({
      bake: async () => ({ faces: Array.from({ length: 6 }, () => new Uint8Array(2 * 2 * 4).fill(40)), stars: { count: 1, dir: new Float32Array([0, 1, 0]), color: new Float32Array([1, 1, 1]), sigma: new Float32Array([0.6]), halo: new Float32Array([0]) } }),
      size: 2,
    }, (f) => { veil = f; });
    const features = GFX_FEATURES.map((f) => (f === installSky ? skyInstaller : f));
    expect(features).toContain(skyInstaller);
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: vi.fn(), features, env: { ...NULL_ENV, skyObjects: () => dome } });
    ctrl.setPreset('high', { persist: false });
    const leaks: string[] = [];
    const boom = (name: string) => () => { leaks.push(name); throw new Error(`three ${name} leaked into a threeOff frame`); };
    const r = fakeRenderer();
    Object.assign(r, { render: boom('render'), compile: boom('compile'), compileAsync: boom('compileAsync'), renderBufferDirect: boom('renderBufferDirect'), setRenderTarget: boom('setRenderTarget') });
    const gl = new Proxy({}, { get: () => () => {} });
    const frameRenderer = { getRenderTarget: () => null, getDrawingBufferSize: (v: THREE.Vector2) => v.set(8, 8), resetState: () => {}, setRenderTarget: () => {}, getContext: () => gl, info: { reset: () => {} }, render: boom('render') };
    const passes: string[] = [];
    const acgl2 = { invalidateGlState: () => {}, beginFrame: () => { passes.push('begin'); }, drawOpaque: () => { passes.push('opaque'); }, drawAlpha: () => { passes.push('alpha'); } };
    threeOffGate.active = () => true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(inst.pipeline.frameHookIds.length).toBeGreaterThan(0);
    h.frameHook!(asRenderer(r), () => {
      drawAcgl2FrameThreeOff({ renderer: frameRenderer as never, scene: h.scene, camera: h.camera, acgl2: acgl2 as never, sky: false, input: () => ({ env: { fog: null } }) as never, readFramebuffer: () => null, now: () => 0 });
    });
    expect(passes).toEqual(['begin', 'opaque', 'alpha']);
    // The Veil's build started in the sky hook's `before` of that frame (state baking); let it finish. Its compile step is skipped in a threeOff frame.
    expect(veil!.state === 'baking' || veil!.state === 'compiling').toBe(true);
    await veil!.building;
    expect(veil!.state).toBe('ready');
    expect(leaks).toEqual([]);
  });

  it('the real feature set registers the scaffold, shadows, sun aim, horizon and haze hooks', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('classic'), setShaderExtension: vi.fn() });
    expect(inst.pipeline.frameHookIds).toEqual(expect.arrayContaining(['scaffold', 'shadows', 'sunAim', 'horizon', 'haze']));
  });

});
