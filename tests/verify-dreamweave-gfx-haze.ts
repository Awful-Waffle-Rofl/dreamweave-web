/**
 * Enhanced Graphics far haze, fog reach math (dreamweave/gfx/haze/fogReach): the per-tier fog end, how far the
 * loaded terrain actually reaches, the scaled fog start, the camera far plane, the eased fog end and the shared far state.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SkyboxRenderer, type EnvironOverride } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { FogEase, HAZE_FOG_TARGET_M, HAZE_REFERENCE_FAR_M, MARGIN_M, effectiveFogEnd, farPlaneFor, farState, scaledFogNear, scaledTarget } from '../packages/renderer/src/dreamweave/gfx/haze/fogReach.js';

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
  const fog = new THREE.Fog(0x000000, 1, 2);
  sky.setFog(fog);
  sky.setSceneBackground(new THREE.Color(0, 0, 0));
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
    return { near: fog.near, far: fog.far, colour: fog.color.getHex(), shownOutdoors };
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
    noFog.setFog(new THREE.Fog(0x000000, 1, 2));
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
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, opts.cameraFar ?? 4000);
    let ext: Ext = null;
    let projUpdates = 0;
    camera.updateProjectionMatrix = (() => { projUpdates++; }) as typeof camera.updateProjectionMatrix;
    const flags = { map: false, fog: true, sealed: false, tier: opts.tier ?? 'high', loaded: Infinity };
    // SkyboxRenderer's contract: restoreRetailFog puts back what the last EXTENDED tick replaced (cad.last is what the fog shows).
    let lastTickExtended = false;
    let restores = 0;
    const host = {
      setFogExtension: (e: Ext) => { ext = e; },
      restoreRetailFog: () => { restores++; if (lastTickExtended) { cad.last = retail.far; lastTickExtended = false; } },
    };
    const env = {
      ...NULL_ENV, camera: () => camera, effectiveDrawDistance: () => opts.dd ?? 15, loadedDrawDistance: () => flags.loaded,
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
      // Task 6: the colour step and its probe switch (not exercised by these reach tests).
      shader: { add: () => () => {} }, debugSwitch: () => () => {},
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
      camera, flags, infos, frames, retail, cad, ext: () => ext, proj: () => projUpdates, restores: () => restores,
      enable: () => listener!(on, env), disable: () => listener!({ ...on, haze: false }, env), classic: () => listener!(NO_EFFECTS, env),
      prime: () => { t += 0.1; hook!.before!({}); },
    };
  }

  beforeEach(() => { farState.ringOuterM = null; farState.fogEndM = 2400; });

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
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
    const flags = { fog: true };
    const env = {
      ...NULL_ENV, camera: () => camera, effectiveDrawDistance: () => 15, distanceFogEnabled: () => flags.fog,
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
    // DisableDistanceFog: SceneManager nulls scene.fog (env.distanceFogEnabled false) and the sky skips its fog branch.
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

// ---------------------------------------------------------------------------------------------------------------------
// Task 6: sky-matched haze colour (haze/shader.ts, haze/probe.ts, the colour half of installHaze).
// ---------------------------------------------------------------------------------------------------------------------
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { NO_EFFECTS as NO_FX } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects as presetFx } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV as NULL_WORLD_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { applyRetailLighting, setRetailShaderExtension, type RetailLightingKind } from '../packages/renderer/src/models/RetailLighting.js';
import { installRetailFog } from '../packages/renderer/src/effects/RetailFog.js';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { installSky, veilRootIn } from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import { VEIL_ROOT_NAME } from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import {
  HAZE_DIR_Y, HAZE_FOG_COLOR_DEFINE, HAZE_FRAGMENT_PARS, HAZE_K, HAZE_KINDS, HAZE_LUMA_CAP, HAZE_LUMA_W, HAZE_STEP_ID, createHazeStep, hazeFogColour, hazeLookupDir,
} from '../packages/renderer/src/dreamweave/gfx/haze/shader.js';
import { reflectCamera } from '../packages/renderer/src/dreamweave/gfx/water/mirrorMath.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  HAZE_PROBE_PERIOD_S, HAZE_PROBE_SIZE, HAZE_PROBE_TOD_JUMP, HazeProbe, HazeProbeSchedule, HazeSkyView,
} from '../packages/renderer/src/dreamweave/gfx/haze/probe.js';
import { HAZE_DEBUG_SWITCH, createHazeInstaller, installHaze } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';

/** Expand `#include <x>` the way WebGLProgram.resolveIncludes does (after onBeforeCompile). */
function resolveIncludes(src: string): string {
  return src.replace(/^[ \t]*#include +<([\w\d./]+)>/gm, (_m, name: string) => {
    const chunk = (THREE.ShaderChunk as unknown as Record<string, string>)[name];
    if (chunk === undefined) throw new Error(`no chunk ${name}`);
    return resolveIncludes(chunk);
  });
}

/** One retail kind's fragment as the installed extension hands it to three (includes unresolved). */
function extendedFragment(reg: ReturnType<typeof createRetailShaderRegistry>, kind: RetailLightingKind): { fs: string; uniforms: string[] } {
  setRetailShaderExtension(reg.extension(), reg.cacheKey());
  try {
    const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
    mat.onBeforeCompile(shader as never, null as never);
    return { fs: shader.fragmentShader, uniforms: Object.keys(shader.uniforms) };
  } finally { setRetailShaderExtension(null); }
}

describe('haze colour: the shader step', () => {
  it('pins the brief\'s values: horizon band 0.05, k 0.6, landscape and object, compiled by the haze effect, after shadows', () => {
    const { step, uniforms } = createHazeStep();
    expect(HAZE_DIR_Y).toBe(0.05);
    expect(HAZE_K).toBe(0.6);
    expect(step.id).toBe(HAZE_STEP_ID);
    expect(step.kinds).toEqual(['landscape', 'object']);
    expect(HAZE_KINDS).toEqual(['landscape', 'object']);
    expect(step.compile).toEqual({ effect: 'haze' });
    expect(step.order).toBe(STEP_ORDER.haze);
    expect(STEP_ORDER.haze).toBeGreaterThan(STEP_ORDER.shadows);
    expect(Object.keys(uniforms).sort()).toEqual(['dwHazeCube', 'dwHazeK', 'dwHazeOn', 'dwHazeProbe']);
    expect(uniforms.dwHazeK.value).toBe(0.6);
    expect(uniforms.dwHazeOn.value).toBe(0);
    expect(uniforms.dwHazeProbe.value).toBe(0);
  });

  it('adds no varying and no vertex code, only fragment pars (13 of 15 varyings are taken)', () => {
    const { step } = createHazeStep();
    expect(HAZE_FRAGMENT_PARS).not.toMatch(/\bvarying\b|\bin vec|\bout vec/);
    expect(step.vertexPars).toBeUndefined();
    expect(step.vertexSum).toBeUndefined();
    expect(step.vertexOnce).toBeUndefined();
    expect(step.fragmentLight).toBeUndefined();
    expect(step.needsRawLight).toBeUndefined();
  });

  it('the define is the brief\'s mix toward the cube along the flattened view ray, inside the probe\'s outer mix', () => {
    expect(HAZE_FOG_COLOR_DEFINE).toContain('mix( fogColor, textureLod( dwHazeCube, dwHazeDir(), 0.0 ).rgb, dwHazeK * dwHazeOn )');
    expect(HAZE_FOG_COLOR_DEFINE).toMatch(/^#define DW_FOG_COLOR mix\( dwHazeCap\( fogColor, mix\( fogColor, .*\) \), vec3\( 1\.0, 0\.0, 1\.0 \), dwHazeProbe \)$/);
    expect(HAZE_FRAGMENT_PARS).toContain('vec3 dwHazeW = transpose( mat3( viewMatrix ) ) * normalize( - vViewPosition );');
    expect(HAZE_FRAGMENT_PARS).toContain('return normalize( vec3( dwHazeW.x, 0.05, dwHazeW.z ) );');
    // The lookup reads the rendering camera's own viewMatrix: no camera uniform is declared or kept.
    expect(HAZE_FRAGMENT_PARS).not.toContain('dwViewToWorld');
    expect(HAZE_FRAGMENT_PARS).not.toMatch(/uniform\s+mat[34]\s/);
  });

  it('three r186 declares viewMatrix in the fragment prefix of every non-raw program (what dwHazeDir reads)', () => {
    const req = createRequire(import.meta.url);
    const src = readFileSync(req.resolve('three/src/renderers/webgl/WebGLProgram.js'), 'utf8');
    const nonRaw = src.slice(src.indexOf('} else {', src.indexOf('if ( parameters.isRawShaderMaterial ) {')));
    const frag = nonRaw.slice(nonRaw.indexOf('prefixFragment = ['));
    expect(frag.indexOf("'uniform mat4 viewMatrix;'")).toBeGreaterThan(0);
    expect(frag.indexOf("'uniform mat4 viewMatrix;'")).toBeLessThan(frag.indexOf('].filter( filterEmptyLine )'));
  });

  it('the lookup follows whichever camera renders: the water mirror\'s reflected camera gets its own (mirrored) direction', () => {
    const flat = (v: THREE.Vector3): THREE.Vector3 => { const n = v.clone().normalize(); return new THREE.Vector3(n.x, HAZE_DIR_Y, n.z).normalize(); };
    const fix = (v: THREE.Vector3): number[] => v.toArray().map((x) => +x.toFixed(6));
    const main = new THREE.PerspectiveCamera(60, 1.6, 0.1, 6000);
    main.position.set(10, 8, 20);
    main.rotation.set(-0.2, 0.6, 0, 'YXZ');
    main.updateMatrixWorld(true);
    const mirror = new THREE.PerspectiveCamera(60, 1.6, 0.1, 6000);
    reflectCamera(main.matrixWorld, 0, mirror); // the water mirror's own camera placement (mirrorMath.ts)
    const p = new THREE.Vector3(-700, 40, -900); // a far hill well off the view centre
    // three's vViewPosition is the negated view-space position of the fragment.
    const seen = (cam: THREE.Camera): THREE.Vector3 => hazeLookupDir(cam.matrixWorldInverse, p.clone().applyMatrix4(cam.matrixWorldInverse).negate());
    const mainPos = new THREE.Vector3().setFromMatrixPosition(main.matrixWorld);
    const mirrorPos = new THREE.Vector3().setFromMatrixPosition(mirror.matrixWorld);
    expect(mirrorPos.y).toBeCloseTo(-8, 6);
    // Each camera gets the world direction from ITSELF to the hill, flattened to the horizon band.
    expect(fix(seen(main))).toEqual(fix(flat(p.clone().sub(mainPos))));
    expect(fix(seen(mirror))).toEqual(fix(flat(p.clone().sub(mirrorPos))));
    // The mirrored ray (reflected about y = 0) keeps its horizontal heading (only its pitch differs before flattening).
    const heading = (v: THREE.Vector3): number => Math.atan2(v.x, v.z);
    expect(heading(seen(mirror))).toBeCloseTo(heading(seen(main)), 9);
    // The removed per-frame copy of the MAIN camera's rotation, applied in the mirror pass, swings the heading left-right.
    const mirrorView = p.clone().applyMatrix4(mirror.matrixWorldInverse);
    const old = flat(mirrorView.clone().normalize().applyMatrix3(new THREE.Matrix3().setFromMatrix4(main.matrixWorld)));
    expect(old.angleTo(seen(mirror))).toBeGreaterThan(0.1);
  });

  it('luminance guard: a bright probe texel against a dark fog colour stays at or under 1.15x the fog luminance', () => {
    const luma = (c: readonly number[]): number => c[0] * HAZE_LUMA_W[0] + c[1] * HAZE_LUMA_W[1] + c[2] * HAZE_LUMA_W[2];
    const fog = [23 / 255, 23 / 255, 35 / 255]; // the measured night fog colour at far-hill (0x171723)
    const white = [245 / 255, 240 / 255, 247 / 255]; // the night probe texel the stars produced before the fix
    const out = hazeFogColour(fog, white, HAZE_K, 1);
    expect(HAZE_LUMA_CAP).toBe(1.15);
    expect(luma(out)).toBeLessThanOrEqual(luma(fog) * HAZE_LUMA_CAP + 1e-12);
    expect(luma(out)).toBeCloseTo(luma(fog) * HAZE_LUMA_CAP, 12); // scaled down to the cap, not to black
    // The hue still moves toward the sky: the result is not the fog colour.
    expect(out[0] / out[2]).not.toBeCloseTo(fog[0] / fog[2], 3);
    // Off, or a darker sky: untouched. A sky of equal luminance passes through.
    expect(hazeFogColour(fog, white, HAZE_K, 0)).toEqual(fog);
    const dark = [10 / 255, 12 / 255, 30 / 255];
    const m = [0, 1, 2].map((i) => fog[i] + (dark[i] - fog[i]) * HAZE_K);
    expect(hazeFogColour(fog, dark, HAZE_K, 1)).toEqual(m);
  });

  it('luminance guard: the GLSL applies dwHazeCap with the same weights and cap', () => {
    expect(HAZE_FRAGMENT_PARS).toContain('vec3 dwHazeCap( vec3 dwHazeFog, vec3 dwHazeMixed ) {');
    expect(HAZE_FRAGMENT_PARS).toContain(`float dwHazeLumaCap = dot( dwHazeFog, vec3( 0.2126, 0.7152, 0.0722 ) ) * 1.15;`);
    expect(HAZE_FRAGMENT_PARS).toContain('return dwHazeLuma > dwHazeLumaCap ? dwHazeMixed * ( dwHazeLumaCap / dwHazeLuma ) : dwHazeMixed;');
    expect(HAZE_FRAGMENT_PARS.indexOf('vec3 dwHazeCap(')).toBeLessThan(HAZE_FRAGMENT_PARS.indexOf('#define DW_FOG_COLOR'));
  });

  it('(b) the registry compiles the step only when the chosen effects have haze: Low yes, NO_EFFECTS no', () => {
    const reg = createRetailShaderRegistry();
    reg.add(createHazeStep().step);
    expect(reg.compiledIds).toEqual([]);
    reg.setCompiled(presetFx('low'));
    expect(presetFx('low').haze).toBe(true);
    expect(reg.compiledIds).toContain(HAZE_STEP_ID);
    expect(reg.cacheKey()).toBe('gfx1:haze');
    reg.setCompiled(NO_FX);
    expect(reg.compiledIds).not.toContain(HAZE_STEP_ID);
    expect(reg.cacheKey()).toBe('gfx1');
    reg.setCompiled({ ...presetFx('high'), haze: false });
    expect(reg.compiledIds).toEqual([]);
  });

  it('splice order: in a haze program the step\'s #define precedes main, and the chunk\'s #ifndef default sits inside main after it', () => {
    installRetailFog();
    const reg = createRetailShaderRegistry();
    reg.add(createHazeStep().step);
    reg.setCompiled(presetFx('low'));
    for (const kind of ['landscape', 'object'] as const) {
      const { fs: raw, uniforms } = extendedFragment(reg, kind);
      expect(uniforms).toEqual(expect.arrayContaining(['dwHazeCube', 'dwHazeK', 'dwHazeOn', 'dwHazeProbe']));
      expect(uniforms).not.toContain('dwViewToWorld');
      const fs = resolveIncludes(raw);
      const def = fs.indexOf(HAZE_FOG_COLOR_DEFINE);
      const main = fs.indexOf('void main() {');
      const dflt = fs.indexOf('#ifndef DW_FOG_COLOR');
      const use = fs.indexOf('gl_FragColor.rgb = mix( gl_FragColor.rgb, DW_FOG_COLOR, fogFactor );');
      expect([kind, fs.split(HAZE_FOG_COLOR_DEFINE).length - 1]).toEqual([kind, 1]);
      expect([kind, fs.split('#ifndef DW_FOG_COLOR').length - 1]).toEqual([kind, 1]);
      expect(def).toBeGreaterThan(0);
      expect(def).toBeLessThan(main);
      expect(main).toBeLessThan(dflt);
      expect(dflt).toBeLessThan(use);
      // vViewPosition (lights_lambert_pars_fragment) is declared before the function that reads it.
      expect(fs.indexOf('varying vec3 vViewPosition;')).toBeGreaterThanOrEqual(0);
      expect(fs.indexOf('varying vec3 vViewPosition;')).toBeLessThan(fs.indexOf('vec3 dwHazeDir()'));
      // The fog mix runs after colorspace_fragment: the cube's display-encoded bytes are in the space the fog mixes in.
      expect(fs.indexOf('#include <colorspace_fragment>')).toBe(-1);
      expect(raw.indexOf('#include <colorspace_fragment>')).toBeLessThan(raw.indexOf('#include <fog_fragment>'));
    }
  });

  it('cells, the sky and a program without the step keep the default: DW_FOG_COLOR is fogColor there', () => {
    installRetailFog();
    const reg = createRetailShaderRegistry();
    reg.add(createHazeStep().step);
    reg.setCompiled(presetFx('high'));
    for (const kind of ['envcell', 'cellobject', 'sky'] as const) {
      const fs = resolveIncludes(extendedFragment(reg, kind).fs);
      expect([kind, fs.includes('dwHazeCube')]).toEqual([kind, false]);
      expect([kind, fs.includes('#define DW_FOG_COLOR fogColor')]).toEqual([kind, true]);
    }
    reg.setCompiled(NO_FX);
    const fs = resolveIncludes(extendedFragment(reg, 'landscape').fs);
    expect(fs.includes('dwHazeCube')).toBe(false);
    expect(fs.includes('#define DW_FOG_COLOR fogColor')).toBe(true);
  });
});

/** A renderer fake recording what CubeCamera.update and HazeProbe touch. */
function fakeRenderer() {
  const calls: Array<{ scene: THREE.Object3D; camera: THREE.Camera; target: unknown; face: number; autoClear: boolean; clear: number; alpha: number; children: THREE.Object3D[] }> = [];
  let target: unknown = null, face = 0, mip = 0;
  const clear = new THREE.Color(0x123456);
  let alpha = 0.25;
  const r = {
    autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: false,
    coordinateSystem: THREE.WebGLCoordinateSystem,
    xr: { enabled: false },
    info: { render: { calls: 7, triangles: 70, points: 1, lines: 2, frame: 3 } },
    getRenderTarget: () => target, getActiveCubeFace: () => face, getActiveMipmapLevel: () => mip,
    setRenderTarget: (t: unknown, f = 0, m = 0) => { target = t; face = f; mip = m; },
    render: (scene: THREE.Object3D, camera: THREE.Camera) => {
      calls.push({ scene, camera, target, face, autoClear: r.autoClear, clear: clear.getHex(), alpha, children: scene.children.slice() });
      r.info.render.calls += 3; r.info.render.frame++;
    },
    getClearColor: (c: THREE.Color) => c.copy(clear), getClearAlpha: () => alpha,
    setClearColor: (c: THREE.Color, a = 1) => { clear.copy(c); alpha = a; },
  };
  return { r, calls, clearHex: () => clear.getHex(), alpha: () => alpha, state: () => ({ target, face, mip }) };
}

describe('haze colour: the probe', () => {
  it('(c) update renders the given sky root (and nothing else) into the six faces of a 16 px cube', () => {
    const f = fakeRenderer();
    const probe = new HazeProbe();
    const sky = new THREE.Object3D();
    probe.update(f.r as unknown as THREE.WebGLRenderer, sky, new THREE.Vector3(10, 20, 30));
    expect(HAZE_PROBE_SIZE).toBe(16);
    expect(f.calls).toHaveLength(6);
    for (const c of f.calls) expect(c.scene).toBe(sky);
    expect(f.calls.map((c) => c.face)).toEqual([0, 1, 2, 3, 4, 5]);
    const target = f.calls[0]!.target as THREE.WebGLCubeRenderTarget;
    expect(target.width).toBe(16);
    expect(probe.texture).toBe(target.texture);
    // Like the frame's scene target: display-encoded RGBA8, rendered as the canvas would be.
    expect(target.texture.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(target.texture.internalFormat).toBe('RGBA8');
    expect((target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget).toBe(true);
    // The cameras sit at `at`.
    const p = new THREE.Vector3();
    f.calls[0]!.camera.getWorldPosition(p);
    expect(p.toArray()).toEqual([10, 20, 30]);
    probe.dispose();
  });

  it('clears each face to the given background, and restores target, autoClear flags, clear colour and info.render', () => {
    const f = fakeRenderer();
    const prevTarget = { prev: true };
    f.r.setRenderTarget(prevTarget, 0, 0);
    const probe = new HazeProbe();
    probe.update(f.r as unknown as THREE.WebGLRenderer, new THREE.Object3D(), new THREE.Vector3(), new THREE.Color(0xc3c8dc));
    for (const c of f.calls) { expect(c.autoClear).toBe(true); expect(c.clear).toBe(0xc3c8dc); expect(c.alpha).toBe(1); }
    expect(f.state().target).toBe(prevTarget);
    expect([f.r.autoClear, f.r.autoClearColor, f.r.autoClearDepth, f.r.autoClearStencil]).toEqual([false, false, true, false]);
    expect(f.clearHex()).toBe(0x123456);
    expect(f.alpha()).toBe(0.25);
    expect(f.r.info.render).toEqual({ calls: 7, triangles: 70, points: 1, lines: 2, frame: 3 });
    probe.dispose();
  });

  it('state is restored even when a face throws', () => {
    const f = fakeRenderer();
    f.r.render = () => { throw new Error('boom'); };
    const probe = new HazeProbe();
    expect(() => probe.update(f.r as unknown as THREE.WebGLRenderer, new THREE.Object3D(), new THREE.Vector3(), new THREE.Color(0xffffff))).toThrow('boom');
    expect(f.r.autoClear).toBe(false);
    expect(f.clearHex()).toBe(0x123456);
    probe.dispose();
  });

  it('the sky view borrows the layers for one call without reparenting them, and carries proxy copies of the sky lights', () => {
    const scene = new THREE.Scene();
    const sky = new THREE.Group(); const veil = new THREE.Object3D(); const gradient = new THREE.Mesh();
    scene.add(gradient, sky, veil);
    const sun = new THREE.DirectionalLight(0xfad797, 0.8);
    sun.position.set(0, 10, 5); scene.add(sun); scene.updateMatrixWorld(true);
    const ambient = new THREE.AmbientLight(0xe6e6ff, 0.35);
    const view = new HazeSkyView();
    let seen: THREE.Object3D[] = [];
    let lights: THREE.Light[] = [];
    const n = view.withSky({ layers: [gradient, sky, null, veil], ambient, sun }, (root) => {
      seen = root.children.slice();
      lights = root.children.filter((c): c is THREE.Light => (c as THREE.Light).isLight === true);
    });
    expect(n).toBe(3);
    expect(seen).toEqual(expect.arrayContaining([gradient, sky, veil]));
    for (const l of [gradient, sky, veil]) expect(l.parent).toBe(scene);
    expect(view.root.children).toHaveLength(2); // only the proxies stay
    const a = lights.find((l) => (l as THREE.AmbientLight).isAmbientLight)!;
    const d = lights.find((l) => (l as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    expect([a.color.getHex(), a.intensity]).toEqual([0xe6e6ff, 0.35]);
    expect([d.color.getHex(), d.intensity, d.castShadow, a.castShadow]).toEqual([0xfad797, 0.8, false, false]);
    expect(d.position.toArray()).toEqual([0, 10, 5]); // sun position minus its target (origin)
  });

  it('the probe draws no point sprites (the Veil stars): hidden for the call, put back after, even when the call throws', () => {
    const scene = new THREE.Scene();
    const veil = new THREE.Object3D(); veil.name = VEIL_ROOT_NAME;
    const sphere = new THREE.Mesh(); const stars = new THREE.Points(); const hiddenStars = new THREE.Points(); hiddenStars.visible = false;
    veil.add(sphere, stars, hiddenStars); scene.add(veil);
    const view = new HazeSkyView();
    let during: boolean[] = [];
    view.withSky({ layers: [veil], ambient: null, sun: null }, () => { during = [sphere.visible, stars.visible, hiddenStars.visible]; });
    expect(during).toEqual([true, false, false]);
    expect([sphere.visible, stars.visible, hiddenStars.visible]).toEqual([true, true, false]);
    expect(() => view.withSky({ layers: [veil], ambient: null, sun: null }, () => { throw new Error('boom'); })).toThrow('boom');
    expect([stars.visible, hiddenStars.visible]).toEqual([true, false]);
  });

  it('the real Veil objects: the probe draws the sphere with the frame\'s Veil state and only the stars are left out', async () => {
    const { createVeilObjects } = await import('../packages/renderer/src/dreamweave/gfx/sky/veil.js');
    const size = 2;
    const faces = Array.from({ length: 6 }, () => new Uint8Array(size * size * 4));
    const stars = { count: 1, dir: new Float32Array([0, 1, 0]), color: new Float32Array([1, 1, 1]), sigma: new Float32Array([1]), halo: new Float32Array([0]) };
    const obj = createVeilObjects(stars, faces, size);
    obj.update({ timeOfDay: 0.02, opacity: 0.8, renderOrder: 3, pixelRatio: 1 });
    obj.root.visible = true; // as the Veil's frame hook leaves it for the rest of the frame
    const view = new HazeSkyView();
    const seen: Array<{ type: string; visible: boolean; opacity?: number }> = [];
    view.withSky({ layers: [obj.root], ambient: null, sun: null }, (root) => {
      root.traverseVisible((o) => {
        const u = ((o as THREE.Mesh).material as THREE.ShaderMaterial | undefined)?.uniforms;
        if ((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints) seen.push({ type: o.type, visible: true, opacity: u?.uVeilOpacity?.value as number | undefined });
      });
    });
    expect(seen).toEqual([{ type: 'Mesh', visible: true, opacity: 0.8 }]);
    obj.dispose();
  });

  it('(d) schedule: 10 frames in 0.5 s refresh once; a time-of-day jump or a day-group change refreshes at once', () => {
    expect([HAZE_PROBE_PERIOD_S, HAZE_PROBE_TOD_JUMP]).toEqual([1.0, 0.01]);
    const s = new HazeProbeSchedule();
    let n = 0;
    for (let i = 0; i < 10; i++) if (s.due(i * 0.05, 0.5, 0)) n++;
    expect(n).toBe(1);
    expect(s.due(0.5, 0.52, 0)).toBe(true);
    expect(s.due(0.55, 0.52, 0)).toBe(false);
    expect(s.due(0.6, 0.525, 0)).toBe(false); // 0.005 is not a jump
    expect(s.due(0.75, 0.525, 1)).toBe(true);
    expect(s.due(1.5, 0.525, 1)).toBe(false);
    expect(s.due(1.75, 0.525, 1)).toBe(true); // 1 s later
  });

  it('veilRootIn finds the Veil among the scene\'s own children only', () => {
    const scene = new THREE.Scene();
    expect(veilRootIn(scene)).toBeNull();
    const nested = new THREE.Object3D(); nested.name = VEIL_ROOT_NAME;
    const g = new THREE.Group(); g.add(nested); scene.add(g);
    expect(veilRootIn(scene)).toBeNull();
    const root = new THREE.Object3D(); root.name = VEIL_ROOT_NAME; scene.add(root);
    expect(veilRootIn(scene)).toBe(root);
  });
});

describe('haze colour: installHaze wiring', () => {
  type Hook = { id: string; before?: (c: unknown) => void; after?: (c: unknown) => void };
  function colourRig() {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
    camera.position.set(1, 2, 3); camera.rotation.set(0, Math.PI / 2, 0);
    scene.add(camera);
    const skyGroup = new THREE.Group(); const gradient = new THREE.Mesh();
    const sun = new THREE.DirectionalLight(0xffffff, 0.8); const ambient = new THREE.AmbientLight(0x404040, 0.5);
    scene.add(gradient, skyGroup, sun, ambient);
    const bg = new THREE.Color(0xc3c8dc);
    const w = { tod: 0.5, group: 0, override: false, trans: 0, map: false, fog: true, sealed: false, worldFog: true };
    const env: GfxWorldEnv = {
      ...NULL_WORLD_ENV, camera: () => camera, skyObjects: () => skyGroup, skyGradient: () => gradient, sun: () => sun, skyAmbient: () => ambient,
      skyBackground: () => bg, timeOfDay: () => w.tod, dayGroup: () => w.group, fogOverrideActive: () => w.override, fogOverrideTransition: () => w.trans,
      mapView: () => w.map, distanceFogEnabled: () => w.fog, sealedInterior: () => w.sealed, worldFogActive: () => w.worldFog,
      fogHost: () => ({ setFogExtension: () => {} }),
    };
    const hooks: Hook[] = [];
    const steps: Array<{ id: string; uniforms?: Record<string, THREE.IUniform> }> = [];
    const switches: Record<string, (on: boolean) => void> = {};
    const infos: Record<string, () => unknown> = {};
    let listener: ((e: unknown, env: unknown) => void) | null = null;
    const rt = {
      pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } },
      shader: { add: (s: { id: string }) => { steps.push(s); return () => {}; } },
      env: () => env, state: () => ({ active: 'low' }),
      onEffects: (fn: (e: unknown, env: unknown) => void) => { listener = fn; return () => {}; },
      debugInfo: (n: string, fn: () => unknown) => { infos[n] = fn; return () => {}; },
      debugSwitch: (n: string, fn: (on: boolean) => void) => { switches[n] = fn; return () => {}; },
    };
    let t = 0;
    createHazeInstaller(() => t)(rt as never);
    const f = fakeRenderer();
    const ctx: { renderer: unknown; scene: unknown; camera: unknown; env: unknown; effects: unknown; frame: number; threeOff?: boolean } = { renderer: f.r, scene, camera, env, effects: presetFx('low'), frame: 0 };
    const u = () => steps[0]!.uniforms! as Record<string, THREE.IUniform>;
    const frame = (dt = 0.05): void => { t += dt; for (const h of hooks) h.before?.(ctx); };
    const end = (): void => { for (const h of [...hooks].reverse()) h.after?.(ctx); };
    const refreshes = (): number => f.calls.length / 6;
    return {
      scene, camera, skyGroup, gradient, w, f, u, frame, end, refreshes, switches, infos, hooks, ctx,
      enable: () => listener!(presetFx('low'), env), classic: () => listener!(NO_FX, env), noHaze: () => listener!({ ...presetFx('low'), haze: false }, env),
    };
  }

  it('registers the haze step (once), the hazeProbe switch and keeps one frame hook', () => {
    const r = colourRig();
    expect(HAZE_DEBUG_SWITCH).toBe('hazeProbe');
    expect(Object.keys(r.switches)).toEqual(['hazeProbe']);
    expect(r.hooks.map((h) => h.id)).toEqual(['haze']);
    expect(r.u().dwHazeK!.value).toBe(0.6);
  });

  it('(d) 10 frames in 0.5 s render the probe once; a time-of-day jump forces one more; a second later one more', () => {
    const r = colourRig();
    r.enable();
    for (let i = 0; i < 10; i++) r.frame(0.05);
    expect(r.refreshes()).toBe(1);
    r.w.tod += 0.02;
    r.frame(0.05);
    expect(r.refreshes()).toBe(2);
    for (let i = 0; i < 10; i++) r.frame(0.05);
    expect(r.refreshes()).toBe(2);
    for (let i = 0; i < 10; i++) r.frame(0.05);
    expect(r.refreshes()).toBe(3);
    r.w.group = 1;
    r.frame(0.05);
    expect(r.refreshes()).toBe(4);
  });

  it('acgl2 threeOff: the probe is three.js rendering, so no refresh while ctx.threeOff is set (the fog reach half still runs); it refreshes again once the flag is gone', () => {
    const r = colourRig();
    r.enable();
    r.ctx.threeOff = true;
    for (let i = 0; i < 12; i++) r.frame(0.05);
    expect(r.refreshes()).toBe(0);
    expect(r.f.calls.length).toBe(0);
    r.ctx.threeOff = false;
    r.frame(0.05);
    expect(r.refreshes()).toBe(1);
  });

  it('the probe draws the sky layers (gradient, sky group, the Veil when in the scene) and sky light proxies, never the scene', () => {
    const r = colourRig();
    r.enable();
    r.frame();
    expect(r.f.calls[0]!.scene).not.toBe(r.scene);
    expect(r.f.calls[0]!.children).toEqual(expect.arrayContaining([r.gradient, r.skyGroup]));
    const veil = new THREE.Object3D(); veil.name = VEIL_ROOT_NAME; r.scene.add(veil);
    r.w.tod += 0.02;
    r.frame();
    const last = r.f.calls.at(-1)!;
    expect(last.children).toEqual(expect.arrayContaining([r.gradient, r.skyGroup, veil]));
    expect(last.children.filter((c) => (c as THREE.Light).isLight)).toHaveLength(2);
    expect(last.children.some((c) => c === r.scene.children.find((x) => (x as THREE.Light).isLight))).toBe(false);
    expect(last.clear).toBe(0xc3c8dc);
    expect(veil.parent).toBe(r.scene);
  });

  it('dwHazeOn is 1 once the probe rendered, the cube is the probe texture, and after() puts it back to 0', () => {
    const r = colourRig();
    r.enable();
    expect(r.u().dwHazeOn!.value).toBe(0);
    r.frame();
    expect(r.u().dwHazeOn!.value).toBe(1);
    expect(r.u().dwHazeCube!.value).toBeInstanceOf(THREE.Texture);
    r.end();
    expect(r.u().dwHazeOn!.value).toBe(0);
    expect(r.u().dwHazeProbe!.value).toBe(0);
  });

  it('a frame writes no camera state into the step\'s uniforms (the shader reads the rendering camera\'s viewMatrix)', () => {
    const r = colourRig();
    r.enable();
    r.camera.rotation.set(0, 0.7, 0);
    r.frame();
    expect(Object.keys(r.u()).sort()).toEqual(['dwHazeCube', 'dwHazeK', 'dwHazeOn', 'dwHazeProbe']);
    // A view ray straight ahead (-Z in view space) maps to the camera's world forward through its view matrix.
    r.camera.updateMatrixWorld();
    const fwd = hazeLookupDir(r.camera.matrixWorldInverse, new THREE.Vector3(0, 0, 10)); // vViewPosition of a fragment 10 m ahead
    expect(fwd.x / Math.hypot(fwd.x, fwd.z)).toBeCloseTo(-Math.sin(0.7), 6);
    expect(fwd.z / Math.hypot(fwd.x, fwd.z)).toBeCloseTo(-Math.cos(0.7), 6);
  });

  it.each([
    ['an environs override at full blend (transition 1)', (w: { override: boolean; trans: number }) => { w.override = true; w.trans = 1; }, 'override'],
    ['an environs override past full blend (transition 1.04)', (w: { override: boolean; trans: number }) => { w.override = true; w.trans = 1.04; }, 'override'],
    ['map view', (w: { map: boolean }) => { w.map = true; }, 'mapView'],
    ['distance fog off', (w: { fog: boolean }) => { w.fog = false; }, 'noFog'],
    ['a sealed interior', (w: { sealed: boolean }) => { w.sealed = true; }, 'sealed'],
    ['keyframes without world fog (worldFog 0)', (w: { worldFog: boolean }) => { w.worldFog = false; }, 'noWorldFog'],
  ] as const)('%s turns dwHazeOn to 0 and renders no probe', (_name, set, reason) => {
    const r = colourRig();
    r.enable();
    r.frame();
    expect(r.u().dwHazeOn!.value).toBe(1);
    const before = r.refreshes();
    (set as (w: typeof r.w) => void)(r.w);
    r.w.tod += 0.05; // would force a refresh if one could run
    r.frame();
    expect(r.u().dwHazeOn!.value).toBe(0);
    expect(r.refreshes()).toBe(before);
    expect(r.infos.haze!()).toMatchObject({ colour: reason });
  });

  it('the hazeProbe switch drives dwHazeProbe while haze is on, and never without it', () => {
    const r = colourRig();
    r.enable();
    r.switches.hazeProbe!(true);
    r.frame();
    expect(r.u().dwHazeProbe!.value).toBe(1);
    r.end();
    expect(r.u().dwHazeProbe!.value).toBe(0);
    r.noHaze();
    r.frame();
    expect(r.u().dwHazeProbe!.value).toBe(0);
    r.switches.hazeProbe!(false);
    r.enable();
    r.frame();
    expect(r.u().dwHazeProbe!.value).toBe(0);
  });

  it('haze off or Classic drops the probe: the cube is cleared and the next enable renders a fresh one', () => {
    const r = colourRig();
    r.enable();
    r.frame();
    const first = r.u().dwHazeCube!.value;
    r.classic();
    expect(r.u().dwHazeCube!.value).toBeNull();
    expect(r.u().dwHazeOn!.value).toBe(0);
    r.enable();
    r.frame(0.01);
    expect(r.u().dwHazeCube!.value).toBeInstanceOf(THREE.Texture);
    expect(r.u().dwHazeCube!.value).not.toBe(first);
    expect(r.refreshes()).toBe(2);
  });

  it('debug info reports the colour state and the refresh count', () => {
    const r = colourRig();
    r.enable();
    r.frame();
    expect(r.infos.haze!()).toMatchObject({ colour: 'on', probeRefreshes: 1, hazeProbe: false });
  });

  it('haze installs after the Veil, so its probe sees the Veil shown and the retail dome hidden', () => {
    expect(GFX_FEATURES.indexOf(installHaze)).toBeGreaterThan(GFX_FEATURES.indexOf(installSky));
  });
});

describe('haze colour: review fixes (environs fade, gated probe, rendering camera)', () => {
  type Hook = { id: string; before?: (c: unknown) => void; after?: (c: unknown) => void };
  function rig2() {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
    const other = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
    other.rotation.set(0, 1.2, 0);
    const skyGroup = new THREE.Group();
    scene.add(skyGroup);
    const w = { tod: 0.5, override: false, trans: 0 };
    const env: GfxWorldEnv = {
      ...NULL_WORLD_ENV, camera: () => other, skyObjects: () => skyGroup, timeOfDay: () => w.tod,
      fogOverrideActive: () => w.override, fogOverrideTransition: () => w.trans, fogHost: () => ({ setFogExtension: () => {} }),
    };
    const hooks: Hook[] = [];
    const steps: Array<{ uniforms?: Record<string, THREE.IUniform> }> = [];
    const switches: Record<string, (on: boolean) => void> = {};
    const infos: Record<string, () => unknown> = {};
    let listener: ((e: unknown, env: unknown) => void) | null = null;
    const rt = {
      pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } },
      shader: { add: (st: { uniforms?: Record<string, THREE.IUniform> }) => { steps.push(st); return () => {}; } },
      env: () => env, state: () => ({ active: 'low' }),
      onEffects: (fn: (e: unknown, env: unknown) => void) => { listener = fn; return () => {}; },
      debugInfo: (n: string, fn: () => unknown) => { infos[n] = fn; return () => {}; },
      debugSwitch: (n: string, fn: (on: boolean) => void) => { switches[n] = fn; return () => {}; },
    };
    let t = 0;
    createHazeInstaller(() => t)(rt as never);
    const f = fakeRenderer();
    const ctx = { renderer: f.r, scene, camera, env, effects: presetFx('low'), frame: 0 };
    listener!(presetFx('low'), env);
    const frame = (dt = 0.05): void => { t += dt; for (const h of hooks) h.before?.(ctx); };
    const u = () => steps[0]!.uniforms!;
    return { w, u, frame, f, infos, switches, camera, other };
  }

  it('dwHazeOn fades with the override blend: 1, 0.5 and 0 at transitions 0, 0.5 and 1', () => {
    const r = rig2();
    r.frame();
    expect(r.u().dwHazeOn!.value).toBe(1);
    r.w.override = true;
    for (const [trans, want] of [[0, 1], [0.5, 0.5], [1, 0], [1.2, 0]] as const) {
      r.w.trans = trans;
      r.frame();
      expect([trans, r.u().dwHazeOn!.value]).toEqual([trans, want]);
    }
    expect(r.infos.haze!()).toMatchObject({ colour: 'override' });
    // The report carries the fog goal and the ring it used (logged per capture by the live tools).
    expect(r.infos.haze!()).toMatchObject({ fogGoal: farState.fogGoalM, fogGoalRing: farState.fogGoalRingM });
    expect(typeof (r.infos.haze!() as { fogGoal: unknown }).fogGoal).toBe('number');
    r.w.override = false; r.w.trans = 0; // clearing snaps back, as retail does
    r.frame();
    expect(r.u().dwHazeOn!.value).toBe(1);
    expect(r.infos.haze!()).toMatchObject({ colour: 'on' });
  });

  it('the probe is not refreshed while an override is active, and the last cube is kept', () => {
    const r = rig2();
    r.frame();
    const cube = r.u().dwHazeCube!.value;
    const n = (r.infos.haze!() as { probeRefreshes: number }).probeRefreshes;
    expect(n).toBe(1);
    r.w.override = true; r.w.trans = 0.3;
    for (let i = 0; i < 30; i++) { r.w.tod += 0.02; r.frame(0.1); }
    expect((r.infos.haze!() as { probeRefreshes: number }).probeRefreshes).toBe(1);
    expect(r.u().dwHazeCube!.value).toBe(cube);
    r.w.override = false;
    r.frame();
    expect((r.infos.haze!() as { probeRefreshes: number }).probeRefreshes).toBe(2);
  });

  it('the magenta probe is gated by dwHazeOn: 0 under a full override even with the switch on', () => {
    const r = rig2();
    r.switches.hazeProbe!(true);
    r.frame();
    expect(r.u().dwHazeProbe!.value).toBe(1);
    r.w.override = true; r.w.trans = 0.5;
    r.frame();
    expect(r.u().dwHazeProbe!.value).toBe(1);
    r.w.trans = 1;
    r.frame();
    expect(r.u().dwHazeOn!.value).toBe(0);
    expect(r.u().dwHazeProbe!.value).toBe(0);
  });

  it('uses the frame\'s rendering camera (ctx.camera), not env.camera(): the probe renders from its position', () => {
    const r = rig2();
    r.camera.position.set(30, 12, -40);
    r.other.position.set(-500, 0, 500);
    r.frame();
    expect(r.f.calls.length).toBeGreaterThan(0);
    const at = r.f.calls[0]!.camera.getWorldPosition(new THREE.Vector3());
    expect(at.toArray()).toEqual([30, 12, -40]);
  });

  it('NULL_ENV reports no override transition', () => {
    expect(NULL_WORLD_ENV.fogOverrideTransition()).toBe(0);
  });
});
