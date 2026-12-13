/**
 * acgl2 cloud detail (M6): a frame that draws the sky with the detail adopted allocates nothing: `SkyPass.draw` with a cloud layer on the detail path (uniforms from scratch arrays, the
 * noise bound from the cache) and the host adopter's per-frame read of three's uniform objects. Its own file, away from the behaviour tests (allocation probes need a quiet fake GL and a
 * warm function).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, SkyPass, particleHostOf, ModelLib, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import { cloudUniformsOf } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { SkyCloudAdopter } from '../packages/renderer/src/dreamweave/acgl2/skyCloudAdopter.js';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { addChain, addMesh, makeRec, rig } from './_harness/acgl2WorldRig.ts';

const GFX = [0x01000a00, 0x01000a02, 0x01000a03];

function group(): DayGroup {
  const o = (gfx: number, over: Partial<DayGroup['skyObjects'][number]>): DayGroup['skyObjects'][number] => ({
    beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0, ...over,
  });
  const key = (begin: number): DayGroup['skyTime'][number] => ({
    begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0,
    skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 100, maxBright: 0 }],
  });
  return {
    chanceOfOccur: 1, dayName: 'Synth',
    skyObjects: [
      o(GFX[0], {}),                                       // 0 the base sky
      o(GFX[1], { texVelocityX: 0.01, texVelocityY: 0.02 }), // 1 a cloud layer: scrolls, not weather
      o(GFX[2], { properties: 0x4, texVelocityY: -2 }),      // 2 a weather sheet: scrolls but is weather (never a cloud layer)
    ],
    skyTime: [key(0), key(0.5)],
  };
}

function build() {
  const r = rig();
  const meshes = [addMesh(r, [PIPE_MESH_OPAQUE], { slotBase: 0 }), addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 10 }), addMesh(r, [PIPE_MESH_ALPHA], { slotBase: 20 })];
  const recs = meshes.map((m, k) => makeRec(GFX[k], [addChain(r, [m])]));
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    objectFor: (id: number) => recs[GFX.indexOf(id)] ?? null,
    arcEdgeFadeSurfaces: () => [], slotSurface: (slot: number) => ({ surfaceId: 0x08000000 + slot }),
    retainObject() { r.refs.retained++; }, releaseObject() { r.refs.released++; },
  } as unknown as ModelLib;
  const sky = new SkyPass(particleHostOf(r.a, lib), [group()]);
  const input: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 3.5, follow: false };
  const cam = new Float64Array([100, 50, 100]);
  r.a.beginFrame({ view: new Float64Array(16), proj: new Float32Array(16), cameraPos: cam, env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null }, degMul: 0, outputSrgb: true, frameNo: 1 });
  return { r, sky, input, cam };
}


describe('the cloud detail allocates nothing per frame', () => {
  it('SkyPass.draw(0) with the detail on a cloud layer: under the probe ceiling, with a positive control', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const d = t.sky.cloud;
    d.setNoise(8, new Uint8Array(8 * 8 * 4)); d.setState(0.5, 0.1, 0.2, 0, 1, 0); d.active = true;
    t.sky.draw(0); // uploads the noise
    expect(d.uploads).toBe(1);
    t.r.fake.setQuiet(true);
    const step = (): void => { t.sky.draw(0); };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyPass.draw with the cloud detail: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    t.r.fake.setQuiet(false);
  });

  it('SkyCloudAdopter.frame over an unchanged material: under the probe ceiling', () => {
    const mat = new THREE.MeshLambertMaterial({ map: new THREE.Texture() });
    const pivot = new THREE.Group(); pivot.userData.skyCloud = true; pivot.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    const root = new THREE.Group(); root.add(pivot);
    const u = cloudUniformsOf(mat);
    u.dwCloudOn.value = 1; u.dwCloudNoise.value = new THREE.DataTexture(new Uint8Array(8 * 8 * 4), 8, 8, THREE.RGBAFormat, THREE.UnsignedByteType); u.dwCloudSun.value = 0.5;
    const ad = new SkyCloudAdopter({ group: () => root });
    const target = { active: false, hasNoise: false, setNoise: () => { target.hasNoise = true; return true; }, setState: () => undefined };
    const step = (): void => { u.dwCloudDrift.value.x += 0.001; ad.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(ad.copies).toBe(1);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyCloudAdopter.frame: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
  });
});
