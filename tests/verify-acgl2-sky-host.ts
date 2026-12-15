/**
 * acgl2 sky (A4.5), the sky input of the host frame (dreamweave/acgl2/skySource.ts): the clock fields the FrameInput carries and the host's follow switch.
 * Where the sky passes sit in the frame (pass 0 after the clear, pass 1 after the opaque world, before the alpha list) is pinned by verify-acgl2-host-install.ts.
 */
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { skyFrameSource } from '../packages/renderer/src/dreamweave/acgl2/skySource.ts';

describe('acgl2 sky input', () => {
  it('the FrameInput carries the sky state when the sky is given, and none otherwise', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const clock = { currentTimeOfDay: 0.4, dayGroupIndex: 3, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 9 };
    const builder = new FrameInputBuilder({
      camera: recordOfCamera(camera), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1,
      sky: skyFrameSource(clock, () => true),
    });
    expect(builder.build(true, true).sky).toEqual({ dayGroup: 3, timeOfDay: 0.4, timelineTimeOfDay: 0.4, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 9, follow: true });
    expect(builder.build(true, false).sky).toBeUndefined();
  });

  it('the sky input carries the phase the objects\' timeline is at (the 1999 tick cadence), and falls back to the live phase for a clock that has none', () => {
    const clock = { currentTimeOfDay: 0.4, timelineTimeOfDay: 0.3, dayGroupIndex: 0, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 1 };
    const src = skyFrameSource(clock, () => false);
    expect([src().timeOfDay, src().timelineTimeOfDay]).toEqual([0.4, 0.3]);
    const plain = { currentTimeOfDay: 0.4, dayGroupIndex: 0, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 1 };
    expect(skyFrameSource(plain, () => false)().timelineTimeOfDay).toBe(0.4);
  });

  it('the Environs fog override reaches the FrameInput: isFogOverrideActive true gives sky.fogOverrideActive true, and it follows the clock live (the sky particle layers read it)', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const clock = { currentTimeOfDay: 0.4, dayGroupIndex: 3, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: true, cloudTime: 9 };
    const builder = new FrameInputBuilder({
      camera: recordOfCamera(camera), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1,
      sky: skyFrameSource(clock, () => true),
    });
    expect(builder.build(true, true).sky?.fogOverrideActive).toBe(true);
    clock.isFogOverrideActive = false;
    expect(builder.build(true, true).sky?.fogOverrideActive).toBe(false);
  });

  it('the sky input carries the host\'s follow switch (the DreamWeave edition: owner ruling 2026-12-02), read each frame; retail anchors the sky at the landblock corner (GameSky::UpdatePosition @ 00506dd0)', () => {
    const clock = { currentTimeOfDay: 0.1, dayGroupIndex: 0, isWeatherEnabled: true, isPlayerOutside: true, isFogOverrideActive: false, cloudTime: 1 };
    let dw = true;
    const src = skyFrameSource(clock, () => dw);
    expect(src().follow).toBe(true);
    dw = false;
    expect(src().follow).toBe(false);
  });
});
