/**
 * DreamWeave Enhanced Graphics, Phase 0 plumbing (dreamweave/gfx/GfxPipeline.ts, install.ts and the
 * RetailLighting shader-extension hook). Drives the pipeline with a fake renderer (no WebGL here):
 * Classic attaches nothing, classic -> low -> classic attaches then frees everything, target
 * reallocation is debounced, the renderer's state survives a throwing pass, and renderer.info keeps
 * the world draw's counts.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GfxPipeline, REALLOC_DEBOUNCE_MS, type GfxPass } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import {
  GFX_DEBUG_HANDLE, GFX_PRESET_ORDER, NO_EFFECTS,
  type GfxController, type GfxEffects, type GfxPreset, type GfxState,
} from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { applyRetailLighting, setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { makeParticleMaterial } from '../packages/renderer/src/effects/ParticleSystem.js';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import { setRenderAdaptConfig } from '../packages/renderer/src/scene/RenderScale.js';

afterEach(() => { setRetailShaderExtension(null); setRenderAdaptConfig({ dynamic: false, software: false }); vi.restoreAllMocks(); });

/** A controller fake that follows the contract's shed/restore stepping. */
function fakeController(chosen: GfxPreset = 'classic', effects: GfxEffects = { ...NO_EFFECTS }): GfxController & { subs: number } {
  let state: GfxState = { chosen, active: chosen, effects };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  const idx = (p: GfxPreset) => GFX_PRESET_ORDER.indexOf(p);
  return {
    get subs() { return subs.size; },
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ ...state, chosen: p, active: p }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch } }),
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

function countDisposes(): { rt: () => number } {
  const spy = vi.spyOn(THREE.WebGLRenderTarget.prototype, 'dispose');
  return { rt: () => spy.mock.calls.length };
}

describe('Enhanced Graphics P0: Classic attaches nothing', () => {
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
    expect(inst.pipeline.allocated).toBe(false);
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
  it('attaches on low, renders off-screen then composites, detaches and disposes every target on classic', () => {
    const disposes = countDisposes();
    const h = host();
    const ext = vi.fn();
    const ctrl = fakeController('classic');
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: ext });
    const pass: GfxPass = {
      id: 'probe', order: 10, enabled: () => true, dispose: vi.fn(),
      render: (ctx, _input, out) => { ctx.renderer.setRenderTarget(out); ctx.renderer.render(new THREE.Mesh(), ctx.camera); },
    };
    inst.pipeline.addPass(pass);

    ctrl.setPreset('low', { persist: false });
    expect(inst.attached).toBe(true);
    expect(h.frameHook).not.toBeNull();
    expect(ext).toHaveBeenLastCalledWith(expect.any(Function), expect.any(String));
    const r = fakeRenderer();
    frame(h, r); // takes effect on the very next frame
    expect(r.log).toEqual(['clear:rt', 'world:rt', 'quad:rt', 'quad:canvas']);
    expect(inst.pipeline.allocated).toBe(true);
    expect(disposes.rt()).toBe(0);

    ctrl.setPreset('classic', { persist: false });
    expect(h.frameHook).toBeNull();
    expect(ext).toHaveBeenLastCalledWith(null);
    expect(inst.pipeline.allocated).toBe(false);
    // The scene target and both pass targets.
    expect(disposes.rt()).toBe(3);
    expect(pass.dispose).toHaveBeenCalledTimes(1);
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

describe('Enhanced Graphics P0: target reallocation is debounced', () => {
  it('a new drawing-buffer size reallocates only once it has held REALLOC_DEBOUNCE_MS; a size that returns reallocates nothing', () => {
    const disposes = countDisposes();
    let t = 0;
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS }), now: () => t });
    const r = fakeRenderer();
    const draw = () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera());
    p.renderFrame(asRenderer(r), draw);
    expect(p.targetSize).toEqual({ width: 800, height: 600 });
    // Dynamic resolution flickers between sizes: nothing is reallocated.
    for (const [w, h] of [[720, 540], [800, 600], [720, 540], [640, 480], [800, 600]]) {
      t += 100; r.w = w; r.h = h;
      p.renderFrame(asRenderer(r), draw);
    }
    expect(p.targetSize).toEqual({ width: 800, height: 600 });
    expect(disposes.rt()).toBe(0);
    // A size that holds: kept on the old targets until REALLOC_DEBOUNCE_MS, then one reallocation.
    r.w = 640; r.h = 480;
    for (let i = 0; i <= REALLOC_DEBOUNCE_MS; i += 50) {
      t += 50;
      p.renderFrame(asRenderer(r), draw);
      if (i + 50 < REALLOC_DEBOUNCE_MS) expect(p.targetSize).toEqual({ width: 800, height: 600 });
    }
    expect(p.targetSize).toEqual({ width: 640, height: 480 });
    expect(disposes.rt()).toBe(1);
    t += 50; p.renderFrame(asRenderer(r), draw);
    expect(disposes.rt()).toBe(1);
  });
});

describe('Enhanced Graphics P0: the frame restores renderer state whatever throws', () => {
  for (const where of ['pass', 'draw'] as const) {
    it(`a throwing ${where} leaves target, autoClear, toneMapping and info.autoReset as they were`, () => {
      const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS }) });
      p.addPass({
        id: 'boom', order: 0, enabled: () => true,
        render: (ctx) => { ctx.renderer.autoClear = false; ctx.renderer.toneMapping = THREE.NoToneMapping; throw new Error('boom'); },
      });
      const r = fakeRenderer();
      const outer = new THREE.WebGLRenderTarget(4, 4);
      r.target = outer;
      r.autoClear = false;
      const draw = () => {
        r.render(new THREE.Scene(), new THREE.PerspectiveCamera());
        if (where === 'draw') { r.autoClear = true; throw new Error('draw'); }
      };
      expect(() => p.renderFrame(asRenderer(r), draw)).toThrow();
      expect(r.target).toBe(outer);
      expect(r.autoClear).toBe(false);
      expect(r.toneMapping).toBe(THREE.ACESFilmicToneMapping);
      expect(r.info.autoReset).toBe(true);
    });
  }
});

describe('Enhanced Graphics P0: telemetry keeps the world draw', () => {
  it('renderer.info.render reports the world draw, not the composite; the post draws are counted apart', () => {
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS }) });
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera()));
    expect(r.info.render.calls).toBe(120);
    expect(r.info.render.triangles).toBe(50_000);
    expect(r.info.render.frame).toBe(1);
    expect(p.postStats).toEqual({ calls: 1, triangles: 1 });
  });
});

describe('Enhanced Graphics P0: SceneManager hook points', () => {
  it('render() hands the world draw to frameHook when set, and draws plainly when not', () => {
    const sm = new SceneManager();
    const calls: string[] = [];
    sm.renderer = { domElement: { style: {} }, render: () => calls.push('render'), info: {} } as never;
    sm.render();
    expect(calls).toEqual(['render']);
    calls.length = 0;
    sm.frameHook = (_r, draw) => { calls.push('hook:before'); draw(); calls.push('hook:after'); };
    sm.render();
    expect(calls).toEqual(['hook:before', 'render', 'hook:after']);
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
