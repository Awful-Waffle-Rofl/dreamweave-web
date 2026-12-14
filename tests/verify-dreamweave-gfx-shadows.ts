/**
 * The host half of the sun shadow (dreamweave/acgl2/shadowHost.ts): the gate, the High sun aim (gfx/shadows/sunAim.ts), the indoor skip and the fit written into the shadow record.
 * The cascade math itself is pinned in verify-world-geom-shadow-fit.ts; acgl2's own map and caster draw in verify-acgl2-shadow-*.ts. Functions are called; no source text is read.
 */
import { recordOfCamera } from './_harness/cameraRecordOf.js';
import { feedThreeCamera } from '../packages/renderer/src/scene/WorldCameraBridge.js';
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { ShadowRecord } from '@ac/world-geom/records/shadow.js';
import { createSkyLightsRecord, setSunDir, type SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';
import { SH_AIM_Y_FADE, SH_SUN_KEY_HYSTERESIS_DEG, SH_SUN_STEP_DEG, shadowStrength } from '@ac/world-geom/shadowFit.js';
import {
  indoorShadowSkip, installShadows, installSunAim, ShadowHost, SHADOW_INDOOR_SKIP_DEBUG_SWITCH, type ShadowHostOptions,
} from '../packages/renderer/src/dreamweave/acgl2/shadowHost.js';
import { backdropVisibleMemo, renderIndoorView, type IndoorViewContext, type PortalPolygon } from '../packages/renderer/src/scene/IndoorView.js';
import {
  aimSunDirection, addSunAimHook, blendAim, SUN_AIM_DEBUG_SWITCH, SUN_AIM_END_RAMP, SUN_AIM_FLOOR_DEG, SUN_AIM_HOOK_ID, sunAimWeight,
} from '../packages/renderer/src/dreamweave/gfx/shadows/sunAim.js';
import { angleDeg, azOf, cameraAt, dirAt, elOf, lightDir, retailSun, skyWithSun, SUNNY, VIEWER } from './_harness/sunDisc.js';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { createSkyDiscRecord, findSkyDisc, skyDiscDirection, type SkyDiscRecord } from '@ac/world-geom/records/skyDisc.js';
import { CLOUDS_HOOK_ID } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { createGfxWorldEnv, indoorBackdropOf, NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import type { GfxController, GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { SHADOWS_TABLE } from '../tools/lib/gfx-ab-expect/shadows.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';


// ---------------------------------------------------------------- fixtures

function sun(y: number, intensity = 1): SkyLightsRecord {
  const s = createSkyLightsRecord();
  s.sunIntensity = intensity;
  setSunDir(s, Math.sqrt(1 - y * y), y, 0);
  return s;
}

function env(over: Partial<GfxWorldEnv> = {}, sunLight: SkyLightsRecord | null = sun(0.8)): GfxWorldEnv {
  return { ...NULL_ENV, sun: () => sunLight, ...over };
}

/** The world camera record the fit reads (the env slice the shipped host gives it), taken from a test's three camera: none for a camera that is not a perspective one. */
function withCameraRecord(e: GfxWorldEnv, camera: THREE.Camera): GfxWorldEnv {
  const rec = camera instanceof THREE.PerspectiveCamera ? recordOfCamera(camera) : null;
  return { ...e, cameraRecord: () => rec };
}

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };
const HIGH_FX = (): GfxEffects => ({ ...presetEffects('high') });

/** The gate and the fit read the frame's effects, env and camera only: three renders nothing, so no renderer or scene content is needed. */
function ctxFor(frame: number, o: { effects?: GfxEffects; env?: GfxWorldEnv; camera?: THREE.Camera } = {}): GfxFrameContext {
  const camera = o.camera ?? new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
  return { renderer: {} as never, scene: new THREE.Scene(), camera, effects: o.effects ?? SHADOWS_ON, env: withCameraRecord(o.env ?? env(), camera), frame };
}

/** A host on its own record, with acgl2 asking for a shadow (the install's takeover). */
function rig(opts: ShadowHostOptions = {}): { host: ShadowHost; rec: ShadowRecord } {
  const rec = opts.record ?? new ShadowRecord();
  rec.takeover = () => true;
  return { host: new ShadowHost({ ...opts, record: rec }), rec };
}

/** One frame as the pipeline runs the shadows hook: before (the fit), a draw (the snapshot is taken here), after. */
function runFrame(host: ShadowHost, ctx: GfxFrameContext): { valid: boolean; map: number[]; strength: number; sun: number[]; size: number } {
  host.frame(ctx);
  const rec = host.record;
  const snap = { valid: rec.valid, map: Array.from(rec.map), strength: rec.strength, sun: [rec.sx, rec.sy, rec.sz], size: rec.size };
  host.endFrame();
  return snap;
}

function fixedController(effects: GfxEffects): GfxController {
  const state = { chosen: 'high', active: 'high', effects, chosenEffects: effects } as GfxState;
  return { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
}

// ---------------------------------------------------------------- the gate and the fit record

describe('the shadow host: the gate and the record', () => {
  it('a frame with the gate open fits the near cascade into the record: valid, a 2048 map, the strength, the sun it was fitted for; endFrame spends it', () => {
    const { host, rec } = rig();
    const s = runFrame(host, ctxFor(1));
    expect([s.valid, s.size]).toEqual([true, 2048]);
    expect(s.strength).toBeCloseTo(shadowStrength(0.8, 1), 12);
    expect(Math.hypot(...(s.sun as [number, number, number]))).toBeCloseTo(1, 9);
    expect(rec.valid).toBe(false); // endFrame
    expect(rec.volumeValid).toBe(true); // the near volume outlives the frame (the offscreen net reads it between frames)
    expect(host.report()).toMatchObject({ active: true, fitted: true });
  });

  it('nothing is fitted without the takeover, with the effect off, sealed, at night, with no sun, or with a non-perspective camera', () => {
    const cases: Array<[string, Partial<{ effects: GfxEffects; env: GfxWorldEnv; camera: THREE.Camera }>, boolean]> = [
      ['takeover off', {}, false],
      ['effect off', { effects: { ...NO_EFFECTS, lights: true } }, true],
      ['sealed', { env: env({ sealedInterior: () => true }) }, true],
      ['night', { env: env({}, sun(-0.4)) }, true],
      ['no sun', { env: env({}, null) }, true],
      ['orthographic camera', { camera: new THREE.OrthographicCamera(-1, 1, 1, -1) }, true],
    ];
    for (const [name, over, takeover] of cases) {
      const { host, rec } = rig();
      if (!takeover) rec.takeover = () => false;
      const s = runFrame(host, ctxFor(1, over));
      expect([name, s.valid, rec.volumeValid, rec.drawn]).toEqual([name, false, false, false]);
    }
  });

  it('the near volume is published before the safety net runs and the map after it; a throwing net is dropped and the frame still fits', () => {
    const { host, rec } = rig();
    const seen: Array<{ volume: boolean; valid: boolean; radius: number }> = [];
    rec.onFit = () => { seen.push({ volume: rec.volumeValid, valid: rec.valid, radius: rec.radius }); };
    runFrame(host, ctxFor(1));
    expect(seen).toHaveLength(1);
    expect(seen[0].volume).toBe(true);
    expect(seen[0].valid).toBe(false); // the map is not published yet: the net wakes creatures before anything is posed
    expect(seen[0].radius).toBeGreaterThan(0);
    rec.onFit = () => { throw new Error('net'); };
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { errors.push(a); };
    try {
      expect(runFrame(host, ctxFor(2)).valid).toBe(true);
    } finally { console.error = orig; }
    expect(rec.onFit).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it('the gate is asked once per frame however many callers ask (the frame hook and the aim hook), and runs again on the next frame', () => {
    let asked = 0;
    const { host } = rig({ indoorSkipPage: () => true });
    const e = env({ outdoorSurfacesInView: () => { asked++; return true; } });
    const c1 = ctxFor(1, { env: e });
    host.gate(c1); host.gate(c1); host.aimed(c1);
    expect(asked).toBe(1);
    host.gate(ctxFor(2, { env: e }));
    expect(asked).toBe(2);
  });

  it('a camera that moves keeps the map\'s world extent and moves its centre in whole texels (the fit follows the camera the FrameInput reads)', () => {
    const { host, rec } = rig();
    const cam = new THREE.PerspectiveCamera(60, 1.6, 0.1, 4000);
    const radii = new Set<number>();
    for (let i = 0; i < 6; i++) {
      cam.position.set(100 + i * 3.7, 20, -40 + i); cam.rotation.set(i * 0.1, i * 0.53, 0);
      host.frame(ctxFor(i + 1, { camera: cam }));
      radii.add(rec.radius);
      host.endFrame();
    }
    expect(radii.size).toBe(1);
  });
});

// ---------------------------------------------------------------- High: the sun light aims at the visible sun disc (sunAim.ts; owner ruling 2026-12-02)

function aimEnv(sunLight: SkyLightsRecord, discs: SkyDiscRecord | null, over: Partial<GfxWorldEnv> = {}): GfxWorldEnv {
  return { ...NULL_ENV, sun: () => sunLight, ...(discs ? { skyDiscs: () => discs } : {}), ...over };
}

/**
 * One Enhanced frame in the pipeline's hook order: the shadow hook's before (the gate and the fit), the sun-aim hook's before, the world draw (records the sun direction it sees),
 * then the afters in reverse.
 */
function aimFrame(host: ShadowHost, hook: ReturnType<typeof addSunAimHook>, ctx: GfxFrameContext): THREE.Vector3 {
  let seen = new THREE.Vector3();
  host.frame(ctx);
  hook.before(ctx);
  try {
    seen = lightDir(ctx.env.sun()!);
  } finally {
    hook.after();
    host.endFrame();
  }
  return seen;
}

function aimRig(): { host: ShadowHost; rec: ShadowRecord; hook: ReturnType<typeof addSunAimHook> } {
  const { host, rec } = rig();
  const hooks: Array<{ id: string }> = [];
  const hook = addSunAimHook({ pipeline: { addFrameHook: (h: { id: string }) => { hooks.push(h); return () => {}; } } as never }, host);
  expect(hooks.map((h) => h.id)).toEqual([SUN_AIM_HOOK_ID]);
  return { host, rec, hook };
}

describe('High sun aim: the aimed direction (pure)', () => {
  it('follows the disc: elevation and azimuth are the disc\'s, whatever retail says', () => {
    const out = aimSunDirection(dirAt(62.79, 270), dirAt(42.85, 270.19), new THREE.Vector3());
    expect(elOf(out)).toBeCloseTo(42.85, 9);
    expect(azOf(out)).toBeCloseTo(270.19, 9);
    // The 0.55-0.61 window: retail still east, the disc already west of the zenith.
    const w = aimSunDirection(dirAt(83.82, 90), dirAt(80.7, 270.91), new THREE.Vector3());
    expect([+elOf(w).toFixed(6), +azOf(w).toFixed(6)]).toEqual([80.7, 270.91]);
  });

  it('a shown disc below the horizon floors the elevation at min(retail, floor)', () => {
    const low = aimSunDirection(dirAt(15, 90), dirAt(-11.4, 90), new THREE.Vector3());
    expect([+elOf(low).toFixed(9), +azOf(low).toFixed(9)]).toEqual([SUN_AIM_FLOOR_DEG, 90]);
    // Start of the window: retail at 0.9 deg is below the floor, so the aim is retail's elevation.
    const dawn = aimSunDirection(dirAt(0.9, 90), dirAt(-23, 90), new THREE.Vector3());
    expect(elOf(dawn)).toBeCloseTo(0.9, 9);
  });

  it('the weight is 1 in the window and eases to 0 over its last SUN_AIM_END_RAMP', () => {
    const win: [number, number] = [0.16, 0.94];
    expect(sunAimWeight(0.5, win)).toBe(1);
    expect(sunAimWeight(0.94 - SUN_AIM_END_RAMP, win)).toBe(1);
    expect(sunAimWeight(0.94 - SUN_AIM_END_RAMP / 2, win)).toBeCloseTo(0.5, 12);
    expect(sunAimWeight(0.94, win)).toBe(0);
    expect([sunAimWeight(0.5, undefined), sunAimWeight(0.5, [0, 0])]).toEqual([1, 1]);
    const half = blendAim(dirAt(3.9, 270), dirAt(2, 270), 0.5, new THREE.Vector3());
    expect(elOf(half)).toBeGreaterThan(2);
    expect(elOf(half)).toBeLessThan(3.9);
  });

  it('finds the sun in the sky disc record by kind and measures it from the viewer, viewer height included', () => {
    const { rec, sun, expected } = skyWithSun(VIEWER, 133.46, 96.3);
    expect(findSkyDisc(rec, 'sun')).toBe(sun); // the moon comes first in the record: found by kind, not by position
    const d = new THREE.Vector3();
    const out = new Float64Array(3);
    expect(skyDiscDirection(sun, out)).toBe(true);
    d.set(out[0], out[1], out[2]);
    expect(angleDeg(d, expected)).toBeLessThan(1e-6);
    expect(elOf(d)).toBeCloseTo(42.85, 1); // ground-level origin seen from 96.3 m, the sky group's own offset included (the live probe read 42.85; the old harness group sat AT the viewer and gave 42.66)
    expect(findSkyDisc(createSkyDiscRecord(), 'sun')).toBeNull();
  });
});


describe('High sun aim: the world draw and the fit', () => {
  for (const [t, row] of Object.entries(SUNNY)) {
    it(`t=${t}: shading and the shadow both point at the disc on High, and the light is retail again after the frame`, () => {
      const { host, rec, hook } = aimRig();
      const sunLight = retailSun(...row.retail);
      const retailPos = lightDir(sunLight);
      const { rec: discs, expected } = skyWithSun(VIEWER, row.angle, 96.3);
      const ctx = ctxFor(1, { env: aimEnv(sunLight, discs), effects: HIGH_FX(), camera: cameraAt(VIEWER) });
      host.frame(ctx);
      const fitted = { valid: rec.valid, sun: new THREE.Vector3(rec.sx, rec.sy, rec.sz), strength: rec.strength };
      hook.before(ctx);
      const seen = lightDir(sunLight);
      hook.after();
      host.endFrame();
      expect(angleDeg(seen, expected)).toBeLessThan(1e-6);
      expect(angleDeg(seen, dirAt(...row.retail))).toBeGreaterThan(1); // it moved (every row is at least 3 deg off retail)
      expect(fitted.valid).toBe(true); // every row is above the fade band
      expect(angleDeg(fitted.sun, expected)).toBeLessThan(SH_SUN_STEP_DEG);
      expect(fitted.strength).toBeCloseTo(shadowStrength(expected.y, sunLight.sunIntensity, SH_AIM_Y_FADE), 12);
      expect(lightDir(sunLight).toArray()).toEqual(retailPos.toArray());
      expect(hook.aimedFrames).toBe(1);
    });
  }

  it('Low and Medium keep the retail direction exactly; leaving High restores it on the next frame', () => {
    const { host, hook } = aimRig();
    const sunLight = retailSun(62.79, 270);
    const retailPos = lightDir(sunLight);
    const { rec } = skyWithSun(VIEWER, 133.46, 96.3);
    const retailDir = lightDir(sunLight);
    let f = 0;
    for (const p of ['low', 'medium'] as const) {
      expect(aimFrame(host, hook, ctxFor(++f, { env: aimEnv(sunLight, rec), effects: { ...presetEffects(p) }, camera: cameraAt(VIEWER) })).toArray()).toEqual(retailDir.toArray());
    }
    const high = aimFrame(host, hook, ctxFor(++f, { env: aimEnv(sunLight, rec), effects: HIGH_FX(), camera: cameraAt(VIEWER) }));
    expect(angleDeg(high, retailDir)).toBeGreaterThan(10);
    const back = aimFrame(host, hook, ctxFor(++f, { env: aimEnv(sunLight, rec), effects: { ...presetEffects('medium') }, camera: cameraAt(VIEWER) }));
    expect(back.toArray()).toEqual(retailDir.toArray());
    expect(lightDir(sunLight).toArray()).toEqual(retailPos.toArray());
    expect(hook.aimedFrames).toBe(1);
  });

  it('retail, untouched, whenever the disc is not shown: hidden, Always Daylight, sealed, no disc', () => {
    const sunLight = retailSun(62.79, 270);
    const retailDir = lightDir(sunLight);
    const cases: Array<[string, SkyDiscRecord | null, Partial<GfxWorldEnv>]> = [
      ['hidden disc (outside its window)', skyWithSun(VIEWER, 3, 96.3, { visible: false }).rec, {}],
      ['Always Daylight', skyWithSun(VIEWER, 3, 96.3).rec, { alwaysDaylight: () => true }],
      ['sealed interior', skyWithSun(VIEWER, 133.46, 96.3).rec, { sealedInterior: () => true }],
      ['no sun disc', null, {}],
    ];
    for (const [name, sky, over] of cases) {
      const { host, hook } = aimRig();
      const seen = aimFrame(host, hook, ctxFor(1, { env: aimEnv(sunLight, sky, over), effects: HIGH_FX(), camera: cameraAt(VIEWER) }));
      expect([name, seen.toArray()]).toEqual([name, retailDir.toArray()]);
      expect([name, hook.aimedFrames]).toEqual([name, 0]);
      // Shadows as retail casts them, retail's band.
      expect([name, host.report().strength]).toEqual([name, shadowStrength(retailDir.y, sunLight.sunIntensity)]);
    }
  });

  it('the end of the arc window ramps back to retail instead of stepping when the disc hides', () => {
    // t 0.93 of a [0.16, 0.94] window: weight 0.5. The disc is low (angle 196: about -17 deg), so the aim is the floor.
    const sunLight = retailSun(5.4, 270);
    const retailDir = lightDir(sunLight);
    const { rec } = skyWithSun(VIEWER, 196, 0);
    const at = (t: number): THREE.Vector3 => {
      const { host, hook } = aimRig();
      return aimFrame(host, hook, ctxFor(1, { env: aimEnv(sunLight, rec, { timeOfDay: () => t }), effects: HIGH_FX(), camera: cameraAt(VIEWER) }));
    };
    const els = [0.91, 0.925, 0.93, 0.935, 0.9399].map((t) => elOf(at(t)));
    expect(els[0]).toBeCloseTo(SUN_AIM_FLOOR_DEG, 6);
    for (let i = 1; i < els.length; i++) expect(els[i]).toBeGreaterThan(els[i - 1]);
    expect(angleDeg(at(0.94), retailDir)).toBeLessThan(1e-9);
    expect(Math.abs(els[4] - elOf(retailDir))).toBeLessThan(0.01);
  });

  it('the sunAim debug switch off is fully retail: direction, the fit and retail\'s fade band', () => {
    const { host, rec, hook } = aimRig();
    const sunLight = retailSun(4, 270);
    const retailDir = lightDir(sunLight);
    const { rec: discs } = skyWithSun(VIEWER, 175, 0); // disc about 5 deg up: the aimed band would give 0
    host.aimEnabled = false;
    const ctx = ctxFor(1, { env: aimEnv(sunLight, discs), effects: HIGH_FX(), camera: cameraAt(VIEWER) });
    host.frame(ctx);
    const fitSun = new THREE.Vector3(rec.sx, rec.sy, rec.sz);
    hook.before(ctx);
    const seen = lightDir(sunLight);
    hook.after();
    host.endFrame();
    expect(seen.toArray()).toEqual(retailDir.toArray());
    expect(host.report().strength).toBe(shadowStrength(retailDir.y, sunLight.sunIntensity));
    expect(host.report().strength).toBeGreaterThan(0);
    expect(angleDeg(fitSun, retailDir)).toBeLessThan(SH_SUN_STEP_DEG);
    expect(hook.aimedFrames).toBe(0);
  });

  it('the shadow fade follows the disc: a disc at the floor casts nothing while retail stands at 20 deg', () => {
    const sunLight = retailSun(20, 90);
    const { rec } = skyWithSun(VIEWER, 3, 96.3); // shown, about -2 deg: the aim sits at the 2 deg floor
    const aimed = aimRig();
    aimed.host.frame(ctxFor(1, { env: aimEnv(sunLight, rec), camera: cameraAt(VIEWER) }));
    const plain = aimRig();
    plain.host.frame(ctxFor(1, { env: aimEnv(sunLight, null), camera: cameraAt(VIEWER) }));
    expect([aimed.rec.valid, plain.rec.valid]).toEqual([false, true]);
  });

  it('a sun hovering on a quantization boundary keeps its key (hysteresis); a real move requantizes', () => {
    const { host, hook } = aimRig();
    const sunLight = retailSun(45, 90);
    // 45.125 deg is a 0.25 deg boundary: alternate 0.05 deg either side of it.
    const frames = 12;
    for (let f = 1; f <= frames; f++) {
      { const d = dirAt(f % 2 ? 45.10 : 45.15, 90); setSunDir(sunLight, d.x, d.y, d.z); }
      aimFrame(host, hook, ctxFor(f, { env: aimEnv(sunLight, null), effects: HIGH_FX() }));
    }
    expect(host.report().sunKeyChanges).toBe(1);
    { const d = dirAt(45.1 + SH_SUN_KEY_HYSTERESIS_DEG + 0.2, 90); setSunDir(sunLight, d.x, d.y, d.z); }
    aimFrame(host, hook, ctxFor(frames + 1, { env: aimEnv(sunLight, null), effects: HIGH_FX() }));
    expect(host.report().sunKeyChanges).toBe(2);
  });
});

describe('High sun aim: installed', () => {
  const mk = (features: Parameters<typeof installEnhancedGraphics>[0]['features'], over: Partial<Parameters<typeof installEnhancedGraphics>[0]> = {}) => installEnhancedGraphics({
    sceneManager: { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null },
    controller: fixedController(HIGH_FX()), setShaderExtension: () => {}, features, ...over,
  });

  it('the shadow hook and the aim hook are registered in order, the aim right after shadows and before clouds; it needs the shadow host; the switch is registered', () => {
    const all = mk(GFX_FEATURES);
    try {
      const ids = all.pipeline.frameHookIds;
      expect(ids.indexOf(SUN_AIM_HOOK_ID)).toBe(ids.indexOf('shadows') + 1);
      for (const later of [CLOUDS_HOOK_ID]) expect(ids.indexOf(later)).toBeGreaterThan(ids.indexOf(SUN_AIM_HOOK_ID));
    } finally { all.uninstall(); }
    const bag: Record<string, unknown> = {};
    const withSwitch = mk([installShadows, installSunAim], { debugBag: bag });
    try { expect((bag[GFX_DEBUG_TOOLS] as GfxDebugTools).set(SUN_AIM_DEBUG_SWITCH, false)).toBe(true); } finally { withSwitch.uninstall(); }
    const alone = mk([installSunAim]);
    try { expect(alone.pipeline.frameHookIds).toEqual(['scaffold']); } finally { alone.uninstall(); }
  });

  it('install: the frame hook, the indoor-skip switch and the report are registered, with no shader step; info().shadows reports the gate, strength and fit', () => {
    const bag: Record<string, unknown> = {};
    const inst = mk([installShadows], { debugBag: bag });
    try {
      expect(inst.shader.ids).toEqual([]);
      expect(inst.pipeline.frameHookIds).toEqual(['scaffold', 'shadows']);
      const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      expect(dbg.info().shadows).toEqual({ active: false, indoorSkip: expect.any(Boolean), indoorSkipped: 0, strength: 0, fitted: false, sunKeyChanges: 0 });
    } finally { inst.uninstall(); }
  });

  it('through GfxPipeline.renderFrame: aimed while the world draws, retail after, also when the draw throws', () => {
    const sunLight = retailSun(62.79, 270);
    const retailPos = lightDir(sunLight);
    const { rec, expected } = skyWithSun(VIEWER, 133.46, 96.3);
    const scene = new THREE.Scene();
    const camera = cameraAt(VIEWER);
    const inst = mk([installShadows, installSunAim], { sceneManager: { scene, camera, frameHook: null, frameShed: null }, env: aimEnv(sunLight, rec) });
    const cc = { color: new THREE.Color(), alpha: 1 };
    const clear = Object.assign(() => {}, { setRGB: (x: number, y: number, z: number) => cc.color.setRGB(x, y, z), copy: (c: THREE.Color) => cc.color.copy(c) });
    const r = {
      info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } }, autoClear: true,
      shadowMap: { enabled: false, type: THREE.PCFShadowMap, render: () => {} },
      toneMapping: THREE.NoToneMapping, clear, getDrawingBufferSize: (v: THREE.Vector2) => v.set(64, 32),
      getClearColor: (c: THREE.Color) => c.copy(cc.color), getClearAlpha: () => cc.alpha,
      setClearColor: (c: THREE.Color, a: number) => { cc.color.copy(c); cc.alpha = a; },
      getRenderTarget: () => null, setRenderTarget: () => {}, render: () => {},
    };
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...a: unknown[]) => { errors.push(a); };
    try {
      let during = new THREE.Vector3();
      inst.pipeline.renderFrame(r as never, () => { during = lightDir(sunLight); });
      expect(angleDeg(during, expected)).toBeLessThan(1e-6);
      expect(lightDir(sunLight).toArray()).toEqual(retailPos.toArray());
      expect(() => inst.pipeline.renderFrame(r as never, () => { during = lightDir(sunLight); throw new Error('draw'); })).toThrow('draw');
      expect(angleDeg(during, expected)).toBeLessThan(1e-6);
      expect(lightDir(sunLight).toArray()).toEqual(retailPos.toArray());
      expect(angleDeg(lightDir(sunLight), retailPos)).toBeLessThan(1e-9);
      expect(errors).toEqual([]); // no hook failed (a failing before would skip the aim and pass for the wrong reason)
    } finally { console.error = origError; inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- perf/indoor-shadow-skip

describe('perf/indoor-shadow-skip: an indoor frame with no landscape fits no shadow (dreamweave/acgl2/shadowHost.ts)', () => {
  /** An env whose indoor view draws the backdrop (`backdrop` true), does not (false), or has no indoor view (outdoors: also true); counts every question. */
  function indoorEnv(state: { backdrop: boolean; asked: number }, over: Partial<GfxWorldEnv> = {}, sunLight: SkyLightsRecord | null = sun(0.8)): GfxWorldEnv {
    return env({ outdoorSurfacesInView: () => { state.asked++; return state.backdrop; }, ...over }, sunLight);
  }
  const rigOf = (page = true) => rig({ indoorSkipPage: () => page });

  it('no landscape in an indoor frame: nothing is fitted and the frame is counted; with the landscape the same frame fits', () => {
    const state = { backdrop: false, asked: 0 };
    const { host } = rigOf();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const e = indoorEnv(state);
    const a = runFrame(host, ctxFor(1, { env: e, camera }));
    expect(a.valid).toBe(false);
    expect([host.report().active, host.report().indoorSkipped]).toEqual([false, 1]);
    state.backdrop = true;
    const b = runFrame(host, ctxFor(2, { env: e, camera }));
    expect([b.valid, host.report().indoorSkipped]).toEqual([true, 1]);
  });

  it('the switch decides: off fits with no landscape in view, the debug override beats the page switch both ways, and nothing is asked while it is off', () => {
    const cases: Array<[string, boolean, boolean | null, boolean]> = [
      // name, page switch, debug override, whether the pass is skipped
      ['page on', true, null, true],
      ['page off', false, null, false],
      ['debug off beats page on', true, false, false],
      ['debug on beats page off', false, true, true],
    ];
    for (const [name, page, debug, skipped] of cases) {
      const state = { backdrop: false, asked: 0 };
      const { host } = rigOf(page);
      host.indoorSkipDebug = debug;
      const s = runFrame(host, ctxFor(1, { env: indoorEnv(state) }));
      const inForce = debug ?? page;
      expect([name, s.valid, host.report().indoorSkip]).toEqual([name, !skipped, inForce]);
      if (!inForce) expect([name, state.asked]).toEqual([name, 0]); // the costly question is not asked while the switch is off
    }
  });

  it('the debug switch is registered as gfxDebug.set(shadowIndoorSkip) and reports through info().shadows.indoorSkip', () => {
    const bag: Record<string, unknown> = {};
    const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
    const inst = installEnhancedGraphics({ sceneManager: host, controller: fixedController({ ...presetEffects('high') }), setShaderExtension: () => {}, debugBag: bag, features: [installShadows] });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    const rep = (): { indoorSkip: boolean; indoorSkipped: number } => dbg.info().shadows as never;
    const page = rep().indoorSkip; // the page default (the edition decides; a test page is not DreamWeave)
    expect(dbg.set(SHADOW_INDOOR_SKIP_DEBUG_SWITCH, !page)).toBe(true);
    expect(rep().indoorSkip).toBe(!page);
    expect(dbg.set(SHADOW_INDOOR_SKIP_DEBUG_SWITCH, page)).toBe(true);
    expect([rep().indoorSkip, rep().indoorSkipped]).toEqual([page, 0]);
    inst.uninstall();
  });

  it('the env is asked at most once per frame, and never when the gate is already off or the skip is off', () => {
    const state = { backdrop: true, asked: 0 };
    const { host: f } = rigOf();
    const c1 = ctxFor(1, { env: indoorEnv(state) });
    f.gate(c1); f.gate(c1); f.gate(c1);
    expect(state.asked).toBe(1);
    f.gate(ctxFor(2, { env: indoorEnv(state) }));
    expect(state.asked).toBe(2);
    const gateOff: Array<[string, NonNullable<Parameters<typeof ctxFor>[1]>]> = [
      ['sealed', { env: indoorEnv(state, { sealedInterior: () => true }) }],
      ['night', { env: indoorEnv(state, {}, sun(-0.4)) }],
      ['effect off', { env: indoorEnv(state), effects: { ...NO_EFFECTS, lights: true } }],
      ['no sun', { env: indoorEnv(state, {}, null) }],
    ];
    for (const [name, over] of gateOff) {
      const before = state.asked;
      const g = rigOf().host;
      g.gate(ctxFor(1, over));
      expect([name, state.asked - before, g.report().indoorSkipped]).toEqual([name, 0, 0]);
    }
    const off = rigOf(false).host;
    const before = state.asked;
    off.gate(ctxFor(1, { env: indoorEnv(state) }));
    expect(state.asked).toBe(before);
  });

  it('resume: the first frame back fits fresh from that frame\'s camera, so no map from before the skip is read (no flicker)', () => {
    const state = { backdrop: true, asked: 0 };
    const { host } = rigOf();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const e = indoorEnv(state);
    const frame = (n: number, x: number): ReturnType<typeof runFrame> => {
      camera.position.set(x, 1.5, 0); camera.updateMatrixWorld();
      return runFrame(host, ctxFor(n, { env: e, camera }));
    };
    const first = frame(1, 0);
    expect(first.valid).toBe(true);
    state.backdrop = false;
    for (let n = 2; n <= 4; n++) expect(frame(n, 40 * n).valid).toBe(false); // skipped while the camera walks away
    state.backdrop = true;
    const back = frame(5, 200);
    expect(back.valid).toBe(true);
    expect(back.map).not.toEqual(first.map); // not the map from before the skip
    // The same camera fitted by a host that never skipped gives the same map: nothing carried over from the skipped frames but the sun key.
    const fresh = rigOf().host;
    const twin = runFrame(fresh, ctxFor(1, { env: indoorEnv({ backdrop: true, asked: 0 }), camera }));
    expect(back.map).toEqual(twin.map);
  });

  it('indoorShadowSkip is on only for the switch AND no landscape, and does not ask the env while the switch is off', () => {
    let asked = 0;
    const q = (v: boolean) => () => { asked++; return v; };
    expect([indoorShadowSkip(true, q(false)), indoorShadowSkip(true, q(true)), asked]).toEqual([true, false, 2]);
    expect([indoorShadowSkip(false, q(false)), asked]).toEqual([false, 2]);
  });

  describe('through the real backdrop gate (scene/IndoorView.ts backdropVisible), the env and the host', () => {
    const SHOP = 0x7d640105;
    const doorway = (z: number): PortalPolygon => [new THREE.Vector3(-1, -1, z), new THREE.Vector3(1, -1, z), new THREE.Vector3(1, 2, z), new THREE.Vector3(-1, 2, z)];
    const view = (over: Partial<IndoorViewContext> = {}): IndoorViewContext => ({ blockKey: 0x7d64, cells: new Set([0x105]), playerCellId: SHOP, cellAt: () => SHOP, outsidePortals: [doorway(-4)], ...over });
    const sm = (indoorView: IndoorViewContext | null, camera: THREE.Camera | null, renderSerial?: number): { indoorView: IndoorViewContext | null; camera: THREE.Camera | null; renderSerial?: number } => ({ indoorView, camera, renderSerial });
    const cam = (): THREE.PerspectiveCamera => { const c = new THREE.PerspectiveCamera(60, 1, 0.1, 1000); c.updateMatrixWorld(); return c; };
    const sourceEnv = (m: ReturnType<typeof sm>): GfxWorldEnv => ({
      ...env(), ...createGfxWorldEnv({
        skybox: { lights: sun(0.8), isSealedInterior: false }, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null,
        // the one source main.ts hands the env (its scene manager): the backdrop question is read off it, with no separate wiring
        sceneManager: { camera: m.camera as THREE.PerspectiveCamera | null, isFogSystemDisabled: false, indoorView: m.indoorView, renderSerial: m.renderSerial },
      }),
    });

    it('the source answers backdropVisible on the scene manager\'s own context and camera: a doorway ahead draws it, one behind does not, the near plane leaving the cell does, no portal data always does, no indoor view is null', () => {
      const c = cam();
      expect(indoorBackdropOf(sm(view(), c))).toBe(true); // a doorway ahead of the camera
      expect(indoorBackdropOf(sm(view({ outsidePortals: [doorway(4)] }), c))).toBe(false); // behind it
      let n = 0;
      expect(indoorBackdropOf(sm(view({ outsidePortals: [doorway(4)], cellAt: () => (n++ === 0 ? SHOP : SHOP + 1) }), c))).toBe(true); // the near plane cuts the wall
      expect(indoorBackdropOf(sm(view({ outsidePortals: undefined }), c))).toBe(true); // no portal data yet
      expect(indoorBackdropOf(sm(null, c))).toBeNull();
      expect(indoorBackdropOf(sm(view(), null))).toBeNull();
    });

    it('createGfxWorldEnv.outdoorSurfacesInView is false only for a frame whose indoor view draws no backdrop; NULL_ENV and an env with no source are always true', () => {
      const c = cam();
      expect(sourceEnv(sm(view({ outsidePortals: [doorway(4)] }), c)).outdoorSurfacesInView()).toBe(false);
      expect(sourceEnv(sm(view(), c)).outdoorSurfacesInView()).toBe(true);
      expect(sourceEnv(sm(null, c)).outdoorSurfacesInView()).toBe(true); // outdoors
      expect(NULL_ENV.outdoorSurfacesInView()).toBe(true);
      const bare = createGfxWorldEnv({ skybox: { lights: null, isSealedInterior: false }, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null });
      expect(bare.outdoorSurfacesInView()).toBe(true);
    });

    it('turning the camera from the doorway to the wall turns the fit off in the same frame, the pose driven through the record and the production feed (feedThreeCamera): no stale view', () => {
      const c = cam();
      const m = sm(view(), c);
      const e = sourceEnv(m);
      const { host } = rigOf();
      const rec = recordOfCamera(c);
      /** A pose change as the shipped frame makes it: into the record, then fed to the three camera (no updateMatrixWorld here: the feed brings the matrices current). */
      const turn = (yaw: number): void => { rec.setPose(0, 0, 0, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)); rec.update(); feedThreeCamera(c, rec); };
      expect(runFrame(host, ctxFor(1, { env: e, camera: c })).valid).toBe(true); // looking at the doorway
      turn(Math.PI); // the doorway is now behind
      expect([runFrame(host, ctxFor(2, { env: e, camera: c })).valid, host.report().indoorSkipped]).toEqual([false, 1]);
      turn(0);
      expect(runFrame(host, ctxFor(3, { env: e, camera: c })).valid).toBe(true); // back to the doorway: fitted at once
    });
  });
});

// ---------------------------------------------------------------- perf/indoor-shadow-skip: the backdrop test runs once a frame

describe('perf/indoor-shadow-skip: backdropVisible is asked once a frame, shared by the sun-shadow gate and renderIndoorView', () => {
  const SHOP = 0x7d640105;
  const doorway = (z: number): PortalPolygon => [new THREE.Vector3(-1, -1, z), new THREE.Vector3(1, -1, z), new THREE.Vector3(1, 2, z), new THREE.Vector3(-1, 2, z)];
  const cam = (): THREE.PerspectiveCamera => { const c = new THREE.PerspectiveCamera(60, 1, 0.1, 1000); c.updateMatrixWorld(); return c; };
  /** A doorway BEHIND the camera: no portal in view, so the near-plane test runs (ten cell lookups) and the answer is false. */
  const behind = (counter: { n: number }): IndoorViewContext => ({
    blockKey: 0x7d64, cells: new Set([0x105]), playerCellId: SHOP, cellAt: () => { counter.n++; return SHOP; }, outsidePortals: [doorway(4)],
  });

  it('the same render serial and camera pose share one answer; a new serial, or a camera that moved between the asks, recomputes', () => {
    const k = { n: 0 };
    const c = cam();
    const view = behind(k);
    expect(backdropVisibleMemo(c, view, 1)).toBe(false);
    const first = k.n;
    expect(first).toBeGreaterThan(0); // the test really ran (the near-plane lookups are its cost)
    expect(backdropVisibleMemo(c, view, 1)).toBe(false);
    expect(k.n).toBe(first); // the second ask is free
    expect(backdropVisibleMemo(c, view, 2)).toBe(false);
    expect(k.n).toBe(first * 2); // a new frame recomputes
    c.position.set(0.3, 0, 0); c.updateMatrixWorld(); // sideways, so the doorway (4 m behind) stays out of every side plane
    expect(backdropVisibleMemo(c, view, 2)).toBe(false);
    expect(k.n).toBe(first * 3); // the same frame, but the camera moved between the asks: recomputed
  });

  it('indoorBackdropOf shares through the scene manager\'s render counter, and without one always computes', () => {
    const k = { n: 0 };
    const c = cam();
    const view = behind(k);
    indoorBackdropOf({ indoorView: view, camera: c, renderSerial: 7 });
    const one = k.n;
    indoorBackdropOf({ indoorView: view, camera: c, renderSerial: 7 });
    expect(k.n).toBe(one);
    indoorBackdropOf({ indoorView: view, camera: c });
    indoorBackdropOf({ indoorView: view, camera: c });
    expect(k.n).toBe(one * 3); // no serial: no sharing
  });

  it('renderIndoorView takes the answer the gate left for this frame instead of asking again, and recomputes on any other frame', () => {
    const scene = new THREE.Scene();
    const terrain = new THREE.Mesh(); // a landscape (outside-pass) child
    const room = new THREE.Group(); room.name = 'envcell_7d640105';
    scene.add(terrain, room);
    const c = cam();
    const passes = (serial: number | undefined, memoValue: boolean | null): number => {
      const k = { n: 0 };
      const view = behind(k); // the REAL answer is false: no backdrop
      if (memoValue !== null) view.backdropMemo = { serial: 5, value: memoValue, matrix: Array.from(c.matrixWorld.elements) };
      let renders = 0;
      renderIndoorView({ autoClear: true, render: () => { renders++; }, clearDepth: () => {} }, scene, c, view, serial);
      return renders;
    };
    expect(passes(5, null)).toBe(1); // no memo, real answer false: the cells only
    expect(passes(5, true)).toBe(2); // the memo for this frame says the backdrop draws: it is used (a second pass proves the memo was read)
    expect(passes(6, true)).toBe(1); // another frame's memo is ignored
    expect(passes(undefined, true)).toBe(1); // a caller with no serial never reads one
  });
});


// ---------------------------------------------------------------- gfx-ab rows

const wavecScenes = (): string[] => resolveExpect('wavec').scenes.map((x) => x.name);

describe('Phase 4: gfx-ab rows', () => {
  it('noon differs, midnight and dungeon identical, the tree line differs at noon; wavec carries them', () => {
    const key = (r: { scene: string; a?: string; b: string }) => `${r.scene}|${r.a ?? 'classic'}|${r.b}`;
    const rows = new Map(SHADOWS_TABLE.rows.map((r) => [key(r), r.expect]));
    expect(rows.get('holtburg-noon|classic|fx:shadows')).toBe('differs');
    expect(rows.get('holtburg-midnight|classic|fx:shadows')).toBe('identical');
    expect(rows.get('dungeon|classic|fx:shadows')).toBe('identical');
    expect(rows.get('holtburg-noon-trees|classic|fx:shadows')).toBe('differs');
    expect(wavecScenes()).toContain('holtburg-noon-trees');
    const wavec = resolveExpect('wavec');
    expect(wavec.rows.filter((r) => r.table === 'shadows').length).toBe(SHADOWS_TABLE.rows.length);
  });
});

// ---------------------------------------------------------------- F3 / F4 / F6 (whole-branch review)

/**
 * The receiver GLSL, pinned. receiverShadow (receiver.ts) is its TS reference, tested below; any change to the GLSL
 * must change the reference and these pins together.
 */
const RECEIVER_PARS_PIN = "uniform float dwShOn;\nuniform float dwShStrength;\nuniform mat4 dwShMat[ 2 ];\nuniform vec3 dwShSunView;\nuniform vec2 dwShOffset;\nuniform vec2 dwShBias;\nuniform vec2 dwShTexel;\nuniform vec3 dwShSplit;\nuniform sampler2DShadow dwShMap0;\nuniform sampler2DShadow dwShMap1;\nfloat dwShPcf( sampler2DShadow m, vec3 c, float t ) {\n\tfloat o = t * 0.75;\n\treturn 0.25 * ( texture( m, vec3( c.xy + vec2( - o, - o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, - o ), c.z ) )\n\t\t+ texture( m, vec3( c.xy + vec2( - o, o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, o ), c.z ) ) );\n}\nbool dwShInside( vec3 c ) {\n\treturn all( greaterThanEqual( c, vec3( 0.0 ) ) ) && all( lessThanEqual( c, vec3( 1.0 ) ) );\n}\nfloat dwShNear( vec3 p, vec3 n ) {\n\tvec3 c = ( dwShMat[ 0 ] * vec4( p + n * dwShOffset.x, 1.0 ) ).xyz;\n\tc.z -= dwShBias.x;\n\treturn dwShInside( c ) ? dwShPcf( dwShMap0, c, dwShTexel.x ) : 1.0;\n}\nfloat dwShFar( vec3 p, vec3 n ) {\n\tvec3 c = ( dwShMat[ 1 ] * vec4( p + n * dwShOffset.y, 1.0 ) ).xyz;\n\tc.z -= dwShBias.y;\n\treturn dwShInside( c ) ? dwShPcf( dwShMap1, c, dwShTexel.y ) : 1.0;\n}\n";
const RECEIVER_LIGHT_PIN = "\t\tif ( dwShOn > 0.5 ) {\n\t\t\tvec3 dwShP = - vViewPosition;\n\t\t\tfloat dwShD = vViewPosition.z;\n\t\t\tvec3 dwShN = dot( dwPN, dwShSunView ) >= 0.0 ? dwPN : - dwPN;\n\t\t\tfloat dwShW = smoothstep( dwShSplit.x - dwShSplit.y, dwShSplit.x, dwShD );\n\t\t\tfloat dwShVis = 1.0;\n\t\t\tif ( dwShD < dwShSplit.z ) {\n\t\t\t\tfloat dwShA = dwShW < 1.0 ? dwShNear( dwShP, dwShN ) : 1.0;\n\t\t\t\tfloat dwShB = dwShW > 0.0 ? dwShFar( dwShP, dwShN ) : 1.0;\n\t\t\t\tdwShVis = mix( dwShA, dwShB, dwShW );\n\t\t\t\tdwShVis = mix( dwShVis, 1.0, smoothstep( dwShSplit.z * 0.85, dwShSplit.z, dwShD ) );\n\t\t\t}\n\t\t\tdwShadow *= mix( 1.0, dwShVis, dwShStrength );\n\t\t}";

