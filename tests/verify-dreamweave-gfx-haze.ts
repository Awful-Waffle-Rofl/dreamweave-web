/**
 * Enhanced Graphics far haze, fog reach math (dreamweave/gfx/haze/fogReach): the per-tier fog end, how far the
 * loaded terrain actually reaches, the scaled fog start, the camera far plane, the eased fog end and the shared far state.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SkyboxRenderer, type EnvironOverride } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { FogEase, HAZE_FOG_TARGET_M, MARGIN_M, effectiveFogEnd, farPlaneFor, farState, scaledFogNear } from '../packages/renderer/src/dreamweave/gfx/haze/fogReach.js';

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
  it('ring edge has no retail floor: ring 2000 -> 1808', () => {
    expect(effectiveFogEnd({ retailFar: 2400, target: 6000, drawDistanceBlocks: 15, ringOuterM: 2000 })).toBe(1808);
  });
  it('retail-floor ruling: without a ring, haze never shortens the retail fog', () => {
    expect(effectiveFogEnd({ retailFar: 4000, target: 3000, drawDistanceBlocks: 25, ringOuterM: null })).toBe(4000);
  });
  it('scales the fog start with the fog end', () => {
    expect(scaledFogNear(150, 2400, 6000)).toBe(375);
  });
  it('keeps the far plane at least 4000 and past the fog end', () => {
    expect(farPlaneFor(2400)).toBe(4000);
    expect(farPlaneFor(6000)).toBe(6192);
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
  it('farState starts with no ring and the retail Sunny fog end', () => {
    expect(farState).toEqual({ ringOuterM: null, fogEndM: 2400 });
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

describe('installHaze', () => {
  type Ext = ((r: { near: number; far: number }) => { near: number; far: number }) | null;
  async function rig(opts: { tier?: 'low' | 'medium' | 'high'; dd?: number } = {}) {
    const { createHazeInstaller } = await import('../packages/renderer/src/dreamweave/gfx/haze/index.js');
    const { NO_EFFECTS } = await import('../packages/renderer/src/dreamweave/gfx/contract.js');
    const { NULL_ENV } = await import('../packages/renderer/src/dreamweave/gfx/env.js');
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
    let ext: Ext = null;
    let projUpdates = 0;
    camera.updateProjectionMatrix = (() => { projUpdates++; }) as typeof camera.updateProjectionMatrix;
    const flags = { map: false, fog: true, sealed: false, tier: opts.tier ?? 'high' };
    const env = {
      ...NULL_ENV, camera: () => camera, effectiveDrawDistance: () => opts.dd ?? 15,
      fogHost: () => ({ setFogExtension: (e: Ext) => { ext = e; } }),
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
        if (ext && cad.n++ % cad.every === 0) cad.last = ext({ ...retail }).far;
        if (cad.check && ext) cad.minGap = Math.min(cad.minGap, camera.far - (cad.last + 192));
      }
    };
    return {
      camera, flags, infos, frames, retail, cad, ext: () => ext, proj: () => projUpdates,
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
    r2.flags.sealed = true;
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
    r.flags.sealed = true;
    for (let i = 0; i < 40 && r.ext() !== null; i++) r.frames(0.1);
    expect(r.ext()).toBeNull();
    r.flags.sealed = false;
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

  it.each([['(d) fog off', 'fog'], ['(e) sealed interior', 'sealed'], ['map view', 'map']] as const)('%s: eases back, clears the extension, far 4000', async (_n, key) => {
    const r = await rig();
    farState.ringOuterM = 6384;
    r.enable();
    r.frames(1.5);
    expect(r.camera.far).toBe(6192);
    if (key === 'fog') r.flags.fog = false; else if (key === 'sealed') r.flags.sealed = true; else r.flags.map = true;
    r.frames(0.5);
    expect(r.ext()).not.toBeNull();
    expect(r.camera.far).toBeLessThan(6192);
    r.frames(1.5);
    expect(r.ext()).toBeNull();
    expect(r.camera.far).toBe(4000);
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
