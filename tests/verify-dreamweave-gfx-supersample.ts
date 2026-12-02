/**
 * DreamWeave Enhanced Graphics: supersampling prototype (dreamweave/gfx/supersample.ts, GfxPipeline.ts "Supersampling",
 * install.ts, gfxOptionsRow.ts). Pure scale logic per setting, preset, shed and resolution state; the pipeline's caps;
 * the downsample's weights; the setting store; the shed order (supersampling first, restored last) through the real
 * DynamicResolution; the pipeline with a fake renderer (target size, pass size, scissor scaling, scale 1 unchanged).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import {
  SUPERSAMPLE_MAX_PIXELS, SUPERSAMPLE_STORAGE_KEY, composeFrameShed, createSupersampleControl, downsampleWeights, parseSupersample,
  pipelineSupersampleScale, resolutionIsFull, supersampleFor, supersampleScale, supersampleTargetSize, type SupersampleSetting,
} from '../packages/renderer/src/dreamweave/gfx/supersample.js';
import { GfxPipeline, type GfxPass } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { supersampleRowModel } from '../packages/renderer/src/dreamweave/gfx/gfxOptionsRow.js';
import {
  GFX_PRESET_ORDER, NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState,
} from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { DynamicResolution, VSYNC_MS } from '../packages/renderer/src/scene/DynamicResolution.js';
import { setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { EXPECT_TABLES, resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';
import { DEBUG_DEFAULTS, variantSpec } from '../tools/lib/gfx-ab-lib.ts';

afterEach(() => { setRetailShaderExtension(null); vi.restoreAllMocks(); });

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
}
const mem = () => new MemStorage() as unknown as Storage;

function fakeController(chosen: GfxPreset = 'classic', effects: GfxEffects = { ...NO_EFFECTS }): GfxController {
  let state: GfxState = { chosen, active: chosen, effects, chosenEffects: effects };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  const idx = (p: GfxPreset) => GFX_PRESET_ORDER.indexOf(p);
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ ...state, chosen: p, active: p }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => {
      if (idx(state.active) <= idx('low')) return false;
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

describe('supersampleScale: per setting, preset, shed and resolution', () => {
  const SETTINGS: SupersampleSetting[] = ['off', '1.5x', '2x'];
  it('Classic is never supersampled, whatever the setting', () => {
    for (const setting of SETTINGS) expect(supersampleScale({ setting, shedSteps: 0, activePreset: 'classic', resolutionFull: true })).toBe(1);
  });
  it('every Enhanced preset gets the setting at full resolution', () => {
    for (const activePreset of ['low', 'medium', 'high'] as const) {
      expect(SETTINGS.map((setting) => supersampleScale({ setting, shedSteps: 0, activePreset, resolutionFull: true }))).toEqual([1, 1.5, 2]);
    }
  });
  it('a shed steps 2x to 1.5x to off; 1.5x to off', () => {
    const at = (setting: SupersampleSetting, shedSteps: number) => supersampleScale({ setting, shedSteps, activePreset: 'high', resolutionFull: true });
    expect([0, 1, 2, 3].map((n) => at('2x', n))).toEqual([2, 1.5, 1, 1]);
    expect([0, 1, 2].map((n) => at('1.5x', n))).toEqual([1.5, 1, 1]);
  });
  it('nothing while dynamic resolution holds the ratio below full', () => {
    expect(supersampleScale({ setting: '2x', shedSteps: 0, activePreset: 'high', resolutionFull: false })).toBe(1);
    expect(resolutionIsFull(null)).toBe(true);
    expect(resolutionIsFull(undefined)).toBe(true);
    expect(resolutionIsFull({ scale: 1 })).toBe(true);
    expect(resolutionIsFull({ scale: 0.95 })).toBe(false);
  });
});

describe('pipelineSupersampleScale: the pipeline caps', () => {
  it('a context without MSAA (software) never supersamples', () => {
    expect(pipelineSupersampleScale(2, false, 1920, 1080)).toBe(1);
    expect(pipelineSupersampleScale(1.5, false, 800, 600)).toBe(1);
  });
  it('1080p keeps 2x and 1.5x (2x is exactly the pixel cap)', () => {
    expect(SUPERSAMPLE_MAX_PIXELS).toBe(1920 * 1080 * 4);
    expect(pipelineSupersampleScale(2, true, 1920, 1080)).toBe(2);
    expect(pipelineSupersampleScale(1.5, true, 1920, 1080)).toBe(1.5);
  });
  it('a larger buffer is capped to what fits, and to nothing below the useful minimum', () => {
    expect(pipelineSupersampleScale(2, true, 2560, 1440)).toBe(1.5);
    expect(pipelineSupersampleScale(2, true, 3840, 2160)).toBe(1);
    expect(pipelineSupersampleScale(2, true, 3000, 1600)).toBe(1.3); // sqrt(8294400 / 4.8M) = 1.3145, quantized down
  });
  it('the maximum texture size caps each side', () => {
    expect(pipelineSupersampleScale(2, true, 1000, 500, Infinity, 1600)).toBe(1.6);
  });
  it('off asks for 1 and gets 1', () => {
    expect(pipelineSupersampleScale(1, true, 800, 600)).toBe(1);
  });
  it('target size is floor(size x scale), never below the buffer', () => {
    expect(supersampleTargetSize(1920, 1080, 2)).toEqual({ width: 3840, height: 2160 });
    expect(supersampleTargetSize(1567, 775, 1.5)).toEqual({ width: 2350, height: 1162 });
    expect(supersampleTargetSize(800, 600, 1)).toEqual({ width: 800, height: 600 });
  });
});

describe('downsampleWeights: an area-weighted box filter', () => {
  it('at 2x each output pixel is exactly its 2x2 block', () => {
    for (const i of [0, 1, 7, 100]) expect(downsampleWeights(i, 2)).toEqual([[2 * i, 1], [2 * i + 1, 1]]);
  });
  it('at 1.5x each output pixel weighs the texels its 1.5-texel span overlaps', () => {
    expect(downsampleWeights(0, 1.5)).toEqual([[0, 1], [1, 0.5]]);
    expect(downsampleWeights(1, 1.5)).toEqual([[1, 0.5], [2, 1]]);
    // Every source texel is used with total weight 1 over the outputs: no texel is dropped or doubled (no aliasing gaps).
    const total = new Map<number, number>();
    for (let i = 0; i < 10; i++) for (const [t, w] of downsampleWeights(i, 1.5)) total.set(t, (total.get(t) ?? 0) + w);
    for (let t = 0; t < 15; t++) expect(total.get(t)).toBeCloseTo(1, 9);
  });
  it('the weights of one output sum to the ratio', () => {
    for (const r of [1.25, 1.3, 1.5, 1.6, 2]) for (const i of [0, 3, 11]) {
      expect(downsampleWeights(i, r).reduce((a, [, w]) => a + w, 0)).toBeCloseTo(r, 9);
    }
  });
});

describe('the setting store', () => {
  it('defaults to off; persists a choice; a tool change does not persist', () => {
    const storage = mem();
    const a = createSupersampleControl({ storage, activePreset: () => 'high' });
    expect(a.get()).toBe('off');
    a.set('2x');
    expect(parseSupersample(storage.getItem(SUPERSAMPLE_STORAGE_KEY))).toBe('2x');
    a.set('1.5x', { persist: false });
    expect(a.get()).toBe('1.5x');
    expect(a.saved()).toBe('2x');
    expect(createSupersampleControl({ storage }).get()).toBe('2x');
  });
  it('bad storage reads as off', () => {
    for (const raw of [null, '', 'x', '{"setting":"3x"}', '[]', '{"setting":2}']) expect(parseSupersample(raw)).toBe('off');
  });
  it('shed steps down one level at a time while in force; restore steps back; nothing to shed at Classic or off', () => {
    let active: GfxPreset = 'high';
    const s = createSupersampleControl({ storage: null, activePreset: () => active });
    expect(s.shed()).toBe(false); // off
    s.set('2x', { persist: false });
    expect(s.shed()).toBe(true);
    expect(s.scale(true)).toBe(1.5);
    expect(s.shed()).toBe(true);
    expect(s.scale(true)).toBe(1);
    expect(s.shed()).toBe(false);
    expect(s.restore()).toBe(true);
    expect(s.scale(true)).toBe(1.5);
    expect(s.restore()).toBe(true);
    expect(s.restore()).toBe(false);
    active = 'classic';
    expect(s.shed()).toBe(false);
    expect(s.scale(true)).toBe(1);
  });
  it('a new choice clears the shed', () => {
    const s = createSupersampleControl({ storage: null, activePreset: () => 'high' });
    s.set('2x', { persist: false });
    s.shed();
    s.set('2x', { persist: false });
    expect(s.shedSteps).toBe(0);
    expect(s.scale(true)).toBe(2);
  });
});

describe('frame-time shed order: supersampling first, restored last', () => {
  it('composeFrameShed: every supersampling level before the first preset step, and back in reverse', () => {
    const c = fakeController('high');
    const ss = createSupersampleControl({ storage: null, activePreset: () => c.get().active });
    ss.set('2x', { persist: false });
    const fs = composeFrameShed(ss, c, () => true);
    const trace: string[] = [];
    const snap = () => `${c.get().active}/${ss.scale(true)}`;
    while (fs.shed()) trace.push(snap());
    expect(trace).toEqual(['high/1.5', 'high/1', 'medium/1', 'low/1']);
    const back: string[] = [];
    while (fs.restore()) back.push(snap());
    expect(back).toEqual(['medium/1', 'high/1', 'high/1.5', 'high/2']);
  });
  it('below full resolution supersampling is not asked (it is not in force there)', () => {
    const c = fakeController('high');
    const ss = createSupersampleControl({ storage: null, activePreset: () => c.get().active });
    ss.set('2x', { persist: false });
    const fs = composeFrameShed(ss, c, () => false);
    expect(fs.shed()).toBe(true);
    expect(c.get().active).toBe('medium');
    expect(ss.shedSteps).toBe(0);
  });

  /** The real controller, the composed shed, and a vsync-paced GPU model (verify-dynamic-resolution-gfx-shed.ts's method). */
  function simulate(cost: (px: number, level: number, t: number) => number) {
    const c = fakeController('high');
    const ss = createSupersampleControl({ storage: null, activePreset: () => c.get().active });
    ss.set('2x', { persist: false });
    const s = { t: 0, log: [] as string[], inForceBelowFull: 0, ss, c, dr: null as DynamicResolution | null };
    const fs = composeFrameShed(ss, c, () => resolutionIsFull(s.dr));
    const state = () => `${c.get().active} ${ss.scale(true)}`;
    s.dr = new DynamicResolution({
      max: 1, min: 0.5,
      onChange: (r) => { s.log.push(`ratio ${r}`); },
      shed: () => { const ok = fs.shed(); if (ok) s.log.push(`shed ${state()}`); return ok; },
      restore: () => { const ok = fs.restore(); if (ok) s.log.push(`restore ${state()}`); return ok; },
    });
    const run = (ms: number) => {
      const end = s.t + ms;
      while (s.t < end) {
        const dr = s.dr!;
        const scale = ss.scale(resolutionIsFull(dr));
        if (dr.ratio < 1 && scale > 1) s.inForceBelowFull++;
        const gpu = cost(dr.ratio * dr.ratio * scale * scale, GFX_PRESET_ORDER.indexOf(c.get().active), s.t);
        s.t += Math.ceil(Math.max(5, gpu) / VSYNC_MS - 1e-9) * VSYNC_MS;
        dr.frame(s.t, true, 5);
      }
    };
    return { s, run };
  }

  it('through the real DynamicResolution: a fill-bound machine sheds both levels, then every preset step, before the ratio moves; restores the ratio, the presets, then supersampling', () => {
    // 12 ms of GPU per full-size frame of pixels, 25 ms per preset level; heavy for the first minute, then light.
    const { s, run } = simulate((px, level, t) => (t < 60_000 ? 12 * px + 25 * level : 2 * px + 2 * level));
    run(60_000);
    const firstRatio = s.log.findIndex((e) => e.startsWith('ratio'));
    const sheds = s.log.filter((e) => e.startsWith('shed'));
    expect(sheds).toEqual(['shed high 1.5', 'shed high 1', 'shed medium 1', 'shed low 1']);
    expect(firstRatio).toBeGreaterThan(s.log.indexOf('shed low 1'));
    run(20 * 60_000);
    const restores = s.log.filter((e) => e.startsWith('restore'));
    expect(restores).toEqual(['restore medium 1', 'restore high 1', 'restore high 1.5', 'restore high 2']);
    // Supersampling came back after the ratio was back at full.
    expect(s.log.lastIndexOf('restore high 1.5')).toBeGreaterThan(s.log.map((e) => e.startsWith('ratio')).lastIndexOf(true));
    expect(s.dr!.ratio).toBe(1);
    expect(s.ss.scale(true)).toBe(2);
    expect(s.inForceBelowFull).toBe(0);
  });

  it('a supersampling shed that bought nothing is undone (DynamicResolution\'s no-gain rule), and it stays out of force while the ratio is below full', () => {
    // 1x and 1.5x land on the same vsync interval (75 and 82.5 ms both pace at 83.3 ms): the second shed gains nothing.
    const { s, run } = simulate((px, level) => 10 * px + 20 * level);
    run(60_000);
    expect(s.log.slice(0, 3)).toEqual(['shed high 1.5', 'shed high 1', 'restore high 1.5']);
    expect(s.log.some((e) => e.startsWith('ratio'))).toBe(true);
    expect(s.dr!.ratio).toBeLessThan(1);
    expect(s.inForceBelowFull).toBe(0);
  });
});

interface FakeRenderer {
  info: { autoReset: boolean; render: { calls: number; triangles: number; points: number; lines: number; frame: number } };
  autoClear: boolean; toneMapping: THREE.ToneMapping; target: THREE.WebGLRenderTarget | null; w: number; h: number; log: string[];
  scissor: THREE.Vector4; viewport: THREE.Vector4; glScissor: number[][];
  aa: boolean;
  /** The composite's tScene at its draw. */
  compositeScene?: { image: { width: number; height: number } } | null;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  clear(): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
  getContext(): { getContextAttributes(): { antialias: boolean } };
  setScissor(x: number | THREE.Vector4, y?: number, w?: number, h?: number): void;
  setViewport(x: number | THREE.Vector4, y?: number, w?: number, h?: number): void;
  getScissor(v: THREE.Vector4): THREE.Vector4;
  getViewport(v: THREE.Vector4): THREE.Vector4;
}

function fakeRenderer(w = 800, h = 600): FakeRenderer {
  const v4 = (x: number | THREE.Vector4, y?: number, ww?: number, hh?: number) => (typeof x === 'number' ? new THREE.Vector4(x, y, ww, hh) : x.clone());
  return {
    info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    autoClear: true, toneMapping: THREE.NoToneMapping, target: null, w, h, log: [], aa: true,
    scissor: new THREE.Vector4(0, 0, w, h), viewport: new THREE.Vector4(0, 0, w, h), glScissor: [],
    getRenderTarget() { return this.target; },
    setRenderTarget(t) { this.target = t; },
    clear() { this.log.push(`clear:${this.target ? `${this.target.width}x${this.target.height}` : 'canvas'}`); },
    render(scene) {
      this.info.render.frame++;
      const world = (scene as THREE.Scene).isScene === true;
      const what = world ? 'world' : (scene as THREE.Mesh).material && ((scene as THREE.Mesh).material as THREE.ShaderMaterial).uniforms?.dwSsSrc ? 'down' : 'quad';
      this.info.render.calls++;
      const u = ((scene as THREE.Mesh).material as THREE.ShaderMaterial | undefined)?.uniforms;
      if (u?.tScene) this.compositeScene = u.tScene.value;
      this.log.push(`${what}:${this.target ? `${this.target.width}x${this.target.height}` : 'canvas'}`);
    },
    getDrawingBufferSize(v) { return v.set(this.w, this.h); },
    getContext() { const aa = this.aa; return { getContextAttributes: () => ({ antialias: aa }) }; },
    setScissor(x, y, ww, hh) { this.scissor = v4(x, y, ww, hh); this.glScissor.push(this.scissor.toArray()); },
    setViewport(x, y, ww, hh) { this.viewport = v4(x, y, ww, hh); },
    getScissor(v) { return v.copy(this.scissor); },
    getViewport(v) { return v.copy(this.viewport); },
  };
}

const asRenderer = (r: FakeRenderer) => r as unknown as THREE.WebGLRenderer;

function pipelineWith(scale: () => number, state: GfxState = { chosen: 'high', active: 'high', effects: { ...NO_EFFECTS }, chosenEffects: { ...NO_EFFECTS } }) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  return { p: new GfxPipeline({ scene: () => scene, camera: () => camera, state: () => state, supersample: scale }), scene, camera };
}

describe('GfxPipeline supersampling (fake renderer)', () => {
  it('scale 1 draws exactly as before: one target at the buffer size, no downsample', () => {
    const { p, scene, camera } = pipelineWith(() => 1);
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => r.render(scene, camera));
    expect(r.log).toEqual(['clear:800x600', 'world:800x600', 'quad:canvas']);
    expect(p.targetSize).toEqual({ width: 800, height: 600 });
    expect(p.supersampleScale).toBe(1);
  });

  it('2x: the world draws into a 2x target, one downsample to the buffer size, the composite to the canvas', () => {
    const { p, scene, camera } = pipelineWith(() => 2);
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => r.render(scene, camera));
    expect(r.log).toEqual(['clear:1600x1200', 'world:1600x1200', 'down:800x600', 'quad:canvas']);
    expect(p.targetSize).toEqual({ width: 1600, height: 1200 });
    expect(p.supersampleScale).toBe(2);
    expect(p.postStats.calls).toBe(2); // downsample + composite, kept out of the world's counts
    // The composite's scene colour (the light-source restore's s0) is the downsampled target, at the buffer size.
    expect(r.compositeScene?.image).toMatchObject({ width: 800, height: 600 });
  });

  it('passes run at the buffer size and read the downsampled colour; sceneTarget stays the large target', () => {
    const { p, scene, camera } = pipelineWith(() => 1.5);
    const seen: Array<{ w: number; h: number; sceneW: number; input: THREE.Texture }> = [];
    const resized: Array<[number, number]> = [];
    const pass: GfxPass = {
      id: 'probe', order: 1, enabled: () => true,
      render(ctx, input) { seen.push({ w: ctx.width, h: ctx.height, sceneW: ctx.sceneTarget.width, input }); },
      resize(w, h) { resized.push([w, h]); },
    };
    p.addPass(pass);
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => r.render(scene, camera));
    expect(seen).toHaveLength(1);
    expect(seen[0].w).toBe(800);
    expect(seen[0].h).toBe(600);
    expect(seen[0].sceneW).toBe(1200);
    expect(seen[0].input).not.toBe((p as unknown as { sceneRT: THREE.WebGLRenderTarget }).sceneRT.texture);
    expect(resized).toEqual([[800, 600]]);
  });

  it('no MSAA on the context (software): no supersampling whatever is asked', () => {
    const { p, scene, camera } = pipelineWith(() => 2);
    const r = fakeRenderer();
    r.aa = false;
    p.renderFrame(asRenderer(r), () => r.render(scene, camera));
    expect(p.targetSize).toEqual({ width: 800, height: 600 });
    expect(r.log).not.toContain('down:800x600');
  });

  it('a scissor set during the world draw is scaled to the target; the setters and rectangles are put back after', () => {
    const { p, scene, camera } = pipelineWith(() => 2);
    const r = fakeRenderer();
    const origScissor = r.setScissor;
    p.renderFrame(asRenderer(r), () => {
      r.setScissor(10, 20, 30, 40);
      r.render(scene, camera);
      r.setScissor(new THREE.Vector4(0, 0, 800, 600));
    });
    expect(r.glScissor[0]).toEqual([20, 40, 60, 80]);
    expect(r.glScissor[1]).toEqual([0, 0, 1600, 1200]);
    expect(r.setScissor).toBe(origScissor);
    expect(r.scissor.toArray()).toEqual([0, 0, 800, 600]);
    // After the frame a scissor is CSS pixels again.
    r.setScissor(1, 2, 3, 4);
    expect(r.glScissor.at(-1)).toEqual([1, 2, 3, 4]);
  });

  it('going back to 1x frees the downsample target and draws as before', () => {
    let s = 2;
    const { p, scene, camera } = pipelineWith(() => s);
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => r.render(scene, camera));
    s = 1;
    r.log.length = 0;
    p.renderFrame(asRenderer(r), () => r.render(scene, camera));
    expect(r.log).toEqual(['clear:800x600', 'world:800x600', 'quad:canvas']);
    expect((p as unknown as { downRT: unknown }).downRT).toBeNull();
  });
});

function host(dr: { scale: number } | null = null): GfxSceneHost {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null, dynamicResolution: dr };
}

describe('install: the pipeline asks the controller\'s store; gfx-ab switches; the shed order', () => {
  it('debug switches set supersampling without persisting, and off puts the saved setting back', () => {
    const c = fakeController('high');
    const storage = mem();
    const ss = supersampleFor(c, { storage });
    const bag: Record<string, unknown> = {};
    const h = host();
    installEnhancedGraphics({ sceneManager: h, controller: c, setShaderExtension: () => {}, debugBag: bag, features: [] });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    const info = () => dbg.info().supersample as { setting: string; asked: number };
    expect(info().asked).toBe(1);
    expect(dbg.set('supersample2', true)).toBe(true);
    expect(info()).toMatchObject({ setting: '2x', asked: 2 });
    expect(storage.getItem(SUPERSAMPLE_STORAGE_KEY)).toBeNull();
    expect(dbg.set('supersample15', true)).toBe(true);
    expect(info().asked).toBe(1.5);
    dbg.set('supersample2', false); // not in force: nothing changes
    expect(info().asked).toBe(1.5);
    dbg.set('supersample15', false);
    expect(ss.get()).toBe('off');
  });

  it('the pipeline draws at the store\'s scale, at 1 while dynamic resolution is below full, and frameShed sheds it first', () => {
    const c = fakeController('high');
    const ss = supersampleFor(c, { storage: null });
    ss.set('2x', { persist: false });
    const dr = { scale: 1 };
    const h = host(dr);
    const inst = installEnhancedGraphics({ sceneManager: h, controller: c, setShaderExtension: () => {}, features: [] });
    const r = fakeRenderer();
    const frame = () => h.frameHook!(asRenderer(r), () => r.render(h.scene, h.camera));
    frame();
    expect(inst.pipeline.targetSize).toEqual({ width: 1600, height: 1200 });
    dr.scale = 0.9;
    frame();
    expect(inst.pipeline.targetSize).toEqual({ width: 800, height: 600 });
    dr.scale = 1;
    expect(h.frameShed!.shed()).toBe(true);
    expect(c.get().active).toBe('high');
    frame();
    expect(inst.pipeline.supersampleScale).toBe(1.5);
    inst.uninstall();
  });

  it('Classic: no pipeline, so the setting does nothing; the shed declines', () => {
    const c = fakeController('classic');
    supersampleFor(c, { storage: null }).set('2x', { persist: false });
    const h = host();
    installEnhancedGraphics({ sceneManager: h, controller: c, setShaderExtension: () => {}, features: [] });
    expect(h.frameHook).toBeNull();
    expect(h.frameShed!.shed()).toBe(false);
  });
});

describe('the Supersampling options row', () => {
  it('disabled with a reason at Classic and on software; Off / 1.5x / 2x otherwise; a pick persists', () => {
    const c = fakeController('classic');
    const storage = mem();
    const ss = createSupersampleControl({ storage, activePreset: () => c.get().active });
    let m = supersampleRowModel(c, ss, { url: null, software: false })!;
    expect(m.label).toBe('Supersampling');
    expect(m.options).toBeUndefined();
    expect(m.disabledReason).toBe('Enhanced presets only');
    c.setPreset('high');
    m = supersampleRowModel(c, ss, { url: null, software: false })!;
    expect(m.options).toEqual(['Off', '1.5x', '2x']);
    expect(m.current).toBe('Off');
    expect(m.changes('2x')).toBe(true);
    m.select('2x');
    expect(ss.get()).toBe('2x');
    expect(parseSupersample(storage.getItem(SUPERSAMPLE_STORAGE_KEY))).toBe('2x');
    expect(supersampleRowModel(c, ss, { url: null, software: true })!.disabledReason).toBe('Needs a graphics card');
  });
});

describe('gfx-ab: the supersample table', () => {
  it('is the base rows plus three report-only rows on holtburg-noon-southeast, with captures gfx-ab can apply', () => {
    expect(EXPECT_TABLES.supersample.map((t) => t.id)).toEqual(['base', 'supersample']);
    const r = resolveExpect('supersample');
    expect(r.scenes.map((x) => x.name)).toEqual(['holtburg-noon-southeast']);
    const own = r.rows.filter((x) => x.table === 'supersample');
    expect(own.map((x) => [x.a, x.b, x.expect])).toEqual([
      ['high', 'high+supersample15=1', 'any'], ['high', 'high+supersample2=1', 'any'], ['high+supersample15=1', 'high+supersample2=1', 'any'],
    ]);
    expect(DEBUG_DEFAULTS.supersample15).toBe(false);
    expect(DEBUG_DEFAULTS.supersample2).toBe(false);
    expect(variantSpec('high+supersample2=1')).toMatchObject({ preset: 'high', debug: { supersample2: true } });
  });
});
