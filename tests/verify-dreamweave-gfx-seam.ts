/**
 * DreamWeave Enhanced Graphics, the seam (dreamweave/gfx/runtime.ts, env.ts, the GfxPipeline frame hooks, install.ts's runtime and
 * effects fan-out, tools/lib/gfx-ab-expect). The retail shader scaffold (a registry of GLSL steps spliced into three's lit programs)
 * is gone under acgl2, and so are its tests; the point-light GLSL and the upstream surface hook pinned below belong to RetailLighting
 * and MaterialFactory, which this file only reads.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { createSkyLightsRecord, setSunDir } from '../packages/world-geom/src/records/skyLight.js';
import { GfxPipeline, type GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { installEnhancedGraphics, GFX_FEATURES, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { createGfxWorldEnv, NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxRuntime } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { BASE_TABLE } from '../tools/lib/gfx-ab-expect/base.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { SHADOWS_TABLE } from '../tools/lib/gfx-ab-expect/shadows.ts';
import { SKY_TABLE } from '../tools/lib/gfx-ab-expect/sky.ts';
import { GfxDebugRegistry } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { installShadows, installSunAim } from '../packages/renderer/src/dreamweave/acgl2/shadowHost.js';
import { installSky } from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import { installClearNights } from '../packages/renderer/src/dreamweave/gfx/sky/clearNights.js';
import { installClouds } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { installSkyDetail } from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { installHaze } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';
import { installHorizon } from '../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import {
  GLSL_AC_POINT_LIGHT_FN, GLSL_POINT_LIGHT_STRUCT, GLSL_RETAIL_POINT_LIGHT, patchLambertVertex,
} from '../packages/renderer/src/models/RetailLighting.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { prepareSurfaceMesh, surfaceMeshHooks, CLIP_LIST_KEY, type MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import type { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { makeFog } from './_harness/skyFogRecord.js';

afterEach(() => { vi.restoreAllMocks(); });




const count = (s: string, needle: string) => s.split(needle).length - 1;






// ---------------------------------------------------------------- pipeline: frame hooks and composite stages

interface FakeRenderer {
  info: { autoReset: boolean; render: { calls: number; triangles: number; points: number; lines: number; frame: number } };
  autoClear: boolean;
  toneMapping: THREE.ToneMapping;
  target: THREE.WebGLRenderTarget | null;
  log: string[];
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  clear(): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
}

function fakeRenderer(): FakeRenderer {
  return {
    info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    autoClear: true, toneMapping: THREE.NoToneMapping, target: null, log: [],
    getRenderTarget() { return this.target; },
    setRenderTarget(t) { this.target = t; },
    clear() { this.log.push('clear'); },
    render(scene) { this.log.push((scene as THREE.Scene).isScene ? 'world' : 'quad'); },
    getDrawingBufferSize(v) { return v.set(64, 32); },
  };
}
const asRenderer = (r: FakeRenderer) => r as unknown as WorldCanvas;

function pipeline(effects: () => Readonly<GfxEffects> = () => NO_EFFECTS, env: GfxWorldEnv = NULL_ENV) {
  return new GfxPipeline({
    state: () => ({ chosen: 'high', active: 'high', effects: effects(), chosenEffects: effects() }), env: () => env,
  });
}

describe('Wave B seam: frame hooks', () => {
  it('before runs in registration order ahead of the world draw; after runs in reverse once the frame is done', () => {
    const p = pipeline();
    const r = fakeRenderer();
    const log: string[] = [];
    const render = r.render.bind(r);
    r.render = (o, c) => { log.push((o as THREE.Scene).isScene ? 'world' : 'composite'); render(o, c); };
    p.addFrameHook({ id: 'a', before: (ctx) => log.push(`a.before:${ctx.frame}`), after: () => log.push('a.after') });
    p.addFrameHook({ id: 'b', before: () => log.push('b.before'), after: () => log.push('b.after') });
    p.renderFrame(asRenderer(r), () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera()));
    expect(log).toEqual(['a.before:1', 'b.before', 'world', 'b.after', 'a.after']);
    expect(() => p.addFrameHook({ id: 'a' })).toThrow(/duplicate frame hook/);
    expect(p.frameHookIds).toEqual(['a', 'b']);
  });

  it('after A throws: B\'s after still runs, the renderer is restored, and A\'s error is rethrown', () => {
    const p = pipeline();
    const r = fakeRenderer();
    const outer = new THREE.WebGLRenderTarget(4, 4);
    r.target = outer;
    const bAfter = vi.fn();
    p.addFrameHook({ id: 'b', after: bAfter });
    p.addFrameHook({ id: 'a', after: () => { throw new Error('a.after'); } }); // runs first (reverse order)
    p.addFrameHook({ id: 'c', after: () => { throw new Error('c.after'); } });
    expect(() => p.renderFrame(asRenderer(r), () => {})).toThrow('c.after'); // the first error, from c (last registered, first after)
    expect(bAfter).toHaveBeenCalledTimes(1);
    expect(r.target).toBe(outer);
  });

  it('before B throws: B is logged once, C\'s before and after never run, A and B unwind, and the world still draws once', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = pipeline();
    const r = fakeRenderer();
    const log: string[] = [];
    p.addFrameHook({ id: 'a', before: () => log.push('a.before'), after: () => log.push('a.after') });
    p.addFrameHook({ id: 'b', before: () => { throw new Error('b'); }, after: () => log.push('b.after') });
    p.addFrameHook({ id: 'c', before: () => log.push('c.before'), after: () => log.push('c.after') });
    let draws = 0;
    p.renderFrame(asRenderer(r), () => { draws++; });
    expect(draws).toBe(1);
    expect(log).toEqual(['a.before', 'b.after', 'a.after']);
    p.renderFrame(asRenderer(r), () => { draws++; });
    expect(draws).toBe(2);
    expect(err).toHaveBeenCalledTimes(1); // once per hook id
  });

  it('after runs, and the renderer is restored, when the draw throws', () => {
    const p = pipeline();
    const r = fakeRenderer();
    const outer = new THREE.WebGLRenderTarget(4, 4);
    r.target = outer;
    const after = vi.fn();
    p.addFrameHook({ id: 'sun', after });
    expect(() => p.renderFrame(asRenderer(r), () => { throw new Error('draw'); })).toThrow('draw');
    expect(after).toHaveBeenCalledTimes(1);
    expect(r.target).toBe(outer);
  });

  it('the context carries the effects, the env and a frame counter', () => {
    const env = { ...NULL_ENV, sealedInterior: () => true };
    const p = pipeline(() => presetEffects('medium'), env);
    const seen: GfxFrameContext[] = [];
    p.addFrameHook({ id: 'x', before: (ctx) => seen.push(ctx) });
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => {});
    p.renderFrame(asRenderer(r), () => {});
    expect(seen.map((c) => c.frame)).toEqual([1, 2]);
    expect(seen[0].env).toBe(env);
    expect(seen[0].effects).toEqual(presetEffects('medium'));
  });
});

function fakeController(chosen: GfxPreset = 'classic'): GfxController & { subs: number; setActive(p: GfxPreset): void } {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get subs() { return subs.size; },
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    setActive: (p) => set({ ...state, active: p, effects: fx(p) }),
    shed: () => false,
    restore: () => false,
  };
}

function host(): GfxSceneHost {
  return { frameHook: null, frameShed: null };
}

describe('Wave B seam: install, the runtime and onEffects', () => {
  it('the default features are shadows, the sun aim, cloud detail, sky detail, the Veil, clear nights, the horizon ring and far haze, each called once with the runtime', () => {
    expect(GFX_FEATURES).toHaveLength(8);
    const features = [vi.fn(), vi.fn(), vi.fn()];
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController(), features });
    for (const f of features) { expect(f).toHaveBeenCalledTimes(1); expect(f).toHaveBeenCalledWith(inst.runtime); }
    inst.uninstall();
  });

  it('onEffects: nothing at Classic, the effects on attach and on change, NO_EFFECTS on detach', () => {
    const ctrl = fakeController('classic');
    const env = { ...NULL_ENV };
    const heard: Array<[GfxEffects, GfxWorldEnv]> = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, env,
      features: [(rt) => { rt.onEffects((e, en) => heard.push([{ ...e }, en])); }],
    });
    expect(heard).toEqual([]);
    ctrl.setPreset('low');
    expect(heard.at(-1)).toEqual([presetEffects('low'), env]);
    ctrl.setEffects({ aniso: false });
    expect(heard.at(-1)![0]).toEqual({ ...presetEffects('low'), aniso: false });
    const n = heard.length;
    ctrl.setEffects({ aniso: false }); // same flags: no repeat
    expect(heard).toHaveLength(n);
    ctrl.setPreset('classic');
    expect(heard.at(-1)![0]).toEqual(NO_EFFECTS);
    expect(heard).toHaveLength(n + 1);
    inst.uninstall();
    expect(heard).toHaveLength(n + 1); // already Classic: nothing more
  });

  it('onEffects: uninstall while attached fires NO_EFFECTS', () => {
    const ctrl = fakeController('medium');
    const heard: GfxEffects[] = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl,
      features: [(rt) => { rt.onEffects((e) => heard.push({ ...e })); }],
    });
    expect(heard).toEqual([presetEffects('medium')]);
    inst.uninstall();
    expect(heard).toEqual([presetEffects('medium'), NO_EFFECTS]);
    expect(ctrl.subs).toBe(0);
  });

  it('a throwing listener does not stop the others or the detach', () => {
    const ctrl = fakeController('low');
    const other = vi.fn();
    const h = host();
    const inst = installEnhancedGraphics({
      sceneManager: h, controller: ctrl,
      features: [(rt) => { rt.onEffects((e) => { if (e === NO_EFFECTS || !e.hemi) throw new Error('boom'); }); rt.onEffects(other); }],
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => ctrl.setPreset('classic')).toThrow('boom');
    expect(err).toHaveBeenCalledWith('[gfx] effects listener failed', expect.any(Error));
    expect(other).toHaveBeenLastCalledWith(NO_EFFECTS, NULL_ENV, NO_EFFECTS); // the third argument is the chosen set (water seam)
    expect(h.frameHook).toBeNull();
    expect(inst.attached).toBe(false);
  });

  it('with no phase installed (features: []) the pipeline has no frame hook, and a High frame just runs the world draw', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('high'), features: [] });
    expect(inst.pipeline.frameHookIds).toEqual([]);
    const r = fakeRenderer();
    let draws = 0;
    h.frameHook!(asRenderer(r), () => { draws++; });
    expect(draws).toBe(1);
    inst.uninstall();
    expect(h.frameHook).toBeNull();
  });


});

describe('Wave B seam: the world env', () => {
  it('NULL_ENV is empty', () => {
    expect([NULL_ENV.sun(), NULL_ENV.sealedInterior(), NULL_ENV.loadSetupModel(1), [...NULL_ENV.serverObjects()], NULL_ENV.playerRoot(), NULL_ENV.ownItemUiEffects(1)])
      .toEqual([null, false, null, [], null, undefined]);
  });

  it('NULL_ENV defaults for the far-haze accessors: no camera, draw distance 8, no fog host, fog on, not map view', () => {
    expect([NULL_ENV.camera(), NULL_ENV.effectiveDrawDistance(), NULL_ENV.fogHost(), NULL_ENV.distanceFogEnabled(), NULL_ENV.mapView()])
      .toEqual([null, 8, null, true, false]);
  });

  it('NULL_ENV and an env without the horizon sources have no land heights and no terrain centre', () => {
    expect([NULL_ENV.landHeights(), NULL_ENV.terrainCentre()]).toEqual([null, null]);
    const env = createGfxWorldEnv({
      skybox: { lights: null, isSealedInterior: false }, setupModels: { loadSetupModel: () => null },
      serverObjects: () => null, playerRoot: () => null, equipment: () => null,
    });
    expect([env.landHeights(), env.terrainCentre()]).toEqual([null, null]);
  });

  it('createGfxWorldEnv passes the land heights through and reads the terrain centre live', () => {
    const land = { read: () => null, colorOf: (): [number, number, number] => [0, 0, 0] };
    let centre: { blockX: number; blockY: number } | null = null;
    const terrain = { getLoadedMeshes: () => new Map(), getLoadRadius: () => 3, getLoadedCentre: () => centre };
    const env = createGfxWorldEnv({
      skybox: { lights: null, isSealedInterior: false }, setupModels: { loadSetupModel: () => null },
      serverObjects: () => null, playerRoot: () => null, equipment: () => null, terrain: () => terrain, landHeights: () => land,
    });
    expect(env.landHeights()).toBe(land);
    expect(env.terrainCentre()).toBeNull();
    centre = { blockX: 12, blockY: 34 };
    expect(env.terrainCentre()).toEqual({ x: 12, y: 34 });
  });

  it('createGfxWorldEnv reads the camera, draw distance, fog host, fog and map-view state live', () => {
    const cam = new THREE.PerspectiveCamera();
    const host = { setFogExtension: (_e: unknown) => {} };
    const fog = makeFog(0, 1, 2);
    const sm = { camera: cam, isFogSystemDisabled: false };
    let dd = 5;
    const env = createGfxWorldEnv({
      skybox: { lights: null, isSealedInterior: false, ...host }, setupModels: { loadSetupModel: () => null },
      serverObjects: () => null, playerRoot: () => null, equipment: () => null,
      sceneManager: sm, fog, effectiveDrawDistance: () => dd,
    });
    expect(env.camera()).toBe(cam);
    expect(env.effectiveDrawDistance()).toBe(5);
    dd = 9;
    expect(env.effectiveDrawDistance()).toBe(9);
    expect(env.fogHost()).not.toBeNull();
    expect(env.fogHost()).toBe(env.fogHost()); // one cached wrapper: no allocation per call
    expect(env.distanceFogEnabled()).toBe(true);
    fog.on = false;
    expect(env.distanceFogEnabled()).toBe(false);
    expect(env.mapView()).toBe(false);
    sm.isFogSystemDisabled = true;
    expect(env.mapView()).toBe(true);
  });

  it('loadedDrawDistance: Infinity (no lag) in NULL_ENV and without a source; otherwise the source, read live', () => {
    expect(NULL_ENV.loadedDrawDistance()).toBe(Infinity);
    const base = { skybox: { lights: null, isSealedInterior: false }, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null };
    expect(createGfxWorldEnv({ ...base, effectiveDrawDistance: () => 9 }).loadedDrawDistance()).toBe(Infinity);
    let loaded = 0;
    const env = createGfxWorldEnv({ ...base, effectiveDrawDistance: () => 9, loadedDrawDistance: () => loaded });
    expect(env.loadedDrawDistance()).toBe(0);
    loaded = 9;
    expect(env.loadedDrawDistance()).toBe(9);
  });

  it('worldFogActive: NULL_ENV and a sky without the field say true; otherwise the sky\'s value, read live', () => {
    expect(NULL_ENV.worldFogActive()).toBe(true);
    const base = { setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null };
    expect(createGfxWorldEnv({ ...base, skybox: { lights: null, isSealedInterior: false } }).worldFogActive()).toBe(true);
    const sky = { lights: null, isSealedInterior: false, worldFogActive: false };
    const env = createGfxWorldEnv({ ...base, skybox: sky });
    expect(env.worldFogActive()).toBe(false);
    sky.worldFogActive = true;
    expect(env.worldFogActive()).toBe(true);
  });

  it('fogHost passes restoreRetailFog through when the sky has it, and omits it when it does not', () => {
    let restored = 0;
    const base = { setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null };
    const withIt = createGfxWorldEnv({ ...base, skybox: { lights: null, isSealedInterior: false, setFogExtension: () => {}, restoreRetailFog: () => { restored++; } } });
    withIt.fogHost()!.restoreRetailFog!();
    expect(restored).toBe(1);
    const without = createGfxWorldEnv({ ...base, skybox: { lights: null, isSealedInterior: false, setFogExtension: () => {} } });
    expect(without.fogHost()!.restoreRetailFog).toBeUndefined();
  });

  it('createGfxWorldEnv without the far-haze sources falls back to the NULL_ENV defaults', () => {
    const env = createGfxWorldEnv({
      skybox: { lights: null, isSealedInterior: false }, setupModels: { loadSetupModel: () => null },
      serverObjects: () => null, playerRoot: () => null, equipment: () => null,
    });
    expect([env.camera(), env.effectiveDrawDistance(), env.fogHost(), env.distanceFogEnabled(), env.mapView()])
      .toEqual([null, 8, null, true, false]);
  });

  it('createGfxWorldEnv reads main\'s objects live, including the ones created late', () => {
    const sun = createSkyLightsRecord();
    const sky = { lights: sun, isSealedInterior: false };
    let som: { getAllObjects(): Map<number, never> } | null = null;
    let player: THREE.Object3D | null = null;
    const items = [{ id: 7, uiEffects: 0x20 }, { id: 8 }];
    const env = createGfxWorldEnv({
      skybox: sky, setupModels: { loadSetupModel: (id) => (id === 5 ? ({ id } as never) : null) },
      serverObjects: () => som, playerRoot: () => player, equipment: () => ({ getAll: () => items }),
    });
    expect(env.sun()).toBe(sun);
    expect(env.sealedInterior()).toBe(false);
    sky.isSealedInterior = true;
    expect(env.sealedInterior()).toBe(true);
    expect(env.loadSetupModel(5)).toEqual({ id: 5 });
    expect([...env.serverObjects()]).toEqual([]);
    som = { getAllObjects: () => new Map([[1, 'obj' as never]]) };
    expect([...env.serverObjects()]).toEqual(['obj']);
    expect(env.playerRoot()).toBeNull();
    player = new THREE.Group();
    expect(env.playerRoot()).toBe(player);
    expect([env.ownItemUiEffects(7), env.ownItemUiEffects(8), env.ownItemUiEffects(9)]).toEqual([0x20, undefined, undefined]);
  });
});

describe('Wave B seam: gfx-ab expectation tables', () => {
  it('base: every scene gets classic vs classic, fx:none and classic@end, all identical (the fx:raw and fx:direct scaffold rows went with the scaffold); waveb is the base table alone', () => {
    expect(BASE_TABLE.rows.map((r) => [r.scene, r.a, r.b, r.expect])).toEqual([
      ['*', 'classic', 'classic', 'identical'],
      ['*', 'classic', 'fx:none', 'identical'],
      ['*', 'classic', 'classic@end', 'identical'],
    ]);
    const w = resolveExpect('waveb');
    expect(w.rows.map((r) => r.table)).toEqual(['base', 'base', 'base']);
  });

});

// ================================================================ Wave C seam (gfx-wave-c-plan.md 4.1, section 6 "Seam")

const LIT_KINDS = ['landscape', 'object', 'envcell', 'cellobject'] as const;

describe('Wave C seam: the retail point-light GLSL', () => {
  it('the exported point-light GLSL is the retail vertex stage\'s own text (one struct, one term, in order)', () => {
    expect(GLSL_RETAIL_POINT_LIGHT).toBe(GLSL_POINT_LIGHT_STRUCT + GLSL_AC_POINT_LIGHT_FN);
    expect(GLSL_POINT_LIGHT_STRUCT).toMatch(/^\tstruct PointLight \{[\s\S]*\t\};\n$/);
    expect(GLSL_AC_POINT_LIGHT_FN).toMatch(/^\tvec3 acPointLight\( const in PointLight light, const in vec3 p, const in vec3 n \) \{/);
    for (const kind of LIT_KINDS) {
      const vs = patchLambertVertex(THREE.ShaderLib.lambert.vertexShader, kind, 'd3d');
      expect([kind, count(vs, GLSL_POINT_LIGHT_STRUCT), count(vs, GLSL_AC_POINT_LIGHT_FN)]).toEqual([kind, 1, 1]);
      expect(vs.indexOf(GLSL_POINT_LIGHT_STRUCT)).toBeLessThan(vs.indexOf(GLSL_AC_POINT_LIGHT_FN));
    }
  });
});





describe('Wave C seam: debug tools and runtime switches', () => {
  it('set returns true for a registered switch and false for an unknown one (never throws); info has no report until a phase registers one', () => {
    const bag: Record<string, unknown> = {};
    const flips: boolean[] = [];
    let rt: GfxRuntime | null = null;
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: fakeController('high'), debugBag: bag,
      features: [(r) => { rt = r; r.debugSwitch('shadowAlphaCasters', (on) => flips.push(on)); }],
    });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    expect(dbg.set('shadowAlphaCasters', false)).toBe(true);
    expect(dbg.set('shadowAlphaCasters', true)).toBe(true);
    expect(flips).toEqual([false, true]);
    expect(dbg.set('noSuchSwitch', true)).toBe(false);
    expect(() => dbg.set('', true)).not.toThrow();
    const info = dbg.info();
    expect(Object.keys(info)).toEqual([]);
    expect(info.shadows).toBeUndefined();
    const rm = rt!.debugInfo('shadows', () => ({ near: { calls: 3, triangles: 12 } }));
    expect(dbg.info().shadows).toEqual({ near: { calls: 3, triangles: 12 } });
    rm();
    expect(dbg.info().shadows).toBeUndefined();
    inst.uninstall();
  });



  it('GfxDebugRegistry: bad or duplicate names throw; a throwing report reads as its error', () => {
    const d = new GfxDebugRegistry();
    for (const bad of ['', 'Shadow', '1x', 'a-b', 'x'.repeat(33)]) expect(() => d.addSwitch(bad, () => {})).toThrow(/bad switch name/);
    d.addSwitch('a', () => {});
    expect(() => d.addSwitch('a', () => {})).toThrow(/duplicate switch/);
    d.addInfo('a', () => { throw new Error('boom'); });
    expect(() => d.addInfo('a', () => 1)).toThrow(/duplicate info/);
    expect(d.info()).toEqual({ a: { error: 'boom' } });
    expect(d.switchNames).toEqual(['a']);
  });

  it('GFX_FEATURES is shadows, the sun aim, cloud detail, sky detail, the Veil, clear nights, the horizon ring and far haze (the dropped Enhanced effects are gone)', () => {
    expect(GFX_FEATURES).toEqual([installShadows, installSunAim, installClouds, installSkyDetail, installSky, installClearNights, installHorizon, installHaze]);
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), features: [installShadows] });
    try {
      expect(inst.pipeline.frameHookIds).toEqual(['shadows']); // the shadows feature is a frame hook only: acgl2 samples the map itself, no three shader step
    } finally {
      inst.uninstall(); // a failed assertion must not leak a phase's upstream hook into later tests
    }
  });

  it('wavec is base + shadows + sky; both tables carry rows', () => {
    expect(EXPECT_TABLES.wavec.map((t) => t.id)).toEqual(['base', 'shadows', 'sky']);
    expect([SHADOWS_TABLE.rows.length > 0, SKY_TABLE.rows.length > 0]).toEqual([true, true]);
    expect(resolveExpect('wavec').rows.length).toBe(resolveExpect('waveb').rows.length + SHADOWS_TABLE.rows.length + SKY_TABLE.rows.length);
  });
});

// ---------------------------------------------------------------- upstream hooks

/** A synthetic GfxObj: two triangles on two surfaces (one double-sided), so createMesh builds two sub-meshes. */
function hookGfx(): GfxObj {
  const vertices = new Map<number, unknown>();
  [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([x, y], i) => vertices.set(i, {
    origin: { x, y, z: 0 }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: 0.1 * i, v: 0.2 }],
  }));
  const poly = (vi: number[], posSurface: number, sidesType: number) => ({ vertexIndices: vi, posUVIndices: [0, 0, 0], negUVIndices: [], posSurface, negSurface: 0, sidesType, stippling: 0 });
  const polys = [poly([0, 1, 2], 0, 0), poly([1, 3, 2], 1, 1)];
  return {
    surfaces: [0x08000001, 0x08000002], vertexArray: { vertices }, polygons: polys, polygonMap: new Map(),
    physicsPolygons: new Map(polys.map((p, i) => [i, p])), drawingBSP: null,
  } as unknown as GfxObj;
}

function hookRenderer(): ModelRenderer {
  const factory = {
    getMaterial: () => new THREE.MeshLambertMaterial(),
    getSurface: () => null,
  } as unknown as MaterialFactory;
  const mr = new ModelRenderer({ getFileData: () => null } as unknown as DatDatabase, factory);
  mr.loadGfxObj = () => hookGfx();
  return mr;
}

/** What a built group looks like, as data. */
function shapeOf(g: THREE.Group) {
  return g.children.map((c) => {
    const m = c as THREE.Mesh;
    return { attrs: Object.keys(m.geometry.attributes).sort(), index: Array.from(m.geometry.index!.array), renderOrder: m.renderOrder, userData: { ...m.geometry.userData } };
  });
}

describe('Wave C seam: the upstream surface hook (null by default; called once per sub-mesh when set)', () => {
  afterEach(() => { surfaceMeshHooks.prepared = null; });

  it('the hook starts null', () => {
    expect(surfaceMeshHooks.prepared).toBeNull();
  });

  it('createMesh: with the hook null the plain mesh; set, it sees each sub-mesh once and changes nothing', () => {
    const plain = shapeOf(hookRenderer().createMesh(0x01000001)!);
    expect(plain).toHaveLength(2);
    expect(plain.every((p) => p.attrs.join() === 'normal,position,uv')).toBe(true);
    const prepared: THREE.Mesh[] = [];
    surfaceMeshHooks.prepared = (mesh) => prepared.push(mesh);
    const g = hookRenderer().createMesh(0x01000001)!;
    expect(shapeOf(g)).toEqual(plain);
    expect(prepared).toEqual(g.children as THREE.Mesh[]);
  });

  it('prepareSurfaceMesh: render order unchanged with the hook null or set; the hook is called once per mesh, after the order is set; a throw is swallowed', () => {
    const clip = new THREE.MeshLambertMaterial();
    clip.userData[CLIP_LIST_KEY] = true;
    const mk = (m: THREE.Material) => new THREE.Mesh(new THREE.BufferGeometry(), m);
    const orders = (): number[] => {
      const a = mk(new THREE.MeshLambertMaterial()), b = mk(clip), c = mk(new THREE.MeshLambertMaterial());
      prepareSurfaceMesh(a); prepareSurfaceMesh(b, 5); prepareSurfaceMesh(c, 7);
      return [a.renderOrder, b.renderOrder, c.renderOrder];
    };
    const plain = orders();
    const seen: number[] = [];
    surfaceMeshHooks.prepared = (mesh) => seen.push(mesh.renderOrder);
    expect(orders()).toEqual(plain);
    expect(seen).toEqual(plain);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    surfaceMeshHooks.prepared = () => { throw new Error('hook'); };
    expect(orders()).toEqual(plain);
  });
});

// ---------------------------------------------------------------- review follow-ups (F3, F5, F6)

/** three's include resolution (WebGLProgram's resolveIncludes), applied recursively. */
function resolveChunks(src: string): string {
  return src.replace(/^[ \t]*#include +<([\w.]+)>/gm, (_m, name: string) => {
    const chunk = (THREE.ShaderChunk as Record<string, string>)[name];
    if (chunk === undefined) throw new Error(`no ShaderChunk ${name}`);
    return resolveChunks(chunk);
  });
}

/** A small GLSL preprocessor: #if/#ifdef/#ifndef/#elif/#else/#endif, #define/#undef, defined(). Returns the active lines and the final defines. */
function preprocess(src: string, defines: Record<string, string>): { lines: string[]; defs: Map<string, string> } {
  const defs = new Map(Object.entries(defines));
  const frames: Array<{ cond: boolean; taken: boolean }> = [];
  const live = () => frames.every((f) => f.cond);
  const evalCond = (expr: string): boolean => {
    let e = expr.replace(/\/\/.*$/, '').replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (_m, a?: string, b?: string) => (defs.has((a ?? b)!) ? '1' : '0'));
    for (let i = 0; i < 4; i++) e = e.replace(/\b[A-Za-z_]\w*\b/g, (id) => (defs.has(id) ? `(${defs.get(id) || '1'})` : '0'));
    return Boolean(new Function(`return (${e});`)());
  };
  const lines: string[] = [];
  for (const raw of src.split('\n')) {
    const t = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#\s*(ifdef|ifndef)\s+(\w+)/))) { const d = defs.has(m[2]); const c = m[1] === 'ifdef' ? d : !d; frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*if\s+(.*)$/))) { const c = live() ? evalCond(m[1]) : false; frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*elif\s+(.*)$/))) { const f = frames.at(-1)!; if (f.taken) f.cond = false; else { f.cond = evalCond(m[1]); f.taken = f.cond; } }
    else if (/^#\s*else\b/.test(t)) { const f = frames.at(-1)!; f.cond = !f.taken; f.taken = true; }
    else if (/^#\s*endif\b/.test(t)) frames.pop();
    else if (!live()) continue;
    else if ((m = t.match(/^#\s*define\s+(\w+)(?:\s+(.*))?$/))) defs.set(m[1], (m[2] ?? '').trim());
    else if ((m = t.match(/^#\s*undef\s+(\w+)/))) defs.delete(m[1]);
    else lines.push(raw);
  }
  expect(frames).toEqual([]);
  return { lines, defs };
}


// ================================================================ Enhanced water seam (enhanced-water plan, section 4, Step 0)

/** A controller whose state the test sets whole, so `effects` and `chosenEffects` can move independently. */
function pushController(first: GfxState): GfxController & { push(s: GfxState): void } {
  let state = first;
  const subs = new Set<(s: GfxState) => void>();
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    push: (s) => { state = s; for (const f of [...subs]) f(state); },
    setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
  };
}

describe('Water seam: onEffects hears the chosen effects', () => {
  const HIGH_FX = presetEffects('high'), MED_FX = presetEffects('medium');

  it('a chosen-only change emits, with the same effects in force and the new chosen set; a repeat emits nothing', () => {
    const ctrl = pushController({ chosen: 'high', active: 'medium', effects: MED_FX, chosenEffects: HIGH_FX });
    const env = { ...NULL_ENV };
    const heard: Array<[GfxEffects, GfxWorldEnv, GfxEffects]> = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, env,
      features: [(rt) => { rt.onEffects((e, en, chosen) => heard.push([{ ...e }, en, { ...chosen }])); }],
    });
    expect(heard).toEqual([[MED_FX, env, HIGH_FX]]);
    // Shed High -> Medium with an override turning the mirror off: `effects` (medium has no watermirror) is unchanged.
    const chosen2 = { ...HIGH_FX, watermirror: false };
    ctrl.push({ chosen: 'high', active: 'medium', effects: MED_FX, chosenEffects: chosen2 });
    expect(heard).toHaveLength(2);
    expect(heard[1]).toEqual([MED_FX, env, chosen2]);
    ctrl.push({ chosen: 'high', active: 'medium', effects: { ...MED_FX }, chosenEffects: { ...chosen2 } }); // same flags, fresh objects
    expect(heard).toHaveLength(2);
    // An effects-only change (a shed) still emits, chosen unchanged.
    ctrl.push({ chosen: 'high', active: 'low', effects: presetEffects('low'), chosenEffects: chosen2 });
    expect(heard[2]).toEqual([presetEffects('low'), env, chosen2]);
    inst.uninstall();
    expect(heard.at(-1)).toEqual([NO_EFFECTS, env, NO_EFFECTS]); // detach: NO_EFFECTS for both
  });

  it('the fanout starts at NO_EFFECTS for both: Classic at install emits nothing, and the first attach carries both sets', () => {
    const ctrl = pushController({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
    const heard: GfxEffects[][] = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl,
      features: [(rt) => { rt.onEffects((e, _en, chosen) => heard.push([{ ...e }, { ...chosen }])); }],
    });
    expect(heard).toEqual([]);
    ctrl.push({ chosen: 'high', active: 'high', effects: HIGH_FX, chosenEffects: HIGH_FX });
    expect(heard).toEqual([[HIGH_FX, HIGH_FX]]);
    inst.uninstall();
  });
});


describe('Water seam: the world env sources', () => {
  it('NULL_ENV: outdoors view, no sky colours, no blocks, radius 0', () => {
    expect([NULL_ENV.indoorView(), NULL_ENV.skyColors(), NULL_ENV.terrainBlocks().size, NULL_ENV.terrainLoadRadius()])
      .toEqual([false, null, 0, 0]);
  });

  it('createGfxWorldEnv forwards the indoor view, sky colours, terrain live; absent sources read empty', () => {
    const horizon = new THREE.Color(0.2, 0.3, 0.4), zenith = new THREE.Color(0.1, 0.1, 0.3);
    const sky = { lights: null, isSealedInterior: false, horizonColor: horizon, skyColor: zenith };
    let indoor: object | null = null;
    const blocks = new Map([[0x7f7fffff, { cellTerrainTypes: [], cellCornerTerrainTypes: [], geometry: { positions: new Float32Array(0) } }]]);
    let terrain: { getLoadedMeshes(): typeof blocks; getLoadRadius(): number } | null = null;
    const base = { setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null };
    const env = createGfxWorldEnv({ ...base, skybox: sky, indoorView: () => indoor, terrain: () => terrain });
    expect([env.indoorView(), env.terrainBlocks().size, env.terrainLoadRadius()]).toEqual([false, 0, 0]);
    expect(env.skyColors()).toEqual({ horizon, zenith });
    expect(env.skyColors()!.horizon).toBe(horizon);
    indoor = {};
    terrain = { getLoadedMeshes: () => blocks, getLoadRadius: () => 8 };
    expect([env.indoorView(), env.terrainBlocks(), env.terrainLoadRadius()]).toEqual([true, blocks, 8]);
    const bare = createGfxWorldEnv({ ...base, skybox: { lights: null, isSealedInterior: false } });
    expect([bare.indoorView(), bare.skyColors(), bare.terrainBlocks().size, bare.terrainLoadRadius()])
      .toEqual([false, null, 0, 0]);
  });
});

