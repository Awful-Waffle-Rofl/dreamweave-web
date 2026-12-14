/**
 * acgl2 M6 threeOff plus the lightweight sun shadow: the real shadows frame hook (gfx/shadows) and the real acgl2 install, in a frame acgl2 draws alone (`?acgl2threeoff=1`; the shadow is
 * on by default there whenever the host's `shadows` effect is in force, the High tier's, and `?acgl2shadow=0` turns it off).
 * The hook is split: the near cascade FIT still runs and reaches acgl2's caster draw; three's pass, its caster render, its receiver and every render or compile call stay out.
 * (The knob, the record and the install step in a three frame are verify-acgl2-shadow-host.ts.)
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { ShadowRecord, shadowRecord } from '@ac/world-geom/records/shadow.js';
import { SH_NEAR_MAP_SIZE } from '@ac/world-geom/shadowFit.js';
import { casterShadowsLive, sunShadowsLive, threeOffGate, threeOffOn } from '../packages/renderer/src/dreamweave/gfx/shadows/live.ts';
import { installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.ts';
import { installShadows, installSunAim, ShadowHost } from '../packages/renderer/src/dreamweave/acgl2/shadowHost.ts';
import type { GfxController, GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { installAcgl2, SHADOW_IDLE_FRAMES, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';

afterEach(() => { sunShadowsLive.on = false; shadowRecord.reset(); shadowRecord.takeover = null; shadowRecord.onFit = null; threeOffGate.active = null; });

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

// ---------------------------------------------------------------------------------------------------------------------- the install's step

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, ...({} as object) } as FrameStats;
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

const drawResult = { n: 1, map: [] as number[] };
function fakeAcgl2(calls: string[]): Acgl2Instance {
  const health: Acgl2Health = { ok: true };
  return {
    health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => { calls.push('beginFrame'); },
    drawOpaque: () => { calls.push('drawOpaque'); }, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined, restoreContext: () => undefined,
    drawShadowCasters: (size, map) => { calls.push(`casters:${size}`); drawResult.map = Array.from(map); return drawResult.n; },
    setShadowReceiver: (r) => { calls.push(r ? `receiver:${r.strength}` : 'receiver:off'); },
    releaseShadowMap: () => { calls.push('releaseMap'); },
  };
}

function installRig(calls: string[], search = '') {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); land.name = 'land'; scene.add(land);
  const sunLight = new THREE.DirectionalLight(); scene.add(sunLight);
  // The raw GL calls of the threeOff clear (bindFramebuffer, viewport, clear, ...) are no-ops.
  const gl = new Proxy({} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => undefined) });
  /** Every three render, compile or shadow-map call the renderer was asked for (a threeOff frame must leave it empty). */
  const leaks: string[] = [];
  const logs: string[] = [];
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {}, render() { leaks.push('render'); },
    compile() { leaks.push('compile'); }, compileAsync() { leaks.push('compileAsync'); return Promise.resolve(); }, renderBufferDirect() { leaks.push('renderBufferDirect'); },
    shadowMap: { enabled: false, render() { leaks.push('shadowMap.render'); } },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = fakeAcgl2(calls);
  const inst = installAcgl2({
    host, search, debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { skyPivots: () => null },
    sources: { sun: sunLight, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    load: () => Promise.resolve(() => a), log: (...a: unknown[]) => { logs.push(a.map(String).join(' ')); }, now: () => 0,
  });
  const frame = (): void => { host.worldDrawHook!(host.renderer!, host.scene, host.camera, () => undefined); };
  const enable = async (): Promise<void> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); };
  return { inst, calls, frame, enable, host, scene, camera, leaks, logs, sunLight };
}

// ---------------------------------------------------------------------------------------------------------------------- threeOff plus the shadow: the shadows hook is split

const nearCasterHookFn = (): (() => void) | null => shadowRecord.onFit;
const setNearHook = (fn: (() => void) | null): void => { shadowRecord.onFit = fn; };

/** A controller whose effects in force are the real tier map's (GfxSettings `presetEffects`): `shadows` is on at High and nowhere below it. */
function tierController(tier: GfxPreset): GfxController {
  const effects = { ...presetEffects(tier) };
  const state: GfxState = { chosen: tier, active: tier, effects, chosenEffects: effects };
  return { get: () => state, subscribe: () => () => undefined, setPreset: () => undefined, setEffects: () => undefined, shed: () => false, restore: () => false };
}

describe('threeOff plus acgl2shadow: the cascade fit runs, acgl2 draws the near map with it, three renders and compiles nothing', () => {
  /** The real shadows hook (the real pipeline's threeOff frame) around the install's world draw; the sun is fixed so the fit is reproducible. */
  async function threeOffRig(search: string, tier: GfxPreset = 'high') {
    const calls: string[] = [];
    const r = installRig(calls, search);
    r.sunLight.position.set(Math.sqrt(1 - 0.8 * 0.8) * 200, 0.8 * 200, 0);
    r.camera.position.set(10, 3, -4);
    r.camera.updateMatrixWorld(true);
    const gfx = installEnhancedGraphics({
      sceneManager: r.host as never, controller: tierController(tier), setShaderExtension: () => undefined,
      features: [installShadows, installSunAim], env: { ...NULL_ENV, sun: () => r.sunLight },
    });
    await r.enable();
    const frame = (): void => {
      calls.length = 0; r.leaks.length = 0;
      const rend = r.host.renderer!;
      // The one host object is both the acgl2 scene host and the gfx scene host (SceneManager is both).
      const h = r.host as Acgl2SceneHost & GfxSceneHost;
      const world = (): void => h.worldDrawHook!(rend, h.scene, h.camera, () => undefined);
      if (h.frameHook) h.frameHook(rend, world); else world(); // Classic installs no Enhanced frame hook at all: the world draw runs bare
    };
    return { ...r, gfx, frame };
  }

  it('the hook is not a three render: the pipeline lists it nowhere in threeRenderingHookIds, and it runs in a threeOff frame', async () => {
    const r = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=1');
    expect(r.gfx.pipeline.threeRenderingHookIds).toEqual([]);
    expect(r.gfx.pipeline.frameHookIds).toContain('shadows');
    expect(threeOffOn()).toBe(true);
  });

  it.each(['?acgl2=1&acgl2threeoff=1', '?acgl2=1&acgl2threeoff=1&acgl2shadow=1'])('with threeOff and the shadow on (%s): zero three render/compile/shadow-map calls, the fit reaches acgl2 (its casters draw into the near map with the fitted matrix, then the receiver is set), the near-caster net hears the fit', async (search) => {
    const r = await threeOffRig(search);
    let heard = 0;
    const prevHook = nearCasterHookFn();
    setNearHook(() => { heard++; });
    try {
      shadowRecord.reset();
      r.frame();
      expect(r.logs).toEqual([]);
      expect(r.leaks).toEqual([]);
      expect(r.calls.slice(0, 4)).toEqual(['beginFrame', `casters:${SH_NEAR_MAP_SIZE}`, expect.stringMatching(/^receiver:/), 'drawOpaque']);
      expect(shadowRecord.volumeValid).toBe(true);
      expect(heard).toBe(1);
      // What acgl2 was handed is the near cascade's fit: the matrix a standalone pass computes for the same sun and camera under the same takeover (three-mode fit, same math).
      const got = drawResult.map.slice();
      expect(got.length).toBe(16);
      expect(got[15]).toBeCloseTo(1, 6);
      expect(got.some((v, i) => i < 15 && v !== 0)).toBe(true);
      const twin = new ShadowRecord();
      twin.takeover = () => true;
      new ShadowHost({ record: twin }).frame({ renderer: {} as never, scene: new THREE.Scene(), camera: r.camera, effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => r.sunLight }, frame: 1 });
      expect(got).toEqual(Array.from(twin.map));
      // The state the readers see between frames: acgl2 drew its casters.
      expect(shadowRecord.drawn).toBe(true);
      expect(casterShadowsLive()).toBe(true);
    } finally { setNearHook(prevHook); }
  });

  it('after a context restore the shadow still draws: the host keeps no GL object of the map (acgl2 owns it and allocates it again), and three is left untouched', async () => {
    const r = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=1');
    const casters = (): number => { r.frame(); return r.calls.filter((c) => c.startsWith('casters')).length; };
    expect([casters(), casters()]).toEqual([1, 1]);
    r.host.renderer!.domElement.dispatchEvent(new Event('webglcontextlost'));
    r.host.renderer!.domElement.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.logs).toEqual([]);
    expect([casters(), casters()]).toEqual([1, 1]);
    expect(r.leaks).toEqual([]);
  });

  it('control, ?acgl2shadow=0 under threeOff at High: nothing is fitted or drawn, still no three call (three\'s pass must not run), and the readers see no live caster', async () => {
    const r = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=0');
    sunShadowsLive.on = true; // three's own gate is on (effects carry shadows); it must not matter under threeOff
    shadowRecord.reset();
    r.frame();
    expect(r.leaks).toEqual([]);
    expect(shadowRecord.volumeValid).toBe(false);
    expect(r.calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
    expect(r.calls).toContain('drawOpaque');
    expect(shadowRecord.drawn).toBe(false);
    expect(casterShadowsLive()).toBe(false);
  });

  it('shadows idle for SHADOW_IDLE_FRAMES frames: the map is released once, on that frame and not before; a frame that draws resets the count', async () => {
    const off = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=0');
    const released: number[] = [];
    for (let i = 1; i <= SHADOW_IDLE_FRAMES + 5; i++) { shadowRecord.reset(); off.frame(); if (off.calls.includes('releaseMap')) released.push(i); }
    expect(released).toEqual([SHADOW_IDLE_FRAMES]);
    // control: a rig whose shadow draws every frame never releases
    const on = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=1');
    let rel = 0;
    for (let i = 0; i < SHADOW_IDLE_FRAMES + 5; i++) { shadowRecord.reset(); on.frame(); if (on.calls.includes('releaseMap')) rel++; }
    expect(rel).toBe(0);
    expect(on.calls.some((c) => c.startsWith('casters'))).toBe(true);
  });

  it('a frame that draws resets the idle count: 299 idle, one drawing frame, 299 idle release nothing; the next idle frame releases once', async () => {
    const r = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=1');
    const claimed = shadowRecord.takeover;
    expect(claimed).not.toBeNull();
    let releases = 0, draws = 0;
    const idle = (n: number): void => {
      for (let i = 0; i < n; i++) { shadowRecord.takeover = () => false; shadowRecord.reset(); r.frame(); if (r.calls.includes('releaseMap')) releases++; }
    };
    const draw = (): void => { shadowRecord.takeover = claimed; shadowRecord.reset(); r.frame(); if (r.calls.some((c) => c.startsWith('casters'))) draws++; if (r.calls.includes('releaseMap')) releases++; };
    idle(SHADOW_IDLE_FRAMES - 1);
    expect([releases, draws]).toEqual([0, 0]);
    draw();
    expect([releases, draws]).toEqual([0, 1]);
    idle(SHADOW_IDLE_FRAMES - 1);
    expect(releases).toBe(0); // without the reset the count would have carried over and released at the first idle frame after the draw
    idle(1);
    expect(releases).toBe(1);
  });

  it('gate matrix under threeOff: the shadow is drawn exactly when the tier carries the shadows effect and the knob is not 0 (no knob = on, =1 = on, =0 = off); every cell leaves three untouched', async () => {
    const tiers: GfxPreset[] = ['classic', 'low', 'medium', 'high'];
    const knobs: Array<[string, boolean]> = [['', true], ['&acgl2shadow=1', true], ['&acgl2shadow=0', false]];
    for (const tier of tiers) for (const [knob, knobOn] of knobs) {
      const r = await threeOffRig(`?acgl2=1&acgl2threeoff=1${knob}`, tier);
      const want = presetEffects(tier).shadows && knobOn;
      expect(presetEffects(tier).shadows, `tier ${tier}`).toBe(tier === 'high');
      shadowRecord.reset();
      r.frame();
      const label = `tier ${tier} knob "${knob}"`;
      expect(r.logs, label).toEqual([]);
      expect(r.leaks, label).toEqual([]);
      expect(r.calls.some((c) => c.startsWith('casters')), label).toBe(want);
      expect(r.calls.some((c) => c.startsWith('receiver')), label).toBe(want);
      expect(shadowRecord.volumeValid, label).toBe(want);
      expect(shadowRecord.drawn, label).toBe(want);
      expect(r.calls, label).toContain('drawOpaque');
      r.inst.setEnabled(false);
      shadowRecord.takeover = null; threeOffGate.active = null; shadowRecord.drawn = false; shadowRecord.reset();
    }
  });

  it('without threeOff the same casters-live reader is three\'s gate again', () => {
    expect(threeOffOn()).toBe(false);
    sunShadowsLive.on = true;
    expect(casterShadowsLive()).toBe(true);
    sunShadowsLive.on = false;
    shadowRecord.drawn = true; // a stale acgl2 flag is ignored while three draws
    expect(casterShadowsLive()).toBe(false);
  });
});

void (null as unknown as Acgl2Dats);
