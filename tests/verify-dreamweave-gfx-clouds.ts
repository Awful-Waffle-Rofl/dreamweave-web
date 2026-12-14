/**
 * Enhanced Graphics cloud detail (effect `clouds`, dreamweave/gfx/clouds): the noise bytes, the erosion's fixed points (the shader's formula over acgl2's constants), and the feature's
 * lifecycle: it writes the three-free `skyClouds` record each frame and never touches a material. Every assertion calls the shipped functions (no source text is read).
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { createSkyLightsRecord, setSunDir } from '../packages/world-geom/src/records/skyLight.js';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, GFX_FEATURES, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  CLOUD_NOISE_DRIFT, CLOUDS_DEBUG_INFO, CLOUDS_HOOK_ID, cloudMaterials, createCloudsInstaller, installClouds, type CloudsFeature,
} from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { buildCloudNoise, cloudNoiseAt, CLOUD_NOISE_SIZE } from '../packages/renderer/src/dreamweave/gfx/clouds/noise.js';
import { SKY_CLOUD_EROSION, SKY_CLOUD_EROSION_BIAS, SKY_CLOUD_NOISE_FREQ } from '../packages/acgl2/src/shaders/sky.js';
import { createSkyCloudsRecord, type SkyCloudsRecord } from '@ac/world-geom/records/skyClouds.js';
import { CLOUDS_TABLE, HOLTBURG_NOON_CLOUDS } from '../tools/lib/gfx-ab-expect/clouds.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { existsSync } from 'node:fs';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

/** The shader's erosion (packages/acgl2/src/shaders/sky.ts) over acgl2's constants; the fixed points and coverage neutrality are what the tests pin. */
function erodeAlpha(a: number, n: number): number {
  const e = a - SKY_CLOUD_EROSION * a * (1 - a) * (2 * n - SKY_CLOUD_EROSION_BIAS);
  return Math.min(1, Math.max(0, e));
}

/** The cubic B-spline weights the shader uses (they sum to 1 for every f in [0, 1]). */
function bsplineWeights(f: number): [number, number, number, number] {
  const f2 = f * f, f3 = f2 * f;
  return [(-f3 + 3 * f2 - 3 * f + 1) / 6, (3 * f3 - 6 * f2 + 4) / 6, (-3 * f3 + 3 * f2 + 3 * f + 1) / 6, f3 / 6];
}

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

/** A retail-lit sky material over a cloned 256 x 256 map, as SkyboxRenderer builds a cloud layer's. */
function skyMaterial(opts: { fog?: boolean; anisotropy?: number } = {}): THREE.MeshLambertMaterial & { map: THREE.DataTexture } {
  const map = new THREE.DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
  map.anisotropy = opts.anisotropy ?? 1;
  const m = applyRetailLighting(new THREE.MeshLambertMaterial({ map, fog: opts.fog ?? false, transparent: false }), 'sky');
  return m as THREE.MeshLambertMaterial & { map: THREE.DataTexture };
}

function pivotWith(mat: THREE.Material, cloud: boolean): THREE.Group {
  const pivot = new THREE.Group();
  pivot.userData.skyCloud = cloud;
  const inner = new THREE.Group();
  inner.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
  pivot.add(inner);
  return pivot;
}

interface Rig {
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  group: THREE.Group;
  cloud: ReturnType<typeof skyMaterial>;
  other: ReturnType<typeof skyMaterial>;
  env: GfxWorldEnv & { sealed: boolean; cloudT: number };
  camera: THREE.Camera;
  debug: GfxDebugTools;
  record: SkyCloudsRecord;
  feature: () => CloudsFeature;
  frame(): void;
}

function rig(preset: GfxPreset = 'classic', opts: { fog?: boolean } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost & { scene: THREE.Scene };
  const ctrl = fakeController(preset);
  const cloud = skyMaterial({ fog: opts.fog });
  const other = skyMaterial();
  const group = new THREE.Group();
  group.add(pivotWith(other, false), pivotWith(cloud, true));
  const sun = createSkyLightsRecord();
  setSunDir(sun, 0, 200, 50);
  const env = { ...NULL_ENV, sealed: false, cloudT: 0, skyObjects: () => group, sealedInterior: () => env.sealed, sun: () => sun, cloudTime: () => env.cloudT } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: CloudsFeature | null = null;
  const record = createSkyCloudsRecord();
  const installer = createCloudsInstaller((f) => { feature = f; }, record);
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    pipeline: {
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as WorldCanvas;
  return {
    ctrl, inst, group, cloud, other, env, camera: host.camera, record,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    feature: () => feature!,
    frame: () => {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: 1 };
      hook!.before!(ctx);
    },
  };
}

/** Everything about a material and its map that a patching effect would touch (the cloud feature touches none of it any more). */
function snapshot(m: THREE.MeshLambertMaterial & { map: THREE.Texture }) {
  return {
    onBeforeCompile: m.onBeforeCompile, ownCompile: Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile'),
    customProgramCacheKey: m.customProgramCacheKey, ownKey: Object.prototype.hasOwnProperty.call(m, 'customProgramCacheKey'),
    map: m.map, anisotropy: m.map.anisotropy, version: m.map.version, opacity: m.opacity,
  };
}

// ---------------------------------------------------------------- noise and math

describe('clouds: the noise', () => {
  it('is deterministic: two builds are byte-identical', () => {
    const a = buildCloudNoise();
    const b = buildCloudNoise();
    expect(a.length).toBe(CLOUD_NOISE_SIZE * CLOUD_NOISE_SIZE * 4);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('tiles: the value one period past an edge is the value at the edge', () => {
    for (const y of [0, 17, 64, 127]) {
      expect(cloudNoiseAt(CLOUD_NOISE_SIZE, y)).toBeCloseTo(cloudNoiseAt(0, y), 12);
      expect(cloudNoiseAt(y, CLOUD_NOISE_SIZE)).toBeCloseTo(cloudNoiseAt(y, 0), 12);
    }
  });

  it('spans most of 0..255 (the erosion sees thin and thick noise)', () => {
    const a = buildCloudNoise();
    let lo = 255, hi = 0;
    for (let i = 0; i < a.length; i += 4) { lo = Math.min(lo, a[i]); hi = Math.max(hi, a[i]); }
    expect(lo).toBeLessThan(40);
    expect(hi).toBeGreaterThan(215);
  });
});

describe('clouds: erosion and sampling math', () => {
  it('leaves alpha 0 (clear sky) and alpha 1 (dense cloud) exactly unchanged for every noise value', () => {
    for (let n = 0; n <= 1.0001; n += 0.05) {
      expect(erodeAlpha(0, n)).toBe(0);
      expect(erodeAlpha(1, n)).toBe(1);
    }
  });

  it('changes the partial band, thinning it where the noise is high', () => {
    expect(erodeAlpha(0.5, 1)).toBeLessThan(0.5);
    expect(erodeAlpha(0.5, 0)).toBeGreaterThan(0.5);
    for (let a = 0; a <= 1; a += 0.1) for (let n = 0; n <= 1; n += 0.1) {
      const e = erodeAlpha(a, n);
      expect(e).toBeGreaterThanOrEqual(0);
      expect(e).toBeLessThanOrEqual(1);
    }
  });

  it('over the shipped noise the erosion is coverage-neutral: the mean alpha of the partial band stays retail', () => {
    const noise = buildCloudNoise();
    for (const a of [0.25, 0.5, 0.75]) {
      let sum = 0, n = 0;
      for (let i = 0; i < noise.length; i += 4) { sum += erodeAlpha(a, noise[i] / 255); n++; }
      expect(Math.abs(sum / n - a)).toBeLessThan(0.01);
    }
  });

  it('the B-spline weights sum to 1 and are non-negative (a smoothing filter: no ringing)', () => {
    for (let f = 0; f <= 1; f += 0.125) {
      const w = bsplineWeights(f);
      expect(w.reduce((s, x) => s + x, 0)).toBeCloseTo(1, 12);
      for (const x of w) expect(x).toBeGreaterThanOrEqual(0);
    }
  });
});

// ---------------------------------------------------------------- the feature

describe('clouds: wiring', () => {
  it('clouds is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.clouds).toBe(false);
    expect(presetEffects('classic').clouds).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).clouds).toBe(true);
  });

  it('is a default feature and registers one hook and the clouds report, and no material probe switch (the patch is gone)', () => {
    expect(GFX_FEATURES).toContain(installClouds);
    const r = rig('low');
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', CLOUDS_HOOK_ID]);
      expect(Object.keys(r.debug.info())).toContain(CLOUDS_DEBUG_INFO);
      expect(r.debug.set('cloudsProbe', true)).toBe(false);
    } finally { r.inst.uninstall(); }
  });

  it('cloudMaterials finds only the tagged cloud layers', () => {
    const r = rig();
    expect(cloudMaterials(r.group)).toEqual([r.cloud]);
    expect(cloudMaterials(null)).toEqual([]);
  });
});

describe('clouds: the skyClouds record', () => {
  it('Classic writes nothing; Low writes the record (on, the noise bytes once) and no material is touched', () => {
    const r = rig('classic');
    const cloudBefore = snapshot(r.cloud), otherBefore = snapshot(r.other);
    r.frame();
    expect(r.record.on).toBe(false);
    expect(r.record.noise).toBeNull();
    r.ctrl.setPreset('low');
    r.frame();
    expect(r.record.on).toBe(true);
    expect(r.record.noiseSize).toBe(CLOUD_NOISE_SIZE);
    expect(Buffer.from(r.record.noise!).equals(Buffer.from(buildCloudNoise()))).toBe(true);
    expect(r.record.noiseVersion).toBe(1);
    r.frame(); r.frame();
    expect(r.record.noiseVersion).toBe(1); // built once, not per frame
    expect(snapshot(r.cloud)).toEqual(cloudBefore);
    expect(snapshot(r.other)).toEqual(otherBefore);
    r.inst.uninstall();
  });

  it('an override turning clouds off clears the record (the noise stays built), turning it back on writes it again', () => {
    const r = rig('high');
    r.frame();
    expect(r.record.on).toBe(true);
    r.ctrl.setEffects({ clouds: false });
    expect(r.record.on).toBe(false);
    r.frame();
    expect(r.record.on).toBe(false);
    expect(r.record.strength).toBe(0);
    r.ctrl.setEffects({ clouds: true });
    r.frame();
    expect(r.record.on).toBe(true);
    expect(r.record.noiseVersion).toBe(1);
    r.inst.uninstall();
  });

  it('follows a day-group rebuild: a new cloud material keeps it on, a sky with no cloud layer turns it off', () => {
    const r = rig('low');
    r.frame();
    expect(r.record.on).toBe(true);
    r.group.clear();
    r.group.add(pivotWith(skyMaterial(), true));
    r.frame();
    expect(r.record.on).toBe(true);
    r.group.clear();
    r.group.add(pivotWith(skyMaterial(), false));
    r.frame();
    expect(r.record.on).toBe(false);
    r.inst.uninstall();
  });

  it('stands down (retail sampling) in a sealed interior and under the server fog override', () => {
    const r = rig('low');
    r.frame();
    expect(r.record.on).toBe(true);
    r.env.sealed = true;
    r.frame();
    expect(r.record.on).toBe(false);
    r.env.sealed = false;
    r.cloud.fog = true;
    r.frame();
    expect(r.record.on).toBe(false);
    r.cloud.fog = false;
    r.frame();
    expect(r.record.on).toBe(true);
    r.inst.uninstall();
  });

  it('the noise drift follows the sky\'s cloud clock, not the wall clock (freezeTimeOfDay pins it)', () => {
    const r = rig('low');
    const spy = vi.spyOn(performance, 'now');
    const dateSpy = vi.spyOn(Date, 'now');
    try {
      r.env.cloudT = 40;
      spy.mockReturnValue(1000); dateSpy.mockReturnValue(1_000_000);
      r.frame();
      const a = Array.from(r.record.drift);
      spy.mockReturnValue(987654); dateSpy.mockReturnValue(2_000_000_000);
      r.frame();
      expect(Array.from(r.record.drift)).toEqual(a);
      expect(a[0]).toBeCloseTo((40 * CLOUD_NOISE_DRIFT[0]) % 1, 12);
      expect(a[1]).toBeCloseTo((40 * CLOUD_NOISE_DRIFT[1]) % 1, 12);
      r.env.cloudT = 41;
      r.frame();
      expect(r.record.drift[0]).not.toBeCloseTo(a[0], 6);
    } finally { spy.mockRestore(); dateSpy.mockRestore(); r.inst.uninstall(); }
  });

  it('the sun is a WORLD direction (the camera does not change it) and its strength fades out below the horizon', () => {
    const r = rig('low');
    r.frame();
    const sun = r.env.sun()!;
    const world = new THREE.Vector3(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]);
    expect(r.record.strength).toBe(1);
    expect(new THREE.Vector3().fromArray(Array.from(r.record.sunDir)).distanceTo(world)).toBeLessThan(1e-9);
    r.camera.position.set(40, 7, -90);
    r.camera.rotation.set(0.4, 2.1, 0.2);
    r.frame();
    expect(new THREE.Vector3().fromArray(Array.from(r.record.sunDir)).distanceTo(world)).toBeLessThan(1e-9);
    setSunDir(sun, 0, -50, 200);
    r.frame();
    expect(r.record.strength).toBe(0);
    r.inst.uninstall();
  });

  it('the acgl2 shader keeps the cloud detail constants this record is read against (golden values from the three.js effect it replaced)', () => {
    expect([SKY_CLOUD_NOISE_FREQ, SKY_CLOUD_EROSION, SKY_CLOUD_EROSION_BIAS, CLOUD_NOISE_DRIFT[0], CLOUD_NOISE_DRIFT[1], CLOUD_NOISE_SIZE]).toEqual([8, 0.8, 0.97, 0.011, 0.007, 128]);
  });
});

describe('clouds: gfx-ab rows', () => {
  it('the clouds table is the base rows plus the cloud rows (the three-patch probe row is gone)', () => {
    expect(EXPECT_TABLES.clouds.map((t) => t.id)).toEqual(['base', 'clouds']);
    expect(CLOUDS_TABLE.rows.some((x) => String(x.b) === 'fx:clouds-probe' || String(x.a) === 'fx:clouds-probe')).toBe(false);
    expect(CLOUDS_TABLE.rows.find((x) => x.scene === 'dungeon' && x.b === 'fx:clouds')?.expect).toBe('identical');
    expect(HOLTBURG_NOON_CLOUDS.name).toBe('holtburg-noon-clouds');
  });
});

// ------------------------------------------------- cover on the real cloud maps (owner report 2026-12-02, "very dense")

const PORTAL_DAT = DAT_PATHS.portal;

/**
 * Cover statistics of one cloud map, sampled 4 x 4 per texel over the whole tile: retail's bilinear read against the effect's
 * read (cubic B-spline, then erosion by the shipped noise at CLOUD_NOISE_FREQ x the uv), both computed with the shipped functions.
 */
function coverStats(img: { width: number; height: number; data: Uint8Array }) {
  const W = img.width, H = img.height, N = CLOUD_NOISE_SIZE, noise = buildCloudNoise(), CLOUD_NOISE_FREQ = SKY_CLOUD_NOISE_FREQ;
  const A = (x: number, y: number) => img.data[((((y % H) + H) % H) * W + (((x % W) + W) % W)) * 4 + 3] / 255;
  const nz = (u: number, v: number) => { // bilinear, repeat, as the GPU samples the noise texture
    const x = ((u * N - 0.5) % N + N) % N, y = ((v * N - 0.5) % N + N) % N, x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const s = (i: number, j: number) => noise[((j % N) * N + (i % N)) * 4] / 255;
    return (s(x0, y0) * (1 - fx) + s(x0 + 1, y0) * fx) * (1 - fy) + (s(x0, y0 + 1) * (1 - fx) + s(x0 + 1, y0 + 1) * fx) * fy;
  };
  const S = 4;
  const r = { retail: { mean: 0, cover: 0, clear: 0 }, clouds: { mean: 0, cover: 0, clear: 0 } };
  let n = 0;
  for (let y = 0; y < H * S; y++) for (let x = 0; x < W * S; x++) {
    const u = (x + 0.5) / S - 0.5, v = (y + 0.5) / S - 0.5, ix = Math.floor(u), iy = Math.floor(v), fx = u - ix, fy = v - iy;
    const a0 = (A(ix, iy) * (1 - fx) + A(ix + 1, iy) * fx) * (1 - fy) + (A(ix, iy + 1) * (1 - fx) + A(ix + 1, iy + 1) * fx) * fy;
    const wx = bsplineWeights(fx), wy = bsplineWeights(fy);
    let a1 = 0;
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) a1 += wx[i] * wy[j] * A(ix - 1 + i, iy - 1 + j);
    a1 = erodeAlpha(a1, nz(((x + 0.5) / S / W) * CLOUD_NOISE_FREQ, ((y + 0.5) / S / H) * CLOUD_NOISE_FREQ));
    for (const [k, a] of [['retail', a0], ['clouds', a1]] as const) { r[k].mean += a; r[k].cover += a > 0.5 ? 1 : 0; r[k].clear += a < 0.1 ? 1 : 0; }
    n++;
  }
  for (const k of ['retail', 'clouds'] as const) { r[k].mean /= n; r[k].cover *= 100 / n; r[k].clear *= 100 / n; }
  return r;
}

describe.skipIf(!existsSync(PORTAL_DAT))('clouds: cover on every EoL day group\'s cloud maps stays retail (DAT)', () => {
  it('mean alpha within 0.005, dense share (alpha > 0.5) and clear share (alpha < 0.1) within 2 points, per cloud map', () => {
    const db = openDat(PORTAL_DAT);
    const region = new RegionDesc(new DatReader(db.getFileData(0x13000000)!));
    const tm = new TextureManager(db);
    const maps = new Map<number, { width: number; height: number; data: Uint8Array }>();
    for (const g of region.skyInfo!.dayGroups) {
      for (const o of g.skyObjects) {
        if ((!o.texVelocityX && !o.texVelocityY) || (o.properties & 4) !== 0) continue; // a cloud layer: scrolls, not weather
        const gfx = new GfxObj(new DatReader(db.getFileData(o.defaultGFXObjectId)!));
        for (const sid of gfx.surfaces) {
          const surf = Surface.read(new DatReader(db.getFileData(sid)!));
          if (!surf.origTextureId || maps.has(surf.origTextureId)) continue;
          maps.set(surf.origTextureId, tm.getRGBA(surf.origTextureId, surf.origPaletteId || undefined, (surf.type & 4) !== 0)!);
        }
      }
    }
    // the EoL portal.dat's cloud layers use six maps (Sunny, Clear, Cloudy and Rainy groups)
    expect(maps.size).toBe(6);
    for (const [id, img] of maps) {
      const s = coverStats(img);
      const got = { id: id.toString(16), mean: Math.abs(s.clouds.mean - s.retail.mean) < 0.005, cover: Math.abs(s.clouds.cover - s.retail.cover) < 2, clear: Math.abs(s.clouds.clear - s.retail.clear) < 2 };
      expect(got).toEqual({ id: id.toString(16), mean: true, cover: true, clear: true });
    }
  });
});
