/**
 * acgl2 M6 lightweight sun shadow, host side: the knob (`?acgl2shadow=1` forces it on, `=0` off, no parameter is on; the tier gate is verify-acgl2-shadow-threeoff.ts), the near-cascade record the host's
 * fit publishes (world-geom records/shadow.ts, written by dreamweave/acgl2/shadowHost.ts), and the install's step after `beginFrame` that hands the map to acgl2 only on frames acgl2 draws.
 */
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import * as THREE from 'three';
import { createSkyLightsRecord, setSunDir, type SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';
import { ShadowRecord, shadowRecord } from '@ac/world-geom/records/shadow.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { ShadowHost } from '../packages/renderer/src/dreamweave/acgl2/shadowHost.ts';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.ts';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { noopGl } from './_harness/acgl2NoopGl.ts';
import { acgl2ShadowFromSearch, createAcgl2Handle, shadowWanted } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';

afterEach(() => { shadowRecord.reset(); shadowRecord.takeover = null; shadowRecord.onFit = null; });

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

  it('shadowWanted: an explicit knob wins either way; the default is on', () => {
    const rows: Array<[boolean | null, boolean]> = [[null, true], [true, true], [false, false]];
    for (const [shadow, want] of rows) expect(shadowWanted({ shadow }), `shadow ${String(shadow)}`).toBe(want);
  });
});

// ---------------------------------------------------------------------------------------------------------------------- the record from the host's fit

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

function sun(): SkyLightsRecord {
  const s = createSkyLightsRecord();
  s.sunIntensity = 1;
  setSunDir(s, Math.sqrt(1 - 0.8 * 0.8), 0.8, 0);
  return s;
}

/** The world camera record the fit reads: the pose and lens the ctx's three camera used to carry. */
const CTX_CAMERA = recordOfCamera(new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000));

function ctx(frame = 1): GfxFrameContext {
  return { renderer: {} as never, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000), effects: SHADOWS_ON, env: { ...NULL_ENV, sun: () => sun(), cameraRecord: () => CTX_CAMERA }, frame };
}

describe('the near cascade record', () => {
  it('after the host fits, the record holds the map size, the world->map matrix, the sun and the receiver state, and no three object; endFrame clears it', () => {
    const rec = new ShadowRecord();
    rec.takeover = () => true;
    const host = new ShadowHost({ record: rec });
    expect(rec.valid).toBe(false);
    host.frame(ctx());
    expect(rec.valid).toBe(true);
    expect(rec.size).toBe(2048);
    expect(rec.sy).toBeCloseTo(0.8, 2); // the sun's direction as fitted (sun elevation 0.8, azimuth east: x 0.6), not the zenith a failed read would leave
    expect(rec.sx).toBeCloseTo(0.6, 2);
    expect(Math.hypot(rec.sx, rec.sy, rec.sz)).toBeCloseTo(1, 4);
    expect(rec.strength).toBeGreaterThan(0);
    expect(rec.bias).toBeGreaterThan(0);
    expect(rec.map[15]).toBeCloseTo(1, 6); // an affine map (w stays 1)
    expect(rec.map.some((v, i) => i < 15 && v !== 0)).toBe(true);
    expect(Object.keys(rec).filter((k) => /target|texture|framebuffer/i.test(k))).toEqual([]); // acgl2 owns the map: nothing three-shaped rides the record
    host.endFrame();
    expect(rec.valid).toBe(false);
  });

  it('a record nobody takes over is never fitted: the same frame leaves it invalid, and so does a takeover predicate that answers false', () => {
    for (const takeover of [null, () => false]) {
      const rec = new ShadowRecord();
      rec.takeover = takeover;
      new ShadowHost({ record: rec }).frame(ctx());
      expect([rec.valid, rec.volumeValid]).toEqual([false, false]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------- the install's step

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, ...({} as object) } as FrameStats;
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

const drawResult = { n: 1 };
function fakeAcgl2(calls: string[]): Acgl2Instance {
  const health: Acgl2Health = { ok: true };
  return {
    health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => { calls.push('beginFrame'); },
    drawOpaque: () => { calls.push('drawOpaque'); }, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined, restoreContext: () => undefined,
    drawShadowCasters: (size) => { calls.push(`casters:${size}`); return drawResult.n; },
    setShadowReceiver: (r) => { calls.push(r ? `receiver:${r.strength}` : 'receiver:off'); },
  };
}

function installRig(calls: string[], search = '') {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); land.name = 'land'; scene.add(land);
  const gl = noopGl();
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {}, render() {},
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, cameraRecord: recordOfCamera(camera), renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = fakeAcgl2(calls);
  const inst = installAcgl2({
    host, search, debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { skyPivots: () => null },
    sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    load: () => Promise.resolve(() => a), log: () => undefined, now: () => 0,
  });
  const publish = (): void => {
    const rec = shadowRecord;
    rec.valid = true; rec.size = 2048; rec.strength = 0.6; rec.offset = 0.1; rec.bias = 0.002;
    rec.sx = 0; rec.sy = 1; rec.sz = 0; rec.map.fill(0); rec.map[0] = rec.map[5] = rec.map[10] = rec.map[15] = 1;
  };
  const frame = (): void => { host.worldDrawHook!(host.renderer!, host.scene, host.camera); };
  const enable = async (): Promise<void> => { inst.setEnabled(true); await new Promise<void>((r) => setTimeout(r, 0)); };
  return { inst, calls, publish, frame, enable };
}

describe('the install hands the near map to acgl2 only when the knob is on and acgl2 draws the frame', () => {
  it('knob off (?acgl2shadow=0): acgl2 draws, no caster draw, no receiver', async () => {
    const calls: string[] = [];
    const r = installRig(calls, '?acgl2shadow=0');
    await r.enable();
    r.publish();
    r.frame();
    expect(calls).toContain('drawOpaque');
    expect(calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
  });

  it('knob on, record valid: the casters draw into acgl2\'s own map after beginFrame and before drawOpaque, then the receiver is set, and the record reads drawn', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.inst.handle.knobs.shadow = true;
    r.publish();
    r.frame();
    expect(calls).toEqual(['beginFrame', 'casters:2048', 'receiver:0.6', 'drawOpaque']);
    expect(shadowRecord.drawn).toBe(true);
    calls.length = 0;
    shadowRecord.valid = false;
    r.frame(); // a frame whose fit published nothing: acgl2 draws no shadow, and the record's `drawn` follows
    expect(calls).toEqual(['beginFrame', 'drawOpaque']);
    expect(shadowRecord.drawn).toBe(false);
  });

  it('knob on but the shadow pass published nothing this frame: acgl2 sets no receiver (the frame is the knob-off frame)', async () => {
    const calls: string[] = [];
    const r = installRig(calls);
    await r.enable();
    r.inst.handle.knobs.shadow = true;
    shadowRecord.valid = false;
    r.frame();
    expect(calls.filter((c) => c.startsWith('casters') || c.startsWith('receiver'))).toEqual([]);
  });

  it('the takeover predicate is true only with the knob on and acgl2 drawing the frame, and is released with the exclusion', async () => {
    const calls: string[] = [];
    const r = installRig(calls, '?acgl2shadow=0');
    expect(shadowRecord.takeover).toBeNull();
    await r.enable();
    const t = shadowRecord.takeover!;
    expect(t).not.toBeNull();
    expect(t()).toBe(false); // knob off
    r.inst.handle.knobs.shadow = true;
    expect(t()).toBe(true);
    r.inst.setEnabled(false);
    expect(shadowRecord.takeover).toBeNull();
  });

  it('gate matrix: absent and =1 hand the map to acgl2, =0 does not', async () => {
    const rows: Array<[string, boolean]> = [['', true], ['?acgl2shadow=1', true], ['?acgl2shadow=0', false]];
    for (const [search, drawn] of rows) {
      const calls: string[] = [];
      const r = installRig(calls, search);
      await r.enable();
      r.publish();
      r.frame();
      expect(calls.some((c) => c.startsWith('casters')), `search "${search}"`).toBe(drawn);
      expect(calls.some((c) => c.startsWith('receiver')), `search "${search}"`).toBe(drawn);
      expect(shadowRecord.takeover!(), `search "${search}"`).toBe(drawn);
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
      expect(calls.filter((c) => c.startsWith('casters'))).toEqual(['casters:2048']);
      expect(calls.filter((c) => c.startsWith('receiver'))).toEqual([]);
      calls.length = 0;
      drawResult.n = 0;
      r.publish();
      r.frame();
      expect(calls.filter((c) => c.startsWith('receiver'))).toEqual(['receiver:0.6']);
    } finally { drawResult.n = 1; }
  });
});

void (null as unknown as Acgl2Dats);
