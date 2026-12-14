/**
 * The sky lights record (packages/world-geom/src/records/skyLight.ts): its defaults, the sun-direction setter, and the writer
 * SkyboxRenderer's light tick (raw colours, the 1999 white rule, the sealed-interior ambient and object scale). The three-free file
 * rule for records is pinned in verify-world-geom-records-three-free.ts; the reader (FrameInputBuilder) in verify-acgl2-host-frame.ts.
 */
import { describe, expect, it } from 'vitest';
import { createSkyLightsRecord, resetSkyLightsToStart, setSunDir, skyLights } from '../packages/world-geom/src/records/skyLight.js';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';

describe('createSkyLightsRecord', () => {
  it('starts at the pre-tick sun and ambient, the object scale 1 and the viewer light at retail defaults, off', () => {
    const r = createSkyLightsRecord();
    const n = Math.hypot(100, 200, 100);
    [100 / n, 200 / n, 100 / n].forEach((v, i) => expect(r.sunDir[i]).toBeCloseTo(v, 12));
    expect(Array.from(r.sunColor)).toEqual([1, 1, 1]);
    expect(r.sunIntensity).toBe(0.8);
    expect(r.ambientColor[0]).toBeCloseTo(0.05126946, 8);
    expect(r.ambientIntensity).toBe(0.5);
    expect(r.objectAmbientScale).toBe(1);
    expect(r.viewerOn).toBe(false);
    expect(Array.from(r.viewer)).toEqual([0, 0, 0, 1, 1, 1, 2.25, 10]);
  });
  it('resetSkyLightsToStart restores the sky half and leaves the viewer light alone', () => {
    const r = createSkyLightsRecord();
    r.sunIntensity = 9; r.ambientIntensity = 9; r.objectAmbientScale = 9; r.viewerOn = true; r.viewer[6] = 7;
    resetSkyLightsToStart(r);
    expect([r.sunIntensity, r.ambientIntensity, r.objectAmbientScale]).toEqual([0.8, 0.5, 1]);
    expect(r.viewerOn).toBe(true); expect(r.viewer[6]).toBe(7);
  });
  it('setSunDir normalises in place and falls back to straight up on a zero vector', () => {
    const r = createSkyLightsRecord();
    const arr = r.sunDir;
    setSunDir(r, 0, 3, 4);
    expect(r.sunDir).toBe(arr);
    expect(Array.from(r.sunDir)).toEqual([0, 0.6, 0.8]);
    setSunDir(r, 0, 0, 0);
    expect(Array.from(r.sunDir)).toEqual([0, 1, 0]);
  });
});

describe('SkyboxRenderer writes the lights record', () => {
  const make = () => { const sky = new SkyboxRenderer(); sky.setLights(createSkyLightsRecord()); return sky; };
  it('the shared record is the default target and setLights relinks', () => {
    expect(new SkyboxRenderer().lights).toBe(skyLights);
    const own = createSkyLightsRecord();
    const sky = new SkyboxRenderer(); sky.setLights(own);
    expect(sky.lights).toBe(own);
  });
  it('a day tick writes a unit sun direction, the raw level and the retail object scale from level and brightness', () => {
    const sky = make();
    sky.updateTimeOfDay(0.5);
    const l = sky.lights;
    expect(Math.hypot(l.sunDir[0], l.sunDir[1], l.sunDir[2])).toBeCloseTo(1, 12);
    expect(l.sunDir[1]).toBeGreaterThan(0.9); // near-overhead at noon
    expect(l.sunIntensity).toBeGreaterThan(0); // the tick's level, kept apart from the colour
    expect(Number.isFinite(l.objectAmbientScale)).toBe(true);
    expect(l.objectAmbientScale).toBeGreaterThanOrEqual(1); // (ambient + 0.2 x sun) / ambient, never below 1
  });
  it('a sealed interior holds the dungeon ambient with object scale 1 and leaves the sun alone', () => {
    const sky = make();
    sky.updateTimeOfDay(0.5);
    const sun = sky.lights.sunIntensity;
    sky.noteLandscapeLoaded();
    sky.setSealedInterior(true);
    expect(sky.lights.objectAmbientScale).toBeCloseTo(1, 9);
    expect(sky.lights.sunIntensity).toBe(sun);
  });
});
