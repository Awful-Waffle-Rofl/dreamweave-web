/**
 * acgl2 cloud detail (M6), the port of DreamWeave's `clouds` Enhanced layer: what the sky pass hands the fragment stage, the noise texture's life, the host adopter that mirrors three's
 * state, the takeover rule and the knob. The pixels are pinned against three's real material by `npx tsx tools/acgl2-sky-clouds-gl-smoke.ts`.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Acgl2, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, SkyCloudDetail, SkyPass, particleHostOf, ModelLib, type SkyFrameInput } from '../packages/acgl2/src/index.js';
import {
  SKY_CLOUD_EROSION, SKY_CLOUD_EROSION_BIAS, SKY_CLOUD_NOISE_FREQ, SKY_CLOUD_SCATTER_GAIN, SKY_CLOUD_SCATTER_POWER, skyFragment, skyVertex,
} from '../packages/acgl2/src/shaders/sky.js';
import { CLOUD_EROSION, CLOUD_EROSION_BIAS, CLOUD_NOISE_FREQ, CLOUD_SCATTER_GAIN, CLOUD_SCATTER_POWER } from '../packages/renderer/src/dreamweave/gfx/clouds/shader.js';
import { cloudUniformsOf } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { SkyCloudAdopter, type SkyCloudTarget } from '../packages/renderer/src/dreamweave/acgl2/skyCloudAdopter.js';
import { skyDrawnByAcgl2 } from '../packages/renderer/src/dreamweave/acgl2/skySource.js';
import { acgl2SkyCloudsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.js';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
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

const noiseBytes = (size: number): Uint8Array => { const b = new Uint8Array(size * size * 4); for (let i = 0; i < b.length; i++) b[i] = i & 255; return b; };

/** u_skyCloud as it stood at each draw (the value set most recently before a drawElements), and u_skyCloudSun's last value. */
function cloudAtDraws(t: ReturnType<typeof build>, pass: 0 | 1): { x: number[]; vec: number[][]; sunSets: number[][] } {
  const from = t.r.fake.log.length;
  t.sky.draw(pass);
  const out = { x: [] as number[], vec: [] as number[][], sunSets: [] as number[][] };
  let cur: number[] = [0, 0, 0, 0];
  for (const c of t.r.fake.since(from)) {
    if (c.name === 'uniform4fv') {
      const name = (c.args[0] as { name: string }).name;
      if (name === 'u_skyCloud') cur = Array.from(c.args[1] as ArrayLike<number>);
      else if (name === 'u_skyCloudSun') out.sunSets.push(Array.from(c.args[1] as ArrayLike<number>));
    } else if (c.name === 'drawElements') { out.x.push(cur[0]); out.vec.push(cur); }
  }
  return out;
}

describe('the cloud detail constants and the fragment text', () => {
  it('the acgl2 copy of each constant equals three\'s clouds effect', () => {
    expect([SKY_CLOUD_NOISE_FREQ, SKY_CLOUD_EROSION, SKY_CLOUD_EROSION_BIAS, SKY_CLOUD_SCATTER_GAIN, SKY_CLOUD_SCATTER_POWER])
      .toEqual([CLOUD_NOISE_FREQ, CLOUD_EROSION, CLOUD_EROSION_BIAS, CLOUD_SCATTER_GAIN, CLOUD_SCATTER_POWER]);
  });

  it('the sky program carries the detail path in both stages and no backtick-free hazard: the vertex stage passes the camera-relative position, the fragment samples the noise and scatters', () => {
    const p = { partsPerRow: 64, surfacesPerRow: 64, linearTex: true } as unknown as Parameters<typeof skyFragment>[0];
    const fs = skyFragment(p), vs = skyVertex(p);
    expect(vs).toContain('out vec3 v_rel;');
    expect(fs).toContain('uniform sampler2D u_skyNoise;');
    expect(fs).toContain('textureGrad(');
    expect(fs).toContain(`v_uv * ${SKY_CLOUD_NOISE_FREQ}.0`);
    expect(fs).toContain(`pow(mu, ${SKY_CLOUD_SCATTER_POWER}.0)`);
  });
});

describe('SkyPass with the cloud detail', () => {
  it('a cloud layer draws with u_skyCloud on and the host\'s state; the base sky and the weather sheet draw with it zero', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    t.sky.cloud.setNoise(8, noiseBytes(8));
    t.sky.cloud.setState(0.75, 0.25, 0.5, 0.1, 0.9, 0.2);
    t.sky.cloud.active = true;
    const p0 = cloudAtDraws(t, 0);
    expect(p0.x).toEqual([0, 1, 0]);                        // the base sky, the cloud layer, then the weather sheet (it is a before-sky object here)
    expect(p0.vec[1][1]).toBeCloseTo(0.75);                // the sun strength
    expect(p0.vec[1][2]).toBeCloseTo(0.25); expect(p0.vec[1][3]).toBeCloseTo(0.5); // the drift
    expect(p0.sunSets).toHaveLength(1);
    expect(p0.sunSets[0][0]).toBeCloseTo(0.1); expect(p0.sunSets[0][1]).toBeCloseTo(0.9); expect(p0.sunSets[0][2]).toBeCloseTo(0.2);
  });

  it('inactive (the knob off, or no noise yet) every object draws plain: u_skyCloud zero and no noise upload', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    t.sky.cloud.setState(1, 0, 0, 0, 1, 0);
    expect(cloudAtDraws(t, 0).x.every((v) => v === 0)).toBe(true); // active false
    t.sky.cloud.active = true;                                      // active but no noise: plain, not a draw with a missing texture
    expect(cloudAtDraws(t, 0).x.every((v) => v === 0)).toBe(true);
    expect(t.sky.cloud.uploads).toBe(0);
  });

  it('the noise upload resets the unpack state first: three leaves FLIP_Y and PREMULTIPLY_ALPHA set per texture, and the noise must not land flipped (review F1 of #547)', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const g = t.r.fake.gl as unknown as { UNPACK_FLIP_Y_WEBGL: number; UNPACK_PREMULTIPLY_ALPHA_WEBGL: number; UNPACK_ALIGNMENT: number; pixelStorei(p: number, v: number | boolean): void };
    t.sky.draw(0);                       // one draw first: it drains the arena, texture and surface uploads, which reset the unpack state themselves
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true); g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); // what three's last texture upload leaves behind: dirtied AFTER that drain
    const d = t.sky.cloud;
    d.setNoise(8, noiseBytes(8)); d.active = true;
    const from = t.r.fake.log.length;
    t.sky.draw(0);
    const state = new Map<number, unknown>([[g.UNPACK_FLIP_Y_WEBGL, true], [g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true]]);
    let seen = false;
    for (const c of t.r.fake.since(from)) {
      if (c.name === 'pixelStorei') state.set(c.args[0] as number, c.args[1]);
      else if (c.name === 'texImage2D') { seen = true; expect(state.get(g.UNPACK_FLIP_Y_WEBGL)).toBe(false); expect(state.get(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL)).toBe(false) }
    }
    expect(seen).toBe(true);
  });

  it('a sky that never uses the detail sets neither u_skyCloud nor u_skyDome after its first draw, pass after pass, and a detail frame leaves the zero behind (review F4)', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const names = (from: number): string[] => t.r.fake.since(from).filter((c) => c.name === 'uniform4fv' || c.name === 'uniform1f').map((c) => (c.args[0] as { name: string }).name).filter((n) => n === 'u_skyCloud' || n === 'u_skyDome');
    t.sky.draw(0);                                    // the first draw of a SkyPass writes both once: the program is shared and its uniforms are unknown
    let from = t.r.fake.log.length;
    t.sky.draw(0); t.sky.draw(1); t.sky.draw(0);
    expect(names(from)).toEqual([]);
    const d = t.sky.cloud;
    d.setNoise(8, noiseBytes(8)); d.setState(1, 0, 0, 0, 1, 0); d.active = true;
    from = t.r.fake.log.length;
    t.sky.draw(0);
    expect(names(from)).toContain('u_skyCloud');      // a detail frame writes the state (and the weather sheet after the cloud layer writes the zero back)
    d.active = false;
    from = t.r.fake.log.length;
    t.sky.draw(0); t.sky.draw(0);
    expect(names(from)).toEqual([]);                  // nothing left set by the detail frame: quiet again
  });

  it('the noise uploads once per noise object, again after a replacement or a lost context, and is freed on dispose', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    const d = t.sky.cloud;
    expect(d.setNoise(8, new Uint8Array(3))).toBe(false);   // wrong byte length
    expect(d.hasNoise).toBe(false);
    d.setNoise(8, noiseBytes(8)); d.active = true;
    for (let i = 0; i < 3; i++) t.sky.draw(0);
    expect(d.uploads).toBe(1);
    d.setNoise(4, noiseBytes(4));
    t.sky.draw(0);
    expect(d.uploads).toBe(2);
    t.sky.contextLost();
    t.sky.draw(0);
    expect(d.uploads).toBe(3);
    t.sky.dispose();
    expect(d.active).toBe(false);
    expect(d.hasNoise).toBe(false);
  });
});

describe('SkyPass with the sky detail dome (the shader path; the host does not drive it yet)', () => {
  /** u_skyDome as it stood at each draw. */
  function domeAtDraws(t: ReturnType<typeof build>): number[] {
    const from = t.r.fake.log.length;
    t.sky.draw(0);
    const out: number[] = [];
    let cur = 0;
    for (const c of t.r.fake.since(from)) {
      if (c.name === 'uniform1f' && (c.args[0] as { name: string }).name === 'u_skyDome') cur = c.args[1] as number;
      else if (c.name === 'drawElements') out.push(cur);
    }
    return out;
  }
  it('only the base sky box draws with the dome detail, and only while the flag is set', () => {
    const t = build();
    t.sky.update(t.input, t.cam);
    expect(domeAtDraws(t)).toEqual([0, 0, 0]);          // off: nothing draws with it
    t.sky.dome.active = true;
    expect(domeAtDraws(t)).toEqual([1, 0, 0]);          // the base sky (object 0) only: not the cloud layer, not the weather sheet
    t.sky.dome.active = false;
    expect(domeAtDraws(t)).toEqual([0, 0, 0]);
  });
});

describe('SkyCloudAdopter mirrors three\'s cloud state', () => {
  function world() {
    const noise = new THREE.DataTexture(noiseBytes(8), 8, 8, THREE.RGBAFormat, THREE.UnsignedByteType);
    const mat = new THREE.MeshLambertMaterial({ map: new THREE.Texture() });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    const pivot = new THREE.Group(); pivot.userData.skyCloud = true; pivot.add(mesh);
    const root = new THREE.Group(); root.add(pivot);
    const u = cloudUniformsOf(mat);
    const setOn = (on: number): void => { u.dwCloudOn.value = on; u.dwCloudNoise.value = on ? noise : null; u.dwCloudDrift.value.set(0.25, 0.5); u.dwCloudSunDir.value.set(0.1, 0.9, 0.2); u.dwCloudSun.value = 0.75; };
    return { root, u, setOn, noise };
  }
  function target(): SkyCloudTarget & { calls: string[]; state: number[]; noiseSize: number } {
    const t = { calls: [] as string[], state: [] as number[], noiseSize: 0, active: false, hasNoise: false,
      setNoise(size: number, rgba: ArrayLike<number>) { if (rgba.length !== size * size * 4) return false; t.calls.push('noise'); t.noiseSize = size; t.hasNoise = true; return true; },
      setState(...a: number[]) { t.state = a; } };
    return t;
  }

  it('is off while no cloud material is on (the effect off, a sealed interior or the fog override: retail sampling), taken while one is', () => {
    const w = world(); const ad = new SkyCloudAdopter({ group: () => w.root }); const t = target();
    w.setOn(0);
    expect(ad.frame(t)).toBe('off'); expect(t.active).toBe(false);
    w.setOn(1);
    expect(ad.frame(t)).toBe('taken'); expect(t.active).toBe(true);
    expect(t.state).toEqual([0.75, 0.25, 0.5, expect.closeTo(0.1, 5), expect.closeTo(0.9, 5), expect.closeTo(0.2, 5)]);
    w.setOn(0);
    expect(ad.frame(t)).toBe('off'); expect(t.active).toBe(false);
  });

  it('copies the noise once per noise object and target, not per frame', () => {
    const w = world(); const ad = new SkyCloudAdopter({ group: () => w.root }); const t = target();
    w.setOn(1);
    for (let i = 0; i < 5; i++) ad.frame(t);
    expect(t.calls).toEqual(['noise']); expect(t.noiseSize).toBe(8);
    const t2 = target();
    ad.frame(t2);
    expect(t2.calls).toEqual(['noise']);
    w.u.dwCloudNoise.value = new THREE.DataTexture(noiseBytes(8), 8, 8, THREE.RGBAFormat, THREE.UnsignedByteType); // the effect rebuilt its noise
    ad.frame(t2);
    expect(t2.calls).toEqual(['noise', 'noise']);
  });

  it('refuses (the caller hands the whole sky back) when a material is on but its noise cannot be mirrored; a null target or group releases', () => {
    const w = world(); const ad = new SkyCloudAdopter({ group: () => w.root }); const t = target();
    w.setOn(1);
    w.u.dwCloudNoise.value = null;
    expect(ad.frame(t)).toBe('refused'); expect(t.active).toBe(false);
    w.setOn(1);
    w.u.dwCloudNoise.value = new THREE.DataTexture(new Uint8Array(4), 8, 8, THREE.RGBAFormat, THREE.UnsignedByteType); // bytes that do not fit 8 x 8 x 4
    expect(ad.frame(t)).toBe('refused');
    w.setOn(1);
    expect(ad.frame(t)).toBe('taken');
    expect(ad.frame(null)).toBe('off'); expect(t.active).toBe(false);
    expect(new SkyCloudAdopter({ group: () => null }).frame(t)).toBe('off');
  });
});

describe('the takeover rule and the knob', () => {
  const E = (sky: boolean, clouds: boolean, skydetail: boolean) => ({ sky, clouds, skydetail });
  it('a layer that is on keeps the sky on three unless acgl2 draws that layer; layers that are off never matter', () => {
    expect(skyDrawnByAcgl2(null)).toBe(true);
    expect(skyDrawnByAcgl2(E(false, false, false))).toBe(true);             // Classic
    expect(skyDrawnByAcgl2(E(true, true, true))).toBe(false);               // High, nothing ported
    expect(skyDrawnByAcgl2(E(true, true, true), { sky: false, clouds: true, skydetail: false })).toBe(false); // clouds alone is not enough at High
    expect(skyDrawnByAcgl2(E(false, true, false), { sky: false, clouds: true, skydetail: false })).toBe(true); // only the clouds layer on, and ported
    expect(skyDrawnByAcgl2(E(false, true, false), { sky: false, clouds: false, skydetail: false })).toBe(false);
    expect(skyDrawnByAcgl2(E(true, true, true), { sky: true, clouds: true, skydetail: true })).toBe(true);
  });

  it('?acgl2skyclouds=0 (also off, false, no) turns the port off; the default is on', () => {
    expect(acgl2SkyCloudsFromSearch('')).toBe(true);
    for (const v of ['1', 'on', 'TRUE', 'yes', '']) expect(acgl2SkyCloudsFromSearch(`?acgl2skyclouds=${v}`)).toBe(true);
    for (const v of ['0', 'off', 'False', 'no']) expect(acgl2SkyCloudsFromSearch(`?acgl2skyclouds=${v}`)).toBe(false);
  });

  it('SkyCloudDetail and the core are exported from the package root', () => {
    expect(typeof SkyCloudDetail).toBe('function');
    expect(typeof Acgl2).toBe('function');
  });
});
