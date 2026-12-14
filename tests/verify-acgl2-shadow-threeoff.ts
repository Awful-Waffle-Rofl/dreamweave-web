/**
 * acgl2 M6 threeOff plus the lightweight sun shadow: the real shadows frame hook (gfx/shadows) and the real acgl2 install, in a frame acgl2 draws alone (`?acgl2threeoff=1`; the shadow is
 * on by default there whenever the host's `shadows` effect is in force, the High tier's, and `?acgl2shadow=0` turns it off).
 * The hook is split: the near cascade FIT still runs and reaches acgl2's caster draw; three's pass, its caster render, its receiver and every render or compile call stay out.
 * (The knob, the record and the install step in a three frame are verify-acgl2-shadow-host.ts.)
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { acgl2ShadowRecord, casterExclusion, casterShadowsLive, nearCasterHook, nearCasterRecord, sunShadowsLive, threeOffGate, threeOffOn } from '../packages/renderer/src/dreamweave/gfx/shadows/live.ts';
import { installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.ts';
import { installShadows, installSunAim } from '../packages/renderer/src/dreamweave/gfx/shadows/index.ts';
import { SH_MAP_SIZE } from '../packages/renderer/src/dreamweave/gfx/shadows/constants.ts';
import type { GfxController, GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.ts';
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { legacyInstall } from './_harness/acgl2LegacyInstall.ts';

afterEach(() => { casterExclusion.begin = null; casterExclusion.end = null; sunShadowsLive.on = false; acgl2ShadowRecord.valid = false; acgl2ShadowRecord.target = null; acgl2ShadowRecord.takeover = null; acgl2ShadowRecord.drawn = false; nearCasterRecord.valid = false; nearCasterHook.fn = null; threeOffGate.active = null; drawResult.map = []; });

// ---------------------------------------------------------------------------------------------------------------------- the record from the real shadow pass

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

function stubRenderer() {
  const r = {
    shadowMap: {
      enabled: false, type: THREE.PCFShadowMap,
      render(lights: THREE.Light[]) {
        if (!r.shadowMap.enabled || lights.length === 0) return;
        r.casterRenders++;
        for (const l of lights as THREE.DirectionalLight[]) {
          const s = l.shadow;
          if (!s.map) { s.map = new THREE.WebGLRenderTarget(s.mapSize.x, s.mapSize.y); s.map.depthTexture = new THREE.DepthTexture(s.mapSize.x, s.mapSize.y); }
          s.updateMatrices(l);
        }
      },
    },
    info: { render: { calls: 0, triangles: 0 } },
    casterRenders: 0, autoClear: true, target: null as THREE.WebGLRenderTarget | null, clear: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5,
    getRenderTarget() { return r.target; },
    setRenderTarget(t: THREE.WebGLRenderTarget | null) { r.target = t; },
    render(scene: THREE.Scene, camera: THREE.Camera) { r.shadowMap.render([]); (scene.onAfterRender as (...a: unknown[]) => void)(r, scene, camera, r.target); },
    getClearColor(c: THREE.Color) { return c.copy(r.clear); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c: THREE.Color, a: number) { r.clear.copy(c); r.alpha = a; },
  };
  return r;
}

function sun(): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, 1);
  s.position.set(Math.sqrt(1 - 0.8 * 0.8) * 200, 0.8 * 200, 0);
  return s;
}

// ---------------------------------------------------------------------------------------------------------------------- the install's step

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, ...({} as object) } as FrameStats;
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;
const FB = { kind: 'fb' };
const TEX = { kind: 'depth' };

const drawResult = { n: 1, map: [] as number[] };
function fakeAcgl2(calls: string[]): Acgl2Instance {
  const health: Acgl2Health = { ok: true };
  return {
    health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => { calls.push('beginFrame'); },
    drawOpaque: () => { calls.push('drawOpaque'); }, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined, restoreContext: () => undefined,
    drawShadowCasters: (fb, size, map) => { calls.push(`casters:${fb === (FB as unknown) ? 'fb' : '?'}:${size}`); drawResult.map = Array.from(map); return drawResult.n; },
    setShadowReceiver: (r) => { calls.push(r ? `receiver:${r.texture === (TEX as unknown) ? 'tex' : '?'}:${r.strength}` : 'receiver:off'); },
  };
}

function installRig(calls: string[], search = '') {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); land.name = 'land'; scene.add(land);
  const sunLight = new THREE.DirectionalLight(); scene.add(sunLight);
  // The raw GL calls of the threeOff clear (bindFramebuffer, viewport, clear, ...) are no-ops; the three constants and queries the shadow step reads are real.
  const glBase: Record<string, unknown> = {
    FRAMEBUFFER_BINDING: 1, FRAMEBUFFER: 2, DEPTH_ATTACHMENT: 3, FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE: 4, FRAMEBUFFER_ATTACHMENT_OBJECT_NAME: 5, TEXTURE: 6,
    getParameter: () => FB,
    getFramebufferAttachmentParameter: (_t: number, _a: number, p: number) => (p === 4 ? 6 : TEX),
  };
  const gl = new Proxy(glBase, { get: (t, k) => (k in t ? t[k as string] : () => undefined) });
  const target = { kind: 'near-map' };
  /** Every three render, compile or shadow-map call the renderer was asked for (a threeOff frame must leave it empty). */
  const leaks: string[] = [];
  const logs: string[] = [];
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget(t: unknown) { if (t === target || (t !== null && t === acgl2ShadowRecord.target)) calls.push('bindMap'); }, render() { leaks.push('render'); },
    compile() { leaks.push('compile'); }, compileAsync() { leaks.push('compileAsync'); return Promise.resolve(); }, renderBufferDirect() { leaks.push('renderBufferDirect'); },
    shadowMap: { enabled: false, render() { leaks.push('shadowMap.render'); } },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = fakeAcgl2(calls);
  const inst = installAcgl2({
    host, search, ...legacyInstall(search), debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { sky: () => [sky], ported: () => [land] },
    sources: { sun: sunLight, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    setVisible: (o, v) => { o.visible = v; },
    load: () => Promise.resolve(() => a), log: (...a: unknown[]) => { logs.push(a.map(String).join(' ')); }, now: () => 0,
  });
  const publish = (): void => {
    const rec = acgl2ShadowRecord;
    rec.valid = true; rec.target = target; rec.size = 2048; rec.strength = 0.6; rec.offset = 0.1; rec.bias = 0.002;
    rec.sx = 0; rec.sy = 1; rec.sz = 0; rec.map.fill(0); rec.map[0] = rec.map[5] = rec.map[10] = rec.map[15] = 1;
  };
  const frame = (): void => { host.worldDrawHook!(host.renderer!, host.scene, host.camera, () => undefined); };
  const enable = async (): Promise<void> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); };
  return { inst, calls, publish, frame, enable, host, scene, camera, leaks, logs, sunLight };
}

// ---------------------------------------------------------------------------------------------------------------------- threeOff plus the shadow: the shadows hook is split

const nearCasterHookFn = (): (() => void) | null => nearCasterHook.fn;
const setNearHook = (fn: (() => void) | null): void => { nearCasterHook.fn = fn; };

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
      nearCasterRecord.valid = false;
      r.frame();
      expect(r.logs).toEqual([]);
      expect(r.leaks).toEqual([]);
      expect(r.calls.filter((c) => c !== 'bindMap').slice(0, 4)).toEqual(['beginFrame', `casters:fb:${SH_MAP_SIZE.near}`, expect.stringMatching(/^receiver:tex:/), 'drawOpaque']);
      expect(nearCasterRecord.valid).toBe(true);
      expect(heard).toBe(1);
      // What acgl2 was handed is the near cascade's fit: the matrix a standalone pass computes for the same sun and camera under the same takeover (three-mode fit, same math).
      const got = drawResult.map.slice();
      expect(got.length).toBe(16);
      expect(got[15]).toBeCloseTo(1, 6);
      expect(got.some((v, i) => i < 15 && v !== 0)).toBe(true);
      acgl2ShadowRecord.takeover = () => true;
      new ShadowFrame().render({ renderer: stubRenderer() as never, scene: new THREE.Scene(), camera: r.camera, effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => r.sunLight }, frame: 1 });
      expect(got).toEqual(Array.from(acgl2ShadowRecord.map));
      // The state the readers see between frames: acgl2 drew its casters.
      expect(acgl2ShadowRecord.drawn).toBe(true);
      expect(casterShadowsLive()).toBe(true);
    } finally { setNearHook(prevHook); }
  });

  it('the near map\'s framebuffer lookup binds the target once however many frames run, and again exactly once after a context restore (the old context\'s FBO and texture are not kept)', async () => {
    const r = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=1');
    const binds = (): number => { r.frame(); return r.calls.filter((c) => c === 'bindMap').length; };
    expect([binds(), binds(), binds(), binds()]).toEqual([1, 0, 0, 0]);
    r.host.renderer!.domElement.dispatchEvent(new Event('webglcontextlost'));
    r.host.renderer!.domElement.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.logs).toEqual([]);
    expect([binds(), binds()]).toEqual([1, 0]);
    expect(r.calls.some((c) => c.startsWith('casters'))).toBe(true); // the restored frames still draw the shadow
    expect(r.leaks).toEqual([]);
  });

  it('control, ?acgl2shadow=0 under threeOff at High: nothing is fitted or drawn, still no three call (three\'s pass must not run), and the readers see no live caster', async () => {
    const r = await threeOffRig('?acgl2=1&acgl2threeoff=1&acgl2shadow=0');
    sunShadowsLive.on = true; // three's own gate is on (effects carry shadows); it must not matter under threeOff
    nearCasterRecord.valid = false;
    r.frame();
    expect(r.leaks).toEqual([]);
    expect(nearCasterRecord.valid).toBe(false);
    expect(r.calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
    expect(r.calls).toContain('drawOpaque');
    expect(acgl2ShadowRecord.drawn).toBe(false);
    expect(casterShadowsLive()).toBe(false);
  });

  it('gate matrix under threeOff: the shadow is drawn exactly when the tier carries the shadows effect and the knob is not 0 (no knob = on, =1 = on, =0 = off); every cell leaves three untouched', async () => {
    const tiers: GfxPreset[] = ['classic', 'low', 'medium', 'high'];
    const knobs: Array<[string, boolean]> = [['', true], ['&acgl2shadow=1', true], ['&acgl2shadow=0', false]];
    for (const tier of tiers) for (const [knob, knobOn] of knobs) {
      const r = await threeOffRig(`?acgl2=1&acgl2threeoff=1${knob}`, tier);
      const want = presetEffects(tier).shadows && knobOn;
      expect(presetEffects(tier).shadows, `tier ${tier}`).toBe(tier === 'high');
      nearCasterRecord.valid = false;
      r.frame();
      const label = `tier ${tier} knob "${knob}"`;
      expect(r.logs, label).toEqual([]);
      expect(r.leaks, label).toEqual([]);
      expect(r.calls.some((c) => c.startsWith('casters')), label).toBe(want);
      expect(r.calls.some((c) => c.startsWith('receiver')), label).toBe(want);
      expect(nearCasterRecord.valid, label).toBe(want);
      expect(acgl2ShadowRecord.drawn, label).toBe(want);
      expect(r.calls, label).toContain('drawOpaque');
      r.inst.setEnabled(false);
      casterExclusion.begin = null; casterExclusion.end = null; acgl2ShadowRecord.takeover = null; threeOffGate.active = null; acgl2ShadowRecord.drawn = false; nearCasterRecord.valid = false;
    }
  });

  it('without threeOff the same casters-live reader is three\'s gate again', () => {
    expect(threeOffOn()).toBe(false);
    sunShadowsLive.on = true;
    expect(casterShadowsLive()).toBe(true);
    sunShadowsLive.on = false;
    acgl2ShadowRecord.drawn = true; // a stale acgl2 flag is ignored while three draws
    expect(casterShadowsLive()).toBe(false);
  });
});

void (null as unknown as Acgl2Dats);
