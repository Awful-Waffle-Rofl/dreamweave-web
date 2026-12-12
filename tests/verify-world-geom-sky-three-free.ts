/**
 * @ac/world-geom skyState.ts does not touch three.js: `three` is mocked with a factory that throws, so importing it, and running
 * its functions on plain objects, fails loudly if any import path reaches it.
 * (Not a source-text scan: tests/verify-test-suite-hygiene.ts forbids those for new tests, and a scan would miss a re-export chain.)
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import {
  findTimeSlot, retailDayGroupIndex, skyFogTick, skyLightTick, skyObjectArcAngle, skyObjectDrawState, stepOverrideTransition, skyTickSchedule, skyObjectFlags, skyObjectFrameRaw, skyObjectHiddenByState,
  skySunDirection,
} from '@ac/world-geom/skyState.js';

const key = (begin: number, bright: number, fog: number) => ({
  begin, dirBright: bright, dirHeading: 90, dirPitch: 45, dirColor: 0xffff8000, ambBright: 0.3, ambColor: 0xff0000ff,
  minWorldFog: 10, maxWorldFog: 100 * (1 + fog), worldFogColor: 0xff102030, worldFog: 1, skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 100, maxBright: -1 }],
});

describe('world-geom skyState: three-free', () => {
  const skyTime = [key(0, 0.2, 0), key(0.5, 0.8, 1)];

  it('evaluates lighting, fog and the keyframe slot on plain objects', () => {
    const slot = findTimeSlot(skyTime, 0.25);
    expect(slot.frac).toBeCloseTo(0.5, 12);
    const lt = skyLightTick(skyTime, 0.25, { minAmbient: 0.1, override: null, overrideTransition: 0, alwaysDaylight: false });
    expect(lt.sun.dirBright).toBeCloseTo(0.5, 12);
    expect(lt.sun.dirColor.g).toBeCloseTo(0x80 / 255, 12);
    const fog = skyFogTick(skyTime, 0.25, { override: null, overrideTransition: 0, extension: null });
    expect(fog.on && fog.far).toBeCloseTo(150, 9);
    expect(skyFogTick([{ ...skyTime[0], worldFog: 0 }, skyTime[1]], 0.25, { override: null, overrideTransition: 0, extension: null }).on).toBe(false);
  });

  it('evaluates sky objects, the sun direction, the day group and the frame on plain objects', () => {
    const so = { beginTime: 0.25, endTime: 0.75, beginAngle: 10, endAngle: 170, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: 1, defaultPESObjectId: 0, properties: 0x5 };
    expect(skyObjectArcAngle(so, 0.5)).toBe(90);
    expect(skyObjectArcAngle(so, 0.9)).toBeNaN();
    const draw = skyObjectDrawState({ luminosity: null, diffuse: 0.5, translucency: 0.25 }, false, 0.3, { emissive: 0, diffuse: 0, opacity: 0, visible: false });
    expect(draw).toEqual({ emissive: 0.3, diffuse: 0.5, opacity: 0.75, visible: true });
    expect(stepOverrideTransition(0)).toBe(Math.fround(0.04));
    const due = { tick: false, light: false };
    expect(skyTickSchedule({ nextTick: 0, nextLightTick: 0 }, 0.9, 0.8, 15, due)).toEqual({ tick: true, light: true });
    expect(skyObjectFlags(so, skyTime, 0)).toMatchObject({ isWeather: true, isForeground: true, isArc: true, isBaseSky: true });
    expect(skyObjectHiddenByState(true, so.properties, false, { weatherEnabled: true, playerOutside: false, fogOverrideActive: false })).toBe(true);
    expect(skySunDirection(90, 0).x).toBeCloseTo(1, 12);
    expect(retailDayGroupIndex(12345, 20)).toBeGreaterThanOrEqual(0);
    const f = skyObjectFrameRaw(0x4, 200, 7, 10, { cellX: 0, cellY: 0, cellZ: 0, localX: 0, localY: 0, localZ: 0 });
    expect([f.cellX, f.localX, f.localY, f.localZ]).toEqual([192, 8, -120, 10]);
  });
});
