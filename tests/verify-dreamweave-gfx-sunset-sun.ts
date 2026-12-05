/**
 * Enhanced sunset, task 2: the sun's elevation and azimuth from the disc's arc, extrapolated past its draw window
 * (packages/renderer/src/dreamweave/gfx/sunset/sunState.ts).
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { NULL_ENV, createGfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { discDirection, findSunDisc } from '../packages/renderer/src/dreamweave/gfx/shadows/sunAim.js';
import { SUNSET_EXTRAPOLATE_T, createSunsetSun, sunArcAngle, sunArcDirection, sunsetSun, type SunsetSun } from '../packages/renderer/src/dreamweave/gfx/sunset/sunState.js';
import { sunsetStrength } from '../packages/renderer/src/dreamweave/gfx/sunset/model.js';
import { SUNSET_E_END_DEG } from '../packages/renderer/src/dreamweave/gfx/sunset/tuning.js';
import { DEG, VIEWER, azOf, elOf, skyWithSun, sunAngleAt } from './_harness/sunDisc.js';


function sunAt(t: number, opts: { visible?: boolean; angle?: number; window?: [number, number]; angles?: [number, number]; sealed?: boolean; daylight?: boolean } = {}): { s: SunsetSun; pivot: THREE.Group } {
  const { group, pivot } = skyWithSun(VIEWER, opts.angle ?? sunAngleAt(Math.min(0.94, Math.max(0.16, t))), 96.3, {
    ...(opts.visible !== undefined ? { visible: opts.visible } : {}),
    ...(opts.window ? { window: opts.window } : {}),
    ...(opts.angles ? { angles: opts.angles } : {}),
  });
  const env = { ...NULL_ENV, skyObjects: () => group, timeOfDay: () => t, sealedInterior: () => opts.sealed ?? false, alwaysDaylight: () => opts.daylight ?? false };
  return { s: sunsetSun(env, VIEWER, createSunsetSun()), pivot };
}

describe('sunsetSun', () => {
  it('inside the window the elevation equals the drawn disc (sunAim discDirection), within 1e-6 deg', () => {
    for (const t of [0.3, 0.5, 0.82, 0.84, 0.9]) {
      const { group } = skyWithSun(VIEWER, sunAngleAt(t), 96.3);
      const env = { ...NULL_ENV, skyObjects: () => group, timeOfDay: () => t };
      const s = sunsetSun(env, VIEWER, createSunsetSun());
      const d = new THREE.Vector3(); discDirection(findSunDisc(group)!, VIEWER, d);
      expect(s.arc).toBe(true); expect(s.extrapolated).toBe(false);
      expect(s.elevationDeg).toBeCloseTo(elOf(d), 6);
      expect(azOf(s.azimuth)).toBeCloseTo(azOf(new THREE.Vector3(d.x, 0, d.z)), 4);
      expect(s.azimuth.y).toBe(0); expect(s.azimuth.length()).toBeCloseTo(1, 9);
    }
  });

  it('dusk is west and below the horizon after 0.84; dawn is east (Review Focus 5)', () => {
    expect(azOf(sunAt(0.88).s.azimuth)).toBeGreaterThan(180);
    expect(azOf(sunAt(0.88).s.azimuth)).toBeLessThan(360);
    expect(azOf(sunAt(0.22).s.azimuth)).toBeGreaterThan(0);
    expect(azOf(sunAt(0.22).s.azimuth)).toBeLessThan(180);
    expect(sunAt(0.82).s.elevationDeg).toBeGreaterThan(0);
    // The harness disc sits a little higher than the live one (live: -0.9 at 0.84; harness +0.7), so test below the horizon at 0.86.
    expect(0).toBeGreaterThan(sunAt(0.86).s.elevationDeg);
  });

  it('dawn: S is equal at the mirrored elevation (same function of e)', () => {
    // S is a pure function of elevation (sunsetStrength(e)), so equal S needs an equal elevation: the dawn time whose
    // elevation matches the dusk one at t 0.88 exists and is found by bisection on the (rising) dawn arc.
    const dusk = sunAt(0.88).s.elevationDeg;
    let lo = 0.16, hi = 0.5;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (sunAt(mid).s.elevationDeg < dusk) lo = mid; else hi = mid;
    }
    const dawn = sunAt((lo + hi) / 2).s;
    expect(dawn.elevationDeg).toBeCloseTo(dusk, 2);
    expect(Math.abs(dawn.elevationDeg - dusk)).toBeLessThan(0.01);
    expect(Math.abs(sunsetStrength(dawn.elevationDeg) - sunsetStrength(dusk))).toBeLessThan(1e-3);
  });

  it('stale held rotation: outside the window the pivot keeps noon\'s angle, elevation still follows t (Review Focus 4)', () => {
    const { group, pivot } = skyWithSun(VIEWER, sunAngleAt(0.5), 96.3, { visible: false });
    const env = { ...NULL_ENV, skyObjects: () => group, timeOfDay: () => 0.95 };
    const s = sunsetSun(env, VIEWER, createSunsetSun());
    expect(s.extrapolated).toBe(true);
    const { group: g2 } = skyWithSun(VIEWER, sunAngleAt(0.95), 96.3);   // where the arc puts it
    const d = new THREE.Vector3(); discDirection(findSunDisc(g2)!, VIEWER, d);
    expect(s.elevationDeg).toBeCloseTo(elOf(d), 6);
    expect(pivot.rotation.z).toBeCloseTo(sunAngleAt(0.5) * DEG, 12);    // never written
  });

  it('continuity at the window edge: |e(0.94 - 1e-6) - e(0.94 + 1e-6)| < 1e-3 deg; same at 0.16', () => {
    for (const edge of [0.94, 0.16]) {
      const a = sunAt(edge - 1e-6, { angle: sunAngleAt(edge) }).s.elevationDeg;
      const b = sunAt(edge + 1e-6, { angle: sunAngleAt(edge) }).s.elevationDeg;
      expect(Math.abs(a - b)).toBeLessThan(1e-3);
    }
  });

  it('the extrapolation clamp sits below S zero: e(0.94 + SUNSET_EXTRAPOLATE_T) < SUNSET_E_END_DEG - 5, and the same before 0.16', () => {
    const late = sunAt(0.94 + SUNSET_EXTRAPOLATE_T - 1e-9).s;
    const early = sunAt(0.16 - SUNSET_EXTRAPOLATE_T + 1e-9).s;
    expect(late.arc).toBe(true); expect(early.arc).toBe(true);
    expect(late.elevationDeg).toBeLessThan(SUNSET_E_END_DEG - 5);
    expect(early.elevationDeg).toBeLessThan(SUNSET_E_END_DEG - 5);
  });

  it('no arc: sealed, Always Daylight, no sun pivot, no skyArcAngles, angles [0, 0], window [0, 0] -> arc false', () => {
    const none = (s: SunsetSun): void => { expect(s.arc).toBe(false); expect(s.elevationDeg).toBe(-90); expect(s.extrapolated).toBe(false); };
    none(sunAt(0.5, { sealed: true }).s);
    none(sunAt(0.5, { daylight: true }).s);
    none(sunsetSun({ ...NULL_ENV, skyObjects: () => new THREE.Group(), timeOfDay: () => 0.5 }, VIEWER, createSunsetSun()));
    none(sunsetSun({ ...NULL_ENV, skyObjects: () => null, timeOfDay: () => 0.5 }, VIEWER, createSunsetSun()));
    const { group, pivot } = skyWithSun(VIEWER, 10, 96.3);
    delete pivot.userData.skyArcAngles;
    none(sunsetSun({ ...NULL_ENV, skyObjects: () => group, timeOfDay: () => 0.5 }, VIEWER, createSunsetSun()));
    none(sunAt(0.5, { angles: [0, 0] }).s);
    none(sunAt(0.5, { window: [0, 0] }).s);
  });

  it('beyond the clamp (t 0.02, t 0.99): arc false, elevationDeg -90', () => {
    for (const t of [0.02, 0.99]) {
      const { s } = sunAt(t);
      expect(s.arc).toBe(false); expect(s.elevationDeg).toBe(-90);
    }
  });

  it('sunArcAngle: unclamped lerp inside the extrapolation reach, null outside', () => {
    expect(sunArcAngle(0.16, [0.16, 0.94], [-23, 203])).toBeCloseTo(-23, 9);
    expect(sunArcAngle(0.94, [0.16, 0.94], [-23, 203])).toBeCloseTo(203, 9);
    expect(sunArcAngle(0.97, [0.16, 0.94], [-23, 203])!).toBeGreaterThan(203);
    expect(sunArcAngle(0.99, [0.16, 0.94], [-23, 203])).toBeNull();
  });
});

describe('sunArcDirection', () => {
  it('refreshes the whole chain: a disc under an intermediate group (as live) follows a pivot rotated since the last matrix update', () => {
    const { group, pivot } = skyWithSun(VIEWER, 20, 96.3);
    const disc = findSunDisc(group)!;
    const mid = new THREE.Group();            // SkyboxRenderer puts the GfxObj mesh between the pivot and the disc
    mid.scale.setScalar(1);
    pivot.add(mid); mid.add(disc);
    group.updateMatrixWorld(true);            // the previous render
    const target = 130;
    pivot.rotation.z = target * DEG;          // turned since, matrices NOT updated
    const out = new THREE.Vector3();
    expect(sunArcDirection(pivot, disc, target, VIEWER, out)).toBe(true);
    const { expected } = skyWithSun(VIEWER, target, 96.3);
    expect(out.angleTo(expected) / DEG).toBeLessThan(1e-6);
  });
});

describe('env.dayGroupName', () => {
  it('env.dayGroupName reads skybox.dayGroupName, \'\' without one; NULL_ENV has it', () => {
    const sb = { directionalLight: null, isSealedInterior: false };
    const minimalSources = { setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null };
    expect(createGfxWorldEnv({ ...minimalSources, skybox: { ...sb, dayGroupName: 'Clear' } }).dayGroupName()).toBe('Clear');
    expect(createGfxWorldEnv({ ...minimalSources, skybox: sb }).dayGroupName()).toBe('');
    expect(NULL_ENV.dayGroupName()).toBe('');
  });
});

describe('SkyboxRenderer arc tag', () => {
  it('SkyboxRenderer tags each arc pivot with skyArcAngles = [beginAngle, endAngle]', () => {
    const rep = { objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: 0, luminosity: 100, maxBright: 100 };
    const entry = { begin: 0, dirBright: 1, dirHeading: 0, dirPitch: 45, dirColor: 0xffffffff, ambBright: 0.5, ambColor: 0xffffffff,
      minWorldFog: 0, maxWorldFog: 1000, worldFogColor: 0xffffffff, worldFog: 0, skyObjReplace: [rep] };
    const desc = {
      tickSize: 30, lightTickSize: 30,
      dayGroups: [{ chanceOfOccur: 5, dayName: 'Sunny', skyObjects: [{
        beginTime: 0.16, endTime: 0.94, beginAngle: -23, endAngle: 203, texVelocityX: 0, texVelocityY: 0,
        defaultGFXObjectId: 0x01001348, defaultPESObjectId: 0, properties: 0,
      }], skyTime: [entry, { ...entry, begin: 0.5 }] }],
    } as never;
    const sky = new SkyboxRenderer(desc, { dayLength: 10 } as never);
    sky.initSkyObjects({ createMesh: () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial())); return g; } } as never);
    const pivots = (sky.skyObjectsGroup?.children ?? []) as THREE.Group[];
    expect(pivots.length).toBe(1);
    expect(pivots[0]!.userData.skyArcAngles).toEqual([-23, 203]);
    expect(pivots[0]!.userData.skyArcWindow).toEqual([0.16, 0.94]);
  });
});
