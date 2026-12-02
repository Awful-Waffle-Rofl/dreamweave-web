/**
 * The Veil night sky, steps 4 and 5: the GPU objects, the `sky` feature's lifecycle and frame hook, and its gfx-ab rows.
 * Every assertion calls the shipped functions (no source text is read).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_FEATURES, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { BLOOM_THRESHOLD } from '../packages/renderer/src/dreamweave/gfx/post/bloom.js';
import {
  FLUX_CUTOFF, REPLACED_GFX_IDS, SPLAT_MIN_SIGMA_DEV, VEIL_STAR_PEAK,
} from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import {
  createSkyInstaller, installSky, SKY_DEBUG_INFO, SKY_DEBUG_SWITCH, SKY_HOOK_ID, type SkyFeature, type SkyInstallerDeps,
} from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import {
  createVeilCube, createVeilObjects, prepareStars, splatParams, splatSigma, starFlux, VEIL_ROOT_NAME, veilMatrixElements, type VeilStars,
} from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { buildCatalog } from '../packages/renderer/src/dreamweave/gfx/sky/catalog.js';
import { bakeFaces } from '../packages/renderer/src/dreamweave/gfx/sky/clouds.js';
import { bakeVeil } from '../packages/renderer/src/dreamweave/gfx/sky/veilBake.js';
import { refToThree, rotateRef } from '../packages/renderer/src/dreamweave/gfx/sky/rotation.js';
import { dirAzAlt } from '../packages/renderer/src/dreamweave/gfx/sky/skyMath.js';
import { SKY_TABLE } from '../tools/lib/gfx-ab-expect/sky.ts';
import { BASE_TABLE } from '../tools/lib/gfx-ab-expect/base.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';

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

/** A sky-object group with one tagged star dome (pivot -> mesh, one material) plus an unrelated sibling. */
function skyGroup(opts: { visible?: boolean; opacity?: number; fog?: boolean; renderOrder?: number; gfxId?: number } = {}) {
  const group = new THREE.Group();
  const base = new THREE.Group();
  base.userData.skyStaticOverlay = false; base.userData.skyGfxId = 0x010015EE;
  group.add(base);
  const pivot = new THREE.Group();
  pivot.userData.skyStaticOverlay = true;
  pivot.userData.skyGfxId = opts.gfxId ?? REPLACED_GFX_IDS[0];
  pivot.renderOrder = opts.renderOrder ?? -49;
  pivot.visible = opts.visible ?? true;
  const mat = new THREE.MeshBasicMaterial({ transparent: false, opacity: opts.opacity ?? 0.8, fog: opts.fog ?? false });
  pivot.add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
  group.add(pivot);
  return { group, pivot, mat };
}

const TINY = 2;
const tinyFaces = (): Uint8Array[] => Array.from({ length: 6 }, () => new Uint8Array(TINY * TINY * 4).fill(40));
const tinyStars = (): VeilStars => ({
  count: 2,
  dir: new Float32Array([0, 1, 0, 0, 0, 1]),
  color: new Float32Array([1, 1, 1, 0.5, 0.5, 0.5]),
  sigma: new Float32Array([0.6, 0.9]),
  halo: new Float32Array([0, 1]),
});

interface Rig {
  host: GfxSceneHost & { scene: THREE.Scene };
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  hook: () => GfxFrameHook;
  feature: () => SkyFeature;
  env: GfxWorldEnv & { sealed: boolean; tod: number };
  sky: ReturnType<typeof skyGroup>;
  debug: GfxDebugTools;
  bakeCalls: number;
  ctx(over?: Partial<GfxFrameContext>): GfxFrameContext;
  renderer: { getPixelRatio(): number; compileAsync(o: THREE.Object3D, c: THREE.Camera): Promise<unknown>; compiled: THREE.Object3D[] };
}

function rig(opts: { preset?: GfxPreset; bake?: SkyInstallerDeps['bake']; dome?: Parameters<typeof skyGroup>[0] } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as Rig['host'];
  const ctrl = fakeController(opts.preset ?? 'classic');
  const sky = skyGroup(opts.dome);
  const env = {
    ...NULL_ENV, sealed: false, tod: 0,
    skyObjects: () => sky.group,
    sealedInterior: () => env.sealed,
    timeOfDay: () => env.tod,
  } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: SkyFeature | null = null;
  const r: Rig = {} as Rig;
  r.bakeCalls = 0;
  const installer = createSkyInstaller({
    bake: opts.bake ?? (async () => { r.bakeCalls++; return { faces: tinyFaces(), stars: tinyStars() }; }),
    size: TINY,
  }, (f) => { feature = f; });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    onEffects: rt.onEffects, debugSwitch: rt.debugSwitch, debugInfo: rt.debugInfo, env: rt.env, shader: rt.shader,
    pipeline: {
      addPass: (p) => rt.pipeline.addPass(p),
      addCompositeStage: (s) => rt.pipeline.addCompositeStage(s),
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const compiled: THREE.Object3D[] = [];
  const renderer = {
    getPixelRatio: () => 2,
    compileAsync: async (o: THREE.Object3D) => { if (!o.visible) throw new Error('compiled an invisible root'); compiled.push(o); },
    compiled,
  };
  Object.assign(r, {
    host, ctrl, inst, env, sky, renderer,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    hook: () => hook!, feature: () => feature!,
    ctx: (over: Partial<GfxFrameContext> = {}) => ({
      renderer: renderer as unknown as THREE.WebGLRenderer, scene: host.scene, camera: host.camera,
      effects: ctrl.get().effects, env, frame: 1, ...over,
    }),
  });
  return r;
}

/** Run one Enhanced frame's sky hook around a draw that records what it saw. */
function frame(r: Rig, over?: Partial<GfxFrameContext>) {
  const ctx = r.ctx(over);
  const seen = { pivot: true, root: false };
  r.hook().before!(ctx);
  try {
    const root = r.host.scene.getObjectByName(VEIL_ROOT_NAME);
    seen.pivot = r.sky.pivot.visible;
    seen.root = root?.visible ?? false;
  } finally { r.hook().after!(ctx); }
  return seen;
}

async function ready(r: Rig): Promise<void> {
  frame(r); // starts the build
  await r.feature().building;
  expect(r.feature().state).toBe('ready');
}

const veilRoots = (s: THREE.Object3D) => { let n = 0; s.traverse((o) => { if (o.name === VEIL_ROOT_NAME) n++; }); return n; };

// ---------------------------------------------------------------- constants, presets, features

describe('Veil: constants and wiring', () => {
  it('a star core stays below the bloom threshold', () => {
    expect(VEIL_STAR_PEAK).toBeLessThan(BLOOM_THRESHOLD);
  });

  it('sky is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.sky).toBe(false);
    expect(presetEffects('classic').sky).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).sky).toBe(true);
  });

  it('the sky installer is the last default feature and registers one hook, the veil switch and the sky report', () => {
    expect(GFX_FEATURES.at(-1)).toBe(installSky);
    const r = rig({ preset: 'low' });
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', SKY_HOOK_ID]);
      expect(SKY_DEBUG_SWITCH).toBe('veil');
      expect(SKY_DEBUG_INFO).toBe('sky');
      expect(Object.keys(r.debug.info())).toContain('sky');
      expect(r.debug.set('veil', false)).toBe(true);
      expect(r.debug.set('veil', true)).toBe(true);
    } finally { r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- lifecycle

describe('Veil: lifecycle', () => {
  it('Classic attaches no hook and adds nothing; Low builds and adds the root; back to Classic removes and disposes everything', async () => {
    const r = rig({ preset: 'classic' });
    try {
      expect(r.host.frameHook).toBeNull(); // Classic: no Enhanced frame, so the sky hook never runs
      expect(r.host.scene.children).toHaveLength(0);
      expect(r.bakeCalls).toBe(0);

      r.ctrl.setPreset('low');
      expect(r.host.frameHook).not.toBeNull();
      expect(r.feature().state).toBe('idle'); // nothing is built until a frame wants it
      await ready(r);
      expect(r.bakeCalls).toBe(1);
      expect(r.renderer.compiled).toHaveLength(1);
      const objs = r.feature().objects!;
      expect(objs.root.visible).toBe(false); // compileAsync saw it visible, then it went back
      const seen = frame(r);
      expect(seen).toEqual({ pivot: false, root: true });
      expect(veilRoots(r.host.scene)).toBe(1);
      expect((r.debug.info().sky as { pending: boolean }).pending).toBe(false);
      expect(objs.root.parent).toBe(r.host.scene);
      expect(objs.root.visible).toBe(false); // after() hid it again
      expect(r.sky.pivot.visible).toBe(true);

      const disposed: string[] = [];
      for (const o of [objs.sphere.material, objs.sphere.geometry, objs.points.material, objs.points.geometry, objs.cube]) {
        (o as THREE.EventDispatcher<{ dispose: object }>).addEventListener('dispose', () => disposed.push(o.constructor.name));
      }
      r.ctrl.setPreset('classic');
      expect(r.host.frameHook).toBeNull();
      expect(veilRoots(r.host.scene)).toBe(0);
      expect(r.host.scene.children).toHaveLength(0);
      expect(disposed.sort()).toEqual(['BufferGeometry', 'CubeTexture', 'ShaderMaterial', 'ShaderMaterial', 'SphereGeometry'].sort());
      expect(r.feature().objects).toBeNull();
      expect(r.feature().state).toBe('idle');
    } finally { r.inst.uninstall(); }
  });

  it('an override turning sky off while Enhanced stays attached tears down the same way; on again rebuilds at once from the kept bake', async () => {
    const r = rig({ preset: 'medium' });
    try {
      await ready(r);
      frame(r);
      r.ctrl.setEffects({ sky: false });
      expect(r.host.frameHook).not.toBeNull();
      expect(veilRoots(r.host.scene)).toBe(0);
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect(r.feature().lastReason).toBe('off');
      r.ctrl.setEffects({ sky: true });
      // the bake is kept: the rebuild is immediate, and the Veil draws in that very frame (gfx-ab captures in one task)
      expect(frame(r)).toEqual({ pivot: false, root: true });
      expect(r.feature().state).toBe('ready');
      expect(r.bakeCalls).toBe(1);
      r.ctrl.setPreset('classic');
      expect(veilRoots(r.host.scene)).toBe(0);
      r.ctrl.setPreset('low');
      expect(frame(r)).toEqual({ pivot: false, root: true });
      expect(r.bakeCalls).toBe(1);
    } finally { r.inst.uninstall(); }
  });

  it('a build still baking when the player goes back to Classic is discarded when it lands', async () => {
    let release: (f: { faces: Uint8Array[]; stars: VeilStars }) => void = () => {};
    const r = rig({ preset: 'low', bake: () => new Promise((res) => { release = res; }) });
    try {
      frame(r);
      expect(r.feature().state).toBe('baking');
      expect((r.debug.info().sky as { pending: boolean }).pending).toBe(true); // gfx-ab waits on this
      const pending = r.feature().building;
      r.ctrl.setPreset('classic');
      release({ faces: tinyFaces(), stars: tinyStars() });
      await pending;
      expect(r.feature().objects).toBeNull();
      expect(r.feature().state).toBe('idle');
      expect(veilRoots(r.host.scene)).toBe(0);
      // the landed bake is still kept for the next build
      r.ctrl.setPreset('low');
      expect(frame(r)).toEqual({ pivot: false, root: true });
    } finally { r.inst.uninstall(); }
  });

  it('a failed bake leaves the retail dome drawing and reports failed', async () => {
    const r = rig({ preset: 'low', bake: async () => { throw new Error('no worker'); } });
    const err = console.error;
    console.error = () => {};
    try {
      frame(r);
      await r.feature().building;
      expect(r.feature().state).toBe('failed');
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect((r.debug.info().sky as { error: string }).error).toBe('no worker');
    } finally { console.error = err; r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- before / after

describe('Veil: the frame hook leaves the dome exactly as found', () => {
  it('stands in for a visible dome with its opacity and draw order, and restores it after', async () => {
    const r = rig({ preset: 'low', dome: { opacity: 0.6, renderOrder: -47 } });
    try {
      await ready(r);
      expect(frame(r)).toEqual({ pivot: false, root: true });
      const o = r.feature().objects!;
      expect((o.root as THREE.Object3D & { isGroup?: boolean }).isGroup).toBeUndefined(); // a Group would set the group order (see veil.ts)
      expect(o.sphere.renderOrder).toBe(-47);
      expect(o.points.renderOrder).toBe(-46.5);
      expect(o.sphere.material.uniforms.uVeilOpacity.value).toBe(0.6);
      expect(o.points.material.uniforms.uVeilPixelRatio.value).toBe(2);
      expect(r.sky.pivot.visible).toBe(true);
      expect(r.feature().lastReason).toBe('drawn');
    } finally { r.inst.uninstall(); }
  });

  const bails: Array<[string, (r: Rig) => void, boolean, string]> = [
    ['the dome is hidden (day)', (r) => { r.sky.pivot.visible = false; }, false, 'dome-hidden'],
    ['the dome is fogged (server fog override)', (r) => { r.sky.mat.fog = true; }, true, 'fogged'],
    ['a sealed interior', (r) => { r.env.sealed = true; }, true, 'sealed'],
    ['the sky group is hidden', (r) => { r.sky.group.visible = false; }, true, 'sky-hidden'],
    ['the dome is untagged', (r) => { r.sky.pivot.userData.skyStaticOverlay = undefined; }, true, 'no-dome'],
    ['another gfx id', (r) => { r.sky.pivot.userData.skyGfxId = 0x01001234; }, true, 'no-dome'],
    ['the veil debug switch is off', (r) => { r.debug.set('veil', false); }, true, 'switch'],
  ];
  for (const [name, set, visible, reason] of bails) {
    it(`stands down and touches nothing when ${name}`, async () => {
      const r = rig({ preset: 'low' });
      try {
        await ready(r);
        set(r);
        expect(frame(r)).toEqual({ pivot: visible, root: false });
        expect(r.sky.pivot.visible).toBe(visible);
        expect(r.feature().lastReason).toBe(reason);
      } finally { r.inst.uninstall(); }
    });
  }

  it('draws nothing (retail draws) until the build is ready, and with no sky group', async () => {
    const r = rig({ preset: 'low' });
    try {
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect(r.feature().lastReason).toBe('building');
      await r.feature().building;
      const keep = r.env.skyObjects;
      r.env.skyObjects = () => null;
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect(r.feature().lastReason).toBe('no-sky');
      r.env.skyObjects = keep;
    } finally { r.inst.uninstall(); }
  });

  it('a before that throws partway still leaves the pivot as found and the Veil hidden', async () => {
    const r = rig({ preset: 'low' });
    try {
      await ready(r);
      const ctx = r.ctx({ renderer: { getPixelRatio: () => { throw new Error('lost context'); } } as unknown as THREE.WebGLRenderer });
      expect(() => r.hook().before!(ctx)).toThrow('lost context');
      r.hook().after!(ctx);
      expect(r.sky.pivot.visible).toBe(true);
      expect(r.feature().objects!.root.visible).toBe(false);
      // and when the dome started hidden by some other rule, after() does not reveal it
      r.sky.pivot.visible = false;
      frame(r);
      expect(r.sky.pivot.visible).toBe(false);
    } finally { r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- objects and maths

describe('Veil: objects', () => {
  it('both materials write display-encoded colour: no colorspace or tonemapping chunk, not tone mapped, no fog, no depth', () => {
    const o = createVeilObjects(tinyStars(), tinyFaces(), TINY);
    try {
      for (const m of [o.sphere.material, o.points.material]) {
        expect(m.fragmentShader).not.toMatch(/colorspace_fragment|tonemapping_fragment|linearToOutputTexel/);
        expect([m.toneMapped, m.fog, m.lights, m.depthTest, m.depthWrite, m.transparent]).toEqual([false, false, false, false, false, false]);
        expect(m.blending).toBe(THREE.CustomBlending);
      }
      expect([o.sphere.material.blendSrc, o.sphere.material.blendDst]).toEqual([THREE.SrcAlphaFactor, THREE.OneMinusSrcAlphaFactor]);
      expect([o.points.material.blendSrc, o.points.material.blendDst]).toEqual([THREE.OneFactor, THREE.OneFactor]);
      expect([o.sphere.frustumCulled, o.points.frustumCulled, o.root.visible]).toEqual([false, false, false]);
      expect(o.root.name).toBe(VEIL_ROOT_NAME);
    } finally { o.dispose(); }
  });

  it('the cube is uploaded as raw RGBA8 bytes, unflipped, with no colour space', () => {
    const c = createVeilCube(tinyFaces(), TINY);
    expect([c.flipY, c.colorSpace, c.type, c.format, c.generateMipmaps]).toEqual([false, THREE.NoColorSpace, THREE.UnsignedByteType, THREE.RGBAFormat, false]);
    expect((c.images as THREE.DataTexture[]).map((t) => [t.isDataTexture, t.image.width, t.flipY])).toEqual(Array(6).fill([true, TINY, false]));
    expect(() => createVeilCube(tinyFaces().slice(1), TINY)).toThrow(/6 cube faces/);
  });

  it('veilMatrix is celestialMatrix then refToThree: it maps a REF direction where rotateRef + refToThree put it', () => {
    for (const t of [0, 0.02, 0.25, 0.61]) {
      const m = veilMatrixElements(t);
      for (const [az, alt] of [[0, 48], [140, 28], [160, 45], [270, -10]]) {
        const v = dirAzAlt(az, alt);
        const want = refToThree(rotateRef(v, t));
        const got = [0, 1, 2].map((row) => m[row * 3] * v[0] + m[row * 3 + 1] * v[1] + m[row * 3 + 2] * v[2]);
        for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k])).toBeLessThan(1e-12);
      }
    }
    // at T_REF, east on the horizon is three +x and up is three +y
    const m0 = veilMatrixElements(0);
    expect([m0[0], m0[3], m0[6]]).toEqual([1, 0, 0]);
    expect([m0[2], m0[5], m0[8]]).toEqual([0, 1, 0]);
  });

  it('the splat keeps its CSS size across pixel ratios, and never drops under the device floor (flux kept there)', () => {
    const sigma = splatSigma(starFlux(7.6)); // the faintest field star
    const at1 = splatParams(sigma, 1), at2 = splatParams(sigma, 2), at05 = splatParams(sigma, 0.5);
    expect(at1.sigmaDev).toBeCloseTo(sigma, 12);
    expect(at1.amp).toBe(1);
    expect(at2.sigmaDev).toBeCloseTo(2 * sigma, 12);
    expect(at2.amp).toBe(1);
    expect(at05.sigmaDev).toBe(SPLAT_MIN_SIGMA_DEV);
    expect(at05.amp).toBeLessThan(1);
    // total flux in device pixels (sigma^2 * amp) is what the unfloored splat would have had
    expect(at05.sigmaDev ** 2 * at05.amp).toBeCloseTo((sigma * 0.5) ** 2, 12);
    expect(at2.size % 2).toBe(1);
    expect(at2.size).toBeGreaterThan(at1.size);
  });

  it('prepareStars drops what the reference drops and keeps the rest in catalog order', () => {
    const cat = buildCatalog();
    const s = prepareStars(cat);
    let kept = 0;
    for (let i = 0; i < cat.count; i++) if (starFlux(cat.mag[i]) >= FLUX_CUTOFF) kept++;
    expect(s.count).toBe(kept);
    expect(s.dir.length).toBe(3 * kept);
    // the last star (the last figure's last point) is kept, with its direction
    const last = cat.count - 1;
    for (let k = 0; k < 3; k++) expect(s.dir[(s.count - 1) * 3 + k]).toBeCloseTo(cat.dir[last * 3 + k], 6);
  });
});

describe('Veil: the bake worker builds the stars too', () => {
  const fakeWorker = (reply: (req: { size: number; stars?: boolean }) => unknown) => ({
    onmessage: null as null | ((e: { data: unknown }) => void), onerror: null, terminated: 0, req: null as unknown,
    postMessage(m: { size: number; stars?: boolean }) { this.req = m; queueMicrotask(() => this.onmessage?.({ data: reply(m) })); },
    terminate() { this.terminated++; },
  });

  it('asks the worker for the stars and takes its reply', async () => {
    const stars = tinyStars(), faces = tinyFaces();
    const w = fakeWorker(() => ({ faces, stars }));
    const got = await bakeVeil(TINY, { makeWorker: () => w as unknown as Worker });
    expect(w.req).toEqual({ size: TINY, stars: true });
    expect(got.stars).toBe(stars);
    expect(got.faces).toBe(faces);
    expect(w.terminated).toBe(1);
  });

  it('falls back to the main thread (the same catalog output) with no worker, or a reply without stars', async () => {
    const want = prepareStars(buildCatalog());
    const fromNone = await bakeVeil(4, { makeWorker: () => null });
    const w = fakeWorker(() => ({ faces: tinyFaces() }));
    const fromOld = await bakeVeil(4, { makeWorker: () => w as unknown as Worker });
    for (const got of [fromNone, fromOld]) {
      expect(got.stars.count).toBe(want.count);
      expect(Array.from(got.stars.dir)).toEqual(Array.from(want.dir));
      expect(Array.from(got.stars.color)).toEqual(Array.from(want.color));
      expect(Array.from(got.faces[3])).toEqual(Array.from(bakeFaces(4)[3]));
    }
  });
});

// ---------------------------------------------------------------- gfx-ab rows

describe('Veil: gfx-ab rows', () => {
  it('midnight differs, noon and the dungeon are Classic; `sky` is the base rows plus these; wavec carries them', () => {
    expect(SKY_TABLE.rows.map((r) => [r.scene, r.a ?? 'classic', r.b, r.expect])).toEqual([
      ['holtburg-midnight', 'classic', 'fx:sky', 'differs'],
      ['holtburg-noon', 'classic', 'fx:sky', 'identical'],
      ['dungeon', 'classic', 'fx:sky', 'identical'],
    ]);
    expect(SKY_TABLE.rows[0].minPctOver).toBeGreaterThanOrEqual(5);
    expect(EXPECT_TABLES.sky).toEqual([BASE_TABLE, SKY_TABLE]);
    expect(EXPECT_TABLES.wavec.at(-1)).toBe(SKY_TABLE);
  });
});

// keep the type import used
export type { GfxEffects };
