/**
 * The Veil night sky: the `sky` feature's lifecycle and frame hook writing the three-free `skyVeil` record (C4-vl), the record and its data, the JS mirrors of the draw, and its gfx-ab rows.
 * Every assertion calls the shipped functions (no source text is read).
 */
import { TestCamera, TestGeometry, TestNode } from './_harness/testNode.js';
import { effectGaps } from '../tools/lib/draw-census-lib.js';
import { describe, expect, it } from 'vitest';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { installClearNights } from '../packages/renderer/src/dreamweave/gfx/sky/clearNights.js';
import { installHorizon } from '../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import { installHaze } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';
import { installEnhancedGraphics, GFX_FEATURES, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { installClearNights } from '../packages/renderer/src/dreamweave/gfx/sky/clearNights.js';
import { installHorizon } from '../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import { installHaze } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
/** The dropped bloom pass's threshold (docs/acgl2-dropped-enhanced.md section 1): the Veil stars stay under it. */
const BLOOM_THRESHOLD = 0.92;
import {
  BASE_SKY_HORIZON, BASE_SKY_ZENITH, FLUX_CUTOFF, PAL, POINT_SIZE_FALLBACK_MAX, REPLACED_GFX_IDS, SPLAT_CORE_MUL, SPLAT_DISCARD_BELOW, SPLAT_GAIN,
  SPLAT_CORE_RADIUS_MUL, SPLAT_HALO_MUL, SPLAT_HALO_WEIGHT, SPLAT_MIN_SIGMA_DEV, SPLAT_RADIUS_MUL, TONE_GAMMA, VEIL_STAR_PEAK,
} from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import {
  createSkyInstaller, installSky, readMaxPointSize, SKY_DEBUG_INFO, SKY_DEBUG_SWITCH, SKY_HOOK_ID, type SkyFeature, type SkyInstallerDeps,
} from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import {
  createVeilData, prepareStars, splatParams, splatSigma, starFlux, veilMatrixElements, veilStarAdd, veilTone, writeVeilFrame, type VeilStars,
} from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { createSkyLayersRecord, setSkyLayers, type SkyLayer } from '@ac/world-geom/records/skyLayers.js';
import { buildVeilSphere, clearSkyVeilRecord, createSkyVeilRecord, dropSkyVeilData, setSkyVeilData, veilSphere, type SkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import { buildCatalog } from '../packages/renderer/src/dreamweave/gfx/sky/catalog.js';
import { bakeFaces } from '../packages/renderer/src/dreamweave/gfx/sky/clouds.js';
import { bakeVeil } from '../packages/renderer/src/dreamweave/gfx/sky/veilBake.js';
import { refToThree, rotateRef } from '../packages/renderer/src/dreamweave/gfx/sky/rotation.js';
import { dirAzAlt } from '../packages/renderer/src/dreamweave/gfx/sky/skyMath.js';
import { HOLTBURG_MIDNIGHT_SKY, SKY_SCENE_MIN_PCT, SKY_TABLE } from '../tools/lib/gfx-ab-expect/sky.ts';
import { BASE_TABLE } from '../tools/lib/gfx-ab-expect/base.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';

// ---------------------------------------------------------------- fixtures

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
}

/** A sky layer record with the base sky box and one star dome layer (the dome the Veil replaces, unless `gfxId` says otherwise), as SkyboxRenderer writes it. */
function skyGroup(opts: { visible?: boolean; opacity?: number; fog?: boolean; renderOrder?: number; gfxId?: number } = {}) {
  const rec = createSkyLayersRecord();
  const part = { surfaceId: 0x08000005, mapped: true, additive: false };
  const base: SkyLayer = { index: 0, gfxId: 0x010015EE, cloud: false, base: true, dome: false, parts: [part], shown: true, opacity: 1 };
  const dome: SkyLayer = { index: (opts.renderOrder ?? -49) + 50, gfxId: opts.gfxId ?? REPLACED_GFX_IDS[0], cloud: false, base: false, dome: true, parts: [part], shown: opts.visible ?? true, opacity: opts.opacity ?? 0.8 };
  setSkyLayers(rec, [base, dome], true);
  rec.fogOverride = opts.fog ?? false;
  return { rec, dome, base };
}

const TINY = 2;
const tinyFaces = (): Uint8Array[] => Array.from({ length: 6 }, () => new Uint8Array(TINY * TINY * 4).fill(40));
const tinyStars = (): VeilStars => ({
  count: 2,
  dir: new Float32Array([0, 1, 0, 0, 0, 1]),
  color: new Float32Array([1, 1, 1, 0.5, 0.5, 0.5]),
  sigma: new Float32Array([0.6, 0.9]),
  halo: new Float32Array([0, 1]),
});

interface Rig {
  host: GfxSceneHost & { scene: TestNode };
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  hook: () => GfxFrameHook;
  feature: () => SkyFeature;
  env: GfxWorldEnv & { sealed: boolean; tod: number };
  sky: ReturnType<typeof skyGroup>;
  debug: GfxDebugTools;
  bakeCalls: number;
  record: SkyVeilRecord;
  ctx(over?: Partial<GfxFrameContext>): GfxFrameContext;
  renderer: { getPixelRatio(): number };
}

function rig(opts: { preset?: GfxPreset; bake?: SkyInstallerDeps['bake']; dome?: Parameters<typeof skyGroup>[0] } = {}): Rig {
  const host = { scene: new TestNode(), camera: new TestCamera(), frameHook: null, frameShed: null } as Rig['host'];
  const ctrl = fakeController(opts.preset ?? 'classic');
  const sky = skyGroup(opts.dome);
  const env = {
    ...NULL_ENV, sealed: false, tod: 0,
    skyLayers: () => sky.rec,
    sealedInterior: () => env.sealed,
    timeOfDay: () => env.tod,
  } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: SkyFeature | null = null;
  const r: Rig = {} as Rig;
  r.bakeCalls = 0;
  r.record = createSkyVeilRecord();
  const installer = createSkyInstaller({
    bake: opts.bake ?? (async () => { r.bakeCalls++; return { faces: tinyFaces(), stars: tinyStars() }; }),
    size: TINY,
    record: r.record,
  }, (f) => { feature = f; });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    onEffects: rt.onEffects, debugSwitch: rt.debugSwitch, debugInfo: rt.debugInfo, env: rt.env,
    pipeline: {
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, env, features: [capture], debugBag: bag });
  const renderer = { getPixelRatio: () => 2 };
  Object.assign(r, {
    host, ctrl, inst, env, sky, renderer,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    hook: () => hook!, feature: () => feature!,
    ctx: (over: Partial<GfxFrameContext> = {}) => ({
      renderer: renderer as unknown as WorldCanvas,
      effects: ctrl.get().effects, env, frame: 1, ...over,
    }),
  });
  return r;
}

/** Run one Enhanced frame's sky hook; what the record says after `before`, and whether the dome layer (which the Veil never writes) was left alone. */
function frame(r: Rig, over?: Partial<GfxFrameContext>) {
  const ctx = r.ctx(over);
  r.hook().before!(ctx);
  return { dome: r.sky.dome.shown, on: r.record.on };
}

async function ready(r: Rig): Promise<void> {
  frame(r); // starts the build
  await r.feature().building;
  expect(r.feature().state).toBe('ready');
}


// ---------------------------------------------------------------- constants, presets, features

describe('Veil: constants and wiring', () => {
  it('sky plus a star core never passes VEIL_STAR_PEAK, which is under the bloom threshold, whatever sky the star sits on', () => {
    expect(VEIL_STAR_PEAK).toBeLessThan(BLOOM_THRESHOLD);
    // the brightest star of the catalog (The Anchor, m 0.6) at its centre, in the whitest colour the ramp has
    const white = PAL[2].map((v) => v / 255);
    const s = white.map((c) => c * starFlux(0.6) * SPLAT_CORE_MUL * SPLAT_GAIN * (1 + SPLAT_HALO_WEIGHT));
    const luma = (c: readonly number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    // linear sky under it: none, the base gradient's horizon and zenith, the brightest cloud glow (0.259) over the horizon
    for (const g of [[0, 0, 0], [...BASE_SKY_HORIZON], [...BASE_SKY_ZENITH], BASE_SKY_HORIZON.map((v) => v + 0.259)]) {
      const add = veilStarAdd(g, s)!;
      const pixel = g.map((v, k) => veilTone(v) + add[k]); // the sphere wrote T(g); the star adds over it
      for (const c of pixel) expect(c).toBeLessThanOrEqual(VEIL_STAR_PEAK + 1e-12);
      expect(luma(pixel)).toBeLessThanOrEqual(VEIL_STAR_PEAK + 1e-12);
      expect(Math.max(...pixel)).toBeGreaterThan(VEIL_STAR_PEAK - 1e-6); // the core does reach the cap (not a vacuous pass)
    }
  });

  it('sky is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.sky).toBe(false);
    expect(presetEffects('classic').sky).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).sky).toBe(true);
  });

  it('the sky installer is the default feature before clear nights, the horizon ring and far haze and registers one hook, the veil switch and the sky report', () => {
    // Position by identity, not by a distance from the end: a feature appended after the haze must not move this pin.
    const at = (f: unknown): number => GFX_FEATURES.indexOf(f as never);
    expect(at(installSky)).toBeGreaterThanOrEqual(0);
    expect(at(installClearNights)).toBe(at(installSky) + 1); // clear nights directly after the sky
    expect(at(installHorizon)).toBeGreaterThan(at(installClearNights));
    expect(at(installHaze)).toBeGreaterThan(at(installHorizon));
    const r = rig({ preset: 'low' });
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual([SKY_HOOK_ID]);
      expect(SKY_DEBUG_SWITCH).toBe('veil');
      expect(SKY_DEBUG_INFO).toBe('sky');
      expect(Object.keys(r.debug.info())).toContain('sky');
      expect(r.debug.set('veil', false)).toBe(true);
      expect(r.debug.set('veil', true)).toBe(true);
    } finally { r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- lifecycle

describe('Veil: lifecycle', () => {
  it('Classic attaches no hook and writes nothing; Low builds into the record; back to Classic clears it and drops the data', async () => {
    const r = rig({ preset: 'classic' });
    try {
      expect(r.host.frameHook).toBeNull(); // Classic: no Enhanced frame, so the sky hook never runs
      expect(r.host.scene.children).toHaveLength(0);
      expect(r.bakeCalls).toBe(0);
      expect(r.record.faces).toBeNull();

      r.ctrl.setPreset('low');
      expect(r.host.frameHook).not.toBeNull();
      expect(r.feature().state).toBe('idle'); // nothing is built until a frame wants it
      await ready(r);
      expect(r.bakeCalls).toBe(1);
      expect([r.record.faces?.length, r.record.cubeSize, r.record.stars?.count, r.record.dataVersion]).toEqual([6, TINY, 2, 1]);
      expect(frame(r)).toEqual({ dome: true, on: true });
      expect(r.host.scene.children).toHaveLength(0); // nothing is added to the three scene
      expect((r.debug.info().sky as { pending: boolean }).pending).toBe(false);
      expect(effectGaps('low', ['sky'], r.debug.info())).toEqual([]); // the draw census reads the REAL report: a ready Veil is `built`

      r.ctrl.setPreset('classic');
      expect(r.host.frameHook).toBeNull();
      expect([r.record.on, r.record.faces, r.record.stars]).toEqual([false, null, null]);
      expect(r.record.dataVersion).toBe(2); // dropped: a reader re-copies
      expect(r.feature().objects).toBeNull();
      expect(r.feature().state).toBe('idle');
    } finally { r.inst.uninstall(); }
  });

  it('an override turning sky off while Enhanced stays attached tears down the same way; on again rebuilds at once from the kept bake', async () => {
    const r = rig({ preset: 'medium' });
    try {
      await ready(r);
      frame(r);
      r.ctrl.setEffects({ sky: false });
      expect(r.host.frameHook).not.toBeNull();
      expect(r.record.faces).toBeNull();
      expect(frame(r)).toEqual({ dome: true, on: false });
      expect(r.feature().lastReason).toBe('off');
      r.ctrl.setEffects({ sky: true });
      // the bake is kept: the rebuild is immediate, and the Veil draws in that very frame (gfx-ab captures in one task)
      expect(frame(r)).toEqual({ dome: true, on: true });
      expect(r.feature().state).toBe('ready');
      expect(r.bakeCalls).toBe(1);
      r.ctrl.setPreset('classic');
      expect(r.record.on).toBe(false);
      r.ctrl.setPreset('low');
      expect(frame(r)).toEqual({ dome: true, on: true });
      expect(r.bakeCalls).toBe(1);
    } finally { r.inst.uninstall(); }
  });

  it('sky toggled off and on while the bake is still running reuses that bake (one worker)', async () => {
    let release: (f: { faces: Uint8Array[]; stars: VeilStars }) => void = () => {};
    let calls = 0;
    const r = rig({ preset: 'low', bake: () => { calls++; return new Promise((res) => { release = res; }); } });
    try {
      frame(r);
      r.ctrl.setEffects({ sky: false });
      r.ctrl.setEffects({ sky: true });
      frame(r);
      r.ctrl.setPreset('classic');
      r.ctrl.setPreset('low');
      frame(r);
      expect(calls).toBe(1);
      const pending = r.feature().building;
      release({ faces: tinyFaces(), stars: tinyStars() });
      await pending;
      expect(r.feature().state).toBe('ready');
      expect(frame(r)).toEqual({ dome: true, on: true });
      expect(calls).toBe(1);
    } finally { r.inst.uninstall(); }
  });

  it('a build still baking when the player goes back to Classic is discarded when it lands', async () => {
    let release: (f: { faces: Uint8Array[]; stars: VeilStars }) => void = () => {};
    const r = rig({ preset: 'low', bake: () => new Promise((res) => { release = res; }) });
    try {
      frame(r);
      expect(r.feature().state).toBe('baking');
      expect((r.debug.info().sky as { pending: boolean }).pending).toBe(true); // gfx-ab waits on this
      expect(effectGaps('low', ['sky'], r.debug.info())).toEqual(['low: star veil not drawn (sky state baking, gate building)']); // not built yet: the census names it
      const pending = r.feature().building;
      r.ctrl.setPreset('classic');
      release({ faces: tinyFaces(), stars: tinyStars() });
      await pending;
      expect(r.feature().objects).toBeNull();
      expect(r.feature().state).toBe('idle');
      expect(r.record.faces).toBeNull();
      // the landed bake is still kept for the next build
      r.ctrl.setPreset('low');
      expect(frame(r)).toEqual({ dome: true, on: true });
    } finally { r.inst.uninstall(); }
  });

  const throwingFallback = () => { throw new Error('main-thread bake failed'); };
  const silentWorker = () => ({ onmessage: null, onerror: null, onmessageerror: null, postMessage() {}, terminate() {} }) as unknown as Worker;
  const erroringWorker = (): Worker => {
    const w = { onmessage: null, onerror: null as null | (() => void), onmessageerror: null,
      postMessage() { queueMicrotask(() => w.onerror?.()); }, terminate() {} };
    return w as unknown as Worker;
  };
  for (const [name, makeWorker] of [['a worker that never replies', silentWorker], ['a worker error', erroringWorker]] as const) {
    it(`${name} with a throwing main-thread fallback ends failed, never hangs, and a later build bakes again`, async () => {
      let calls = 0;
      const err = console.error;
      console.error = () => {};
      const r = rig({ preset: 'low', bake: (size) => { calls++; return calls === 1 ? bakeVeil(size, { makeWorker, local: throwingFallback, timeoutMs: 5 }) : Promise.resolve({ faces: tinyFaces(), stars: tinyStars() }); } });
      try {
        frame(r);
        await r.feature().building;
        expect(r.feature().state).toBe('failed');
        expect((r.debug.info().sky as { error: string }).error).toBe('main-thread bake failed');
        r.ctrl.setEffects({ sky: false });
        r.ctrl.setEffects({ sky: true });
        frame(r);
        expect(calls).toBe(2); // the failed bake was not kept: a new one started
        await r.feature().building;
        expect(r.feature().state).toBe('ready');
        expect(frame(r)).toEqual({ dome: true, on: true });
      } finally { console.error = err; r.inst.uninstall(); }
    });
  }

  it('failed, then sky off and on: the second bake succeeds and the Veil draws', async () => {
    let calls = 0;
    const err = console.error;
    console.error = () => {};
    const r = rig({ preset: 'low', bake: async () => { calls++; if (calls === 1) throw new Error('first bake failed'); return { faces: tinyFaces(), stars: tinyStars() }; } });
    try {
      frame(r);
      await r.feature().building;
      expect(r.feature().state).toBe('failed');
      expect(frame(r)).toEqual({ dome: true, on: false });
      r.ctrl.setEffects({ sky: false });
      r.ctrl.setEffects({ sky: true });
      frame(r);
      await r.feature().building;
      expect([calls, r.feature().state]).toEqual([2, 'ready']);
      expect(frame(r)).toEqual({ dome: true, on: true });
    } finally { console.error = err; r.inst.uninstall(); }
  });

  it('a failed bake leaves the retail dome drawing and reports failed', async () => {
    const r = rig({ preset: 'low', bake: async () => { throw new Error('no worker'); } });
    const err = console.error;
    console.error = () => {};
    try {
      frame(r);
      await r.feature().building;
      expect(r.feature().state).toBe('failed');
      expect(frame(r)).toEqual({ dome: true, on: false });
      expect((r.debug.info().sky as { error: string }).error).toBe('no worker');
    } finally { console.error = err; r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- before / after

describe('Veil: the frame hook writes the record and leaves three alone', () => {
  it('stands in for a visible dome with its opacity, the pixel ratio and the REF-to-world matrix of the time of day', async () => {
    const r = rig({ preset: 'low', dome: { opacity: 0.6, renderOrder: -47 } });
    try {
      await ready(r);
      r.env.tod = 0.7;
      expect(frame(r)).toEqual({ dome: true, on: true });
      const rec = r.record;
      expect([rec.opacity, rec.pixelRatio]).toEqual([0.6, 2]);
      expect(rec.maxPointSize).toBeGreaterThanOrEqual(1);
      expect(Array.from(rec.rot)).toEqual(Array.from(veilMatrixElements(0.7)));
      expect(r.sky.dome.shown).toBe(true); // the dome layer is not hidden: acgl2's sky pass skips the dome object while the Veil is active
      expect(r.feature().lastReason).toBe('drawn');
    } finally { r.inst.uninstall(); }
  });

  const bails: Array<[string, (r: Rig) => void, boolean, string]> = [
    ['the dome is hidden (day)', (r) => { r.sky.dome.shown = false; }, false, 'dome-hidden'],
    ['the dome is fogged (server fog override)', (r) => { r.sky.rec.fogOverride = true; }, true, 'fogged'],
    ['a sealed interior', (r) => { r.env.sealed = true; }, true, 'sealed'],
    ['the sky group is hidden', (r) => { r.sky.rec.visible = false; }, true, 'sky-hidden'],
    ['the dome is not the static overlay', (r) => { r.sky.rec.layers = r.sky.rec.layers.map((l) => (l.dome ? { ...l, dome: false } : l)); }, true, 'no-dome'],
    ['another gfx id', (r) => { r.sky.rec.layers = r.sky.rec.layers.map((l) => (l.dome ? { ...l, gfxId: 0x01001234 } : l)); }, true, 'no-dome'],
    ['the veil debug switch is off', (r) => { r.debug.set('veil', false); }, true, 'switch'],
  ];
  for (const [name, set, visible, reason] of bails) {
    it(`stands down and touches nothing when ${name}`, async () => {
      const r = rig({ preset: 'low' });
      try {
        await ready(r);
        set(r);
        expect(frame(r)).toEqual({ dome: visible, on: false });
        expect(r.sky.dome.shown).toBe(visible);
        expect(r.feature().lastReason).toBe(reason);
      } finally { r.inst.uninstall(); }
    });
  }

  it('draws nothing (retail draws) until the build is ready, and with no sky', async () => {
    const r = rig({ preset: 'low' });
    try {
      expect(frame(r)).toEqual({ dome: true, on: false });
      expect(r.feature().lastReason).toBe('building');
      await r.feature().building;
      const keep = r.env.skyLayers;
      r.env.skyLayers = () => createSkyLayersRecord();
      expect(frame(r)).toEqual({ dome: true, on: false });
      expect(r.feature().lastReason).toBe('no-sky');
      r.env.skyLayers = keep;
    } finally { r.inst.uninstall(); }
  });

  it('a day-group rebuild between frames: the new dome layer is the one read, and no layer is ever written', async () => {
    const r = rig({ preset: 'low' });
    try {
      await ready(r);
      frame(r);
      const old = r.sky.dome;
      const fresh = skyGroup({ opacity: 0.3 }); // a new layer for the same dome, as SkyboxRenderer builds on a day-group change
      setSkyLayers(r.sky.rec, fresh.rec.layers, true);
      expect(frame(r)).toEqual({ dome: true, on: true });
      expect(r.record.opacity).toBe(0.3);
      expect([fresh.dome.shown, fresh.dome.opacity, old.shown, old.opacity]).toEqual([true, 0.3, true, 0.8]);
    } finally { r.inst.uninstall(); }
  });

  it('a before that throws partway leaves the record off and the dome layer as found', async () => {
    const r = rig({ preset: 'low' });
    try {
      await ready(r);
      frame(r);
      expect(r.record.on).toBe(true);
      const ctx = r.ctx({ renderer: { getPixelRatio: () => { throw new Error('lost context'); } } as unknown as WorldCanvas });
      expect(() => r.hook().before!(ctx)).toThrow('lost context');
      expect(r.record.on).toBe(false); // set false first: a frame that threw never leaves the Veil standing in
      expect(r.sky.dome.shown).toBe(true);
    } finally { r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- objects and maths

describe('Veil: the record and its data', () => {
  it('createVeilData holds the baked arrays as given and refuses a wrong face count or size', () => {
    const d = createVeilData(tinyStars(), tinyFaces(), TINY);
    expect([d.faces.length, d.size, d.starCount]).toEqual([6, TINY, 2]);
    expect(() => createVeilData(tinyStars(), tinyFaces().slice(1), TINY)).toThrow(/6 cube faces/);
    expect(() => createVeilData(tinyStars(), tinyFaces(), TINY + 1)).toThrow(/size mismatch/);
  });

  it('setSkyVeilData copies the face list, bumps the version, and refuses a shape the sky cannot take (nothing changes)', () => {
    const r = createSkyVeilRecord();
    expect(setSkyVeilData(r, tinyFaces(), TINY, tinyStars())).toBe(true);
    expect([r.dataVersion, r.cubeSize, r.faces?.length, r.stars?.count]).toEqual([1, TINY, 6, 2]);
    expect(setSkyVeilData(r, tinyFaces().slice(1), TINY, tinyStars())).toBe(false);
    expect(setSkyVeilData(r, tinyFaces(), TINY + 1, tinyStars())).toBe(false);
    expect(setSkyVeilData(r, tinyFaces(), TINY, { ...tinyStars(), count: 3 })).toBe(false);
    expect(r.dataVersion).toBe(1);
    dropSkyVeilData(r);
    expect([r.faces, r.stars, r.dataVersion]).toEqual([null, null, 2]);
    dropSkyVeilData(r);
    expect(r.dataVersion).toBe(2); // nothing held: no bump
  });

  it('writeVeilFrame writes the state in place; clearSkyVeilRecord stands the Veil down and the clouds back to retail, keeping the data', () => {
    const r = createSkyVeilRecord();
    setSkyVeilData(r, tinyFaces(), TINY, tinyStars());
    const rot = r.rot;
    writeVeilFrame(r, { timeOfDay: 0.25, opacity: 0.4, pixelRatio: 1.5, maxPointSize: 64 });
    expect(r.rot).toBe(rot);
    expect([r.opacity, r.pixelRatio, r.maxPointSize]).toEqual([0.4, 1.5, 64]);
    expect(Array.from(r.rot)).toEqual(Array.from(veilMatrixElements(0.25)));
    r.on = true; r.cloudScale = 0.2;
    clearSkyVeilRecord(r);
    expect([r.on, r.cloudScale, r.faces?.length]).toEqual([false, 1, 6]);
  });

  it('the sphere is TestGeometry(1, 96, 48) vertex for vertex (golden values taken from three\'s own geometry)', () => {
    const sp = veilSphere();
    expect(veilSphere()).toBe(sp);
    expect([sp.positions.length, sp.indices.length, sp.indices.constructor.name]).toEqual([14259, 27072, 'Uint16Array']);
    expect(Array.from(sp.positions.slice(0, 3)).map((v) => v + 0)).toEqual([0, 1, 0]);
    expect(Array.from(sp.positions.slice(300, 303))).toEqual([-0.06414642930030823, 0.9978589415550232, 0.012759517878293991]);
    expect(Array.from(sp.positions.slice(-3)).map((v) => v + 0)).toEqual([0, -1, 0]);
    let sum = 0; for (const v of sp.positions) sum += v;
    expect(sum.toFixed(3)).toBe('-30.547');
    let h = 0; for (let i = 0; i < sp.indices.length; i++) h = (h + sp.indices[i] * ((i % 7) + 1)) % 1000003;
    expect(h).toBe(281721);
    expect(Array.from(sp.indices.slice(0, 6))).toEqual([0, 97, 98, 1, 98, 99]);
    expect(Array.from(sp.indices.slice(-6))).toEqual([4654, 4653, 4751, 4655, 4654, 4752]);
    expect(buildVeilSphere(4, 2).indices.length).toBe(4 * 2 * 3 * 2 - 4 * 3 * 2); // the poles drop one triangle per segment
  });

  it('the sphere positions equal three\'s bit for bit (byte-wise FNV-1a over the Float32 positions, golden from three r186)', () => {
    const sp = veilSphere();
    // A sum or a `v + 0` read cannot see a pole row that is -0 for +0 or 1e-16 off; the bytes can. Byte-wise on purpose: a 32-bit-word FNV leaves a sign-bit flip standing, so an even number of -0 to +0 flips cancels (measured: 98 flips, same hash).
    const bytes = new Uint8Array(sp.positions.buffer, sp.positions.byteOffset, sp.positions.byteLength);
    let fnv = 0x811c9dc5; for (let i = 0; i < bytes.length; i++) fnv = Math.imul(fnv ^ bytes[i], 0x01000193) >>> 0;
    expect(fnv.toString(16)).toBe('2c5de169');
  });

  it('veilMatrix is celestialMatrix then refToThree: it maps a REF direction where rotateRef + refToThree put it', () => {
    for (const t of [0, 0.02, 0.25, 0.61]) {
      const m = veilMatrixElements(t);
      for (const [az, alt] of [[0, 48], [140, 28], [160, 45], [270, -10]]) {
        const v = dirAzAlt(az, alt);
        const want = refToThree(rotateRef(v, t));
        const got = [0, 1, 2].map((row) => m[row * 3] * v[0] + m[row * 3 + 1] * v[1] + m[row * 3 + 2] * v[2]);
        for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k])).toBeLessThan(1e-12);
      }
    }
    // at T_REF, east on the horizon is three +x and up is three +y
    const m0 = veilMatrixElements(0);
    expect([m0[0], m0[3], m0[6]]).toEqual([1, 0, 0]);
    expect([m0[2], m0[5], m0[8]]).toEqual([0, 1, 0]);
  });

  it('the splat keeps its CSS size across pixel ratios, and never drops under the device floor (flux kept there)', () => {
    const sigma = splatSigma(starFlux(7.6)); // the faintest field star
    const at1 = splatParams(sigma, 1), at2 = splatParams(sigma, 2), at05 = splatParams(sigma, 0.5);
    expect(at1.sigmaDev).toBeCloseTo(sigma, 12);
    expect(at1.amp).toBe(1);
    expect(at2.sigmaDev).toBeCloseTo(2 * sigma, 12);
    expect(at2.amp).toBe(1);
    expect(at05.sigmaDev).toBe(SPLAT_MIN_SIGMA_DEV);
    expect(at05.amp).toBeLessThan(1);
    // total flux in device pixels (sigma^2 * amp) is what the unfloored splat would have had
    expect(at05.sigmaDev ** 2 * at05.amp).toBeCloseTo((sigma * 0.5) ** 2, 12);
    expect(at2.size % 2).toBe(1);
    expect(at2.size).toBeGreaterThan(at1.size);
  });

  it('a star without a halo has a 4-sigma window, a halo star the full halo window, both cut to the GPU point-size limit', () => {
    const sigma = splatSigma(0.25);
    expect(splatParams(sigma, 1, false).radius).toBe(Math.ceil(4 * sigma));
    expect(splatParams(sigma, 1, true).radius).toBe(Math.ceil(2.4 * sigma * 3));
    expect(splatParams(sigma, 1, false).size).toBeLessThan(splatParams(sigma, 1, true).size);
    expect(splatParams(splatSigma(1.6), 40, true, 63).size).toBe(63);
    expect(readMaxPointSize({ getContext: () => ({ ALIASED_POINT_SIZE_RANGE: 33901, getParameter: () => new Float32Array([1, 1024]) }) } as unknown as WorldCanvas)).toBe(1024);
    expect(readMaxPointSize({} as unknown as WorldCanvas)).toBe(POINT_SIZE_FALLBACK_MAX);
    expect(readMaxPointSize({ getContext: () => { throw new Error('lost'); } } as unknown as WorldCanvas)).toBe(POINT_SIZE_FALLBACK_MAX);
  });

  it('the narrower window and the discard drop less than 1/255 from any pixel, for every catalog star over the darkest sky', () => {
    const stars = prepareStars(buildCatalog());
    const g = [...BASE_SKY_ZENITH]; // the darkest sky: the tone map is steepest there
    let worst = 0;
    for (const pr of [0.5, 1, 2, 3]) {
      for (let i = 0; i < stars.count; i++) {
        const halo = stars.halo[i] > 0.5;
        const p = splatParams(stars.sigma[i], pr, halo);
        const r = p.radius + 0.5; // the nearest pixel centre the square window leaves out
        const v = Math.exp(-(r * r) / (2 * p.sigmaDev * p.sigmaDev)) + (halo ? SPLAT_HALO_WEIGHT * Math.exp(-(r * r) / (2 * p.halo * p.halo)) : 0);
        for (let k = 0; k < 3; k++) worst = Math.max(worst, veilTone(g[k] + stars.color[i * 3 + k] * p.amp * v) - veilTone(g[k]));
      }
    }
    expect(worst).toBeLessThan(1 / 255);
    // the discard: a fragment is dropped only when every channel adds under SPLAT_DISCARD_BELOW (half a step)
    expect(SPLAT_DISCARD_BELOW).toBeLessThanOrEqual(0.5 / 255);
    expect(veilStarAdd(g, [1e-6, 1e-6, 1e-6])).toBeNull();
    expect(veilStarAdd(g, [0.01, 0, 0])).not.toBeNull();
  });

  it('prepareStars drops what the reference drops and keeps the rest in catalog order', () => {
    const cat = buildCatalog();
    const s = prepareStars(cat);
    let kept = 0;
    for (let i = 0; i < cat.count; i++) if (starFlux(cat.mag[i]) >= FLUX_CUTOFF) kept++;
    expect(s.count).toBe(kept);
    expect(s.dir.length).toBe(3 * kept);
    // the last star (the last figure's last point) is kept, with its direction
    const last = cat.count - 1;
    for (let k = 0; k < 3; k++) expect(s.dir[(s.count - 1) * 3 + k]).toBeCloseTo(cat.dir[last * 3 + k], 6);
  });
});

describe('Veil: the bake worker builds the stars too', () => {
  const fakeWorker = (reply: (req: { size: number; stars?: boolean }) => unknown) => ({
    onmessage: null as null | ((e: { data: unknown }) => void), onerror: null, terminated: 0, req: null as unknown,
    postMessage(m: { size: number; stars?: boolean }) { this.req = m; queueMicrotask(() => this.onmessage?.({ data: reply(m) })); },
    terminate() { this.terminated++; },
  });

  it('asks the worker for the stars and takes its reply', async () => {
    const stars = tinyStars(), faces = tinyFaces();
    const w = fakeWorker(() => ({ faces, stars }));
    const got = await bakeVeil(TINY, { makeWorker: () => w as unknown as Worker });
    expect(w.req).toEqual({ size: TINY, stars: true });
    expect(got.stars).toBe(stars);
    expect(got.faces).toBe(faces);
    expect(w.terminated).toBe(1);
  });

  it('falls back to the main thread (the same catalog output) with no worker, or a reply without stars', async () => {
    const want = prepareStars(buildCatalog());
    const fromNone = await bakeVeil(4, { makeWorker: () => null });
    const w = fakeWorker(() => ({ faces: tinyFaces() }));
    const fromOld = await bakeVeil(4, { makeWorker: () => w as unknown as Worker });
    for (const got of [fromNone, fromOld]) {
      expect(got.stars.count).toBe(want.count);
      expect(Array.from(got.stars.dir)).toEqual(Array.from(want.dir));
      expect(Array.from(got.stars.color)).toEqual(Array.from(want.color));
      expect(Array.from(got.stars.sigma)).toEqual(Array.from(want.sigma));
      expect(Array.from(got.stars.halo)).toEqual(Array.from(want.halo));
      const faces = bakeFaces(4);
      expect(got.faces.length).toBe(6);
      for (let f = 0; f < 6; f++) expect(Array.from(got.faces[f])).toEqual(Array.from(faces[f]));
    }
  });

  it('a worker that never replies is terminated at the timeout and the main thread bakes instead', async () => {
    const silent = { onmessage: null, onerror: null, onmessageerror: null, terminated: 0, postMessage() {}, terminate() { this.terminated++; } };
    const reply = { faces: tinyFaces(), stars: tinyStars() };
    const got = await bakeVeil(TINY, { makeWorker: () => silent as unknown as Worker, local: () => reply, timeoutMs: 5 });
    expect(got.faces).toBe(reply.faces);
    expect(silent.terminated).toBe(1);
  });

  it('onmessageerror falls back too, and a late reply after settling is ignored', async () => {
    const w = { onmessage: null as null | ((e: { data: unknown }) => void), onerror: null, onmessageerror: null as null | (() => void), terminated: 0,
      postMessage() { queueMicrotask(() => { this.onmessageerror?.(); this.onmessage?.({ data: { faces: [], stars: tinyStars() } }); }); }, terminate() { this.terminated++; } };
    const reply = { faces: tinyFaces(), stars: tinyStars() };
    const got = await bakeVeil(TINY, { makeWorker: () => w as unknown as Worker, local: () => reply });
    expect(got.faces).toBe(reply.faces);
    expect(w.terminated).toBe(1);
  });
});

// ---------------------------------------------------------------- gfx-ab rows

describe('Veil: gfx-ab rows', () => {
  it('the sky-facing midnight scene must differ (floor from the live mutation runs), stock midnight is report-only, noon and the dungeon are Classic', () => {
    expect(SKY_TABLE.rows.map((r) => [r.scene, r.a ?? 'classic', r.b, r.expect])).toEqual([
      ['holtburg-midnight-sky', 'classic', 'fx:sky', 'differs'],
      ['holtburg-midnight', 'classic', 'fx:sky', 'any'],
      ['holtburg-noon', 'classic', 'fx:sky', 'identical'],
      ['dungeon', 'classic', 'fx:sky', 'identical'],
    ]);
    expect(SKY_TABLE.rows[0].minPctOver).toBe(SKY_SCENE_MIN_PCT);
    expect(SKY_TABLE.scenes).toEqual([HOLTBURG_MIDNIGHT_SKY]);
    expect(HOLTBURG_MIDNIGHT_SKY.look).toEqual({ az: 140, alt: 28, hfov: 80 });
    expect(HOLTBURG_MIDNIGHT_SKY.timeOfDay).toBeLessThan(0.1);
    expect(EXPECT_TABLES.sky).toEqual([BASE_TABLE, SKY_TABLE]);
    expect(EXPECT_TABLES.wavec.at(-1)).toBe(SKY_TABLE);
  });
});

