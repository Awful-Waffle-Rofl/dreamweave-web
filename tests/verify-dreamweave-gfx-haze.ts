/**
 * Enhanced Graphics far haze, fog reach math (dreamweave/gfx/haze/fogReach): the per-tier fog end, how far the
 * loaded terrain actually reaches, the scaled fog start, the camera far plane, the eased fog end and the shared far state.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { SkyboxRenderer, type EnvironOverride } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { RETAIL_ZNEAR } from '../packages/renderer/src/scene/SceneManager.js';
import { BASE_NEAR_M, FOG_ORIGIN_MAX_OFFSET_M, FogEase, farPlaneFogSlackM, HAZE_FOG_TARGET_M, HAZE_REFERENCE_FAR_M, MARGIN_M, RING_REACH_PAD_M, SKY_DEPTH_EPS, effectiveFogEnd, farPlaneFor, farState, ringReachM, scaledFogNear, scaledTarget, skyClearPlane } from '../packages/renderer/src/dreamweave/gfx/haze/fogReach.js';
import { ANCHOR_REL_MAX_M } from '../packages/acgl2/src/anchorRel.js';
import { HORIZON_HYSTERESIS_BLOCKS, HORIZON_REACH_INFLATE_M } from '../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import { GODRAYS_SKY_DEPTH } from '../packages/acgl2/src/shaders/godRays.js';
import { makeFog, fogHex } from './_harness/skyFogRecord.js';

describe('fog reach math', () => {
  it('pins the tier targets and margin', () => {
    expect(HAZE_FOG_TARGET_M).toEqual({ low: 3000, medium: 4500, high: 6000 });
    expect(MARGIN_M).toBe(192);
  });
  it.each([
    [3000, 8, null, 2400],
    [6000, 15, 6384, 6000],
    [6000, 15, null, 2688],
    [6000, 25, null, 4608],
    [4500, 3, null, 2400],
  ])('effectiveFogEnd target %i, draw distance %i, ring %s -> %i', (target, drawDistanceBlocks, ringOuterM, expected) => {
    expect(effectiveFogEnd({ retailFar: 2400, target, drawDistanceBlocks, ringOuterM })).toBe(expected);
  });
  it('targets scale with the retail fog end (owner, 2026-12-02): day unchanged, night 500 / 750 / 1000', () => {
    expect(HAZE_REFERENCE_FAR_M).toBe(2400);
    expect(scaledTarget(6000, 2400)).toBe(6000);
    expect(scaledTarget(6000, 400)).toBe(1000);
    expect(scaledTarget(3000, 400)).toBe(500);
    expect(scaledTarget(4500, 400)).toBe(750);
  });
  it.each([
    // [requested, loaded, expected]: the no-ring grid-edge clamp follows min(requested, loaded)
    [25, 25, 4608],
    [25, 0, 2400], // an arrival's terrain still deferred: nothing new drawn, so the retail fog only
    [25, 10, 2400], // 10 * 192 - 192 = 1728, under retail: the retail floor holds
    [25, 20, 3648], // raised to 25, still loaded at 20: the fog stops at the loaded edge
    [15, 25, 2688], // a lowered draw distance before the next update: the requested one governs
    [25, Infinity, 4608], // unknown (NULL_ENV): no lag
  ])('the no-ring clamp: requested %i, loaded %s -> %i', (dd, loaded, expected) => {
    expect(effectiveFogEnd({ retailFar: 2400, target: 6000, drawDistanceBlocks: dd, loadedDrawDistanceBlocks: loaded, ringOuterM: null })).toBe(expected);
  });
  it('the loaded draw distance does not touch the ring branch (the ring is its own loaded edge)', () => {
    expect(effectiveFogEnd({ retailFar: 2400, target: 6000, drawDistanceBlocks: 25, loadedDrawDistanceBlocks: 0, ringOuterM: 6384 })).toBe(6000);
  });
  it('TerrainManager.getLoadedRadius: 0 before the first update, the update\'s radius after it, lagging a raise until the next update', async () => {
    const { TerrainManager } = await import('../packages/renderer/src/terrain/TerrainManager.js');
    const tm = new TerrainManager({ loadRadius: 3 });
    tm.init({ hasFile: () => false, getReader: () => null }, { read: () => ({ heights: [] }) });
    expect(tm.getLoadedRadius()).toBe(0);
    tm.update(100, 100);
    expect(tm.getLoadedRadius()).toBe(3);
    tm.setLoadRadius(8);
    expect([tm.getLoadRadius(), tm.getLoadedRadius()]).toEqual([8, 3]);
    tm.update(100, 100);
    expect(tm.getLoadedRadius()).toBe(8);
    tm.clear();
    expect(tm.getLoadedRadius()).toBe(0);
  });
  it('ring edge has no retail floor: ring 2000 -> 1808', () => {
    expect(effectiveFogEnd({ retailFar: 2400, target: 6000, drawDistanceBlocks: 15, ringOuterM: 2000 })).toBe(1808);
  });
  it('retail-floor ruling: without a ring, haze never shortens the retail fog', () => {
    expect(effectiveFogEnd({ retailFar: 4000, target: 3000, drawDistanceBlocks: 25, ringOuterM: null })).toBe(4000);
  });
  it('scales the fog start with the fog end', () => {
    expect(scaledFogNear(150, 2400, 6000)).toBe(375);
  });
  it('keeps the far plane at least the retail plane and past the fog end', () => {
    expect(farPlaneFor(2400, 4000)).toBe(4000);
    expect(farPlaneFor(6000, 4000)).toBe(6192);
    expect(farPlaneFor(6000, 7000)).toBe(7000); // a camera whose own plane is further never comes in
    expect(farPlaneFor(0, 4000)).toBe(4000);
  });
  it('a horizon ring never reads as sky to the god rays: the plane clears the ring reach and the sky depth threshold, under floor AND round-to-nearest depth storage', () => {
    // The depth the GL stores (24 bits) for a surface z metres down the view axis, near n, far f: the god rays call a texel sky at or above GODRAYS_SKY_DEPTH. Drivers floor or round the last bit.
    const storedWith = (q: (x: number) => number) => (z: number, n: number, f: number): number => q(((f / (f - n)) * (1 - n / z)) * (2 ** 24 - 1)) / (2 ** 24 - 1);
    const variants = { floor: storedWith(Math.floor), round: storedWith(Math.round) };
    expect(SKY_DEPTH_EPS).toBeCloseTo(1 - GODRAYS_SKY_DEPTH, 12); // the two constants cannot drift apart
    const outer = 6384, reach = ringReachM(outer), near = 0.1;
    expect(reach).toBe(outer + RING_REACH_PAD_M);
    const old = farPlaneFor(6000, 4000); // no ring: the plane at the fog end + MARGIN_M (6192)
    expect(old).toBe(6192);
    // The defect: with that plane the ring's far peaks (6006 m and beyond along the view axis) store a depth the god rays call sky.
    for (const [name, stored] of Object.entries(variants)) {
      expect(stored(6384, near, old), name).toBeGreaterThanOrEqual(GODRAYS_SKY_DEPTH);
      expect(stored(6100, near, old), name).toBeGreaterThanOrEqual(GODRAYS_SKY_DEPTH);
    }
    const plane = farPlaneFor(6000, 4000, { reachM: reach, near });
    expect(plane).toBeGreaterThan(reach); // no planar cut through the ring either
    // 7411.3 m: the farthest ring vertex measured from a camera inside the anchor's hysteresis (horizon test): it must still be below the sky threshold under BOTH storages.
    for (const [name, stored] of Object.entries(variants)) for (const z of [3000, 5900, 6006, 6192, 6384, 7411.3, reach]) expect(stored(z, near, plane), `${name} z=${z}`).toBeLessThan(GODRAYS_SKY_DEPTH);
    expect(skyClearPlane(reach, near)).toBeLessThanOrEqual(plane);
    // Positive control: the reach this branch first used (outer + 5 blocks = 7344 m) is below that vertex, and a plane built on it stores 7411.3 m as sky under round-to-nearest.
    const understated = outer + 5 * MARGIN_M;
    expect(understated).toBeLessThan(7411.3);
    expect(variants.round(7411.3, near, farPlaneFor(6000, 4000, { reachM: understated, near }))).toBeGreaterThanOrEqual(GODRAYS_SKY_DEPTH);
  });
  it('BASE_NEAR_M is the un-zoomed retail near plane (the two cannot drift apart)', () => {
    expect(BASE_NEAR_M).toBe(RETAIL_ZNEAR);
  });
  it('the ring-aware plane never moves a plane that already clears: a far camera and a no-ring frame keep their old values', () => {
    expect(farPlaneFor(6000, 20000, { reachM: 6768, near: 0.1 })).toBe(20000);
    expect(farPlaneFor(2400, 4000, undefined)).toBe(4000);
    expect(skyClearPlane(1e9, 0.1)).toBe(1e9); // a reach past near / eps has no finite plane: the reach itself
  });
  it('FogEase moves linearly and clamps at the target', () => {
    const e = new FogEase(1.0);
    e.snap(2400);
    e.set(6000);
    expect(e.step(0.5)).toBe(4200);
    expect(e.step(0.6)).toBe(6000);
    expect(e.value).toBe(6000);
  });
  it('FogEase ignores dt of 0, negative or NaN', () => {
    for (const dt of [0, -0.1, NaN]) {
      const e = new FogEase(1.0);
      e.snap(2400);
      e.set(6000);
      expect(e.step(dt)).toBe(2400);
    }
  });
  it('FogEase with seconds 0 jumps to the target', () => {
    const e = new FogEase(0);
    e.set(6000);
    expect(e.step(0.1)).toBe(6000);
  });
  it('FogEase eases from 2400 on a first set without snap', () => {
    const e = new FogEase(1.0);
    e.set(6000);
    expect(e.step(0.5)).toBe(4200);
  });
  it('farState starts with no ring, the retail Sunny fog end, and a no-ring Sunny goal', () => {
    expect(farState).toEqual({ ringOuterM: null, ringDrawnM: null, fogEndM: 2400, fogGoalM: 2400, fogGoalRingM: null });
  });
});

// Task 3: the inert fog-extension hook on SkyboxRenderer. Unset = retail; the extension applies to the KEYFRAME
// near/far before the environs-override blend, so an override at transition 1 wins unchanged.
const HZ_NIGHT = {
  begin: 0.0, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc,
  ambBright: 0.40, ambColor: 0xffc864ff, minWorldFog: 0, maxWorldFog: 400,
  worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
};
const HZ_NOON = {
  begin: 0.5, dirBright: 0.80, dirHeading: 90, dirPitch: 90, dirColor: 0xfffad797,
  ambBright: 0.35, ambColor: 0xffe6e6ff, minWorldFog: 150, maxWorldFog: 2400,
  worldFogColor: 0xffc3c8dc, worldFog: 1, skyObjReplace: [],
};
const HZ_NIGHT_END = { ...HZ_NIGHT, begin: 0.999 };

function hzMakeSky() {
  const desc = {
    tickSize: 0.8, lightTickSize: 15,
    dayGroups: [{ chanceOfOccur: 5, dayName: 'Sunny', skyObjects: [], skyTime: [HZ_NIGHT, HZ_NOON, HZ_NIGHT_END] }],
  } as never;
  const sky = new SkyboxRenderer(desc, { dayLength: 1e9, zeroTimeOfYear: 0, zeroYear: 10, daysPerYear: 360 } as never);
  const fog = makeFog(0x000000, 1, 2);
  sky.setFog(fog);
  return { sky, fog };
}

const HZ_OVR: EnvironOverride = {
  fogColor: 0xff0a141e, fogMin: 5, fogMax: 100, ambientColor: 0xff010203, ambientLevel: 0.5,
};
const HZ_EXT = () => ({ near: 375, far: 6000 });

/** Force the override transition, then run the first (fog-ticking) frame. */
function hzTickAt(sky: SkyboxRenderer, transition: number): void {
  (sky as unknown as { overrideTransition: number }).overrideTransition = transition;
  sky.update(0.016);
}

describe('SkyboxRenderer fog extension hook', () => {
  it('(a) unset is retail: the keyframe values, and null restores them', () => {
    const base = hzMakeSky();
    base.sky.update(0.016);
    const retail = { near: base.fog.near, far: base.fog.far };
    expect(retail.far).toBeLessThan(6000);
    const { sky, fog } = hzMakeSky();
    sky.setFogExtension(HZ_EXT);
    sky.update(0.016);
    expect(fog.far).toBe(6000);
    sky.setFogExtension(null);
    sky.update(1);
    // The real clock drifts the keyframe lerp by ~1e-5 between two skies; the distances are retail, not the 6000 override.
    expect(fog.near).toBeCloseTo(retail.near, 3);
    expect(fog.far).toBeCloseTo(retail.far, 3);
  });

  it('(b) an extension with no override sets the fog distances', () => {
    const { sky, fog } = hzMakeSky();
    sky.setFogExtension(HZ_EXT);
    sky.update(0.016);
    expect(fog.near).toBe(375);
    expect(fog.far).toBe(6000);
  });

  it('the extension receives the keyframe near/far', () => {
    const base = hzMakeSky();
    base.sky.update(0.016);
    const { sky } = hzMakeSky();
    let seen: { near: number; far: number } | null = null;
    sky.setFogExtension((r) => { seen = { ...r }; return r; });
    sky.update(0.016);
    expect(seen).toEqual({ near: base.fog.near, far: base.fog.far });
  });

  it('(c) an override at transition 1 wins exactly', () => {
    const { sky, fog } = hzMakeSky();
    sky.setFogExtension(HZ_EXT);
    sky.setEnvironOverride(HZ_OVR);
    hzTickAt(sky, 1);
    expect(fog.near).toBe(HZ_OVR.fogMin);
    expect(fog.far).toBe(HZ_OVR.fogMax);
  });

  it('(d) at transition 0.5 the blend starts from the extended values', () => {
    const { sky, fog } = hzMakeSky();
    // The first frame's light tick steps the transition +0.04 before the fog tick reads it, so read the value the
    // fog tick actually blends with from inside the extension call.
    let t = -1;
    sky.setFogExtension(() => { t = sky.environOverrideTransition; return HZ_EXT(); });
    sky.setEnvironOverride(HZ_OVR);
    hzTickAt(sky, 0.46);
    expect(t).toBeCloseTo(0.5, 6);
    expect(fog.far).toBe(6000 - (6000 - HZ_OVR.fogMax) * t);
    expect(fog.near).toBe(375 - (375 - HZ_OVR.fogMin) * t);
  });
});

describe('SkyboxRenderer.restoreRetailFog', () => {
  /** Outdoor tick, sealed, extension cleared, restore, then 50 sealed frames: what the fog shows at the end. */
  const sealedStay = (ext: boolean, override: EnvironOverride | null = null, transition = 0) => {
    const { sky, fog } = hzMakeSky();
    sky.noteLandscapeLoaded();
    if (ext) sky.setFogExtension(HZ_EXT);
    if (override) sky.setEnvironOverride(override);
    if (override) hzTickAt(sky, transition); else sky.update(0.016);
    const shownOutdoors = fog.far;
    sky.setSealedInterior(true);
    sky.setFogExtension(null);
    sky.restoreRetailFog();
    for (let i = 0; i < 50; i++) sky.update(0.1);
    return { near: fog.near, far: fog.far, colour: fogHex(fog), shownOutdoors };
  };

  it('sealed after an extended tick: the fog is what a sky that never had an extension shows, for the whole stay', () => {
    const got = sealedStay(true), want = sealedStay(false);
    expect(got.shownOutdoors).toBe(6000); // the extension did apply outdoors
    expect(want.far).toBeLessThan(6000);
    // The real clock drifts the keyframe lerp by ~1e-5 between two skies.
    expect(got.near).toBeCloseTo(want.near, 3);
    expect(got.far).toBeCloseTo(want.far, 3);
    expect(got.colour).toBe(want.colour);
  });

  it('mid override blend: the restored fog is the retail keyframe through the same blend, at the same transition', () => {
    const got = sealedStay(true, HZ_OVR, 0.46), want = sealedStay(false, HZ_OVR, 0.46);
    expect(got.shownOutdoors).toBeGreaterThan(want.shownOutdoors);
    expect(got.near).toBeCloseTo(want.near, 3);
    expect(got.far).toBeCloseTo(want.far, 3);
  });

  it('worldFogActive: true before any tick and with world fog; false after a tick whose keyframes have worldFog 0', () => {
    const { sky } = hzMakeSky();
    expect(sky.worldFogActive).toBe(true);
    sky.update(0.016);
    expect(sky.worldFogActive).toBe(true);
    const desc = {
      tickSize: 0.8, lightTickSize: 15,
      dayGroups: [{ chanceOfOccur: 5, dayName: 'Sunny', skyObjects: [], skyTime: [{ ...HZ_NIGHT, worldFog: 0 }, { ...HZ_NOON, worldFog: 0 }, { ...HZ_NIGHT_END, worldFog: 0 }] }],
    } as never;
    const noFog = new SkyboxRenderer(desc, { dayLength: 1e9, zeroTimeOfYear: 0, zeroYear: 10, daysPerYear: 360 } as never);
    noFog.setFog(makeFog(0x000000, 1, 2));
    noFog.update(0.016);
    expect(noFog.worldFogActive).toBe(false);
  });

  it('Classic control: a no-op when no extension was ever set', () => {
    const { sky, fog } = hzMakeSky();
    sky.restoreRetailFog(); // never ticked
    expect([fog.near, fog.far]).toEqual([1, 2]);
    sky.update(0.016);
    const ticked = [fog.near, fog.far];
    sky.restoreRetailFog();
    expect([fog.near, fog.far]).toEqual(ticked);
  });

  it('a no-op when something else wrote the fog distances after the extended tick', () => {
    const { sky, fog } = hzMakeSky();
    sky.setFogExtension(HZ_EXT);
    sky.update(0.016);
    fog.near = 0; fog.far = 1000; // e.g. the device-fog reset of a sealed login
    sky.setFogExtension(null);
    sky.restoreRetailFog();
    expect([fog.near, fog.far]).toEqual([0, 1000]);
  });
});

describe('installHaze', () => {
  type Ext = ((r: { near: number; far: number }) => { near: number; far: number }) | null;
  async function rig(opts: { tier?: 'low' | 'medium' | 'high'; dd?: number; cameraFar?: number } = {}) {
    const { createHazeInstaller } = await import('../packages/renderer/src/dreamweave/gfx/haze/index.js');
    const { NO_EFFECTS } = await import('../packages/renderer/src/dreamweave/gfx/contract.js');
    const { NULL_ENV } = await import('../packages/renderer/src/dreamweave/gfx/env.js');
    const camera = new CameraRecord(); // the world camera record: haze writes its far plane (C13b)
    camera.setLens(60, 1, 0.1, opts.cameraFar ?? 4000); camera.update();
    let ext: Ext = null;
    const flags = { map: false, fog: true, sealed: false, tier: opts.tier ?? 'high', loaded: Infinity };
    // SkyboxRenderer's contract: restoreRetailFog puts back what the last EXTENDED tick replaced (cad.last is what the fog shows).
    let lastTickExtended = false;
    let restores = 0;
    const host = {
      setFogExtension: (e: Ext) => { ext = e; },
      restoreRetailFog: () => { restores++; if (lastTickExtended) { cad.last = retail.far; lastTickExtended = false; } },
    };
    const env = {
      ...NULL_ENV, cameraRecord: () => camera, effectiveDrawDistance: () => opts.dd ?? 15, loadedDrawDistance: () => flags.loaded,
      fogHost: () => host,
      distanceFogEnabled: () => flags.fog, mapView: () => flags.map, sealedInterior: () => flags.sealed,
    };
    let hook: { before?: (c: unknown) => void } | null = null;
    let listener: ((e: unknown, env: unknown) => void) | null = null;
    const infos: Record<string, () => unknown> = {};
    const rt = {
      pipeline: { addFrameHook: (h: { before?: (c: unknown) => void }) => { hook = h; return () => {}; } },
      env: () => env, state: () => ({ active: flags.tier }),
      onEffects: (fn: (e: unknown, env: unknown) => void) => { listener = fn; return () => {}; },
      debugInfo: (n: string, fn: () => unknown) => { infos[n] = fn; return () => {}; },
    };
    let t = 0;
    createHazeInstaller(() => t)(rt as never);
    const on = { ...NO_EFFECTS, hemi: true, haze: true };
    const retail = { near: 150, far: 2400 };
    // A real frame: the hook, then the sky's fog tick calling the extension (once installed).
    const cad = { every: 1, n: 0, last: 0, check: false, minGap: Infinity };
    const frames = (seconds: number, step = 0.1): void => {
      for (let i = 0; i < Math.round(seconds / step); i++) {
        t += step; hook!.before!({});
        // The sky's fog tick: none while sealed (LScape::UseTime skips it) or with distance fog off (m_fFogEnabled).
        if (!flags.sealed && flags.fog && cad.n++ % cad.every === 0) {
          if (ext) { cad.last = ext({ ...retail }).far; lastTickExtended = true; } else { cad.last = retail.far; lastTickExtended = false; }
        }
        if (cad.check && ext) cad.minGap = Math.min(cad.minGap, camera.far - (cad.last + 192));
      }
    };
    return {
      camera, flags, infos, frames, retail, cad, ext: () => ext, proj: () => camera.serial, restores: () => restores,
      enable: () => listener!(on, env), disable: () => listener!({ ...on, haze: false }, env), classic: () => listener!(NO_EFFECTS, env),
      prime: () => { t += 0.1; hook!.before!({}); },
    };
  }

  beforeEach(() => { farState.ringOuterM = null; farState.fogEndM = 2400; });

  it('mountain flicker: with the horizon ring drawn the world camera far plane clears the ring (no cut through its far peaks, no god-ray sky read), and it falls back when the ring is dropped', async () => {
    const r = await rig();
    farState.ringOuterM = 6384; farState.ringDrawnM = 6384;
    try {
      r.enable();
      r.frames(1.5);
      expect(r.camera.far).toBeGreaterThanOrEqual(skyClearPlane(ringReachM(6384), r.camera.near));
      expect(r.camera.far).toBeGreaterThan(ringReachM(6384));
      farState.ringDrawnM = null; farState.ringOuterM = null;
      r.frames(3);
      expect(r.camera.far).toBeLessThan(6384); // no ring: back to the fog end plus the margin
    } finally { farState.ringDrawnM = null; farState.ringOuterM = null; }
  });

  it('the portal-arrival zoom (near shrunk to 0.01) does not swing the ring plane: it is computed for the base near', async () => {
    const r = await rig();
    farState.ringOuterM = 6384; farState.ringDrawnM = 6384;
    try {
      r.enable();
      r.frames(1.5);
      const settled = r.camera.far;
      expect(settled).toBeCloseTo(farPlaneFor(6000, 4000, { reachM: ringReachM(6384), near: BASE_NEAR_M }), 3);
      r.camera.setLens(r.camera.fovDeg, r.camera.aspect, 0.01, settled);
      r.camera.update();
      r.frames(1);
      expect(r.camera.near).toBe(0.01); // the zoom's own near is left alone
      expect(r.camera.far).toBeCloseTo(settled, 3); // 11.7 km if the plane followed the zoomed near
    } finally { farState.ringDrawnM = null; farState.ringOuterM = null; }
  });

  it('F5 (#677 review): the far plane haze writes is in the record, with its projection, in the SAME frame, and the drop back to retail too', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    expect(r.camera.far).toBe(6192);
    expect(r.camera.projection[10]).toBeCloseTo(-(6192 + 0.1) / (6192 - 0.1), 12); // the projection came along with it: the overlays read this frame's record, not last frame's
    r.classic();
    r.frames(0.2);
    expect(r.camera.far).toBe(4000);
    expect(r.camera.projection[10]).toBeCloseTo(-(4000 + 0.1) / (4000 - 0.1), 12);
  });

  it('(a) NO_EFFECTS from a fresh install leaves no extension and far 4000', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    expect(r.ext()).not.toBeNull();
    expect(r.camera.far).toBe(6192);
    r.classic();
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
  });

  it('first engage at night (retail far 400) starts the ease at 400, never 2400', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.retail.near = 0; r.retail.far = 400;
    r.enable();
    r.prime();
    const first = r.ext()!({ near: 0, far: 400 });
    expect(first.far).toBe(400);
    let prev = first.far;
    for (let i = 0; i < 12; i++) {
      r.frames(0.1);
      const f = r.ext()!({ near: 0, far: 400 }).far;
      expect(f).toBeGreaterThanOrEqual(prev);
      expect(f).toBeLessThanOrEqual(6000);
      prev = f;
    }
    expect(prev).toBeGreaterThan(400);
  });

  it('night on High at draw distance 25 (retail far 400, no ring): the fog end eases to 1000, not 4608', async () => {
    const r = await rig({ tier: 'high', dd: 25 });
    r.retail.near = 0; r.retail.far = 400;
    r.enable();
    r.frames(3);
    const shown = r.ext()!({ near: 0, far: 400 });
    expect(shown.far).toBe(1000);
    expect(shown.near).toBe(0); // scaledFogNear works from the scaled far: 0 * 1000 / 400
    expect(r.camera.far).toBe(4000); // farPlaneFor(1000) keeps the retail plane
    expect((r.infos.haze() as { target: number }).target).toBe(1000);
  });

  it('arrival: terrain not yet drawn keeps the retail fog; once it is, the fog eases out to the grid edge (never over an unloaded front)', async () => {
    const r = await rig({ tier: 'high', dd: 25 });
    r.flags.loaded = 0;
    r.enable();
    r.frames(3);
    expect(r.ext()!({ near: 150, far: 2400 }).far).toBe(2400);
    r.flags.loaded = 20; // part-way: the update loaded radius 20 so far
    r.frames(3);
    expect(r.ext()!({ near: 150, far: 2400 }).far).toBe(3648);
    r.flags.loaded = 25;
    const seen: number[] = [];
    for (let i = 0; i < 30; i++) { r.frames(0.1); seen.push(r.ext()!({ near: 150, far: 2400 }).far); }
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]!);
    expect(seen[seen.length - 1]).toBe(4608);
  });

  it('day on High at draw distance 25 is unchanged by the scaling: 4608 (the grid-edge clamp), near scaled from 150', async () => {
    const r = await rig({ tier: 'high', dd: 25 });
    r.enable();
    r.frames(3);
    const shown = r.ext()!({ near: 150, far: 2400 });
    expect(shown.far).toBe(4608);
    expect(shown.near).toBe(288);
  });

  it('release does not stall when the retail far drifts by under a metre', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    r.retail.far = 2400.5;
    r.frames(0.1);
    r.flags.sealed = true;
    r.frames(2.5);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
  });

  it('a guard flipping mid-ease and back never jumps the fog or the far plane', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(0.5);
    const fogs: number[] = [r.ext()!({ near: 150, far: 2400 }).far];
    const fars: number[] = [r.camera.far];
    r.flags.map = true;
    for (let i = 0; i < 3; i++) { r.frames(0.1); fogs.push(r.ext()!({ near: 150, far: 2400 }).far); fars.push(r.camera.far); }
    r.flags.map = false;
    for (let i = 0; i < 12; i++) { r.frames(0.1); fogs.push(r.ext()!({ near: 150, far: 2400 }).far); fars.push(r.camera.far); }
    for (let i = 1; i < fogs.length; i++) expect(Math.abs(fogs[i]! - fogs[i - 1]!)).toBeLessThanOrEqual(3600 * 0.1 + 1e-6);
    for (let i = 1; i < fars.length; i++) expect(Math.abs(fars[i]! - fars[i - 1]!)).toBeLessThanOrEqual(3600 * 0.1 + 1e-6);
    expect(fogs[fogs.length - 1]).toBe(6000);
  });

  it('cadence: the far plane stays 192 m past the fog the sky last applied, easing up, down (shed, map view) and through release', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.cad.every = 8; r.cad.check = true;
    r.enable();
    r.frames(3);
    expect(r.cad.minGap).toBeGreaterThanOrEqual(0);
    r.flags.tier = 'low';
    r.frames(3);
    expect(r.cad.minGap).toBeGreaterThanOrEqual(0);
    r.flags.map = true;
    r.frames(3);
    expect(r.cad.minGap).toBeGreaterThanOrEqual(0);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
    // the release itself: fog still shows an eased-out value for one tick, the plane is held past it
    const r2 = await rig();
    farState.ringOuterM = 6384;
    r2.cad.every = 8;
    r2.enable();
    r2.frames(3);
    const shown = r2.cad.last;
    expect(shown).toBe(6000);
    r2.flags.map = true; // the hold case: fog ticks still run, the next one re-applies retail
    r2.cad.check = true; r2.cad.minGap = Infinity;
    for (let i = 0; i < 40 && r2.ext() !== null; i++) r2.frames(0.1);
    expect(r2.ext()).toBeNull();
    expect(farState.fogEndM).toBe(r2.cad.last);
    r2.frames(0.5);
    expect(r2.cad.minGap).toBeGreaterThanOrEqual(0);
    r2.cad.check = false;
    r2.frames(1.0);
    expect(r2.camera.far).toBe(4000);
    expect(farState.fogEndM).toBe(2400);
  });

  it('a guard flipping back during the release hold keeps the plane past the fog still shown', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.cad.every = 8;
    r.enable();
    r.frames(3);
    expect(r.cad.last).toBe(6000);
    r.flags.map = true; // the hold case (sealed and fog off restore at once instead)
    for (let i = 0; i < 40 && r.ext() !== null; i++) r.frames(0.1);
    expect(r.ext()).toBeNull();
    r.flags.map = false;
    r.cad.check = true; r.cad.minGap = Infinity;
    // until the next extension call (every 8th frame), the plane must stay past the 6000 still on screen
    const shown = r.cad.last;
    for (let i = 0; i < 7 && r.cad.last === shown; i++) {
      r.frames(0.1);
      if (r.cad.last === shown) expect(r.camera.far).toBeGreaterThanOrEqual(shown + 192);
    }
    expect(r.cad.minGap).toBeGreaterThanOrEqual(0);
  });

  it('fogEndM reports the value the fog shows (the last extension return), not the ease', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.cad.every = 1000;
    r.enable();
    r.frames(0.1);
    r.ext()!({ near: 150, far: 2400 });
    const shown = farState.fogEndM;
    r.frames(0.5);
    expect(farState.fogEndM).toBe(shown);
  });

  it('caps one frame at 0.25 s of ease after a long clock gap', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.prime();
    r.ext()!({ near: 150, far: 2400 });
    r.frames(5, 5);
    const f = r.ext()!({ near: 150, far: 2400 }).far;
    expect(f).toBeGreaterThan(2400);
    expect(f).toBeLessThanOrEqual(2400 + 3600 * 0.25 + 1e-6);
  });

  it('(b) High, draw distance 15, ring 6384: after 1 s far is 6192 and the extension maps {150,2400} to {375,6000}', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.1);
    expect(r.camera.far).toBe(6192);
    expect(r.ext()!({ near: 150, far: 2400 })).toEqual({ near: 375, far: 6000 });
    expect(farState.fogEndM).toBe(6000);
  });

  it('eases: halfway through, the fog end is between the retail and target values', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(0.5);
    const far = r.ext()!({ near: 150, far: 2400 }).far;
    expect(far).toBeGreaterThan(2400);
    expect(far).toBeLessThan(6000);
  });

  it('updates the projection only when the far plane changes', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    const n = r.proj();
    r.frames(1.0);
    expect(r.proj()).toBe(n);
  });

  it('(c) a shed High to Low eases to the Low target; haze dropping then eases back to retail and releases at 4000', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    r.flags.tier = 'low';
    r.frames(0.5);
    const mid = r.camera.far;
    expect(mid).toBeGreaterThan(4000);
    expect(mid).toBeLessThan(6192);
    r.frames(1.0);
    expect(r.camera.far).toBe(4000);
    expect(r.ext()!({ near: 150, far: 2400 }).far).toBe(3000);
    r.disable();
    r.frames(1.5);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
    r.frames(1.2);
    expect(farState.fogEndM).toBe(2400);
  });

  it('map view: eases back, clears the extension, far 4000', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    expect(r.camera.far).toBe(6192);
    r.flags.map = true;
    r.frames(0.5);
    expect(r.ext()).not.toBeNull();
    expect(r.camera.far).toBeLessThan(6192);
    r.frames(1.5);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
    expect(r.restores()).toBe(1); // at the hold's end: a no-op there, the next tick had already re-applied retail
    expect(r.cad.last).toBe(2400);
  });

  it.each([['(d) fog off', 'fog'], ['(e) sealed interior', 'sealed']] as const)('%s: no fog tick runs, so the FIRST guarded frame releases: retail restored, far 4000, no ease and no hold', async (_n, key) => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    expect(r.camera.far).toBe(6192);
    expect(r.cad.last).toBe(6000);
    if (key === 'fog') r.flags.fog = false; else r.flags.sealed = true;
    r.frames(0.1); // one frame
    expect(r.ext()).toBeNull();
    expect(r.restores()).toBe(1);
    expect(r.cad.last).toBe(2400);
    expect(r.camera.far).toBe(4000);
    expect(farState.fogEndM).toBe(2400);
    r.frames(2);
    expect(r.cad.last).toBe(2400);
    expect(r.camera.far).toBe(4000);
  });

  it('DisableDistanceFog on, then off again (real SkyboxRenderer): the fog never pops down and back up', async () => {
    const { createHazeInstaller: make } = await import('../packages/renderer/src/dreamweave/gfx/haze/index.js');
    const { NO_EFFECTS } = await import('../packages/renderer/src/dreamweave/gfx/contract.js');
    const { NULL_ENV } = await import('../packages/renderer/src/dreamweave/gfx/env.js');
    farState.ringOuterM = 6384;
    const { sky, fog } = hzMakeSky();
    sky.noteLandscapeLoaded();
    const camera = new CameraRecord();
    camera.setLens(60, 1, 0.1, 4000); camera.update();
    const flags = { fog: true };
    const env = {
      ...NULL_ENV, cameraRecord: () => camera, effectiveDrawDistance: () => 15, distanceFogEnabled: () => flags.fog,
      fogHost: () => ({ setFogExtension: (e: never) => sky.setFogExtension(e), restoreRetailFog: () => sky.restoreRetailFog() }),
    };
    let hook: { before?: (c: unknown) => void } | null = null;
    let listener: ((e: unknown, env: unknown) => void) | null = null;
    const rt = {
      pipeline: { addFrameHook: (h: { before?: (c: unknown) => void }) => { hook = h; return () => {}; } },
      env: () => env, state: () => ({ active: 'high' }),
      onEffects: (fn: (e: unknown, env: unknown) => void) => { listener = fn; return () => {}; },
      debugInfo: () => () => {}, shader: { add: () => () => {} }, debugSwitch: () => () => {},
    };
    let t = 0;
    make(() => t)(rt as never);
    listener!({ ...NO_EFFECTS, haze: true }, env);
    const frame = (): number => { t += 0.1; hook!.before!({}); sky.update(0.1); return fog.far; };
    sky.update(0.016);
    const retailFar = fog.far;
    for (let i = 0; i < 40; i++) frame();
    const peak = fog.far;
    expect(peak).toBeGreaterThan(retailFar + 100); // haze is out
    // DisableDistanceFog: SceneManager switches the fog record off (env.distanceFogEnabled false) and the sky skips its fog branch.
    sky.setFogEnabled(false); flags.fog = false;
    for (let i = 0; i < 40; i++) frame();
    expect(fog.far).toBeCloseTo(retailFar, 3); // restored while hidden: no stale extended value waits on the fog object
    // Re-enable: the fog comes back at retail and only eases out from there.
    sky.setFogEnabled(true); flags.fog = true;
    const seen = [fog.far];
    for (let i = 0; i < 40; i++) seen.push(frame());
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThanOrEqual(seen[i - 1]! - 1e-3);
    expect(seen[seen.length - 1]).toBeCloseTo(peak, 3);
  });

  it('sealed during a map-view release hold ends the hold on its first frame, with retail restored', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.cad.every = 8;
    r.enable();
    r.frames(3);
    r.flags.map = true;
    for (let i = 0; i < 40 && r.ext() !== null; i++) r.frames(0.1);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBeGreaterThan(4000); // holding past the fog still shown
    r.flags.map = false; r.flags.sealed = true;
    r.frames(0.1);
    expect(r.camera.far).toBe(4000);
    expect(farState.fogEndM).toBe(2400);
  });

  it('Classic while sealed restores retail at once (the hard release)', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    r.flags.sealed = true; // no frame yet: the fog still shows the extended 6000
    expect(r.cad.last).toBe(6000);
    r.classic();
    expect(r.ext()).toBeNull();
    expect(r.cad.last).toBe(2400);
    expect(r.camera.far).toBe(4000);
  });

  it('the retail plane is the camera\'s own far plane at install (not a hard-coded 4000): every release returns to it', async () => {
    const r = await rig({ cameraFar: 5000 });
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    expect(r.camera.far).toBe(6192);
    r.classic();
    expect(r.camera.far).toBe(5000);
    r.enable();
    r.frames(1.5);
    r.flags.map = true;
    r.frames(4);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(5000);
    // a fog end under the retail plane never pulls the plane in
    const r2 = await rig({ cameraFar: 5000, tier: 'low', dd: 8 });
    r2.enable();
    r2.frames(2);
    expect(r2.camera.far).toBe(5000);
  });

  it('(f) NO_EFFECTS from an engaged haze restores 4000 at once, with no frame', async () => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    r.classic();
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
    expect(farState.fogEndM).toBe(2400);
  });

  it('without a ring, haze never shortens the retail fog and the extension output is finite and ordered', async () => {
    const r = await rig({ tier: 'low', dd: 8 });
    r.enable();
    r.frames(2);
    const o = r.ext()!({ near: 150, far: 2400 });
    expect(o.far).toBe(2400);
    expect(o.near).toBeGreaterThanOrEqual(0);
    expect(o.near).toBeLessThanOrEqual(o.far);
    expect(r.camera.far).toBe(4000);
  });

  it('reports debug info', async () => {
    const r = await rig();
    r.enable();
    r.frames(0.2);
    expect(r.infos.haze!()).toMatchObject({ on: true, target: 6000 });
  });
});

// The haze colour tint and its sky probe are dropped (docs/acgl2-dropped-enhanced.md section 14); only the reach half remains.
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { installSky } from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import { installHaze } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';

describe('haze install order', () => {
  it('haze installs after the sky layers and the horizon ring', () => {
    expect(GFX_FEATURES.indexOf(installHaze)).toBeGreaterThan(GFX_FEATURES.indexOf(installSky));
  });
});

describe('fog measured from the character (distance rule): the margins that assumed camera-measured fog still hold', () => {
  it('the fog origin is never farther from the camera than the core allows (FOG_ORIGIN_MAX_OFFSET_M = ANCHOR_REL_MAX_M)', () => {
    expect(FOG_ORIGIN_MAX_OFFSET_M).toBe(ANCHOR_REL_MAX_M);
  });
  it('far plane: with the origin at its worst offset the plane is still past the fog end by at least MARGIN_M minus that offset, for every tier and with a ring', () => {
    for (const fogEnd of [400, 2400, 3000, 4500, 6000]) {
      expect(farPlaneFogSlackM(farPlaneFor(fogEnd, 4000), fogEnd), `fog end ${fogEnd}`).toBeGreaterThanOrEqual(MARGIN_M - FOG_ORIGIN_MAX_OFFSET_M);
      expect(farPlaneFogSlackM(farPlaneFor(fogEnd, 4000, { reachM: ringReachM(fogEnd + 2 * MARGIN_M), near: 0.1 }), fogEnd), `ring, fog end ${fogEnd}`).toBeGreaterThanOrEqual(MARGIN_M - FOG_ORIGIN_MAX_OFFSET_M);
    }
    // positive control: an origin as far as the longest boom (about 100 m) would eat a margin smaller than that, and the helper says so
    expect(farPlaneFogSlackM(6000 + 50, 6000)).toBeLessThan(0);
  });
  it('ring coverage: the circle the fog shows (centred on the character, up to the hysteresis diagonal + the camera\'s half-block diagonal + the origin offset from the ring anchor) lies inside the ring the inflation draws; one origin offset of the full 100 m boom would not', () => {
    const hysteresisDiag = HORIZON_HYSTERESIS_BLOCKS * 192 * Math.SQRT2; // 543 m
    const inBlock = 96 * Math.SQRT2; // 136 m
    const needed = (offset: number): number => hysteresisDiag + inBlock + offset - 2 * MARGIN_M; // the published fog end sits 2 x MARGIN_M inside the published radius (horizon/index.ts)
    expect(needed(0)).toBeLessThan(HORIZON_REACH_INFLATE_M); // the margin as written, camera-measured fog (the old 295 m)
    expect(needed(FOG_ORIGIN_MAX_OFFSET_M)).toBeLessThanOrEqual(HORIZON_REACH_INFLATE_M);
    expect(needed(100), 'positive control: a 100 m offset overruns the inflation, which is why the origin is capped').toBeGreaterThan(HORIZON_REACH_INFLATE_M);
  });
});
