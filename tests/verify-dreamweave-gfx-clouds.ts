/**
 * Enhanced Graphics cloud detail (effect `clouds`, dreamweave/gfx/clouds): the noise, the erosion's fixed points,
 * the fragment patch, and the feature's lifecycle on real retail sky materials (patched only while on, restored
 * exactly when off). Every assertion calls the shipped functions (no source text is read).
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, GFX_FEATURES, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  CLOUD_NOISE_DRIFT, CLOUDS_CACHE_KEY, CLOUDS_DEBUG_INFO, CLOUDS_DEBUG_PROBE, CLOUDS_HOOK_ID, cloudMaterials, cloudUniformsOf, createCloudsInstaller, installClouds, type CloudsFeature,
} from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { buildCloudNoise, cloudNoiseAt, CLOUD_NOISE_SIZE, createCloudNoiseTexture } from '../packages/renderer/src/dreamweave/gfx/clouds/noise.js';
import { bsplineWeights, CLOUD_NOISE_FREQ, CLOUD_PATCH_MARK, erodeAlpha, patchCloudFragment } from '../packages/renderer/src/dreamweave/gfx/clouds/shader.js';
import { CLOUDS_PROBE_MIN_PCT, CLOUDS_TABLE, HOLTBURG_NOON_CLOUDS } from '../tools/lib/gfx-ab-expect/clouds.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { variantSpec } from '../tools/lib/gfx-ab-lib.ts';
import { existsSync } from 'node:fs';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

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

/** Compile a material's sources the way three.js hands them to onBeforeCompile. */
function compile(m: THREE.Material) {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

/**
 * three.js's per-material program cache (WebGLRenderer getProgram, three.module.js ~18260-18290): one program per
 * cache key; onBeforeCompile runs and the uniform set is installed only on a MISS, so the set in use is the last
 * miss's; the material's `dispose` event forgets all of it. Returns a draw(m) giving the uniform set in use.
 */
function programSim(): (m: THREE.Material) => Record<string, THREE.IUniform> {
  const state = new WeakMap<THREE.Material, { programs: Set<string>; active: Record<string, THREE.IUniform> | null }>();
  return (m) => {
    let st = state.get(m);
    if (!st) {
      st = { programs: new Set(), active: null };
      state.set(m, st);
      const onDispose = (): void => { m.removeEventListener('dispose', onDispose); state.delete(m); };
      m.addEventListener('dispose', onDispose);
    }
    const key = m.customProgramCacheKey();
    if (!st.programs.has(key)) { st.active = compile(m).uniforms; st.programs.add(key); }
    return st.active!;
  };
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
  const sun = new THREE.DirectionalLight();
  sun.position.set(0, 200, 50);
  const env = { ...NULL_ENV, sealed: false, cloudT: 0, skyObjects: () => group, sealedInterior: () => env.sealed, sun: () => sun, cloudTime: () => env.cloudT } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: CloudsFeature | null = null;
  const installer = createCloudsInstaller((f) => { feature = f; });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    pipeline: {
      addPass: (p) => rt.pipeline.addPass(p),
      addCompositeStage: (s) => rt.pipeline.addCompositeStage(s),
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as THREE.WebGLRenderer;
  return {
    ctrl, inst, group, cloud, other, env, camera: host.camera,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    feature: () => feature!,
    frame: () => {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: 1 };
      hook!.before!(ctx);
    },
  };
}

/** Everything about a material and its map that the effect may touch. */
function snapshot(m: THREE.MeshLambertMaterial & { map: THREE.Texture }) {
  return {
    onBeforeCompile: m.onBeforeCompile,
    ownCompile: Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile'),
    customProgramCacheKey: m.customProgramCacheKey,
    ownKey: Object.prototype.hasOwnProperty.call(m, 'customProgramCacheKey'),
    key: m.customProgramCacheKey(),
    map: m.map,
    anisotropy: m.map.anisotropy,
    fragment: compile(m).fragmentShader,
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

  it('the texture is repeat-wrapped data (no colour-space conversion)', () => {
    const t = createCloudNoiseTexture();
    expect([t.wrapS, t.wrapT, t.colorSpace]).toEqual([THREE.RepeatWrapping, THREE.RepeatWrapping, THREE.NoColorSpace]);
    t.dispose();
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

describe('clouds: the fragment patch', () => {
  it('patches the retail sky program (after RetailLighting and the sampler bias), keeping the retail line for dwCloudOn 0', () => {
    const fs = compile(skyMaterial()).fragmentShader;
    const p = patchCloudFragment(fs);
    expect(p).toContain(CLOUD_PATCH_MARK);
    expect(p).toContain('dwCloudBicubic( map, vMapUv )');
    expect(p).toContain('sampledDiffuseColor = texture2D( map, vMapUv, acMipBias );');
    expect(p).toContain('exp2( acMipBias )');
    expect(p.indexOf(CLOUD_PATCH_MARK)).toBeLessThan(p.indexOf('void main() {'));
    expect(patchCloudFragment(p)).toBe(p); // idempotent
  });

  it('throws when an anchor is missing (a three.js upgrade must not silently draw retail)', () => {
    expect(() => patchCloudFragment('void main() { gl_FragColor = vec4(1.0); }')).toThrow(/anchor/);
  });
});

// ---------------------------------------------------------------- the feature

describe('clouds: wiring', () => {
  it('clouds is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.clouds).toBe(false);
    expect(presetEffects('classic').clouds).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).clouds).toBe(true);
  });

  it('is a default feature and registers one hook, the probe switch and the clouds report', () => {
    expect(GFX_FEATURES).toContain(installClouds);
    const r = rig('low');
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', CLOUDS_HOOK_ID]);
      expect(Object.keys(r.debug.info())).toContain(CLOUDS_DEBUG_INFO);
      expect(r.debug.set(CLOUDS_DEBUG_PROBE, true)).toBe(true);
      expect(r.debug.set(CLOUDS_DEBUG_PROBE, false)).toBe(true);
    } finally { r.inst.uninstall(); }
  });

  it('cloudMaterials finds only the tagged cloud layers', () => {
    const r = rig();
    expect(cloudMaterials(r.group)).toEqual([r.cloud]);
    expect(cloudMaterials(null)).toEqual([]);
  });
});

describe('clouds: lifecycle', () => {
  it('patches the cloud layer (and only it) while on, and Classic restores the exact original state', () => {
    const r = rig('classic');
    const cloudBefore = snapshot(r.cloud);
    const otherBefore = snapshot(r.other);
    r.ctrl.setPreset('low');
    r.frame();
    // What the GPU gets while on: a patched program, its own cache key, the uniforms bound, max anisotropy.
    expect(r.feature().patched).toEqual([r.cloud]);
    expect(r.cloud.customProgramCacheKey()).toBe(cloudBefore.key + CLOUDS_CACHE_KEY);
    const on = compile(r.cloud);
    expect(on.fragmentShader).toContain(CLOUD_PATCH_MARK);
    expect(on.uniforms.dwCloudOn.value).toBe(1);
    expect(on.uniforms.dwCloudNoise.value).toBeInstanceOf(THREE.DataTexture);
    expect(on.uniforms.dwCloudTexel.value.toArray()).toEqual([1 / 256, 1 / 256, 256, 256]);
    expect(on.uniforms.acMipBias).toBeDefined(); // the retail patch still ran first
    expect(r.cloud.map.anisotropy).toBe(16);
    expect(snapshot(r.other)).toEqual(otherBefore); // the non-cloud sky material is untouched
    // Back to Classic: exactly as before.
    r.ctrl.setPreset('classic');
    expect(snapshot(r.cloud)).toEqual(cloudBefore);
    expect(r.feature().patched).toEqual([]);
    r.inst.uninstall();
  });

  it('an override turning clouds off restores too, and turning it back on patches again', () => {
    const r = rig('high');
    const before = snapshot(r.cloud);
    r.frame();
    expect(r.cloud.customProgramCacheKey()).toBe(before.key + CLOUDS_CACHE_KEY);
    r.ctrl.setEffects({ clouds: false });
    expect(snapshot(r.cloud)).toEqual(before);
    r.frame(); // off: nothing is patched
    expect(snapshot(r.cloud)).toEqual(before);
    r.ctrl.setEffects({ clouds: true });
    r.frame();
    expect(r.cloud.customProgramCacheKey()).toBe(before.key + CLOUDS_CACHE_KEY);
    r.inst.uninstall();
    expect(snapshot(r.cloud)).toEqual(before);
  });

  it('survives a day-group rebuild: a new cloud material is patched, the old one restored and forgotten', () => {
    const r = rig('low');
    r.frame();
    const old = r.cloud;
    const oldKeyFn = (() => { const m = skyMaterial(); return m.customProgramCacheKey(); })();
    const fresh = skyMaterial();
    const freshBefore = snapshot(fresh);
    r.group.clear();
    r.group.add(pivotWith(fresh, true));
    r.frame();
    expect(r.feature().patched).toEqual([fresh]);
    expect(fresh.customProgramCacheKey()).toBe(freshBefore.key + CLOUDS_CACHE_KEY);
    expect(old.customProgramCacheKey()).toBe(oldKeyFn); // restored
    r.ctrl.setPreset('classic');
    expect(snapshot(fresh)).toEqual(freshBefore);
    r.inst.uninstall();
  });

  it('stands down (retail sampling, no recompile) in a sealed interior and under the server fog override', () => {
    const r = rig('low');
    r.frame();
    const u = compile(r.cloud).uniforms;
    expect(u.dwCloudOn.value).toBe(1);
    r.env.sealed = true;
    r.frame();
    expect(u.dwCloudOn.value).toBe(0);
    r.env.sealed = false;
    r.cloud.fog = true;
    r.frame();
    expect(u.dwCloudOn.value).toBe(0);
    r.cloud.fog = false;
    r.frame();
    expect(u.dwCloudOn.value).toBe(1);
    r.inst.uninstall();
  });

  it('first compile patched -> Classic -> on again: the program in use carries the cloud uniforms, and the stand-down drives them', () => {
    // three.js installs a program's uniform set only on a program-cache MISS (per material); a HIT keeps the last
    // miss's set. Patched (miss) -> retail (miss) -> patched would be a HIT with the RETAIL set unless the restore
    // drops the material's programs (programs.ts forgetPrograms).
    const draw = programSim();
    const r = rig('low');
    r.frame();
    expect(draw(r.cloud).dwCloudOn).toBe(cloudUniformsOf(r.cloud).dwCloudOn); // miss 1: patched
    r.ctrl.setPreset('classic');
    expect(draw(r.cloud).dwCloudOn).toBeUndefined(); // miss 2: retail
    r.ctrl.setPreset('low');
    r.frame();
    const active = draw(r.cloud);
    expect(active.dwCloudOn).toBe(cloudUniformsOf(r.cloud).dwCloudOn);
    expect(active.dwCloudNoise).toBe(cloudUniformsOf(r.cloud).dwCloudNoise);
    r.env.sealed = true;
    r.frame();
    expect(active.dwCloudOn.value).toBe(0);
    r.env.sealed = false;
    r.frame();
    expect(active.dwCloudOn.value).toBe(1);
    r.debug.set(CLOUDS_DEBUG_PROBE, true);
    expect(active.dwCloudProbe.value).toBe(1);
    r.debug.set(CLOUDS_DEBUG_PROBE, false);
    r.inst.uninstall();
  });

  it('the noise drift follows the sky\'s cloud clock, not the wall clock (freezeTimeOfDay pins it)', () => {
    const r = rig('low');
    const spy = vi.spyOn(performance, 'now');
    try {
      r.env.cloudT = 40;
      spy.mockReturnValue(1000);
      r.frame();
      const u = compile(r.cloud).uniforms;
      const a = (u.dwCloudDrift.value as THREE.Vector2).clone();
      spy.mockReturnValue(987654);
      r.frame();
      expect((u.dwCloudDrift.value as THREE.Vector2).toArray()).toEqual(a.toArray());
      expect(a.x).toBeCloseTo((40 * CLOUD_NOISE_DRIFT[0]) % 1, 12);
      r.env.cloudT = 41;
      r.frame();
      expect((u.dwCloudDrift.value as THREE.Vector2).x).not.toBeCloseTo(a.x, 6);
    } finally { spy.mockRestore(); r.inst.uninstall(); }
  });

  it('the probe switch reaches the compiled uniform', () => {
    const r = rig('low');
    r.frame();
    const u = compile(r.cloud).uniforms;
    expect(u.dwCloudProbe.value).toBe(0);
    r.debug.set(CLOUDS_DEBUG_PROBE, true);
    expect(u.dwCloudProbe.value).toBe(1);
    r.debug.set(CLOUDS_DEBUG_PROBE, false);
    r.inst.uninstall();
  });

  it('the sun reaches the shader as a WORLD direction (the camera does not change it), faded out below the horizon', () => {
    const r = rig('low');
    r.frame();
    const u = compile(r.cloud).uniforms;
    const sun = r.env.sun() as THREE.DirectionalLight;
    const world = sun.position.clone().sub(sun.target.position).normalize();
    expect(u.dwCloudSun.value).toBe(1);
    expect((u.dwCloudSunDir.value as THREE.Vector3).distanceTo(world)).toBeLessThan(1e-9);
    // A turned and moved camera writes the same world direction (the shader's own viewMatrix does the view transform).
    r.camera.position.set(40, 7, -90);
    r.camera.rotation.set(0.4, 2.1, 0.2);
    r.frame();
    expect((u.dwCloudSunDir.value as THREE.Vector3).distanceTo(world)).toBeLessThan(1e-9);
    (r.env.sun() as THREE.DirectionalLight).position.set(0, -50, 200);
    r.frame();
    expect(u.dwCloudSun.value).toBe(0);
    r.inst.uninstall();
  });
});

describe('clouds: the scatter is camera-independent', () => {
  it('the GLSL turns the world sun into the rendering camera\'s view space with its own viewMatrix, exactly once', () => {
    const r = rig('low');
    r.frame();
    const fs = compile(r.cloud).fragmentShader;
    expect(fs.split('mat3( viewMatrix ) * dwCloudSunDir').length - 1).toBe(1);
    expect(fs).toContain('float dwMu = max( dot( normalize( - vViewPosition ), mat3( viewMatrix ) * dwCloudSunDir ), 0.0 );');
    r.inst.uninstall();
  });
});

describe('clouds: gfx-ab rows', () => {
  it('the clouds table is the base rows plus the cloud rows, with a probe row that must differ', () => {
    expect(EXPECT_TABLES.clouds.map((t) => t.id)).toEqual(['base', 'clouds']);
    const probe = CLOUDS_TABLE.rows.find((x) => x.b === 'fx:clouds-probe' && x.scene === HOLTBURG_NOON_CLOUDS.name)!;
    expect([probe.a, probe.expect, probe.minPctOver]).toEqual(['fx:clouds', 'differs', CLOUDS_PROBE_MIN_PCT]);
    expect(CLOUDS_TABLE.rows.find((x) => x.scene === 'dungeon' && x.b === 'fx:clouds')?.expect).toBe('identical');
    expect(variantSpec('fx:clouds-probe')).toEqual({ preset: 'high', effects: { ...NO_EFFECTS, clouds: true }, debug: { cloudsProbe: true } });
  });
});

// ------------------------------------------------- cover on the real cloud maps (owner report 2026-12-02, "very dense")

const PORTAL_DAT = DAT_PATHS.portal;

/**
 * Cover statistics of one cloud map, sampled 4 x 4 per texel over the whole tile: retail's bilinear read against the effect's
 * read (cubic B-spline, then erosion by the shipped noise at CLOUD_NOISE_FREQ x the uv), both computed with the shipped functions.
 */
function coverStats(img: { width: number; height: number; data: Uint8Array }) {
  const W = img.width, H = img.height, N = CLOUD_NOISE_SIZE, noise = buildCloudNoise();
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
