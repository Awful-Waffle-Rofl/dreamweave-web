/**
 * acgl2 M6 lightweight sun shadow, host side: the knob (`?acgl2shadow=1` forces it on, `=0` off, no parameter follows threeOff: off while three draws the frame; the threeOff half of the gate is verify-acgl2-shadow-threeoff.ts), the near-cascade record the shadow pass publishes
 * (gfx/shadows/live.ts `acgl2ShadowRecord`, written by pass.ts), and the install's step after `beginFrame` that hands the map to acgl2 only on frames acgl2 draws.
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { acgl2ShadowRecord, casterExclusion, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.ts';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.ts';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { acgl2ShadowFromSearch, createAcgl2Handle, shadowWanted } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';

afterEach(() => { casterExclusion.begin = null; casterExclusion.end = null; sunShadowsLive.on = false; acgl2ShadowRecord.valid = false; acgl2ShadowRecord.target = null; acgl2ShadowRecord.takeover = null; });

describe('the knob', () => {
  it('parses to a tri-state: 1, true, on, yes force it on; 0, false, off, no force it off; no parameter (or anything else) is the default, null', () => {
    expect(acgl2ShadowFromSearch('')).toBeNull();
    expect(acgl2ShadowFromSearch('?acgl2shadow=maybe')).toBeNull();
    expect(acgl2ShadowFromSearch('?acgl2shadow=0')).toBe(false);
    expect(acgl2ShadowFromSearch('?acgl2shadow=off')).toBe(false);
    expect(acgl2ShadowFromSearch('?acgl2shadow=No')).toBe(false);
    expect(acgl2ShadowFromSearch('?acgl2shadow=1')).toBe(true);
    expect(acgl2ShadowFromSearch('?acgl2shadow=ON')).toBe(true);
    expect(createAcgl2Handle('').knobs.shadow).toBeNull();
    expect(createAcgl2Handle('?acgl2shadow=1').knobs.shadow).toBe(true);
    expect(createAcgl2Handle('?acgl2shadow=0').knobs.shadow).toBe(false);
  });

  it('shadowWanted: an explicit knob wins either way; the default follows threeOff (on under it, off while three draws the frame)', () => {
    const rows: Array<[boolean | null, boolean, boolean]> = [
      [null, false, false], [null, true, true],
      [true, false, true], [true, true, true],
      [false, false, false], [false, true, false],
    ];
    for (const [shadow, threeOff, want] of rows) expect(shadowWanted({ shadow, threeOff }), `shadow ${String(shadow)} threeOff ${String(threeOff)}`).toBe(want);
  });
});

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

describe('the near cascade record', () => {
  it('after the pass draws, the record holds the near map target, its size, the world->map matrix and the sun; endFrame and a new render clear it', () => {
    const scene = new THREE.Scene();
    const m = new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), new THREE.MeshLambertMaterial()); m.castShadow = true; scene.add(m);
    const r = stubRenderer();
    sunShadowsLive.on = true;
    const f = new ShadowFrame();
    expect(acgl2ShadowRecord.valid).toBe(false);
    f.render({ renderer: r as never, scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 });
    const rec = acgl2ShadowRecord;
    expect(rec.valid).toBe(true);
    expect(rec.target).toBeInstanceOf(THREE.WebGLRenderTarget);
    expect(rec.size).toBeGreaterThan(0);
    expect(rec.sy).toBeGreaterThan(0.5); // the sun's direction as fitted (sun elevation 0.8)
    expect(Math.hypot(rec.sx, rec.sy, rec.sz)).toBeCloseTo(1, 4);
    expect(rec.strength).toBeGreaterThan(0);
    expect(rec.bias).toBeGreaterThan(0);
    expect(rec.map[15]).toBeCloseTo(1, 6); // an affine map (w stays 1)
    expect(rec.map.some((v, i) => i < 15 && v !== 0)).toBe(true);
    f.endFrame();
    expect(acgl2ShadowRecord.valid).toBe(false);
  });
});

describe('the takeover frame (acgl2 draws its own near shadow)', () => {
  function run(takeover: boolean) {
    const scene = new THREE.Scene();
    const m = new THREE.Mesh(new THREE.BoxGeometry(5, 5, 5), new THREE.MeshLambertMaterial()); m.castShadow = true; scene.add(m);
    const r = stubRenderer();
    sunShadowsLive.on = true;
    acgl2ShadowRecord.takeover = takeover ? () => true : null;
    const f = new ShadowFrame();
    f.render({ renderer: r as never, scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 });
    return { r, f };
  }
  it('three\'s pass does not run (no caster render, no passes, no exclusion bracket), the near map exists and is published, the receiver reads off', () => {
    let begun = 0;
    casterExclusion.begin = () => { begun++; };
    const { r, f } = run(true);
    expect(r.casterRenders).toBe(0);
    expect(begun).toBe(0);
    expect(acgl2ShadowRecord.valid).toBe(true);
    const t = acgl2ShadowRecord.target as THREE.WebGLRenderTarget;
    expect(t).toBeInstanceOf(THREE.WebGLRenderTarget);
    expect(t.depthTexture).toBeInstanceOf(THREE.DepthTexture);
    expect(t.depthTexture!.compareFunction).toBe(THREE.LessEqualCompare);
    expect(t.width).toBe(acgl2ShadowRecord.size);
    expect(acgl2ShadowRecord.map[15]).toBeCloseTo(1, 6);
    expect(acgl2ShadowRecord.map.some((v, i) => i < 15 && v !== 0)).toBe(true);
    expect((f as unknown as { uniforms: { dwShOn: { value: number } } }).uniforms.dwShOn.value).toBe(0);
  });
  it('control: without a takeover the same frame runs both cascades in three\'s pass', () => {
    const { r } = run(false);
    expect(r.casterRenders).toBe(2);
  });
  it('a takeover predicate that answers false runs three\'s pass as usual', () => {
    const scene = new THREE.Scene();
    const r = stubRenderer();
    sunShadowsLive.on = true;
    acgl2ShadowRecord.takeover = () => false;
    new ShadowFrame().render({ renderer: r as never, scene, camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun() }, frame: 1 });
    expect(r.casterRenders).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------- the install's step

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, ...({} as object) } as FrameStats;
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;
const FB = { kind: 'fb' };
const TEX = { kind: 'depth' };

const drawResult = { n: 1 };
function fakeAcgl2(calls: string[]): Acgl2Instance {
  const health: Acgl2Health = { ok: true };
  return {
    health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => { calls.push('beginFrame'); },
    drawOpaque: () => { calls.push('drawOpaque'); }, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined, restoreContext: () => undefined,
    drawShadowCasters: (fb, size) => { calls.push(`casters:${fb === (FB as unknown) ? 'fb' : '?'}:${size}`); return drawResult.n; },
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
  const gl = {
    FRAMEBUFFER_BINDING: 1, FRAMEBUFFER: 2, DEPTH_ATTACHMENT: 3, FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE: 4, FRAMEBUFFER_ATTACHMENT_OBJECT_NAME: 5, TEXTURE: 6,
    getParameter: () => FB,
    getFramebufferAttachmentParameter: (_t: number, _a: number, p: number) => (p === 4 ? 6 : TEX),
  };
  const target = { kind: 'near-map' };
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget(t: unknown) { if (t === target) calls.push('bindMap'); }, render() {},
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = fakeAcgl2(calls);
  const inst = installAcgl2({
    host, search, debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { sky: () => [sky], ported: () => [land] },
    sources: { sun: sunLight, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    setVisible: (o, v) => { o.visible = v; },
    load: () => Promise.resolve(() => a), log: () => undefined, now: () => 0,
  });
  const publish = (): void => {
    const rec = acgl2ShadowRecord;
    rec.valid = true; rec.target = target; rec.size = 2048; rec.strength = 0.6; rec.offset = 0.1; rec.bias = 0.002;
    rec.sx = 0; rec.sy = 1; rec.sz = 0; rec.map.fill(0); rec.map[0] = rec.map[5] = rec.map[10] = rec.map[15] = 1;
  };
  const frame = (): void => { host.worldDrawHook!(host.renderer!, host.scene, host.camera, () => undefined); };
  const enable = async (): Promise<void> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); };
  return { inst, calls, publish, frame, enable };
}

describe('the install hands the near map to acgl2 only when the knob is on and acgl2 draws the frame', () => {
  it('knob off (the default): acgl2 draws, no caster draw, no receiver', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.publish();
    r.frame();
    expect(calls).toContain('drawOpaque');
    expect(calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
  });

  it('knob on, record valid: the map target is bound once to find its framebuffer and depth texture, the casters draw after beginFrame and before drawOpaque, then the receiver is set', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.inst.handle.knobs.shadow = true;
    r.publish();
    r.frame();
    expect(calls.filter((c) => c !== 'bindMap')).toEqual(['beginFrame', 'casters:fb:2048', 'receiver:tex:0.6', 'drawOpaque']);
    expect(calls.filter((c) => c === 'bindMap').length).toBe(1);
    calls.length = 0;
    r.publish();
    r.frame();
    expect(calls.filter((c) => c === 'bindMap').length).toBe(0); // the same map: the lookup is cached
  });

  it('knob on but the shadow pass published nothing this frame: acgl2 sets no receiver (the frame is the knob-off frame)', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.inst.handle.knobs.shadow = true;
    acgl2ShadowRecord.valid = false;
    r.frame();
    expect(calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
  });

  it('the takeover predicate is true only with the knob on and acgl2 drawing the frame, and is released with the exclusion', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    expect(acgl2ShadowRecord.takeover).toBeNull();
    await r.enable();
    const t = acgl2ShadowRecord.takeover!;
    expect(t).not.toBeNull();
    expect(t()).toBe(false); // knob off (default)
    r.inst.handle.knobs.shadow = true;
    expect(t()).toBe(true);
    r.inst.handle.knobs.noPorted = true; // acgl2 does not draw the frame: three keeps its pass
    expect(t()).toBe(false);
    r.inst.handle.knobs.noPorted = false;
    r.inst.setEnabled(false);
    expect(acgl2ShadowRecord.takeover).toBeNull();
  });

  it('gate matrix, hybrid frame (threeOff off): the page parameter decides, and only an explicit =1 hands the map to acgl2 (absent and =0 leave the shadow to three)', async () => {
    const rows: Array<[string, boolean]> = [['', false], ['?acgl2shadow=1', true], ['?acgl2shadow=0', false]];
    for (const [search, drawn] of rows) {
      const calls: string[] = [];
      const r = installRig(calls, search);
      await r.enable();
      r.publish();
      r.frame();
      expect(calls.some((c) => c.startsWith('casters')), `search "${search}"`).toBe(drawn);
      expect(calls.some((c) => c.startsWith('receiver')), `search "${search}"`).toBe(drawn);
      expect(acgl2ShadowRecord.takeover!(), `search "${search}"`).toBe(drawn);
      r.inst.setEnabled(false);
    }
  });

  it('drawShadowCasters answering -1 (it did not clear and draw): no receiver is set; 0 (cleared, nothing in the light box) still sets it', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.inst.handle.knobs.shadow = true;
    drawResult.n = -1;
    try {
      r.publish();
      r.frame();
      expect(calls.filter((c) => c.startsWith('casters'))).toEqual(['casters:fb:2048']);
      expect(calls.filter((c) => c.startsWith('receiver'))).toEqual([]);
      calls.length = 0;
      drawResult.n = 0;
      r.publish();
      r.frame();
      expect(calls.filter((c) => c.startsWith('receiver'))).toEqual(['receiver:tex:0.6']);
    } finally { drawResult.n = 1; }
  });

  it('a frame acgl2 does not draw (noPorted) leaves the shadow entirely to three: no acgl2 step at all', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.inst.handle.knobs.shadow = true;
    r.inst.handle.knobs.noPorted = true;
    r.publish();
    r.frame();
    expect(calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
  });
});

void (null as unknown as Acgl2Dats);
