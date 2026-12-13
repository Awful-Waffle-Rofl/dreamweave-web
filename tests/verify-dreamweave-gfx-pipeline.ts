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
import { GfxPipeline, REALLOC_DEBOUNCE_MS, type GfxPass } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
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
import { installObjectBatch } from '../packages/renderer/src/dreamweave/perf/objectBatch/index.js';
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

function countDisposes(): { rt: () => number } {
  const spy = vi.spyOn(THREE.WebGLRenderTarget.prototype, 'dispose');
  return { rt: () => spy.mock.calls.length };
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
    // World draw, the one depth resolve (an empty render: a pass is active), the pass, the composite.
    expect(r.log).toEqual(['clear:rt', 'world:rt', 'quad:rt', 'quad:rt', 'quad:canvas']);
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

describe('Enhanced Graphics P0: the scene target always matches the drawing buffer', () => {
  it('a resize reallocates at once; the previous size is a spare for REALLOC_DEBOUNCE_MS and comes back without a reallocation', () => {
    const disposes = countDisposes();
    let t = 0;
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS }), now: () => t });
    const r = fakeRenderer();
    const draw = () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera());
    const targets = new Set<unknown>();
    const frameAt = (w: number, h: number) => {
      r.w = w; r.h = h;
      p.renderFrame(asRenderer(r), () => { targets.add(r.target); draw(); });
      // Every frame draws into a target of exactly the drawing-buffer size (the composite copies texel for texel).
      expect(p.targetSize).toEqual({ width: w, height: h });
    };
    frameAt(800, 600);
    t += 100; frameAt(720, 540); // dynamic resolution steps: a new target at once
    expect(targets.size).toBe(2);
    expect(disposes.rt()).toBe(0);
    t += 100; frameAt(800, 600); // back within the window: the spare, no new target
    expect(targets.size).toBe(2);
    expect(disposes.rt()).toBe(0);
    t += 100; frameAt(640, 480); // a third size: the oldest spare (720x540) is freed
    expect(targets.size).toBe(3);
    expect(disposes.rt()).toBe(1);
    t += REALLOC_DEBOUNCE_MS; frameAt(640, 480); // the window passed: the 800x600 spare is freed too
    expect(disposes.rt()).toBe(2);
    t += 50; frameAt(640, 480);
    expect(disposes.rt()).toBe(2);
    p.dispose();
    expect(disposes.rt()).toBe(3);
  });
});

describe('Enhanced Graphics P0: scene target storage reproduces the canvas', () => {
  const targetOf = (p: GfxPipeline, r: FakeRenderer) => {
    let t: THREE.WebGLRenderTarget | null = null;
    p.renderFrame(asRenderer(r), () => { t = r.target; r.render(new THREE.Scene(), new THREE.PerspectiveCamera()); });
    return t! as THREE.WebGLRenderTarget;
  };
  const pipeline = () => new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS }) });

  it('with no HDR pass the target is display-encoded RGBA8 with the canvas MSAA (Classic-exact on the GPU)', () => {
    const t = targetOf(pipeline(), fakeRenderer());
    expect(t.texture.type).toBe(THREE.UnsignedByteType);
    expect(t.texture.internalFormat).toBe('RGBA8');
    expect(t.texture.colorSpace).toBe(THREE.SRGBColorSpace);
    expect((t as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget).toBe(true);
    expect(t.samples).toBe(4);
    expect(t.depthTexture?.format).toBe(THREE.DepthStencilFormat);
  });

  it('an enabled HDR pass switches the target to HalfFloat; disabling it switches back', () => {
    let on = true;
    const p = pipeline();
    p.addPass({ id: 'hdr', order: 0, hdr: true, enabled: () => on, render: () => {} });
    const r = fakeRenderer();
    const a = targetOf(p, r);
    expect(a.texture.type).toBe(THREE.HalfFloatType);
    expect(a.texture.internalFormat).toBeNull();
    on = false;
    const b = targetOf(p, r);
    expect(b.texture.type).toBe(THREE.UnsignedByteType);
  });

  it('a canvas without antialias gets a target without MSAA', () => {
    const r = fakeRenderer();
    (r as unknown as { getContext: () => unknown }).getContext = () => ({ getContextAttributes: () => ({ antialias: false }) });
    expect(targetOf(pipeline(), r).samples).toBe(0);
  });
});

describe('Enhanced Graphics P0: the frame restores renderer state whatever throws', () => {
  for (const where of ['pass', 'draw'] as const) {
    it(`a throwing ${where} leaves target, autoClear, toneMapping and info.autoReset as they were`, () => {
      const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS }) });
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

describe('Enhanced Graphics Wave B: one MSAA depth resolve per frame', () => {
  const pipe = () => new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS }) });
  /** Each render's target and its resolve flags at that moment, and whether autoClear was on. */
  function record(r: FakeRenderer) {
    const seen: Array<{ what: string; depth: boolean; stencil: boolean; autoClear: boolean }> = [];
    const render = r.render.bind(r);
    r.render = (o, c) => {
      const t = r.target;
      seen.push({ what: (o as THREE.Scene).isScene ? 'world' : t ? 'empty-or-pass' : 'composite', depth: !!t?.resolveDepthBuffer, stencil: !!t?.resolveStencilBuffer, autoClear: r.autoClear });
      render(o, c);
    };
    return seen;
  }

  it('the world draw (several render() calls, as the indoor view makes) resolves colour only; no pass, no depth resolve', () => {
    const p = pipe();
    const r = fakeRenderer();
    const seen = record(r);
    p.renderFrame(asRenderer(r), () => { for (let i = 0; i < 4; i++) r.render(new THREE.Scene(), new THREE.PerspectiveCamera()); });
    expect(seen.filter((x) => x.what === 'world')).toEqual(Array(4).fill({ what: 'world', depth: false, stencil: false, autoClear: true }));
    expect(seen.map((x) => x.what)).toEqual(['world', 'world', 'world', 'world', 'composite']);
  });

  it('with an active pass, depth (never stencil) is resolved once after the world draw, by an empty render that does not clear', () => {
    const p = pipe();
    const depthSeen: boolean[] = [];
    p.addPass({ id: 'ao', order: 1, enabled: () => true, render: (ctx) => { depthSeen.push(ctx.sceneTarget.resolveDepthBuffer); } });
    const r = fakeRenderer();
    const seen = record(r);
    p.renderFrame(asRenderer(r), () => { r.render(new THREE.Scene(), new THREE.PerspectiveCamera()); r.render(new THREE.Scene(), new THREE.PerspectiveCamera()); });
    expect(seen).toEqual([
      { what: 'world', depth: false, stencil: false, autoClear: true },
      { what: 'world', depth: false, stencil: false, autoClear: true },
      { what: 'empty-or-pass', depth: true, stencil: false, autoClear: false },
      { what: 'composite', depth: false, stencil: false, autoClear: true },
    ]);
    expect(depthSeen).toEqual([true]);
    // The world counts are still the world draw's alone (the fake resets per render() like three: the last world call's 120);
    // the resolve render is counted with the post draws.
    expect(r.info.render.calls).toBe(120);
    expect(p.postStats.calls).toBe(2);
  });

  it('a target without MSAA needs no resolve render', () => {
    const p = pipe();
    p.addPass({ id: 'ao', order: 1, enabled: () => true, render: () => {} });
    const r = fakeRenderer();
    (r as unknown as { getContext: () => unknown }).getContext = () => ({ getContextAttributes: () => ({ antialias: false }) });
    const seen = record(r);
    p.renderFrame(asRenderer(r), () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera()));
    expect(seen.map((x) => x.what)).toEqual(['world', 'composite']);
  });
});

describe('Enhanced Graphics P0: telemetry keeps the world draw', () => {
  it('renderer.info.render reports the world draw, not the composite; the post draws are counted apart', () => {
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS }) });
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera()));
    expect(r.info.render.calls).toBe(120);
    expect(r.info.render.triangles).toBe(50_000);
    expect(r.info.render.frame).toBe(1);
    expect(p.postStats).toEqual({ calls: 1, triangles: 1 });
  });

  it('the composite is an exact texel copy at the fragment\'s own pixel (GLSL3 texelFetch), never a filtered sample', () => {
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS }) });
    const r = fakeRenderer();
    const drawn: THREE.Object3D[] = [];
    const render = r.render.bind(r);
    r.render = (o, c) => { drawn.push(o); render(o, c); };
    p.renderFrame(asRenderer(r), () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera()));
    const quad = drawn.at(-1) as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    expect(quad.material.glslVersion).toBe(THREE.GLSL3);
    expect(quad.material.fragmentShader).toContain('texelFetch( tColor, ivec2( gl_FragCoord.xy ), 0 )');
    expect(quad.material.fragmentShader).not.toMatch(/texture2?D?\s*\(/);
    expect(quad.material.toneMapped).toBe(false);
    // Wave B seam: the composite also reads the scene target (tScene) for the light-source restore, which
    // stays off on an 8-bit target, so with no stage the copied colour reaches the canvas unchanged.
    expect(quad.material.uniforms.tScene.value).toBe(quad.material.uniforms.tColor.value);
    expect(quad.material.uniforms.dwSourceRestore.value).toBe(0);
    expect(quad.material.fragmentShader).toContain('if ( dwSourceRestore > 0.5 )');
    expect(quad.material.fragmentShader).toContain('if ( wSrc > 0.0 ) c = mix(');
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

describe('acgl2 threeOff (M6 step 5): the Enhanced frame hook renders nothing', () => {
  afterEach(() => { threeOffGate.active = null; });

  function lowHost() {
    const h = host();
    const ctrl = fakeController('classic');
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: vi.fn(), features: [] });
    ctrl.setPreset('low', { persist: false });
    return { h, ctrl, inst };
  }

  it('with the gate on: no scene target, no pass, no composite, no render call; the world draw runs once and the non-rendering hooks run around it', () => {
    const { h, inst } = lowHost();
    const order: string[] = [];
    inst.pipeline.addFrameHook({ id: 'sky-uniforms', before: (c) => { order.push(`before threeOff=${c.threeOff}`); }, after: () => { order.push('after'); } });
    inst.pipeline.addFrameHook({ id: 'maps', rendersWithThree: true, before: () => { order.push('maps before'); }, after: () => { order.push('maps after'); } });
    inst.pipeline.addPass({ id: 'bloomish', order: 1, enabled: () => true, render: () => { order.push('pass'); } });
    const r = fakeRenderer();
    threeOffGate.active = () => true;
    const draw = () => { order.push('draw'); };
    h.frameHook!(asRenderer(r), draw);
    expect(r.log).toEqual([]);
    expect(r.info.render.frame).toBe(0); // three's own render counter never moved
    expect(order).toEqual(['before threeOff=true', 'draw', 'after']);
    expect(inst.pipeline.allocated).toBe(false);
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

  it('the gate off (the default) is the Enhanced frame exactly as before, and a gate that flips off returns to it', () => {
    const { h } = lowHost();
    const r = fakeRenderer();
    expect(threeOffOn()).toBe(false);
    frame(h, r);
    expect(r.log).toEqual(['clear:rt', 'world:rt', 'quad:canvas']);
    threeOffGate.active = () => true;
    expect(threeOffOn()).toBe(true);
    r.log.length = 0;
    frame(h, r);
    expect(r.log).toEqual(['world:canvas']); // the test's own draw callback: the pipeline added nothing around it
    threeOffGate.active = () => false;
    r.log.length = 0;
    frame(h, r);
    expect(r.log).toEqual(['clear:rt', 'world:rt', 'quad:canvas']);
  });

  it('the object batch hook: under the gate the first frame releases every part once and the walk stops; off again it walks from scratch, and each toggle releases once', () => {
    const w = { scene: new THREE.Scene(), indoorView: null, preDrawHook: null as (() => void) | null };
    const registry = installObjectBatch(w, () => []);
    const begin = vi.spyOn(registry, 'beginFrame');
    const release = vi.spyOn(registry, 'releaseAll');
    w.preDrawHook!();
    expect([begin.mock.calls.length, release.mock.calls.length]).toEqual([1, 0]);
    threeOffGate.active = () => true;
    w.preDrawHook!(); w.preDrawHook!();
    expect([begin.mock.calls.length, release.mock.calls.length]).toEqual([1, 1]);
    threeOffGate.active = () => false;
    w.preDrawHook!();
    expect([begin.mock.calls.length, release.mock.calls.length]).toEqual([2, 1]);
    threeOffGate.active = () => true;
    w.preDrawHook!();
    expect([begin.mock.calls.length, release.mock.calls.length]).toEqual([2, 2]);
    registry.dispose();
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

  it('the real feature set flags exactly the hooks whose work is a three render (the water mirror and sky capture) and no data hook; the sun shadow hook is not one', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('classic'), setShaderExtension: vi.fn() });
    expect(inst.pipeline.threeRenderingHookIds).toEqual(['water']); // the shadows hook is split (its cascade fit runs in a threeOff frame), so only the water mirror and sky capture are three renders
    expect(inst.pipeline.frameHookIds).toEqual(expect.arrayContaining(['scaffold', 'shadows', 'sunAim', 'horizon', 'haze', 'water']));
  });

  it('SceneManager.render calls the pre-draw hook with the gate on or off (the object batch stands itself down)', () => {
    const sm = new SceneManager();
    const calls: string[] = [];
    sm.renderer = { domElement: { style: {} }, render: () => calls.push('render'), info: {} } as never;
    sm.preDrawHook = () => { calls.push('batch'); };
    sm.render();
    expect(calls).toEqual(['batch', 'render']);
    calls.length = 0;
    threeOffGate.active = () => true;
    sm.render();
    expect(calls).toEqual(['batch', 'render']); // the hook still runs: the object batch owns the decision (perf/objectBatch/index.ts)
  });
});
